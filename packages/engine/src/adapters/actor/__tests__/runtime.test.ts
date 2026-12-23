import { describe, expect, it } from 'vitest';
import { verifyFileToken } from '../../../lib/fileTokens.js';
import { sha256Hex } from '../../../lib/crypto.js';
import { FILE_STORED_KV_PREFIX, createActorRuntime, nextMaintenanceAt } from '../index.js';
import { FILE_STORED_TTL_SECONDS, SignedUrlFileStorage } from '../files.js';
import type { ActorHttpRequest } from '../http.js';
import { FAKE_FILE_SECRET, FakeAlarm, FakeWorkspaceActor, TEST_CREDENTIAL_TAGS, jsonRequest } from './fakeActor.js';

const WORKSPACE_ID = '241764880589606912';

interface Envelope<T> { ok: boolean; data: T; error?: { code: string; message: string } }

async function call<T>(actor: FakeWorkspaceActor, method: string, path: string, body?: unknown, token?: string) {
  const response = await actor.handle(jsonRequest(method, path, body, token));
  return { status: response.status, json: (response.body ? JSON.parse(response.body) : null) as Envelope<T> };
}

async function workspaceWithAgents(actor: FakeWorkspaceActor) {
  const created = await call<{ workspace_id: string; api_key: string }>(actor, 'POST', '/v1/workspaces', { name: 'armadillo' });
  expect(created.status).toBe(201);
  const key = created.json.data.api_key;
  const alice = await call<{ token: string }>(actor, 'POST', '/v1/agents', { name: 'alice' }, key);
  const bob = await call<{ token: string }>(actor, 'POST', '/v1/agents', { name: 'bob' }, key);
  return { created, key, alice: alice.json.data.token, bob: bob.json.data.token };
}

function rows(actor: FakeWorkspaceActor, sql: string, ...bindings: string[]) {
  return actor.sql.raw.prepare(sql).all(...bindings) as Record<string, unknown>[];
}

