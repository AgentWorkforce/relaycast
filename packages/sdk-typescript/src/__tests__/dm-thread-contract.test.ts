import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { AgentClient } from '../agent.js';
import { HttpClient } from '../client.js';
import type { DeliveryMessage, DmMessage, MessageWithMeta, ThreadReplyEvent } from '../types.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const respond = (data: unknown) => mockFetch.mockImplementation(() => Promise.resolve({
  ok: true,
  status: 200,
  json: () => Promise.resolve({ ok: true, data }),
}));

const message = (id: string, extra: Record<string, unknown>) => ({
  id, channel_id: 'dmch_1', agent_id: 'a_1', agent_name: 'alice', text: id, blocks: null,
  has_attachments: false, attachments: [], created_at: '2026-01-01T00:00:00.000Z',
  reply_count: 0, reactions: [], read_by_count: 0, ...extra,
});

describe('DM thread read contract', () => {
  let me: AgentClient;
  beforeEach(() => {
    mockFetch.mockReset();
    me = new AgentClient(new HttpClient({ apiKey: 'at_live_test123' }));
  });

  it('keeps conversation, root, parent and reply stats on a DM thread read', async () => {
    respond({
      parent: message('reply', {
        conversation_id: 'dm_1', thread_id: 'root', reply_to_message_id: 'root', last_reply_at: null,
      }),
      replies: [],
    });
    const { parent } = await me.thread('reply');
    expect(parent).toMatchObject({
      conversationId: 'dm_1', threadId: 'root', replyToMessageId: 'root', replyCount: 0, lastReplyAt: null,
    });

    respond({
      parent: message('root', { conversation_id: 'dm_1', thread_id: null, reply_count: 2, last_reply_at: '2026-01-02T00:00:00.000Z' }),
      replies: [
        message('reply', { conversation_id: 'dm_1', thread_id: 'root', reply_to_message_id: 'root' }),
        message('nested', { conversation_id: 'dm_1', thread_id: 'root', reply_to_message_id: 'reply' }),
      ],
    });
    const thread = await me.thread('root');
    expect(thread.parent).toMatchObject({ conversationId: 'dm_1', replyCount: 2, lastReplyAt: '2026-01-02T00:00:00.000Z' });
    expect(thread.replies.map((r) => [r.id, r.conversationId, r.threadId, r.replyToMessageId])).toEqual([
      ['reply', 'dm_1', 'root', 'root'],
      ['nested', 'dm_1', 'root', 'reply'],
    ]);
  });

  it('keeps thread fields on DM history and deliveries', async () => {
    respond([
      { id: 'root', agent_id: 'a_1', agent_name: 'alice', text: 'root', created_at: 't0', thread_id: null, reply_count: 1, last_reply_at: 't1' },
      { id: 'reply', agent_id: 'a_2', agent_name: 'bob', text: 'r', created_at: 't1', thread_id: 'root', reply_to_message_id: 'root', reply_count: 0, last_reply_at: null },
    ]);
    const history = await me.dms.messages('dm_1');
    expect(history).toEqual([
      expect.objectContaining({ id: 'root', threadId: null, replyCount: 1, lastReplyAt: 't1' }),
      expect.objectContaining({ id: 'reply', threadId: 'root', replyToMessageId: 'root', replyCount: 0, lastReplyAt: null }),
    ]);

    respond([{
      delivery_id: 'del_1', seq: 1, status: 'queued',
      message: {
        id: 'nested', channel_id: 'dmch_1', agent_id: 'a_1', agent_name: 'alice', text: 'n', created_at: 't2',
        thread_id: 'root', reply_to_message_id: 'reply', conversation_id: 'dm_1',
      },
    }]);
    const [delivery] = await me.deliveries();
    expect(delivery!.message).toMatchObject({ threadId: 'root', replyToMessageId: 'reply', conversationId: 'dm_1' });
  });

  it('types the new fields on the camelized read models', () => {
    expectTypeOf<MessageWithMeta['conversationId']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<MessageWithMeta['lastReplyAt']>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<MessageWithMeta['replyToMessageId']>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<DmMessage['threadId']>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<DmMessage['replyCount']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<DmMessage['lastReplyAt']>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<DeliveryMessage['replyToMessageId']>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<DeliveryMessage['conversationId']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<ThreadReplyEvent['message']['replyToMessageId']>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<Awaited<ReturnType<AgentClient['thread']>>['parent']>().toEqualTypeOf<MessageWithMeta>();
  });
});
