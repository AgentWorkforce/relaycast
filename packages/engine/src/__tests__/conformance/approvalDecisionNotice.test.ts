import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { agents, pendingEvents } from '../../db/tables.js';
import { APPROVAL_NOTICE_AGENT_NAME } from '../../engine/messageMetadata.js';
import { attachDirectNodeSocket, createWorkspace, deliverFramesOfType, makeNodeStack, registerAgent, type TestStack } from './harness.js';

describe('owner approval decision notices', () => {
  let stack: TestStack;
  const internalSecret = 'test-approval-decision-notice-control-plane';
  beforeEach(() => { stack = makeNodeStack({ internalSecret }); });
  const requestId = 'apq_iosbuild67';

  function send(workspaceId: string, agentId: string, decision = 'approved', token = internalSecret) {
    return stack.app.request(`/internal/workspaces/${workspaceId}/owner-approval-decisions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`, 'content-type': 'application/json',
        'idempotency-key': `owner-approval-decision:${requestId}`,
      },
      body: JSON.stringify({ request_id: requestId, recipient_agent_id: agentId, decision }),
    });
  }

  async function deliveries(token: string) {
    const response = await stack.app.request('/v1/deliveries', { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    return (await response.json()).data;
  }

  it('delivers one ordinary DM to the live original registration through a rename and name reuse', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-notice');
    const requester = await registerAgent(stack.app, workspaceKey, 'codex-relay-app-stand-by');
    // Model a Desktop rename while the approval is still pending.
    await stack.runtime.deps.db.update(agents).set({ name: 'test-flight-agent', canonicalName: 'test-flight-agent' })
      .where(eq(agents.id, requester.agentId));
    const reusedName = await registerAgent(stack.app, workspaceKey, 'codex-relay-app-stand-by');
    const { sock } = await attachDirectNodeSocket(stack, workspaceId, { ...requester, name: 'test-flight-agent' });
    const { sock: otherSocket } = await attachDirectNodeSocket(stack, workspaceId, reusedName);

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
    const webhookEvents = await stack.runtime.deps.db.select().from(pendingEvents)
      .where(eq(pendingEvents.id, first.data.message_id));
    expect(webhookEvents).toEqual([]);
    expect((await send(workspaceId, reusedName.agentId)).status).toBe(409);
    expect((await send(workspaceId, requester.agentId, 'denied')).status).toBe(409);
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
