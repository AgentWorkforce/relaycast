import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agents, directDmIdempotency, messageLogs, pendingEvents, workspaceEvents } from '../../db/tables.js';
import { APPROVAL_NOTICE_AGENT_NAME } from '../../engine/messageMetadata.js';
import { sweepExpiredDeliveries } from '../../routes/deliveryRouting.js';
import { attachDirectNodeSocket, createWorkspace, deliverFramesOfType, FakeSocket, makeNodeStack, registerAgent, type TestStack } from './harness.js';

describe('owner approval decision notices', () => {
  let stack: TestStack;
  const internalSecret = 'test-approval-decision-notice-control-plane';
  beforeEach(() => { stack = makeNodeStack({ internalSecret, mailbox: { depthCap: 1 } }); });
  afterEach(() => stack.close());
  const requestId = 'apq_iosbuild67';

  function send(workspaceId: string, agentId: string, decision = 'approved', token = internalSecret, id = requestId) {
    return stack.app.request(`/internal/workspaces/${workspaceId}/owner-approval-decisions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`, 'content-type': 'application/json',
        'idempotency-key': `owner-approval-decision:${id}`,
      },
      body: JSON.stringify({ request_id: id, recipient_agent_id: agentId, decision }),
    });
  }

  async function deliveries(token: string) {
    const response = await stack.app.request('/v1/deliveries', { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    return (await response.json()).data;
  }

  async function ack(token: string, deliveryId: string) {
    const response = await stack.app.request(`/v1/deliveries/${deliveryId}/ack`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
  }

  it('delivers once to the live registration without emitting workspace frames or cursor rows', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-notice');
    const requester = await registerAgent(stack.app, workspaceKey, 'codex-relay-app-stand-by');
    // Model a Desktop rename while the approval is still pending.
    await stack.runtime.deps.db.update(agents).set({ name: 'test-flight-agent', canonicalName: 'test-flight-agent' })
      .where(eq(agents.id, requester.agentId));
    const reusedName = await registerAgent(stack.app, workspaceKey, 'codex-relay-app-stand-by');
    const { sock } = await attachDirectNodeSocket(stack, workspaceId, { ...requester, name: 'test-flight-agent' });
    const { sock: otherSocket } = await attachDirectNodeSocket(stack, workspaceId, reusedName);
    await stack.settle();
    const workspaceSocket = new FakeSocket();
    stack.runtime.realtime.attachWorkspaceSocket(workspaceId, workspaceSocket);
    const db = stack.runtime.deps.db;
    // Direct-node registration can flush presence after the node attaches.
    const observedEvents = async () => (await db.select().from(workspaceEvents)
      .where(eq(workspaceEvents.workspaceId, workspaceId))).filter((event) => event.type !== 'agent.status.active');
    const before = await observedEvents();

    const results = await Promise.all([send(workspaceId, requester.agentId), send(workspaceId, requester.agentId)]);
    for (const result of results) expect(result.status).toBe(201);
    const [first, second] = await Promise.all(results.map(result => result.json()));
    expect(first).toEqual(second);
    expect(first.data.delivery_id).toEqual(expect.any(String));
    await stack.settle();
    expect(deliverFramesOfType(sock, 'dm.received')).toEqual([
      expect.objectContaining({ agent_id: requester.agentId, delivery_id: first.data.delivery_id, msg_id: first.data.message_id }),
    ]);
    expect(deliverFramesOfType(otherSocket, 'dm.received')).toEqual([]);
    const queued = await deliveries(requester.token);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ id: first.data.delivery_id });
    expect(JSON.stringify(queued[0])).toContain('get_owner_approval_request');
    expect(JSON.stringify(queued[0])).not.toContain('approval_ref');
    expect(await deliveries(reusedName.token)).toEqual([]);
    await ack(requester.token, first.data.delivery_id);
    expect((await stack.app.request(`/v1/messages/${first.data.message_id}/read`, {
      method: 'POST', headers: { authorization: `Bearer ${requester.token}` },
    })).status).toBe(200);
    await stack.settle();
    expect(workspaceSocket.received.filter((event) => event.type !== 'agent.status.active')).toEqual([]);
    expect(await observedEvents()).toEqual(before);
    const webhookEvents = await db.select().from(pendingEvents).where(eq(pendingEvents.workspaceId, workspaceId));
    expect(JSON.stringify(webhookEvents)).not.toContain(first.data.message_id);
    expect(await db.select().from(messageLogs).where(eq(messageLogs.messageId, first.data.message_id))).toEqual([]);
    expect((await send(workspaceId, reusedName.agentId)).status).toBe(409);
    expect((await send(workspaceId, requester.agentId, 'denied')).status).toBe(409);

    const ordinaryDm = await stack.app.request('/v1/dm', {
      method: 'POST', headers: { authorization: `Bearer ${reusedName.token}`, 'content-type': 'application/json', 'idempotency-key': 'ordinary-dm' },
      body: JSON.stringify({ to: 'test-flight-agent', text: 'ordinary DM' }),
    });
    expect(ordinaryDm.status).toBe(201);
    await stack.settle();
    expect(workspaceSocket.ofType('dm.received')).toHaveLength(1);
    expect((await observedEvents()).filter((event) => event.type === 'dm.received')).toHaveLength(1);
  });

  it('replays an offline mailbox receipt after a committed response is lost', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-offline');
    const requester = await registerAgent(stack.app, workspaceKey, 'offline-requester');
    // Commit the first request but discard its HTTP body, as on a lost response.
    expect((await send(workspaceId, requester.agentId)).status).toBe(201);
    await stack.settle();
    const [queued] = await deliveries(requester.token);
    expect(queued).toMatchObject({ status: 'queued' });
    const retry = await send(workspaceId, requester.agentId);
    expect(retry.headers.get('Idempotency-Replayed')).toBe('true');
    expect((await retry.json()).data).toMatchObject({ delivery_id: queued.id });
    expect(await deliveries(requester.token)).toHaveLength(1);
    const claims = await stack.runtime.deps.db.select().from(directDmIdempotency)
      .where(eq(directDmIdempotency.workspaceId, workspaceId));
    expect(claims).toHaveLength(1);
    const workspaceSocket = new FakeSocket();
    stack.runtime.realtime.attachWorkspaceSocket(workspaceId, workspaceSocket);
    const now = new Date(new Date(queued.expires_at).getTime() + 1_000);
    expect(await sweepExpiredDeliveries(stack.runtime.deps, { workspaceId, now })).toBe(1);
    expect(workspaceSocket.received).toEqual([]);
    const eventRows = await stack.runtime.deps.db.select().from(workspaceEvents)
      .where(eq(workspaceEvents.workspaceId, workspaceId));
    expect(eventRows.some((event) => event.type === 'delivery.failed')).toBe(false);
  });

  it('replays a committed depth-cap rejection after mailbox capacity becomes available', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-mailbox-full');
    const requester = await registerAgent(stack.app, workspaceKey, 'busy-requester');
    expect((await send(workspaceId, requester.agentId)).status).toBe(201);
    const nextRequestId = 'apq_nextapproval';
    const rejected = await send(workspaceId, requester.agentId, 'denied', internalSecret, nextRequestId);
    expect(rejected.status).toBe(201);
    const committed = await rejected.json();
    expect(committed.data).toMatchObject({ message_id: expect.any(String), delivery_id: null });
    const [queued] = await deliveries(requester.token);
    await ack(requester.token, queued.id);
    expect(await deliveries(requester.token)).toEqual([]);
    const retry = await send(workspaceId, requester.agentId, 'denied', internalSecret, nextRequestId);
    expect(retry.headers.get('Idempotency-Replayed')).toBe('true');
    expect(await retry.json()).toEqual(committed);
    expect(await deliveries(requester.token)).toEqual([]);
  });

  it('requires control-plane authentication and refuses foreign or released recipients', async () => {
    const workspace = await createWorkspace(stack.app, 'approval-notice-sender');
    const foreign = await createWorkspace(stack.app, 'approval-notice-foreign');
    const localAgent = await registerAgent(stack.app, workspace.workspaceKey, 'local');
    const foreignAgent = await registerAgent(stack.app, foreign.workspaceKey, 'foreign');
    expect((await send(workspace.workspaceId, localAgent.agentId, 'approved', localAgent.token)).status).toBe(401);
    expect((await send(workspace.workspaceId, localAgent.agentId, 'approved', workspace.workspaceKey)).status).toBe(401);
    expect((await send(workspace.workspaceId, foreignAgent.agentId)).status).toBe(404);
    expect(await deliveries(foreignAgent.token)).toEqual([]);
    await stack.runtime.deps.db.update(agents).set({ status: 'released' }).where(eq(agents.id, localAgent.agentId));
    expect((await send(workspace.workspaceId, localAgent.agentId)).status).toBe(404);
    const spoof = await stack.app.request('/v1/agents', {
      method: 'POST', headers: { authorization: `Bearer ${workspace.workspaceKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: APPROVAL_NOTICE_AGENT_NAME }),
    });
    expect(spoof.status).toBe(400);
  });
});
