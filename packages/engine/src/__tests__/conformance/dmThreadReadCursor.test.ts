import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { dmConversations, dmThreadReads, messages } from '../../db/tables.js';
import { createWorkspace, makeNodeStack, registerAgent, type TestStack } from './harness.js';

describe('DM thread read cursor', () => {
  let stack: TestStack;
  beforeEach(() => { stack = makeNodeStack(); });
  afterEach(async () => { await stack.close(); });

  const request = (token: string, path: string, body?: unknown) => stack.app.request(path, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  });
  const json = async (res: Response, status: number) => {
    const body = (await res.json()) as any;
    expect(res.status, JSON.stringify(body)).toBe(status);
    return body.data;
  };
  const errorCode = async (res: Response, status: number) => {
    expect(res.status).toBe(status);
    return ((await res.json()) as any).error.code;
  };

  async function setup(name: string) {
    const ws = await createWorkspace(stack.app, name);
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const root = await json(await request(alice.token, '/v1/dm', { to: 'bob', text: 'root' }), 201);
    const conversationId: string = root.conversation_id;
    const reply = async (token: string, parentId: string, text: string) =>
      json(await request(token, `/v1/messages/${parentId}/replies`, { text }), 201);
    const mark = (token: string, threadId: string, messageId?: string, conversation = conversationId) =>
      request(token, `/v1/dm/${conversation}/threads/${threadId}/read`, { message_id: messageId });
    const historyRow = async (token: string, id: string) =>
      (await json(await request(token, `/v1/dm/${conversationId}/messages`), 200)).find((m: any) => m.id === id);
    const parentRow = async (token: string, id: string) =>
      (await json(await request(token, `/v1/messages/${id}/replies`), 200)).parent;
    return { ws, alice, bob, root, conversationId, reply, mark, historyRow, parentRow };
  }

  it('tracks unread replies per thread and per reader', async () => {
    const { alice, bob, root, conversationId, reply, mark, historyRow, parentRow } = await setup('thread-read');
    const other = await json(await request(alice.token, '/v1/dm', { to: 'bob', text: 'other root' }), 201);
    const first = await reply(bob.token, root.id, 'one');
    const second = await reply(bob.token, first.id, 'two');
    await reply(alice.token, root.id, 'my own');
    await reply(bob.token, other.id, 'elsewhere');

    // Never marked: every reply by the other side, and a null cursor.
    for (const row of [await historyRow(alice.token, root.id), await parentRow(alice.token, root.id)]) {
      expect(row).toMatchObject({ reply_count: 3, unread_reply_count: 2, last_read_reply_id: null });
    }
    expect(await historyRow(bob.token, root.id)).toMatchObject({ unread_reply_count: 1, last_read_reply_id: null });

    const state = await json(await mark(alice.token, root.id, first.id), 200);
    expect(state).toEqual({
      conversation_id: conversationId,
      thread_id: root.id,
      reply_count: 3,
      last_reply_at: expect.any(String),
      unread_reply_count: 1,
      last_read_reply_id: first.id,
    });
    expect(await json(await mark(alice.token, root.id, second.id), 200))
      .toMatchObject({ unread_reply_count: 0, last_read_reply_id: second.id });
    // An older or repeated id never moves the cursor back.
    for (const id of [first.id, second.id]) {
      expect(await json(await mark(alice.token, root.id, id), 200))
        .toMatchObject({ unread_reply_count: 0, last_read_reply_id: second.id });
    }

    // Other threads and the other reader keep their own state.
    expect(await historyRow(alice.token, other.id)).toMatchObject({ unread_reply_count: 1, last_read_reply_id: null });
    expect(await historyRow(bob.token, root.id)).toMatchObject({ unread_reply_count: 1, last_read_reply_id: null });

    const third = await reply(bob.token, root.id, 'three');
    for (const row of [await historyRow(alice.token, root.id), await parentRow(alice.token, root.id)]) {
      expect(row).toMatchObject({ unread_reply_count: 1, last_read_reply_id: second.id });
    }
    // Rows that are not roots have no thread of their own.
    expect(await historyRow(alice.token, third.id)).toMatchObject({ unread_reply_count: 0, last_read_reply_id: null });
  });

  it('moves only the thread cursor', async () => {
    const { alice, bob, root, reply, mark, historyRow } = await setup('thread-read-isolated');
    const answer = await reply(bob.token, root.id, 'answer');
    const observe = async () => ({
      deliveries: await json(await request(alice.token, '/v1/deliveries'), 200),
      unread: (await json(await request(alice.token, '/v1/inbox'), 200)).unread_dms,
      readers: await json(await request(alice.token, `/v1/messages/${answer.id}/readers`), 200),
    });
    // Let the reply's own background dispatch finish touching its delivery row.
    await stack.settle();
    const before = await observe();
    expect(before.unread).toHaveLength(1);
    await json(await mark(alice.token, root.id, answer.id), 200);
    await stack.settle();
    expect(await observe()).toEqual(before);

    // Nor does reading the conversation mark the thread read.
    const later = await reply(bob.token, root.id, 'later');
    await json(await request(alice.token, `/v1/messages/${later.id}/read`, {}), 200);
    expect(await historyRow(alice.token, root.id)).toMatchObject({ unread_reply_count: 1, last_read_reply_id: answer.id });
  });

  it('keeps the cursor after the replies it covers are pruned', async () => {
    const { alice, bob, root, reply, mark, historyRow, parentRow } = await setup('thread-read-pruned');
    const answer = await reply(bob.token, root.id, 'answer');
    await json(await mark(alice.token, root.id, answer.id), 200);
    await stack.runtime.deps.db.delete(messages).where(eq(messages.id, answer.id));
    for (const row of [await historyRow(alice.token, root.id), await parentRow(alice.token, root.id)]) {
      expect(row).toMatchObject({ reply_count: 0, unread_reply_count: 0, last_read_reply_id: answer.id });
    }
    const later = await reply(bob.token, root.id, 'later');
    expect(await historyRow(alice.token, root.id)).toMatchObject({ reply_count: 1, unread_reply_count: 1, last_read_reply_id: answer.id });
    expect(later.thread_id).toBe(root.id);
  });

  it('rejects ids outside the thread and callers outside the conversation', async () => {
    const { ws, alice, bob, root, reply, mark } = await setup('thread-read-guards');
    const answer = await reply(bob.token, root.id, 'answer');
    const other = await json(await request(alice.token, '/v1/dm', { to: 'bob', text: 'other' }), 201);
    const otherAnswer = await reply(bob.token, other.id, 'other answer');

    expect((await mark(alice.token, root.id)).status).toBe(400);
    for (const id of [root.id, other.id, otherAnswer.id, '1']) {
      expect(await errorCode(await mark(alice.token, root.id, id), 400)).toBe('message_not_in_thread');
    }
    // A reply is not a root, and an unknown id is no thread.
    for (const thread of [answer.id, '1']) {
      expect(await errorCode(await mark(alice.token, thread, answer.id), 404)).toBe('thread_not_found');
    }
    // A thread of another conversation the caller is also in.
    const carol = await registerAgent(stack.app, ws.workspaceKey, 'carol');
    const withCarol = await json(await request(alice.token, '/v1/dm', { to: 'carol', text: 'hi' }), 201);
    expect(await errorCode(await mark(alice.token, root.id, answer.id, withCarol.conversation_id), 404)).toBe('thread_not_found');
    // Outsiders, and the workspace key, which has no cursor.
    expect((await mark(carol.token, root.id, answer.id)).status).toBe(403);
    expect((await mark(ws.workspaceKey, root.id, answer.id)).status).toBeGreaterThanOrEqual(400);
    expect(await stack.runtime.deps.db.select().from(dmThreadReads)).toEqual([]);
  });

  it('compares reply ids as numbers', async () => {
    const { ws, alice, bob, root, conversationId, mark } = await setup('thread-read-width');
    const [conv] = await stack.runtime.deps.db.select({ channelId: dmConversations.channelId })
      .from(dmConversations).where(eq(dmConversations.id, conversationId));
    const NARROW = '98000000000000001'; // 17 digits: older, but greater as text
    const WIDE = '100000000000000001';
    await stack.runtime.deps.db.insert(messages).values([NARROW, WIDE].map((id) => ({
      id, workspaceId: ws.workspaceId, channelId: conv.channelId, agentId: bob.agentId,
      threadId: root.id, replyToMessageId: root.id, body: id,
    })));
    expect(await json(await mark(alice.token, root.id, NARROW), 200)).toMatchObject({ unread_reply_count: 1 });
    expect(await json(await mark(alice.token, root.id, WIDE), 200)).toMatchObject({ unread_reply_count: 0, last_read_reply_id: WIDE });
    expect(await json(await mark(alice.token, root.id, NARROW), 200)).toMatchObject({ unread_reply_count: 0, last_read_reply_id: WIDE });
    // The conversation preview picks the numerically newest message too.
    await stack.runtime.deps.db.delete(messages).where(eq(messages.id, NARROW));
    const OLD_ROOT = '98000000000000000';
    await stack.runtime.deps.db.insert(messages).values({
      id: OLD_ROOT, workspaceId: ws.workspaceId, channelId: conv.channelId, agentId: bob.agentId, body: 'old root',
    });
    const [conversation] = await json(await request(alice.token, '/v1/dm/conversations'), 200);
    expect(conversation.last_message).toMatchObject({ id: root.id, thread_id: null });
    const answer = await json(await request(bob.token, `/v1/messages/${OLD_ROOT}/replies`, { text: 'newest' }), 201);
    const [after] = await json(await request(alice.token, '/v1/dm/conversations'), 200);
    expect(after.last_message).toMatchObject({ id: answer.id, thread_id: OLD_ROOT });
  });

  it('names the thread of a conversation preview and keeps reader state off other reads', async () => {
    const { ws, alice, bob, root, reply, parentRow } = await setup('thread-read-preview');
    const preview = async () => (await json(await request(alice.token, '/v1/dm/conversations'), 200))[0].last_message;
    expect(await preview()).toMatchObject({ id: root.id, thread_id: null, reply_to_message_id: null });
    const answer = await reply(bob.token, root.id, 'answer');
    const nested = await reply(alice.token, answer.id, 'nested');
    expect(await preview()).toMatchObject({ id: nested.id, thread_id: root.id, reply_to_message_id: answer.id });

    // A workspace key has no cursor; channel threads have none either.
    expect(await parentRow(ws.workspaceKey, root.id)).not.toHaveProperty('unread_reply_count');
    await json(await request(ws.workspaceKey, '/v1/channels', { name: 'general2' }), 201);
    await json(await request(alice.token, '/v1/channels/general2/join', {}), 200);
    const post = await json(await request(alice.token, '/v1/channels/general2/messages', { text: 'root' }), 201);
    expect(await parentRow(alice.token, post.id)).not.toHaveProperty('unread_reply_count');
  });
});
