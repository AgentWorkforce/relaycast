import { describe, expect, it } from 'vitest';
import { refusesCredential, restrictToArCredentials } from '../../../auth/credentials.js';
import { sha256Hex } from '../../../lib/crypto.js';
import { migrationPlan } from '../../migration/plan.js';
import { blockDigest, normalizeValue, tableDigest, type MigrationRow, type TableDigest } from '../../migration/rows.js';
import { SocketGrantSchema, isSocketGrant, type ActorRuntimeOptions } from '../index.js';
import type { ActorHttpRequest } from '../http.js';
import { FakeWorkspaceActor, jsonRequest } from './fakeActor.js';

/** A workspace id per test: the engine caches channel lookups per workspace in the process. */
let nextWorkspace = 241764880589606914n;
const RUN = 'run-0001-legacy';

/** One legacy credential of each kind, as a deployment that minted `legacy` issued them. */
const LEGACY = {
  workspace: `rk_live_${'1a'.repeat(16)}`,
  agent: `at_live_${'2b'.repeat(16)}`,
  node: `nt_live_${'3c'.repeat(24)}`,
  observer: `ot_live_${'4d'.repeat(24)}`,
  webhook: `wh_live_${'5e'.repeat(24)}`,
};

interface Envelope<T> { ok: boolean; data: T; error?: { code: string; message: string } }

async function call<T>(actor: FakeWorkspaceActor, method: string, path: string, body?: unknown, token?: string) {
  const response = await actor.handle(jsonRequest(method, path, body, token));
  return { status: response.status, json: (response.body ? JSON.parse(response.body) : null) as Envelope<T> };
}

function upgradeRequest(path: string, token: string): ActorHttpRequest {
  return {
    method: 'GET',
    url: `https://armadillo.test${path}?token=${encodeURIComponent(token)}`,
    headers: [['upgrade', 'websocket'], ['connection', 'Upgrade']],
    body: null,
  };
}

/**
 * A workspace as a legacy deployment holds it: every credential hash is the
 * hash of a legacy credential. Built on an actor (the schema is the same), then
 * the hashes are swapped, which is all that distinguishes the two families at rest.
 */
async function legacySource() {
  const id = String(nextWorkspace++);
  const source = new FakeWorkspaceActor(id);
  const created = await call<{ api_key: string }>(source, 'POST', '/v1/workspaces', { name: 'armadillo' });
  expect(created.status).toBe(201);
  const key = created.json.data.api_key;
  const alice = await call<{ token: string }>(source, 'POST', '/v1/agents', { name: 'alice' }, key);
  expect(alice.status).toBe(201);
  expect((await call(source, 'POST', '/v1/channels', { name: 'ops' }, alice.json.data.token)).status).toBe(201);
  const posted = await call(source, 'POST', '/v1/channels/ops/messages', { text: 'before the move' }, alice.json.data.token);
  expect(posted.status, JSON.stringify(posted.json)).toBe(201);
  const node = await call<{ token: string }>(source, 'POST', '/v1/nodes', { node_id: 'broker-1', name: 'broker-1', capabilities: [] }, key);
  expect(node.status, JSON.stringify(node.json)).toBeLessThan(300);
  const observer = await call<{ id: string; token: string }>(source, 'POST', '/v1/observer-tokens', {
    name: 'tap', scopes: ['stream:read', 'messages:read'],
  }, key);
  expect(observer.status).toBe(201);
  const webhook = await call<{ webhook_id: string; token: string }>(source, 'POST', '/v1/webhooks', { name: 'ci', channel: 'ops' }, key);
  expect(webhook.status).toBe(201);

  const swap = async (table: string, column: string, from: string, to: string) => {
    const changed = source.sql.raw.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(await sha256Hex(to), await sha256Hex(from));
    expect(changed.changes, table).toBe(1);
  };
  await swap('workspaces', 'api_key_hash', key, LEGACY.workspace);
  await swap('agents', 'token_hash', alice.json.data.token, LEGACY.agent);
  await swap('nodes', 'token_hash', node.json.data.token, LEGACY.node);
  await swap('observer_tokens', 'token_hash', observer.json.data.token, LEGACY.observer);
  await swap('webhooks', 'token_hash', webhook.json.data.token, LEGACY.webhook);
  return { source, webhookId: webhook.json.data.webhook_id, observerId: observer.json.data.id };
}

