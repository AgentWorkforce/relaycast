import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dmConversations, messages } from '../../db/tables.js';
import { eq } from 'drizzle-orm';
import {
  attachDirectNodeSocket,
  createWorkspace,
  D1_MAX_BOUND_PARAMETERS,
  deliverFramesOfType,
  enforceD1ParameterLimit,
  FakeSocket,
  makeNodeStack,
  registerAgent,
  type TestStack,
} from './harness.js';
import { conformancePgDb } from './pgMode.js';

describe('DM thread contract', () => {
  let stack: TestStack;
  beforeEach(() => { stack = makeNodeStack(); });
  afterEach(async () => { await stack.close(); });

  const request = (token: string, path: string, body?: unknown) => stack.app.request(path, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  });
  const json = async (res: Response, status: number) => {
    expect(res.status).toBe(status);
    return ((await res.json()) as { data: any }).data;
  };

  it('threads DM replies through POST /v1/messages/:id/replies end to end', async () => {
    const ws = await createWorkspace(stack.app, 'dm-thread-contract');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const aliceNode = await attachDirectNodeSocket(stack, ws.workspaceId, alice);
    const bobNode = await attachDirectNodeSocket(stack, ws.workspaceId, bob);
    const tap = new FakeSocket();
    stack.runtime.realtime.attachWorkspaceSocket(ws.workspaceId, tap);

    const root = await json(await request(alice.token, '/v1/dm', { to: 'bob', text: 'root' }), 201);
    const conversationId: string = root.conversation_id;
    expect(conversationId).toBeTruthy();
    const plain = await json(await request(alice.token, '/v1/dm', { to: 'bob', text: 'plain' }), 201);

    // Reply to the DM root, then reply to that reply (nested).
    const reply = await json(await request(bob.token, `/v1/messages/${root.id}/replies`, { text: 'first reply' }), 201);
    expect(reply).toMatchObject({ conversation_id: conversationId, thread_id: root.id, reply_to_message_id: root.id });
    const nested = await json(await request(alice.token, `/v1/messages/${reply.id}/replies`, { text: 'nested reply' }), 201);
    expect(nested).toMatchObject({ conversation_id: conversationId, thread_id: root.id, reply_to_message_id: reply.id });
    await stack.settle();

    // Recipient delivery: thread id is the root, reply_to is the immediate parent.
    const bobDeliveries = await json(await request(bob.token, '/v1/deliveries'), 200);
    const bobNested = bobDeliveries.find((row: any) => row.message?.id === nested.id);
    expect(bobNested?.message).toMatchObject({
      conversation_id: conversationId,
      thread_id: root.id,
      reply_to_message_id: reply.id,
    });
    const aliceDeliveries = await json(await request(alice.token, '/v1/deliveries'), 200);
    expect(aliceDeliveries.find((row: any) => row.message?.id === reply.id)?.message).toMatchObject({
      conversation_id: conversationId,
      thread_id: root.id,
      reply_to_message_id: root.id,
    });
    // Top-level DMs keep a null thread id and gain the conversation id.
    expect(bobDeliveries.find((row: any) => row.message?.id === root.id)?.message).toMatchObject({
      conversation_id: conversationId,
      thread_id: null,
      reply_to_message_id: null,
    });

    // Realtime, as actually produced by POST /v1/messages/:id/replies: the
    // node deliver frame carries the producer's event data, the workspace
    // stream carries the client transform. Both name the canonical root and
    // the immediate parent.
    const delivered = (sock: FakeSocket) => deliverFramesOfType(sock, 'thread.reply').map((frame) => (frame.payload as any).data);
    expect(delivered(aliceNode.sock)).toEqual([
      expect.objectContaining({ id: reply.id, conversation_id: conversationId, thread_id: root.id, reply_to_message_id: root.id }),
    ]);
    expect(delivered(bobNode.sock)).toEqual([
      expect.objectContaining({ id: nested.id, conversation_id: conversationId, thread_id: root.id, reply_to_message_id: reply.id }),
    ]);
    expect(tap.ofType('thread.reply')).toEqual([
      expect.objectContaining({ conversation_id: conversationId, parent_id: root.id, message: expect.objectContaining({ id: reply.id, reply_to_message_id: root.id }) }),
      expect.objectContaining({ conversation_id: conversationId, parent_id: root.id, message: expect.objectContaining({ id: nested.id, reply_to_message_id: reply.id }) }),
    ]);

    // DM history: replies carry thread_id; the root carries reply stats.
    const history = await json(await request(bob.token, `/v1/dm/${conversationId}/messages`), 200);
    const byId = new Map<string, any>(history.map((m: any) => [m.id, m]));
    expect(byId.get(root.id)).toMatchObject({ thread_id: null, reply_count: 2, last_reply_at: nested.created_at });
    expect(byId.get(plain.id)).toMatchObject({ thread_id: null, reply_count: 0, last_reply_at: null });
    expect(byId.get(reply.id)).toMatchObject({ thread_id: root.id, reply_to_message_id: root.id, reply_count: 0 });
    expect(byId.get(nested.id)).toMatchObject({ thread_id: root.id, reply_to_message_id: reply.id, reply_count: 0 });

    // Pagination is unchanged: newest first, `before` cursor pages older.
    const page = await json(await request(bob.token, `/v1/dm/${conversationId}/messages?limit=2`), 200);
    expect(page.map((m: any) => m.id)).toEqual(history.slice(0, 2).map((m: any) => m.id));
    const older = await json(await request(bob.token, `/v1/dm/${conversationId}/messages?limit=2&before=${page[1].id}`), 200);
    expect(older.map((m: any) => m.id)).toEqual(history.slice(2, 4).map((m: any) => m.id));

    // Thread read for the DM root, by either participant.
    for (const token of [alice.token, bob.token]) {
      const thread = await json(await request(token, `/v1/messages/${root.id}/replies`), 200);
      expect(thread.parent).toMatchObject({
        id: root.id,
        conversation_id: conversationId,
        thread_id: null,
        reply_count: 2,
        last_reply_at: nested.created_at,
      });
      expect(thread.replies.map((r: any) => [r.id, r.conversation_id, r.thread_id, r.reply_to_message_id])).toEqual([
        [reply.id, conversationId, root.id, root.id],
        [nested.id, conversationId, root.id, reply.id],
      ]);
    }
    // Reading a nested reply's thread: the parent row names its conversation,
    // its canonical root and its immediate parent. Replies hang off the root,
    // so the reply itself has none of its own.
    const nestedRead = await json(await request(bob.token, `/v1/messages/${reply.id}/replies`), 200);
    expect(nestedRead.parent).toMatchObject({
      id: reply.id,
      conversation_id: conversationId,
      thread_id: root.id,
      reply_to_message_id: root.id,
      reply_count: 0,
      last_reply_at: null,
    });
    expect(nestedRead.replies).toEqual([]);
    const nestedLeaf = await json(await request(alice.token, `/v1/messages/${nested.id}/replies`), 200);
    expect(nestedLeaf.parent).toMatchObject({
      id: nested.id,
      conversation_id: conversationId,
      thread_id: root.id,
      reply_to_message_id: reply.id,
    });
    const threadPage = await json(await request(bob.token, `/v1/messages/${root.id}/replies?limit=1&after=${reply.id}`), 200);
    expect(threadPage.replies.map((r: any) => r.id)).toEqual([nested.id]);

    // Outsiders still cannot see the DM thread.
    const carol = await registerAgent(stack.app, ws.workspaceKey, 'carol');
    expect((await request(carol.token, `/v1/messages/${root.id}/replies`)).status).toBe(404);
  });

  /** Run `fn`, returning SQLite query plans of the prepared statements `match` selects. */
  async function capturePlans(match: (source: string) => boolean, fn: () => Promise<unknown>): Promise<string[]> {
    const sqlite = stack.runtime.handle.sqlite;
    const prepare = sqlite.prepare.bind(sqlite);
    const seen: string[] = [];
    sqlite.prepare = ((source: string) => {
      if (match(source)) seen.push(source);
      return prepare(source);
    }) as typeof sqlite.prepare;
    try {
      await fn();
    } finally {
      sqlite.prepare = prepare;
    }
    expect(seen.length).toBeGreaterThan(0);
    return seen.map((source) => {
      const nulls = Array.from(source.matchAll(/\?/g), () => null);
      return (prepare(`EXPLAIN QUERY PLAN ${source}`).all(...nulls) as Array<{ detail: string }>)
        .map((step) => step.detail).join('\n');
    });
  }

  async function openDm(name: string) {
    const ws = await createWorkspace(stack.app, name);
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const root = await json(await request(alice.token, '/v1/dm', { to: 'bob', text: 'root' }), 201);
    const [conv] = await stack.runtime.deps.db
      .select({ channelId: dmConversations.channelId })
      .from(dmConversations)
      .where(eq(dmConversations.id, root.conversation_id));
    return { ws, alice, root, channelId: conv.channelId as string };
  }

  it('reads reply stats for a full 100-root DM history page within D1 bind limits', async () => {
    const { ws, alice, root, channelId } = await openDm('dm-thread-100-roots');
    // 99 seeded roots (17-digit ids, older than the real 18-digit opener), each
    // with one reply whose id sorts older still, so the newest 100 rows are
    // exactly the opener plus 99 roots: 100 thread roots on one page.
    const rootIds = Array.from({ length: 99 }, (_, i) => `98000000000000${100 + i}`);
    const replyIds = rootIds.map((_, i) => `97000000000000${100 + i}`);
    const base = { workspaceId: ws.workspaceId, channelId, agentId: alice.agentId };
    await stack.runtime.deps.db.insert(messages).values([
      ...rootIds.map((id, i) => ({ ...base, id, body: `root-${i}`, createdAt: new Date(Date.UTC(2025, 8, 1, 0, 0, i)) })),
      ...replyIds.map((id, i) => ({
        ...base, id, body: `reply-${i}`, threadId: rootIds[i], replyToMessageId: rootIds[i],
        createdAt: new Date(Date.UTC(2025, 8, 2, 0, 0, i)),
      })),
    ]);

    const guard = enforceD1ParameterLimit(stack);
    let page: any[];
    try {
      page = await json(await request(alice.token, `/v1/dm/${root.conversation_id}/messages?limit=100`), 200);
    } finally {
      guard.restore();
    }
    expect(guard.maxObserved()).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
    expect(page.map((m) => m.id)).toEqual([root.id, ...[...rootIds].reverse()]);
    expect(page[0]).toMatchObject({ thread_id: null, reply_count: 0, last_reply_at: null });
    expect(page.slice(1).map((m) => [m.reply_count, m.last_reply_at])).toEqual(
      [...rootIds].reverse().map((_, j) => [1, new Date(Date.UTC(2025, 8, 2, 0, 0, 98 - j)).toISOString()]),
    );

    if (conformancePgDb()) return;
    // The stats query binds the root ids as one JSON array and seeks the
    // thread index per root, never scanning the workspace's messages.
    const plans = await capturePlans(
      (source) => source.includes('json_each') && /count\(/i.test(source),
      () => request(alice.token, `/v1/dm/${root.conversation_id}/messages?limit=100`),
    );
    for (const plan of plans) {
      expect(plan).toMatch(/SEARCH messages USING (COVERING )?INDEX idx_messages_thread \(thread_id=\?\)/);
      expect(plan).not.toContain('idx_messages_workspace');
      expect(plan).not.toMatch(/SCAN messages\b/);
    }
  });

  it('pages DM thread replies in numeric snowflake order across the width change', async () => {
    const { ws, alice, root, channelId } = await openDm('dm-thread-mixed-width');
    const NARROW = ['98000000000000001', '98000000000000002', '98000000000000003']; // 17 digits, older
    const WIDE = ['100000000000000001', '100000000000000002', '100000000000000003']; // 18 digits, newer
    const base = { workspaceId: ws.workspaceId, channelId, agentId: alice.agentId, threadId: root.id, replyToMessageId: root.id };
    // Malformed rows naming the same root from another channel and another
    // workspace: reply reads and stats stay inside the parent's channel.
    const other = await json(await request(ws.workspaceKey, '/v1/channels', { name: 'stray' }), 201);
    const foreign = await createWorkspace(stack.app, 'dm-thread-foreign');
    await stack.runtime.deps.db.insert(messages).values([
      ...[...NARROW, ...WIDE].map((id, i) => ({
        ...base, id, body: `r-${id}`, createdAt: new Date(Date.UTC(2025, 9, 1, 0, 0, i)),
      })),
      { ...base, id: '98000000000000004', channelId: other.id, body: 'stray-channel' },
      { ...base, id: '100000000000000004', workspaceId: foreign.workspaceId, body: 'stray-workspace' },
    ]);
    const thread = async (params: string) => json(
      await request(alice.token, `/v1/messages/${root.id}/replies?${params}`), 200,
    );
    const replies = async (params: string) => (await thread(params)).replies.map((r: any) => r.id);

    const all = [...NARROW, ...WIDE];
    expect(await replies('limit=100')).toEqual(all);
    expect((await thread('limit=1')).parent).toMatchObject({
      reply_count: 6, last_reply_at: new Date(Date.UTC(2025, 9, 1, 0, 0, 5)).toISOString(),
    });
    const history = await json(await request(alice.token, `/v1/dm/${root.conversation_id}/messages`), 200);
    expect(history.find((m: any) => m.id === root.id)).toMatchObject({ reply_count: 6 });
    expect(await replies(`limit=100&after=${NARROW[2]}`)).toEqual(WIDE);
    expect(await replies(`limit=2&after=${NARROW[1]}`)).toEqual([NARROW[2], WIDE[0]]);
    expect(await replies(`limit=100&before=${WIDE[0]}`)).toEqual(NARROW);
    expect(await replies(`limit=100&after=${NARROW[1]}&before=${WIDE[1]}`)).toEqual([NARROW[2], WIDE[0]]);
    expect(await replies(`limit=100&after=${WIDE[0]}&before=${NARROW[2]}`)).toEqual([]);
    expect(await replies(`limit=100&after=${WIDE[2]}`)).toEqual([]);
    // Walking `after` pages visits every reply exactly once, oldest first.
    const walked: string[] = [];
    let page = await replies('limit=2');
    while (page.length > 0) {
      walked.push(...page);
      page = await replies(`limit=2&after=${page[page.length - 1]}`);
    }
    expect(walked).toEqual(all);

    if (conformancePgDb()) return;
    // No schema change: the existing thread index seeks only this thread, and
    // the numeric order sorts just that thread's replies, never the workspace.
    for (const params of ['limit=2', `after=${WIDE[0]}`, `before=${WIDE[1]}`, `after=${NARROW[0]}&before=${WIDE[1]}`]) {
      const plans = await capturePlans(
        (source) => source.includes('idx_messages_thread') && /order by/i.test(source),
        () => replies(`limit=50&${params}`),
      );
      for (const plan of plans) {
        expect(plan, params).toMatch(/SEARCH messages USING INDEX idx_messages_thread \(thread_id=\?\)/);
        expect(plan, params).not.toContain('idx_messages_workspace');
        expect(plan, params).not.toMatch(/SCAN messages\b/);
      }
    }
  });

  it('keeps channel thread reads free of conversation_id', async () => {
    const ws = await createWorkspace(stack.app, 'channel-thread-contract');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    await json(await request(ws.workspaceKey, '/v1/channels', { name: 'thread-contract' }), 201);
    await json(await request(alice.token, '/v1/channels/thread-contract/join', {}), 200);
    const root = await json(await request(alice.token, '/v1/channels/thread-contract/messages', { text: 'root' }), 201);
    const reply = await json(await request(alice.token, `/v1/messages/${root.id}/replies`, { text: 'reply' }), 201);
    const thread = await json(await request(alice.token, `/v1/messages/${root.id}/replies`), 200);
    expect(thread.parent).not.toHaveProperty('conversation_id');
    expect(thread.parent).toMatchObject({ reply_count: 1, last_reply_at: reply.created_at });
    expect(thread.replies[0]).not.toHaveProperty('conversation_id');
  });
});