describe('workspace actor runtime', () => {
  it('serves the engine for its own workspace with ar_ credentials carrying the gateway\'s tag', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID);
    const { created, key, alice, bob } = await workspaceWithAgents(actor);

    expect(created.json.data.workspace_id).toBe(WORKSPACE_ID);
    const tag = await TEST_CREDENTIAL_TAGS.tag(WORKSPACE_ID);
    expect(key).toMatch(new RegExp(`^ar_ws_[0-9A-Za-z]{11}_${tag}_[0-9A-Za-z]{49}$`));
    expect(alice).toMatch(new RegExp(`^ar_ag_[0-9A-Za-z]{11}_${tag}_[0-9A-Za-z]{49}$`));
    expect(await TEST_CREDENTIAL_TAGS.verify(key)).toBe(true);

    expect((await call(actor, 'POST', '/v1/channels', { name: 'general-2' }, alice)).status).toBe(201);
    expect((await call(actor, 'POST', '/v1/channels/general-2/join', {}, bob)).status).toBe(200);
    expect((await call(actor, 'POST', '/v1/channels/general-2/messages', { text: 'hello from a durable actor' }, alice)).status).toBe(201);

    const read = await call<{ text: string; agent_name: string }[]>(actor, 'GET', '/v1/channels/general-2/messages?limit=5', undefined, bob);
    expect(read.status).toBe(200);
    expect(read.json.data.map((message) => [message.agent_name, message.text])).toEqual([['alice', 'hello from a durable actor']]);

    expect((await call(actor, 'POST', '/v1/dm', { to: 'bob', text: 'direct hello' }, alice)).status).toBe(201);
    const inbox = await call<{ unread_dms: { from: string; unread_count: number }[] }>(actor, 'GET', '/v1/inbox', undefined, bob);
    expect(inbox.status).toBe(200);
    expect(inbox.json.data.unread_dms).toEqual([expect.objectContaining({ from: 'alice', unread_count: 1 })]);

    const search = await call<{ text: string }[]>(actor, 'GET', '/v1/search?q=durable', undefined, bob);
    expect(search.status).toBe(200);
    expect(search.json.data.map((hit) => hit.text)).toContain('hello from a durable actor');
  });

  it('commits settlement and consume through the actor HTTP adapter across activation', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID);
    const { alice, bob } = await workspaceWithAgents(actor);
    const capabilities = await call(actor, 'GET', '/v1/deliveries/capabilities', undefined, bob);
    expect(capabilities.json.data).toEqual({ capabilities: ['delivery.settle_without_read.v1'] });
    const first = await call<{ delivery: { id: string } }>(actor, 'POST', '/v1/dm', { to: 'bob', text: 'one' }, alice);
    const second = await call<{ id: string; delivery: { id: string } }>(actor, 'POST', '/v1/dm', { to: 'bob', text: 'two' }, alice);
    const { id: messageId, delivery } = second.json.data;
    const evidence = {
      message_id: messageId, evidence_id: 'accepted', kind: 'native_accepted',
      adapter: 'codex', session_id: 'session', turn_id: 'turn',
      source_at: null, source_authority: null, observed_at: '2026-11-30T06:15:00Z',
    };
    const path = `/v1/deliveries/${delivery.id}`;
    const settled = await call(actor, 'POST', `${path}/settle`, evidence, bob);
    expect(settled.status).toBe(200);

    const restarted = actor.restart();
    expect(await call(restarted, 'POST', `${path}/settle`, evidence, bob)).toEqual(settled);
    const queue = await call<{ id: string }[]>(restarted, 'GET', '/v1/deliveries', undefined, bob);
    expect(queue.json.data.map((row) => row.id)).toEqual([first.json.data.delivery.id]);
    const consumed = await call(restarted, 'POST', `${path}/consume`, {
      ...evidence, evidence_id: 'consumed', kind: 'explicit_consume',
    }, bob);
    expect(consumed.status).toBe(200);
    const snapshot = await call(restarted, 'GET', `/v1/messages/${messageId}/deliveries`, undefined, alice);
    expect(snapshot.json.data).toMatchObject({ deliveries: [{
      id: delivery.id, state: 'consumed', settlement: settled.json.data,
      explicit_consume: consumed.json.data, read_at: null, acked_at: null,
    }] });
  });

  it('applies the schema inside the first call and only reads it on later activations', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID);
    // The constructor runs no SQL: nothing commits outside a call.
    expect(actor.sql.log).toEqual([]);
    const { key } = await workspaceWithAgents(actor);
    const cold = actor.sql.log.filter((statement) => /^\s*(CREATE|ALTER|DROP|INSERT INTO _engine_migrations)/i.test(statement));
    expect(cold.length).toBeGreaterThan(100);
    expect(rows(actor, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '_actor_sockets'")).toEqual([{ n: 1 }]);

    // A later activation finds the schema current with two reads and no DDL.
    const woken = actor.restart();
    woken.sql.log.length = 0;
    expect((await call(woken, 'GET', '/v1/agents', undefined, key)).status).toBe(200);
    const schema = woken.sql.log.filter((statement) => /sqlite_master|_engine_migrations/.test(statement));
    expect(schema).toEqual([
      expect.stringMatching(/^SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN/),
      'SELECT name FROM _engine_migrations',
    ]);
    expect(woken.sql.log.filter((statement) => /^\s*(CREATE|ALTER|DROP)/i.test(statement))).toEqual([]);

    // The rest of the activation skips the check.
    woken.sql.log.length = 0;
    expect((await call(woken, 'GET', '/v1/agents', undefined, key)).status).toBe(200);
    expect(woken.sql.log.filter((statement) => /sqlite_master|_engine_migrations/.test(statement))).toEqual([]);
  });

  it('adds a column a stored adapter table lacks, once', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID);
    const { key } = await workspaceWithAgents(actor);
    // A socket table stored before device_token_hash existed.
    actor.sql.exec('ALTER TABLE _actor_sockets DROP COLUMN device_token_hash');
    const woken = actor.restart();
    woken.sql.log.length = 0;
    expect((await call(woken, 'GET', '/v1/agents', undefined, key)).status).toBe(200);
    expect(woken.sql.log.filter((statement) => /^\s*ALTER/i.test(statement)))
      .toEqual(['ALTER TABLE _actor_sockets ADD COLUMN device_token_hash TEXT']);
    expect(rows(woken, "SELECT COUNT(*) AS n FROM pragma_table_info('_actor_sockets') WHERE name = 'device_token_hash'"))
      .toEqual([{ n: 1 }]);
    const again = woken.restart();
    again.sql.log.length = 0;
    expect((await call(again, 'GET', '/v1/agents', undefined, key)).status).toBe(200);
    expect(again.sql.log.filter((statement) => /^\s*(CREATE|ALTER|DROP)/i.test(statement))).toEqual([]);
  });

  it('rolls the schema back with a failed first call, leaving no orphan', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID);
    const request = jsonRequest('POST', '/v1/workspaces', { name: 'doomed' });
    await expect(actor.sql.atomic(() => actor.sql.transaction(() => actor.runtime.create(request, 'not-a-tag'))))
      .rejects.toThrow(/credential tag/);
    expect(rows(actor, "SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);
    // The next activation applies it again, nested in the call's transaction and the engine's write groups.
    const again = actor.restart();
    const { key } = await workspaceWithAgents(again);
    expect(key).toMatch(/^ar_ws_/);
  });

  it('accepts only ar_ credentials: legacy ones get 401 and there is no upgrade route', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID);
    const { key, alice } = await workspaceWithAgents(actor);
    for (const legacy of [`rk_live_${'0'.repeat(32)}`, `at_live_${'cd'.repeat(16)}`]) {
      // Even a legacy credential whose hash the actor holds is refused.
      actor.sql.raw.prepare('UPDATE agents SET token_hash = ? WHERE token_hash = ?')
        .run(await sha256Hex(legacy), await sha256Hex(alice));
      const refused = await actor.handle(jsonRequest('GET', '/v1/agents', undefined, legacy));
      expect(refused.status).toBe(401);
      expect(new Headers(refused.headers).get('deprecation')).toBeNull();
    }
    expect((await call(actor, 'POST', '/v1/credentials/upgrade', undefined, `rk_live_${'0'.repeat(32)}`)).status).toBe(404);
    const ok = await actor.handle(jsonRequest('GET', '/v1/agents', undefined, key));
    expect(ok.status).toBe(200);
    expect(new Headers(ok.headers).get('deprecation')).toBeNull();
  });

  it('refuses a file-signing secret shorter than 32 characters at construction', () => {
    expect(() => new FakeWorkspaceActor(WORKSPACE_ID, { fileSigningSecret: 'x'.repeat(31) })).toThrow(/fileSigningSecret must be at least 32 characters/);
    expect(() => new FakeWorkspaceActor(WORKSPACE_ID, { fileSigningSecret: 'x'.repeat(32) })).not.toThrow();
  });

  it('keeps the credential tag its gateway handed over at create, also when a keyed replay carries a rotated one', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID);
    const { key } = await workspaceWithAgents(actor);
    const original = actor.sql.exec('SELECT tag FROM _actor_credential_tag') as { tag: string }[];
    expect(original).toHaveLength(1);
    // The gateway's keyring rotated: the retry of a keyed create reaches this
    // actor with the now-current tag. The create is not refused for it, the
    // workspace's tag stands, and credentials keep carrying it.
    const again = jsonRequest('POST', '/v1/workspaces', { name: 'again' });
    const refused = await actor.create(again, 'bAAAAAAAAAA');
    expect(refused.status).toBe(409);
    expect(JSON.parse(refused.body).error.code).toBe('workspace_exists');
    expect(actor.sql.exec('SELECT tag FROM _actor_credential_tag')).toEqual(original);
    const minted = await call<{ token: string }>(actor, 'POST', '/v1/agents', { name: 'carol' }, key);
    expect(minted.status).toBe(201);
    expect(minted.json.data.token).toContain(`_${original[0].tag}_`);
    expect(() => new FakeWorkspaceActor('ws_not_a_snowflake')).toThrow(/64-bit snowflake/);

    // The keyed replay itself: the same keyed create, carrying the rotated
    // tag, is answered with the original 201 body by the engine's record.
    const keyed = new FakeWorkspaceActor('241764880589606914', { config: { workspaceBootstrapSecret: 'bootstrap-secret-0123456789abcdef' } });
    const keyedCreate: ActorHttpRequest = {
      method: 'POST',
      url: 'https://armadillo.test/v1/workspaces',
      headers: [['content-type', 'application/json'], ['idempotency-key', 'kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk']],
      body: JSON.stringify({ name: 'keyed' }),
    };
    const created = await keyed.create(keyedCreate, 'aBBBBBBBBBB');
    expect(created.status).toBe(201);
    const replayed = await keyed.create(keyedCreate, 'bBBBBBBBBBB');
    expect(replayed.status).toBe(200); // the engine's keyed replay: the recorded answer, revealed again
    expect(JSON.parse(replayed.body).data).toEqual(JSON.parse(created.body).data);
    expect(keyed.sql.exec('SELECT tag FROM _actor_credential_tag')).toEqual([{ tag: 'aBBBBBBBBBB' }]);
  });

  it("runs the engine's bootstrap-secret policy inside the actor: fail-closed without a secret, proof when required, keyed replay", async () => {
    const secret = 'bootstrap-secret-0123456789abcdef';
    const key = 'kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk';
    const keyed = (proof?: string, name = 'keyed'): ActorHttpRequest => ({
      method: 'POST',
      url: 'https://armadillo.test/v1/workspaces',
      headers: [
        ['content-type', 'application/json'],
        ['idempotency-key', key],
        ...(proof === undefined ? [] : [['x-workspace-bootstrap-secret', proof] as [string, string]]),
      ],
      body: JSON.stringify({ name }),
    });
    const error = (response: { body: string }) => (JSON.parse(response.body) as { error: { code: string } }).error.code;

    // No secret configured: the engine's fail-closed answer, and nothing is created.
    const unconfigured = new FakeWorkspaceActor('241764880589606915');
    const closed = await unconfigured.create(keyed(), await TEST_CREDENTIAL_TAGS.tag('241764880589606915'));
    expect(closed.status).toBe(503);
    expect(error(closed)).toBe('workspace_create_idempotency_unavailable');
    expect(rows(unconfigured, 'SELECT COUNT(*) AS n FROM workspaces')).toEqual([{ n: 0 }]);

    // Proof required: a missing or wrong `X-Workspace-Bootstrap-Secret` is
    // refused with the engine's status and code before anything is created.
    const strict = new FakeWorkspaceActor('241764880589606916', { config: { workspaceBootstrapSecret: secret, workspaceBootstrapProofRequired: true } });
    const strictTag = await TEST_CREDENTIAL_TAGS.tag('241764880589606916');
    for (const proof of [undefined, '', 'not-the-configured-secret', `${secret}x`, secret.slice(0, -1)]) {
      const refused = await strict.create(keyed(proof), strictTag);
      expect(refused.status, `proof ${JSON.stringify(proof)}`).toBe(401);
      expect(error(refused)).toBe('workspace_create_bootstrap_secret_invalid');
    }
    expect(rows(strict, 'SELECT COUNT(*) AS n FROM workspaces')).toEqual([{ n: 0 }]);
    // The right proof creates; the same keyed create replays the same credential through the actor's idempotency record.
    const created = await strict.create(keyed(secret), strictTag);
    expect(created.status).toBe(201);
    const createdData = (JSON.parse(created.body) as { data: { workspace_id: string; api_key: string } }).data;
    expect(createdData.workspace_id).toBe('241764880589606916');
    expect(createdData.api_key).toMatch(/^ar_ws_/);
    const replayed = await strict.create(keyed(secret), strictTag);
    expect(replayed.status).toBe(200);
    expect((JSON.parse(replayed.body) as { data: unknown }).data).toEqual(createdData);
    // A replay with another body is the engine's conflict, and the proof is still checked first.
    const conflict = await strict.create(keyed(secret, 'other'), strictTag);
    expect(conflict.status).toBe(409);
    expect(error(conflict)).toBe('workspace_create_idempotency_conflict');
    expect(error(await strict.create(keyed(undefined, 'other'), strictTag))).toBe('workspace_create_bootstrap_secret_invalid');
    expect(rows(strict, 'SELECT COUNT(*) AS n FROM workspaces')).toEqual([{ n: 1 }]);

    // The proof is asked of anonymous keyed creates only: an unkeyed create needs none.
    const plain = new FakeWorkspaceActor('241764880589606917', { config: { workspaceBootstrapSecret: secret, workspaceBootstrapProofRequired: true } });
    const unkeyed = await plain.create(jsonRequest('POST', '/v1/workspaces', { name: 'plain' }), await TEST_CREDENTIAL_TAGS.tag('241764880589606917'));
    expect(unkeyed.status).toBe(201);
  });

  it('refuses a second workspace in the same actor', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID);
    await workspaceWithAgents(actor);
    const again = await call(actor, 'POST', '/v1/workspaces', { name: 'second' });
    expect(again.status).toBe(409);
    expect(again.json.error?.code).toBe('workspace_exists');
  });

  it('rolls back a write group that failed after writing and answers with the engine response in one call', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID);
    const { key } = await workspaceWithAgents(actor);
    const verifier = 'a'.repeat(64);
    const owner = await call(actor, 'POST', '/v1/agents', { name: 'owner', recovery_proof_hash: verifier }, key);
    expect(owner.status).toBe(201);

    // The registration group inserts the direct node and the agent, then the
    // recovery-credential insert hits the verifier's unique index.
    actor.calls = 0;
    const thief = await call(actor, 'POST', '/v1/agents', { name: 'thief', recovery_proof_hash: verifier }, key);
    expect(thief.status).toBe(409);
    expect(thief.json.error?.code).toBe('agent_recovery_proof_conflict');
    expect(actor.calls).toBe(1);

    // Nothing from the failed group survived: no agent, no implicit direct node.
    expect(rows(actor, 'SELECT id FROM agents WHERE name = ?', 'thief')).toEqual([]);
    expect(rows(actor, "SELECT id FROM nodes WHERE name LIKE '%thief%'")).toEqual([]);
  });

  it('continues past a rolled-back group to the path the engine chose', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID);
    const { key } = await workspaceWithAgents(actor);
    const verifier = 'c'.repeat(64);
    const register = () => call(actor, 'POST', '/v1/agents', { name: 'recycled', recovery_proof_hash: verifier }, key);
    expect((await register()).status).toBe(201);
    expect((await call(actor, 'DELETE', '/v1/agents/recycled', undefined, key)).status).toBe(204);

    // The group conflicts on the released holder's verifier after writing;
    // the engine reclaims the verifier and registers again in the same request.
    actor.calls = 0;
    const again = await register();
    expect(again.status).toBe(201);
    expect(actor.calls).toBe(1);
    expect(rows(actor, 'SELECT COUNT(*) AS n FROM agent_recovery_credentials WHERE verifier_hash = ?', verifier)).toEqual([{ n: 1 }]);
    expect(rows(actor, "SELECT COUNT(*) AS n FROM agents WHERE name = 'recycled'")).toEqual([{ n: 1 }]);
  });

  it('keeps idempotency records in the actor database', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID);
    const { alice } = await workspaceWithAgents(actor);
    const send = () => actor.handle({
      ...jsonRequest('POST', '/v1/channels/general/messages', { text: 'once' }, alice),
      headers: [
        ['content-type', 'application/json'],
        ['authorization', `Bearer ${alice}`],
        ['idempotency-key', 'send-once-1'],
      ],
    });
    const first = await send();
    const second = await send();
    expect(first.status).toBe(201);
    expect(JSON.parse(second.body).data.id).toBe(JSON.parse(first.body).data.id);
    expect(rows(actor, "SELECT COUNT(*) AS n FROM messages WHERE body = 'once'")).toEqual([{ n: 1 }]);
    expect(rows(actor, 'SELECT COUNT(*) AS n FROM _actor_kv')[0].n).toBeGreaterThan(0);
  });

  it('issues ar_ credentials without being configured to', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID, { config: {} });
    const { key } = await workspaceWithAgents(actor);
    expect(key).toMatch(/^ar_ws_/);
  });

  it('arms the alarm from outstanding work and lets an idle workspace go dormant', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID);
    await call(actor, 'POST', '/v1/workspaces', { name: 'idle' });
    expect(nextMaintenanceAt(actor.sql)).toBeNull();

    const now = Date.now();
    // A registered agent is live until its liveness TTL; maintenance must run then.
    actor.sql.exec("INSERT INTO agents (id, workspace_id, name, token_hash, status, last_seen) VALUES ('a1', ?, 'a', 't', 'active', ?)",
      WORKSPACE_ID, Math.floor(now / 1000));
    const due = nextMaintenanceAt(actor.sql)!;
    expect(due).toBeGreaterThan(now + 4 * 60_000);
    expect(due).toBeLessThanOrEqual(now + 5 * 60_000 + 1_000);

    // An unfinished delivery keeps it armed until its expiry, independent of activity.
    actor.sql.exec("UPDATE agents SET status = 'offline' WHERE id = 'a1'");
    expect(nextMaintenanceAt(actor.sql)).toBeNull();
    actor.sql.exec('INSERT INTO file_cleanup_queue (storage_key, delete_after, process_after) VALUES (?, ?, ?)',
      `${WORKSPACE_ID}/f/x`, Math.floor(now / 1000), Math.floor(now / 1000) + 3600);
    expect(nextMaintenanceAt(actor.sql)).toBe((Math.floor(now / 1000) + 3600) * 1000);
  });

  it('arms the alarm at A2A egress leases and task deadlines, not for a queue waiting on its node', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID);
    await call(actor, 'POST', '/v1/workspaces', { name: 'deadlines' });
    actor.sql.raw.pragma('foreign_keys = OFF');
    const nowSeconds = Math.floor(Date.now() / 1000);

    // A pending invocation already dispatched once, with no retry time, waits for
    // its node to reconnect; the sweep does nothing with it.
    actor.sql.exec(
      "INSERT INTO action_invocations (id, workspace_id, action_name, status, dispatch_attempts, created_at) VALUES ('inv1', ?, 'build', 'pending', 1, ?)",
      WORKSPACE_ID, nowSeconds,
    );
    expect(nextMaintenanceAt(actor.sql)).toBeNull();

    // A task queued the same way still expires at its deadline.
    const deadline = new Date((nowSeconds + 600) * 1000).toISOString();
    actor.sql.exec(
      "INSERT INTO action_invocations (id, workspace_id, action_name, status, dispatch_attempts, created_at, task_state) VALUES ('task1', ?, 'build', 'pending', 1, ?, ?)",
      WORKSPACE_ID, nowSeconds, JSON.stringify({ deadline }),
    );
    expect(nextMaintenanceAt(actor.sql)).toBe((nowSeconds + 600) * 1000);
    actor.sql.exec("DELETE FROM action_invocations WHERE id = 'task1'");

    actor.sql.exec(
      "INSERT INTO a2a_egress (id, workspace_id, message_id, target_id, external_url, fingerprint, status, lease_until) VALUES ('e1', ?, 'm1', 't1', 'https://agent.example.com', 'f', 'sending', ?)",
      WORKSPACE_ID, nowSeconds + 120,
    );
    expect(nextMaintenanceAt(actor.sql)).toBe((nowSeconds + 120) * 1000);
  });

  it('bounds a blob delete when the gateway never answers', async () => {
    const never: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    });
    const storage = new SignedUrlFileStorage({ baseUrl: 'https://armadillo.test', secret: 'file-secret', fetch: never, statFetch: never, deleteTimeoutMs: 50 });
    await expect(storage.deleteObjects({ storageKeys: ['w/f/a.txt'] })).rejects.toThrow();
  });

  it('rolls back a failing maintenance group alone, alerts, and commits the rest of the pass', async () => {
    const alerts: Record<string, unknown>[] = [];
    const actor = new FakeWorkspaceActor(WORKSPACE_ID, {
      telemetry: { capture() {}, captureException: (_error, context) => { if (context?.alert) alerts.push(context); } },
    });
    await call(actor, 'POST', '/v1/workspaces', { name: 'doomed-maintenance' });
    // The expiry reaper's write group deletes the workspace's events, then its
    // workspace delete aborts: a group that fails after writing. A later step
    // (ephemeral events) has work of its own: a queued event past its age limit.
    actor.sql.raw.exec(`
      UPDATE workspaces SET expires_at = unixepoch() - 60;
      INSERT INTO workspace_events (workspace_id, seq, type, payload) VALUES ('${WORKSPACE_ID}', 999, 'probe', '{}');
      INSERT INTO _actor_outbound (created_at, method, url, headers, body) VALUES (0, 'POST', 'https://agent.example.com', '[]', NULL);
      CREATE TRIGGER refuse_workspace_delete BEFORE DELETE ON workspaces BEGIN SELECT RAISE(ABORT, 'refused'); END;
    `);

    actor.alarm.at = Date.now();
    await actor.maintain();
    expect(alerts).toEqual([{
      source: 'actor.maintenance',
      alert: 'maintenance_rolled_back',
      workspace_id: WORKSPACE_ID,
      step: 'workspace_expiry',
      write_group: 0,
      error_code: 'SQLITE_CONSTRAINT_TRIGGER',
    }]);
    // The failing group rolled back alone; the later step committed in the same call.
    expect(rows(actor, 'SELECT COUNT(*) AS n FROM workspace_events WHERE seq = 999')).toEqual([{ n: 1 }]);
    expect(rows(actor, 'SELECT COUNT(*) AS n FROM _actor_outbound')).toEqual([{ n: 0 }]);
    // The alarm follows the outstanding deadlines: the expired workspace is still due.
    expect(actor.alarm.at).toBeGreaterThan(Date.now());
    expect(actor.alarm.at).toBeLessThanOrEqual(Date.now() + 5_000);

    actor.sql.raw.exec('DROP TRIGGER refuse_workspace_delete');
    await actor.maintain();
    expect(alerts).toHaveLength(1);
    expect(rows(actor, 'SELECT COUNT(*) AS n FROM workspaces')).toEqual([{ n: 0 }]);
  });

  it('runs the other maintenance steps when KV expiry fails', async () => {
    const alerts: Record<string, unknown>[] = [];
    const actor = new FakeWorkspaceActor(WORKSPACE_ID, {
      telemetry: { capture() {}, captureException: (_error, context) => { if (context?.alert) alerts.push(context); } },
    });
    await call(actor, 'POST', '/v1/workspaces', { name: 'kv-expiry' });
    actor.sql.raw.exec(`
      INSERT INTO _actor_kv (key, value, expires_at) VALUES ('stale', '1', 0);
      INSERT INTO _actor_outbound (created_at, method, url, headers, body) VALUES (0, 'POST', 'https://agent.example.com', '[]', NULL);
      CREATE TRIGGER refuse_kv_delete BEFORE DELETE ON _actor_kv BEGIN SELECT RAISE(ABORT, 'refused'); END;
    `);
    actor.alarm.at = Date.now();
    await actor.maintain();
    expect(alerts.map((alert) => alert.step)).toEqual(['kv_expiry']);
    expect(rows(actor, 'SELECT COUNT(*) AS n FROM _actor_outbound')).toEqual([{ n: 0 }]);
    expect(actor.alarm.at).toBeGreaterThan(Date.now());
  });

  it('requires an actor database with query and transaction (durable-actors >= 0.14.5)', () => {
    expect(() => createActorRuntime({
      sql: { exec: () => [] } as never,
      workspaceId: WORKSPACE_ID,
      baseUrl: 'https://armadillo.test',
      fileSigningSecret: 'file-secret-of-at-least-32-characters',
      outboundFetch: fetch,
      alarm: new FakeAlarm(),
    })).toThrow('the relaycast actor adapter requires durable-actors >= 0.14.5');
  });

  it('bounds the time a maintenance pass spends on blob deletes when the gateway hangs', async () => {
    const hang: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    });
    const actor = new FakeWorkspaceActor(WORKSPACE_ID, { outboundFetch: hang, blobDeleteBudgetMs: 200 });
    await call(actor, 'POST', '/v1/workspaces', { name: 'hung-gateway' });
    for (let i = 0; i < 30; i += 1) {
      actor.sql.exec('INSERT INTO file_cleanup_queue (storage_key, delete_after, process_after) VALUES (?, 0, 0)', `${WORKSPACE_ID}/f${i}/f${i}`);
    }
    const started = Date.now();
    await actor.maintain();
    expect(Date.now() - started).toBeLessThan(2_000);
    // Nothing was lost: the queue keeps every row for the next pass.
    expect(rows(actor, 'SELECT COUNT(*) AS n FROM file_cleanup_queue')).toEqual([{ n: 30 }]);
  });

  it('drains blob cleanup across passes when only part of a batch fits the budget', async () => {
    const deletedCount = new Map<string, number>();
    const slow: typeof fetch = (input, init) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const token = new URL(new Request(input).url).searchParams.get('token')!;
        const key = JSON.parse(atob(token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'))).key as string;
        deletedCount.set(key, (deletedCount.get(key) ?? 0) + 1);
        resolve(new Response(null, { status: 204 }));
      }, 60);
      init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal!.reason); });
    });
    const actor = new FakeWorkspaceActor(WORKSPACE_ID, { outboundFetch: slow, blobDeleteBudgetMs: 200 });
    await call(actor, 'POST', '/v1/workspaces', { name: 'slow-gateway' });
    for (let i = 0; i < 10; i += 1) {
      actor.sql.exec('INSERT INTO file_cleanup_queue (storage_key, delete_after, process_after) VALUES (?, 0, 0)', `${WORKSPACE_ID}/f${i}/f${i}`);
    }
    const queued = () => (rows(actor, 'SELECT COUNT(*) AS n FROM file_cleanup_queue')[0] as { n: number }).n;
    const sizes = [queued()];
    for (let pass = 0; pass < 10 && queued() > 0; pass += 1) {
      actor.sql.exec('UPDATE file_cleanup_queue SET process_after = 0');
      await actor.maintain();
      sizes.push(queued());
    }
    expect(sizes.at(-1)).toBe(0);
    for (let i = 1; i < sizes.length; i += 1) expect(sizes[i]).toBeLessThan(sizes[i - 1]);
    expect(sizes.length).toBeGreaterThan(2);
    expect([...deletedCount.values()].every((count) => count === 1)).toBe(true);
    expect(deletedCount.size).toBe(10);
  });

  it('refuses invalid maintenance durations at construction', () => {
    expect(() => new FakeWorkspaceActor(WORKSPACE_ID, { blobDeleteBudgetMs: 0 })).toThrow(/blobDeleteBudgetMs/);
    expect(() => new FakeWorkspaceActor(WORKSPACE_ID, { config: { maxUploadBytes: Number.NaN } })).toThrow(/maxUploadBytes/);
  });

  it('verifies the stored size through the gateway when an upload completes', async () => {
    const statted: string[] = [];
    const actor = new FakeWorkspaceActor(WORKSPACE_ID, {
      outboundFetch: async (input, init) => {
        statted.push(`${init?.method} ${new URL(new Request(input).url).pathname}`);
        return new Response(null, { status: 200, headers: { 'x-relaycast-object-size': '3' } });
      },
    });
    const { alice } = await workspaceWithAgents(actor);
    const upload = await call<{ id: string }>(actor, 'POST', '/v1/files/upload', { filename: 'a.txt', content_type: 'text/plain', size_bytes: 5 }, alice);
    const complete = await call(actor, 'POST', `/v1/files/${upload.json.data.id}/complete`, {}, alice);
    expect(complete.status).toBe(409);
    expect(complete.json.error?.code).toBe('upload_size_mismatch');
    expect(statted).toEqual(['HEAD /_relayfiles']);
  });

  describe("the gateway's stored-size record (fileStored)", () => {
    // An actor pod that cannot resolve or reach the public origin (customer VPC egress).
    const unreachable = () => {
      const attempts: string[] = [];
      const outboundFetch: typeof globalThis.fetch = async (input, init) => {
        attempts.push(`${init?.method} ${new URL(new Request(input).url).pathname}`);
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
      };
      return { attempts, outboundFetch };
    };

    async function pendingUpload(actor: FakeWorkspaceActor, alice: string, size = 5) {
      const upload = await call<{ id: string; upload_url: string }>(actor, 'POST', '/v1/files/upload', { filename: 'a.txt', content_type: 'text/plain', size_bytes: size }, alice);
      expect(upload.status).toBe(201);
      const token = await verifyFileToken(FAKE_FILE_SECRET, new URL(upload.json.data.upload_url).searchParams.get('token'));
      return { id: upload.json.data.id, key: token!.key };
    }

    it('completes an upload without any stat transport once the gateway recorded it', async () => {
      const { attempts, outboundFetch } = unreachable();
      const actor = new FakeWorkspaceActor(WORKSPACE_ID, { outboundFetch });
      const { alice } = await workspaceWithAgents(actor);
      const { id, key } = await pendingUpload(actor, alice);

      expect(await actor.fileStored(key, 5)).toEqual({ recorded: true });
      // A retried PUT reports again: the record is refreshed, not refused.
      expect(await actor.fileStored(key, 5)).toEqual({ recorded: true });
      expect(rows(actor, 'SELECT COUNT(*) AS n FROM _actor_kv WHERE key = ?', `${FILE_STORED_KV_PREFIX}${key}`)).toEqual([{ n: 1 }]);
      const [record] = rows(actor, 'SELECT value, expires_at FROM _actor_kv WHERE key = ?', `${FILE_STORED_KV_PREFIX}${key}`);
      expect(record?.value).toBe('5');
      expect(Number(record?.expires_at)).toBeGreaterThan(Date.now() + 3600 * 1000);
      expect(Number(record?.expires_at)).toBeLessThanOrEqual(Date.now() + FILE_STORED_TTL_SECONDS * 1000);

      const complete = await call<{ id: string; size_bytes: number }>(actor, 'POST', `/v1/files/${id}/complete`, {}, alice);
      expect(complete.status).toBe(200);
      expect(complete.json.data).toMatchObject({ id, size_bytes: 5 });
      expect(attempts).toEqual([]);
      // A completed file takes no further record.
      expect(await actor.fileStored(key, 5)).toEqual({ recorded: false });
    });

    it('still verifies the recorded size against the declared one', async () => {
      const { attempts, outboundFetch } = unreachable();
      const actor = new FakeWorkspaceActor(WORKSPACE_ID, { outboundFetch });
      const { alice } = await workspaceWithAgents(actor);
      const { id, key } = await pendingUpload(actor, alice);
      await actor.fileStored(key, 3);
      const complete = await call(actor, 'POST', `/v1/files/${id}/complete`, {}, alice);
      expect(complete.status).toBe(409);
      expect(complete.json.error?.code).toBe('upload_size_mismatch');
      expect(attempts).toEqual([]);
    });

    // The stat fallback serves only gateways that predate fileStored (rolling deploys).
    it('falls back to the gateway stat without a record, failing as before when the origin is unreachable', async () => {
      const { attempts, outboundFetch } = unreachable();
      const actor = new FakeWorkspaceActor(WORKSPACE_ID, { outboundFetch });
      const { alice } = await workspaceWithAgents(actor);
      const { id } = await pendingUpload(actor, alice);
      const complete = await call(actor, 'POST', `/v1/files/${id}/complete`, {}, alice);
      expect(complete.status).toBe(500);
      expect(attempts).toEqual(['HEAD /_relayfiles']);
      expect(rows(actor, 'SELECT status FROM files WHERE id = ?', id)).toEqual([{ status: 'pending' }]);
    });

    it('asks the gateway again once the record has expired', async () => {
      const statted: string[] = [];
      const actor = new FakeWorkspaceActor(WORKSPACE_ID, {
        outboundFetch: async (input, init) => {
          statted.push(`${init?.method} ${new URL(new Request(input).url).pathname}`);
          return new Response(null, { status: 404 });
        },
      });
      const { alice } = await workspaceWithAgents(actor);
      const { id, key } = await pendingUpload(actor, alice);
      await actor.fileStored(key, 5);
      actor.sql.exec('UPDATE _actor_kv SET expires_at = ? WHERE key = ?', Date.now() - 1, `${FILE_STORED_KV_PREFIX}${key}`);
      const complete = await call(actor, 'POST', `/v1/files/${id}/complete`, {}, alice);
      expect(complete.status).toBe(409);
      expect(complete.json.error?.code).toBe('upload_incomplete');
      expect(statted).toEqual(['HEAD /_relayfiles']);
    });

    it("refuses another workspace's key and invalid arguments, and records nothing without a pending upload", async () => {
      const actor = new FakeWorkspaceActor(WORKSPACE_ID);
      const { alice } = await workspaceWithAgents(actor);
      const { id, key } = await pendingUpload(actor, alice);
      const foreign = key.replace(WORKSPACE_ID, '241764880589606913');
      await expect(actor.fileStored(foreign, 5)).rejects.toThrow(/another workspace/);
      await expect(actor.fileStored(`${WORKSPACE_ID}/../a`, 5)).rejects.toThrow(/storage key/);
      await expect(actor.fileStored(`${WORKSPACE_ID}/${id}`, 5)).rejects.toThrow(/storage key/);
      for (const size of [0, -1, 1.5, Number.NaN]) await expect(actor.fileStored(key, size)).rejects.toThrow();
      expect(await actor.fileStored(`${WORKSPACE_ID}/999/a.txt`, 5)).toEqual({ recorded: false });
      // A deleted file's key takes no record either.
      expect((await call(actor, 'DELETE', `/v1/files/${id}`, undefined, alice)).status).toBeLessThan(300);
      expect(await actor.fileStored(key, 5)).toEqual({ recorded: false });
      expect(rows(actor, 'SELECT key FROM _actor_kv WHERE key LIKE ?', `${FILE_STORED_KV_PREFIX}%`)).toEqual([]);
    });
  });

  it('arms the alarm when an idempotency record expires', async () => {
    const actor = new FakeWorkspaceActor(WORKSPACE_ID);
    await call(actor, 'POST', '/v1/workspaces', { name: 'kv-expiry' });
    actor.sql.exec('DELETE FROM _actor_kv');
    expect(nextMaintenanceAt(actor.sql)).toBeNull();
    const expiresAt = Date.now() + 3_600_000;
    actor.sql.exec("INSERT INTO _actor_kv (key, value, expires_at) VALUES ('idem', 'v', ?)", expiresAt);
    expect(nextMaintenanceAt(actor.sql)).toBe(Math.floor(expiresAt / 1000) * 1000);
  });

  it('queues ephemeral events during a request and sends them from maintenance', async () => {
    const sent: string[] = [];
    const actor = new FakeWorkspaceActor(WORKSPACE_ID, {
      outboundFetch: async (input) => {
        sent.push(new Request(input).url);
        return new Response('ok');
      },
    });
    await workspaceWithAgents(actor);
    const ephemeral = actor.runtime.deps.config!.ephemeralEventFetch!;
    await actor.sql.atomic(async () => {
      const response = await ephemeral('https://hooks.example.com/push', { method: 'POST', body: '{"type":"typing"}' });
      expect(response.status).toBe(202);
    });
    expect(sent).toEqual([]);
    expect(nextMaintenanceAt(actor.sql)).not.toBeNull();
    await actor.maintain();
    expect(sent).toEqual(['https://hooks.example.com/push']);
    expect(actor.sql.exec('SELECT COUNT(*) AS n FROM _actor_outbound')).toEqual([{ n: 0 }]);
  });

  it.each([true, false])('uses the live signal gate (%s) when actor maintenance drains a queued DM', async enabled => {
    const posts: { url: string; body: unknown }[] = [];
    let failSignalOnce = true;
    const actor = new FakeWorkspaceActor(WORKSPACE_ID, {
      config: { subscriptionSignalsEnabled: true },
      outboundFetch: async (input, init) => {
        posts.push({ url: String(input), body: JSON.parse(String(init?.body)) });
        if (String(input).endsWith('/signal') && failSignalOnce) {
          failSignalOnce = false;
          return new Response(null, { status: 503 });
        }
        return new Response(null, { status: 204 });
      },
    });
    const { alice, key } = await workspaceWithAgents(actor);
    const url = 'https://hooks.example.com/';
    const events = ['dm.received'];
    const path = '/v1/subscriptions';
    expect((await call(actor, 'POST', path, { events, url: url + 'full' }, key)).status).toBe(201);
    expect((await call(actor, 'POST', path + '/signal', {
      events, url: url + 'signal', payload_mode: 'signal',
    }, key)).status).toBe(201);
    expect((await call(actor, 'POST', '/v1/dm', { to: 'bob', text: 'private' }, alice)).status).toBe(201);
    expect(posts).toEqual([]);

    // Rollback can happen after enqueue but before the alarm runs.
    actor.runtime.deps.config!.subscriptionSignalsEnabled = enabled;
    const capabilities = await call(actor, 'GET', path + '/capabilities', undefined, key);
    expect(capabilities.json.data).toEqual({ payload_modes: enabled ? ['full', 'signal'] : ['full'] });
    await actor.maintain();
    expect(posts.filter(post => post.url === url + 'signal')).toEqual(
      enabled ? [{ url: url + 'signal', body: { type: 'event.available' } }] : [],
    );
    expect(posts.filter(post => post.url === url + 'full')).toMatchObject([{ body: { type: 'dm.received' } }]);
    if (enabled) {
      // Advance the retry without sleeping, then run the next alarm after an actor restart.
      actor.sql.exec("UPDATE pending_events SET process_after = 0 WHERE status = 'pending'");
      actor.sql.exec("UPDATE webhook_deliveries SET next_attempt_at = 0 WHERE status = 'pending'");
      posts.length = 0;
      await actor.restart().maintain();
      expect(posts).toEqual([{ url: url + 'signal', body: { type: 'event.available' } }]);
    }
  });

  it('sends outbound HTTP from maintenance only to public HTTPS destinations', async () => {
    const sent: string[] = [];
    const actor = new FakeWorkspaceActor(WORKSPACE_ID, {
      outboundFetch: async (input) => {
        sent.push(new Request(input).url);
        return new Response('ok');
      },
    });
    await workspaceWithAgents(actor);
    const outbound = actor.runtime.deps.config!.outboundWebhookFetch!;
    await expect(outbound('https://hooks.example.com/a')).rejects.toThrow(/deferred to actor maintenance/);
    const ephemeral = actor.runtime.deps.config!.ephemeralEventFetch!;
    await actor.sql.atomic(async () => {
      await ephemeral('http://169.254.169.254/latest', { method: 'POST' });
      await ephemeral('https://10.0.0.1/hook', { method: 'POST' });
    });
    await actor.maintain();
    expect(sent).toEqual([]);
  });

  it('signs upload size and type, and deletes blobs through the gateway from maintenance', async () => {
    const requests: { method: string; url: string }[] = [];
    const actor = new FakeWorkspaceActor(WORKSPACE_ID, {
      outboundFetch: async (input, init) => {
        requests.push({ method: init?.method ?? 'GET', url: new Request(input).url });
        return new Response(null, { status: 204 });
      },
    });
    await call(actor, 'POST', '/v1/workspaces', { name: 'blobs' });
    const { files } = actor.runtime.deps;
    const { uploadUrl } = await files.createUploadUrl({ storageKey: `${WORKSPACE_ID}/f1/a.txt`, contentType: 'text/plain', sizeBytes: 5 });
    const token = new URL(uploadUrl).searchParams.get('token');
    expect(await verifyFileToken(FAKE_FILE_SECRET, token)).toMatchObject({ op: 'put', size: 5, type: 'text/plain' });

    await expect(files.deleteObjects!({ storageKeys: [`${WORKSPACE_ID}/f1/a.txt`] })).rejects.toThrow(/deferred/);
    expect(requests).toEqual([]);
    actor.sql.exec('INSERT INTO file_cleanup_queue (storage_key, delete_after, process_after) VALUES (?, 0, 0)', `${WORKSPACE_ID}/f1/a.txt`);
    await actor.maintain();
    expect(requests.map((request) => request.method)).toEqual(['DELETE']);
    const deleteToken = new URL(requests[0].url).searchParams.get('token');
    expect(await verifyFileToken(FAKE_FILE_SECRET, deleteToken)).toMatchObject({ op: 'delete', key: `${WORKSPACE_ID}/f1/a.txt` });
  });

  it('defers outbound HTTP to maintenance and arms the alarm', async () => {
    const fetched: string[] = [];
    const actor = new FakeWorkspaceActor(WORKSPACE_ID, {
      outboundFetch: async (input) => {
        fetched.push(String(input));
        return new Response('ok');
      },
    });
    await workspaceWithAgents(actor);
    expect(actor.alarm.at).not.toBeNull();
    await actor.maintain();
    expect(fetched).toEqual([]);
  });
});

