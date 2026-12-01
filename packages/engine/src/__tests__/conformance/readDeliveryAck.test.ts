import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachDirectNodeSocket,
  contextUpdatesOfType,
  createWorkspace,
  FakeSocket,
  makeNodeStack,
  registerAgent,
  type TestStack,
} from './harness.js';
import { eq } from 'drizzle-orm';
import { InProcessDeliveryWaiters } from '../../ports/deliveryWaiters.js';
import { dmConversations, observerTokens } from '../../db/tables.js';
import { publishEventsToAgents } from '../../engine/eventDispatch.js';

// Records each sender-receipt notification attempt, and lets a test make the
// `delivery.acked` one reject while every other status runs for real.
const senderReceiptNotifier = vi.hoisted(() => ({ failAcked: false, attempts: [] as string[] }));
vi.mock('../../engine/deliveryReceipts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../engine/deliveryReceipts.js')>();
  return {
    ...actual,
    notifySenderDeliveryReceipts: (...args: Parameters<typeof actual.notifySenderDeliveryReceipts>) => {
      senderReceiptNotifier.attempts.push(args[3]);
      return senderReceiptNotifier.failAcked && args[3] === 'acked'
        ? Promise.reject(new Error('acked notification failed'))
        : actual.notifySenderDeliveryReceipts(...args);
    },
  };
});

/**
 * `POST /v1/messages/:id/read` consumes the reader's pending delivery
 * (`acked`), so the sender hears `delivery.acked` and a send parked on that
 * row (`wait_ms`) wakes, exactly as for `POST /v1/deliveries/:id/ack`.
 */
