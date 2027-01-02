import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeNodeStack, createWorkspace, registerAgent, FakeSocket, type TestStack } from './harness.js';

describe('spawn harness ids', () => {
  let stack: TestStack;
  beforeEach(() => { stack = makeNodeStack({ ttlMs: 60_000 }); });
  afterEach(() => stack?.close());

  async function attachNode(ws: { workspaceKey: string; workspaceId: string }, nodeId: string, name: string, harness: string) {
    const enrolled = await stack.app.request('/v1/nodes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ node_id: nodeId, name, role: 'broker', capabilities: [], max_agents: 4, tags: ['test'], version: 'v0' }),
    });
    expect(enrolled.status).toBe(201);
    const provider = { name: 'broker', instance_id: `${nodeId}-i1` };
    const sock = new FakeSocket();
    const handle = stack.runtime.realtime.attachNodeSocket(ws.workspaceId, nodeId, sock);
    await handle.handleMessage(JSON.stringify({
      v: 1, id: `reg-${nodeId}`, type: 'node.register', name, node_id: nodeId, provider,
      capabilities: [{ name: `spawn:${harness}`, kind: 'capacity' }],
      max_agents: 4, tags: ['test'], version: 'v1', resume_cursor: null,
    }));
    await handle.handleMessage(JSON.stringify({
      v: 1, type: 'node.heartbeat', provider, load: 0, active_agents: 0, handlers_live: true,
    }));
    return sock;
  }

  function spawn(token: string, body: Record<string, unknown>) {
    return stack.app.request('/v1/agents/spawn', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ task: 'Say hello', ...body }),
    });
  }

  it('places a harness outside the built-in list on the node that advertises it', async () => {
    const ws = await createWorkspace(stack.app, 'spawn-harness-ids');
    const caller = await registerAgent(stack.app, ws.workspaceKey, 'caller');
    const claudeNode = await attachNode(ws, 'node_claude', 'claude-box', 'claude');
    const futureNode = await attachNode(ws, 'node_future', 'future-box', 'future-harness-42');

    const future = await spawn(caller.token, { name: 'future-worker', cli: 'future-harness-42' });
    expect(future.status).toBe(201);
    expect((await future.json()).data.handler_node_id).toBe('node_future');
    await stack.settle();
    expect(futureNode.ofType('action.invoke').at(-1)).toMatchObject({ action: 'spawn:future-harness-42', input: { name: 'future-worker', cli: 'future-harness-42' } });

    const claude = await spawn(caller.token, { name: 'claude-worker', cli: 'claude' });
    expect(claude.status).toBe(201);
    expect((await claude.json()).data.handler_node_id).toBe('node_claude');
    await stack.settle();
    expect(claudeNode.ofType('action.invoke').at(-1)).toMatchObject({ input: { name: 'claude-worker', cli: 'claude' } });
    expect(futureNode.ofType('action.invoke')).toHaveLength(1);
  });

  it('returns handler_unavailable when no live node advertises the requested ID', async () => {
    const ws = await createWorkspace(stack.app, 'unavailable-harness');
    const caller = await registerAgent(stack.app, ws.workspaceKey, 'caller');
    const node = await attachNode(ws, 'node_claude', 'claude-box', 'claude');
    const response = await spawn(caller.token, { name: 'worker', cli: 'future-harness-42' });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'handler_unavailable' } });
    await stack.settle();
    expect(node.ofType('action.invoke')).toHaveLength(0);
  });

  it.each(['Cursor', 'cursor_ai', 'spawn:cursor', '-cursor', 'cur sor', 'cursor\n', 'codex\n', '', 'a'.repeat(33)])(
    'refuses a malformed harness id %j before dispatch',
    async (cli) => {
      const ws = await createWorkspace(stack.app, 'spawn-harness-ids-bad');
      const caller = await registerAgent(stack.app, ws.workspaceKey, 'caller');
      const node = await attachNode(ws, 'node_cursor', 'cursor-box', 'cursor');
      const response = await spawn(caller.token, { name: 'bad-worker', cli });
      expect(response.status).toBe(400);
      expect((await response.json()).error.message).toContain('cli must be a harness id');
      await stack.settle();
      expect(node.ofType('action.invoke')).toHaveLength(0);
    },
  );
});