describe('workspace actor raw reads', () => {
  it('answers raw-SQL reads (the inbox) with objects, not positional tuples', async () => {
    const actor = new FakeWorkspaceActor('241764880589606998');
    const { key, alice, bob } = await workspaceWithAgents(actor);
    expect((await call(actor, 'POST', '/v1/channels', { name: 'ops' }, alice)).status).toBe(201);
    expect((await call(actor, 'POST', '/v1/channels/ops/join', {}, bob)).status).toBe(200);
    const posted = await call<{ id: string }>(actor, 'POST', '/v1/channels/ops/messages', { text: 'hi @bob' }, alice);
    expect((await call(actor, 'POST', `/v1/messages/${posted.json.data.id}/reactions`, { emoji: 'tada' }, bob)).status).toBe(201);
    const inbox = await call<{ unread_channels: unknown[]; recent_reactions: unknown[] }>(actor, 'GET', '/v1/inbox', undefined, alice);
    expect(inbox.status).toBe(200);
    expect(key).toBeTruthy();
    const bobInbox = await call<{ unread_channels: unknown[] }>(actor, 'GET', '/v1/inbox', undefined, bob);
    expect(bobInbox.json.data.unread_channels).toEqual([{ channel_name: 'ops', unread_count: 1 }]);
    expect(inbox.json.data.recent_reactions).toEqual([expect.objectContaining({ channel_name: 'ops', emoji: 'tada', agent_name: 'bob' })]);
  });
});
