import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createWorkspace, makeNodeStack, registerAgent, type TestStack } from './harness.js';
import { agents, directDmIdempotency, messages, pendingEvents, senderIncarnations, workspaceEvents } from '../../db/tables.js';
import { cleanupDirectDmIdempotency } from '../../engine/a2aEgress.js';
import { requireTransactionCapability, type TransactionCapability } from '../../ports/database.js';
import type { SenderEnrollmentQuery, SenderIncarnationConfig } from '../../ports/senderIncarnation.js';
const vector = JSON.parse(readFileSync(new URL('../fixtures/op-sender-v3.json', import.meta.url), 'utf8'));
const privateKey = createPrivateKey({ key: Buffer.from(vector.test_private_key_pkcs8, 'base64url'), type: 'pkcs8', format: 'der' });
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const pub = (key: KeyObject) => createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');

describe('qualified OP sender admission', () => {
  let stack: TestStack, workspace: Awaited<ReturnType<typeof createWorkspace>>, alice: Awaited<ReturnType<typeof registerAgent>>, bob: Awaited<ReturnType<typeof registerAgent>>;
  let controlDown = false, translator: string | null = null;
  let enrolledKeys: Set<string>;
  let intercept: ((q: SenderEnrollmentQuery) => Promise<void>) | undefined;
  beforeEach(async () => {
    controlDown = false; translator = null; intercept = undefined; enrolledKeys = new Set([vector.public_key]);
    const config: SenderIncarnationConfig = { audience: 'https://engine.example', translators: [{ id: 'gate-test', keyId: 'key-test', keyBase64url: vector.translation_key, workspaceIds: [] }], resolveEnrollment: async (q) => {
      if (controlDown || q.workspace_id !== workspace.workspaceId || q.agent_id !== alice.agentId || q.approved_enrollment_ref !== 'approved-test' || !enrolledKeys.has(q.runtime_public_key)) throw new Error('PRIVATE-CONTROL-FAILURE');
      if (intercept) await intercept(q);
      const now = Date.now();
      return { active: true, enrollment_ref: 'approved-test', revision: 'revision-1', workspace_id: workspace.workspaceId, agent_id: alice.agentId, logical_runtime_id: 'operator-enrolled-logical-runtime', runtime_public_key: q.runtime_public_key, allowed_translator_id: translator, observed_at: new Date(now).toISOString(), valid_until: new Date(now + 45000).toISOString() };
    } };
    stack = makeNodeStack({ senderIncarnations: config });
    workspace = await createWorkspace(stack.app, 'op-source-test');
    config.translators![0]!.workspaceIds = [workspace.workspaceId];
    alice = await registerAgent(stack.app, workspace.workspaceKey, 'alice');
    bob = await registerAgent(stack.app, workspace.workspaceKey, 'bob');
  });
  afterEach(async () => { await stack?.close(); });
  async function request(path: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await stack.app.request(path, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body) });
    return { response, json: await response.json() as any };
  }
  async function enroll(operation: 'enroll' | 'renew' | 'retire' = 'enroll', expected: string | null = null, key: KeyObject = privateKey, requestId: string = crypto.randomUUID()) {
    const input = { operation, enrollment_request_id: requestId, approved_enrollment_ref: 'approved-test', runtime_public_key: pub(key), expected_current_id: expected };
    const c = await request('/v1/agent/sender-incarnation/challenge', alice.token, input);
    expect(c.response.status).toBe(200);
    const d = c.json.data;
    const transcript = JSON.stringify(['relaycast.op-sender.enrollment.v3', operation, d.workspace_id, d.agent_id, requestId, 'approved-test', expected ?? '', pub(key), d.challenge_id, d.challenge]);
    const proof = { ...input, challenge_id: d.challenge_id, signature: sign(null, Buffer.from(transcript), key).toString('base64url') };
    const result = await request('/v1/agent/sender-incarnation/enroll', alice.token, proof);
    return { ...result, proof };
  }
  function proofHeaders(epoch: string, body: string, key: string = crypto.randomUUID(), path = '/v1/dm', signing = privateKey) {
    const p = { v: 3, workspace_id: workspace.workspaceId, agent_id: alice.agentId, incarnation_id: epoch, request_key: key, method: 'POST', path, body_sha256: digest(body) };
    const transcript = JSON.stringify(['relaycast.op-sender.intent.v3', p.workspace_id, p.agent_id, epoch, key, 'POST', path, p.body_sha256]);
    return { headers: { 'Idempotency-Key': key, 'Relay-Sender-Incarnation': epoch, 'Relay-Sender-Proof': encode({ ...p, signature: sign(null, Buffer.from(transcript), signing).toString('base64url') }) }, originalHash: digest(transcript), proof: p };
  }
  async function observer(scope = 'credential-intake:read', filters = { include_dms: true }) {
    const result = await request('/v1/observer-tokens', workspace.workspaceKey, { name: crypto.randomUUID(), scopes: [scope, 'dms:read'], filters });
    expect(result.response.status).toBe(201);
    return result.json.data.token as string;
  }
  it('requires explicit current authority and possession, then binds original DM without leaking text', async () => {
    const e = await enroll(); expect(e.response.status).toBe(200);
    const epoch = e.json.data.sender_incarnation.id;
    const body = JSON.stringify({ to: 'bob', text: 'approved test request' });
    const { headers } = proofHeaders(epoch, body);
    const sent = await request('/v1/dm', alice.token, body, headers);
    expect(sent.response.status).toBe(201);
    const read = await request(`/v1/messages/${sent.json.data.id}/sender-incarnation`, await observer());
    expect(read.response.status).toBe(200);
    expect(read.json.data).toMatchObject({ status: 'bound', agent_id: alice.agentId, registration_epoch: epoch, logical_runtime_id: 'operator-enrolled-logical-runtime', content: { unchanged: true, accepted_text_sha256: digest('approved test request') } });
    expect(JSON.stringify(read.json)).not.toContain('approved test request');
    const copiedBearer = await request('/v1/dm', alice.token, body, { ...headers, 'Relay-Sender-Proof': encode({ ...JSON.parse(Buffer.from(headers['Relay-Sender-Proof'], 'base64url').toString()), signature: 'A'.repeat(86) }) });
    expect(copiedBearer.response.status).toBe(403);
  });
  it('keeps exact enrollment retry stable, same-key renewal stable, replacement terminal and cross-generation request reuse conflicting', async () => {
    const e = await enroll(); const epoch = e.json.data.sender_incarnation.id;
    const again = await request('/v1/agent/sender-incarnation/enroll', alice.token, e.proof);
    expect(again.json).toEqual(e.json);
    expect((await enroll('renew', epoch)).json.data.sender_incarnation.id).toBe(epoch);
    const body = JSON.stringify({ to: 'bob', text: 'first accepted' }), frozen = proofHeaders(epoch, body, 'fixed-operation');
    const first = await request('/v1/dm', alice.token, body, frozen.headers); expect(first.response.status).toBe(201);
    const next = generateKeyPairSync('ed25519').privateKey; enrolledKeys.add(pub(next));
    const replacement = await enroll('enroll', epoch, next); expect(replacement.response.status).toBe(200);
    const freshEpoch = replacement.json.data.sender_incarnation.id;
    expect(freshEpoch).not.toBe(epoch);
    expect((await request('/v1/dm', alice.token, body, proofHeaders(freshEpoch, body, 'fixed-operation', '/v1/dm', next).headers)).response.status).toBe(409);
    expect((await request('/v1/dm', alice.token, body, frozen.headers)).json.data.id).toBe(first.json.data.id);
    expect((await enroll('enroll', freshEpoch)).response.status).toBe(409); // retired key cannot revive.
  });
  it('retains replay/tombstone beyond generic TTL and rejects unsigned downgrade and edited content', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const body = JSON.stringify({ to: 'bob', text: 'immutable approved content' }), frozen = proofHeaders(epoch, body, 'retained-operation');
    const first = await request('/v1/dm', alice.token, body, frozen.headers); expect(first.response.status).toBe(201);
    await stack.runtime.deps.db.update(directDmIdempotency).set({ createdAt: new Date(Date.now() - 3 * 86400000) });
    expect(await cleanupDirectDmIdempotency(stack.runtime.deps.db)).toBe(0);
    expect((await request('/v1/dm', alice.token, body, { 'Idempotency-Key': 'retained-operation' })).response.status).toBe(409);
    await stack.runtime.deps.db.update(messages).set({ body: 'changed request' }).where(eq(messages.id, first.json.data.id));
    const projection = await request(`/v1/messages/${first.json.data.id}/sender-incarnation`, await observer());
    expect(projection.json.data.content).toMatchObject({ unchanged: false, accepted_text_sha256: digest('immutable approved content'), current_text_sha256: digest('changed request') });
    await enroll('retire', epoch); controlDown = true;
    expect((await request('/v1/dm', alice.token, body, frozen.headers)).json.data.id).toBe(first.json.data.id);
    await stack.runtime.deps.db.delete(messages).where(eq(messages.id, first.json.data.id));
    expect((await request('/v1/dm', alice.token, body, frozen.headers)).response.status).toBe(410);
    expect((await stack.runtime.deps.db.select().from(directDmIdempotency)).length).toBe(1);
  });
  it('covers DM replies and filters purpose/actor/DM visibility before projection', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const parent = await request('/v1/dm', bob.token, { to: 'alice', text: 'parent' });
    const path = `/v1/messages/${parent.json.data.id}/replies`, body = JSON.stringify({ text: 'qualified reply' });
    const frozen = proofHeaders(epoch, body, 'reply-operation', path);
    const sent = await request(path, alice.token, body, frozen.headers); expect(sent.response.status).toBe(201);
    const projection = `/v1/messages/${sent.json.data.id}/sender-incarnation`;
    expect((await request(projection, await observer())).response.status).toBe(200);
    expect((await request(projection, await observer('messages:read'))).response.status).toBe(403);
    expect((await request(projection, await observer('credential-intake:read', { include_dms: false }))).response.status).toBe(404);
    expect((await request(projection, workspace.workspaceKey)).response.status).toBe(403);
    expect((await request(projection, bob.token)).response.status).toBe(401);
  });
  it('fences retirement after external verification and rolls back the entire fresh admission', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    intercept = async (q) => { if (q.operation === 'send') await stack.runtime.deps.db.update(senderIncarnations).set({ retiredAt: new Date() }).where(eq(senderIncarnations.id, epoch)); };
    const body = JSON.stringify({ to: 'bob', text: 'must never commit' });
    const result = await request('/v1/dm', alice.token, body, proofHeaders(epoch, body).headers);
    expect(result.response.status).toBe(409);
    expect((await stack.runtime.deps.db.select().from(messages))).toHaveLength(0);
    expect((await stack.runtime.deps.db.select().from(directDmIdempotency))).toHaveLength(0);
  });
  it('requires scoped Gate translation of the original proof and rejects target substitution', async () => {
    translator = 'gate-test'; const epoch = (await enroll()).json.data.sender_incarnation.id;
    const original = JSON.stringify({ to: '@bob', text: 'Gate original intent' });
    const final = JSON.stringify({ to: 'bob', text: 'Gate original intent', data: { relaygate: { group: 'allowed' } } });
    const frozen = proofHeaders(epoch, original, 'gate-operation');
    const now = Date.now();
    const t = { v: 3, translator_id: 'gate-test', key_id: 'key-test', audience: 'https://engine.example', purpose: 'op-sender:attest', issued_at: new Date(now).toISOString(), expires_at: new Date(now + 25000).toISOString(), original_proof_sha256: frozen.originalHash, final_path: '/v1/dm', final_body_sha256: digest(final), target_kind: 'agent', target_id: bob.agentId, mapping_revision: 'policy-1-target-bob' };
    const translation = (target: string) => {
      const tr = { ...t, target_id: target };
      const tuple = JSON.stringify(['relaycast.op-sender.translation.v3', tr.translator_id, tr.key_id, tr.audience, tr.purpose, tr.issued_at, tr.expires_at, workspace.workspaceId, alice.agentId, epoch, 'gate-operation', tr.original_proof_sha256, 'POST', tr.final_path, tr.final_body_sha256, tr.target_kind, tr.target_id, tr.mapping_revision]);
      return encode({ ...tr, signature: createHmac('sha256', Buffer.from(vector.translation_key, 'base64url')).update(tuple).digest('base64url') });
    };
    expect((await request('/v1/dm', alice.token, final, frozen.headers)).response.status).toBe(403);
    expect((await request('/v1/dm', alice.token, final, { ...frozen.headers, 'Relay-Sender-Translation': translation(alice.agentId) })).response.status).toBe(403);
    const accepted = await request('/v1/dm', alice.token, final, { ...frozen.headers, 'Relay-Sender-Translation': translation(bob.agentId) });
    expect(accepted.response.status).toBe(201);
    expect((await stack.runtime.deps.db.select().from(messages))).toHaveLength(1);
  });
  it('rejects empty proof headers and legacy-to-qualified key upgrades', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const body = JSON.stringify({ to: 'bob', text: 'legacy operation' });
    expect((await request('/v1/dm', alice.token, body, { 'Relay-Sender-Incarnation': '' })).response.status).toBe(403);
    expect((await request('/v1/dm', alice.token, '\uFEFF' + body, proofHeaders(epoch, body, 'bom-operation').headers)).response.status).toBe(403);
    const legacy = await request('/v1/dm', alice.token, body, { 'Idempotency-Key': 'legacy-key' });
    expect(legacy.response.status).toBe(201);
    expect((await request('/v1/dm', alice.token, body, proofHeaders(epoch, body, 'legacy-key').headers)).response.status).toBe(409);
  });
  it('serializes concurrent identical sends and rejects changed-body reuse without another admission', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const body = JSON.stringify({ to: 'bob', text: 'concurrent original' }), frozen = proofHeaders(epoch, body, 'concurrent-operation');
    const results = await Promise.all([request('/v1/dm', alice.token, body, frozen.headers), request('/v1/dm', alice.token, body, frozen.headers)]);
    expect(results.map((r) => r.response.status)).toEqual([201, 201]);
    expect(results[0]!.json.data.id).toBe(results[1]!.json.data.id);
    const changed = JSON.stringify({ to: 'bob', text: 'different operation' });
    expect((await request('/v1/dm', alice.token, changed, proofHeaders(epoch, changed, 'concurrent-operation').headers)).response.status).toBe(409);
    expect(await stack.runtime.deps.db.select().from(messages)).toHaveLength(1);
  });
  it('fences proof-mode collisions across DM and unsigned reply routes and keeps lifetime records immutable', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const body = JSON.stringify({ to: 'bob', text: 'first' }), frozen = proofHeaders(epoch, body, 'shared-operation');
    const first = await request('/v1/dm', alice.token, body, frozen.headers); expect(first.response.status).toBe(201);
    const path = `/v1/messages/${first.json.data.id}/replies`;
    expect((await request(path, alice.token, { text: 'unsigned collision' }, { 'Idempotency-Key': 'shared-operation' })).response.status).toBe(409);
    await expect(stack.runtime.deps.db.update(directDmIdempotency).set({ fingerprint: 'changed' })).rejects.toThrow();
    await enroll('retire', epoch);
    await expect(stack.runtime.deps.db.update(senderIncarnations).set({ retiredAt: null }).where(eq(senderIncarnations.id, epoch))).rejects.toThrow();
  });
  it.each(['dm', 'reply'])('never exposes an uncommitted %s binding or durable effects before rollback', async (kind) => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const reader = await observer();
    const parent = kind === 'reply' ? await request('/v1/dm', bob.token, { to: 'alice', text: 'committed reply parent' }) : undefined;
    await stack.settle();
    const path = parent ? `/v1/messages/${parent.json.data.id}/replies` : '/v1/dm';
    const body = JSON.stringify({ ...(parent ? {} : { to: 'bob' }), text: 'must roll back with its durable effects' });
    const frozen = proofHeaders(epoch, body, 'rollback-operation', path);
    const baselineMessages = (await stack.runtime.deps.db.select().from(messages)).length;
    const baselineEvents = (await stack.runtime.deps.db.select().from(workspaceEvents)).length;
    const baselinePending = (await stack.runtime.deps.db.select().from(pendingEvents)).length;
    let reached!: () => void, release!: () => void;
    const afterBinding = new Promise<void>((resolve) => { reached = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const db = requireTransactionCapability(stack.runtime.deps.db);
    const original = db.withTransaction.bind(db);
    let paused = false;
    const gatedStatement = (builder: any): any => new Proxy(builder, { get(target, property) {
      if (property === 'then') return (resolve: any, reject: any) => Promise.resolve(target).then(async (result) => {
        if (!paused) { paused = true; reached(); await held; throw new Error('forced rollback before commit'); }
        return result;
      }).then(resolve, reject);
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? (...args: unknown[]) => { const next = value.apply(target, args); return next && typeof next === 'object' ? gatedStatement(next) : next; } : value;
    } });
    db.withTransaction = ((callback: any) => original(async (tx) => callback(new Proxy(tx, { get(target, property) {
      if (property === 'update') return (table: unknown) => {
        const builder = target.update(table as any);
        if (table !== directDmIdempotency) return builder;
        return new Proxy(builder, { get(stage, key) {
          if (key === 'set') return (values: any) => values.senderBinding ? gatedStatement(stage.set(values)) : stage.set(values);
          const value = Reflect.get(stage, key, stage); return typeof value === 'function' ? value.bind(stage) : value;
        } });
      };
      const value = Reflect.get(target, property, target); return typeof value === 'function' ? value.bind(target) : value;
    } })))) as TransactionCapability['withTransaction'];
    try {
      const first = request(path, alice.token, body, frozen.headers);
      await Promise.race([afterBinding, new Promise((_, reject) => setTimeout(() => reject(new Error('binding barrier not reached')), 2000))]);
      // Raw test instrumentation can see the shared connection's pending rows.
      // Qualified public reads must wait for COMMIT/ROLLBACK instead.
      const [ghost] = await db.select().from(directDmIdempotency);
      expect(ghost?.senderBinding).toBeTruthy();
      expect(await db.select().from(workspaceEvents)).toHaveLength(baselineEvents + 1);
      expect(await db.select().from(pendingEvents)).toHaveLength(baselinePending + 1);
      let settled = 0;
      const replay = request(path, alice.token, body, frozen.headers).finally(() => { settled++; });
      const outcome = request('/v1/agent/sender-incarnation/outcome', alice.token, { request_key: 'rollback-operation', incarnation_id: epoch, original_proof_sha256: frozen.originalHash }).finally(() => { settled++; });
      const projection = request(`/v1/messages/${ghost!.messageId}/sender-incarnation`, reader).finally(() => { settled++; });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(settled).toBe(0);
      controlDown = true; release();
      expect((await first).response.status).toBeGreaterThanOrEqual(400);
      expect((await replay).response.status).toBe(503);
      expect((await outcome).json.data).toEqual({ status: 'missing' });
      expect((await projection).response.status).toBe(404);
      expect(await db.select().from(messages)).toHaveLength(baselineMessages);
      expect(await db.select().from(directDmIdempotency)).toHaveLength(0);
      expect(await db.select().from(workspaceEvents)).toHaveLength(baselineEvents);
      expect(await db.select().from(pendingEvents)).toHaveLength(baselinePending);
    } finally { release(); db.withTransaction = original; }
  });
  it('denies missing authority and distinguishes unknown legacy without liveness writes', async () => {
    controlDown = true;
    const e = await enroll(); expect(e.response.status).toBe(503); expect(JSON.stringify(e.json)).not.toContain('PRIVATE-CONTROL');
    const legacy = await request('/v1/dm', alice.token, { to: 'bob', text: 'legacy' });
    const before = await stack.runtime.deps.db.select({ lastSeen: agents.lastSeen }).from(agents).where(eq(agents.id, alice.agentId));
    const projection = await request(`/v1/messages/${legacy.json.data.id}/sender-incarnation`, await observer());
    expect(projection.json.data).toEqual({ status: 'unknown' });
    expect(await stack.runtime.deps.db.select({ lastSeen: agents.lastSeen }).from(agents).where(eq(agents.id, alice.agentId))).toEqual(before);
  });
});
