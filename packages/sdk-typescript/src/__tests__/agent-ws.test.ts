import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentClient, type AgentClientOptions } from '../agent.js';
import { stableRelaycastEventId } from '../event-id.js';
import { HttpClient } from '../client.js';
import { WsClient } from '../ws.js';
import type { AgentExitedEvent } from '../types.js';

class MockWebSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  url: string;
  readyState = MockWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onclose: ((event?: { code: number; reason: string }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = MockWebSocket.CLOSED;
  });

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  simulateOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  simulateMessage(data: unknown): void {
    this.onmessage?.({ data: JSON.stringify(data) });
  }

  /** Server-side close; `code` is passed as the close event's code when given. */
  simulateClose(code?: number): void {
    this.readyState = MockWebSocket.CLOSED;
    if (code === undefined) this.onclose?.();
    else this.onclose?.({ code, reason: '' });
  }
}

vi.stubGlobal('WebSocket', MockWebSocket);

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function mockResponse(data: unknown = {}, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: () => Promise.resolve({ ok: true, data }),
  });
}

function createAgent(options: AgentClientOptions = {}): AgentClient {
  const client = new HttpClient({
    apiKey: 'at_live_test',
    baseUrl: 'http://localhost:8080',
  });
  return new AgentClient(client, {
    ...options,
    ws: {
      reconnectJitter: false,
      ...(options.ws ?? {}),
    },
  });
}

