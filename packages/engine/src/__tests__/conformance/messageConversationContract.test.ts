import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attachDirectNodeSocket, createWorkspace, deliverFramesOfType, makeNodeStack, registerAgent, type TestStack } from './harness.js';
import { conversationRef } from '../../engine/conversationRef.js';
import { transformForClient } from '../../engine/wsTransform.js';

// Every message a route or event returns says where it lives:
// `conversation: { id, kind }`. The kind comes from the server's own records,
// never from an id's form, because a group DM's backing channel id looks like
// an ordinary channel's.

interface Envelope<T> { ok: boolean; data: T }
type Ref = { id: string; kind: string };
type WithRef = { conversation?: Ref };

describe('message conversation reference', () => {
  let stack: TestStack;

  beforeEach(() => { stack = makeNodeStack(); });
  afterEach(() => stack.close());

  async function call<T = unknown>(method: string, path: string, token: string, body?: unknown) {
    const res = await stack.app.request(`/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const json = (text ? JSON.parse(text) : {}) as Envelope<T>;
    return { status: res.status, data: json.data };
  }

  async function setup() {
    const ws = await createWorkspace(stack.app, 'conversation-contract-ws');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    await registerAgent(stack.app, ws.workspaceKey, 'bob');
    await registerAgent(stack.app, ws.workspaceKey, 'dave');

    const created = await call<{ id: string }>('POST', '/channels', alice.token, { name: 'plain' });
    expect(created.status).toBe(201);
    const channelSend = await call<{ id: string; channel_id: string } & WithRef>(
      'POST', '/channels/plain/messages', alice.token, { text: 'public' },
    );
    expect(channelSend.status).toBe(201);

    const dmSend = await call<{ id: string; conversation_id: string } & WithRef>(
      'POST', '/dm', alice.token, { to: 'bob', text: 'pair' },
    );
    expect(dmSend.status).toBe(201);

    const group = await call<{ id: string }>(
      'POST', '/dm/group', alice.token, { participants: ['bob', 'dave'], name: 'trio' },
    );
    expect(group.status).toBe(201);
    const groupSend = await call<{ id: string } & WithRef>(
      'POST', `/dm/${group.data.id}/messages`, alice.token, { text: 'group' },
    );
    expect(groupSend.status).toBe(201);

    return {
      ws, alice, channelSend, dmSend, groupSend,
      cases: [
        { messageId: String(channelSend.data.id), expected: { id: channelSend.data.channel_id, kind: 'channel' } },
        { messageId: String(dmSend.data.id), expected: { id: dmSend.data.conversation_id, kind: 'dm' } },
        { messageId: String(groupSend.data.id), expected: { id: group.data.id, kind: 'group_dm' } },
      ],
    };
  }

  it('is on a single-message read for a channel, a DM and a group DM', async () => {
    const { ws, alice, cases } = await setup();
    for (const token of [alice.token, ws.workspaceKey]) {
      for (const { messageId, expected } of cases) {
        const read = await call<WithRef>('GET', `/messages/${messageId}`, token);
        expect(read.status).toBe(200);
        expect(read.data.conversation).toEqual(expected);
      }
    }
  });

  it('is on a thread reply response and on the thread read, for parent and replies', async () => {
    const { alice, cases } = await setup();
    for (const { messageId, expected } of cases) {
      const reply = await call<WithRef>('POST', `/messages/${messageId}/replies`, alice.token, { text: 'reply' });
      expect(reply.status).toBe(201);
      expect(reply.data.conversation).toEqual(expected);

      const thread = await call<{ parent: WithRef; replies: WithRef[] }>(
        'GET', `/messages/${messageId}/replies`, alice.token,
      );
      expect(thread.status).toBe(200);
      expect(thread.data.parent.conversation).toEqual(expected);
      expect(thread.data.replies).toHaveLength(1);
      expect(thread.data.replies[0].conversation).toEqual(expected);
    }
  });

  it('is on DM and group DM send responses and DM history, for agents and the workspace key', async () => {
    const { ws, alice, dmSend, groupSend, cases } = await setup();
    const [, dm, group] = cases;
    expect(dmSend.data.conversation).toEqual(dm.expected);
    expect(groupSend.data.conversation).toEqual(group.expected);

    for (const { expected } of [dm, group]) {
      const history = await call<WithRef[]>('GET', `/dm/${expected.id}/messages`, alice.token);
      expect(history.status).toBe(200);
      expect(history.data.length).toBeGreaterThan(0);
      for (const message of history.data) expect(message.conversation).toEqual(expected);

      const all = await call<WithRef[]>('GET', `/dm/conversations/${expected.id}/messages`, ws.workspaceKey);
      expect(all.status).toBe(200);
      expect(all.data.length).toBeGreaterThan(0);
      for (const message of all.data) expect(message.conversation).toEqual(expected);
    }
  });

  it('is on activity, search and console log rows', async () => {
    const { ws, cases } = await setup();
    const byId = new Map(cases.map((entry) => [entry.messageId, entry.expected]));

    const activity = await call<Array<{ id: string } & WithRef>>('GET', '/activity', ws.workspaceKey);
    expect(activity.status).toBe(200);
    const seen = activity.data.filter((item) => byId.has(String(item.id)));
    expect(seen).toHaveLength(cases.length);
    for (const item of seen) expect(item.conversation).toEqual(byId.get(String(item.id)));

    const logs = await call<Array<{ message_id: string } & WithRef>>('GET', '/console/messages', ws.workspaceKey);
    expect(logs.status).toBe(200);
    const logged = logs.data.filter((row) => byId.has(String(row.message_id)));
    // Group DM posts are not written to the console log, so only two rows exist.
    expect(logged).toHaveLength(2);
    for (const row of logged) expect(row.conversation).toEqual(byId.get(String(row.message_id)));

    for (const q of ['public', 'pair', 'group']) {
      const found = await call<Array<{ id: string } & WithRef>>('GET', `/search?q=${q}`, ws.workspaceKey);
      expect(found.status).toBe(200);
      const hits = found.data.filter((hit) => byId.has(String(hit.id)));
      expect(hits).toHaveLength(1);
      expect(hits[0].conversation).toEqual(byId.get(String(hits[0].id)));
    }
  });

  it('is on the channel send response and channel history', async () => {
    const { alice, channelSend, cases } = await setup();
    const [channel] = cases;
    expect(channelSend.data.conversation).toEqual(channel.expected);

    const history = await call<Array<{ id: string } & WithRef>>('GET', '/channels/plain/messages', alice.token);
    expect(history.status).toBe(200);
    expect(history.data.map((message) => String(message.id))).toEqual([channel.messageId]);
    for (const message of history.data) expect(message.conversation).toEqual(channel.expected);
  });

  it('names the DM, not the backing channel, on channel routes addressed by name', async () => {
    const { ws, alice, cases } = await setup();
    const [, dm, group] = cases;
    // A DM's backing channel is an ordinary channel row, reachable by name.
    const backing = [
      { name: `dm-${dm.expected.id.replace(/^dm_/, '')}`, expected: dm.expected },
      { name: `group-dm-${group.expected.id}`, expected: group.expected },
    ];

    for (const { name, expected } of backing) {
      const sent = await call<{ id: string; channel_id: string } & WithRef>(
        'POST', `/channels/${name}/messages`, alice.token, { text: 'by channel name' },
      );
      expect(sent.status).toBe(201);
      expect(sent.data.conversation).toEqual(expected);
      expect(sent.data.channel_id).not.toBe(expected.id);

      for (const token of [alice.token, ws.workspaceKey]) {
        const history = await call<WithRef[]>('GET', `/channels/${name}/messages`, token);
        expect(history.status).toBe(200);
        expect(history.data).toHaveLength(2);
        for (const message of history.data) expect(message.conversation).toEqual(expected);
      }
    }
  });

  it('is on the message.created a recipient is delivered', async () => {
    const ws = await createWorkspace(stack.app, 'conversation-created-ws');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const node = await attachDirectNodeSocket(stack, ws.workspaceId, bob);

    const sent = await call<{ id: string; channel_id: string } & WithRef>(
      'POST', '/channels/general/messages', alice.token, { text: 'hello' },
    );
    expect(sent.status).toBe(201);
    const expected = { id: sent.data.channel_id, kind: 'channel' };
    expect(sent.data.conversation).toEqual(expected);
    await stack.settle();

    const frames = deliverFramesOfType(node.sock, 'message.created');
    expect(frames).toHaveLength(1);
    const payload = frames[0].payload as { data: Record<string, unknown> };
    expect(payload.data.conversation).toEqual(expected);
    // What a subscriber sees once the event is shaped for clients.
    const shaped = transformForClient({
      type: 'message.created', workspace_id: ws.workspaceId, channel_id: sent.data.channel_id,
      data: payload.data, timestamp: '2026-01-01T00:00:00.000Z',
    });
    expect(shaped.conversation).toEqual(expected);
  });
});

describe('conversationRef', () => {
  it('names a DM by its conversation id and type, from either record', () => {
    expect(conversationRef({ channelId: 'dmch_k', conversationId: 'dm_k', dmType: '1:1' })).toEqual({ id: 'dm_k', kind: 'dm' });
    expect(conversationRef({ channelId: '42', conversationId: '77', dmType: 'group' })).toEqual({ id: '77', kind: 'group_dm' });
    expect(conversationRef({ channelId: '42', conversationId: '77', channelType: 2 })).toEqual({ id: '77', kind: 'group_dm' });
    expect(conversationRef({ channelId: 'dmch_k', conversationId: 'dm_k', channelType: 1 })).toEqual({ id: 'dm_k', kind: 'dm' });
  });

  it('names an ordinary channel by its channel id', () => {
    expect(conversationRef({ channelId: '42', conversationId: null })).toEqual({ id: '42', kind: 'channel' });
    expect(conversationRef({ channelId: '42', conversationId: null, channelType: 0 })).toEqual({ id: '42', kind: 'channel' });
  });

  it('says nothing rather than guess', () => {
    // A DM conversation of unknown type.
    expect(conversationRef({ channelId: '42', conversationId: '77' })).toBeUndefined();
    // A DM-backed channel whose conversation was not looked up.
    expect(conversationRef({ channelId: '42', channelType: 2 })).toBeUndefined();
    expect(conversationRef({})).toBeUndefined();
  });
});

describe('conversation reference on realtime events', () => {
  const timestamp = '2026-01-01T00:00:00.000Z';

  it('passes the sender-side reference through on every message event', () => {
    const conversation = { id: '77', kind: 'group_dm' };
    for (const type of ['message.created', 'message.updated', 'thread.reply', 'dm.received', 'group_dm.received']) {
      const out = transformForClient({
        type, timestamp, channel_id: '42',
        data: { id: '1', conversation, conversation_id: '77', text: 'x', from_name: 'alice', agent_id: 'a1' },
      } as Parameters<typeof transformForClient>[0]);
      expect(out.conversation).toEqual(conversation);
    }
  });

  it('falls back to the event type for DM events only', () => {
    const data = { id: '1', conversation_id: '77', text: 'x', from_name: 'alice', agent_id: 'a1' };
    const event = (type: string) => transformForClient(
      { type, timestamp, channel_id: '42', data } as Parameters<typeof transformForClient>[0],
    );
    expect(event('dm.received').conversation).toEqual({ id: '77', kind: 'dm' });
    expect(event('group_dm.received').conversation).toEqual({ id: '77', kind: 'group_dm' });
    // A thread reply or channel post can sit in a DM-backed channel: no guess.
    expect(event('thread.reply')).not.toHaveProperty('conversation');
    expect(event('message.created')).not.toHaveProperty('conversation');
  });
});
