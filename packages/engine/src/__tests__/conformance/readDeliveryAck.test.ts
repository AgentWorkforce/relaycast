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
import { InProcessDeliveryWaiters } from '../../ports/deliveryWaiters.js';

/**
 * `POST /v1/messages/:id/read` consumes the reader's pending delivery
 * (`acked`), so the sender hears `delivery.acked` and a send parked on that
 * row (`wait_ms`) wakes, exactly as for `POST /v1/deliveries/:id/ack`.
 */
describe('mark read as a delivery ack', () => {
  let stack: TestStack;
  beforeEach(() => { stack = makeNodeStack({ ttlMs: 60_000 }); });
  afterEach(async () => {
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
    const { deliveries } = ((await res.json()) as { data: { deliveries: Array<{ id: string; status: string; state: string }> } }).data;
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
      expect(await receipt(alice.token, sent.id, sent.delivery.id)).toMatchObject({ status: 'acked', state: 'consumed' });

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
});