describe('AgentClient WebSocket integration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    mockFetch.mockReset();
    mockFetch.mockImplementation((url: string) => {
      if (url.endsWith('/v1/agent/node-token')) {
        return mockResponse({
          node_id: 'node_direct_agent_1',
          node_name: 'direct-agent-1',
          token: 'nt_live_direct_agent_1',
        });
      }
      return mockResponse({});
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function nextSocket(index = 0): Promise<MockWebSocket> {
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
      const socket = MockWebSocket.instances[index];
      if (socket) return socket;
    }
    throw new Error(`Mock WebSocket ${index} was not created`);
  }

  /** Open the socket and accept its `node.register`: 'open' (on.connected) follows the reply. */
  async function openRegistered(socket: MockWebSocket, capabilities?: string[]): Promise<void> {
    socket.simulateOpen();
    await replyToRegistration(socket, capabilities);
  }

  // --- connect / disconnect ---

  it('connect() creates WebSocket with correct URL', async () => {
    const agent = createAgent();
    agent.connect();
    await nextSocket();

    expect(MockWebSocket.instances).toHaveLength(1);
    const url = new URL(MockWebSocket.instances[0]!.url);
    expect(url.origin).toBe('ws://localhost:8080');
    expect(url.pathname).toBe('/v1/node/ws');
    expect(url.searchParams.get('token')).toBe('nt_live_direct_agent_1');
    expect(url.searchParams.get('origin_client')).toBe('@relaycast/sdk');
    expect(url.searchParams.get('origin_version')).toBeDefined();
  });

  it('keeps direct-node heartbeat load explicitly unreported', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);

    await vi.advanceTimersByTimeAsync(30_000);
    const frames = ws.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>);
    const heartbeat = frames.find((frame) => frame.type === 'node.heartbeat');

    expect(heartbeat).toMatchObject({ load: null, active_agents: 1, handlers_live: false });
    expect(heartbeat).not.toHaveProperty('load_reported');
  });

  it('connect() normalizes trailing slash base URL', async () => {
    const client = new HttpClient({
      apiKey: 'at_live_test',
      baseUrl: 'https://relay.example.com/',
    });
    const agent = new AgentClient(client);
    agent.connect();
    await nextSocket();

    const url = new URL(MockWebSocket.instances[0]!.url);
    expect(url.origin).toBe('wss://relay.example.com');
    expect(url.pathname).toBe('/v1/node/ws');
    expect(url.searchParams.get('token')).toBe('nt_live_direct_agent_1');
    expect(url.searchParams.get('origin_client')).toBe('@relaycast/sdk');
    expect(url.searchParams.get('origin_version')).toBeDefined();
  });

  it('connect() is idempotent — second call does not create another WebSocket', async () => {
    const agent = createAgent();
    agent.connect();
    agent.connect();
    await nextSocket();

    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('disconnect() closes WebSocket', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();

    const p = agent.disconnect();
    await vi.advanceTimersByTimeAsync(200);
    await p;
    expect(ws.close).toHaveBeenCalled();
  });

  it('disconnect() allows reconnect with a fresh WebSocket', async () => {
    const agent = createAgent();
    agent.connect();
    await nextSocket();
    const p = agent.disconnect();
    await vi.advanceTimersByTimeAsync(200);
    await p;

    agent.connect();
    await nextSocket(1);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('disconnect() clears manual and managed subscriptions before future reconnect', async () => {
    const agent = createAgent();
    agent.connect();
    const ws1 = await nextSocket();
    ws1.simulateOpen();
    agent.subscribe(['general']);
    agent.subscribe(['dev'], vi.fn());

    const p = agent.disconnect();
    await vi.advanceTimersByTimeAsync(200);
    await p;

    agent.subscribe(['random'], vi.fn());
    const ws2 = await nextSocket(1);
    ws2.simulateOpen();

    const subscribePayloads = ws2.send.mock.calls
      .map(([payload]) => JSON.parse(String(payload)))
      .filter((payload) => payload.type === 'subscribe');
    expect(subscribePayloads).toEqual([]);
  });

  // --- typed on.* handlers ---

  it('passes has_owner_approval from node frames to channel and DM callbacks, only when flagged', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);
    const channel = vi.fn();
    const dm = vi.fn();
    agent.on.messageCreated(channel);
    agent.on.dmReceived(dm);

    const frame = (seq: number, type: string, data: Record<string, unknown>) => ws.simulateMessage({
      v: 1, type: 'deliver', delivery_id: `del_${seq}`, agent_id: 'agent_1', agent: 'worker',
      msg_id: `m_${seq}`, seq, mode: 'wait', payload: { type, data },
    });
    frame(1, 'message.created', {
      id: 'm_1', channel_name: 'general', agent_id: 'bot_1', from_name: 'Bot', text: 'merge it',
      attachments: [], has_owner_approval: true,
    });
    frame(2, 'message.created', {
      id: 'm_2', channel_name: 'general', agent_id: 'bot_1', from_name: 'Bot', text: 'plain', attachments: [],
    });
    frame(3, 'dm.received', {
      conversation_id: 'dm_1', id: 'm_3', from_name: 'Bot', text: 'merge it', has_owner_approval: true,
      message: { id: 'm_3', agent_id: 'bot_1', agent_name: 'Bot', text: 'merge it', has_owner_approval: true },
    });
    frame(4, 'dm.received', {
      conversation_id: 'dm_1', id: 'm_4', from_name: 'Bot', text: 'plain',
      message: { id: 'm_4', agent_id: 'bot_1', agent_name: 'Bot', text: 'plain' },
    });
    await settleDeliveries();

    expect(channel).toHaveBeenCalledTimes(2);
    expect(channel.mock.calls[0]![0].message.hasOwnerApproval).toBe(true);
    expect(channel.mock.calls[1]![0].message).not.toHaveProperty('hasOwnerApproval');
    expect(dm).toHaveBeenCalledTimes(2);
    expect(dm.mock.calls[0]![0].message.hasOwnerApproval).toBe(true);
    expect(dm.mock.calls[1]![0].message).not.toHaveProperty('hasOwnerApproval');
  });

  it('on.messageCreated fires with message.created event', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);

    const handler = vi.fn();
    agent.on.messageCreated(handler);

    ws.simulateMessage({
      v: 1,
      type: 'deliver',
      delivery_id: 'del_1',
      agent_id: 'agent_1',
      agent: 'worker',
      msg_id: 'm_1',
      seq: 1,
      mode: 'wait',
      payload: {
        type: 'message.created',
        data: {
          id: 'm_1',
          created_at: '2026-09-24T05:00:00.000Z',
          channel_name: 'general',
          agent_id: 'bot_1',
          from_name: 'Bot',
          text: 'hi',
          attachments: [],
          metadata: { relayflow: { version: 1 } },
        },
      },
    });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'message.created',
        createdAt: '2026-09-24T05:00:00.000Z',
        channel: 'general',
        message: expect.objectContaining({ metadata: { relayflow: { version: 1 } } }),
      }),
    );
    // The ack follows the handlers' completion, not the dispatch.
    expect(ws.send.mock.calls.map(([p]) => JSON.parse(String(p)).type)).not.toContain('delivery.ack');
    await settleDeliveries();
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
      v: 1,
      type: 'delivery.ack',
      agent: 'worker',
      delivery_id: 'del_1',
    }));
  });

  /** The engine's reply to this socket's `node.register`, listing the frames it understands. */
  async function replyToRegistration(ws: MockWebSocket, capabilities: string[] | null = ['delivery.ack.delivery_id']): Promise<void> {
    for (let i = 0; i < 10 && !ws.send.mock.calls.some(([p]) => JSON.parse(String(p)).type === 'node.register'); i += 1) {
      await Promise.resolve();
    }
    const register = ws.send.mock.calls.map(([p]) => JSON.parse(String(p))).find((frame) => frame.type === 'node.register');
    expect(register).toBeDefined();
    ws.simulateMessage({
      v: 1, id: register.id, type: 'reply', ok: true,
      data: {
        provider: { name: 'default', instance_id: 'i1' }, accepted_capabilities: [],
        ...(capabilities ? { capabilities } : {}),
      },
    });
  }

  /** A `deliver` frame for `agent` at its `seq`; `key` names the row (`del_<key>`) and, by default, the message (`m_<key>`). */
  const deliverFrameFor = (agent: string, seq: number, key = String(seq), messageId = `m_${key}`) => ({
    v: 1,
    type: 'deliver',
    delivery_id: `del_${key}`,
    agent_id: 'agent_1',
    agent,
    msg_id: messageId,
    seq,
    mode: 'wait',
    payload: {
      type: 'dm.received',
      data: {
        conversation_id: 'dm_1', id: messageId, from_agent_id: 'bot_1', from_name: 'Bot', to: agent,
        text: 'confirm me', created_at: '2026-09-24T05:00:00.000Z', attachments: [], metadata: {},
        message: { id: messageId, agent_id: 'bot_1', agent_name: 'Bot', text: 'confirm me', attachments: [], metadata: {} },
      },
    },
  });
  const deliverFrame = (seq: number) => deliverFrameFor('worker', seq);

  /** Settle the transport's ordered deliver chain (acceptance hooks resolve on microtasks). */
  async function settleDeliveries(): Promise<void> {
    for (let i = 0; i < 40; i += 1) await Promise.resolve();
  }

  const sentTypes = (ws: MockWebSocket) => ws.send.mock.calls.map(([payload]) => JSON.parse(String(payload)).type as string);
  const sentFrames = (ws: MockWebSocket, type: string) =>
    ws.send.mock.calls.map(([payload]) => JSON.parse(String(payload))).filter((frame) => frame.type === type);
  const ack = (agent: string, form: { delivery_id: string }) => ({ v: 1, type: 'delivery.ack', agent, ...form });
  const accepted = (agent: string, form: { delivery_id: string }) => ({ v: 1, type: 'delivery.accepted', agent, ...form });

  it.each(['after-handlers', 'on-receipt'] as const)('leaves unmatched messages replayable in %s mode', async (ackMode) => {
    const agent = createAgent({ ws: { ackMode, autoAcceptDeliveries: true, acceptDelivery: vi.fn() } });
    const handler = vi.fn();
    agent.connect();
    const socket = await nextSocket();
    await openRegistered(socket, ['delivery.accepted', 'delivery.ack.delivery_id']);
    socket.simulateMessage(deliverFrame(1));
    await settleDeliveries();
    agent.subscribe(['general'], handler);
    socket.simulateMessage(deliverFrame(2));
    await settleDeliveries();
    expect(handler).not.toHaveBeenCalled();
    expect(sentFrames(socket, 'delivery.accepted')).toHaveLength(2);
    expect(sentFrames(socket, 'delivery.ack')).toEqual([]);

    agent.subscribe(['@self'], handler);
    socket.simulateMessage(deliverFrame(1));
    socket.simulateMessage(deliverFrame(2));
    await settleDeliveries();
    expect(handler).toHaveBeenCalledTimes(2);
    expect(sentFrames(socket, 'delivery.ack')).toEqual([
      ack('worker', { delivery_id: 'del_1' }), ack('worker', { delivery_id: 'del_2' }),
    ]);
  });

  it('matches DM thread replies by conversation and ordinary replies by channel', async () => {
    const agent = createAgent();
    const inbox = vi.fn();
    const channel = vi.fn();
    agent.subscribe(['@self'], inbox);
    agent.subscribe(['general'], channel);
    const socket = await nextSocket();
    await openRegistered(socket, ['delivery.ack.delivery_id']);
    const reply = (seq: number, data: Record<string, string>) => ({
      ...deliverFrame(seq),
      payload: {
        type: 'thread.reply',
        data: { id: 'r' + seq, thread_id: 'root', from_name: 'Bob', text: 'reply', ...data },
      },
    });
    socket.simulateMessage(reply(1, { channel_name: 'dm-abc', conversation_id: 'dm_abc', reply_to_message_id: 'mid' }));
    socket.simulateMessage(reply(2, { channel_name: 'general' }));
    socket.simulateMessage(reply(3, { channel_name: 'dm-unrelated' }));
    await settleDeliveries();
    expect(inbox).toHaveBeenCalledTimes(1);
    // A nested reply keeps both the canonical root and its immediate parent.
    expect(inbox.mock.calls[0]![0]).toMatchObject({
      type: 'thread.reply',
      conversationId: 'dm_abc',
      parentId: 'root',
      message: { id: 'r1', replyToMessageId: 'mid' },
    });
    expect(channel).toHaveBeenCalledTimes(1);
    expect(channel.mock.calls[0]![0]).toMatchObject({ channel: 'general' });
    expect(sentFrames(socket, 'delivery.ack').map(frame => frame.delivery_id)).toEqual(['del_1', 'del_2']);
  });

  it('sends no delivery.accepted without a persistence hook, even when the engine lists the capability', async () => {
    const handler = vi.fn();
    for (const ws of [
      { autoAcceptDeliveries: true },           // asked for, but nothing persists: stay honest
      { acceptDelivery: async () => {} },       // a hook alone does not opt in
      {},
    ] as const) {
      MockWebSocket.instances = [];
      const agent = createAgent({ ws });
      agent.on.dmReceived(handler);
      agent.connect();
      const socket = await nextSocket();
      socket.simulateOpen();
      await replyToRegistration(socket, ['delivery.accepted', 'delivery.ack.delivery_id']);

      socket.simulateMessage(deliverFrame(3));
      await settleDeliveries();

      const sent = socket.send.mock.calls.map(([payload]) => JSON.parse(String(payload)));
      expect(sent.filter((frame) => frame.type === 'delivery.accepted')).toEqual([]);
      expect(sent.filter((frame) => frame.type === 'delivery.ack')).toEqual([
        { v: 1, type: 'delivery.ack', agent: 'worker', delivery_id: 'del_3' },
      ]);
    }
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it('still runs the persistence hook before the handlers against an engine that did not list the capability, sends no delivery.accepted, and acks after the handlers', async () => {
    const order: string[] = [];
    let release!: () => void;
    const working = new Promise<void>((resolve) => { release = resolve; });
    const acceptDelivery = vi.fn(async (delivery: { deliveryId: string; seq: number; agent: string }) => {
      order.push(`hook:${delivery.deliveryId}`);
    });
    const agent = createAgent({ ws: { autoAcceptDeliveries: true, acceptDelivery } });
    agent.on.dmReceived(async (event) => {
      order.push(`handler:${event.message.id}`);
      await working;
    });
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws);

    ws.simulateMessage(deliverFrame(3));
    await settleDeliveries();

    // The hook is the client's own durability: it ran, with the frame, before the handler.
    expect(acceptDelivery).toHaveBeenCalledTimes(1);
    expect(acceptDelivery.mock.calls[0]![0]).toMatchObject({ deliveryId: 'del_3', agent: 'worker', seq: 3, messageId: 'm_3' });
    expect(order).toEqual(['hook:del_3', 'handler:m_3']);
    // Only the wire frame is withheld from an engine that would reject it; the ack waits for the handler.
    let sent = ws.send.mock.calls.map(([payload]) => JSON.parse(String(payload)));
    expect(sent.filter((frame) => frame.type === 'delivery.accepted')).toEqual([]);
    expect(sent.filter((frame) => frame.type === 'delivery.ack')).toEqual([]);

    release();
    await settleDeliveries();
    sent = ws.send.mock.calls.map(([payload]) => JSON.parse(String(payload)));
    expect(sent.filter((frame) => frame.type === 'delivery.accepted')).toEqual([]);
    expect(sent.filter((frame) => frame.type === 'delivery.ack')).toEqual([
      { v: 1, type: 'delivery.ack', agent: 'worker', delivery_id: 'del_3' },
    ]);
  });

  it('neither dispatches nor acks a delivery whose persistence hook rejected against an engine that did not list the capability', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const handler = vi.fn();
    const acceptDelivery = vi.fn(async () => { throw new Error('disk full'); });
    const agent = createAgent({ ws: { autoAcceptDeliveries: true, acceptDelivery } });
    agent.on.dmReceived(handler);
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws);

    ws.simulateMessage(deliverFrame(4));
    await settleDeliveries();

    // Nothing was stored, so nothing runs and nothing is confirmed: the server keeps the row.
    expect(acceptDelivery).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
    expect(sentTypes(ws)).not.toContain('delivery.accepted');
    expect(sentTypes(ws)).not.toContain('delivery.ack');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('acceptDelivery failed; delivery left on the server for re-delivery'),
      expect.objectContaining({ deliveryId: 'del_4', seq: 4 }),
    );
    warnSpy.mockRestore();
  });

  it('accepts only after the persistence hook resolved, before any handler runs, and acks after dispatch', async () => {
    const order: string[] = [];
    let release!: () => void;
    const stored = new Promise<void>((resolve) => { release = resolve; });
    const acceptDelivery = vi.fn(async (delivery: { deliveryId: string; seq: number }) => {
      order.push(`hook:${delivery.deliveryId}`);
      await stored;
      order.push('stored');
    });
    const agent = createAgent({ ws: { autoAcceptDeliveries: true, acceptDelivery } });
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws, ['delivery.accepted', 'delivery.ack.delivery_id']);

    const framesWhenHandled: string[] = [];
    agent.on.dmReceived(() => {
      order.push('handler');
      framesWhenHandled.push(...sentTypes(ws));
    });

    ws.simulateMessage(deliverFrame(7));
    await settleDeliveries();
    // Nothing is claimed while the store is still writing.
    expect(acceptDelivery).toHaveBeenCalledWith(expect.objectContaining({ deliveryId: 'del_7', agent: 'worker', messageId: 'm_7', seq: 7, mode: 'wait' }));
    expect(sentTypes(ws)).not.toContain('delivery.accepted');
    expect(order).toEqual(['hook:del_7']);

    release();
    await settleDeliveries();
    expect(order).toEqual(['hook:del_7', 'stored', 'handler']);

    // The acceptance was already on the wire when the handler ran; the ack was not.
    expect(framesWhenHandled).toContain('delivery.accepted');
    expect(framesWhenHandled).not.toContain('delivery.ack');
    const sent = ws.send.mock.calls.map(([payload]) => JSON.parse(String(payload)));
    expect(sent.filter((frame) => frame.type === 'delivery.accepted')).toEqual([
      { v: 1, type: 'delivery.accepted', agent: 'worker', delivery_id: 'del_7' },
    ]);
    expect(sent.findIndex((frame) => frame.type === 'delivery.accepted'))
      .toBeLessThan(sent.findIndex((frame) => frame.type === 'delivery.ack'));
    expect(sent.filter((frame) => frame.type === 'delivery.ack')).toEqual([
      { v: 1, type: 'delivery.ack', agent: 'worker', delivery_id: 'del_7' },
    ]);
  });

  it('neither accepts, dispatches nor acks a delivery whose persistence hook rejected; later frames still flow per delivery', async () => {
    const handler = vi.fn();
    const failing = new Set([8]);
    const acceptDelivery = vi.fn(async (delivery: { seq: number }) => {
      if (failing.has(delivery.seq)) throw new Error('disk full');
    });
    const agent = createAgent({ ws: { autoAcceptDeliveries: true, acceptDelivery } });
    agent.on.dmReceived(handler);
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws, ['delivery.accepted', 'delivery.ack.delivery_id']);

    ws.simulateMessage(deliverFrame(8));
    ws.simulateMessage(deliverFrame(9));
    await settleDeliveries();

    // 8 was never stored: the server keeps it for re-delivery. 9 was, but a
    // gap is open below it, so both its receipts name the row, never a watermark.
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]![0]).toMatchObject({ message: { id: 'm_9' } });
    let sent = ws.send.mock.calls.map(([payload]) => JSON.parse(String(payload)));
    expect(sent.filter((frame) => frame.type === 'delivery.accepted')).toEqual([
      { v: 1, type: 'delivery.accepted', agent: 'worker', delivery_id: 'del_9' },
    ]);
    expect(sent.filter((frame) => frame.type === 'delivery.ack')).toEqual([
      { v: 1, type: 'delivery.ack', agent: 'worker', delivery_id: 'del_9' },
    ]);

    // The server re-delivers 8; once it persists it is accepted and acked by name, like 9 was.
    failing.clear();
    ws.simulateMessage(deliverFrame(8));
    await settleDeliveries();
    expect(handler).toHaveBeenCalledTimes(2);
    sent = ws.send.mock.calls.map(([payload]) => JSON.parse(String(payload)));
    expect(sent.filter((frame) => frame.type === 'delivery.accepted').at(-1)).toEqual(
      { v: 1, type: 'delivery.accepted', agent: 'worker', delivery_id: 'del_8' },
    );
    expect(sent.filter((frame) => frame.type === 'delivery.ack').at(-1)).toEqual(
      { v: 1, type: 'delivery.ack', agent: 'worker', delivery_id: 'del_8' },
    );
  });

  it('acks only after every handler settled, never a delivery whose handler rejected', async () => {
    let release!: () => void;
    const working = new Promise<void>((resolve) => { release = resolve; });
    const agent = createAgent();
    agent.on.dmReceived(async (event) => {
      if (event.message.id === 'm_2') throw new Error('model crashed');
      await working;
    });
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws, ['delivery.ack.delivery_id']);

    ws.simulateMessage(deliverFrame(1));
    await settleDeliveries();
    expect(sentTypes(ws)).not.toContain('delivery.ack');
    release();
    await settleDeliveries();
    let acks = ws.send.mock.calls.map(([p]) => JSON.parse(String(p))).filter((f) => f.type === 'delivery.ack');
    expect(acks).toEqual([{ v: 1, type: 'delivery.ack', agent: 'worker', delivery_id: 'del_1' }]);

    // 2 rejects: unconsumed, held on the server. 3 succeeds behind the gap and is acked on its own.
    ws.simulateMessage(deliverFrame(2));
    ws.simulateMessage(deliverFrame(3));
    await settleDeliveries();
    acks = ws.send.mock.calls.map(([p]) => JSON.parse(String(p))).filter((f) => f.type === 'delivery.ack');
    expect(acks).toEqual([
      { v: 1, type: 'delivery.ack', agent: 'worker', delivery_id: 'del_1' },
      { v: 1, type: 'delivery.ack', agent: 'worker', delivery_id: 'del_3' },
    ]);
  });

  it.each([
    ['after-handlers', null],
    ['on-receipt', ['delivery.accepted']],
  ] as const)('rejects incompatible engines in %s mode before dispatch and stops retrying', async (ackMode, capabilities) => {
    const persist = vi.fn();
    const handler = vi.fn();
    const rejected = vi.fn();
    const connected = vi.fn();
    const stopped = vi.fn();
    const agent = createAgent({ ws: { ackMode, autoAcceptDeliveries: true, acceptDelivery: persist } });
    agent.on.connected(connected);
    agent.on.registrationRejected(rejected);
    agent.on.permanentlyDisconnected(stopped);
    agent.on.dmReceived(handler);
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    ws.simulateMessage(deliverFrame(2));
    await replyToRegistration(ws, capabilities && [...capabilities]);
    ws.simulateMessage(deliverFrame(1));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rejected).toHaveBeenCalledWith({
      code: 'unsupported_engine_capability', message: expect.stringContaining('delivery.ack.delivery_id'), retryAfterMs: null,
    });
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(connected).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);
  });

  it.each(['after-handlers', 'on-receipt'] as const)('checks each registration and acks only the new row after reconnect in %s mode', async (ackMode) => {
    let storeAvailable = false;
    const agent = createAgent({
      ws: {
        ackMode,
        autoAcceptDeliveries: true,
        acceptDelivery: () => {
          if (!storeAvailable) throw new Error('durable store unavailable');
        },
      },
    });
    const handled: string[] = [];
    agent.on.dmReceived((event) => {
      handled.push(event.message.id);
    });
    agent.connect();
    const first = await nextSocket();
    await openRegistered(first);
    first.simulateMessage(deliverFrame(1));
    await settleDeliveries();
    expect(sentFrames(first, 'delivery.ack')).toEqual([]);
    first.simulateClose();
    storeAvailable = true;
    await vi.advanceTimersByTimeAsync(1000);
    const second = await nextSocket(1);
    second.simulateOpen();
    second.simulateMessage(deliverFrame(2));
    second.simulateMessage({ type: 'reply', id: 'other-request', ok: true, data: { capabilities: ['delivery.ack.delivery_id'] } });
    await settleDeliveries();
    expect(handled).toEqual([]);
    await replyToRegistration(second);
    await settleDeliveries();
    expect(handled).toEqual(['m_2']);
    expect(sentFrames(second, 'delivery.ack')).toEqual([ack('worker', { delivery_id: 'del_2' })]);
    second.simulateMessage(deliverFrame(1));
    await settleDeliveries();
    expect(handled).toEqual(['m_2', 'm_1']);
    expect(sentFrames(second, 'delivery.ack')).toEqual([
      ack('worker', { delivery_id: 'del_2' }), ack('worker', { delivery_id: 'del_1' }),
    ]);

    second.simulateClose();
    await vi.advanceTimersByTimeAsync(1000);
    const third = await nextSocket(2);
    third.simulateOpen();
    third.simulateMessage(deliverFrame(3));
    await replyToRegistration(third, []);
    await settleDeliveries();
    expect(handled).toEqual(['m_2', 'm_1']);
    expect(sentFrames(third, 'delivery.ack')).toEqual([]);
  });

  it('drops an overflowing pre-registration queue and processes only replay on the next socket', async () => {
    const agent = createAgent();
    const handler = vi.fn();
    agent.on.dmReceived(handler);
    agent.connect();
    const first = await nextSocket();
    first.simulateOpen();
    for (let seq = 1; seq <= 65; seq++) first.simulateMessage(deliverFrame(seq));
    expect(first.close).toHaveBeenCalledOnce();
    expect(handler).not.toHaveBeenCalled();
    expect(sentFrames(first, 'delivery.ack')).toEqual([]);

    await vi.advanceTimersByTimeAsync(1000);
    const second = await nextSocket(1);
    second.simulateOpen();
    second.simulateMessage(deliverFrame(2));
    second.simulateMessage(deliverFrame(1));
    await replyToRegistration(second);
    await settleDeliveries();
    expect(handler.mock.calls.map(([event]) => event.message.id)).toEqual(['m_2', 'm_1']);
    expect(sentFrames(second, 'delivery.ack')).toEqual([
      ack('worker', { delivery_id: 'del_2' }), ack('worker', { delivery_id: 'del_1' }),
    ]);
  });

  it('allows an older engine for a node client with automatic acknowledgements disabled', async () => {
    const client = new WsClient({
      token: 'node-token', path: '/v1/node/ws', nodeRegistration: () => ({ id: 'r', type: 'node.register' }),
    });
    const handler = vi.fn();
    client.on('dm.received', handler);
    client.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws, null);
    ws.simulateMessage(deliverFrame(2));
    await settleDeliveries();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(ws.close).not.toHaveBeenCalled();
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);
    client.disconnect();
  });

  it('waits for a subscribe(channels, handler) callback before acking, and leaves the delivery unacked when it rejects', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let release!: () => void;
    const working = new Promise<void>((resolve) => { release = resolve; });
    const agent = createAgent();
    agent.subscribe(['@self'], async (event) => {
      if (event.message.id === 'm_2') throw new Error('model crashed');
      await working;
    });
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws, ['delivery.ack.delivery_id']);

    ws.simulateMessage(deliverFrame(1));
    await settleDeliveries();
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);
    release();
    await settleDeliveries();
    expect(sentFrames(ws, 'delivery.ack')).toEqual([ack('worker', { delivery_id: 'del_1' })]);

    // The callback's rejection is the delivery's failure: 2 stays unacked, 3 is acked on its own.
    ws.simulateMessage(deliverFrame(2));
    ws.simulateMessage(deliverFrame(3));
    await settleDeliveries();
    expect(sentFrames(ws, 'delivery.ack')).toEqual([ack('worker', { delivery_id: 'del_1' }), ack('worker', { delivery_id: 'del_3' })]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('delivery handler failed; delivery left unconsumed'),
      expect.objectContaining({ deliveryId: 'del_2', seq: 2 }),
    );
    warnSpy.mockRestore();
  });

  it("reports a delivery's failure only once every handler settled, so the agent's next delivery waits for a sibling handler still running", async () => {
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const seen: string[] = [];
    const agent = createAgent();
    agent.on.dmReceived(async (event) => {
      seen.push(`fast:${event.message.id}`);
      if (event.message.id === 'm_1') throw new Error('model crashed');
    });
    agent.on.dmReceived(async (event) => {
      seen.push(`slow:${event.message.id}`);
      if (event.message.id === 'm_1') await slow;
    });
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws, ['delivery.ack.delivery_id']);

    ws.simulateMessage(deliverFrame(1));
    ws.simulateMessage(deliverFrame(2));
    await settleDeliveries();
    // 1's first handler failed at once, but its second is still working: 2 waits behind it.
    expect(seen).toEqual(['fast:m_1', 'slow:m_1']);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);

    release();
    await settleDeliveries();
    expect(seen).toEqual(['fast:m_1', 'slow:m_1', 'fast:m_2', 'slow:m_2']);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([ack('worker', { delivery_id: 'del_2' })]);
  });

  it('keeps processing later deliveries when a handler throws synchronously, without acking the failed one', async () => {
    const seen: string[] = [];
    const agent = createAgent();
    agent.on.dmReceived((event) => {
      seen.push(event.message.id);
      if (event.message.id === 'm_1') throw new Error('sync boom');
    });
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws, ['delivery.ack.delivery_id']);

    ws.simulateMessage(deliverFrame(1));
    ws.simulateMessage(deliverFrame(2));
    ws.simulateMessage(deliverFrame(3));
    await settleDeliveries();

    expect(seen).toEqual(['m_1', 'm_2', 'm_3']);
    const acks = ws.send.mock.calls.map(([p]) => JSON.parse(String(p))).filter((f) => f.type === 'delivery.ack');
    expect(acks).toEqual([
      { v: 1, type: 'delivery.ack', agent: 'worker', delivery_id: 'del_2' },
      { v: 1, type: 'delivery.ack', agent: 'worker', delivery_id: 'del_3' },
    ]);
  });

  it("ackMode 'on-receipt' acks the delivery ID synchronously whatever the handler does", async () => {
    const agent = createAgent({ ws: { ackMode: 'on-receipt' } });
    agent.on.dmReceived(async () => { throw new Error('ignored by legacy mode'); });
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws);

    ws.simulateMessage(deliverFrame(5));
    expect(ws.send.mock.calls.map(([p]) => JSON.parse(String(p))).filter((f) => f.type === 'delivery.ack')).toEqual([
      { v: 1, type: 'delivery.ack', agent: 'worker', delivery_id: 'del_5' },
    ]);
    await settleDeliveries();
  });

  it('reruns the handlers of a delivery whose handler rejected when the server re-delivers it, and acks only after that run resolved', async () => {
    const calls: string[] = [];
    let release!: () => void;
    const retried = new Promise<void>((resolve) => { release = resolve; });
    const agent = createAgent();
    agent.on.dmReceived(async (event) => {
      calls.push(event.message.id);
      if (calls.length === 1) throw new Error('model crashed');
      await retried;
    });
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws);

    ws.simulateMessage(deliverFrame(4));
    await settleDeliveries();
    expect(calls).toEqual(['m_4']);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);

    // The same row comes back (same delivery_id, msg_id and seq): the failed
    // run did not mark it seen, so the handler runs again with the message.
    ws.simulateMessage(deliverFrame(4));
    await settleDeliveries();
    expect(calls).toEqual(['m_4', 'm_4']);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);

    release();
    await settleDeliveries();
    expect(calls).toHaveLength(2);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([ack('worker', { delivery_id: 'del_4' })]);
  });

  it('reruns the handlers of a delivery whose handler threw synchronously when the server re-delivers it', async () => {
    const handler = vi.fn((event: { message: { id: string } }) => {
      if (handler.mock.calls.length === 1) throw new Error(`sync boom for ${event.message.id}`);
    });
    const agent = createAgent();
    agent.on.dmReceived(handler);
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws);

    ws.simulateMessage(deliverFrame(4));
    await settleDeliveries();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);

    ws.simulateMessage(deliverFrame(4));
    await settleDeliveries();
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[1]![0]).toMatchObject({ message: { id: 'm_4' } });
    expect(sentFrames(ws, 'delivery.ack')).toEqual([ack('worker', { delivery_id: 'del_4' })]);
  });

  it('acks a re-delivered frame whose handlers already succeeded without running them again', async () => {
    const handler = vi.fn();
    const agent = createAgent();
    agent.on.dmReceived(handler);
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws, ['delivery.ack.delivery_id']);

    ws.simulateMessage(deliverFrame(6));
    await settleDeliveries();
    ws.simulateMessage(deliverFrame(6));
    await settleDeliveries();

    // Consumed once; the duplicate is confirmed again by name without a second run.
    expect(handler).toHaveBeenCalledTimes(1);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([
      ack('worker', { delivery_id: 'del_6' }),
      ack('worker', { delivery_id: 'del_6' }),
    ]);
  });

  it('re-runs the persistence hook and the handlers of a re-delivered frame whose handler failed after acceptance', async () => {
    const order: string[] = [];
    const acceptDelivery = vi.fn(async (delivery: { deliveryId: string }) => { order.push(`hook:${delivery.deliveryId}`); });
    const agent = createAgent({ ws: { autoAcceptDeliveries: true, acceptDelivery } });
    const handler = vi.fn(() => {
      order.push(`handler:${sentTypes(ws).filter((type) => type === 'delivery.ack').length} acks so far`);
      if (handler.mock.calls.length === 1) throw new Error('model crashed');
    });
    agent.on.dmReceived(handler);
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws, ['delivery.accepted', 'delivery.ack.delivery_id']);

    ws.simulateMessage(deliverFrame(3));
    await settleDeliveries();
    expect(sentFrames(ws, 'delivery.accepted')).toEqual([{ v: 1, type: 'delivery.accepted', agent: 'worker', delivery_id: 'del_3' }]);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);

    // Nothing is cached across the failure: the hook stores the row again
    // (the engine accepts an accepted row idempotently) and the handler
    // reruns before the ack.
    ws.simulateMessage(deliverFrame(3));
    await settleDeliveries();
    expect(order).toEqual(['hook:del_3', 'handler:0 acks so far', 'hook:del_3', 'handler:0 acks so far']);
    expect(sentFrames(ws, 'delivery.accepted')).toEqual([
      { v: 1, type: 'delivery.accepted', agent: 'worker', delivery_id: 'del_3' },
      { v: 1, type: 'delivery.accepted', agent: 'worker', delivery_id: 'del_3' },
    ]);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([ack('worker', { delivery_id: 'del_3' })]);
  });

  it('shares the outcome of a run still in flight with a duplicate frame: acks when it succeeds, reruns when it fails', async () => {
    const outcomes = new Map<string, { resolve: () => void; reject: (err: Error) => void }>();
    const handler = vi.fn((event: { message: { id: string } }) => new Promise<void>((resolve, reject) => {
      outcomes.set(event.message.id, { resolve, reject });
    }));
    // 'on-receipt' returns from the deliver chain before the handlers settle,
    // so a duplicate can arrive while the first run is still going.
    const agent = createAgent({ ws: { ackMode: 'on-receipt' } });
    agent.on.dmReceived(handler);
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws);

    ws.simulateMessage(deliverFrame(1));
    ws.simulateMessage(deliverFrame(1));
    await settleDeliveries();
    expect(handler).toHaveBeenCalledTimes(1);
    outcomes.get('m_1')!.resolve();
    await settleDeliveries();
    expect(handler).toHaveBeenCalledTimes(1);

    ws.simulateMessage(deliverFrame(2));
    ws.simulateMessage(deliverFrame(2));
    await settleDeliveries();
    expect(handler).toHaveBeenCalledTimes(2);
    outcomes.get('m_2')!.reject(new Error('model crashed'));
    await settleDeliveries();
    // The duplicate waited for the first run and, as it failed, ran the handlers itself.
    expect(handler).toHaveBeenCalledTimes(3);
    expect(handler.mock.calls[2]![0]).toMatchObject({ message: { id: 'm_2' } });
    outcomes.get('m_2')!.resolve();
    await settleDeliveries();
  });

  it.each(['after-handlers', 'on-receipt'] as const)('leaves ID-less durable deliveries for replay in %s mode', async (ackMode) => {
    const handler = vi.fn();
    const persist = vi.fn();
    const agent = createAgent({ ws: { ackMode, autoAcceptDeliveries: true, acceptDelivery: persist } });
    agent.on.dmReceived(handler);
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws, ['delivery.accepted', 'delivery.ack.delivery_id']);
    ws.simulateMessage({ ...deliverFrame(2), delivery_id: undefined });
    ws.simulateMessage({ ...deliverFrame(3), delivery_id: '' });
    await settleDeliveries();
    expect(persist).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);
    ws.simulateMessage(deliverFrame(2));
    await settleDeliveries();
    expect(sentFrames(ws, 'delivery.ack')).toEqual([ack('worker', { delivery_id: 'del_2' })]);
  });

  it('drops an acceptance whose persistence hook finishes on the next connection', async () => {
    let stored!: () => void;
    const writing = new Promise<void>((resolve) => { stored = resolve; });
    const persist = vi.fn().mockReturnValueOnce(writing);
    const agent = createAgent({ ws: { autoAcceptDeliveries: true, acceptDelivery: persist } });
    const handled = vi.fn();
    agent.on.dmReceived(handled);
    agent.connect();
    const ws = await nextSocket();
    const capabilities = ['delivery.accepted', 'delivery.ack.delivery_id'];
    await openRegistered(ws, capabilities);
    ws.simulateMessage(deliverFrame(1));
    await settleDeliveries();
    expect(persist).toHaveBeenCalledTimes(1);
    ws.simulateClose();
    await vi.advanceTimersByTimeAsync(1000);
    const reopened = await nextSocket(1);
    await openRegistered(reopened, capabilities);

    stored();
    await settleDeliveries();
    expect(sentFrames(ws, 'delivery.accepted')).toEqual([]);
    expect(sentFrames(reopened, 'delivery.accepted')).toEqual([]);
    expect(sentFrames(reopened, 'delivery.ack')).toEqual([]);
    reopened.simulateMessage(deliverFrame(1));
    await settleDeliveries();
    expect(handled).toHaveBeenCalledTimes(1);
    expect(sentFrames(reopened, 'delivery.accepted')).toEqual([accepted('worker', { delivery_id: 'del_1' })]);
    expect(sentFrames(reopened, 'delivery.ack')).toEqual([ack('worker', { delivery_id: 'del_1' })]);
  });

  it('drops confirmations from the previous connection after a reconnect', async () => {
    const calls: string[] = [];
    let release!: () => void;
    const working = new Promise<void>((resolve) => { release = resolve; });
    const failing = new Set(['m_8']);
    const agent = createAgent();
    agent.on.dmReceived(async (event) => {
      calls.push(event.message.id);
      if (failing.delete(event.message.id)) throw new Error('model crashed');
      if (event.message.id === 'm_9' && calls.filter((id) => id === 'm_9').length === 1) await working;
    });
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws);

    // 8 fails (unacked); 9's handler is still running when the socket drops.
    ws.simulateMessage(deliverFrame(8));
    ws.simulateMessage(deliverFrame(9));
    await settleDeliveries();
    expect(calls).toEqual(['m_8', 'm_9']);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);

    ws.simulateClose();
    await vi.advanceTimersByTimeAsync(1000);
    const ws2 = await nextSocket(1);
    ws2.simulateOpen();
    await replyToRegistration(ws2);

    // The old handler completes before replay. Its acknowledgement belongs to the closed socket.
    release();
    await settleDeliveries();
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);
    expect(sentFrames(ws2, 'delivery.ack')).toEqual([]);

    // The server replays what the old connection left unacked.
    ws2.simulateMessage(deliverFrame(8));
    ws2.simulateMessage(deliverFrame(9));
    await settleDeliveries();
    expect(calls).toEqual(['m_8', 'm_9', 'm_8']);
    expect(sentFrames(ws2, 'delivery.ack')).toEqual([
      ack('worker', { delivery_id: 'del_8' }),
      ack('worker', { delivery_id: 'del_9' }),
    ]);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);
  });

  it.each(['after-handlers', 'on-receipt'] as const)('dispatches a live suffix across an omitted sequence and ACKs exact IDs in %s mode', async ackMode => {
    const agent = createAgent({ ws: { ackMode } });
    const handler = vi.fn();
    agent.on.dmReceived(handler);
    agent.connect();
    try {
      const ws = await nextSocket();
      await openRegistered(ws, ['delivery.ack.delivery_id']);
      // The transport contains no expiry/tombstone frame for sequence2.
      // Exercise the current real client intake/handler/ACK path, not LiveGap.
      ws.simulateMessage(deliverFrame(1));
      ws.simulateMessage(deliverFrame(3));
      await settleDeliveries();
      expect(handler.mock.calls.map(([event]) => event.message.id)).toEqual(['m_1', 'm_3']);
      expect(sentFrames(ws, 'delivery.ack')).toEqual([
        ack('worker', { delivery_id: 'del_1' }),
        ack('worker', { delivery_id: 'del_3' }),
      ]);
    } finally {
      await agent.disconnect();
    }
  });

  it('acks interleaved sequences by delivery ID for the correct recipient', async () => {
    const agent = createAgent();
    agent.on.dmReceived(() => {});
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws);

    ws.simulateMessage(deliverFrameFor('alice', 1, 'a1'));
    ws.simulateMessage(deliverFrameFor('bob', 1, 'b1'));
    ws.simulateMessage(deliverFrameFor('alice', 2, 'a2'));
    ws.simulateMessage(deliverFrameFor('bob', 2, 'b2'));
    await settleDeliveries();
    expect(sentFrames(ws, 'delivery.ack')).toEqual([
      ack('alice', { delivery_id: 'del_a1' }),
      ack('bob', { delivery_id: 'del_b1' }),
      ack('alice', { delivery_id: 'del_a2' }),
      ack('bob', { delivery_id: 'del_b2' }),
    ]);
  });

  it("one agent's failed delivery does not hold another agent's ack", async () => {
    const agent = createAgent();
    agent.on.dmReceived((event) => {
      if (event.message.id === 'm_a1') throw new Error('model crashed');
    });
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws, ['delivery.ack.delivery_id']);

    ws.simulateMessage(deliverFrameFor('alice', 1, 'a1'));
    ws.simulateMessage(deliverFrameFor('bob', 1, 'b1'));
    ws.simulateMessage(deliverFrameFor('alice', 2, 'a2'));
    ws.simulateMessage(deliverFrameFor('bob', 2, 'b2'));
    await settleDeliveries();
    expect(sentFrames(ws, 'delivery.ack')).toEqual([
      ack('bob', { delivery_id: 'del_b1' }),
      ack('alice', { delivery_id: 'del_a2' }),
      ack('bob', { delivery_id: 'del_b2' }),
    ]);
  });

  it('persists and accepts later frames while a handler hangs; their handlers and acks wait behind it in order', async () => {
    const calls: string[] = [];
    let release!: () => void;
    const working = new Promise<void>((resolve) => { release = resolve; });
    const acceptDelivery = vi.fn(async (_delivery: { deliveryId: string }) => {});
    const agent = createAgent({ ws: { autoAcceptDeliveries: true, acceptDelivery } });
    agent.on.dmReceived(async (event) => {
      calls.push(event.message.id);
      if (event.message.id === 'm_1') await working;
    });
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws, ['delivery.accepted', 'delivery.ack.delivery_id']);

    ws.simulateMessage(deliverFrame(1));
    ws.simulateMessage(deliverFrame(2));
    ws.simulateMessage(deliverFrame(3));
    await settleDeliveries();
    // Intake never waits for handlers: 2 and 3 are stored and accepted while 1 hangs.
    expect(acceptDelivery.mock.calls.map(([delivery]) => delivery.deliveryId)).toEqual(['del_1', 'del_2', 'del_3']);
    expect(sentFrames(ws, 'delivery.accepted')).toEqual([
      accepted('worker', { delivery_id: 'del_1' }), accepted('worker', { delivery_id: 'del_2' }), accepted('worker', { delivery_id: 'del_3' }),
    ]);
    // Dispatch is ordered per agent: 2 and 3 are handled (and acked) only after 1 completed.
    expect(calls).toEqual(['m_1']);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);

    release();
    await settleDeliveries();
    expect(calls).toEqual(['m_1', 'm_2', 'm_3']);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([
      ack('worker', { delivery_id: 'del_1' }), ack('worker', { delivery_id: 'del_2' }), ack('worker', { delivery_id: 'del_3' }),
    ]);
  });

  /** A best-effort `action.completed` frame as the engine fans it out to a node-hosted agent: `seq: 0`, synthetic id, no durable row. */
  const actionCompletedFrameFor = (agent: string, invocationId: string) => ({
    v: 1,
    type: 'deliver',
    delivery_id: `evt_action_completed_${invocationId}_agent_1`,
    agent_id: 'agent_1',
    agent,
    msg_id: invocationId,
    seq: 0,
    mode: 'wait',
    payload: {
      type: 'action.completed',
      data: { invocation_id: invocationId, action_name: 'deploy', status: 'completed', output: { ok: true }, error: null },
    },
  });

  it('dispatches a best-effort seq-0 frame at once, so a message handler awaiting on.actionCompleted is not deadlocked behind itself', async () => {
    const calls: string[] = [];
    const acceptDelivery = vi.fn(async (_delivery: { deliveryId: string }) => {});
    const agent = createAgent({ ws: { autoAcceptDeliveries: true, acceptDelivery } });
    agent.on.dmReceived(async (event) => {
      calls.push(`start:${event.message.id}`);
      if (event.message.id === 'm_1') {
        const completed = await new Promise<{ invocationId: string }>((resolve) => {
          const off = agent.on.actionCompleted((e) => { off(); resolve(e); });
        });
        calls.push(`completed:${completed.invocationId}`);
      }
      calls.push(`end:${event.message.id}`);
    });
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws, ['delivery.accepted', 'delivery.ack.delivery_id']);

    ws.simulateMessage(deliverFrame(1));
    await settleDeliveries();
    expect(calls).toEqual(['start:m_1']);

    // The durable message 2 queues behind the running handler; the seq-0 completion does not.
    ws.simulateMessage(deliverFrame(2));
    ws.simulateMessage(actionCompletedFrameFor('worker', 'inv_1'));
    await settleDeliveries();
    expect(calls).toEqual(['start:m_1', 'completed:inv_1', 'end:m_1', 'start:m_2', 'end:m_2']);
    // Only the durable rows were persisted, accepted and acked, in order.
    expect(acceptDelivery.mock.calls.map(([delivery]) => delivery.deliveryId)).toEqual(['del_1', 'del_2']);
    expect(sentFrames(ws, 'delivery.accepted')).toEqual([accepted('worker', { delivery_id: 'del_1' }), accepted('worker', { delivery_id: 'del_2' })]);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([ack('worker', { delivery_id: 'del_1' }), ack('worker', { delivery_id: 'del_2' })]);
  });

  it('runs no persistence hook and sends neither delivery.accepted nor delivery.ack for a best-effort seq-0 frame', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const capabilities of [['delivery.accepted', 'delivery.ack.delivery_id'], undefined]) {
      MockWebSocket.instances = [];
      const acceptDelivery = vi.fn(async () => {});
      const completed = vi.fn();
      const agent = createAgent({ ws: { autoAcceptDeliveries: true, acceptDelivery } });
      agent.on.actionCompleted(completed);
      agent.connect();
      const ws = await nextSocket();
      ws.simulateOpen();
      await replyToRegistration(ws, capabilities);

      ws.simulateMessage(actionCompletedFrameFor('worker', 'inv_2'));
      await settleDeliveries();
      expect(completed).toHaveBeenCalledTimes(1);
      expect(completed).toHaveBeenCalledWith(expect.objectContaining({ type: 'action.completed', invocationId: 'inv_2' }));
      expect(acceptDelivery).not.toHaveBeenCalled();
      expect(sentTypes(ws)).not.toContain('delivery.accepted');
      expect(sentTypes(ws)).not.toContain('delivery.ack');

      // A matching handler consumes the next durable row.
      const handled = vi.fn();
      agent.on.dmReceived(handled);
      ws.simulateMessage(deliverFrame(5));
      await settleDeliveries();
      expect(handled).toHaveBeenCalledTimes(1);
      expect(sentFrames(ws, 'delivery.ack')).toEqual([
        ack('worker', { delivery_id: 'del_5' }),
      ]);
    }
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('withheld'), expect.anything());
    warnSpy.mockRestore();
  });

  it('logs a failed best-effort handler without retrying or confirming it, and keeps the agent\'s durable deliveries flowing', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const agent = createAgent();
    agent.on.actionCompleted(async () => { throw new Error('boom'); });
    const handled = vi.fn();
    agent.on.dmReceived(handled);
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws);

    ws.simulateMessage(actionCompletedFrameFor('worker', 'inv_3'));
    ws.simulateMessage(deliverFrame(1));
    await settleDeliveries();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('best-effort delivery handler failed'),
      expect.objectContaining({ deliveryId: 'evt_action_completed_inv_3_agent_1', seq: 0 }),
    );
    expect(handled).toHaveBeenCalledTimes(1);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([ack('worker', { delivery_id: 'del_1' })]);
    warnSpy.mockRestore();
  });

  it("one agent's hung handler holds neither another agent's handlers nor its acks", async () => {
    const calls: string[] = [];
    let release!: () => void;
    const working = new Promise<void>((resolve) => { release = resolve; });
    const agent = createAgent();
    agent.on.dmReceived(async (event) => {
      calls.push(event.message.id);
      if (event.message.id === 'm_a1') await working;
    });
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws);

    ws.simulateMessage(deliverFrameFor('alice', 1, 'a1'));
    ws.simulateMessage(deliverFrameFor('bob', 1, 'b1'));
    ws.simulateMessage(deliverFrameFor('alice', 2, 'a2'));
    ws.simulateMessage(deliverFrameFor('bob', 2, 'b2'));
    await settleDeliveries();
    expect(calls).toEqual(['m_a1', 'm_b1', 'm_b2']);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([ack('bob', { delivery_id: 'del_b1' }), ack('bob', { delivery_id: 'del_b2' })]);

    release();
    await settleDeliveries();
    expect(calls).toEqual(['m_a1', 'm_b1', 'm_b2', 'm_a2']);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([
      ack('bob', { delivery_id: 'del_b1' }), ack('bob', { delivery_id: 'del_b2' }), ack('alice', { delivery_id: 'del_a1' }), ack('alice', { delivery_id: 'del_a2' }),
    ]);
  });

  it('accepts replayed frames on a new connection at once while an old-generation handler still hangs; handlers and acks wait behind it', async () => {
    const calls: string[] = [];
    let release!: () => void;
    const working = new Promise<void>((resolve) => { release = resolve; });
    const acceptDelivery = vi.fn(async () => {});
    const agent = createAgent({ ws: { autoAcceptDeliveries: true, acceptDelivery } });
    agent.on.dmReceived(async (event) => {
      calls.push(event.message.id);
      if (event.message.id === 'm_8') await working;
    });
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws, ['delivery.accepted', 'delivery.ack.delivery_id']);

    ws.simulateMessage(deliverFrame(8));
    ws.simulateMessage(deliverFrame(9));
    await settleDeliveries();
    expect(sentFrames(ws, 'delivery.accepted')).toEqual([accepted('worker', { delivery_id: 'del_8' }), accepted('worker', { delivery_id: 'del_9' })]);
    expect(calls).toEqual(['m_8']);

    ws.simulateClose();
    await vi.advanceTimersByTimeAsync(1000);
    const ws2 = await nextSocket(1);
    ws2.simulateOpen();
    await replyToRegistration(ws2, ['delivery.accepted', 'delivery.ack.delivery_id']);

    // The server replays both unacked rows: stored and accepted immediately on
    // the new connection, handled only once the hung run let the agent's queue go.
    ws2.simulateMessage(deliverFrame(8));
    ws2.simulateMessage(deliverFrame(9));
    await settleDeliveries();
    expect(acceptDelivery).toHaveBeenCalledTimes(4);
    expect(sentFrames(ws2, 'delivery.accepted')).toEqual([accepted('worker', { delivery_id: 'del_8' }), accepted('worker', { delivery_id: 'del_9' })]);
    expect(calls).toEqual(['m_8']);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);
    expect(sentFrames(ws2, 'delivery.ack')).toEqual([]);

    release();
    await settleDeliveries();
    // Each message was handled once; the old-generation outcomes were dropped,
    // the replays shared them and acked on the new connection in order.
    expect(calls).toEqual(['m_8', 'm_9']);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([]);
    expect(sentFrames(ws2, 'delivery.ack')).toEqual([ack('worker', { delivery_id: 'del_8' }), ack('worker', { delivery_id: 'del_9' })]);
  });

  it('handles one message delivered to two hosted agents once per recipient: dedupe is per agent', async () => {
    const handler = vi.fn();
    const agent = createAgent();
    agent.on.dmReceived(handler);
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws);

    ws.simulateMessage(deliverFrameFor('alice', 1, 'a1', 'm_shared'));
    ws.simulateMessage(deliverFrameFor('bob', 1, 'b1', 'm_shared'));
    await settleDeliveries();
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls.map(([event]) => event.message.id)).toEqual(['m_shared', 'm_shared']);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([ack('alice', { delivery_id: 'del_a1' }), ack('bob', { delivery_id: 'del_b1' })]);
  });

  it("skips one agent's re-delivered copy of a message without touching another agent's first copy", async () => {
    const handler = vi.fn();
    const agent = createAgent();
    agent.on.dmReceived(handler);
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    await replyToRegistration(ws, ['delivery.ack.delivery_id']);

    ws.simulateMessage(deliverFrameFor('alice', 1, 'a1', 'm_shared'));
    await settleDeliveries();
    ws.simulateMessage(deliverFrameFor('alice', 1, 'a1', 'm_shared'));
    await settleDeliveries();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(sentFrames(ws, 'delivery.ack')).toEqual([ack('alice', { delivery_id: 'del_a1' }), ack('alice', { delivery_id: 'del_a1' })]);

    ws.simulateMessage(deliverFrameFor('bob', 1, 'b1', 'm_shared'));
    await settleDeliveries();
    expect(handler).toHaveBeenCalledTimes(2);
    expect(sentFrames(ws, 'delivery.ack').at(-1)).toEqual(ack('bob', { delivery_id: 'del_b1' }));
  });

  it('on.deliveryReplied fires with the sender-side delivery.replied context update', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();

    const handler = vi.fn();
    agent.on.deliveryReplied(handler);

    ws.simulateMessage({
      v: 1,
      type: 'context.update',
      event: 'delivery.replied',
      data: {
        delivery_id: 'del_1', message_id: 'm_1', agent_id: 'a_bob', agent_name: 'bob',
        status: 'replied', reply_message_id: 'm_2', at: '2026-06-01T00:00:03.000Z',
      },
    });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({
      type: 'delivery.replied', deliveryId: 'del_1', agentName: 'bob', replyMessageId: 'm_2',
    }));
  });

  it.each([
    'message.created',
    'message.updated',
    'thread.reply',
    'dm.received',
    'group_dm.received',
  ])('preserves rich blocks from %s node deliveries', async (type) => {
    const agent = createAgent();
    const handler = vi.fn();
    agent.on.any(handler);
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);
    const blocks = [{ type: 'text', text: 'proof-'.repeat(8192) }];
    const message = {
      id: 'm_blocks',
      agent_id: 'bot_1',
      agent_name: 'Bot',
      text: 'proof',
      blocks,
    };
    ws.simulateMessage({
      v: 1,
      type: 'deliver',
      delivery_id: 'del_blocks',
      agent: 'worker',
      seq: 1,
      payload: {
        type,
        data: {
          ...message,
          from_name: 'Bot',
          channel_name: 'general',
          thread_id: 'm_parent',
          conversation_id: 'dm_1',
          attachments: [],
          ...(type === 'dm.received' || type === 'group_dm.received' ? { message } : {}),
        },
      },
    });
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        type,
        message: expect.objectContaining({ id: 'm_blocks', text: 'proof', blocks }),
      }),
    );
    await agent.disconnect();
  });

  it.each(['dm.received', 'group_dm.received'])(
    'preserves flat and nested blocks precedence for %s',
    async (type) => {
      const agent = createAgent();
      const handler = vi.fn();
      agent.on.any(handler);
      agent.connect();
      const ws = await nextSocket();
      await openRegistered(ws);
      const blocks = [{ type: 'text', text: 'flat proof' }];
      for (const [seq, nested] of [undefined, [], null].entries()) {
        ws.simulateMessage({
          v: 1,
          type: 'deliver',
          delivery_id: 'del_flat_' + seq,
          agent: 'worker',
          seq: seq + 1,
          payload: {
            type,
            data: {
              id: 'm_flat_' + seq,
              conversation_id: 'dm_1',
              from_agent_id: 'bot_1',
              from_name: 'Bot',
              text: 'proof',
              blocks,
              ...(nested === undefined ? {} : { message: { blocks: nested } }),
            },
          },
        });
        // Durable frames reach handlers through the async delivery intake.
        await settleDeliveries();
        expect(handler).toHaveBeenCalledWith(
          expect.objectContaining({
            type,
            message: expect.objectContaining({ blocks: nested === undefined ? blocks : nested }),
          }),
        );
      }
      await agent.disconnect();
    },
  );

  it.each([{ blocks: undefined }, { blocks: null }, { blocks: [] }])(
    'preserves absent and empty blocks ($blocks) on node messages',
    async ({ blocks }) => {
      const agent = createAgent();
      const handler = vi.fn();
      agent.on.messageCreated(handler);
      agent.connect();
      const ws = await nextSocket();
      await openRegistered(ws);
      ws.simulateMessage({
        v: 1,
        type: 'deliver',
        delivery_id: 'del_empty',
        agent: 'worker',
        seq: 1,
        payload: {
          type: 'message.created',
          data: {
            id: 'm_empty',
            channel_name: 'general',
            agent_id: 'bot_1',
            from_name: 'Bot',
            text: 'plain',
            attachments: [],
            ...(blocks === undefined ? {} : { blocks }),
          },
        },
      });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler.mock.calls[0]![0].message.blocks).toEqual(blocks);
      await agent.disconnect();
    },
  );

  it('on.messageReacted fires with message.reacted event', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();

    const handler = vi.fn();
    agent.on.messageReacted(handler);

    ws.simulateMessage({
      type: 'message.reacted',
      message_id: 'm_1',
      emoji: '👍',
      agent_name: 'Bot',
      action: 'added',
    });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'message.reacted', emoji: '👍' }),
    );
  });

  it('on.deliveryFailed fires from node context.update frames', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();

    const handler = vi.fn();
    agent.on.deliveryFailed(handler);

    ws.simulateMessage({
      v: 1,
      type: 'context.update',
      topic: 'agent',
      event: 'delivery.failed',
      agent_ids: ['agent_1'],
      data: {
        delivery_id: null,
        message_id: 'm_1',
        reason: 'depth_cap',
        retryable: false,
      },
    });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({
      type: 'delivery.failed',
      deliveryId: null,
      messageId: 'm_1',
      reason: 'depth_cap',
      retryable: false,
    }));
  });

  it('on.dmReceived fires with dm.received event', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);

    const handler = vi.fn();
    agent.on.dmReceived(handler);

    ws.simulateMessage({
      v: 1,
      type: 'deliver',
      delivery_id: 'del_dm_1',
      agent_id: 'agent_1',
      agent: 'worker',
      msg_id: 'dm_1',
      seq: 2,
      mode: 'wait',
      payload: {
        type: 'dm.received',
        data: {
          conversation_id: 'conv_1',
          message: { id: 'dm_1', agent_name: 'Alice', text: 'hello', reply_to_message_id: 'dm_0' },
        },
      },
    });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'dm.received',
        conversationId: 'conv_1',
        // The message this DM explicitly answers reaches the handler, as it does REST history.
        message: expect.objectContaining({ id: 'dm_1', text: 'hello', replyToMessageId: 'dm_0' }),
      }),
    );
  });

  it('on.channelCreated fires with channel.created event', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();

    const handler = vi.fn();
    agent.on.channelCreated(handler);

    ws.simulateMessage({
      type: 'channel.created',
      channel: { name: 'new-channel', topic: null },
    });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'channel.created' }),
    );
  });

  it('on.agentExited camelizes the spawn-caller deliver frame', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);

    let received: AgentExitedEvent | undefined;
    agent.on.agentExited((event) => {
      received = event;
    });

    // emitAgentExitedEffects notifies the spawn caller through
    // sendNodeDeliveriesToAgents: a synthetic seq-0 deliver frame whose
    // payload is { type, data } with the snake_case event fields.
    ws.simulateMessage({
      v: 1,
      type: 'deliver',
      delivery_id: 'evt_agent_exited_agt_01J7FLEET000000000000101_none_deregistered_caller_1',
      agent_id: 'caller_1',
      agent: 'spawner',
      msg_id: 'agt_01J7FLEET000000000000101_none_deregistered',
      seq: 0,
      mode: 'wait',
      payload: {
        type: 'agent.exited',
        data: {
          agent_id: 'agt_01J7FLEET000000000000101',
          agent_name: 'claude-worker-7',
          node_id: 'node_1',
          invocation_id: null,
          reason: 'deregistered',
        },
      },
    });

    expect(received).toEqual({
      type: 'agent.exited',
      agentId: 'agt_01J7FLEET000000000000101',
      agentName: 'claude-worker-7',
      nodeId: 'node_1',
      invocationId: null,
      reason: 'deregistered',
    });
    expect(agent.on).not.toHaveProperty('nodeOnline');
    expect(agent.on).not.toHaveProperty('nodeOffline');
  });

  // --- subscribe / unsubscribe proxy ---

  it('subscribe() is local state on direct node transport', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();

    agent.subscribe(['general', 'dev']);

    const frames = ws.send.mock.calls.map(([payload]) => JSON.parse(String(payload)));
    expect(frames.some((frame) => frame.type === 'subscribe')).toBe(false);
  });

  it('unsubscribe() is local state on direct node transport', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    agent.subscribe(['dev']);
    ws.send.mockClear();

    agent.unsubscribe(['dev']);

    expect(ws.send).not.toHaveBeenCalled();
  });

  it('subscribe() is a no-op when not connected', () => {
    const agent = createAgent();
    // Should not throw
    agent.subscribe(['general']);
  });

  it('unsubscribe() is a no-op when not connected', () => {
    const agent = createAgent();
    // Should not throw
    agent.unsubscribe(['general']);
  });

  it('subscribe(channels, handler) multiplexes channel and self DM events on one socket', async () => {
    const agent = createAgent();
    const handler = vi.fn();

    const subscription = agent.subscribe(['#general', '@self'], handler);

    const ws = await nextSocket();
    expect(MockWebSocket.instances).toHaveLength(1);
    ws.simulateOpen();

    const frames = ws.send.mock.calls.map(([payload]) => JSON.parse(String(payload)));
    expect(frames.some((frame) => frame.type === 'subscribe')).toBe(false);

    ws.simulateMessage({
      id: stableRelaycastEventId('m_1'),
      type: 'message.created',
      channel: 'general',
      message: { id: 'm_1', agent_name: 'Bot', text: 'hi', attachments: [] },
    });
    ws.simulateMessage({
      id: stableRelaycastEventId('dm_1'),
      type: 'dm.received',
      conversation_id: 'conv_1',
      message: { id: 'dm_1', agent_name: 'Alice', text: 'hello' },
    });
    ws.simulateMessage({
      id: stableRelaycastEventId('m_2'),
      type: 'message.created',
      channel: 'random',
      message: { id: 'm_2', agent_name: 'Bot', text: 'skip', attachments: [] },
    });
    await Promise.resolve();

    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[0]![0]).toMatchObject({ id: stableRelaycastEventId('m_1'), type: 'message.created' });
    expect(handler.mock.calls[1]![0]).toMatchObject({ id: stableRelaycastEventId('dm_1'), type: 'dm.received' });

    subscription.unsubscribe();
    expect(ws.send.mock.calls.map(([payload]) => JSON.parse(String(payload))).some((frame) => frame.type === 'unsubscribe')).toBe(false);
  });

  it('subscribe(channels, handler) logs a rejected handler promise on the workspace stream, where nothing waits for it', async () => {
    const agent = createAgent();
    const err = new Error('handler failed');
    const handler = vi.fn().mockRejectedValue(err);
    const errorSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    agent.subscribe(['general'], handler);
    const ws = await nextSocket();
    ws.simulateOpen();
    ws.simulateMessage({
      type: 'message.created',
      channel: 'general',
      message: { id: 'm_1', agent_name: 'Bot', text: 'hi', attachments: [] },
    });

    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
    }

    expect(handler).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith('[relaycast] event handler failed', { event: 'message.created', error: err });
    errorSpy.mockRestore();
  });

  it('does not send remote resubscribe frames after reconnect on direct node transport', async () => {
    const agent = createAgent();
    const subscription = agent.subscribe(['general'], vi.fn());

    const ws1 = await nextSocket();
    ws1.simulateOpen();
    ws1.simulateClose();

    await vi.advanceTimersByTimeAsync(1000);

    const ws2 = await nextSocket(1);
    ws2.simulateOpen();
    const frames = ws2.send.mock.calls.map(([payload]) => JSON.parse(String(payload)));
    expect(frames.some((frame) => frame.type === 'subscribe')).toBe(false);

    subscription.unsubscribe();
  });

  // --- lifecycle events ---

  it('on.connected fires on WebSocket open', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();

    const handler = vi.fn();
    agent.on.connected(handler);

    await openRegistered(ws);
    await Promise.resolve();

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('on.connected fires immediately if registered after open', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);
    await Promise.resolve();

    const handler = vi.fn();
    agent.on.connected(handler);
    await Promise.resolve();

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('on.disconnected fires on WebSocket close', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);

    const handler = vi.fn();
    agent.on.disconnected(handler);

    ws.simulateClose();

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('on.reconnecting fires with attempt count', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();

    const handler = vi.fn();
    agent.on.reconnecting(handler);

    ws.simulateClose();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(1);

    // Advance timer to trigger reconnect, then close again
    await vi.advanceTimersByTimeAsync(1000);
    const ws2 = await nextSocket(1);
    ws2.simulateClose();

    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenLastCalledWith(2);
  });

  it('reuses the direct node token across reconnect attempts instead of minting per attempt', async () => {
    const agent = createAgent();
    const mints = () =>
      mockFetch.mock.calls.filter(([url]) => String(url).endsWith('/v1/agent/node-token')).length;

    agent.connect();
    await nextSocket();
    expect(mints()).toBe(1);

    // Minting rotates the node token through the workspace's shared write lane, so an
    // attempt that never opens must not mint again — otherwise write backpressure
    // feeds itself and a reconnect loop saturates the lane it is already losing.
    for (const [index, delayMs] of [[0, 1000], [1, 2000]] as const) {
      MockWebSocket.instances[index]!.simulateClose();
      await vi.advanceTimersByTimeAsync(delayMs);
      await nextSocket(index + 1);
      expect(mints()).toBe(1);
    }

    // Reuse stays bounded so a token the server no longer accepts is still replaced.
    MockWebSocket.instances[2]!.simulateClose();
    await vi.advanceTimersByTimeAsync(4000);
    await nextSocket(3);
    expect(mints()).toBe(2);
  });

  it('keeps reusing the direct node token across bare 4009 refusals and reports each once', async () => {
    const agent = createAgent();
    const rejected = vi.fn();
    agent.on.registrationRejected(rejected);
    const mints = () =>
      mockFetch.mock.calls.filter(([url]) => String(url).endsWith('/v1/agent/node-token')).length;

    agent.connect();
    // More refusals than the token-reuse bound: a 4009 with no error frame
    // still proves the token authenticates, so it must not rotate.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const socket = await nextSocket(attempt);
      socket.simulateOpen();
      await vi.advanceTimersByTimeAsync(0);
      socket.simulateClose(4009);
      expect(rejected).toHaveBeenCalledTimes(attempt + 1);
      await vi.advanceTimersByTimeAsync(30_000);
    }
    await nextSocket(4);

    expect(mints()).toBe(1);
    expect(rejected).toHaveBeenCalledWith({
      code: 'provider_instance_conflict',
      message: 'provider_instance_conflict (close 4009)',
      retryAfterMs: null,
    });
    agent.disconnect();
  });

  it('reports an error-frame refusal once, not again for the close 4009 that follows it', async () => {
    const agent = createAgent();
    const rejected = vi.fn();
    agent.on.registrationRejected(rejected);
    agent.connect();
    const socket = await nextSocket();
    socket.simulateOpen();
    for (let i = 0; i < 10 && !socket.send.mock.calls.some(([p]) => JSON.parse(String(p)).type === 'node.register'); i += 1) {
      await Promise.resolve();
    }
    const register = socket.send.mock.calls.map(([p]) => JSON.parse(String(p))).find((frame) => frame.type === 'node.register');
    socket.simulateMessage({
      v: 1, id: register.id, type: 'error', ok: false, code: 'provider_instance_conflict', message: 'held',
    });
    socket.simulateClose(4009);
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(rejected).toHaveBeenCalledWith({ code: 'provider_instance_conflict', message: 'held', retryAfterMs: 30_000 });
    agent.disconnect();
  });

  it('keeps a single minted token while a connection that opens keeps flapping', async () => {
    const agent = createAgent();
    const mints = () =>
      mockFetch.mock.calls.filter(([url]) => String(url).endsWith('/v1/agent/node-token')).length;

    agent.connect();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const socket = await nextSocket(attempt);
      await openRegistered(socket);
      // `open` is emitted only after node registration is sent, so let that settle:
      // reaching a usable connection is what marks the cached token good.
      await vi.advanceTimersByTimeAsync(0);
      socket.simulateClose();
      await vi.advanceTimersByTimeAsync(1000);
    }

    expect(mints()).toBe(1);
  });

  it('on.permanentlyDisconnected fires with attempt count', async () => {
    const agent = createAgent({
      ws: { maxReconnectAttempts: 0, reconnectJitter: false },
    });
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();

    const handler = vi.fn();
    agent.on.permanentlyDisconnected(handler);

    ws.simulateClose();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(0);
  });

  it('does not send workspace resync frames on direct node reconnect', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();

    const handler = vi.fn();
    agent.on.resynced(handler);

    // Receive a seq-stamped event, drop, reconnect.
    ws.simulateMessage({
      type: 'message.created',
      channel: 'general',
      message: { id: 'm_1', agent_name: 'Bot', text: 'hi', attachments: [] },
      agent_seq: 4,
    });
    ws.simulateClose();
    await vi.advanceTimersByTimeAsync(1000);

    const ws2 = await nextSocket(1);
    ws2.simulateOpen();

    const frames = ws2.send.mock.calls.map(([data]) => JSON.parse(data as string));
    expect(frames.some((f) => f.type === 'resync')).toBe(false);

    ws2.simulateMessage({
      type: 'resync_ack',
      last_seen_seq: 4,
      current_seq: 6,
      replayed: 2,
      gap_detected: false,
    });

    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    { v: 2 }, { ok: false }, { type: 'pong' },
    { data: { agent_presence: false, agent_id: 'agent_1' } },
    { data: { agent_id: 'agent_1' } },
  ])('does not suppress fallback for invalid confirmation %j', async (invalid) => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const agent = createAgent();
    agent.connect();
    const socket = await nextSocket();
    await openRegistered(socket);
    await vi.advanceTimersByTimeAsync(27_000);
    const frame = JSON.parse(socket.send.mock.calls.at(-1)![0]);
    socket.simulateMessage({ v: 1, type: 'reply', id: frame.id, ok: true,
      data: { agent_presence: true, agent_id: 'agent_1' }, ...invalid });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mockFetch.mock.calls.filter(([url]) => String(url).endsWith('/agents/heartbeat'))).toHaveLength(2);
    await agent.disconnect();
    vi.mocked(Math.random).mockRestore();
  });

  it('uses send time for lease expiry even when a reply arrives late', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const agent = createAgent();
    agent.connect();
    const socket = await nextSocket();
    await openRegistered(socket);
    await vi.advanceTimersByTimeAsync(27_000);
    const frame = JSON.parse(socket.send.mock.calls.at(-1)![0]);
    vi.setSystemTime(Date.now() + 30_000);
    socket.simulateMessage({ v: 1, type: 'reply', id: frame.id, ok: true,
      data: { agent_presence: true, agent_id: 'agent_1' } });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mockFetch.mock.calls.filter(([url]) => String(url).endsWith('/agents/heartbeat'))).toHaveLength(2);
    await agent.disconnect();
    vi.mocked(Math.random).mockRestore();
  });

  it.each([0, 0.999999])('bounds each jittered heartbeat before the existing 30s deadline (%s)', async (random) => {
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const agent = createAgent({ autoHeartbeatMs: false });
    agent.connect();
    const socket = await nextSocket();
    await openRegistered(socket);
    const frames = () => socket.send.mock.calls.map(([raw]) => JSON.parse(raw)).filter(f => f.type === 'node.heartbeat');
    await vi.advanceTimersByTimeAsync(26_999);
    expect(frames()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3_001);
    expect(frames()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(frames()).toHaveLength(2);
    await agent.disconnect();
    vi.mocked(Math.random).mockRestore();
  });

  it('requires fresh correlated presence and falls back while the socket remains open', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);
    await vi.advanceTimersByTimeAsync(27_000);
    const heartbeat = () => ws.send.mock.calls.map(([raw]) => JSON.parse(raw)).filter(f => f.type === 'node.heartbeat').at(-1)!;
    const reply = (id: string, agentId = 'agent_1') => ws.simulateMessage({
      v: 1, type: 'reply', id, ok: true, data: { agent_presence: true, agent_id: agentId },
    });
    const beats = () => mockFetch.mock.calls.filter(([url]) => String(url).endsWith('/agents/heartbeat')).length;
    expect(beats()).toBe(1);
    reply(heartbeat().id);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(beats()).toBe(1);
    await agent.heartbeat();
    expect(beats()).toBe(2);
    await vi.advanceTimersByTimeAsync(24_000);
    const latest = heartbeat().id;
    reply(latest, 'wrong-agent');
    reply(latest);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(beats()).toBe(3);
    await agent.disconnect();
    vi.mocked(Math.random).mockRestore();
  });

  it('rejects unrelated and superseded replies and forgets leases across reconnects', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);
    await vi.advanceTimersByTimeAsync(27_000);
    const frame = JSON.parse(ws.send.mock.calls.at(-1)![0]);
    const reply = (id: string) => ({ v: 1, type: 'reply', id, ok: true, data: { agent_presence: true, agent_id: 'agent_1' } });
    ws.simulateMessage(reply('unrelated'));
    await vi.advanceTimersByTimeAsync(3_000);
    const beats = () => mockFetch.mock.calls.filter(([url]) => String(url).endsWith('/agents/heartbeat')).length;
    expect(beats()).toBe(2);
    await vi.advanceTimersByTimeAsync(30_000);
    ws.simulateMessage(reply(frame.id));
    expect(beats()).toBe(3);
    const current = JSON.parse(ws.send.mock.calls.at(-1)![0]);
    ws.simulateMessage(reply(current.id));
    ws.simulateClose();
    await vi.advanceTimersByTimeAsync(1_000);
    const next = await nextSocket(1);
    await openRegistered(next);
    await vi.advanceTimersByTimeAsync(0);
    next.simulateMessage(reply(frame.id));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(beats()).toBe(5);
    await agent.disconnect();
    vi.mocked(Math.random).mockRestore();
  });

  it('starts auto-heartbeat on open and continues on interval', async () => {
    const agent = createAgent({ autoHeartbeatMs: 30_000 });
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);
    await Promise.resolve();

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0]![0]).toBe('http://localhost:8080/v1/agent/node-token');
    expect(mockFetch.mock.calls[1]![0]).toBe('http://localhost:8080/v1/agents/heartbeat');

    vi.advanceTimersByTime(30_000);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockFetch.mock.calls[2]![0]).toBe('http://localhost:8080/v1/agents/heartbeat');
  });

  it('stops auto-heartbeat on disconnect', async () => {
    const agent = createAgent({ autoHeartbeatMs: 30_000 });
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);
    await Promise.resolve();

    vi.advanceTimersByTime(30_000);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    const p = agent.disconnect();
    await vi.advanceTimersByTimeAsync(200);
    await p;
    expect(mockFetch).toHaveBeenCalledTimes(4);
    expect(mockFetch.mock.calls[3]![0]).toBe('http://localhost:8080/v1/agents/disconnect');

    vi.advanceTimersByTime(60_000);
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('disconnect() is not blocked forever by a hung auto heartbeat', async () => {
    const agent = createAgent({ autoHeartbeatMs: 30_000 });
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);
    await Promise.resolve();
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // The next heartbeat never gets a response, and this fetch double ignores
    // its abort signal, as a minimal injected fetch might.
    mockFetch.mockImplementationOnce(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockFetch.mock.calls[2]![0]).toBe('http://localhost:8080/v1/agents/heartbeat');

    let settled = false;
    const done = agent.disconnect().then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(30_000);

    expect(settled).toBe(true);
    await done;
    expect(mockFetch.mock.calls.at(-1)![0]).toBe('http://localhost:8080/v1/agents/disconnect');
    // The timed-out heartbeat is a POST without an idempotency key: no replay.
    expect(mockFetch.mock.calls.filter(([url]) => String(url).endsWith('/v1/agents/heartbeat'))).toHaveLength(2);
  });

  it('disconnect() settles when its own disconnect POST hangs', async () => {
    const agent = createAgent({ autoHeartbeatMs: 30_000 });
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);
    await Promise.resolve();

    mockFetch.mockImplementationOnce(() => new Promise(() => {}));
    let settled = false;
    const done = agent.disconnect().then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(settled).toBe(true);
    await done;
    expect(mockFetch.mock.calls.at(-1)![0]).toBe('http://localhost:8080/v1/agents/disconnect');
    expect(mockFetch.mock.calls.filter(([url]) => String(url).endsWith('/v1/agents/disconnect'))).toHaveLength(1);
  });

  it('does not start auto-heartbeat interval when disabled', async () => {
    const agent = createAgent({ autoHeartbeatMs: false });
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);
    await Promise.resolve();

    expect(mockFetch).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(120_000);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  // --- wildcard ---

  it('on.any receives all events', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();

    const handler = vi.fn();
    agent.on.any(handler);

    await openRegistered(ws);
    await Promise.resolve();
    // 'open' synthetic event

    ws.simulateMessage({
      type: 'message.created',
      channel: 'general',
      message: { id: 'm_1', agent_name: 'Bot', text: 'hi', attachments: [] },
    });
    ws.simulateMessage({ type: 'pong' });

    // open + message.created; node transport control replies/pongs are not app events.
    expect(handler).toHaveBeenCalledTimes(2);
  });

  // --- handlers registered before connect() ---

  it('on.messageCreated registered before connect() does not throw and fires after connecting', async () => {
    const agent = createAgent();
    const handler = vi.fn();

    expect(() => agent.on.messageCreated(handler)).not.toThrow();

    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    ws.simulateMessage({
      type: 'message.created',
      channel: 'general',
      message: { id: 'm_1', agent_name: 'Bot', text: 'hi', attachments: [] },
    });

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('on.connected registered before connect() fires once the socket opens', async () => {
    const agent = createAgent();
    const handler = vi.fn();

    agent.on.connected(handler);
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);
    await Promise.resolve();

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('on.reconnecting registered before connect() fires with attempt count', async () => {
    const agent = createAgent();
    const handler = vi.fn();

    agent.on.reconnecting(handler);
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    ws.simulateClose();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(1);
  });

  it('on.permanentlyDisconnected registered before connect() fires with attempt count', async () => {
    const agent = createAgent({
      ws: { maxReconnectAttempts: 0, reconnectJitter: false },
    });
    const handler = vi.fn();

    agent.on.permanentlyDisconnected(handler);
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    ws.simulateClose();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(0);
  });

  it('on.any registered before connect() receives events once connected', async () => {
    const agent = createAgent();
    const handler = vi.fn();

    agent.on.any(handler);
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);
    await Promise.resolve();
    ws.simulateMessage({
      type: 'message.created',
      channel: 'general',
      message: { id: 'm_1', agent_name: 'Bot', text: 'hi', attachments: [] },
    });

    // open + message.created
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('registering handlers before connect() does not itself open a WebSocket', () => {
    const agent = createAgent();
    agent.on.messageCreated(vi.fn());
    agent.on.connected(vi.fn());
    agent.on.any(vi.fn());

    expect(MockWebSocket.instances).toHaveLength(0);
  });

  it('does not reopen after permanent disconnection until disconnect()', async () => {
    const agent = createAgent({
      ws: { maxReconnectAttempts: 0, reconnectJitter: false },
    });
    const handler = vi.fn();
    agent.on.messageCreated(handler);

    agent.connect();
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();
    ws.simulateClose();

    expect(MockWebSocket.instances).toHaveLength(1);

    agent.connect();
    agent.subscribe(['general'], vi.fn());
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(MockWebSocket.instances).toHaveLength(1);

    const p = agent.disconnect();
    await vi.advanceTimersByTimeAsync(200);
    await p;

    agent.connect();
    const ws2 = await nextSocket(1);
    ws2.simulateOpen();
    ws2.simulateMessage({
      type: 'message.created',
      channel: 'general',
      message: { id: 'm_2', agent_name: 'Bot', text: 'again', attachments: [] },
    });

    // disconnect() drops the previous transport, including handlers attached to it.
    expect(handler).not.toHaveBeenCalled();
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  // --- unsubscribe function ---

  it('handler unsubscribe function stops future events', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();

    const handler = vi.fn();
    const unsub = agent.on.messageCreated(handler);

    const event = {
      type: 'message.created',
      channel: 'general',
      message: { id: 'm_1', agent_name: 'Bot', text: 'hi', attachments: [] },
    };

    ws.simulateMessage(event);
    expect(handler).toHaveBeenCalledTimes(1);

    unsub();
    ws.simulateMessage(event);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('on.any unsubscribe function stops future events', async () => {
    const agent = createAgent();
    agent.connect();
    const ws = await nextSocket();
    ws.simulateOpen();

    const handler = vi.fn();
    const unsub = agent.on.any(handler);

    ws.simulateMessage({
      type: 'message.reacted',
      message_id: 'm_1',
      emoji: '👍',
      agent_name: 'Bot',
      action: 'added',
    });
    expect(handler).toHaveBeenCalledTimes(1);

    unsub();
    ws.simulateMessage({
      type: 'message.reacted',
      message_id: 'm_1',
      emoji: '👍',
      agent_name: 'Bot',
      action: 'added',
    });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('presence.markOnline/heartbeat/markOffline hit expected endpoints', async () => {
    const agent = createAgent({ autoHeartbeatMs: false });

    await agent.presence.markOnline();
    await agent.presence.heartbeat();
    await agent.presence.markOffline();

    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockFetch.mock.calls[0]![0]).toBe('http://localhost:8080/v1/agents/heartbeat');
    expect(mockFetch.mock.calls[1]![0]).toBe('http://localhost:8080/v1/agents/heartbeat');
    expect(mockFetch.mock.calls[2]![0]).toBe('http://localhost:8080/v1/agents/disconnect');
  });

  it('preserves valid agent_device stamps across direct-node message, thread, DM and group-DM deliveries', async () => {
    const agent = createAgent();
    const channelEvents: unknown[] = [];
    const threadEvents: unknown[] = [];
    const dmEvents: unknown[] = [];
    const groupDmEvents: unknown[] = [];
    agent.on.messageCreated((event) => { channelEvents.push(event); });
    agent.on.threadReply((event) => { threadEvents.push(event); });
    agent.on.dmReceived((event) => { dmEvents.push(event); });
    agent.on.groupDmReceived((event) => { groupDmEvents.push(event); });
    agent.connect();
    const ws = await nextSocket();
    await openRegistered(ws);

    const device = { id: 'ada-laptop', name: "Ada's Laptop", kind: 'desktop' as const };
    ws.simulateMessage({
      v: 1,
      type: 'deliver',
      delivery_id: 'del_ch',
      agent: 'bob',
      agent_id: 'agent_bob',
      seq: 1,
      payload: {
        type: 'message.created',
        data: { id: 'm_1', channel_name: 'general', agent_id: 'agent_ada', from_name: 'ada', agent_address: 'ada@ada-laptop', agent_device: device, text: 'hi' },
      },
    });
    ws.simulateMessage({
      v: 1,
      type: 'deliver',
      delivery_id: 'del_th',
      agent: 'bob',
      agent_id: 'agent_bob',
      seq: 2,
      payload: {
        type: 'thread.reply',
        data: { id: 'm_2', thread_id: 'm_1', channel_name: 'general', agent_id: 'agent_ada', from_name: 'ada', agent_address: 'ada@ada-laptop', agent_device: device, text: 'reply' },
      },
    });
    ws.simulateMessage({
      v: 1,
      type: 'deliver',
      delivery_id: 'del_dm',
      agent: 'bob',
      agent_id: 'agent_bob',
      seq: 3,
      payload: {
        type: 'dm.received',
        data: { conversation_id: 'dm_1', id: 'm_3', agent_id: 'agent_ada', from_name: 'ada', agent_address: 'ada@ada-laptop', agent_device: device, text: 'dm' },
      },
    });
    ws.simulateMessage({
      v: 1,
      type: 'deliver',
      delivery_id: 'del_gdm',
      agent: 'bob',
      agent_id: 'agent_bob',
      seq: 4,
      payload: {
        type: 'group_dm.received',
        data: { conversation_id: 'gdm_1', message: { id: 'm_4', agent_id: 'agent_ada', agent_name: 'ada', agent_address: 'ada@ada-laptop', agent_device: device, text: 'group' } },
      },
    });
    ws.simulateMessage({
      v: 1,
      type: 'deliver',
      delivery_id: 'del_bad',
      agent: 'bob',
      agent_id: 'agent_bob',
      seq: 5,
      payload: {
        type: 'dm.received',
        data: { conversation_id: 'dm_1', id: 'm_5', agent_id: 'agent_ada', from_name: 'ada', agent_device: { id: 'x', kind: 'bogus' }, text: 'bad' },
      },
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(channelEvents[0]).toMatchObject({ message: { agentAddress: 'ada@ada-laptop', agentDevice: device } });
    expect(threadEvents[0]).toMatchObject({ message: { agentAddress: 'ada@ada-laptop', agentDevice: device } });
    expect(dmEvents[0]).toMatchObject({ message: { agentAddress: 'ada@ada-laptop', agentDevice: device } });
    expect(groupDmEvents[0]).toMatchObject({ message: { agentAddress: 'ada@ada-laptop', agentDevice: device } });
    expect((dmEvents[1] as { message: Record<string, unknown> }).message).not.toHaveProperty('agentDevice');
  });
});
