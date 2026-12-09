import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeNodeStack, createWorkspace, registerAgent, type TestStack } from './harness.js';

type Json = Record<string, unknown>;

/**
 * Two workspaces on one engine, each with agents named `alice` and `bob`.
 * A normal `to: <name>` DM resolves the name inside the sender's workspace
 * only: the recipient, its delivery queue and its DM history hold that
 * workspace's data and nothing from the identically named peers.
 */
describe('same-name agents across workspaces', () => {
  let stack: TestStack;
  beforeEach(() => {
    stack = makeNodeStack({ ttlMs: 60_000 });
  });
  afterEach(async () => {
    await stack.close();
  });

  async function seedWorkspace(name: string) {
    const ws = await createWorkspace(stack.app, name);
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    return { ws, alice, bob };
  }

  async function sendDm(token: string, to: string, text: string) {
    const res = await stack.app.request('/v1/dm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ to, text }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { data: { conversation_id: string; message: Json } }).data;
  }

  async function getData<T>(token: string, path: string): Promise<T> {
    const res = await stack.app.request(path, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: T }).data;
  }

  it('routes a by-name DM to the local same-name agent and keeps queues and history local', async () => {
    const one = await seedWorkspace('isolation-one');
    const two = await seedWorkspace('isolation-two');

    // Same names, distinct identities.
    const ids = [one.alice.agentId, one.bob.agentId, two.alice.agentId, two.bob.agentId];
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(4);

    const sentOne = await sendDm(one.alice.token, 'bob', 'hello from one');
    const sentTwo = await sendDm(two.alice.token, 'bob', 'hello from two');
    await stack.settle();

    expect(sentOne.conversation_id).not.toBe(sentTwo.conversation_id);
    expect(sentOne.message.id).not.toBe(sentTwo.message.id);

    for (const [local, sent, text] of [
      [one, sentOne, 'hello from one'],
      [two, sentTwo, 'hello from two'],
    ] as const) {
      // Delivery listing: exactly one row, addressed to the local bob, from the local alice.
      const queued = await getData<Array<{ agent_id: string; message_id: string; message: Json | null }>>(
        local.bob.token, '/v1/deliveries',
      );
      expect(queued).toHaveLength(1);
      expect(queued[0].agent_id).toBe(local.bob.agentId);
      expect(queued[0].message_id).toBe(sent.message.id);
      expect(queued[0].message).toMatchObject({ agent_id: local.alice.agentId, agent_name: 'alice', text });

      // The local sender has nothing queued for itself.
      expect(await getData<unknown[]>(local.alice.token, '/v1/deliveries')).toEqual([]);

      // DM conversations: each side sees only its own workspace's conversation.
      for (const agent of [local.alice, local.bob]) {
        const conversations = await getData<Array<{ id: string }>>(agent.token, '/v1/dm/conversations');
        expect(conversations.map((conversation) => conversation.id)).toEqual([sent.conversation_id]);
      }

      // DM history: only the local message, from the local alice.
      const history = await getData<Json[]>(local.bob.token, `/v1/dm/${sent.conversation_id}/messages`);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ id: sent.message.id, agent_id: local.alice.agentId, text });
    }
  });
});
