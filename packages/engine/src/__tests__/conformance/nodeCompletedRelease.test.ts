import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { attachDirectNodeSocket, createWorkspace, makeNodeStack, registerAgent, type TestStack } from './harness.js';
import { actionInvocations, agentNodeBindings, agents, deliveries, messages, nodes } from '../../db/tables.js';
import { sha256Hex } from '../../lib/crypto.js';

/**
 * `relaycast#309` gave the LOCAL release path (`dispatchRelease` ->
 * `completeLocally`) a tombstone, because four FKs reference `agents.id` with
 * no ON DELETE action — `messages.agent_id`, `channels.created_by`,
 * `files.uploaded_by`, `webhooks.created_by` — so a bare DELETE is refused for
 * any agent that has ever spoken.
 *
 * The NODE-COMPLETED path (`applyReleaseCompletionEffect`) kept the bare
 * DELETE. Because it runs inside the completion's atomic unit, the FK refusal
 * aborts the invocation completion along with it: the invocation is stuck at
 * `dispatched` forever, the seat and the name stay claimed, and the caller sees
 * a plausible-looking receipt. Observed in production on 2026-08-15, where the
 * split was exactly "agent has authored messages / has not" across five agents.
 */
describe('node-completed release preserves attributed history', () => {
  let stack: TestStack;

  beforeEach(() => {
    stack = makeNodeStack();
  });

  afterEach(() => stack.close());

  async function post(token: string, text: string) {
    const res = await stack.app.request('/v1/channels/general/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ text }),
    });
    expect(res.status).toBe(201);
  }

  async function release(
    workspaceKey: string,
    name: string,
    expectedTokenHash?: string,
    reason?: string,
  ) {
    const res = await stack.app.request('/v1/agents/release', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${workspaceKey}` },
      body: JSON.stringify({
        name,
        delete_agent: true,
        expected_token_hash: expectedTokenHash,
        reason,
      }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as { data: { status: string; invocation_id: string } };
  }

  // MUST-FIRE: fails before the fix — the completion aborts on the FK and the
  // agent is never released.
  it('tombstones an agent that has spoken when a NODE completes the release', async () => {
    const ws = await createWorkspace(stack.app, 'node-release-with-history');
    const target = await registerAgent(stack.app, ws.workspaceKey, 'spoke-then-released');
    const sender = await registerAgent(stack.app, ws.workspaceKey, 'release-sender');
    await post(target.token, 'this message must keep its author');
    await post(sender.token, 'this delivery must be settled by guarded release');
    // A LIVE node binding is what routes the release through
    // `completeReleaseNodeInvocation` instead of the local tombstone path.
    const { sock, handle } = await attachDirectNodeSocket(stack, ws.workspaceId, target);

    const { data } = await release(
      ws.workspaceKey,
      target.name,
      await sha256Hex(target.token),
      'release with audit trail',
    );
    expect(data.status).toBe('dispatched');
    const [beforeCompletion] = await stack.runtime.deps.db
      .select({
        status: actionInvocations.status,
        dispatchedNodeId: actionInvocations.dispatchedNodeId,
        dispatchedProvider: actionInvocations.dispatchedProvider,
      })
      .from(actionInvocations)
      .where(eq(actionInvocations.id, data.invocation_id));
    const [beforeBinding] = await stack.runtime.deps.db
      .select({ nodeId: agentNodeBindings.nodeId, status: agentNodeBindings.status })
      .from(agentNodeBindings)
      .where(and(
        eq(agentNodeBindings.workspaceId, ws.workspaceId),
        eq(agentNodeBindings.agentId, target.agentId),
      ));
    expect({ beforeCompletion, beforeBinding }).toMatchObject({
      beforeCompletion: { status: 'dispatched', dispatchedNodeId: beforeBinding.nodeId },
      beforeBinding: { status: 'active' },
    });

    // Drive the node side of the handshake: this is what the broker does.
    await handle.handleMessage(JSON.stringify({
      v: 1,
      type: 'action.result',
      invocation_id: data.invocation_id,
      output: { released: true },
    }));
    expect(sock.ofType('error')).toEqual([]);

    const [invocation] = await stack.runtime.deps.db
      .select({ status: actionInvocations.status })
      .from(actionInvocations)
      .where(eq(actionInvocations.id, data.invocation_id));
    expect(invocation.status).toBe('completed');

    // The name — the scarce resource — must be free for immediate reuse.
    expect(
      await stack.runtime.deps.db
        .select()
        .from(agents)
        .where(and(eq(agents.workspaceId, ws.workspaceId), eq(agents.name, target.name))),
    ).toHaveLength(0);

    // The row survives as a tombstone so history keeps its author.
    const [tombstone] = await stack.runtime.deps.db
      .select({
        name: agents.name,
        status: agents.status,
        tokenHash: agents.tokenHash,
        metadata: agents.metadata,
      })
      .from(agents)
      .where(eq(agents.id, target.agentId));
    expect(tombstone).toMatchObject({
      name: `${target.name}#released-${target.agentId}`,
      status: 'released',
      metadata: {
        release: {
          reason: 'release with audit trail',
          released_at: expect.any(String),
          previous_name: target.name,
        },
      },
    });

    expect(
      await stack.runtime.deps.db
        .select({ status: deliveries.status, error: deliveries.error })
        .from(deliveries)
        .where(eq(deliveries.agentId, target.agentId)),
    ).toEqual([
      expect.objectContaining({
        status: 'dead_lettered',
        error: 'recipient agent released',
      }),
    ]);

    // Attribution intact, and the old credential is dead.
    expect(
      await stack.runtime.deps.db.select().from(messages).where(eq(messages.agentId, target.agentId)),
    ).toHaveLength(1);
    const reuse = await stack.app.request('/v1/channels/general/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${target.token}` },
      body: JSON.stringify({ text: 'should be rejected' }),
    });
    expect(reuse.status).toBeGreaterThanOrEqual(400);

    // And the freed name is genuinely reusable.
    const successor = await registerAgent(stack.app, ws.workspaceKey, target.name);
    expect(successor.agentId).not.toBe(target.agentId);
  });

  // MUST-NOT-FIRE: an agent with no history must release identically, so the
  // fix cannot pass by making the silent case behave differently.
  it('releases an agent that never spoke through the same node-completed path', async () => {
    const ws = await createWorkspace(stack.app, 'node-release-no-history');
    const target = await registerAgent(stack.app, ws.workspaceKey, 'never-spoke');
    const sender = await registerAgent(stack.app, ws.workspaceKey, 'legacy-release-sender');
    await post(sender.token, 'this delivery must be settled by legacy release');
    const { handle } = await attachDirectNodeSocket(stack, ws.workspaceId, target);

    const { data } = await release(ws.workspaceKey, target.name);
    expect(data.status).toBe('dispatched');
    await handle.handleMessage(JSON.stringify({
      v: 1,
      type: 'action.result',
      invocation_id: data.invocation_id,
      output: { released: true },
    }));

    const [invocation] = await stack.runtime.deps.db
      .select({ status: actionInvocations.status })
      .from(actionInvocations)
      .where(eq(actionInvocations.id, data.invocation_id));
    expect(invocation.status).toBe('completed');
    expect(
      await stack.runtime.deps.db
        .select()
        .from(agents)
        .where(and(eq(agents.workspaceId, ws.workspaceId), eq(agents.name, target.name))),
    ).toHaveLength(0);
    expect(
      await stack.runtime.deps.db
        .select({ status: deliveries.status, error: deliveries.error })
        .from(deliveries)
        .where(eq(deliveries.agentId, target.agentId)),
    ).toEqual([
      expect.objectContaining({
        status: 'dead_lettered',
        error: 'recipient agent released',
      }),
    ]);
  });

  it('does not apply a guarded completion to a same-id takeover generation', async () => {
    const ws = await createWorkspace(stack.app, 'node-release-takeover-race');
    const target = await registerAgent(stack.app, ws.workspaceKey, 'release-race-agent');
    const expectedTokenHash = await sha256Hex(target.token);
    const { sock, handle, nodeId } = await attachDirectNodeSocket(stack, ws.workspaceId, target);

    const { data } = await release(ws.workspaceKey, target.name, expectedTokenHash);
    expect(data.status).toBe('dispatched');
    expect(sock.ofType('action.invoke').at(-1)).toMatchObject({
      action: 'release',
      input: {
        name: target.name,
        delete_agent: true,
        expected_token_hash: expectedTokenHash,
      },
    });

    const takeover = await stack.app.request(`/v1/agents/${target.name}/takeover`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ws.workspaceKey}`,
      },
      body: JSON.stringify({
        expected_agent_id: target.agentId,
        actor: 'release-cas-test',
        reason: 'replace after release dispatch',
        session_ref: 'session-replacement',
        node_id: 'node-replacement',
      }),
    });
    expect(takeover.status).toBe(200);
    const [afterTakeover] = await stack.runtime.deps.db
      .select({ tokenHash: agents.tokenHash })
      .from(agents)
      .where(eq(agents.id, target.agentId));

    const result = JSON.stringify({
      v: 1,
      type: 'action.result',
      invocation_id: data.invocation_id,
      output: { released: true },
    });
    // Takeover closed the former holder's socket: its late result is dropped.
    expect(sock.closed).toBe(true);
    await handle.handleMessage(result);
    const [pending] = await stack.runtime.deps.db
      .select({ status: actionInvocations.status })
      .from(actionInvocations)
      .where(eq(actionInvocations.id, data.invocation_id));
    expect(pending.status).toBe('dispatched');

    // The same completion from the new holder's socket meets the generation guard.
    const next = await attachDirectNodeSocket(stack, ws.workspaceId, target);
    await next.handle.handleMessage(result);

    const [invocation] = await stack.runtime.deps.db
      .select({ status: actionInvocations.status, error: actionInvocations.error })
      .from(actionInvocations)
      .where(eq(actionInvocations.id, data.invocation_id));
    expect(invocation).toEqual({ status: 'failed', error: 'agent_release_generation_conflict' });
    const [replacement] = await stack.runtime.deps.db
      .select({ name: agents.name, status: agents.status, tokenHash: agents.tokenHash })
      .from(agents)
      .where(eq(agents.id, target.agentId));
    expect(replacement).toMatchObject({
      name: target.name,
      status: 'active',
      tokenHash: afterTakeover.tokenHash,
    });
    const [node] = await stack.runtime.deps.db
      .select({ activeAgents: nodes.activeAgents })
      .from(nodes)
      .where(eq(nodes.id, nodeId));
    expect(node.activeAgents).toBe(1);
    const [binding] = await stack.runtime.deps.db
      .select({ status: agentNodeBindings.status })
      .from(agentNodeBindings)
      .where(and(
        eq(agentNodeBindings.workspaceId, ws.workspaceId),
        eq(agentNodeBindings.agentId, target.agentId),
        eq(agentNodeBindings.nodeId, nodeId),
      ));
    expect(binding.status).toBe('active');
  });

  it('persists immutable identity mismatch when node completion loses the target row', async () => {
    const ws = await createWorkspace(stack.app, 'node-release-identity-mismatch');
    const target = await registerAgent(stack.app, ws.workspaceKey, 'node-identity-mismatch');
    const { handle } = await attachDirectNodeSocket(stack, ws.workspaceId, target);

    const first = await stack.app.request('/v1/agents/release-exact', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ws.workspaceKey}`,
        'Idempotency-Key': 'node-identity-mismatch',
      },
      body: JSON.stringify({ name: target.name, expected_agent_id: target.agentId, delete_agent: true }),
    });
    expect(first.status).toBe(201);
    const firstBody = await first.json() as { data: { invocation_id: string; status: string } };
    expect(firstBody.data.status).toBe('dispatched');

    stack.runtime.handle.sqlite.pragma('foreign_keys = OFF');
    stack.runtime.handle.sqlite.prepare('UPDATE agents SET id = ? WHERE id = ?')
      .run('node-identity-replaced', target.agentId);
    stack.runtime.handle.sqlite.prepare('UPDATE agent_node_bindings SET agent_id = ? WHERE agent_id = ?')
      .run('node-identity-replaced', target.agentId);
    stack.runtime.handle.sqlite.prepare('UPDATE channel_members SET agent_id = ? WHERE agent_id = ?')
      .run('node-identity-replaced', target.agentId);
    stack.runtime.handle.sqlite.pragma('foreign_keys = ON');

    await handle.handleMessage(JSON.stringify({
      v: 1,
      type: 'action.result',
      invocation_id: firstBody.data.invocation_id,
      output: { released: true },
    }));

    const [invocation] = await stack.runtime.deps.db
      .select({ status: actionInvocations.status, error: actionInvocations.error })
      .from(actionInvocations)
      .where(eq(actionInvocations.id, firstBody.data.invocation_id));
    expect(invocation).toEqual({ status: 'failed', error: 'agent_identity_mismatch' });

    const replay = await stack.app.request('/v1/agents/release-exact', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ws.workspaceKey}`,
        'Idempotency-Key': 'node-identity-mismatch',
      },
      body: JSON.stringify({ name: target.name, expected_agent_id: target.agentId, delete_agent: true }),
    });
    expect(replay.status).toBe(409);
    expect((await replay.json() as { error: { code: string } }).error.code)
      .toBe('agent_identity_mismatch');
    await handle.handleClose();
  });

  it('settles a malformed persisted release generation as a durable conflict', async () => {
    const ws = await createWorkspace(stack.app, 'node-release-corrupt-generation');
    const target = await registerAgent(stack.app, ws.workspaceKey, 'corrupt-release-target');
    const { sock, handle } = await attachDirectNodeSocket(stack, ws.workspaceId, target);
    const { data } = await release(ws.workspaceKey, target.name, await sha256Hex(target.token));
    await stack.runtime.deps.db
      .update(actionInvocations)
      .set({ input: { name: target.name, expected_token_hash: 'corrupt-persisted-hash' } })
      .where(eq(actionInvocations.id, data.invocation_id));

    await handle.handleMessage(JSON.stringify({
      v: 1,
      type: 'action.result',
      invocation_id: data.invocation_id,
      output: { released: true },
    }));

    expect(sock.ofType('error')).toHaveLength(0);
    const [invocation] = await stack.runtime.deps.db
      .select({ status: actionInvocations.status, error: actionInvocations.error })
      .from(actionInvocations)
      .where(eq(actionInvocations.id, data.invocation_id));
    expect(invocation).toEqual({ status: 'failed', error: 'agent_release_generation_conflict' });
    const [preserved] = await stack.runtime.deps.db
      .select({ id: agents.id, name: agents.name, status: agents.status })
      .from(agents)
      .where(eq(agents.id, target.agentId));
    expect(preserved).toMatchObject({ id: target.agentId, name: target.name, status: 'active' });
  });
});
