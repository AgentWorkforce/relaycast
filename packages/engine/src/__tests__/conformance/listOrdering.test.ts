import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { agents, dmConversations, dmParticipants, messages, reactions } from '../../db/tables.js';
import { createWorkspace, makeNodeStack, registerAgent, type TestStack } from './harness.js';

/**
 * Lists the engine returns must come back in the same order on SQLite and on
 * PostgreSQL, so a response compares equal across backends and across a
 * migration between them (#654). Each case builds data whose storage or index
 * order differs from the documented order.
 */
describe('deterministic list order', () => {
  let stack: TestStack;
  beforeEach(() => { stack = makeNodeStack(); });
  afterEach(async () => { await stack.close(); });

  const request = (token: string, method: string, path: string, body?: unknown) => stack.app.request(path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const ok = async <T>(res: Response | Promise<Response>, status = 200): Promise<T> => {
    const response = await res;
    expect(response.status).toBe(status);
    return ((await response.json()) as { data: T }).data;
  };

  it('orders inbox unread_channels by channel name', async () => {
    const ws = await createWorkspace(stack.app, 'order-unread');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    // Created in reverse name order, so creation (id) order is not name order.
    // A linguistic collation such as en_US.UTF-8 ignores the hyphen and puts
    // devices before dev-ops; binary order puts dev-ops first.
    for (const name of ['zeta', 'devices', 'dev-ops']) {
      await ok(request(alice.token, 'POST', '/v1/channels', { name }), 201);
      expect([200, 201]).toContain((await request(bob.token, 'POST', `/v1/channels/${name}/join`)).status);
      await ok(request(alice.token, 'POST', `/v1/channels/${name}/messages`, { text: `hi ${name}` }), 201);
    }

    const inbox = await ok<{ unread_channels: Array<{ channel_name: string }> }>(request(bob.token, 'GET', '/v1/inbox'));
    expect(inbox.unread_channels.map((row) => row.channel_name)).toEqual(['dev-ops', 'devices', 'zeta']);
  });

  it('breaks same-second recent_reactions ties newest first', async () => {
    const ws = await createWorkspace(stack.app, 'order-reactions');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const reactors = [];
    for (const name of ['bob', 'carol', 'dave']) reactors.push(await registerAgent(stack.app, ws.workspaceKey, name));
    await ok(request(alice.token, 'POST', '/v1/channels', { name: 'reacts' }), 201);
    for (const reactor of reactors) {
      expect([200, 201]).toContain((await request(reactor.token, 'POST', '/v1/channels/reacts/join')).status);
    }
    const message = await ok<{ id: string }>(request(alice.token, 'POST', '/v1/channels/reacts/messages', { text: 'react' }), 201);
    for (const reactor of reactors) {
      await ok(request(reactor.token, 'POST', `/v1/messages/${message.id}/reactions`, { emoji: 'tada' }), 201);
    }
    // created_at has one-second resolution; put all three in the same second.
    await stack.runtime.deps.db.update(reactions)
      .set({ createdAt: new Date(Math.floor(Date.now() / 1_000) * 1_000) })
      .where(eq(reactions.messageId, message.id));

    const inbox = await ok<{ recent_reactions: Array<{ agent_name: string }> }>(request(alice.token, 'GET', '/v1/inbox'));
    expect(inbox.recent_reactions.map((row) => row.agent_name)).toEqual(['dave', 'carol', 'bob']);
  });

  it('orders DM conversation participants by agent id', async () => {
    const ws = await createWorkspace(stack.app, 'order-participants');
    const registered = [];
    for (const name of ['alice', 'bob', 'carol', 'dave']) registered.push(await registerAgent(stack.app, ws.workspaceKey, name));
    const [alice, bob, carol, dave] = registered;
    // The later-registered agent opens the 1:1, so its participant row is
    // stored first. SQLite reads participants through the primary key (agent
    // id order); PostgreSQL scans the heap (insertion order).
    await ok(request(bob.token, 'POST', '/v1/dm', { to: 'alice', text: 'hi alice' }), 201);
    const group = await ok<{ id: string }>(
      request(dave.token, 'POST', '/v1/dm/group', { participants: ['carol', 'alice', 'bob'], name: 'crew' }), 201,
    );
    await ok(request(dave.token, 'POST', `/v1/dm/${group.id}/messages`, { text: 'hi crew' }), 201);
    const inbox = await ok<{ unread_dms: Array<{ conversation_id: string; from: string }> }>(
      request(alice.token, 'GET', '/v1/inbox'),
    );
    expect(inbox.unread_dms.find((row) => row.conversation_id === group.id)?.from).toBe('bob');

    const conversations = await ok<Array<{ type: string; participants: Array<{ agent_id: string }> }>>(
      request(alice.token, 'GET', '/v1/dm/conversations'),
    );
    const participantIds = (type: string) => conversations.find((row) => row.type === type)?.participants.map((row) => row.agent_id);
    expect(participantIds('1:1')).toEqual([alice.agentId, bob.agentId]);
    expect(participantIds('group')).toEqual([alice, bob, carol, dave].map((agent) => agent.agentId));

    const workspaceWide = await ok<Array<{ type: string; participants: string[] }>>(
      request(ws.workspaceKey, 'GET', '/v1/dm/conversations/all'),
    );
    expect(workspaceWide.find((row) => row.type === '1:1')?.participants).toEqual(['alice', 'bob']);
    expect(workspaceWide.find((row) => row.type === 'group')?.participants).toEqual(['alice', 'bob', 'carol', 'dave']);
  });

  it('orders inbox unread_dms newest message first', async () => {
    const ws = await createWorkspace(stack.app, 'order-unread-dms');
    const reader = await registerAgent(stack.app, ws.workspaceKey, 'reader');
    const senders = [];
    for (const name of ['ann', 'ben', 'cal', 'dot']) senders.push(await registerAgent(stack.app, ws.workspaceKey, name));
    for (const sender of senders) {
      await ok(request(sender.token, 'POST', '/v1/dm', { to: 'reader', text: `from ${sender.name}` }), 201);
    }

    const inbox = await ok<{ unread_dms: Array<{ from: string }> }>(request(reader.token, 'GET', '/v1/inbox'));
    expect(inbox.unread_dms.map((row) => row.from)).toEqual(['dot', 'cal', 'ben', 'ann']);
  });

  it('orders inbox unread_dms by the numerically newest unread id across a width change', async () => {
    const db = stack.runtime.deps.db;
    const ws = await createWorkspace(stack.app, 'order-unread-dms-width');
    const reader = await registerAgent(stack.app, ws.workspaceKey, 'reader');
    const ann = await registerAgent(stack.app, ws.workspaceKey, 'ann');
    const ben = await registerAgent(stack.app, ws.workspaceKey, 'ben');
    await ok(request(ann.token, 'POST', '/v1/dm', { to: 'reader', text: 'seed' }), 201);
    await ok(request(ben.token, 'POST', '/v1/dm', { to: 'reader', text: 'seed' }), 201);

    // Mark each seed message read, so only the ids inserted below are unread.
    const conversationOf = async (agentId: string) => {
      const [row] = await db.select({ id: dmConversations.id, channelId: dmConversations.channelId })
        .from(dmConversations)
        .innerJoin(dmParticipants, eq(dmParticipants.conversationId, dmConversations.id))
        .where(eq(dmParticipants.agentId, agentId));
      const [seed] = await db.select({ id: messages.id }).from(messages).where(eq(messages.channelId, row.channelId));
      await db.update(dmParticipants).set({ lastReadId: seed.id })
        .where(and(eq(dmParticipants.conversationId, row.id), eq(dmParticipants.agentId, reader.agentId)));
      return row.channelId;
    };
    const annChannel = await conversationOf(ann.agentId);
    const benChannel = await conversationOf(ben.agentId);

    // ann's unread ids span a digit-width change and include the newest
    // message; ben's falls between them. As text, max() picks ann's older id.
    const createdAt = new Date(Math.floor(Date.now() / 1_000) * 1_000);
    const message = (id: string, channelId: string, agentId: string) => ({
      id, workspaceId: ws.workspaceId, channelId, agentId, body: id, createdAt,
    });
    await db.insert(messages).values([
      message('999999999999999999', annChannel, ann.agentId),
      message('1000000000000000002', annChannel, ann.agentId),
      message('1000000000000000001', benChannel, ben.agentId),
    ]);

    const inbox = await ok<{ unread_dms: Array<{
      from: string;
      unread_count: number;
      last_message: { id: string; text: string } | null;
    }> }>(
      request(reader.token, 'GET', '/v1/inbox'),
    );
    expect(inbox.unread_dms).toMatchObject([
      { from: 'ann', unread_count: 2, last_message: { id: '1000000000000000002', text: '1000000000000000002' } },
      { from: 'ben', unread_count: 1, last_message: { id: '1000000000000000001', text: '1000000000000000001' } },
    ]);

    const workspaceWide = await ok<Array<{ channel_id: string; last_message: { text: string } | null }>>(
      request(ws.workspaceKey, 'GET', '/v1/dm/conversations/all'),
    );
    expect(workspaceWide.find((row) => row.channel_id === annChannel)?.last_message?.text).toBe('1000000000000000002');
  });

  it('orders GET /v1/agents by creation', async () => {
    const ws = await createWorkspace(stack.app, 'order-agents');
    const registered = [];
    for (const name of ['alpha', 'bravo', 'charlie']) registered.push(await registerAgent(stack.app, ws.workspaceKey, name));
    // The roster index is (workspace_id, status, last_seen): make the
    // first-registered agent the most recently seen.
    const now = Math.floor(Date.now() / 1_000) * 1_000;
    await stack.runtime.deps.db.update(agents).set({ lastSeen: new Date(now - 60_000) })
      .where(inArray(agents.id, registered.slice(1).map((agent) => agent.agentId)));
    await stack.runtime.deps.db.update(agents).set({ lastSeen: new Date(now) })
      .where(eq(agents.id, registered[0].agentId));

    const roster = await ok<Array<{ name: string }>>(request(ws.workspaceKey, 'GET', '/v1/agents?status=all'));
    expect(roster.map((row) => row.name)).toEqual(['alpha', 'bravo', 'charlie']);
  });
});
