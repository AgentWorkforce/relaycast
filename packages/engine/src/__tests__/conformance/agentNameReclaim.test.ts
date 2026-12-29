import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { attachFakeBatch, createWorkspace, FakeSocket, makeNodeStack, type TestStack } from './harness.js';
import { agentNodeBindings, agents, nodes } from '../../db/tables.js';
import { sha256Hex } from '../../lib/crypto.js';
import { conformancePgDb } from './pgMode.js';

/**
 * Registration is create-only. Recovery is a distinct, proof-carrying action:
 * an authenticated node must match both the server-owned origin and immutable
 * agent id. Liveness, status, and possession of a colliding name are not proof.
 */
describe('agent identity recovery across nodes', () => {
  let stack: TestStack;
  beforeEach(() => { stack = makeNodeStack(); });
  afterEach(() => stack.close());

  const db = () => stack.runtime.deps.db;

  async function bringNodeOnline(
    ws: { workspaceKey: string; workspaceId: string },
    nodeId: string,
    name: string,
  ) {
    const enrolled = await stack.app.request('/v1/nodes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({
        node_id: nodeId, name, role: 'broker',
        capabilities: ['spawn:claude'], max_agents: 4, tags: ['test'], version: 'v0',
      }),
    });
    if (enrolled.status !== 201) {
      throw new Error(`node enrollment failed: ${enrolled.status} ${await enrolled.text()}`);
    }
    const sock = new FakeSocket();
    const handle = stack.runtime.realtime.attachNodeSocket(ws.workspaceId, nodeId, sock);
    await handle.handleMessage(JSON.stringify({
      v: 1, id: `node-${nodeId}`, type: 'node.register', name, node_id: nodeId,
      capabilities: [{ name: 'spawn:claude', kind: 'capacity' }],
      max_agents: 4, tags: ['test'], version: 'v1', resume_cursor: null,
    }));
    await handle.handleMessage(JSON.stringify({
      v: 1, id: `heartbeat-${nodeId}`, type: 'node.heartbeat',
      load: 0, active_agents: 0, handlers_live: true,
    }));
    return { sock, handle };
  }

  async function send(
    node: { sock: FakeSocket; handle: { handleMessage(raw: string): Promise<void> } },
    message: Record<string, unknown>,
  ) {
    const id = String(message.id);
    await node.handle.handleMessage(JSON.stringify({ v: 1, ...message }));
    return node.sock.received.findLast((frame) => frame.id === id);
  }

  async function agentRow(workspaceId: string, name: string) {
    const [row] = await db()
      .select({
        id: agents.id,
        tokenHash: agents.tokenHash,
        previousTokenHash: agents.previousTokenHash,
        locationNodeId: agents.locationNodeId,
        status: agents.status,
      })
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.name, name)));
    return row;
  }

  it('refuses a colliding register from every node without mutating the identity', async () => {
    const ws = await createWorkspace(stack.app, 'register-create-only');
    const alpha = await bringNodeOnline(ws, 'node_alpha', 'alpha');
    const beta = await bringNodeOnline(ws, 'node_beta', 'beta');

    const created = await send(alpha, { id: 'create', type: 'agent.register', name: 'contested' });
    expect(created).toMatchObject({ type: 'reply', ok: true });
    const before = await agentRow(ws.workspaceId, 'contested');

    await db().update(agents).set({
      status: 'offline',
      lastSeen: new Date('2000-01-01T00:00:00.000Z'),
    }).where(eq(agents.id, before.id));

    for (const [id, node] of [['same-origin', alpha], ['foreign-origin', beta]] as const) {
      const collision = await send(node, { id, type: 'agent.register', name: 'contested' });
      expect(collision).toMatchObject({ type: 'error', ok: false, code: 'agent_already_exists' });
    }

    const after = await agentRow(ws.workspaceId, 'contested');
    expect(after).toEqual({ ...before, status: 'offline' });
  });

  it('lets only the origin node recover the exact immutable identity', async () => {
    const ws = await createWorkspace(stack.app, 'recover-origin-proof');
    const alpha = await bringNodeOnline(ws, 'node_alpha', 'alpha');
    const beta = await bringNodeOnline(ws, 'node_beta', 'beta');

    await send(alpha, { id: 'create', type: 'agent.register', name: 'restarted' });
    const before = await agentRow(ws.workspaceId, 'restarted');

    const foreign = await send(beta, {
      id: 'foreign', type: 'agent.recover', name: 'restarted', expected_agent_id: before.id,
    });
    expect(foreign).toMatchObject({ type: 'error', ok: false, code: 'agent_recovery_not_authorized' });

    const stale = await send(alpha, {
      id: 'stale', type: 'agent.recover', name: 'restarted', expected_agent_id: 'agent_stale',
    });
    expect(stale).toMatchObject({ type: 'error', ok: false, code: 'agent_recovery_not_authorized' });
    expect(await agentRow(ws.workspaceId, 'restarted')).toEqual(before);

    const recovered = await send(alpha, {
      id: 'recover', type: 'agent.recover', name: 'restarted', expected_agent_id: before.id,
      session_ref: 'session-restarted', resumable: true,
    });
    expect(recovered).toMatchObject({
      type: 'reply', ok: true,
      data: { agent_id: before.id, name: 'restarted' },
    });
    expect((recovered?.data as { token?: string }).token).toMatch(/^at_live_/);

    const after = await agentRow(ws.workspaceId, 'restarted');
    expect(after.id).toBe(before.id);
    expect(after.locationNodeId).toBe('node_alpha');
    expect(after.tokenHash).not.toBe(before.tokenHash);
    expect(after.previousTokenHash).toBe(before.tokenHash);
  });

  it.skipIf(Boolean(conformancePgDb()))('leaves D1 state untouched when the origin node is at capacity', async () => {
    const ws = await createWorkspace(stack.app, 'recover-capacity-d1');
    const alpha = await bringNodeOnline(ws, 'node_alpha', 'alpha');
    await bringNodeOnline(ws, 'node_beta', 'beta');
    await send(alpha, { id: 'create', type: 'agent.register', name: 'capacity-worker' });
    const created = await agentRow(ws.workspaceId, 'capacity-worker');

    await db().update(agentNodeBindings).set({ status: 'inactive' }).where(and(
      eq(agentNodeBindings.agentId, created.id),
      eq(agentNodeBindings.nodeId, 'node_alpha'),
    ));
    await db().insert(agentNodeBindings).values({
      id: 'anb_capacity_d1',
      workspaceId: ws.workspaceId,
      agentId: created.id,
      nodeId: 'node_beta',
      status: 'active',
      sessionRef: 'before-capacity-recovery',
      priority: 0,
    });
    await db().update(agents).set({
      status: 'offline',
      locationNodeId: 'node_beta',
      sessionRef: 'before-capacity-recovery',
    }).where(eq(agents.id, created.id));
    await db().update(nodes).set({ maxAgents: 1, activeAgents: 1 }).where(and(
      eq(nodes.workspaceId, ws.workspaceId),
      eq(nodes.id, 'node_alpha'),
    ));

    const before = await agentRow(ws.workspaceId, 'capacity-worker');
    attachFakeBatch(stack, db());
    const rejected = await send(alpha, {
      id: 'capacity-recover',
      type: 'agent.recover',
      name: 'capacity-worker',
      expected_agent_id: created.id,
    });
    expect(rejected).toMatchObject({
      type: 'error',
      ok: false,
      code: 'node_capacity_exceeded',
    });
    expect(await agentRow(ws.workspaceId, 'capacity-worker')).toEqual(before);
    const bindings = await db()
      .select({ nodeId: agentNodeBindings.nodeId, status: agentNodeBindings.status })
      .from(agentNodeBindings)
      .where(eq(agentNodeBindings.agentId, created.id));
    expect(bindings).toEqual(expect.arrayContaining([
      { nodeId: 'node_alpha', status: 'inactive' },
      { nodeId: 'node_beta', status: 'active' },
    ]));
  });

  it.skipIf(Boolean(conformancePgDb()))('rolls back D1 routing and capacity when a concurrent recovery changes the token', async () => {
    const ws = await createWorkspace(stack.app, 'recover-token-race-d1');
    const alpha = await bringNodeOnline(ws, 'node_alpha', 'alpha');
    await bringNodeOnline(ws, 'node_beta', 'beta');
    await send(alpha, { id: 'create', type: 'agent.register', name: 'race-worker' });
    const created = await agentRow(ws.workspaceId, 'race-worker');
    await db().update(agentNodeBindings).set({ status: 'inactive' }).where(and(
      eq(agentNodeBindings.agentId, created.id), eq(agentNodeBindings.nodeId, 'node_alpha'),
    ));
    await db().insert(agentNodeBindings).values({
      id: 'anb_race_d1', workspaceId: ws.workspaceId, agentId: created.id,
      nodeId: 'node_beta', status: 'active', sessionRef: 'before-race', priority: 0,
    });
    await db().update(agents).set({ locationNodeId: 'node_beta', sessionRef: 'before-race' })
      .where(eq(agents.id, created.id));
    await db().update(nodes).set({ activeAgents: 0 }).where(eq(nodes.id, 'node_alpha'));
    await db().update(nodes).set({ activeAgents: 1 }).where(eq(nodes.id, 'node_beta'));
    const beforeRace = await agentRow(ws.workspaceId, 'race-worker');

    const replacementHash = await sha256Hex('concurrent-http-recovery');
    let raced = false;
    const batches = attachFakeBatch(stack, db(), async () => {
      if (raced) return;
      raced = true;
      await db().update(agents).set({ tokenHash: replacementHash }).where(eq(agents.id, created.id));
    });
    const rejected = await send(alpha, {
      id: 'raced-recover', type: 'agent.recover', name: 'race-worker', expected_agent_id: created.id,
    });
    expect(rejected).toMatchObject({ type: 'error', ok: false, code: 'agent_identity_conflict' });
    expect(batches.some(batch => batch.some(sql => sql.includes('agent_node_bindings'))
      && batch.some(sql => sql.includes('agent_identity_audit')))).toBe(true);
    expect(await agentRow(ws.workspaceId, 'race-worker')).toMatchObject({
      ...beforeRace, tokenHash: replacementHash,
    });
    const bindings = await db().select({ nodeId: agentNodeBindings.nodeId, status: agentNodeBindings.status })
      .from(agentNodeBindings).where(eq(agentNodeBindings.agentId, created.id));
    expect(bindings).toEqual(expect.arrayContaining([
      { nodeId: 'node_alpha', status: 'inactive' },
      { nodeId: 'node_beta', status: 'active' },
    ]));
    const nodeCounts = await db().select({ id: nodes.id, activeAgents: nodes.activeAgents })
      .from(nodes).where(eq(nodes.workspaceId, ws.workspaceId));
    expect(nodeCounts).toEqual(expect.arrayContaining([
      { id: 'node_alpha', activeAgents: 0 }, { id: 'node_beta', activeAgents: 1 },
    ]));

    const recovered = await send(alpha, {
      id: 'retry-recover', type: 'agent.recover', name: 'race-worker', expected_agent_id: created.id,
    });
    expect(recovered).toMatchObject({ type: 'reply', ok: true });
    expect(await agentRow(ws.workspaceId, 'race-worker')).toMatchObject({
      id: created.id, locationNodeId: 'node_alpha', previousTokenHash: replacementHash,
    });
    const countsAfterRetry = await db().select({ id: nodes.id, activeAgents: nodes.activeAgents })
      .from(nodes).where(eq(nodes.workspaceId, ws.workspaceId));
    expect(countsAfterRetry).toEqual(expect.arrayContaining([
      { id: 'node_alpha', activeAgents: 1 }, { id: 'node_beta', activeAgents: 0 },
    ]));
  });
});