async function importInto(source: FakeWorkspaceActor, options: Partial<ActorRuntimeOptions>) {
  const target = new FakeWorkspaceActor(source.id, options);
  const step = async (body: unknown) => {
    const response = await target.importData(body);
    expect(response.status, response.body).toBeLessThan(300);
  };
  await step({ op: 'begin', run_id: RUN, tables: migrationPlan().map((table) => ({ name: table.name, columns: [...table.columns] })) });
  const manifest: Record<string, TableDigest> = {};
  for (const table of migrationPlan()) {
    const rows = (source.sql.raw.prepare(
      `SELECT rowid, ${table.columns.map((column) => `"${column}"`).join(', ')} FROM "${table.name}" ORDER BY rowid`,
    ).raw(true).all() as unknown[][]).map((row) =>
      row.map((value, index) => normalizeValue(table.name, String(index), value)) as MigrationRow);
    if (rows.length > 0) await step({ op: 'chunk', run_id: RUN, table: table.name, seq: 0, rows });
    manifest[table.name] = await tableDigest(rows.length > 0 ? [await blockDigest(rows)] : [], rows.length);
  }
  await step({ op: 'finish', run_id: RUN, manifest });
  return { target, open: () => step({ op: 'open', run_id: RUN }) };
}

describe('legacy credentials on an imported workspace actor', () => {
  it('authenticates each legacy credential kind against the imported hashes when the host opts in', async () => {
    const { source, webhookId } = await legacySource();
    const { target, open } = await importInto(source, { acceptLegacyCredentials: true });
    // Not before the import is opened.
    expect((await call(target, 'GET', '/v1/agents', undefined, LEGACY.workspace)).status).toBe(503);
    await open();

    const agents = await call<{ name: string }[]>(target, 'GET', '/v1/agents', undefined, LEGACY.workspace);
    expect(agents.status, JSON.stringify(agents.json)).toBe(200);
    expect(agents.json.data.map((agent) => agent.name)).toContain('alice');
    const history = await call<{ text: string }[]>(target, 'GET', '/v1/channels/ops/messages', undefined, LEGACY.agent);
    expect(history.status).toBe(200);
    expect(history.json.data.map((message) => message.text)).toContain('before the move');
    expect((await call(target, 'POST', '/v1/channels/ops/messages', { text: 'after the move' }, LEGACY.agent)).status).toBe(201);
    const observed = await call<unknown[]>(target, 'GET', '/v1/channels/ops/messages', undefined, LEGACY.observer);
    expect(observed.status, JSON.stringify(observed.json)).toBe(200);
    const hooked = await call(target, 'POST', `/v1/hooks/${webhookId}`, { text: 'build passed' }, LEGACY.webhook);
    expect(hooked.status, JSON.stringify(hooked.json)).toBeLessThan(300);

    // The socket probes answer a grant, and the gateway's socket attaches with it.
    const nodeProbe = await target.handle(upgradeRequest('/v1/node/ws', LEGACY.node));
    expect(nodeProbe.status, nodeProbe.body).toBe(200);
    expect(isSocketGrant(nodeProbe)).toBe(true);
    const nodeGrant = SocketGrantSchema.parse(JSON.parse(nodeProbe.body)).data.metadata;
    expect(nodeGrant).toMatchObject({ kind: 'node', workspace_id: source.id, node_id: 'broker-1' });
    expect((await target.connect(nodeGrant, { asIs: true })).state).toBe('open');
    const observerProbe = await target.handle(upgradeRequest('/v1/ws', LEGACY.observer));
    expect(observerProbe.status, observerProbe.body).toBe(200);
    expect(isSocketGrant(observerProbe)).toBe(true);
    const observerGrant = SocketGrantSchema.parse(JSON.parse(observerProbe.body)).data.metadata;
    expect(observerGrant).toMatchObject({ kind: 'observer', workspace_id: source.id });
    expect((await target.connect(observerGrant, { asIs: true })).state).toBe('open');

    // A legacy credential the workspace does not hold is still refused, of every kind.
    expect((await call(target, 'GET', '/v1/agents', undefined, `rk_live_${'0'.repeat(32)}`)).status).toBe(401);
    expect((await call(target, 'GET', '/v1/channels', undefined, `at_live_${'0'.repeat(32)}`)).status).toBe(401);
    expect((await target.handle(upgradeRequest('/v1/node/ws', `nt_live_${'0'.repeat(48)}`))).status).toBe(401);
    expect((await target.handle(upgradeRequest('/v1/ws', `ot_live_${'0'.repeat(48)}`))).status).toBe(401);
    expect((await call(target, 'POST', `/v1/hooks/${webhookId}`, { text: 'x' }, `wh_live_${'0'.repeat(48)}`)).status).toBe(401);

    // It survives an actor restart, and the rest of an ar_ deployment is unchanged.
    const restarted = target.restart();
    const again = await restarted.handle(jsonRequest('GET', '/v1/agents', undefined, LEGACY.workspace));
    expect(again.status).toBe(200);
    expect(new Headers(again.headers).get('deprecation')).toBeNull();
    expect((await call(restarted, 'POST', '/v1/credentials/upgrade', undefined, LEGACY.workspace)).status).toBe(404);
  });

  it('mints ar_ credentials on an imported workspace, and a rotation ends the legacy one', async () => {
    const { source } = await legacySource();
    const { target, open } = await importInto(source, { acceptLegacyCredentials: true, config: { allowWorkspaceKeyRotation: true } });
    await open();

    const bob = await call<{ token: string }>(target, 'POST', '/v1/agents', { name: 'bob' }, LEGACY.workspace);
    expect(bob.status).toBe(201);
    expect(bob.json.data.token).toMatch(/^ar_ag_/);
    expect((await call(target, 'GET', '/v1/channels', undefined, bob.json.data.token)).status).toBe(200);
    const node = await call<{ token: string }>(target, 'POST', '/v1/nodes', { node_id: 'broker-2', name: 'broker-2', capabilities: [] }, LEGACY.workspace);
    expect(node.json.data.token).toMatch(/^ar_nd_/);
    expect(isSocketGrant(await target.handle(upgradeRequest('/v1/node/ws', node.json.data.token)))).toBe(true);

    // An agent rolling its own legacy token over is handed an ar_ one.
    const rolled = await call<{ token: string }>(target, 'POST', '/v1/agents/alice/rotate-token', {}, LEGACY.agent);
    expect(rolled.status, JSON.stringify(rolled.json)).toBe(200);
    expect(rolled.json.data.token).toMatch(/^ar_ag_/);
    expect((await call(target, 'GET', '/v1/channels', undefined, rolled.json.data.token)).status).toBe(200);

    const rotated = await call<{ api_key: string }>(target, 'POST', '/v1/workspace/rotate-key', { grace_seconds: 0 }, LEGACY.workspace);
    expect(rotated.status, JSON.stringify(rotated.json)).toBe(200);
    expect(rotated.json.data.api_key).toMatch(/^ar_ws_/);
    expect((await call(target, 'GET', '/v1/agents', undefined, rotated.json.data.api_key)).status).toBe(200);
    expect((await call(target, 'GET', '/v1/agents', undefined, LEGACY.workspace)).status).toBe(401);
    // The other imported credentials are untouched by it.
    expect(isSocketGrant(await target.handle(upgradeRequest('/v1/ws', LEGACY.observer)))).toBe(true);
  });

  it('answers 401 for every legacy credential when the option is off', async () => {
    const { source, webhookId } = await legacySource();
    const { target, open } = await importInto(source, {});
    await open();

    expect((await call(target, 'GET', '/v1/agents', undefined, LEGACY.workspace)).status).toBe(401);
    expect((await call(target, 'GET', '/v1/channels', undefined, LEGACY.agent)).status).toBe(401);
    expect((await call(target, 'GET', '/v1/channels/ops/messages', undefined, LEGACY.observer)).status).toBe(401);
    expect((await call(target, 'POST', `/v1/hooks/${webhookId}`, { text: 'x' }, LEGACY.webhook)).status).toBe(401);
    for (const [path, token] of [['/v1/node/ws', LEGACY.node], ['/v1/ws', LEGACY.observer]] as const) {
      const probe = await target.handle(upgradeRequest(path, token));
      expect(probe.status, path).toBe(401);
      expect(isSocketGrant(probe)).toBe(false);
    }
  });

  it('never accepts a legacy credential on a workspace created on the actor, even with the option on', async () => {
    // The same rows and hashes, but no import: this workspace was created here.
    const { source: actor, webhookId } = await legacySource();
    const created = new FakeWorkspaceActor(actor.id, { acceptLegacyCredentials: true }, { sql: actor.sql, alarm: actor.alarm, sockets: actor.sockets });

    expect((await call(created, 'GET', '/v1/agents', undefined, LEGACY.workspace)).status).toBe(401);
    expect((await call(created, 'GET', '/v1/channels', undefined, LEGACY.agent)).status).toBe(401);
    expect((await call(created, 'POST', `/v1/hooks/${webhookId}`, { text: 'x' }, LEGACY.webhook)).status).toBe(401);
    expect((await created.handle(upgradeRequest('/v1/node/ws', LEGACY.node))).status).toBe(401);
    expect((await created.handle(upgradeRequest('/v1/ws', LEGACY.observer))).status).toBe(401);
  });
});

describe('refusesCredential', () => {
  it('admits only a legacy-shaped token through the imported-workspace exception', () => {
    const open = {};
    restrictToArCredentials(open, { acceptLegacy: () => true });
    expect(refusesCredential(open, LEGACY.workspace)).toBe(false);
    expect(refusesCredential(open, 'not-a-credential')).toBe(true);
    expect(refusesCredential(open, 'ar_ws_malformed')).toBe(true);

    const closed = {};
    restrictToArCredentials(closed);
    expect(refusesCredential(closed, LEGACY.workspace)).toBe(true);
    expect(refusesCredential(closed, 'not-a-credential')).toBe(true);

    // A deployment that is not restricted leaves every token to its auth provider.
    expect(refusesCredential({}, 'not-a-credential')).toBe(false);
  });
});
