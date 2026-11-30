import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { a2aAgents } from '../../db/tables.js';
import { sha256Hex } from '../../lib/crypto.js';
import { canonicalJson } from '../../engine/messageMetadata.js';
import { FLEET_REPLY_INTENT_CAPABILITY, ListDeliveriesQuerySchema } from '@relaycast/types';
import { buildIdempotencyStorageKey } from '../../middleware/idempotency.js';
import { makeNodeStack, createWorkspace, registerAgent, FakeSocket, deliverFramesOfType, type TestStack } from './harness.js';

const auth = (token: string, body?: unknown, key?: string): RequestInit => ({
  ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
});

describe('authenticated immutable sender reply intent', () => {
  let stack: TestStack;
  beforeEach(() => { stack = makeNodeStack(); });
  afterEach(async () => { vi.restoreAllMocks(); await stack.close(); });

  async function setup() {
    const ws = await createWorkspace(stack.app, 'reply-intent');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    return { ws, alice, bob };
  }
  async function dm(token: string, value: unknown, key?: string) {
    const response = await stack.app.request('/v1/dm', auth(token, value, key));
    return { response, json: await response.json() as any };
  }
  async function poll(token: string, query = '') {
    const response = await stack.app.request(`/v1/deliveries${query}`, auth(token));
    return { response, json: await response.json() as any };
  }
  async function node(ws: { workspaceKey: string; workspaceId: string }, capabilities: string[]) {
    const res = await stack.app.request('/v1/nodes', auth(ws.workspaceKey, { node_id: 'intent-node', name: 'intent-node', capabilities: ['spawn:claude'], max_agents: 4 }));
    expect(res.status).toBe(201);
    const created = (await res.json()) as any;
    const sock = new FakeSocket();
    const handle = stack.runtime.realtime.attachNodeSocket(ws.workspaceId, 'intent-node', sock);
    const register = async (caps: string[]) => {
      await handle.handleMessage(JSON.stringify({ v: 1, type: 'node.register', name: 'intent-node', node_id: 'intent-node', capabilities: caps.map(name => ({ name, kind: 'capacity' })), max_agents: 4, tags: [], version: 'v0', resume_cursor: null }));
      await handle.handleMessage(JSON.stringify({ v: 1, type: 'node.heartbeat', load: 0, active_agents: 0, handlers_live: true }));
    };
    await register(capabilities);
    return { sock, handle, register, token: created.data.token };
  }

  it('stores true, false and unknown once and polls only after explicit literal negotiation', async () => {
    const { alice, bob } = await setup();
    const sent = [];
    for (const value of [true, false, undefined]) {
      const result = await dm(alice.token, { to: 'bob', text: 'immutable', ...(value === undefined ? {} : { reply_required: value }) });
      expect(result.response.status).toBe(201);
      expect(result.json.data).not.toHaveProperty('reply_required');
      expect(result.json.data).not.toHaveProperty('replyRequired');
      sent.push(result.json.data.id);
    }
    const raw = stack.runtime.handle.sqlite.prepare('SELECT id, reply_required FROM messages ORDER BY rowid').all() as any[];
    expect(raw.map(row => row.reply_required)).toEqual([1, 0, null]);
    for (const query of ['', '?include_reply_intent=false']) {
      const result = await poll(bob.token, query);
      expect(result.response.status).toBe(200);
      expect(result.json.data).toHaveLength(3);
      for (const row of result.json.data) expect(row.message).not.toHaveProperty('reply_required');
    }
    const projected = await poll(bob.token, '?include_reply_intent=true');
    const byId = new Map(projected.json.data.map((row: any) => [row.message.id, row.message]));
    expect(byId.get(sent[0])).toHaveProperty('reply_required', true);
    expect(byId.get(sent[1])).toHaveProperty('reply_required', false);
    expect(byId.get(sent[2])).not.toHaveProperty('reply_required');
    // Public message lookup is independently serialized; SELECT * storage must not leak.
    const single = await stack.app.request(`/v1/messages/${sent[0]}`, auth(alice.token));
    expect(single.status).toBe(200);
    const publicRow = (await single.json() as any).data;
    expect(publicRow).not.toHaveProperty('reply_required');
    expect(publicRow).not.toHaveProperty('replyRequired');
    expect(() => stack.runtime.handle.sqlite.prepare('UPDATE messages SET reply_required = 0 WHERE id = ?').run(sent[0])).toThrow(/immutable/);
    // No HTTP edit endpoint is introduced; an unsupported PATCH cannot change it.
    const edit = await stack.app.request(`/v1/messages/${sent[0]}`, { ...auth(alice.token), method: 'PATCH', body: JSON.stringify({ text: 'edited', reply_required: false }) });
    expect(edit.status).toBe(404);
    expect(stack.runtime.handle.sqlite.prepare('SELECT reply_required FROM messages WHERE id = ?').get(sent[0])).toEqual({ reply_required: 1 });
  });

  it.each([null, 'false', 0, {}, []])('rejects invalid explicit intent %j without writing', async (reply_required) => {
    const { alice } = await setup();
    expect((await dm(alice.token, { to: 'bob', text: 'bad', reply_required })).response.status).toBe(400);
    const channel = await stack.app.request('/v1/channels/general/messages', auth(alice.token, { text: 'bad', reply_required }));
    expect(channel.status).toBe(400);
    expect(stack.runtime.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 0 });
  });

  it('does not coerce poll strings and preserves the false/omitted distinction', async () => {
    for (const [value, accepted] of [['true', true], ['false', true], ['1', false], ['yes', false], ['', false]]) {
      expect(ListDeliveriesQuerySchema.safeParse({ include_reply_intent: value }).success).toBe(accepted);
    }
    expect(ListDeliveriesQuerySchema.parse({ include_reply_intent: 'false' }).include_reply_intent).toBe(false);
    expect(ListDeliveriesQuerySchema.parse({})).not.toHaveProperty('include_reply_intent');
  });

  it('binds route and durable DM retries without compatibility fallback that discards intent', async () => {
    const { ws, alice } = await setup();
    const first = await dm(alice.token, { to: 'bob', text: 'same', reply_required: false }, 'intent-key');
    expect(first.response.status).toBe(201);
    expect((await dm(alice.token, { to: 'bob', text: 'same', reply_required: false }, 'intent-key')).json.data.id).toBe(first.json.data.id);
    for (const value of [true, undefined]) {
      const result = await dm(alice.token, { to: 'bob', text: 'same', ...(value === undefined ? {} : { reply_required: value }) }, 'intent-key');
      expect(result.response.status).toBe(409);
    }
    const kvKey = await buildIdempotencyStorageKey(ws.workspaceId, alice.agentId, 'dm:direct', 'intent-key');
    await stack.runtime.deps.kv.delete(kvKey);
    await stack.runtime.deps.kv.delete(`${kvKey}:lock`);
    const recovered = await dm(alice.token, { to: 'bob', text: 'same', reply_required: false }, 'intent-key');
    expect(recovered.response.status).toBe(201);
    expect(recovered.json.data.id).toBe(first.json.data.id);
    await stack.runtime.deps.kv.delete(kvKey);
    await stack.runtime.deps.kv.delete(`${kvKey}:lock`);
    expect((await dm(alice.token, { to: 'bob', text: 'same', reply_required: true }, 'intent-key')).response.status).toBe(409);
    expect(stack.runtime.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 1 });
  });

  it('keeps omission retry-compatible and forbids changing omission to false', async () => {
    const { ws, alice } = await setup();
    const first = await dm(alice.token, { to: 'bob', text: 'legacy' }, 'legacy-key');
    const key = await buildIdempotencyStorageKey(ws.workspaceId, alice.agentId, 'dm:direct', 'legacy-key');
    const stored = await stack.runtime.deps.kv.get(key) as any;
    expect(JSON.parse(stored).fingerprint).toBe(JSON.stringify({ to: 'bob', text: 'legacy' }));
    const oldDirectHash = await sha256Hex(canonicalJson({ data: { to: 'bob', text: 'legacy', mode: 'wait' }, address: null }));
    expect(stack.runtime.handle.sqlite.prepare('SELECT fingerprint FROM direct_dm_idempotency').get()).toEqual({ fingerprint: oldDirectHash });
    expect(JSON.stringify(stored)).not.toContain('reply_required');
    expect((await dm(alice.token, { to: 'bob', text: 'legacy' }, 'legacy-key')).json.data.id).toBe(first.json.data.id);
    expect((await dm(alice.token, { to: 'bob', text: 'legacy', reply_required: false }, 'legacy-key')).response.status).toBe(409);
  });

  it('checks the actual sender principal before a channel cache replay and preserves ordinary node sends', async () => {
    const { ws, alice } = await setup();
    const broker = await node(ws, ['spawn:claude']);
    expect((await stack.app.request('/v1/nodes/intent-node/agents', auth(ws.workspaceKey, { agent_name: 'alice' }))).status).toBe(201);
    const body = { text: 'channel', from: 'alice', reply_required: false };
    const first = await stack.app.request('/v1/channels/general/messages', auth(alice.token, { text: 'channel', reply_required: false }, 'channel-key'));
    expect(first.status).toBe(201);
    const reads = vi.spyOn(stack.runtime.deps.kv, 'get');
    const denied = await stack.app.request('/v1/channels/general/messages', auth(broker.token, body, 'channel-key'));
    expect(denied.status).toBe(403);
    expect((await denied.json() as any).error.code).toBe('reply_intent_not_allowed');
    expect(reads.mock.calls.filter(([key]) => key.startsWith('idem:'))).toHaveLength(0);
    reads.mockRestore();
    const ordinary = await stack.app.request('/v1/channels/general/messages', auth(broker.token, { text: 'ordinary', from: 'alice' }));
    // The ordinary sender still obeys existing node/agent ownership rules.
    expect(ordinary.status).toBe(201);
    expect((await dm(broker.token, { to: 'bob', text: 'node', reply_required: true })).response.status).toBe(401);
  });

  it('projects live and database replay only onto the currently negotiated connection', async () => {
    const ws = await createWorkspace(stack.app, 'reply-intent-ws');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const broker = await node(ws, ['spawn:claude', FLEET_REPLY_INTENT_CAPABILITY]);
    await broker.handle.handleMessage(JSON.stringify({ v: 1, type: 'agent.register', name: 'bob', resumable: true }));
    expect(broker.sock.ofType('reply').at(-1)).toMatchObject({ ok: true });
    await dm(alice.token, { to: 'bob', text: 'required', reply_required: true });
    await dm(alice.token, { to: 'bob', text: 'no reply', reply_required: false });
    await dm(alice.token, { to: 'bob', text: 'unknown' });
    await stack.settle();
    const frames = deliverFramesOfType(broker.sock, 'dm.received');
    expect(frames.map(frame => ((frame.payload as any).data as any).reply_required)).toEqual([true, false, undefined]);
    await broker.handle.handleClose();
    const next = new FakeSocket();
    const nextHandle = stack.runtime.realtime.attachNodeSocket(ws.workspaceId, 'intent-node', next);
    await nextHandle.handleMessage(JSON.stringify({ v: 1, type: 'node.register', name: 'intent-node', node_id: 'intent-node', capabilities: [{ name: 'spawn:claude', kind: 'capacity' }], max_agents: 4, tags: [], version: 'v0', resume_cursor: null }));
    await nextHandle.handleMessage(JSON.stringify({ v: 1, type: 'node.heartbeat', load: 0, active_agents: 0, handlers_live: true, capabilities: [{ name: FLEET_REPLY_INTENT_CAPABILITY, kind: 'capacity' }] }));
    await stack.settle();
    expect(deliverFramesOfType(next, 'dm.received')).toHaveLength(3);
    for (const frame of deliverFramesOfType(next, 'dm.received')) expect((frame.payload as any).data).not.toHaveProperty('reply_required');
    // Fresh registration, not heartbeat or old connection state, opts back in.
    await nextHandle.handleMessage(JSON.stringify({ v: 1, type: 'node.register', name: 'intent-node', node_id: 'intent-node', capabilities: [{ name: 'spawn:claude', kind: 'capacity' }, { name: FLEET_REPLY_INTENT_CAPABILITY, kind: 'capacity' }], max_agents: 4, tags: [], version: 'v0', resume_cursor: null }));
    await stack.settle();
    expect(deliverFramesOfType(next, 'dm.received').some(frame => ((frame.payload as any).data as any).reply_required === false)).toBe(true);
  });

  it('stores channel intent without leaking it to legacy history or workspace events', async () => {
    const { ws, alice, bob } = await setup();
    const tap = new FakeSocket();
    stack.runtime.realtime.attachWorkspaceSocket(ws.workspaceId, tap);
    const ids: string[] = [];
    for (const value of [true, false, undefined]) {
      const result = await stack.app.request('/v1/channels/general/messages', auth(alice.token, { text: 'channel fact', ...(value === undefined ? {} : { reply_required: value }) }));
      expect(result.status).toBe(201);
      const data = (await result.json() as any).data;
      expect(data).not.toHaveProperty('reply_required');
      ids.push(data.id);
    }
    await stack.settle();
    const all = await poll(bob.token, '?include_reply_intent=true');
    const facts = new Map(all.json.data.map((row: any) => [row.message.id, row.message]));
    expect(facts.get(ids[0])).toHaveProperty('reply_required', true);
    expect(facts.get(ids[1])).toHaveProperty('reply_required', false);
    expect(facts.get(ids[2])).not.toHaveProperty('reply_required');
    const history = await stack.app.request('/v1/channels/general/messages', auth(alice.token));
    expect(history.status).toBe(200);
    expect(JSON.stringify(await history.json())).not.toContain('reply_required');
    expect(JSON.stringify(tap.ofType('message.created'))).not.toContain('reply_required');
    expect(JSON.stringify(tap.ofType('message.created'))).not.toContain('replyRequired');
  });

  it('rolls back message, intent, delivery and durable claim together on a delivery write failure', async () => {
    const { alice } = await setup();
    stack.runtime.handle.sqlite.exec("CREATE TRIGGER fixture_reject_delivery BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT, 'fixture delivery refused'); END;");
    const failed = await dm(alice.token, { to: 'bob', text: 'atomic', reply_required: true }, 'atomic-key');
    expect(failed.response.status).toBe(500);
    for (const table of ['messages', 'deliveries', 'direct_dm_idempotency']) {
      expect(stack.runtime.handle.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
    stack.runtime.handle.sqlite.exec('DROP TRIGGER fixture_reject_delivery');
    const retried = await dm(alice.token, { to: 'bob', text: 'atomic', reply_required: true }, 'atomic-key');
    expect(retried.response.status).toBe(201);
    expect(stack.runtime.handle.sqlite.prepare('SELECT reply_required FROM messages').get()).toEqual({ reply_required: 1 });
  });

  it('metadata and linked replies cannot fabricate explicit intent', async () => {
    const { alice, bob } = await setup();
    const first = await dm(alice.token, { to: 'bob', text: 'reply required?', data: { reply_required: true } });
    expect(first.response.status).toBe(201);
    const second = await dm(bob.token, { to: 'alice', text: 'answer', reply_to_message_id: first.json.data.id });
    expect(second.response.status).toBe(201);
    const a = await poll(alice.token, '?include_reply_intent=true');
    const b = await poll(bob.token, '?include_reply_intent=true');
    for (const row of [...a.json.data, ...b.json.data]) expect(row.message).not.toHaveProperty('reply_required');
    expect(stack.runtime.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM messages WHERE reply_required IS NOT NULL').get()).toEqual({ n: 0 });
  });

  it('refuses explicit A2A intent before any egress and leaves group/thread intent unknown', async () => {
    const { ws, alice, bob } = await setup();
    await stack.runtime.deps.db.insert(a2aAgents).values({
      id: 'a2a_intent_fixture', workspaceId: ws.workspaceId, relayAgentId: bob.agentId,
      agentCard: { name: 'bob', url: 'https://example.test/a2a', version: '1', skills: [{ id: 'echo', name: 'echo' }] },
      externalUrl: 'https://example.test/a2a',
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fixture egress'));
    const refused = await dm(alice.token, { to: 'bob', text: 'external', reply_required: false });
    expect(refused.response.status).toBe(400);
    expect(refused.json.error.code).toBe('reply_intent_not_allowed');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(stack.runtime.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 0 });
    await registerAgent(stack.app, ws.workspaceKey, 'carol');
    const group = await stack.app.request('/v1/dm/group', auth(alice.token, { participants: ['carol'] }));
    expect(group.status).toBe(201);
    const conv = (await group.json() as any).data;
    const sent = await stack.app.request(`/v1/dm/${conv.id}/messages`, auth(alice.token, { text: 'group', reply_required: true }));
    expect(sent.status).toBe(201);
    const groupRow = (await sent.json() as any).data;
    expect(stack.runtime.handle.sqlite.prepare('SELECT reply_required FROM messages WHERE id = ?').get(groupRow.id)).toEqual({ reply_required: null });
    const bypass = await stack.app.request(`/v1/channels/group-dm-${conv.id}/messages`, auth(alice.token, { text: 'bypass', reply_required: true }));
    expect(bypass.status).toBe(400);
    const parent = await stack.app.request('/v1/channels/general/messages', auth(alice.token, { text: 'parent', reply_required: false }));
    expect(parent.status).toBe(201);
    const parentRow = (await parent.json() as any).data;
    const reply = await stack.app.request(`/v1/messages/${parentRow.id}/replies`, auth(alice.token, { text: 'thread', reply_required: true }));
    expect(reply.status).toBe(201);
    const replyRow = (await reply.json() as any).data;
    expect(stack.runtime.handle.sqlite.prepare('SELECT reply_required FROM messages WHERE id = ?').get(replyRow.id)).toEqual({ reply_required: null });
  });

  it.each([true, false, undefined])('HTTP push uses its explicit per-node projection opt-in %j', async (optIn) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 202 }));
    const { ws, alice } = await setup();
    const created = await stack.app.request('/v1/nodes', auth(ws.workspaceKey, { name: 'http-intent', kind: 'http_push', delivery: { url: 'https://receiver.example.test/relaycast', ack_mode: 'manual', auth: { type: 'none' }, ...(optIn === undefined ? {} : { reply_intent_v1: optIn }) } }));
    expect(created.status).toBe(201);
    expect((await stack.app.request('/v1/nodes/http-intent/agents', auth(ws.workspaceKey, { agent_name: 'bob' }))).status).toBe(201);
    await dm(alice.token, { to: 'bob', text: 'http', reply_required: false });
    await stack.settle();
    const delivered = fetchMock.mock.calls.map(call => JSON.parse((call[1] as RequestInit).body as string)).filter(event => event.type === 'dm.received');
    expect(delivered).toHaveLength(1);
    if (optIn === true) expect(delivered[0].data).toHaveProperty('reply_required', false);
    else expect(delivered[0].data).not.toHaveProperty('reply_required');
  });
});