describe('mark read as a delivery ack', () => {
  let stack: TestStack;
  beforeEach(() => { stack = makeNodeStack({ ttlMs: 60_000 }); });
  afterEach(async () => {
    senderReceiptNotifier.failAcked = false;
    senderReceiptNotifier.attempts = [];
    vi.restoreAllMocks();
    await stack.close();
  });

  const authed = (token: string, init: RequestInit = {}) => ({
    ...init,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });

  async function sendDm(token: string, body: Record<string, unknown>) {
    const res = await stack.app.request('/v1/dm', authed(token, { method: 'POST', body: JSON.stringify(body) }));
    expect(res.status).toBe(201);
    return ((await res.json()) as { data: { id: string; delivery: { id: string; state: string; status: string } } }).data;
  }

  async function read(token: string, messageId: string) {
    const res = await stack.app.request(`/v1/messages/${messageId}/read`, authed(token, { method: 'POST' }));
    await stack.settle();
    return res.status;
  }

  async function receipt(token: string, messageId: string, deliveryId: string) {
    const res = await stack.app.request(`/v1/messages/${messageId}/deliveries`, authed(token));
    expect(res.status).toBe(200);
    const { deliveries } = ((await res.json()) as { data: { deliveries: Array<{ id: string; status: string; state: string; accepted_at: string | null }> } }).data;
    return deliveries.find((row) => row.id === deliveryId);
  }

  /** Sender-facing receipts for one delivery (the recipient-side `delivery.delivered` of a REST ack excluded). */
  const senderReceipts = (stream: FakeSocket, deliveryId: string) => stream.received
    .filter((event) => event.delivery_id === deliveryId && String(event.type).startsWith('delivery.') && event.type !== 'delivery.delivered')
    .map((event) => event.type);

  it('tells the sender delivery.acked once for a queued and for a delivered row, never on a repeated read', async () => {
    const ws = await createWorkspace(stack.app, 'read-ack');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const carol = await registerAgent(stack.app, ws.workspaceKey, 'carol');
    const { sock: aliceSock } = await attachDirectNodeSocket(stack, ws.workspaceId, alice);
    // bob is connected, so his row is written to the socket (raw `delivered`); carol polls (raw `queued`).
    await attachDirectNodeSocket(stack, ws.workspaceId, bob);
    const stream = new FakeSocket();
    stack.runtime.realtime.attachWorkspaceSocket(ws.workspaceId, stream);

    const toBob = await sendDm(alice.token, { to: 'bob', text: 'delivered row' });
    const toCarol = await sendDm(alice.token, { to: 'carol', text: 'queued row' });
    await stack.settle();
    expect((await receipt(alice.token, toBob.id, toBob.delivery.id))?.status).toBe('delivered');
    expect((await receipt(alice.token, toCarol.id, toCarol.delivery.id))?.status).toBe('queued');

    for (const [reader, sent] of [[bob, toBob], [carol, toCarol]] as const) {
      expect(await read(reader.token, sent.id)).toBe(200);
      expect(senderReceipts(stream, sent.delivery.id)).toEqual(['delivery.acked']);
      expect(stream.ofType('delivery.acked').filter((event) => event.delivery_id === sent.delivery.id)).toEqual([
        expect.objectContaining({ message_id: sent.id, agent_id: reader.agentId, agent_name: reader.name, status: 'acked' }),
      ]);
      expect(contextUpdatesOfType(aliceSock, 'delivery.acked').filter((frame) => (frame.data as { delivery_id: string }).delivery_id === sent.delivery.id))
        .toHaveLength(1);
      // Unlike an ack, a read does not stamp `accepted_at` (neither row was accepted).
      expect(await receipt(alice.token, sent.id, sent.delivery.id)).toMatchObject({ status: 'acked', state: 'consumed', accepted_at: null });

      // Reading again transitions nothing, so nothing is reported again.
      expect(await read(reader.token, sent.id)).toBe(200);
      expect(senderReceipts(stream, sent.delivery.id)).toEqual(['delivery.acked']);
    }
  });

  it('reports nothing when the row was already acked before the read', async () => {
    const ws = await createWorkspace(stack.app, 'read-after-ack');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const stream = new FakeSocket();
    stack.runtime.realtime.attachWorkspaceSocket(ws.workspaceId, stream);

    const sent = await sendDm(alice.token, { to: 'bob', text: 'ack first' });
    await stack.settle();
    const ack = await stack.app.request(`/v1/deliveries/${sent.delivery.id}/ack`, authed(bob.token, { method: 'POST' }));
    expect(ack.status).toBe(200);
    await stack.settle();
    expect(senderReceipts(stream, sent.delivery.id)).toEqual(['delivery.acked']);

    expect(await read(bob.token, sent.id)).toBe(200);
    expect(senderReceipts(stream, sent.delivery.id)).toEqual(['delivery.acked']);
  });

  it('reports acked before the replied a reply sent while the row was queued', async () => {
    const ws = await createWorkspace(stack.app, 'read-ack-replied');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const stream = new FakeSocket();
    stack.runtime.realtime.attachWorkspaceSocket(ws.workspaceId, stream);

    // bob polls, so his row stays queued and his answer is held as a pending link.
    const question = await sendDm(alice.token, { to: 'bob', text: 'still there?' });
    await stack.settle();
    const answer = await sendDm(bob.token, { to: 'alice', text: 'yes', reply_to_message_id: question.id });
    await stack.settle();
    expect(senderReceipts(stream, question.delivery.id)).toEqual([]);

    expect(await read(bob.token, question.id)).toBe(200);
    expect(senderReceipts(stream, question.delivery.id)).toEqual(['delivery.acked', 'delivery.replied']);
    expect(stream.ofType('delivery.replied')).toEqual([expect.objectContaining({ delivery_id: question.delivery.id, reply_message_id: answer.id })]);
    expect(await receipt(alice.token, question.id, question.delivery.id)).toMatchObject({ status: 'acked', state: 'replied' });
  });

  it('still reports the replied receipt when the acked notification fails', async () => {
    const ws = await createWorkspace(stack.app, 'read-ack-fails-replied');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const { sock: aliceSock } = await attachDirectNodeSocket(stack, ws.workspaceId, alice);
    const stream = new FakeSocket();
    stack.runtime.realtime.attachWorkspaceSocket(ws.workspaceId, stream);

    // bob polls, so his row stays queued and his answer is held as a pending link.
    const question = await sendDm(alice.token, { to: 'bob', text: 'still there?' });
    await stack.settle();
    const answer = await sendDm(bob.token, { to: 'alice', text: 'yes', reply_to_message_id: question.id });
    await stack.settle();
    senderReceiptNotifier.attempts = [];
    senderReceiptNotifier.failAcked = true;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await read(bob.token, question.id)).toBe(200);
    expect(senderReceiptNotifier.attempts).toEqual(['acked', 'replied']);
    expect(senderReceipts(stream, question.delivery.id)).toEqual(['delivery.replied']);
    expect(stream.ofType('delivery.replied')).toEqual([expect.objectContaining({ delivery_id: question.delivery.id, reply_message_id: answer.id })]);
    expect(contextUpdatesOfType(aliceSock, 'delivery.replied')).toHaveLength(1);
    expect(contextUpdatesOfType(aliceSock, 'delivery.acked')).toHaveLength(0);
    expect(JSON.stringify(logged.mock.calls)).toContain('acked notification failed');
    expect(await receipt(alice.token, question.id, question.delivery.id)).toMatchObject({ status: 'acked', state: 'replied' });
  });

  it('acks only the reader\'s own row, and nothing outside its workspace', async () => {
    const ws = await createWorkspace(stack.app, 'read-ack-scope');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const carol = await registerAgent(stack.app, ws.workspaceKey, 'carol');
    const other = await createWorkspace(stack.app, 'read-ack-other');
    const mallory = await registerAgent(stack.app, other.workspaceKey, 'mallory');
    const stream = new FakeSocket();
    stack.runtime.realtime.attachWorkspaceSocket(ws.workspaceId, stream);
    const otherStream = new FakeSocket();
    stack.runtime.realtime.attachWorkspaceSocket(other.workspaceId, otherStream);

    expect((await stack.app.request('/v1/channels', authed(alice.token, { method: 'POST', body: JSON.stringify({ name: 'team' }) }))).status).toBe(201);
    for (const agent of [bob, carol]) {
      expect((await stack.app.request('/v1/channels/team/join', authed(agent.token, { method: 'POST' }))).status).toBeLessThan(300);
    }
    const post = await stack.app.request('/v1/channels/team/messages', authed(alice.token, { method: 'POST', body: JSON.stringify({ text: 'standup' }) }));
    expect(post.status).toBe(201);
    const message = ((await post.json()) as { data: { id: string; deliveries: Array<{ id: string; agent_id: string }> } }).data;
    await stack.settle();
    const bobRow = message.deliveries.find((row) => row.agent_id === bob.agentId)!;
    const carolRow = message.deliveries.find((row) => row.agent_id === carol.agentId)!;

    // Another workspace's agent cannot read it, and the sender has no row of its own to ack.
    expect(await read(mallory.token, message.id)).toBe(404);
    expect(await read(alice.token, message.id)).toBe(200);
    expect(stream.ofType('delivery.acked')).toEqual([]);

    expect(await read(bob.token, message.id)).toBe(200);
    expect(stream.ofType('delivery.acked').map((event) => event.delivery_id)).toEqual([bobRow.id]);
    expect(await receipt(alice.token, message.id, carolRow.id)).toMatchObject({ status: 'queued', state: 'queued' });
    expect(otherStream.ofType('delivery.acked')).toEqual([]);
  });

  it('wakes a send parked on the row instead of letting its wait budget run out', async () => {
    const ws = await createWorkspace(stack.app, 'read-ack-wait');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');

    // Synchronise on the waiter itself: know when the send has parked, and how
    // that park ended, without measuring elapsed time.
    const outcomes: Array<Promise<'notified' | 'timeout'>> = [];
    let parked!: () => void;
    const hasParked = new Promise<void>((resolve) => { parked = resolve; });
    const waitForDeliveryState = InProcessDeliveryWaiters.prototype.waitForDeliveryState;
    vi.spyOn(InProcessDeliveryWaiters.prototype, 'waitForDeliveryState').mockImplementation(function (this: InProcessDeliveryWaiters, args) {
      const outcome = waitForDeliveryState.call(this, args);
      outcomes.push(outcome);
      parked();
      return outcome;
    });

    const sending = stack.app.request('/v1/dm', authed(alice.token, {
      method: 'POST', body: JSON.stringify({ to: 'bob', text: 'parked', wait_ms: 2000 }),
    }));
    await hasParked;
    const queue = await stack.app.request('/v1/deliveries', authed(bob.token));
    const [item] = ((await queue.json()) as { data: Array<{ id: string; message_id: string }> }).data;
    expect(await read(bob.token, item!.message_id)).toBe(200);

    const sent = (await (await sending).json()) as { data: { delivery: { id: string; status: string; state: string } } };
    expect(await outcomes[0]).toBe('notified');
    expect(sent.data.delivery).toMatchObject({ id: item!.id, status: 'acked', state: 'consumed' });
  });

  /** An observer-token stream, attached exactly as the workspace WebSocket route does. */
  async function observerStream(workspaceId: string, workspaceKey: string, name: string, body: Record<string, unknown>) {
    const res = await stack.app.request('/v1/observer-tokens', authed(workspaceKey, { method: 'POST', body: JSON.stringify({ name, ...body }) }));
    expect(res.status).toBe(201);
    const { data } = (await res.json()) as { data: { id: string; token: string } };
    const [row] = await stack.runtime.deps.db.select().from(observerTokens).where(eq(observerTokens.id, data.id));
    const sock = new FakeSocket();
    stack.runtime.realtime.attachWorkspaceSocket(workspaceId, sock, row);
    return { sock, token: data.token };
  }

  async function replayedAcks(token: string) {
    const res = await stack.app.request('/v1/workspace/events', authed(token));
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { events: Array<{ type: string; payload: Record<string, unknown> }> } }).data.events
      .filter((event) => event.type === 'delivery.acked');
  }

  const deliveryScopes = ['stream:read', 'deliveries:read'];

  it('applies observer channel filters to the acked receipt of a channel post, live and replayed', async () => {
    const ws = await createWorkspace(stack.app, 'read-ack-observer-channel');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const { sock: aliceSock } = await attachDirectNodeSocket(stack, ws.workspaceId, alice);
    expect((await stack.app.request('/v1/channels', authed(alice.token, { method: 'POST', body: JSON.stringify({ name: 'team' }) }))).status).toBe(201);
    expect((await stack.app.request('/v1/channels/team/join', authed(bob.token, { method: 'POST' }))).status).toBeLessThan(300);
    const team = ((await (await stack.app.request('/v1/channels/team', authed(alice.token))).json()) as { data: { id: string } }).data;

    const generalOnly = await observerStream(ws.workspaceId, ws.workspaceKey, 'general-only', { scopes: deliveryScopes, filters: { channel_names: ['general'] } });
    const generalById = await observerStream(ws.workspaceId, ws.workspaceKey, 'general-by-id', { scopes: deliveryScopes, filters: { channel_ids: ['ch_not_team'] } });
    const teamOnly = await observerStream(ws.workspaceId, ws.workspaceKey, 'team-only', { scopes: deliveryScopes, filters: { channel_names: ['team'] } });
    const teamById = await observerStream(ws.workspaceId, ws.workspaceKey, 'team-by-id', { scopes: deliveryScopes, filters: { channel_ids: [team.id] } });
    const unfiltered = await observerStream(ws.workspaceId, ws.workspaceKey, 'unfiltered', { scopes: deliveryScopes });

    const post = await stack.app.request('/v1/channels/team/messages', authed(alice.token, { method: 'POST', body: JSON.stringify({ text: 'private standup' }) }));
    expect(post.status).toBe(201);
    const message = ((await post.json()) as { data: { id: string; deliveries: Array<{ id: string; agent_id: string }> } }).data;
    const bobRow = message.deliveries.find((row) => row.agent_id === bob.agentId)!;
    await stack.settle();
    expect(await read(bob.token, message.id)).toBe(200);

    expect(generalOnly.sock.ofType('delivery.acked')).toEqual([]);
    expect(generalById.sock.ofType('delivery.acked')).toEqual([]);
    expect(await replayedAcks(generalOnly.token)).toEqual([]);
    for (const observer of [teamOnly, teamById, unfiltered]) {
      expect(observer.sock.ofType('delivery.acked')).toEqual([
        expect.objectContaining({ delivery_id: bobRow.id, message_id: message.id, channel_id: team.id, channel: 'team' }),
      ]);
    }
    expect((await replayedAcks(teamOnly.token)).map((event) => event.payload.delivery_id)).toEqual([bobRow.id]);
    // The sender still hears it on its node.
    expect(contextUpdatesOfType(aliceSock, 'delivery.acked')).toHaveLength(1);
  });

  it('applies observer DM filters to the acked and replied receipts of a DM', async () => {
    const ws = await createWorkspace(stack.app, 'read-ack-observer-dm');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const carol = await registerAgent(stack.app, ws.workspaceKey, 'carol');
    const { sock: aliceSock } = await attachDirectNodeSocket(stack, ws.workspaceId, alice);

    const question = await sendDm(alice.token, { to: 'bob', text: 'secret question' });
    const otherDm = await sendDm(alice.token, { to: 'carol', text: 'other conversation' });
    const conversationId = (question as unknown as { conversation_id: string }).conversation_id;
    const otherConversationId = (otherDm as unknown as { conversation_id: string }).conversation_id;
    expect(conversationId).toEqual(expect.any(String));
    await stack.settle();

    const channelOnly = await observerStream(ws.workspaceId, ws.workspaceKey, 'channel-only', { scopes: deliveryScopes, filters: { channel_names: ['general'] } });
    const noDmScope = await observerStream(ws.workspaceId, ws.workspaceKey, 'no-dm-scope', { scopes: deliveryScopes, filters: { include_dms: true } });
    const otherConversation = await observerStream(ws.workspaceId, ws.workspaceKey, 'other-dm', { scopes: [...deliveryScopes, 'dms:read'], filters: { include_dms: true, dm_conversation_ids: [otherConversationId] } });
    const thisConversation = await observerStream(ws.workspaceId, ws.workspaceKey, 'this-dm', { scopes: [...deliveryScopes, 'dms:read'], filters: { include_dms: true, dm_conversation_ids: [conversationId] } });
    const allDms = await observerStream(ws.workspaceId, ws.workspaceKey, 'all-dms', { scopes: [...deliveryScopes, 'dms:read'], filters: { channel_names: ['general'], include_dms: true } });

    // bob polls, so his answer is held as a pending link until the read.
    await sendDm(bob.token, { to: 'alice', text: 'secret answer', reply_to_message_id: question.id });
    await stack.settle();
    expect(await read(bob.token, question.id)).toBe(200);
    expect(await read(carol.token, otherDm.id)).toBe(200);

    const receiptsFor = (sock: FakeSocket, deliveryId: string) => sock.received
      .filter((event) => event.delivery_id === deliveryId && (event.type === 'delivery.acked' || event.type === 'delivery.replied'))
      .map((event) => event.type);
    for (const excluded of [channelOnly, noDmScope, otherConversation]) {
      expect(receiptsFor(excluded.sock, question.delivery.id)).toEqual([]);
    }
    expect(await replayedAcks(channelOnly.token)).toEqual([]);
    expect(receiptsFor(otherConversation.sock, otherDm.delivery.id)).toEqual(['delivery.acked']);
    for (const admitted of [thisConversation, allDms]) {
      expect(receiptsFor(admitted.sock, question.delivery.id)).toEqual(['delivery.acked', 'delivery.replied']);
      expect(admitted.sock.ofType('delivery.acked').find((event) => event.delivery_id === question.delivery.id))
        .toMatchObject({ conversation_id: conversationId });
    }
    expect((await replayedAcks(thisConversation.token)).map((event) => event.payload.delivery_id)).toEqual([question.delivery.id]);
    expect(contextUpdatesOfType(aliceSock, 'delivery.acked')).toHaveLength(2);
    expect(contextUpdatesOfType(aliceSock, 'delivery.replied')).toHaveLength(1);
  });

  it('resolves the context of historical receipts on replay, and fails closed when it cannot', async () => {
    const ws = await createWorkspace(stack.app, 'read-ack-legacy-replay');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const other = await createWorkspace(stack.app, 'read-ack-legacy-other');
    const mallory = await registerAgent(stack.app, other.workspaceKey, 'mallory');
    const eve = await registerAgent(stack.app, other.workspaceKey, 'eve');
    expect((await stack.app.request('/v1/channels', authed(alice.token, { method: 'POST', body: JSON.stringify({ name: 'team' }) }))).status).toBe(201);
    const post = await stack.app.request('/v1/channels/team/messages', authed(alice.token, { method: 'POST', body: JSON.stringify({ text: 'team post' }) }));
    const teamMessage = ((await post.json()) as { data: { id: string } }).data;
    const dm = await sendDm(alice.token, { to: 'bob', text: 'dm' });
    const conversationId = (dm as unknown as { conversation_id: string }).conversation_id;
    const foreignDm = await sendDm(mallory.token, { to: 'eve', text: 'another workspace' });
    await stack.settle();

    // Receipts as the log held them before they carried message context, plus
    // the recipient's own `delivery.delivered` (not a sender receipt).
    const legacy = (messageId: string, deliveryId: string) => ({
      workspaceId: ws.workspaceId, agentId: alice.agentId, type: 'delivery.acked',
      data: { delivery_id: deliveryId, message_id: messageId, agent_id: bob.agentId, agent_name: 'bob', status: 'acked', at: new Date().toISOString() },
    });
    await publishEventsToAgents({ db: stack.runtime.deps.db, engine: stack.runtime.deps }, [
      legacy(teamMessage.id, 'del_legacy_team'),
      legacy(dm.id, 'del_legacy_dm'),
      legacy('msg_missing', 'del_legacy_missing'),
      legacy(foreignDm.id, 'del_legacy_foreign'),
      { workspaceId: ws.workspaceId, agentId: bob.agentId, type: 'delivery.delivered', data: { delivery_id: 'del_recipient_side', message_id: dm.id } },
    ]);
    await stack.settle();

    const replay = async (name: string, body: Record<string, unknown>) => {
      const { token } = await observerStream(ws.workspaceId, ws.workspaceKey, name, body);
      const res = await stack.app.request('/v1/workspace/events', authed(token));
      expect(res.status).toBe(200);
      return ((await res.json()) as { data: { events: Array<{ type: string; payload: Record<string, unknown> }> } }).data.events
        .filter((event) => String(event.payload.delivery_id).startsWith('del_legacy') || event.payload.delivery_id === 'del_recipient_side')
        .map((event) => event.payload.delivery_id);
    };
    const dmScopes = [...deliveryScopes, 'dms:read'];
    expect(await replay('general-only', { scopes: deliveryScopes, filters: { channel_names: ['general'] } })).toEqual(['del_recipient_side']);
    expect(await replay('team-only', { scopes: deliveryScopes, filters: { channel_names: ['team'] } })).toEqual(['del_legacy_team', 'del_recipient_side']);
    expect(await replay('no-dm-access', { scopes: deliveryScopes })).toEqual(['del_legacy_team', 'del_recipient_side']);
    expect(await replay('this-dm', { scopes: dmScopes, filters: { include_dms: true, dm_conversation_ids: [conversationId] } }))
      .toEqual(['del_legacy_team', 'del_legacy_dm', 'del_recipient_side']);
    // A conversation filter restricts DMs only; channel posts stay visible.
    expect(await replay('other-dm', { scopes: dmScopes, filters: { include_dms: true, dm_conversation_ids: ['dm_other'] } }))
      .toEqual(['del_legacy_team', 'del_recipient_side']);
    // Only an observer admitted to every channel and every DM sees a receipt
    // whose message is missing or belongs to another workspace.
    expect(await replay('everything', { scopes: dmScopes, filters: { include_dms: true } }))
      .toEqual(['del_legacy_team', 'del_legacy_dm', 'del_legacy_missing', 'del_legacy_foreign', 'del_recipient_side']);
  });

  it('fails a live ack closed for restricted observers when its DM has no conversation row', async () => {
    const ws = await createWorkspace(stack.app, 'read-ack-null-conversation');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const { sock: aliceSock } = await attachDirectNodeSocket(stack, ws.workspaceId, alice);
    const dmScopes = [...deliveryScopes, 'dms:read'];
    const channelOnly = await observerStream(ws.workspaceId, ws.workspaceKey, 'channel-only', { scopes: deliveryScopes, filters: { channel_names: ['general'] } });
    const noDmAccess = await observerStream(ws.workspaceId, ws.workspaceKey, 'no-dm-access', { scopes: deliveryScopes });
    const listedDms = await observerStream(ws.workspaceId, ws.workspaceKey, 'listed-dms', { scopes: dmScopes, filters: { include_dms: true, dm_conversation_ids: ['dm_other'] } });
    const everything = await observerStream(ws.workspaceId, ws.workspaceKey, 'everything', { scopes: dmScopes, filters: { include_dms: true } });

    const sent = await sendDm(alice.token, { to: 'bob', text: 'orphaned conversation' });
    await stack.settle();
    const conversationId = (sent as unknown as { conversation_id: string }).conversation_id;
    await stack.runtime.deps.db.delete(dmConversations).where(eq(dmConversations.id, conversationId));
    const ack = await stack.app.request(`/v1/deliveries/${sent.delivery.id}/ack`, authed(bob.token, { method: 'POST' }));
    expect(ack.status).toBe(200);
    await stack.settle();

    for (const restricted of [channelOnly, noDmAccess, listedDms]) {
      expect(restricted.sock.ofType('delivery.acked')).toEqual([]);
      expect(await replayedAcks(restricted.token)).toEqual([]);
    }
    const [acked] = everything.sock.ofType('delivery.acked');
    expect(acked).toMatchObject({ delivery_id: sent.delivery.id, message_id: sent.id });
    expect(acked).not.toHaveProperty('conversation_id');
    expect((await replayedAcks(everything.token)).map((event) => event.payload.delivery_id)).toEqual([sent.delivery.id]);
    // The sender is still told.
    expect(contextUpdatesOfType(aliceSock, 'delivery.acked')).toHaveLength(1);
    expect(await receipt(alice.token, sent.id, sent.delivery.id)).toMatchObject({ status: 'acked', state: 'consumed' });
  });

  /** Wait until the clock has passed `iso` by at least a millisecond, so a later write is strictly newer. */
  async function clockPast(iso: string) {
    const target = new Date(iso).getTime() + 1;
    while (Date.now() <= target) await new Promise((resolve) => setTimeout(resolve, 1));
  }

  const plusMs = (iso: string, ms: number) => new Date(new Date(iso).getTime() + ms).toISOString();

  it('authorizes a channel receipt by its message author and creation time, not its recipient, live and replayed', async () => {
    const ws = await createWorkspace(stack.app, 'read-ack-observer-author');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    expect((await stack.app.request('/v1/channels', authed(alice.token, { method: 'POST', body: JSON.stringify({ name: 'team' }) }))).status).toBe(201);
    expect((await stack.app.request('/v1/channels/team/join', authed(bob.token, { method: 'POST' }))).status).toBeLessThan(300);
    const post = await stack.app.request('/v1/channels/team/messages', authed(alice.token, { method: 'POST', body: JSON.stringify({ text: 'standup' }) }));
    expect(post.status).toBe(201);
    const message = ((await post.json()) as { data: { id: string; created_at: string; deliveries: Array<{ id: string; agent_id: string }> } }).data;
    const bobRow = message.deliveries.find((row) => row.agent_id === bob.agentId)!;
    await stack.settle();

    const observers = {
      author: await observerStream(ws.workspaceId, ws.workspaceKey, 'author', { scopes: deliveryScopes, filters: { agent_ids: [alice.agentId] } }),
      recipient: await observerStream(ws.workspaceId, ws.workspaceKey, 'recipient', { scopes: deliveryScopes, filters: { agent_ids: [bob.agentId] } }),
      authorOtherChannel: await observerStream(ws.workspaceId, ws.workspaceKey, 'author-other-channel', { scopes: deliveryScopes, filters: { agent_ids: [alice.agentId], channel_names: ['general'] } }),
      authorThisChannel: await observerStream(ws.workspaceId, ws.workspaceKey, 'author-this-channel', { scopes: deliveryScopes, filters: { agent_ids: [alice.agentId], channel_names: ['team'] } }),
      createdAtCutoff: await observerStream(ws.workspaceId, ws.workspaceKey, 'created-at-cutoff', { scopes: deliveryScopes, filters: { created_after: message.created_at } }),
      createdAfterCutoff: await observerStream(ws.workspaceId, ws.workspaceKey, 'created-after-cutoff', { scopes: deliveryScopes, filters: { created_after: plusMs(message.created_at, 1) } }),
    };
    // The ack happens strictly after the cutoff that excludes the message.
    await clockPast(message.created_at);
    expect(await read(bob.token, message.id)).toBe(200);

    const admitted = ['author', 'authorThisChannel', 'createdAtCutoff'];
    for (const [name, observer] of Object.entries(observers)) {
      const expected = admitted.includes(name) ? [bobRow.id] : [];
      expect.soft({ name, live: observer.sock.ofType('delivery.acked').map((event) => event.delivery_id) }).toEqual({ name, live: expected });
      expect.soft({ name, replay: (await replayedAcks(observer.token)).map((event) => event.payload.delivery_id) }).toEqual({ name, replay: expected });
    }
    // The receipt still names its recipient.
    expect(observers.author.sock.ofType('delivery.acked')[0]).toMatchObject({ agent_id: bob.agentId, agent_name: 'bob', channel: 'team' });
  });

  it('authorizes DM acked and replied receipts by the message author and creation time, not the recipient', async () => {
    const ws = await createWorkspace(stack.app, 'read-ack-observer-dm-author');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const dmScopes = [...deliveryScopes, 'dms:read'];

    const question = await sendDm(alice.token, { to: 'bob', text: 'question' });
    const { conversation_id: conversationId, created_at: createdAt } = question as unknown as { conversation_id: string; created_at: string };
    await stack.settle();
    const observers = {
      author: await observerStream(ws.workspaceId, ws.workspaceKey, 'author', { scopes: dmScopes, filters: { include_dms: true, agent_ids: [alice.agentId] } }),
      authorThisDm: await observerStream(ws.workspaceId, ws.workspaceKey, 'author-this-dm', { scopes: dmScopes, filters: { include_dms: true, agent_ids: [alice.agentId], dm_conversation_ids: [conversationId] } }),
      recipient: await observerStream(ws.workspaceId, ws.workspaceKey, 'recipient', { scopes: dmScopes, filters: { include_dms: true, agent_ids: [bob.agentId] } }),
      authorOtherDm: await observerStream(ws.workspaceId, ws.workspaceKey, 'author-other-dm', { scopes: dmScopes, filters: { include_dms: true, agent_ids: [alice.agentId], dm_conversation_ids: ['dm_other'] } }),
      authorNoDmAccess: await observerStream(ws.workspaceId, ws.workspaceKey, 'author-no-dm', { scopes: deliveryScopes, filters: { agent_ids: [alice.agentId] } }),
      createdAtCutoff: await observerStream(ws.workspaceId, ws.workspaceKey, 'created-at-cutoff', { scopes: dmScopes, filters: { include_dms: true, created_after: createdAt } }),
      createdAfterCutoff: await observerStream(ws.workspaceId, ws.workspaceKey, 'created-after-cutoff', { scopes: dmScopes, filters: { include_dms: true, created_after: plusMs(createdAt, 1) } }),
    };
    await clockPast(createdAt);
    // bob polls, so his answer is held as a pending link until the read.
    await sendDm(bob.token, { to: 'alice', text: 'answer', reply_to_message_id: question.id });
    await stack.settle();
    expect(await read(bob.token, question.id)).toBe(200);

    const receiptsFor = (sock: FakeSocket) => sock.received
      .filter((event) => event.delivery_id === question.delivery.id && (event.type === 'delivery.acked' || event.type === 'delivery.replied'))
      .map((event) => event.type);
    const admitted = ['author', 'authorThisDm', 'createdAtCutoff'];
    for (const [name, observer] of Object.entries(observers)) {
      const expected = admitted.includes(name) ? ['delivery.acked', 'delivery.replied'] : [];
      expect.soft({ name, live: receiptsFor(observer.sock) }).toEqual({ name, live: expected });
      const replayed = (await replayedAcks(observer.token)).map((event) => event.payload.delivery_id);
      expect.soft({ name, replay: replayed }).toEqual({ name, replay: admitted.includes(name) ? [question.delivery.id] : [] });
    }
    expect(observers.author.sock.ofType('delivery.replied')[0]).toMatchObject({ agent_id: bob.agentId, conversation_id: conversationId });
  });

  it('authorizes historical receipts by their message author and creation time on replay, with or without channel context', async () => {
    const ws = await createWorkspace(stack.app, 'read-ack-legacy-author');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    expect((await stack.app.request('/v1/channels', authed(alice.token, { method: 'POST', body: JSON.stringify({ name: 'team' }) }))).status).toBe(201);
    const post = await stack.app.request('/v1/channels/team/messages', authed(alice.token, { method: 'POST', body: JSON.stringify({ text: 'team post' }) }));
    const message = ((await post.json()) as { data: { id: string; created_at: string; channel_id: string } }).data;
    const team = ((await (await stack.app.request('/v1/channels/team', authed(alice.token))).json()) as { data: { id: string } }).data;
    await stack.settle();

    const observers = {
      author: await observerStream(ws.workspaceId, ws.workspaceKey, 'author', { scopes: deliveryScopes, filters: { agent_ids: [alice.agentId] } }),
      recipient: await observerStream(ws.workspaceId, ws.workspaceKey, 'recipient', { scopes: deliveryScopes, filters: { agent_ids: [bob.agentId] } }),
      createdAtCutoff: await observerStream(ws.workspaceId, ws.workspaceKey, 'created-at-cutoff', { scopes: deliveryScopes, filters: { created_after: message.created_at } }),
      createdAfterCutoff: await observerStream(ws.workspaceId, ws.workspaceKey, 'created-after-cutoff', { scopes: deliveryScopes, filters: { created_after: plusMs(message.created_at, 1) } }),
    };
    await clockPast(message.created_at);
    // Receipts as logged without their message's author: one already carrying
    // channel context, one bare, one whose message does not exist.
    const receipt = (messageId: string, deliveryId: string, context: Record<string, string> = {}) => ({
      workspaceId: ws.workspaceId, agentId: alice.agentId, type: 'delivery.acked',
      data: { delivery_id: deliveryId, message_id: messageId, agent_id: bob.agentId, agent_name: 'bob', ...context, status: 'acked', at: new Date().toISOString() },
    });
    await publishEventsToAgents({ db: stack.runtime.deps.db, engine: stack.runtime.deps }, [
      receipt(message.id, 'del_hist_context', { channel_id: team.id, channel: 'team' }),
      receipt(message.id, 'del_hist_bare'),
      receipt('msg_missing', 'del_hist_missing'),
    ]);
    await stack.settle();

    const admitted = ['author', 'createdAtCutoff'];
    for (const [name, observer] of Object.entries(observers)) {
      const replayed = (await replayedAcks(observer.token)).map((event) => event.payload.delivery_id);
      expect.soft({ name, replay: replayed }).toEqual({ name, replay: admitted.includes(name) ? ['del_hist_context', 'del_hist_bare'] : [] });
      // Published without its message's author or creation time, a receipt fails closed live for these filters.
      expect.soft({ name, live: observer.sock.ofType('delivery.acked') }).toEqual({ name, live: [] });
    }
  });
});
