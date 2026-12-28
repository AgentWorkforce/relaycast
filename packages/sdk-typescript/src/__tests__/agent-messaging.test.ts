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

describe('AgentClient', () => {
  let me: AgentClient;

  beforeEach(() => {
    mockFetch.mockReset();
    me = new AgentClient(new HttpClient({ apiKey: 'at_live_test123' }));
  });

  describe('send()', () => {
    it('posts to /v1/channels/:name/messages', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1' }));

      await me.send('general', 'hello');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/channels/general/messages');
      expect(init.method).toBe('POST');
      expect(init.body).toBe(JSON.stringify({ text: 'hello', mode: 'wait' }));
    });

    it('strips # prefix from channel name', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1' }));

      await me.send('#general', 'hello');

      const [url] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/channels/general/messages');
    });

    it('URL-encodes channel name', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1' }));

      await me.send('#a/b', 'hello');

      const [url] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/channels/a%2Fb/messages');
    });

    it('includes attachments when provided', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1' }));

      await me.send('#general', 'hello', { attachments: ['att_1', 'att_2'] });

      const [, init] = mockFetch.mock.calls[0]!;
      expect(init.body).toBe(JSON.stringify({ text: 'hello', attachments: ['att_1', 'att_2'], mode: 'wait' }));
    });

    it('defaults mode to wait when omitted', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1' }));

      await me.send('#general', 'hello');

      const [, init] = mockFetch.mock.calls[0]!;
      expect(init.body).toBe(JSON.stringify({ text: 'hello', mode: 'wait' }));
    });

    it('uses dedicated evidence paths and preserves opaque application keys', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1', has_private_evidence: true }));
      const privateEvidence = { kind: 'org.test', version: 2, payload: { KeepThis: { and_this: 5 } } };
      await me.send('#general', 'hello', { privateEvidence });
      await me.dm('bob', 'hello', { privateEvidence, expectedRecipientId: 'agent_1', idempotencyKey: 'key' });
      expect(mockFetch.mock.calls[0]![0]).toContain('/channels/general/messages/with-evidence');
      expect(mockFetch.mock.calls[1]![0]).toContain('/dm/with-evidence');
      for (const [, request] of mockFetch.mock.calls) {
        expect(JSON.parse(request.body).private_evidence).toEqual(privateEvidence);
      }
      expect(JSON.parse(mockFetch.mock.calls[1]![1].body).expected_recipient_id).toBe('agent_1');
    });

    it('sends ownerApproval as snake_case owner_approval on channel posts and DMs', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1', has_owner_approval: true }));
      const ownerApproval = {
        v: 1 as const,
        ownerId: 'hum_k',
        actions: [{ class: 'merge' as const, target: 'AgentWorkforce/relay#2250' }],
        quote: 'yes merge 2250 when green',
        quotedAt: '2026-11-23T07:49:00Z',
        quoteSource: 'chat:dm',
        expiresAt: '2026-11-23T08:49:00Z',
        approvalRef: null,
      };
      const wire = {
        v: 1,
        owner_id: 'hum_k',
        actions: [{ class: 'merge', target: 'AgentWorkforce/relay#2250' }],
        quote: 'yes merge 2250 when green',
        quoted_at: '2026-11-23T07:49:00Z',
        quote_source: 'chat:dm',
        expires_at: '2026-11-23T08:49:00Z',
        approval_ref: null,
      };

      await me.send('#general', 'merge it', { ownerApproval });
      await me.dm('bob', 'merge it', { ownerApproval });

      expect(JSON.parse(mockFetch.mock.calls[0]![1].body)).toEqual({ text: 'merge it', owner_approval: wire, mode: 'wait' });
      expect(JSON.parse(mockFetch.mock.calls[1]![1].body)).toEqual({ to: 'bob', text: 'merge it', owner_approval: wire, mode: 'wait' });
    });

    it('forwards steer mode when requested', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1' }));

      await me.send('#general', 'hello', { mode: 'steer' });

      const [, init] = mockFetch.mock.calls[0]!;
      expect(init.body).toBe(JSON.stringify({ text: 'hello', mode: 'steer' }));
    });

    it('forwards session metadata for channel messages', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1' }));

      await me.send('#general', 'hello', {
        data: { session_ref: 'session-1' },
      });

      const [, init] = mockFetch.mock.calls[0]!;
      expect(init.body).toBe(JSON.stringify({
        text: 'hello',
        data: { session_ref: 'session-1' },
        mode: 'wait',
      }));
    });

    it('forwards Idempotency-Key when provided', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1' }));

      await me.send('#general', 'hello', { idempotencyKey: 'msg-key-1' });

      const [, init] = mockFetch.mock.calls[0]!;
      const headers = init.headers as Record<string, string>;
      expect(headers['Idempotency-Key']).toBe('msg-key-1');
      expect(headers['X-Idempotency-Key']).toBe('msg-key-1');
    });

    it('auto-generates idempotency headers when key is not provided', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1' }));

      await me.send('#general', 'hello');

      const [, init] = mockFetch.mock.calls[0]!;
      const headers = init.headers as Record<string, string>;
      const generated = headers['Idempotency-Key'];
      expect(typeof generated).toBe('string');
      expect(generated.length).toBeGreaterThan(0);
      expect(headers['X-Idempotency-Key']).toBe(generated);
    });

    it('forwards session metadata for thread replies', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_2' }));

      await me.reply('m_1', 'reply', {
        data: { session_ref: 'session-1' },
      });

      const [, init] = mockFetch.mock.calls[0]!;
      expect(init.body).toBe(JSON.stringify({
        text: 'reply',
        data: { session_ref: 'session-1' },
      }));
    });
  });

  describe('post()', () => {
    it('aliases send() for channel messages', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1' }));

      await me.post('#general', 'hello');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/channels/general/messages');
      expect(init.method).toBe('POST');
      expect(init.body).toBe(JSON.stringify({ text: 'hello', mode: 'wait' }));
    });
  });

  describe('messages()', () => {
    it('gets from /v1/channels/:name/messages', async () => {
      mockFetch.mockImplementation(() => mockResponse([{ id: 'm_1' }]));

      const res = await me.messages('#general');

      expect(res).toEqual([{ id: 'm_1' }]);
      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/channels/general/messages');
      expect(init.method).toBe('GET');
    });

    it('passes query params', async () => {
      mockFetch.mockImplementation(() => mockResponse([]));

      await me.messages('#general', { limit: 10, before: 'm_2', after: 'm_0' } as any);

      const [url] = mockFetch.mock.calls[0]!;
      expect(url).toBe(
        'https://cast.agentrelay.com/v1/channels/general/messages?limit=10&before=m_2&after=m_0',
      );
    });
  });

  describe('message()', () => {
    it('gets a single message by ID', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1' }));

      await me.message('m_1');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/messages/m_1');
      expect(init.method).toBe('GET');
    });

    it('URL-encodes message ID', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm/1' }));

      await me.message('m/1');

      const [url] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/messages/m%2F1');
    });
  });

  describe('reply()', () => {
    it('posts to /v1/messages/:id/replies', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_2' }));

      await me.reply('m_1', 'reply');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/messages/m_1/replies');
      expect(init.method).toBe('POST');
      expect(init.body).toBe(JSON.stringify({ text: 'reply' }));
    });

    it('forwards Idempotency-Key when provided', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_2' }));

      await me.reply('m_1', 'reply', { idempotencyKey: 'reply-key-1' });

      const [, init] = mockFetch.mock.calls[0]!;
      const headers = init.headers as Record<string, string>;
      expect(headers['Idempotency-Key']).toBe('reply-key-1');
      expect(headers['X-Idempotency-Key']).toBe('reply-key-1');
    });

    it('auto-generates idempotency headers when key is not provided', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_2' }));

      await me.reply('m_1', 'reply');

      const [, init] = mockFetch.mock.calls[0]!;
      const headers = init.headers as Record<string, string>;
      const generated = headers['Idempotency-Key'];
      expect(typeof generated).toBe('string');
      expect(generated.length).toBeGreaterThan(0);
      expect(headers['X-Idempotency-Key']).toBe(generated);
    });
  });

  describe('thread()', () => {
    it('gets thread from /v1/messages/:id/replies', async () => {
      const payload = { parent: { id: 'm_1' }, replies: [{ id: 'm_2' }] };
      mockFetch.mockImplementation(() => mockResponse(payload));

      const res = await me.thread('m_1');

      expect(res).toEqual(payload);
      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/messages/m_1/replies');
      expect(init.method).toBe('GET');
    });

    it('passes query params', async () => {
      mockFetch.mockImplementation(() => mockResponse({ parent: { id: 'm_1' }, replies: [] }));

      await me.thread('m_1', { limit: 25 } as any);

      const [url] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/messages/m_1/replies?limit=25');
    });
  });

  describe('sendTo()', () => {
    it('sends an addressed DM via POST /v1/dm', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'dm_1' }));

      await me.sendTo('Worker-1@laptop', 'hi');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/dm');
      expect(init.method).toBe('POST');
      expect(init.body).toBe(JSON.stringify({ address: 'Worker-1@laptop', text: 'hi', mode: 'wait' }));
    });
  });

  describe('dm()', () => {
    it('sends DM via POST /v1/dm', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'dm_1' }));

      await me.dm('Worker-1', 'hi');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/dm');
      expect(init.method).toBe('POST');
      expect(init.body).toBe(JSON.stringify({ to: 'Worker-1', text: 'hi', mode: 'wait' }));
    });

    it('uses the guarded endpoint for an expected recipient ID', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'dm_1' }));

      await me.dm('Worker-1', 'private', { expectedRecipientId: 'agent_123', idempotencyKey: 'guard-1' });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/dm/guarded');
      expect(init.body).toBe(JSON.stringify({
        to: 'Worker-1', text: 'private', expected_recipient_id: 'agent_123', mode: 'wait',
      }));
      expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('guard-1');
    });

    it('forwards steer mode when provided', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'dm_1' }));

      await me.dm('Worker-1', 'hi', { mode: 'steer' });

      const [, init] = mockFetch.mock.calls[0]!;
      expect(init.body).toBe(JSON.stringify({ to: 'Worker-1', text: 'hi', mode: 'steer' }));
    });

    it('forwards attachments when provided', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'dm_1' }));

      await me.dm('Worker-1', 'hi', { attachments: ['file_1', 'file_2'] });

      const [, init] = mockFetch.mock.calls[0]!;
      expect(init.body).toBe(JSON.stringify({ to: 'Worker-1', text: 'hi', attachments: ['file_1', 'file_2'], mode: 'wait' }));
    });

    it('forwards session metadata when provided', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'dm_1' }));

      await me.dm('Worker-1', 'hi', { data: { session_ref: 'session-1' } });

      const [, init] = mockFetch.mock.calls[0]!;
      expect(init.body).toBe(JSON.stringify({
        to: 'Worker-1',
        text: 'hi',
        data: { session_ref: 'session-1' },
        mode: 'wait',
      }));
    });

    it('forwards Idempotency-Key when provided', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'dm_1' }));

      await me.dm('Worker-1', 'hi', { idempotencyKey: 'dm-key-1' });

      const [, init] = mockFetch.mock.calls[0]!;
      const headers = init.headers as Record<string, string>;
      expect(headers['Idempotency-Key']).toBe('dm-key-1');
      expect(headers['X-Idempotency-Key']).toBe('dm-key-1');
    });

    it('auto-generates idempotency headers when key is not provided', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'dm_1' }));

      await me.dm('Worker-1', 'hi');

      const [, init] = mockFetch.mock.calls[0]!;
      const headers = init.headers as Record<string, string>;
      const generated = headers['Idempotency-Key'];
      expect(typeof generated).toBe('string');
      expect(generated.length).toBeGreaterThan(0);
      expect(headers['X-Idempotency-Key']).toBe(generated);
    });
  });

  describe('dms', () => {
    it('conversations() lists DM conversations (and is safe to destructure)', async () => {
      mockFetch.mockImplementation(() => mockResponse([{ id: 'c_1' }]));

      const { conversations } = me.dms;
      const res = await conversations();

      expect(res).toEqual([{ id: 'c_1' }]);
      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/dm/conversations');
      expect(init.method).toBe('GET');
    });

    it('conversations() forwards a result limit', async () => {
      mockFetch.mockImplementation(() => mockResponse([{ id: 'c_1' }]));

      await me.dms.conversations({ limit: 25 });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/dm/conversations?limit=25');
      expect(init.method).toBe('GET');
    });

    it('messages() gets conversation messages', async () => {
      mockFetch.mockImplementation(() => mockResponse([{
        id: 'm_1',
        agent_id: 'a_1',
        agent_name: 'Alice',
        text: 'hello',
        created_at: '2025-01-01T00:00:00.000Z',
      }]));

      const res = await me.dms.messages('c_1');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/dm/c_1/messages');
      expect(init.method).toBe('GET');
      expect(res[0]).toEqual({
        id: 'm_1',
        agentId: 'a_1',
        agentName: 'Alice',
        text: 'hello',
        createdAt: '2025-01-01T00:00:00.000Z',
      });
    });

    it('messages() passes query params', async () => {
      mockFetch.mockImplementation(() => mockResponse([]));

      await me.dms.messages('c_1', { limit: 2, before: 'm_9' } as any);

      const [url] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/dm/c_1/messages?limit=2&before=m_9');
    });

    it('createGroup() creates group DM', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'c_2' }));

      await me.dms.createGroup({ participants: ['a', 'b'] } as any);

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/dm/group');
      expect(init.method).toBe('POST');
      expect(init.body).toBe(JSON.stringify({ participants: ['a', 'b'] }));
      const headers = init.headers as Record<string, string>;
      const generated = headers['Idempotency-Key'];
      expect(typeof generated).toBe('string');
      expect(generated.length).toBeGreaterThan(0);
      expect(headers['X-Idempotency-Key']).toBe(generated);
    });

    it('createGroup() forwards Idempotency-Key when provided', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'c_2' }));

      await me.dms.createGroup({ participants: ['a', 'b'] } as any, { idempotencyKey: 'group-key-1' });

      const [, init] = mockFetch.mock.calls[0]!;
      const headers = init.headers as Record<string, string>;
      expect(headers['Idempotency-Key']).toBe('group-key-1');
      expect(headers['X-Idempotency-Key']).toBe('group-key-1');
    });

    it('sendMessage() sends to conversation', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_2' }));

      await me.dms.sendMessage('c_1', 'hello');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/dm/c_1/messages');
      expect(init.method).toBe('POST');
      expect(init.body).toBe(JSON.stringify({ text: 'hello', mode: 'wait' }));
      const headers = init.headers as Record<string, string>;
      const generated = headers['Idempotency-Key'];
      expect(typeof generated).toBe('string');
      expect(generated.length).toBeGreaterThan(0);
      expect(headers['X-Idempotency-Key']).toBe(generated);
    });

    it('sendMessage() forwards mode + attachments', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_2' }));

      await me.dms.sendMessage('c_1', 'hello', {
        mode: 'steer',
        attachments: ['file_1'],
      });

      const [, init] = mockFetch.mock.calls[0]!;
      expect(init.body).toBe(JSON.stringify({ text: 'hello', attachments: ['file_1'], mode: 'steer' }));
    });

    it('sendMessage() forwards session metadata', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_2' }));

      await me.dms.sendMessage('c_1', 'hello', {
        data: { session_ref: 'session-1' },
      });

      const [, init] = mockFetch.mock.calls[0]!;
      expect(init.body).toBe(JSON.stringify({
        text: 'hello',
        data: { session_ref: 'session-1' },
        mode: 'wait',
      }));
    });

    it('sendMessage() forwards Idempotency-Key when provided', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_2' }));

      await me.dms.sendMessage('c_1', 'hello', { idempotencyKey: 'gdm-key-1' });

      const [, init] = mockFetch.mock.calls[0]!;
      const headers = init.headers as Record<string, string>;
      expect(headers['Idempotency-Key']).toBe('gdm-key-1');
      expect(headers['X-Idempotency-Key']).toBe('gdm-key-1');
    });

    it('addParticipant() adds agent', async () => {
      mockFetch.mockImplementation(() => mockResponse({ ok: true }));

      await me.dms.addParticipant('c_1', 'Worker-2');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/dm/c_1/participants');
      expect(init.method).toBe('POST');
      expect(init.body).toBe(JSON.stringify({ agent_name: 'Worker-2' }));
    });

    it('removeParticipant() removes agent', async () => {
      mockFetch.mockImplementation(() => mockResponse({ ok: true }));

      await me.dms.removeParticipant('c_1', 'a/b');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/dm/c_1/participants/a%2Fb');
      expect(init.method).toBe('DELETE');
      expect(init.body).toBeUndefined();
    });
  });
});


describe('explicit sender reply intent', () => {
  it('uses the real HTTP serializer for true/false and omits unknown', async () => {
    mockFetch.mockReset();
    mockFetch.mockImplementation(() => mockResponse({ id: 'm_intent' }));
    const client = new AgentClient(new HttpClient({ apiKey: 'at_live_fixture' }));
    await client.send('general', 'channel', { replyRequired: false });
    await client.dm('bob', 'dm', { replyRequired: true });
    await client.sendTo('bob@machine', 'address', { replyRequired: false });
    await client.dm('bob', 'unknown');
    const bodies = mockFetch.mock.calls.map(call => JSON.parse(call[1].body));
    expect(bodies[0]).toHaveProperty('reply_required', false);
    expect(bodies[1]).toHaveProperty('reply_required', true);
    expect(bodies[2]).toHaveProperty('reply_required', false);
    expect(bodies[3]).not.toHaveProperty('reply_required');
    expect(bodies.every(body => !Object.hasOwn(body, 'replyRequired'))).toBe(true);
  });
});
