import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, isNotNull } from 'drizzle-orm';
import { createWorkspace, makeNodeStack, registerAgent, type TestStack } from './harness.js';
import { a2aAgents, agents, deliveries, directDmIdempotency, messages, pendingEvents, senderIncarnations, senderChallenges, workspaceEvents } from '../../db/tables.js';
import { cleanupDirectDmIdempotency } from '../../engine/a2aEgress.js';
import * as dmEngine from '../../engine/dm.js';
import * as sendWait from '../../routes/sendWait.js';
import { buildIdempotencyStorageKey } from '../../middleware/idempotency.js';
import { AsyncLocalStorage } from 'node:async_hooks';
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
  const workloadToken = 'relay_wat_' + 'a'.repeat(43);
  const workloadSender = {
    issuer: 'https://control.example/workload-issuers/fixture', subject: 'fixture-workload',
    ownerId: 'fixture-owner', controlWorkspaceId: 'fixture-workspace', spawnId: 'fixture-spawn',
  };
  let workloadActive = false;
  let workloadSubject = workloadSender.subject;
  let enrolledKeys: Set<string>;
  let intercept: ((q: SenderEnrollmentQuery) => Promise<void>) | undefined;
  beforeEach(async () => {
    controlDown = false; translator = null; intercept = undefined; enrolledKeys = new Set([vector.public_key]);
    workloadActive = false;
    workloadSubject = workloadSender.subject;
    const config: SenderIncarnationConfig = { audience: 'https://engine.example', translators: [{ id: 'gate-test', keyId: 'key-test', keyBase64url: vector.translation_key, workspaceIds: [] }], resolveEnrollment: async (q) => {
      if (controlDown || q.workspace_id !== workspace.workspaceId || q.agent_id !== alice.agentId || q.approved_enrollment_ref !== 'approved-test' || !enrolledKeys.has(q.runtime_public_key)) throw new Error('PRIVATE-CONTROL-FAILURE');
      if (intercept) await intercept(q);
      const now = Date.now();
      return { active: true, enrollment_ref: 'approved-test', revision: 'revision-1', workspace_id: workspace.workspaceId, agent_id: alice.agentId, logical_runtime_id: 'operator-enrolled-logical-runtime', runtime_public_key: q.runtime_public_key, allowed_translator_id: translator, observed_at: new Date(now).toISOString(), valid_until: new Date(now + 45000).toISOString() };
    } };
    stack = makeNodeStack({
      senderIncarnations: config,
      workloadIntrospector: async (token) => workloadActive && token === workloadToken ? {
        workspaceId: workspace.workspaceId, agentId: alice.agentId, scopes: ['relay:message:send'],
        expiresAt: Math.floor(Date.now() / 1000) + 60, sender: { ...workloadSender, subject: workloadSubject },
      } : null,
    });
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
  it('preserves workload attribution on a sender-incarnation-qualified DM', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const body = JSON.stringify({ to: 'bob', text: 'qualified workload message' });
    const { headers } = proofHeaders(epoch, body);
    workloadActive = true;
    const sent = await request('/v1/dm', workloadToken, body, headers);
    expect(sent.response.status).toBe(201);
    expect(sent.json.data).not.toHaveProperty('workload_sender');
    const id = sent.json.data.id;
    workloadSubject = 'replacement-workload';
    const replay = await request('/v1/dm', workloadToken, body, headers);
    expect(replay.response.status).toBe(201);
    expect(replay.json.data.id).toBe(id);
    const reference = { issuer: workloadSender.issuer, subject: workloadSender.subject };
    const recorded = await stack.runtime.deps.db.select().from(messages).where(eq(messages.id, id));
    expect(recorded[0]?.workloadSender).toEqual(reference);
    const proof = await request(`/v1/messages/${id}/sender-incarnation`, await observer());
    expect(proof.json.data).toMatchObject({ status: 'bound', registration_epoch: epoch });
    expect(proof.json.data).not.toHaveProperty('workload_sender');
    const delivery = await request(`/v1/deliveries/by-message/${id}?include_workload_sender=true`, bob.token);
    expect(delivery.json.data.workload_sender).toEqual(reference);
    const history = await request(`/v1/dm/${sent.json.data.conversation_id}/messages?include_workload_sender=true`, bob.token);
    expect(history.json.data).toHaveLength(1);
    expect(history.json.data[0].workload_sender).toEqual(reference);
    const events = await stack.runtime.deps.db.select().from(workspaceEvents).where(eq(workspaceEvents.type, 'dm.received'));
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(workloadSender.ownerId);
    expect(JSON.stringify(events)).not.toContain(workloadSender.controlWorkspaceId);
    expect(JSON.stringify(events)).not.toContain(workloadSender.spawnId);
    workloadActive = false;
    expect((await request('/v1/dm', workloadToken, body, headers)).response.status).toBe(401);
    expect(await stack.runtime.deps.db.select().from(messages)).toHaveLength(1);
  });
  it('requires explicit current authority and possession, then binds original DM without leaking text', async () => {
    const e = await enroll(); expect(e.response.status).toBe(200);
    const epoch = e.json.data.sender_incarnation.id;
    const body = JSON.stringify({ to: 'bob', text: 'approved test request' });
    const { headers } = proofHeaders(epoch, body);
    const sent = await request('/v1/dm', alice.token, body, headers);
    expect(sent.response.status).toBe(201);
    const recovered = await request('/v1/agent/sender-incarnation/outcome', alice.token, { request_key: headers['Idempotency-Key'], incarnation_id: epoch, original_proof_sha256: proofHeaders(epoch, body, headers['Idempotency-Key']).originalHash });
    expect(recovered.json.data.outcome.delivery.id).toBe(sent.json.data.delivery.id);
    expect(recovered.json.data.outcome).not.toHaveProperty('_delivery');
    const read = await request(`/v1/messages/${sent.json.data.id}/sender-incarnation`, await observer());
    expect(read.response.status).toBe(200);
    expect(read.json.data).toMatchObject({ status: 'bound', agent_id: alice.agentId, registration_epoch: epoch, logical_runtime_id: 'operator-enrolled-logical-runtime', content: { unchanged: true, accepted_text_sha256: digest('approved test request') } });
    expect(JSON.stringify(read.json)).not.toContain('approved test request');
    const copiedBearer = await request('/v1/dm', alice.token, body, { ...headers, 'Relay-Sender-Proof': encode({ ...JSON.parse(Buffer.from(headers['Relay-Sender-Proof'], 'base64url').toString()), signature: 'A'.repeat(86) }) });
    expect(copiedBearer.response.status).toBe(403);
  });
  it('binds a guarded DM proof to its path and recipient ID, with exact replay', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const path = '/v1/dm/guarded';
    const body = JSON.stringify({ to: 'bob', expected_recipient_id: bob.agentId, text: 'guarded qualified request' });
    const frozen = proofHeaders(epoch, body, 'guarded-qualified', path);
    const sent = await request(path, alice.token, body, frozen.headers);
    expect(sent.response.status).toBe(201);
    expect((await request(path, alice.token, body, frozen.headers)).json.data.id).toBe(sent.json.data.id);
    const mismatched = JSON.stringify({ to: 'bob', expected_recipient_id: alice.agentId, text: 'wrong target' });
    const rejected = await request(path, alice.token, mismatched, proofHeaders(epoch, mismatched, 'guarded-mismatch', path).headers);
    expect(rejected.response.status).toBe(409);
    expect(rejected.json.error.code).toBe('recipient_identity_mismatch');
    expect((await request('/v1/dm', alice.token, body, frozen.headers)).response.status).toBe(400);
    expect((await stack.runtime.deps.db.select().from(messages)).map((message) => message.body)).toEqual(['guarded qualified request']);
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
  it('rolls back a direct qualified DM when name reuse changes the planned recipient', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const replacement = await registerAgent(stack.app, workspace.workspaceKey, 'replacement');
    await stack.settle();
    const priorEvents = await stack.runtime.deps.db.select().from(workspaceEvents);
    const resolve = dmEngine.resolveDirectRecipient;
    const spy = vi.spyOn(dmEngine, 'resolveDirectRecipient').mockImplementationOnce(async (...args) => {
      const planned = await resolve(...args);
      const tx = args[0];
      // Deterministically model the mapping changing between lock planning and
      // sendDm's second resolution; the new holder must never be committed.
      await tx.update(agents).set({ name: 'retired-bob' }).where(eq(agents.id, bob.agentId));
      await tx.update(agents).set({ name: 'bob' }).where(eq(agents.id, replacement.agentId));
      return planned;
    });
    const body = JSON.stringify({ to: 'bob', text: 'must not reach replacement' });
    try {
      const result = await request('/v1/dm', alice.token, body, proofHeaders(epoch, body, 'recipient-reused').headers);
      expect(result.response.status).toBe(403);
      expect(result.json.error.code).toBe('sender_incarnation_invalid');
      await stack.settle();
      expect(await stack.runtime.deps.db.select().from(messages)).toHaveLength(0);
      expect(await stack.runtime.deps.db.select().from(pendingEvents)).toHaveLength(0);
      expect(await stack.runtime.deps.db.select().from(workspaceEvents)).toEqual(priorEvents);
      expect(await stack.runtime.deps.db.select().from(directDmIdempotency)).toHaveLength(0);
    } finally { spy.mockRestore(); }
  });
  it('retains replay/tombstone beyond generic TTL and rejects unsigned downgrade and edited content', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const body = JSON.stringify({ to: 'bob', text: 'immutable approved content' }), frozen = proofHeaders(epoch, body, 'retained-operation');
    const first = await request('/v1/dm', alice.token, body, frozen.headers); expect(first.response.status).toBe(201);
    await stack.runtime.deps.db.update(directDmIdempotency).set({ createdAt: new Date(Date.now() - 3 * 86400000) });
    expect(await cleanupDirectDmIdempotency(stack.runtime.deps.db)).toBe(1); // expired content-free namespace only
    expect((await request('/v1/dm', alice.token, body, { 'Idempotency-Key': 'retained-operation' })).response.status).toBe(409);
    await stack.runtime.deps.db.update(messages).set({ body: 'changed request' }).where(eq(messages.id, first.json.data.id));
    const projection = await request(`/v1/messages/${first.json.data.id}/sender-incarnation`, await observer());
    expect(projection.json.data.content).toMatchObject({ unchanged: false, accepted_text_sha256: digest('immutable approved content'), current_text_sha256: digest('changed request') });
    await enroll('retire', epoch); controlDown = true;
    expect((await request('/v1/dm', alice.token, body, frozen.headers)).json.data.id).toBe(first.json.data.id);
    await stack.runtime.deps.db.delete(messages).where(eq(messages.id, first.json.data.id));
    expect((await request('/v1/dm', alice.token, body, frozen.headers)).response.status).toBe(410);
    const [tombstone] = await stack.runtime.deps.db.select().from(directDmIdempotency).where(isNotNull(directDmIdempotency.senderBinding));
    expect(tombstone.response).toEqual({});
    expect(tombstone.senderBinding).toMatchObject({ registration_epoch: epoch });
    expect(JSON.stringify(tombstone)).not.toContain('immutable approved content');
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
  it('keeps qualified reply channel context in committed events and live fanout exactly once', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const parent = await request('/v1/dm', bob.token, { to: 'alice', text: 'parent' });
    await stack.settle();
    const stream = vi.spyOn(stack.runtime.deps.realtime, 'publishToWorkspaceStream');
    try {
      const path = `/v1/messages/${parent.json.data.id}/replies`;
      const body = JSON.stringify({ text: 'context-preserving reply' });
      const frozen = proofHeaders(epoch, body, 'channel-context', path);
      const sent = await request(path, alice.token, body, frozen.headers);
      expect(sent.response.status).toBe(201);
      await stack.settle();
      const channelId = sent.json.data.channel_id;
      expect(channelId).toBeTypeOf('string');
      const rows = (await stack.runtime.deps.db.select().from(workspaceEvents)).filter((row) => row.type === 'thread.reply');
      expect(rows).toHaveLength(1);
      expect(rows[0]!.channelId).toBe(channelId);
      expect(JSON.parse(rows[0]!.payload)).toMatchObject({ type: 'thread.reply', channel_id: channelId });
      expect(stream.mock.calls.filter(([q]) => q.event.type === 'thread.reply')).toHaveLength(1);
      expect(stream.mock.calls.find(([q]) => q.event.type === 'thread.reply')![0].event).toMatchObject({ channel_id: channelId });
      expect((await request(path, alice.token, body, frozen.headers)).json.data.id).toBe(sent.json.data.id);
      await stack.settle();
      expect(stream.mock.calls.filter(([q]) => q.event.type === 'thread.reply')).toHaveLength(1);
    } finally { stream.mockRestore(); }
  });
  it.each([true, false, undefined])('preserves qualified reply intent %s through storage, projection and exact retry', async (replyRequired) => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const input = { to: 'bob', text: 'signed reply intent', ...(replyRequired === undefined ? {} : { reply_required: replyRequired }) };
    const body = JSON.stringify(input);
    const frozen = proofHeaders(epoch, body, 'qualified-reply-intent');
    const sent = await request('/v1/dm', alice.token, body, frozen.headers);
    expect(sent.response.status).toBe(201);
    const id = sent.json.data.id;
    const facts = () => stack.runtime.deps.db.select({ id: messages.id, replyRequired: messages.replyRequired }).from(messages);
    expect(await facts()).toEqual([{ id, replyRequired: replyRequired ?? null }]);
    expect(sent.json.data).not.toHaveProperty('reply_required');
    await stack.settle();
    const legacy = await request('/v1/deliveries', bob.token);
    expect(legacy.response.status).toBe(200);
    expect(legacy.json.data).toHaveLength(1);
    expect(legacy.json.data[0].message).not.toHaveProperty('reply_required');
    const projected = await request('/v1/deliveries?include_reply_intent=true', bob.token);
    expect(projected.response.status).toBe(200);
    expect(projected.json.data).toHaveLength(1);
    expect(projected.json.data[0].message.id).toBe(id);
    if (replyRequired === undefined) expect(projected.json.data[0].message).not.toHaveProperty('reply_required');
    else expect(projected.json.data[0].message).toHaveProperty('reply_required', replyRequired);
    const replay = await request('/v1/dm', alice.token, body, frozen.headers);
    expect(replay.response.status).toBe(201);
    expect(replay.json.data.id).toBe(id);
    for (const changed of [true, false, undefined].filter(value => value !== replyRequired)) {
      const changedBody = JSON.stringify({ to: 'bob', text: 'signed reply intent', ...(changed === undefined ? {} : { reply_required: changed }) });
      const conflict = await request('/v1/dm', alice.token, changedBody, proofHeaders(epoch, changedBody, 'qualified-reply-intent').headers);
      expect(conflict.response.status).toBe(409);
    }
    expect(await facts()).toEqual([{ id, replyRequired: replyRequired ?? null }]);
  });
  it('freezes qualified wait_ms bytes while exact replays recover the original request', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const body = JSON.stringify({ to: 'bob', text: 'frozen wait budget', wait_ms: 0 });
    const frozen = proofHeaders(epoch, body, 'wait-budget');
    const first = await request('/v1/dm', alice.token, body, frozen.headers);
    expect(first.response.status).toBe(201);
    const changed = JSON.stringify({ to: 'bob', text: 'frozen wait budget', wait_ms: 1 });
    expect((await request('/v1/dm', alice.token, changed, proofHeaders(epoch, changed, 'wait-budget').headers)).response.status).toBe(409);
    expect((await request('/v1/dm', alice.token, body, frozen.headers)).json.data.id).toBe(first.json.data.id);
    expect(await stack.runtime.deps.db.select().from(messages)).toHaveLength(1);
  });
  it('advertises the persisted whole-second challenge deadline, including its final fractional window', async () => {
    const start = Math.floor(Date.now() / 1000) * 1000 + 123;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(start));
    try {
      const input = { operation: 'enroll', enrollment_request_id: crypto.randomUUID(), approved_enrollment_ref: 'approved-test', runtime_public_key: pub(privateKey), expected_current_id: null };
      const c = await request('/v1/agent/sender-incarnation/challenge', alice.token, input);
      expect(c.response.status).toBe(200);
      const d = c.json.data;
      const [stored] = await stack.runtime.deps.db.select().from(senderChallenges).where(eq(senderChallenges.id, d.challenge_id));
      expect(d.expires_at).toBe(stored!.expiresAt.toISOString());
      expect(Date.parse(d.expires_at) % 1000).toBe(0);
      const secondInput = { ...input, enrollment_request_id: crypto.randomUUID() };
      const unused = (await request('/v1/agent/sender-incarnation/challenge', alice.token, secondInput)).json.data;
      vi.setSystemTime(new Date(Date.parse(d.expires_at) - 1));
      const transcript = JSON.stringify(['relaycast.op-sender.enrollment.v3', input.operation, d.workspace_id, d.agent_id, input.enrollment_request_id, 'approved-test', '', pub(privateKey), d.challenge_id, d.challenge]);
      const result = await request('/v1/agent/sender-incarnation/enroll', alice.token, { ...input, challenge_id: d.challenge_id, signature: sign(null, Buffer.from(transcript), privateKey).toString('base64url') });
      expect(result.response.status).toBe(200);
      vi.setSystemTime(new Date(Date.parse(unused.expires_at)));
      const expiredTranscript = JSON.stringify(['relaycast.op-sender.enrollment.v3', secondInput.operation, unused.workspace_id, unused.agent_id, secondInput.enrollment_request_id, 'approved-test', '', pub(privateKey), unused.challenge_id, unused.challenge]);
      const expired = await request('/v1/agent/sender-incarnation/enroll', alice.token, { ...secondInput, challenge_id: unused.challenge_id, signature: sign(null, Buffer.from(expiredTranscript), privateKey).toString('base64url') });
      expect(expired.response.status).toBe(403);
      expect((await stack.runtime.deps.db.select().from(senderChallenges).where(eq(senderChallenges.id, unused.challenge_id)))[0].consumedAt).toBeNull();
    } finally { vi.useRealTimers(); }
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
    const translation = (target: string, expired = false, requestKey = 'gate-operation', originalHash = frozen.originalHash) => {
      const tr = { ...t, target_id: target, original_proof_sha256: originalHash, ...(expired ? { issued_at: new Date(now - 60000).toISOString(), expires_at: new Date(now - 35000).toISOString() } : {}) };
      const tuple = JSON.stringify(['relaycast.op-sender.translation.v3', tr.translator_id, tr.key_id, tr.audience, tr.purpose, tr.issued_at, tr.expires_at, workspace.workspaceId, alice.agentId, epoch, requestKey, tr.original_proof_sha256, 'POST', tr.final_path, tr.final_body_sha256, tr.target_kind, tr.target_id, tr.mapping_revision]);
      return encode({ ...tr, signature: createHmac('sha256', Buffer.from(vector.translation_key, 'base64url')).update(tuple).digest('base64url') });
    };
    expect((await request('/v1/dm', alice.token, final, frozen.headers)).response.status).toBe(403);
    expect((await request('/v1/dm', alice.token, final, { ...frozen.headers, 'Relay-Sender-Translation': translation(alice.agentId) })).response.status).toBe(403);
    const tampered = JSON.parse(Buffer.from(translation(bob.agentId), 'base64url').toString());
    tampered.expires_at = new Date(now + 24000).toISOString(); // Still fresh, but no new HMAC.
    expect((await request('/v1/dm', alice.token, final, { ...frozen.headers, 'Relay-Sender-Translation': encode(tampered) })).response.status).toBe(403);
    expect(await stack.runtime.deps.db.select().from(messages)).toHaveLength(0);
    const accepted = await request('/v1/dm', alice.token, final, { ...frozen.headers, 'Relay-Sender-Translation': translation(bob.agentId) });
    expect(accepted.response.status).toBe(201);
    controlDown = true;
    const replay = await request('/v1/dm', alice.token, final, { ...frozen.headers, 'Relay-Sender-Translation': translation(bob.agentId, true) });
    expect(replay.response.status).toBe(201); expect(replay.json.data.id).toBe(accepted.json.data.id);
    expect(replay.response.headers.get('Idempotency-Replayed')).toBe('true');
    const fresh = proofHeaders(epoch, original, 'expired-new-operation');
    expect((await request('/v1/dm', alice.token, final, { ...fresh.headers, 'Relay-Sender-Translation': translation(bob.agentId, true, 'expired-new-operation', fresh.originalHash) })).response.status).toBe(403);
    expect((await stack.runtime.deps.db.select().from(messages))).toHaveLength(1);
  });
  it('reports invalid capture proofs as expected client refusals without unhandled error logs', async () => {
    const logs: Array<{ level: string; message: string }> = [];
    stack.runtime.deps.config.logExport = (record) => { logs.push(record); };
    const rejected = await request('/v1/dm', alice.token, { to: 'bob', text: 'must not become a server error' }, { 'Relay-Sender-Proof': 'incomplete' });
    expect(rejected.response.status).toBe(403);
    expect(rejected.json.error.code).toBe('sender_incarnation_invalid');
    await stack.settle();
    expect(logs.some((record) => record.message === 'Unhandled request error')).toBe(false);
    expect(logs.some((record) => record.level === 'error')).toBe(false);
  });
  it('rejects empty proof headers and legacy-to-qualified key upgrades', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const raw = JSON.stringify({ to: 'bob', text: 'strict qualification' });
    const valid = proofHeaders(epoch, raw);
    const emptyTranslation = await request('/v1/dm', alice.token, raw, { ...valid.headers, 'Relay-Sender-Translation': '' });
    expect(emptyTranslation.response.status).toBe(403);
    expect(emptyTranslation.json.error).toMatchObject({ code: 'sender_incarnation_invalid', message: 'Empty sender translation' });
    expect((await request('/v1/dm?', alice.token, raw, valid.headers)).response.status).toBe(403);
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
    const readerContext = new AsyncLocalStorage<string>();
    const readerSignals = new Map<string, () => void>();
    const readersEntered = Promise.all(['replay', 'outcome', 'projection'].map(label => new Promise<void>(resolve => readerSignals.set(label, resolve))));
    const observedTransaction: typeof original = (callback) => {
      const label = readerContext.getStore();
      if (label) readerSignals.get(label)?.(); // Before SQLite's gate wait or PG's isolated transaction.
      return original(callback);
    };
    let paused = false;
    let ghostMessageId: string | null = null;
    const gatedStatement = (builder: any, tx: any): any => new Proxy(builder, { get(target, property) {
      if (property === 'then') return (resolve: any, reject: any) => Promise.resolve(target).then(async (result) => {
        if (!paused) {
          paused = true;
          // Inspect the owning transaction, never a separate PG connection.
          const [ghost] = await tx.select().from(directDmIdempotency).where(isNotNull(directDmIdempotency.senderBinding));
          expect(ghost?.senderBinding).toBeTruthy();
          expect(await tx.select().from(workspaceEvents)).toHaveLength(baselineEvents + 1);
          expect(await tx.select().from(pendingEvents)).toHaveLength(baselinePending + 1);
          ghostMessageId = ghost.messageId;
          reached(); await held; throw new Error('forced rollback before commit');
        }
        return result;
      }).then(resolve, reject);
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? (...args: unknown[]) => { const next = value.apply(target, args); return next && typeof next === 'object' ? gatedStatement(next, tx) : next; } : value;
    } });
    db.withTransaction = ((callback: any) => observedTransaction(async (tx) => callback(new Proxy(tx, { get(target, property) {
      if (property === 'update') return (table: unknown) => {
        const builder = target.update(table as any);
        if (table !== directDmIdempotency) return builder;
        return new Proxy(builder, { get(stage, key) {
          if (key === 'set') return (values: any) => values.senderBinding ? gatedStatement(stage.set(values), target) : stage.set(values);
          const value = Reflect.get(stage, key, stage); return typeof value === 'function' ? value.bind(stage) : value;
        } });
      };
      const value = Reflect.get(target, property, target); return typeof value === 'function' ? value.bind(target) : value;
    } })))) as TransactionCapability['withTransaction'];
    try {
      const first = request(path, alice.token, body, frozen.headers);
      await Promise.race([afterBinding, new Promise((_, reject) => setTimeout(() => reject(new Error('binding barrier not reached')), 2000))]);
      // SQLite serializes public reads; PG may immediately return an isolated
      // missing/404 snapshot. Either way, no uncommitted success may escape.
      // A PG duplicate can resolve authority before waiting on the actor lock.
      // Refuse fresh admission explicitly so a post-rollback new send cannot
      // masquerade as the receipt recovery this test is inspecting.
      intercept = async (q) => { if (q.operation === 'send') { await held; throw new Error('fixture refuses fresh admission'); } };
      const replay = readerContext.run('replay', () => request(path, alice.token, body, frozen.headers));
      const outcome = readerContext.run('outcome', () => request('/v1/agent/sender-incarnation/outcome', alice.token, { request_key: 'rollback-operation', incarnation_id: epoch, original_proof_sha256: frozen.originalHash }));
      const projection = readerContext.run('projection', () => request(`/v1/messages/${ghostMessageId!}/sender-incarnation`, reader));
      await Promise.race([readersEntered, new Promise((_, reject) => setTimeout(() => reject(new Error('reader gates not entered while binding held')), 2000))]);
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
  it('scrubs copied qualified reply content at message deletion while retaining its no-reissue tombstone', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const parent = await request('/v1/dm', bob.token, { to: 'alice', text: 'retained parent' });
    const path = `/v1/messages/${parent.json.data.id}/replies`;
    const body = JSON.stringify({ text: 'sensitive accepted reply', data: { marker: 'private reply metadata' } });
    const frozen = proofHeaders(epoch, body, 'deleted-reply', path);
    const first = await request(path, alice.token, body, frozen.headers);
    expect(first.response.status).toBe(201);
    const db = stack.runtime.deps.db;
    await db.delete(messages).where(eq(messages.id, first.json.data.id));
    const [tombstone] = await db.select().from(directDmIdempotency).where(isNotNull(directDmIdempotency.senderBinding));
    expect(tombstone.response).toEqual({});
    expect(tombstone.senderBinding).toMatchObject({ registration_epoch: epoch });
    expect(JSON.stringify(tombstone)).not.toContain('sensitive accepted reply');
    expect(JSON.stringify(tombstone)).not.toContain('private reply metadata');
    expect((await request(path, alice.token, body, frozen.headers)).response.status).toBe(410);
  });
  it('removes only one bounded batch of expired unused challenges and preserves exact retry witnesses', async () => {
    const accepted = await enroll();
    const epoch = accepted.json.data.sender_incarnation.id;
    const db = stack.runtime.deps.db;
    const old = new Date(Date.now() - 120000);
    await db.update(senderChallenges).set({ expiresAt: old });
    await db.insert(senderChallenges).values(Array.from({ length: 101 }, (_, i) => ({ id: `expired-${String(i).padStart(3, '0')}`, workspaceId: workspace.workspaceId, agentId: alice.agentId, fingerprint: 'unused', challenge: 'unused', expiresAt: old })));
    const input = { operation: 'renew', enrollment_request_id: 'cleanup-canary', approved_enrollment_ref: 'approved-test', runtime_public_key: vector.public_key, expected_current_id: epoch };
    expect((await request('/v1/agent/sender-incarnation/challenge', alice.token, input)).response.status).toBe(200);
    const remaining = await db.select().from(senderChallenges);
    expect(remaining.filter((c) => c.consumedAt === null && c.expiresAt.getTime() < Date.now())).toHaveLength(1);
    const replay = await request('/v1/agent/sender-incarnation/enroll', alice.token, accepted.proof);
    expect(replay.response.status).toBe(200);
    expect(replay.json.data.sender_incarnation.id).toBe(epoch);
  });
  it('terminally retires historical epochs when retention hard-deletes the actor', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const db = stack.runtime.deps.db;
    await db.delete(agents).where(eq(agents.id, alice.agentId));
    const [historical] = await db.select().from(senderIncarnations).where(eq(senderIncarnations.id, epoch));
    expect(historical.retiredAt).not.toBeNull();
    expect(historical.fence).toBe(1);
  });
  it('marks a durable unsigned reply replay and skips fresh-send hooks when its KV receipt was lost', async () => {
    const parent = await request('/v1/dm', bob.token, { to: 'alice', text: 'unsigned parent' });
    await stack.settle();
    const kv = stack.runtime.deps.kv;
    const originalGet = kv.get.bind(kv), originalPut = kv.put.bind(kv);
    kv.get = async (key) => key.startsWith('idem:v1:') ? null : originalGet(key);
    kv.put = async (key, value, options) => { if (key.startsWith('idem:v1:')) throw new Error('fixture lost KV receipt'); await originalPut(key, value, options); };
    try {
      const path = `/v1/messages/${parent.json.data.id}/replies`;
      const headers = { 'Idempotency-Key': 'unsigned-lost-receipt' };
      const first = await request(path, alice.token, { text: 'one unsigned reply' }, headers);
      expect(first.response.status).toBe(201);
      await stack.settle();
      const baseline = (await stack.runtime.deps.db.select().from(workspaceEvents)).length;
      const second = await request(path, alice.token, { text: 'one unsigned reply' }, headers);
      expect(second.response.status).toBe(201);
      expect(second.response.headers.get('Idempotency-Replayed')).toBe('true');
      expect(second.json.data.id).toBe(first.json.data.id);
      await stack.settle();
      expect(await stack.runtime.deps.db.select().from(workspaceEvents)).toHaveLength(baseline);
      expect((await stack.runtime.deps.db.select().from(messages)).filter((m) => m.body === 'one unsigned reply')).toHaveLength(1);
    } finally { kv.get = originalGet; kv.put = originalPut; }
  });
  it.each(['outer', 'inner'])('retries a fully rolled-back %s deadlock without duplicating acceptance effects', async (stage) => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const db = requireTransactionCapability(stack.runtime.deps.db);
    const original = db.withTransaction.bind(db);
    let failedMessageId: string | undefined, rollbacks = 0;
    db.withTransaction = ((callback: any) => original(async (tx) => {
      const wrap = (builder: any): any => new Proxy(builder, { get(target, property) {
        if (property === 'then') return (resolve: any, reject: any) => Promise.resolve(target).then((rows: any) => {
          if (!rollbacks) { rollbacks++; failedMessageId = rows?.[0]?.id; throw Object.assign(new Error('fixture nested deadlock'), { code: '40P01' }); }
          return rows;
        }).then(resolve, reject);
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? (...args: unknown[]) => { const next = value.apply(target, args); return next && typeof next === 'object' ? wrap(next) : next; } : value;
      } });
      const inner = stage === 'inner' ? new Proxy(tx, { get(target, property) {
        if (property === 'insert') return (table: unknown) => table === messages ? wrap(target.insert(table as any)) : target.insert(table as any);
        const value = Reflect.get(target, property, target); return typeof value === 'function' ? value.bind(target) : value;
      } }) : tx;
      const result = await callback(inner);
      const [claim] = await tx.select().from(directDmIdempotency).where(isNotNull(directDmIdempotency.senderBinding));
      if (stage === 'outer' && rollbacks === 0 && claim?.senderBinding) {
        rollbacks++; failedMessageId = claim.messageId;
        throw Object.assign(new Error('fixture deadlock'), { code: '40P01', severity: 'ERROR' });
      }
      return result;
    })) as TransactionCapability['withTransaction'];
    try {
      const body = JSON.stringify({ to: 'bob', text: 'outer retry survives' });
      const result = await request('/v1/dm', alice.token, body, proofHeaders(epoch, body, 'deadlock-retry').headers);
      expect(result.response.status).toBe(201);
      expect(rollbacks).toBe(1);
      expect(result.json.data.id).not.toBe(failedMessageId);
      expect(await db.select().from(directDmIdempotency).where(isNotNull(directDmIdempotency.senderBinding))).toHaveLength(1);
      expect((await db.select().from(messages)).filter((m) => m.body === 'outer retry survives')).toHaveLength(1);
      expect((await db.select().from(workspaceEvents)).filter((event) => event.type === 'dm.received')).toHaveLength(1);
    } finally { db.withTransaction = original; }
  });
  it('preserves unsigned reply parent scopes and original TTL while fencing qualified key upgrades', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const p1 = await request('/v1/dm', bob.token, { to: 'alice', text: 'parent one' });
    const p2 = await request('/v1/dm', bob.token, { to: 'alice', text: 'parent two' });
    const kv = stack.runtime.deps.kv, originalGet = kv.get.bind(kv), originalPut = kv.put.bind(kv);
    const ttls: number[] = [];
    kv.get = async (key) => key.startsWith('idem:v1:') ? null : originalGet(key);
    kv.put = async (key, value, options) => { if (key.startsWith('idem:v1:')) { if (!key.endsWith(':lock')) ttls.push(options!.expirationTtl!); return; } await originalPut(key, value, options); };
    try {
      const key = 'same-key-two-parent-scopes', h = { 'Idempotency-Key': key };
      const path1 = `/v1/messages/${p1.json.data.id}/replies`, path2 = `/v1/messages/${p2.json.data.id}/replies`;
      const first = await request(path1, alice.token, { text: 'first parent response' }, h);
      const second = await request(path2, alice.token, { text: 'second parent response' }, h);
      expect(first.response.status).toBe(201); expect(second.response.status).toBe(201);
      expect(first.json.data.id).not.toBe(second.json.data.id);
      const db = stack.runtime.deps.db;
      await db.update(directDmIdempotency).set({ createdAt: new Date(Date.now() - 2 * 3600000) }).where(eq(directDmIdempotency.messageId, first.json.data.id));
      const recovered = await request(path1, alice.token, { text: 'first parent response' }, h);
      expect(recovered.response.headers.get('Idempotency-Replayed')).toBe('true');
      expect(recovered.json.data.id).toBe(first.json.data.id);
      expect(ttls.at(-1)).toBeLessThanOrEqual(22 * 3600);
      expect(ttls.at(-1)).toBeGreaterThan(21 * 3600);
      await db.update(directDmIdempotency).set({ createdAt: new Date(Date.now() - 3 * 86400000) }).where(eq(directDmIdempotency.messageId, first.json.data.id));
      const fresh = await request(path1, alice.token, { text: 'fresh use after expiry' }, h);
      expect(fresh.response.status).toBe(201); expect(fresh.json.data.id).not.toBe(first.json.data.id);
      const unchangedOtherParent = await request(path2, alice.token, { text: 'second parent response' }, h);
      expect(unchangedOtherParent.json.data.id).toBe(second.json.data.id);
      const qualifiedBody = JSON.stringify({ to: 'bob', text: 'cannot upgrade this legacy key' });
      expect((await request('/v1/dm', alice.token, qualifiedBody, proofHeaders(epoch, qualifiedBody, key).headers)).response.status).toBe(409);
    } finally { kv.get = originalGet; kv.put = originalPut; }
  });
  it('allows a fresh qualified operation after an unbound direct claim expires without reinterpreting the legacy message', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id, key = 'expired-direct-upgrade';
    const legacy = await request('/v1/dm', alice.token, { to: 'bob', text: 'legacy original' }, { 'Idempotency-Key': key });
    expect(legacy.response.status).toBe(201);
    await stack.runtime.deps.db.update(directDmIdempotency).set({ createdAt: new Date(Date.now() - 3 * 86400000) });
    const kv = stack.runtime.deps.kv, originalGet = kv.get.bind(kv);
    kv.get = async (cacheKey) => cacheKey.startsWith('idem:v1:') ? null : originalGet(cacheKey);
    try {
      const body = JSON.stringify({ to: 'bob', text: 'fresh signed operation after expiry' });
      const qualified = await request('/v1/dm', alice.token, body, proofHeaders(epoch, body, key).headers);
      expect(qualified.response.status).toBe(201); expect(qualified.json.data.id).not.toBe(legacy.json.data.id);
      expect((await request(`/v1/messages/${legacy.json.data.id}/sender-incarnation`, await observer())).json.data.status).toBe('unknown');
    } finally { kv.get = originalGet; }
  });
  it('recovers semantically identical unsigned replies from SQL after losing the KV receipt', async () => {
    const parent = await request('/v1/dm', bob.token, { to: 'alice', text: 'parent' });
    const id = parent.json.data.id, path = `/v1/messages/${id}/replies`, key = 'unsigned-json-parity';
    const headers = { 'Idempotency-Key': key };
    const first = await request(path, alice.token, '{"text":"same","data":{"n":1}}', headers);
    expect(first.response.status).toBe(201);
    const kvKey = await buildIdempotencyStorageKey(workspace.workspaceId, alice.agentId, `thread-reply:${id}`, key);
    await stack.runtime.deps.kv.delete(kvKey);
    await stack.runtime.deps.kv.delete(`${kvKey}:lock`);
    const recovered = await request(path, alice.token, '{ "data": {"n":1}, "text": "same" }', headers);
    expect(recovered.response.status).toBe(201);
    expect(recovered.json.data.id).toBe(first.json.data.id);
    await stack.runtime.deps.kv.delete(kvKey);
    await stack.runtime.deps.kv.delete(`${kvKey}:lock`);
    expect((await request(path, alice.token, { text: 'changed', data: { n: 1 } }, headers)).response.status).toBe(409);
    expect(await stack.runtime.deps.db.select().from(messages)).toHaveLength(2);
  });
  it.each(['dm', 'reply'])('recovers a verified qualified %s receipt without resolving fresh delivery policy', async (kind) => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const parent = kind === 'reply' ? await request('/v1/dm', bob.token, { to: 'alice', text: 'parent' }) : undefined;
    const path = parent ? `/v1/messages/${parent.json.data.id}/replies` : '/v1/dm';
    const body = JSON.stringify({ ...(parent ? {} : { to: 'bob' }), text: 'policy-protected receipt' });
    const frozen = proofHeaders(epoch, body, 'policy-replay', path);
    const first = await request(path, alice.token, body, frozen.headers);
    expect(first.response.status).toBe(201);
    const resolve = vi.fn().mockRejectedValue(new Error('fixture policy unavailable'));
    stack.runtime.deps.config.workspaceDelivery = { resolve };
    const recovered = await request(path, alice.token, body, frozen.headers);
    expect(recovered.response.status).toBe(201);
    expect(recovered.json.data.id).toBe(first.json.data.id);
    expect(resolve).not.toHaveBeenCalled();
    const fresh = await request(path, alice.token, body, proofHeaders(epoch, body, 'fresh-policy-required', path).headers);
    expect(fresh.response.status).toBeGreaterThanOrEqual(400);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(await stack.runtime.deps.db.select().from(messages)).toHaveLength(parent ? 2 : 1);
  });
  it('recovers a matching concurrent winner when the waiting Control resolution fails', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const body = JSON.stringify({ to: 'bob', text: 'concurrent authority failure' });
    const frozen = proofHeaders(epoch, body, 'control-race');
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(r => { entered = r; }), held = new Promise<void>(r => { release = r; });
    let first = true;
    intercept = async q => { if (q.operation === 'send' && first) { first = false; entered(); await held; throw new Error('fixture delayed authority failure'); } };
    const delayed = request('/v1/dm', alice.token, body, frozen.headers);
    try {
      await waiting;
      const winner = await request('/v1/dm', alice.token, body, frozen.headers);
      expect(winner.response.status).toBe(201);
      release();
      const recovered = await delayed;
      expect(recovered.response.status).toBe(201);
      expect(recovered.json.data.id).toBe(winner.json.data.id);
      controlDown = true;
      expect((await request('/v1/dm', alice.token, body, proofHeaders(epoch, body, 'no-winner').headers)).response.status).toBe(503);
      expect(await stack.runtime.deps.db.select().from(messages)).toHaveLength(1);
    } finally { release(); }
  });
  it.each(['sender', 'recipient'])('refuses a qualified reply when its %s participant is an external proxy', async (participant) => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const parent = await request('/v1/dm', bob.token, { to: 'alice', text: 'existing conversation' });
    await stack.runtime.deps.db.insert(a2aAgents).values({ id: 'external-fixture', workspaceId: workspace.workspaceId, relayAgentId: participant === 'sender' ? alice.agentId : bob.agentId, externalUrl: 'https://fixture.invalid/a2a' });
    const path = `/v1/messages/${parent.json.data.id}/replies`, body = JSON.stringify({ text: 'must stay local' });
    const result = await request(path, alice.token, body, proofHeaders(epoch, body, 'external-reply', path).headers);
    expect(result.response.status).toBe(403);
    expect(result.json.error).toEqual({ code: 'sender_incarnation_invalid', message: 'Qualified sender requires local DM participants' });
    expect(await stack.runtime.deps.db.select().from(messages)).toHaveLength(1);
    expect(await stack.runtime.deps.db.select().from(directDmIdempotency).where(isNotNull(directDmIdempotency.senderBinding))).toHaveLength(0);
  });
  it('keeps qualified admission receipts stable instead of applying unsigned live wait enrichment', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const body = JSON.stringify({ to: 'bob', text: 'stable admission receipt', wait_ms: 1000 });
    const frozen = proofHeaders(epoch, body, 'stable-wait-receipt');
    const wait = vi.spyOn(sendWait, 'awaitSentDeliveries').mockRejectedValue(new Error('qualified receipt must not use live wait enrichment'));
    try {
      const first = await request('/v1/dm', alice.token, body, frozen.headers);
      expect(first.response.status).toBe(201);
      expect(first.json.data.delivery.accepted_at).toBeNull();
      expect(wait).not.toHaveBeenCalled();
      await stack.runtime.deps.db.update(deliveries).set({ acceptedAt: new Date(), status: 'acked' }).where(eq(deliveries.messageId, first.json.data.id));
      const replay = await request('/v1/dm', alice.token, body, frozen.headers);
      const outcome = await request('/v1/agent/sender-incarnation/outcome', alice.token, { request_key: 'stable-wait-receipt', incarnation_id: epoch, original_proof_sha256: frozen.originalHash });
      expect(replay.json.data).toEqual(first.json.data);
      expect(outcome.json.data.outcome).toEqual(first.json.data);
      expect(await stack.runtime.deps.db.select().from(messages)).toHaveLength(1);
    } finally { wait.mockRestore(); }
  });
  it('preserves exact same-revision observation order and positive subsecond windows', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const db = stack.runtime.deps.db, cfg = stack.runtime.deps.config.senderIncarnations!;
    const base = await cfg.resolveEnrollment({ purpose: 'op-runtime-enrollment:resolve', operation: 'send', approved_enrollment_ref: 'approved-test', workspace_id: workspace.workspaceId, agent_id: alice.agentId, runtime_public_key: vector.public_key, sender_incarnation_id: epoch });
    const second = Math.floor(Date.now() / 1000) * 1000 - 4000;
    const observation = (offset: number, lifetime: number) => ({ ...base, observed_at: new Date(second + offset).toISOString(), valid_until: new Date(second + offset + lifetime).toISOString() });
    await db.update(senderIncarnations).set({ enrollmentRevision: base.revision, observedAt: new Date(second), validUntil: new Date(second + 45000) }).where(eq(senderIncarnations.id, epoch));
    cfg.resolveEnrollment = async () => observation(900, 45000);
    expect((await enroll('renew', epoch)).response.status).toBe(200);
    const [newer] = await db.select().from(senderIncarnations).where(eq(senderIncarnations.id, epoch));
    expect(newer.observedAt.getTime()).toBe(second + 900);
    cfg.resolveEnrollment = async () => observation(100, 40000);
    expect((await enroll('renew', epoch)).response.status).toBe(200);
    expect((await db.select().from(senderIncarnations).where(eq(senderIncarnations.id, epoch)))[0]).toEqual(newer);
    cfg.resolveEnrollment = async () => observation(950, 46000);
    expect((await enroll('renew', epoch)).response.status).toBe(200);
    const [latest] = await db.select().from(senderIncarnations).where(eq(senderIncarnations.id, epoch));
    expect(latest.observedAt.getTime()).toBe(second + 950);
    cfg.resolveEnrollment = async () => observation(950, 47000);
    expect((await enroll('renew', epoch)).response.status).toBe(409);
    expect((await db.select().from(senderIncarnations).where(eq(senderIncarnations.id, epoch)))[0]).toEqual(latest);
    // Persist a currently fresh window contained within one second, without truncating it to zero.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(second + 10000 + 500));
      cfg.resolveEnrollment = async () => ({ ...base, observed_at: new Date(second + 10000 + 100).toISOString(), valid_until: new Date(second + 10000 + 900).toISOString() });
      expect((await enroll('renew', epoch)).response.status).toBe(200);
      const [short] = await db.select().from(senderIncarnations).where(eq(senderIncarnations.id, epoch));
      expect(short.observedAt.getTime()).toBe(second + 10100);
      expect(short.validUntil.getTime()).toBe(second + 10900);
      expect(short.validUntil.getTime()).toBeGreaterThan(short.observedAt.getTime());
    } finally { vi.useRealTimers(); }
  });
  it('does not regress opaque authority revisions or observation metadata after timestamp truncation', async () => {
    const epoch = (await enroll()).json.data.sender_incarnation.id;
    const db = stack.runtime.deps.db, cfg = stack.runtime.deps.config.senderIncarnations!;
    const base = await cfg.resolveEnrollment({ purpose: 'op-runtime-enrollment:resolve', operation: 'send', approved_enrollment_ref: 'approved-test', workspace_id: workspace.workspaceId, agent_id: alice.agentId, runtime_public_key: vector.public_key, sender_incarnation_id: epoch });
    const storedTime = Math.floor(Date.now() / 1000) * 1000 - 4000;
    const storedUntil = new Date(Math.floor(Date.now() / 1000) * 1000 + 40000);
    await db.update(senderIncarnations).set({ enrollmentRevision: 'opaque-newer', observedAt: new Date(storedTime), validUntil: storedUntil }).where(eq(senderIncarnations.id, epoch));
    const observation = (revision: string, observed: number) => ({ ...base, revision, observed_at: new Date(observed).toISOString(), valid_until: new Date(Date.now() + 45000).toISOString() });
    cfg.resolveEnrollment = async () => observation('opaque-older', storedTime - 1000);
    expect((await enroll('renew', epoch)).response.status).toBe(409);
    cfg.resolveEnrollment = async () => observation('opaque-different', storedTime + 500);
    expect((await enroll('renew', epoch)).response.status).toBe(409); // same stored second cannot order opaque revisions
    cfg.resolveEnrollment = async () => observation('opaque-newer', storedTime - 1000);
    expect((await enroll('renew', epoch)).response.status).toBe(200);
    let [record] = await db.select().from(senderIncarnations).where(eq(senderIncarnations.id, epoch));
    expect(record.enrollmentRevision).toBe('opaque-newer');
    expect(record.observedAt.getTime()).toBe(storedTime); expect(record.validUntil).toEqual(storedUntil);
    cfg.resolveEnrollment = async () => observation('opaque-current', storedTime + 1000);
    const body = JSON.stringify({ to: 'bob', text: 'current authority observation' });
    expect((await request('/v1/dm', alice.token, body, proofHeaders(epoch, body, 'newer-authority').headers)).response.status).toBe(201);
    [record] = await db.select().from(senderIncarnations).where(eq(senderIncarnations.id, epoch));
    expect(record.enrollmentRevision).toBe('opaque-current'); expect(record.observedAt.getTime()).toBe(storedTime + 1000);
    cfg.resolveEnrollment = async () => observation('opaque-newer', storedTime);
    expect((await enroll('renew', epoch)).response.status).toBe(409);
    [record] = await db.select().from(senderIncarnations).where(eq(senderIncarnations.id, epoch));
    expect(record.enrollmentRevision).toBe('opaque-current');
  });
  it.each(['release', 'delete'])('keeps retirement after issuance across skewed clocks on actor %s', async (operation) => {
    const db = stack.runtime.deps.db, issued = new Date(Math.floor(Date.now() / 1000) * 1000 + 10000);
    await db.insert(senderIncarnations).values({ id: 'si_clock_fixture', workspaceId: workspace.workspaceId, agentId: bob.agentId, publicKey: vector.public_key, enrollmentRef: 'clock-test', enrollmentRevision: 'r1', logicalRuntimeId: 'clock-test-runtime', issuedAt: issued, observedAt: new Date(), validUntil: new Date(Date.now() + 60000) });
    if (operation === 'delete') await db.delete(agents).where(eq(agents.id, bob.agentId));
    else await db.update(agents).set({ status: 'released' }).where(eq(agents.id, bob.agentId));
    const [record] = await db.select().from(senderIncarnations).where(eq(senderIncarnations.id, 'si_clock_fixture'));
    expect(record.retiredAt!.getTime()).toBeGreaterThanOrEqual(record.issuedAt.getTime());
  });
  it('consumes the enrollment witness before epoch insertion so expiry cleanup cannot erase accepted recovery', async () => {
    const db = requireTransactionCapability(stack.runtime.deps.db), original = db.withTransaction.bind(db);
    let consumedBeforeEpoch = false;
    db.withTransaction = ((callback: any) => original(async (tx) => {
      const wrap = (builder: any): any => new Proxy(builder, { get(target, property) {
        if (property === 'then') return (resolve: any, reject: any) => Promise.resolve(target).then(async (rows) => {
          const [witness] = await tx.select().from(senderChallenges);
          consumedBeforeEpoch = Boolean(witness && witness.consumedAt !== null);
          await tx.update(senderChallenges).set({ expiresAt: new Date(Date.now() - 1000) });
          return rows;
        }).then(resolve, reject);
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? (...args: unknown[]) => { const next = value.apply(target, args); return next && typeof next === 'object' ? wrap(next) : next; } : value;
      } });
      return callback(new Proxy(tx, { get(target, property) {
        if (property === 'insert') return (table: unknown) => table === senderIncarnations ? wrap(target.insert(table as any)) : target.insert(table as any);
        const value = Reflect.get(target, property, target); return typeof value === 'function' ? value.bind(target) : value;
      } }));
    })) as TransactionCapability['withTransaction'];
    let result: Awaited<ReturnType<typeof enroll>>;
    try { result = await enroll(); } finally { db.withTransaction = original; }
    expect(result.response.status).toBe(200); expect(consumedBeforeEpoch).toBe(true);
    const input = { operation: 'renew', enrollment_request_id: 'cleanup-after-accepted', approved_enrollment_ref: 'approved-test', runtime_public_key: vector.public_key, expected_current_id: result.json.data.sender_incarnation.id };
    expect((await request('/v1/agent/sender-incarnation/challenge', alice.token, input)).response.status).toBe(200);
    const recovered = await request('/v1/agent/sender-incarnation/enroll', alice.token, result.proof);
    expect(recovered.response.status).toBe(200); expect(recovered.json.data).toEqual(result.json.data);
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
