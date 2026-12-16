import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentClient } from '../agent.js';
import { HttpClient } from '../client.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function mockResponse(data: unknown, apiOk = true, status = 200) {
  return Promise.resolve({
    ok: true,
    status,
    json: () => Promise.resolve(apiOk ? { ok: true, data } : { ok: false, error: data }),
  });
}

describe('AgentClient durable delivery', () => {
  let me: AgentClient;

  beforeEach(() => {
    mockFetch.mockReset();
    me = new AgentClient(new HttpClient({ apiKey: 'at_live_test123' }));
  });

  describe('recipient settlement', () => {
    const observedAt = '2026-11-30T06:15:00Z';
    const evidence = {
      messageId: 'message-1', evidenceId: 'event-1', adapter: 'codex',
      sessionId: 'session-1', turnId: null, sourceAt: null, sourceAuthority: null, observedAt,
    };
    const wireEvidence = {
      message_id: 'message-1', evidence_id: 'event-1', adapter: 'codex',
      session_id: 'session-1', turn_id: null, source_at: null, source_authority: null, observed_at: observedAt,
    };
    const recorded = { delivery_id: 'del 1', recipient_agent_id: 'agent-1', recorded_at: observedAt };
    const capability = 'delivery.settle_without_read.v1';

    it('discovers support using the configured recipient bearer token', async () => {
      mockFetch.mockImplementation(() => mockResponse({ capabilities: [capability] }));
      await expect(me.deliveryCapabilities()).resolves.toEqual({ capabilities: [capability] });
      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/deliveries/capabilities');
      expect(init.method).toBe('GET');
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer at_live_test123');
    });

    it('distinguishes an empty capability list from a malformed discovery response', async () => {
      mockFetch.mockImplementationOnce(() => mockResponse({ capabilities: [] }))
        .mockImplementationOnce(() => mockResponse({ capabilities: capability }));
      await expect(me.deliveryCapabilities()).resolves.toEqual({ capabilities: [] });
      await expect(me.deliveryCapabilities()).rejects.toThrow();
    });

    it('serializes settle and consume and camelizes canonical evidence and sender snapshots', async () => {
      const settlement = { ...wireEvidence, ...recorded, kind: 'native_accepted' };
      const consumed = { ...wireEvidence, ...recorded, kind: 'explicit_consume', evidence_id: 'event-2', consume_turn_id: 'later-turn' };
      mockFetch.mockImplementationOnce(() => mockResponse(settlement))
        .mockImplementationOnce(() => mockResponse(consumed))
        .mockImplementationOnce(() => mockResponse({
          message_id: evidence.messageId, deliveries: [{ settlement, explicit_consume: consumed }],
        }));

      const accepted = await me.settleDelivery('del 1', evidence);
      const explicit = await me.consumeDelivery('del 1', { ...evidence, evidenceId: 'event-2', consumeTurnId: 'later-turn' });
      expect(accepted).toEqual({
        ...evidence, kind: 'native_accepted', deliveryId: 'del 1', recipientAgentId: 'agent-1', recordedAt: observedAt,
      });
      expect(explicit).toEqual({ ...accepted, kind: 'explicit_consume', evidenceId: 'event-2', consumeTurnId: 'later-turn' });
      for (const [index, endpoint, body] of [
        [0, 'settle', { ...wireEvidence, kind: 'native_accepted' }],
        [1, 'consume', { ...wireEvidence, kind: 'explicit_consume', evidence_id: 'event-2', consume_turn_id: 'later-turn' }],
      ] as const) {
        const [url, init] = mockFetch.mock.calls[index]!;
        expect(url).toBe(`https://cast.agentrelay.com/v1/deliveries/del%201/${endpoint}`);
        expect(init.method).toBe('POST');
        expect(new Headers(init.headers).get('authorization')).toBe('Bearer at_live_test123');
        expect(JSON.parse(init.body as string)).toEqual(body);
      }
      expect((await me.messageDeliveries(evidence.messageId)).deliveries).toEqual([
        { settlement: accepted, explicitConsume: explicit },
      ]);
    });

    it('camelizes explicit consume on waited sends and keeps null distinct from absent', async () => {
      const consumed = { ...wireEvidence, ...recorded, kind: 'explicit_consume' };
      mockFetch.mockImplementationOnce(() => mockResponse({ id: 'm_1', delivery: { id: 'del 1', read_at: observedAt, explicit_consume: consumed } }))
        .mockImplementationOnce(() => mockResponse({
          id: 'm_2', deliveries_truncated: false,
          deliveries: [{ id: 'del 2', read_at: null, explicit_consume: null }],
        }))
        .mockImplementationOnce(() => mockResponse({ id: 'm_3', delivery: { id: 'del 3' } }));
      expect((await me.dm('bob', 'waited', { waitMs: 1000 })).delivery).toEqual({
        id: 'del 1', readAt: observedAt,
        explicitConsume: { ...evidence, kind: 'explicit_consume', deliveryId: 'del 1', recipientAgentId: 'agent-1', recordedAt: observedAt },
      });
      expect((await me.send('#general', 'waited', { waitMs: 1000 })).deliveries).toEqual([{ id: 'del 2', readAt: null, explicitConsume: null }]);
      expect((await me.dm('bob', 'unwaited')).delivery).toEqual({ id: 'del 3' });
    });

    it('surfaces recipient denial without making another request', async () => {
      mockFetch.mockImplementation(() => mockResponse({ code: 'delivery_not_found', message: 'Delivery not found' }, false, 404));
      await expect(me.settleDelivery('foreign-delivery', evidence)).rejects.toMatchObject({ statusCode: 404 });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('messageDeliveries()', () => {
    it('GETs /v1/messages/:id/deliveries and camelizes the receipts', async () => {
      mockFetch.mockImplementation(() => mockResponse({
        message_id: 'm 1',
        deliveries: [{ id: 'del_1', agent_id: 'a_bob', agent_name: 'bob', status: 'acked', read_at: null, acked_at: '2026-06-01T00:00:02.000Z' }],
      }));

      const result = await me.messageDeliveries('m 1');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/messages/m%201/deliveries');
      expect(init.method).toBe('GET');
      expect(result.messageId).toBe('m 1');
      expect(result.deliveries[0]).toMatchObject({ agentName: 'bob', status: 'acked', readAt: null, ackedAt: '2026-06-01T00:00:02.000Z' });
    });
  });

  describe('messageDeliveries() confirmation fields', () => {
    it('camelizes state, accepted_at, replied_at and reply_message_id', async () => {
      mockFetch.mockImplementation(() => mockResponse({
        message_id: 'm_1',
        deliveries: [{
          id: 'del_1', agent_id: 'a_bob', agent_name: 'bob', status: 'acked', state: 'replied',
          accepted_at: '2026-06-01T00:00:01.000Z', acked_at: '2026-06-01T00:00:02.000Z',
          replied_at: '2026-06-01T00:00:03.000Z', reply_message_id: 'm_2', read_at: null, error: null,
        }],
      }));

      const { deliveries } = await me.messageDeliveries('m_1');

      expect(deliveries[0]).toMatchObject({
        state: 'replied', acceptedAt: '2026-06-01T00:00:01.000Z', repliedAt: '2026-06-01T00:00:03.000Z', replyMessageId: 'm_2',
      });
    });
  });

  describe('send confirmation (waitMs)', () => {
    it('dm() posts wait_ms and returns the delivery state the server answered with', async () => {
      mockFetch.mockImplementation(() => mockResponse({
        conversation_id: 'dm_1', created_at: '2026-06-01T00:00:00.000Z',
        message: { id: 'm_1', agent_id: 'a_me', agent_name: 'me', text: 'hi' },
        delivery: { id: 'del_1', status: 'delivered', state: 'delivered', accepted_at: '2026-06-01T00:00:00.500Z', error: null, expires_at: null },
      }));

      const sent = await me.dm('bob', 'hi', { waitMs: 1000, idempotencyKey: 'k1' });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/dm');
      expect(JSON.parse(init.body as string)).toEqual({ to: 'bob', text: 'hi', mode: 'wait', wait_ms: 1000 });
      expect(new Headers(init.headers).get('Idempotency-Key')).toBe('k1');
      expect(sent.delivery).toMatchObject({ id: 'del_1', state: 'delivered', acceptedAt: '2026-06-01T00:00:00.500Z' });
    });

    it('dm() sends reply_to_message_id for an explicit answer', async () => {
      mockFetch.mockImplementation(() => mockResponse({ conversation_id: 'dm_1', message: { id: 'm_2', reply_to_message_id: 'm_1' }, delivery: null }));

      const sent = await me.dm('bob', 'yes', { replyTo: 'm_1' });

      expect(JSON.parse(mockFetch.mock.calls[0]![1].body as string)).toEqual({ to: 'bob', text: 'yes', mode: 'wait', reply_to_message_id: 'm_1' });
      expect(sent.message.replyToMessageId).toBe('m_1');
    });

    it('dm() omits wait_ms unless asked', async () => {
      mockFetch.mockImplementation(() => mockResponse({ conversation_id: 'dm_1', message: { id: 'm_1' }, delivery: null }));

      await me.dm('bob', 'hi');

      expect(JSON.parse(mockFetch.mock.calls[0]![1].body as string)).toEqual({ to: 'bob', text: 'hi', mode: 'wait' });
    });

    it('send() posts wait_ms and returns the per-recipient delivery states', async () => {
      mockFetch.mockImplementation(() => mockResponse({
        id: 'm_1', channel_id: 'c_1', agent_id: 'a_me', agent_name: 'me', text: 'hello all',
        deliveries: [
          { id: 'del_1', agent_id: 'a_bob', status: 'delivered', state: 'delivered', accepted_at: '2026-06-01T00:00:00.500Z', error: null, expires_at: null },
          { id: 'del_2', agent_id: 'a_cara', status: 'queued', state: 'queued', accepted_at: null, error: null, expires_at: null },
        ],
        deliveries_truncated: false,
      }));

      const posted = await me.send('#general', 'hello all', { waitMs: 500 });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/channels/general/messages');
      expect(JSON.parse(init.body as string)).toEqual({ text: 'hello all', mode: 'wait', wait_ms: 500 });
      expect(posted.deliveries.map((d) => [d.agentId, d.state])).toEqual([['a_bob', 'delivered'], ['a_cara', 'queued']]);
      expect(posted.deliveriesTruncated).toBe(false);
    });
  });

  describe('deliveries()', () => {
    it('passes an initial zero and later afterSeq cursor using the snake_case wire parameter', async () => {
      mockFetch.mockImplementation(() => mockResponse([]));
      await me.deliveries({ afterSeq: 0, limit: 100 });
      expect(new URL(mockFetch.mock.calls[0]![0] as string).searchParams.get('after_seq')).toBe('0');
      await me.deliveries({ afterSeq: 100, limit: 100 });
      expect(new URL(mockFetch.mock.calls[1]![0] as string).searchParams.get('after_seq')).toBe('100');
    });
    it('GETs /v1/deliveries with no query by default', async () => {
      mockFetch.mockImplementation(() => mockResponse([]));

      await me.deliveries();

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/deliveries');
      expect(init.method).toBe('GET');
    });

    it('passes status and limit as query params', async () => {
      mockFetch.mockImplementation(() => mockResponse([]));

      await me.deliveries({ status: 'queued', limit: 25 });

      const [url] = mockFetch.mock.calls[0]!;
      const parsed = new URL(url as string);
      expect(parsed.pathname).toBe('/v1/deliveries');
      expect(parsed.searchParams.get('status')).toBe('queued');
      expect(parsed.searchParams.get('limit')).toBe('25');
    });

    it('passes waitMs as the wait long-poll query param', async () => {
      mockFetch.mockImplementation(() => mockResponse([]));

      await me.deliveries({ limit: 50, waitMs: 25_000 });

      const parsed = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(parsed.searchParams.get('wait')).toBe('25000');
      expect(parsed.searchParams.get('limit')).toBe('50');
    });

    it('camelizes the delivery items in the response', async () => {
      mockFetch.mockImplementation(() => mockResponse([
        { id: 'del_1', message_id: 'm_1', channel_id: 'c_1', available_at: null, message: { agent_name: 'bob' } },
      ]));

      const items = await me.deliveries();

      expect(items[0]).toMatchObject({ id: 'del_1', messageId: 'm_1', channelId: 'c_1', availableAt: null });
      expect(items[0]!.message).toMatchObject({ agentName: 'bob' });
    });
  });

  describe('ackDelivery()', () => {
    it('POSTs to /v1/deliveries/:id/ack', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'del_1', status: 'acked' }));

      await me.ackDelivery('del_1');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/deliveries/del_1/ack');
      expect(init.method).toBe('POST');
    });

    it('URL-encodes the delivery id', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'del/1' }));

      await me.ackDelivery('del/1');

      const [url] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/deliveries/del%2F1/ack');
    });
  });

  describe('failDelivery()', () => {
    it('POSTs error and retryable to /v1/deliveries/:id/fail', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'del_1', status: 'failed' }));

      await me.failDelivery('del_1', { error: 'boom', retryable: true });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/deliveries/del_1/fail');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({ error: 'boom', retryable: true });
    });

    it('sends an empty body when no options are given', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'del_1', status: 'failed' }));

      await me.failDelivery('del_1');

      const [, init] = mockFetch.mock.calls[0]!;
      expect(JSON.parse(init.body)).toEqual({});
    });
  });

  describe('deferDelivery()', () => {
    it('decamelizes availableAt -> available_at in the body', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'del_1', status: 'queued' }));
      const availableAt = '2026-06-01T00:01:00.000Z';

      await me.deferDelivery('del_1', { availableAt, reason: 'busy' });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/deliveries/del_1/defer');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({ available_at: availableAt, reason: 'busy' });
    });
  });
});


describe('reply intent polling compatibility', () => {
  it('serializes explicit false and camelizes known true/false without filling unknown', async () => {
    mockFetch.mockReset();
    mockFetch.mockImplementation(() => mockResponse([
      { message: { id: 'one', reply_required: true } },
      { message: { id: 'two', reply_required: false } },
      { message: { id: 'three' } },
    ]));
    const client = new AgentClient(new HttpClient({ apiKey: 'at_live_fixture' }));
    const items = await client.deliveries({ includeReplyIntent: true });
    expect(mockFetch.mock.calls[0][0]).toContain('include_reply_intent=true');
    expect(items[0].message).toHaveProperty('replyRequired', true);
    expect(items[1].message).toHaveProperty('replyRequired', false);
    expect(items[2].message).not.toHaveProperty('replyRequired');
    await client.deliveries({ includeReplyIntent: false });
    expect(mockFetch.mock.calls[1][0]).toContain('include_reply_intent=false');
    await client.deliveries();
    expect(mockFetch.mock.calls[2][0]).not.toContain('include_reply_intent');
  });
});
