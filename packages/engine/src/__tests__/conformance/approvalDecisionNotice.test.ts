import { and, eq, isNull } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { issueCredential } from '../../auth/credentials.js';
import { agentNodeBindings, agents, channelMembers, channels, deliveries as deliveryRows, directDmIdempotency, dmConversations, dmParticipants, messageLogs, messages, nodes, pendingEvents, senderIncarnations, workspaceEvents } from '../../db/tables.js';
import { sendDm } from '../../engine/dm.js';
import { readNoticeSender, reclaimNoticeSender } from '../../routes/approvalDecisionNotice.js';
import { APPROVAL_NOTICE_AGENT_NAME, isApprovalDecisionNotice, WEBHOOK_AGENT_NAME } from '../../engine/messageMetadata.js';
import { sha256Hex } from '../../lib/crypto.js';
import { sweepExpiredDeliveries } from '../../routes/deliveryRouting.js';
import { rotateAgentToken } from '../../engine/tokenRotate.js';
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

  function post(workspaceId: string, body: Record<string, unknown>, key: string, token = internalSecret) {
    return stack.app.request(`/internal/workspaces/${workspaceId}/owner-approval-decisions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`, 'content-type': 'application/json',
        'idempotency-key': key,
      },
      body: JSON.stringify(body),
    });
  }

  it('says an expired request expired, including when the legacy key is reused for one recipient', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-expired');
    const requester = await registerAgent(stack.app, workspaceKey, 'expired-requester');
    const decidedAt = '2026-12-17T06:00:00.000Z';
    const response = await post(workspaceId, {
      request_id: requestId, recipient_agent_id: requester.agentId, decision: 'expired', decided_at: decidedAt,
    }, `owner-approval-decision:${requestId}:${requester.agentId}:expired`);
    expect(response.status).toBe(201);
    await stack.settle();
    const [queued] = await deliveries(requester.token);
    const text = JSON.stringify(queued);
    expect(text).toContain(`owner approval request ${requestId} expired at ${decidedAt}.`);
    expect(text).not.toContain('was expired');
    expect(text).toContain('This notice grants no authority.');
    expect(text).not.toContain('apv_');
    await ack(requester.token, queued.id);

    const legacy = await send(workspaceId, requester.agentId, 'expired', internalSecret, 'apq_expiredlegacy');
    expect(legacy.status).toBe(201);
    await stack.settle();
    const [legacyQueued] = await deliveries(requester.token);
    expect(JSON.stringify(legacyQueued)).toContain('owner approval request apq_expiredlegacy expired.');
    expect(JSON.stringify(legacyQueued)).not.toContain('was expired');
  });

  it('delivers a separate notice to each recipient of one approved request', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-subscribers');
    const requester = await registerAgent(stack.app, workspaceKey, 'requester');
    const subscriber = await registerAgent(stack.app, workspaceKey, 'subscriber');
    const decidedAt = '2026-12-17T06:00:00.000Z';
    const expiresAt = '2026-12-17T07:00:00.000Z';
    const approvalId = 'apv_fixture0001';
    const requesterResponse = await send(workspaceId, requester.agentId);
    const subscriberKey = `owner-approval-decision:${requestId}:${subscriber.agentId}:approved`;
    const subscriberBody = {
      request_id: requestId, recipient_agent_id: subscriber.agentId, decision: 'approved',
      decided_at: decidedAt, approval_id: approvalId, approval_expires_at: expiresAt,
    };
    const subscriberResponse = await post(workspaceId, subscriberBody, subscriberKey);
    expect(requesterResponse.status).toBe(201);
    expect(subscriberResponse.status).toBe(201);
    const requesterReceipt = await requesterResponse.json();
    const subscriberReceipt = await subscriberResponse.json();
    expect(subscriberReceipt.data.message_id).not.toBe(requesterReceipt.data.message_id);
    expect(subscriberReceipt.data.delivery_id).toEqual(expect.any(String));
    await stack.settle();
    const [requesterQueued] = await deliveries(requester.token);
    const [subscriberQueued] = await deliveries(subscriber.token);
    const requesterText = JSON.stringify(requesterQueued);
    expect(requesterText).toContain(`owner approval request ${requestId} was approved.`);
    expect(requesterText).not.toContain(approvalId);
    const subscriberText = JSON.stringify(subscriberQueued);
    expect(subscriberText).toContain(`Decided at ${decidedAt}.`);
    expect(subscriberText).toContain(`Approval ${approvalId} expires at ${expiresAt}.`);
    expect(subscriberText).toContain('This notice grants no authority.');
    expect(subscriberText).not.toContain('approval_secret');
    const replay = await post(workspaceId, subscriberBody, subscriberKey);
    expect(replay.headers.get('Idempotency-Replayed')).toBe('true');
    expect((await replay.json()).data).toEqual(subscriberReceipt.data);
    expect(await deliveries(subscriber.token)).toHaveLength(1);
    expect((await post(workspaceId, { ...subscriberBody, approval_expires_at: null }, subscriberKey)).status).toBe(409);
  });

  it('rejects a notice body or idempotency key that is not the decision contract', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-contract');
    const requester = await registerAgent(stack.app, workspaceKey, 'contract-requester');
    const unknown = await post(workspaceId, {
      request_id: requestId, recipient_agent_id: requester.agentId, decision: 'approved', approval_secret: 'nope',
    }, `owner-approval-decision:${requestId}`);
    expect(unknown.status).toBe(400);
    const mismatched = await post(workspaceId, {
      request_id: requestId, recipient_agent_id: requester.agentId, decision: 'approved',
    }, `owner-approval-decision:${requestId}:${requester.agentId}:denied`);
    expect(mismatched.status).toBe(400);
    const missingStatus = await post(workspaceId, {
      request_id: requestId, recipient_agent_id: requester.agentId, decision: 'expired',
    }, `owner-approval-decision:${requestId}:${requester.agentId}`);
    expect(missingStatus.status).toBe(400);
    const expired = await post(workspaceId, {
      request_id: requestId, recipient_agent_id: requester.agentId, decision: 'expired', decided_at: null,
    }, `owner-approval-decision:${requestId}:${requester.agentId}:expired`);
    expect(expired.status).toBe(201);
    await stack.settle();
    const [queued] = await deliveries(requester.token);
    const text = JSON.stringify(queued);
    expect(text).toContain(`owner approval request ${requestId} expired.`);
    expect(text).not.toContain('expired at');
    expect(await deliveries(requester.token)).toHaveLength(1);

    const [sender] = await stack.runtime.deps.db.select({ id: agents.id }).from(agents)
      .where(eq(agents.name, APPROVAL_NOTICE_AGENT_NAME));
    const takeover = await stack.app.request(`/v1/agents/${APPROVAL_NOTICE_AGENT_NAME}/takeover`, {
      method: 'POST',
      headers: { authorization: `Bearer ${workspaceKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        expected_agent_id: sender.id, actor: 'operator-test', reason: 'notice sender is engine-owned',
        session_ref: 'session-test', node_id: 'node-test',
      }),
    });
    expect(takeover.status).toBe(400);
  });

  it('conflicts when the same key is reused with an expiry the DM text does not show', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-fingerprint');
    const requester = await registerAgent(stack.app, workspaceKey, 'fingerprint-requester');
    const key = `owner-approval-decision:${requestId}`;
    const body = {
      request_id: requestId, recipient_agent_id: requester.agentId, decision: 'approved',
      approval_expires_at: '2026-12-17T07:00:00.000Z',
    };
    const first = await post(workspaceId, body, key);
    expect(first.status).toBe(201);
    const receipt = await first.json();
    const replay = await post(workspaceId, body, key);
    expect(replay.headers.get('Idempotency-Replayed')).toBe('true');
    expect(await replay.json()).toEqual(receipt);
    const changed = await post(workspaceId, { ...body, approval_expires_at: '2026-12-17T08:00:00.000Z' }, key);
    expect(changed.status).toBe(409);
    await stack.settle();
    const [queued] = await deliveries(requester.token);
    const text = JSON.stringify(queued);
    expect(text).toContain(`owner approval request ${requestId} was approved.`);
    expect(text).not.toContain('2026-12-17T07:00:00.000Z');
    expect(text).not.toContain('2026-12-17T08:00:00.000Z');
  });

  async function plantReserved(workspaceId: string, workspaceKey: string, name: string, type: 'system' | 'agent', metadata: Record<string, unknown>) {
    const planted = await registerAgent(stack.app, workspaceKey, `plant-${name}-${type}`);
    const db = stack.runtime.deps.db;
    const graceToken = await issueCredential(db, 'agent', workspaceId);
    await db.update(agents).set({
      name, canonicalName: name, type, metadata,
      previousTokenHash: await sha256Hex(graceToken),
      previousTokenExpiresAt: new Date(Date.now() + 60_000),
    }).where(eq(agents.id, planted.agentId));
    await db.insert(senderIncarnations).values({
      id: `si_${planted.agentId}`, workspaceId, agentId: planted.agentId, publicKey: `pk_${planted.agentId}`,
      enrollmentRef: 'enr_planted', enrollmentRevision: '1', logicalRuntimeId: 'runtime_planted',
      issuedAt: new Date(), observedAt: new Date(), validUntil: new Date(Date.now() + 60_000),
    });
    const [row] = await db.select({ tokenHash: agents.tokenHash }).from(agents).where(eq(agents.id, planted.agentId));
    return { ...planted, graceToken, tokenHash: row!.tokenHash };
  }

  async function authed(token: string, path = '/v1/deliveries') {
    return stack.app.request(path, { headers: { authorization: `Bearer ${token}` } });
  }

  it('revokes a pre-sealed notice sender, its grace slot, rotation, and incarnation', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-presealed');
    const recipient = await registerAgent(stack.app, workspaceKey, 'presealed-recipient');
    const planted = await plantReserved(workspaceId, workspaceKey, APPROVAL_NOTICE_AGENT_NAME, 'system', {
      purpose: 'owner_approval_decision',
    });
    expect((await authed(planted.token)).status).toBe(401);
    expect((await authed(planted.graceToken)).status).toBe(401);
    const rotate = await stack.app.request(`/v1/agents/${APPROVAL_NOTICE_AGENT_NAME}/rotate-token`, {
      method: 'POST', headers: { authorization: `Bearer ${planted.token}` },
    });
    expect(rotate.status).toBe(401);
    await expect(rotateAgentToken(stack.runtime.deps.db, workspaceId, APPROVAL_NOTICE_AGENT_NAME)).rejects.toMatchObject({
      code: 'invalid_agent_name', status: 400,
    });
    const webhook = await plantReserved(workspaceId, workspaceKey, WEBHOOK_AGENT_NAME, 'system', {});
    expect((await authed(webhook.token)).status).toBe(401);
    await expect(rotateAgentToken(stack.runtime.deps.db, workspaceId, WEBHOOK_AGENT_NAME)).rejects.toMatchObject({
      code: 'invalid_agent_name', status: 400,
    });

    const notice = await post(workspaceId, {
      request_id: 'apq_presealed1', recipient_agent_id: recipient.agentId, decision: 'expired', decided_at: null,
    }, 'owner-approval-decision:apq_presealed1');
    expect(notice.status).toBe(201);
    const db = stack.runtime.deps.db;
    const [row] = await db.select().from(agents).where(eq(agents.id, planted.agentId));
    expect(row?.type).toBe('system');
    expect(row?.tokenHash).not.toBe(planted.tokenHash);
    expect(row?.previousTokenHash).toBeNull();
    expect(row?.previousTokenExpiresAt).toBeNull();
    const [epoch] = await db.select().from(senderIncarnations).where(eq(senderIncarnations.agentId, planted.agentId));
    expect(epoch?.retiredAt).toBeInstanceOf(Date);
    expect((await authed(planted.token)).status).toBe(401);
    expect((await authed(planted.graceToken)).status).toBe(401);
    const spoof = await stack.app.request('/v1/dm', {
      method: 'POST',
      headers: { authorization: `Bearer ${planted.token}`, 'content-type': 'application/json', 'idempotency-key': 'spoof-notice' },
      body: JSON.stringify({ to: recipient.name, text: 'spoofed approval notice' }),
    });
    expect(spoof.status).toBe(401);
    await sendDm(db, workspaceId, planted.agentId, { to: recipient.name, text: 'direct send is not a notice', reply_required: false });
    const [direct] = await db.select().from(messages).where(eq(messages.body, 'direct send is not a notice'));
    expect(isApprovalDecisionNotice(direct?.metadata)).toBe(false);
  });

  it('reclaims a pre-existing agent row that holds the reserved notice name', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-reclaim');
    const recipient = await registerAgent(stack.app, workspaceKey, 'reclaim-recipient');
    const planted = await plantReserved(workspaceId, workspaceKey, APPROVAL_NOTICE_AGENT_NAME, 'agent', {});
    await stack.runtime.deps.db.update(agents).set({ name: '__Relay_Approval_Notice__' }).where(eq(agents.id, planted.agentId));
    const notice = await post(workspaceId, {
      request_id: 'apq_reclaim001', recipient_agent_id: recipient.agentId, decision: 'denied',
    }, 'owner-approval-decision:apq_reclaim001');
    expect(notice.status).toBe(201);
    const again = await post(workspaceId, {
      request_id: 'apq_reclaim002', recipient_agent_id: recipient.agentId, decision: 'expired', decided_at: null,
    }, 'owner-approval-decision:apq_reclaim002');
    expect(again.status).toBe(201);
    const [row] = await stack.runtime.deps.db.select().from(agents).where(eq(agents.id, planted.agentId));
    expect(row?.name).toBe(APPROVAL_NOTICE_AGENT_NAME);
    expect(row?.canonicalName).toBe(APPROVAL_NOTICE_AGENT_NAME);
    expect(row?.type).toBe('system');
    expect(row?.tokenHash).not.toBe(planted.tokenHash);
    expect(row?.previousTokenHash).toBeNull();
    const [epoch] = await stack.runtime.deps.db.select().from(senderIncarnations).where(eq(senderIncarnations.agentId, planted.agentId));
    expect(epoch?.retiredAt).toBeInstanceOf(Date);
    expect((await authed(planted.token)).status).toBe(401);
    expect((await authed(planted.graceToken)).status).toBe(401);
  });

  it('tombstones a legacy case duplicate and reclaims the exact-name row', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-case-dup');
    const recipient = await registerAgent(stack.app, workspaceKey, 'case-dup-recipient');
    const older = await plantReserved(workspaceId, workspaceKey, APPROVAL_NOTICE_AGENT_NAME, 'agent', {});
    const db = stack.runtime.deps.db;
    const { sock: olderSocket } = await attachDirectNodeSocket(stack, workspaceId, older);
    await db.update(agents).set({ name: '__Relay_Approval_Notice__' }).where(eq(agents.id, older.agentId));
    const newer = await registerAgent(stack.app, workspaceKey, 'newer-notice-squatter');
    await db.update(agents).set({ name: APPROVAL_NOTICE_AGENT_NAME, canonicalName: null }).where(eq(agents.id, newer.agentId));
    await db.insert(senderIncarnations).values({
      id: `si_${newer.agentId}`, workspaceId, agentId: newer.agentId, publicKey: `pk_${newer.agentId}`,
      enrollmentRef: 'enr_newer', enrollmentRevision: '1', logicalRuntimeId: 'runtime_newer',
      issuedAt: new Date(), observedAt: new Date(), validUntil: new Date(Date.now() + 60_000),
    });
    // The duplicate was a real agent, so it may still be a channel member.
    const created = await stack.app.request('/v1/channels', {
      method: 'POST',
      headers: { authorization: `Bearer ${workspaceKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'case-dup-room' }),
    });
    expect(created.status).toBe(201);
    const [room] = await db.select().from(channels).where(and(eq(channels.workspaceId, workspaceId), eq(channels.name, 'case-dup-room')));
    await db.insert(channelMembers).values({ channelId: room!.id, agentId: older.agentId });
    const notice = await post(workspaceId, {
      request_id: 'apq_casedup001', recipient_agent_id: recipient.agentId, decision: 'denied',
    }, 'owner-approval-decision:apq_casedup001');
    expect(notice.status).toBe(201);
    const again = await post(workspaceId, {
      request_id: 'apq_casedup002', recipient_agent_id: recipient.agentId, decision: 'expired', decided_at: null,
    }, 'owner-approval-decision:apq_casedup002');
    expect(again.status).toBe(201);
    const [exact] = await db.select().from(agents).where(eq(agents.id, newer.agentId));
    expect(exact?.name).toBe(APPROVAL_NOTICE_AGENT_NAME);
    expect(exact?.canonicalName).toBe(APPROVAL_NOTICE_AGENT_NAME);
    expect(exact?.type).toBe('system');
    const [duplicate] = await db.select().from(agents).where(eq(agents.id, older.agentId));
    expect(duplicate?.status).toBe('released');
    expect(duplicate?.canonicalName).toBeNull();
    expect(duplicate?.name).toContain('#released-');
    expect(olderSocket.closed).toBe(true);
    expect(duplicate?.previousTokenHash).toBeNull();
    expect(await db.select().from(channelMembers).where(eq(channelMembers.agentId, older.agentId))).toHaveLength(0);
    const epochs = await db.select().from(senderIncarnations).where(eq(senderIncarnations.workspaceId, workspaceId));
    expect(epochs).toHaveLength(2);
    expect(epochs.every((epoch) => epoch.retiredAt instanceof Date)).toBe(true);
    expect((await authed(older.token)).status).toBe(401);
    expect((await authed(newer.token)).status).toBe(401);
  });

  it('keeps the sender in earlier notice conversations across later notices and retries', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-sender-stays');
    const db = stack.runtime.deps.db;
    const first = await registerAgent(stack.app, workspaceKey, 'stays-first');
    const second = await registerAgent(stack.app, workspaceKey, 'stays-second');
    const firstBody = { request_id: 'apq_staysfirst1', recipient_agent_id: first.agentId, decision: 'denied' };
    const original = await post(workspaceId, firstBody, 'owner-approval-decision:apq_staysfirst1');
    expect(original.status).toBe(201);
    expect((await post(workspaceId, {
      request_id: 'apq_stayssecond', recipient_agent_id: second.agentId, decision: 'denied',
    }, 'owner-approval-decision:apq_stayssecond')).status).toBe(201);
    const replay = await post(workspaceId, firstBody, 'owner-approval-decision:apq_staysfirst1');
    expect(replay.headers.get('Idempotency-Replayed')).toBe('true');
    await stack.settle();

    const [sender] = await db.select().from(agents).where(eq(agents.name, APPROVAL_NOTICE_AGENT_NAME));
    const [message] = await db.select().from(messages).where(eq(messages.id, (await original.json()).data.message_id));
    const [conversation] = await db.select().from(dmConversations).where(eq(dmConversations.channelId, message!.channelId));
    const participants = await db.select().from(dmParticipants)
      .where(and(eq(dmParticipants.conversationId, conversation!.id), isNull(dmParticipants.leftAt)));
    expect(participants.map(row => row.agentId).sort()).toEqual([first.agentId, sender!.id].sort());
    const inbox = await stack.app.request('/v1/inbox', { headers: { authorization: `Bearer ${first.token}` } });
    expect(inbox.status).toBe(200);
    expect((await inbox.json()).data.unread_dms).toEqual([
      expect.objectContaining({ conversation_id: conversation!.id, from: APPROVAL_NOTICE_AGENT_NAME }),
    ]);
  });

  it('detaches a reclaimed holder from its node, socket, channels and DMs', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-detach');
    const db = stack.runtime.deps.db;
    const recipient = await registerAgent(stack.app, workspaceKey, 'detach-recipient');
    const peer = await registerAgent(stack.app, workspaceKey, 'detach-peer');
    const holder = await registerAgent(stack.app, workspaceKey, 'detach-holder');
    // Before the name was reserved, the holder was an ordinary agent: hosted on
    // its direct node, in a channel, and in a DM with a peer.
    const { sock, nodeId } = await attachDirectNodeSocket(stack, workspaceId, holder);
    await stack.settle();
    const created = await stack.app.request('/v1/channels', {
      method: 'POST',
      headers: { authorization: `Bearer ${workspaceKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'detach-room' }),
    });
    expect(created.status).toBe(201);
    const joined = await stack.app.request('/v1/channels/detach-room/join', {
      method: 'POST', headers: { authorization: `Bearer ${holder.token}` },
    });
    expect(joined.status).toBeLessThan(300);
    const dm = await stack.app.request('/v1/dm', {
      method: 'POST',
      headers: { authorization: `Bearer ${holder.token}`, 'content-type': 'application/json', 'idempotency-key': 'detach-pre-dm' },
      body: JSON.stringify({ to: peer.name, text: 'before the reservation' }),
    });
    expect(dm.status).toBe(201);
    await db.update(agents).set({ name: APPROVAL_NOTICE_AGENT_NAME, canonicalName: APPROVAL_NOTICE_AGENT_NAME })
      .where(eq(agents.id, holder.agentId));
    const [hosted] = await db.select().from(agents).where(eq(agents.id, holder.agentId));
    expect(hosted?.locationNodeId).toBe(nodeId);
    expect(await db.select().from(channelMembers).where(eq(channelMembers.agentId, holder.agentId))).not.toHaveLength(0);
    await stack.settle();
    const framesBefore = sock.received.length;

    const notice = await post(workspaceId, {
      request_id: 'apq_detach0001', recipient_agent_id: recipient.agentId, decision: 'denied',
    }, 'owner-approval-decision:apq_detach0001');
    expect(notice.status).toBe(201);
    await stack.settle();

    expect(sock.closed).toBe(true);
    const [row] = await db.select().from(agents).where(eq(agents.id, holder.agentId));
    expect(row?.locationNodeId).toBeNull();
    expect(row?.locationType).toBe('self_connected');
    expect(await db.select().from(agentNodeBindings).where(eq(agentNodeBindings.agentId, holder.agentId))).toHaveLength(0);
    expect(await db.select().from(nodes).where(eq(nodes.id, nodeId))).toHaveLength(0);
    expect(await db.select().from(channelMembers).where(eq(channelMembers.agentId, holder.agentId))).toHaveLength(0);
    // Only the notice conversation still has the sender; the pre-reservation DM does not.
    const liveDms = await db.select().from(dmParticipants)
      .where(and(eq(dmParticipants.agentId, holder.agentId), isNull(dmParticipants.leftAt)));
    expect(liveDms).toHaveLength(1);
    const [noticeMessage] = await db.select().from(messages).where(eq(messages.id, (await notice.json()).data.message_id));
    expect(liveDms[0]?.conversationId).toBe((await db.select().from(dmConversations)
      .where(eq(dmConversations.channelId, noticeMessage!.channelId)))[0]?.id);

    // Replies to the notice sender and channel posts reach nothing on the old node.
    for (const [token, key] of [[recipient.token, 'detach-reply'], [peer.token, 'detach-peer-reply']] as const) {
      const reply = await stack.app.request('/v1/dm', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify({ to: APPROVAL_NOTICE_AGENT_NAME, text: 'reply to the notice sender' }),
      });
      expect(reply.status).toBe(201);
    }
    const posted = await stack.app.request('/v1/channels/detach-room/messages', {
      method: 'POST',
      headers: { authorization: `Bearer ${peer.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'channel post after the reclaim' }),
    });
    expect(posted.status).toBe(201);
    await stack.settle();
    expect(sock.received).toHaveLength(framesBefore);
  });

  async function noticeConversationHasSender(messageId: string, senderId: string) {
    const db = stack.runtime.deps.db;
    const [message] = await db.select().from(messages).where(eq(messages.id, messageId));
    const [conversation] = await db.select().from(dmConversations).where(eq(dmConversations.channelId, message!.channelId));
    const live = await db.select().from(dmParticipants).where(and(
      eq(dmParticipants.conversationId, conversation!.id), eq(dmParticipants.agentId, senderId), isNull(dmParticipants.leftAt),
    ));
    return live.length === 1;
  }

  it('fails closed instead of sending an ordinary DM when the notice sender changed', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-fail-closed');
    const recipient = await registerAgent(stack.app, workspaceKey, 'fail-closed-recipient');
    const db = stack.runtime.deps.db;
    expect((await post(workspaceId, {
      request_id: 'apq_failclosed1', recipient_agent_id: recipient.agentId, decision: 'denied',
    }, 'owner-approval-decision:apq_failclosed1')).status).toBe(201);
    const [sender] = await db.select().from(agents).where(eq(agents.name, APPROVAL_NOTICE_AGENT_NAME));
    // The row is renamed between the route resolving it and sendDm reading it,
    // as a concurrent release would do.
    await db.update(agents).set({ name: 'renamed-notice-sender', canonicalName: 'renamed-notice-sender' })
      .where(eq(agents.id, sender!.id));
    const eventsBefore = (await db.select().from(workspaceEvents).where(eq(workspaceEvents.workspaceId, workspaceId))).length;
    await expect(sendDm(db, workspaceId, sender!.id, {
      to: recipient.name, text: 'private approval decision', reply_required: false,
    }, {
      recipientAgentId: recipient.agentId, idempotencyKey: 'owner-approval-decision:apq_failclosed2',
      skipA2aIntercept: true, systemNotice: true,
    })).rejects.toMatchObject({ code: 'approval_notice_unavailable', status: 503 });
    expect(await db.select().from(messages).where(eq(messages.body, 'private approval decision'))).toEqual([]);
    expect(await db.select().from(directDmIdempotency)
      .where(eq(directDmIdempotency.workspaceId, workspaceId))).toHaveLength(1);
    expect(await db.select().from(workspaceEvents).where(eq(workspaceEvents.workspaceId, workspaceId))).toHaveLength(eventsBefore);
  });

  it('refuses workspace edits, deletes and releases of engine-owned sender names', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-route-guard');
    const recipient = await registerAgent(stack.app, workspaceKey, 'route-guard-recipient');
    const db = stack.runtime.deps.db;
    const body = { request_id: 'apq_routeguard1', recipient_agent_id: recipient.agentId, decision: 'denied' };
    const first = await post(workspaceId, body, 'owner-approval-decision:apq_routeguard1');
    expect(first.status).toBe(201);
    const receipt = await first.json();
    const [before] = await db.select().from(agents).where(eq(agents.name, APPROVAL_NOTICE_AGENT_NAME));
    const headers = { authorization: `Bearer ${workspaceKey}`, 'content-type': 'application/json' };
    const refused = async (response: Response) => {
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe('invalid_agent_name');
    };
    for (const name of [APPROVAL_NOTICE_AGENT_NAME, '__Relay_Approval_Notice__', WEBHOOK_AGENT_NAME]) {
      const path = `/v1/agents/${encodeURIComponent(name)}`;
      await refused(await stack.app.request(path, {
        method: 'PATCH', headers, body: JSON.stringify({ metadata: { purpose: 'other' } }),
      }));
      await refused(await stack.app.request(`${path}/legacy-identity`, {
        method: 'PATCH', headers, body: JSON.stringify({ identity_key_hash: 'a'.repeat(64) }),
      }));
      await refused(await stack.app.request(path, { method: 'DELETE', headers }));
      await refused(await stack.app.request('/v1/agents/release', {
        method: 'POST', headers, body: JSON.stringify({ name, delete_agent: true }),
      }));
      await refused(await stack.app.request('/v1/agents/release-exact', {
        method: 'POST', headers: { ...headers, 'idempotency-key': `guard-${name}` },
        body: JSON.stringify({ name, expected_agent_id: before!.id, delete_agent: true }),
      }));
    }
    const [after] = await db.select().from(agents).where(eq(agents.id, before!.id));
    expect(after).toMatchObject({ name: APPROVAL_NOTICE_AGENT_NAME, type: 'system', status: before!.status, metadata: before!.metadata });
    // With the sender id stable, a retry inside the replay window replays the receipt.
    const replay = await post(workspaceId, body, 'owner-approval-decision:apq_routeguard1');
    expect(replay.headers.get('Idempotency-Replayed')).toBe('true');
    expect(await replay.json()).toEqual(receipt);
    expect(await noticeConversationHasSender(receipt.data.message_id, before!.id)).toBe(true);
  });

  it('closes a duplicate holder socket before releasing its row', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-dup-socket');
    const recipient = await registerAgent(stack.app, workspaceKey, 'dup-socket-recipient');
    const db = stack.runtime.deps.db;
    const duplicate = await plantReserved(workspaceId, workspaceKey, APPROVAL_NOTICE_AGENT_NAME, 'agent', {});
    await db.update(agents).set({ name: '__Relay_Approval_Notice__' }).where(eq(agents.id, duplicate.agentId));
    const exact = await registerAgent(stack.app, workspaceKey, 'dup-socket-exact');
    await db.update(agents).set({ name: APPROVAL_NOTICE_AGENT_NAME, canonicalName: null }).where(eq(agents.id, exact.agentId));
    const { sock, nodeId } = await attachDirectNodeSocket(stack, workspaceId, duplicate);
    await stack.settle();
    // Record the row's state at the moment its socket is closed. A close that
    // runs after the release is never retried, because a later notice no
    // longer finds the released row.
    const realtime = stack.runtime.realtime;
    const disconnect = realtime.disconnectNode.bind(realtime);
    const statusAtClose: string[] = [];
    const spy = vi.spyOn(realtime, 'disconnectNode').mockImplementation(async (ws: string, node: string) => {
      if (node === nodeId) {
        const [row] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, duplicate.agentId));
        statusAtClose.push(row!.status);
      }
      return disconnect(ws, node);
    });
    try {
      expect((await post(workspaceId, {
        request_id: 'apq_dupsocket01', recipient_agent_id: recipient.agentId, decision: 'denied',
      }, 'owner-approval-decision:apq_dupsocket01')).status).toBe(201);
    } finally {
      spy.mockRestore();
    }
    expect(statusAtClose).toHaveLength(1);
    expect(statusAtClose[0]).not.toBe('released');
    expect(sock.closed).toBe(true);
    const [released] = await db.select().from(agents).where(eq(agents.id, duplicate.agentId));
    expect(released?.status).toBe('released');
    const [epoch] = await db.select().from(senderIncarnations).where(eq(senderIncarnations.agentId, duplicate.agentId));
    expect(epoch?.retiredAt).toBeInstanceOf(Date);
  });

  it('drops cached channel details that still list the reclaimed holder', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-channel-cache');
    const recipient = await registerAgent(stack.app, workspaceKey, 'channel-cache-recipient');
    const holder = await registerAgent(stack.app, workspaceKey, 'channel-cache-holder');
    const db = stack.runtime.deps.db;
    const headers = { authorization: `Bearer ${workspaceKey}`, 'content-type': 'application/json' };
    expect((await stack.app.request('/v1/channels', {
      method: 'POST', headers, body: JSON.stringify({ name: 'cache-room' }),
    })).status).toBe(201);
    expect((await stack.app.request('/v1/channels/cache-room/join', {
      method: 'POST', headers: { authorization: `Bearer ${holder.token}` },
    })).status).toBeLessThan(300);
    const members = async () => {
      const response = await stack.app.request('/v1/channels/cache-room', { headers });
      expect(response.status).toBe(200);
      return ((await response.json()).data.members as Array<{ agent_id: string }>).map(member => member.agent_id);
    };
    expect(await members()).toContain(holder.agentId);
    await db.update(agents).set({ name: APPROVAL_NOTICE_AGENT_NAME, canonicalName: APPROVAL_NOTICE_AGENT_NAME })
      .where(eq(agents.id, holder.agentId));
    expect((await post(workspaceId, {
      request_id: 'apq_chancache01', recipient_agent_id: recipient.agentId, decision: 'denied',
    }, 'owner-approval-decision:apq_chancache01')).status).toBe(201);
    expect(await members()).not.toContain(holder.agentId);
  });

  it('does not clear a notice conversation when a stale read reclaims after another notice', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-reclaim-race');
    const db = stack.runtime.deps.db;
    const holder = await registerAgent(stack.app, workspaceKey, 'race-holder');
    const recipient = await registerAgent(stack.app, workspaceKey, 'race-recipient');
    await db.update(agents).set({ name: APPROVAL_NOTICE_AGENT_NAME, canonicalName: APPROVAL_NOTICE_AGENT_NAME })
      .where(eq(agents.id, holder.agentId));
    // Request A reads the legacy row. Request B then reclaims it and commits its
    // notice before A runs its reclaim, so A acts on a stale "legacy" read.
    const stale = await readNoticeSender(db, workspaceId);
    expect(stale.sender.id).toBe(holder.agentId);
    const noticeB = await post(workspaceId, {
      request_id: 'apq_reclaimrace1', recipient_agent_id: recipient.agentId, decision: 'denied',
    }, 'owner-approval-decision:apq_reclaimrace1');
    expect(noticeB.status).toBe(201);
    const messageB = (await noticeB.json()).data.message_id;
    expect(await noticeConversationHasSender(messageB, holder.agentId)).toBe(true);
    await reclaimNoticeSender(db, stack.runtime.realtime, workspaceId, stale);
    expect(await noticeConversationHasSender(messageB, holder.agentId)).toBe(true);
  });

  it('dead-letters deliveries still queued for a reclaimed legacy holder', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-dead-letter');
    const db = stack.runtime.deps.db;
    const recipient = await registerAgent(stack.app, workspaceKey, 'dead-letter-recipient');
    const peer = await registerAgent(stack.app, workspaceKey, 'dead-letter-peer');
    const holder = await registerAgent(stack.app, workspaceKey, 'dead-letter-holder');
    expect((await stack.app.request('/v1/dm', {
      method: 'POST',
      headers: { authorization: `Bearer ${peer.token}`, 'content-type': 'application/json', 'idempotency-key': 'dead-letter-dm' },
      body: JSON.stringify({ to: holder.name, text: 'queued for the holder' }),
    })).status).toBe(201);
    await stack.settle();
    const deliveryState = { id: deliveryRows.id, status: deliveryRows.status, retryable: deliveryRows.retryable };
    const queued = await db.select(deliveryState).from(deliveryRows).where(eq(deliveryRows.agentId, holder.agentId));
    expect(queued.map(row => row.status)).toEqual(['queued']);
    await db.update(agents).set({ name: APPROVAL_NOTICE_AGENT_NAME, canonicalName: APPROVAL_NOTICE_AGENT_NAME })
      .where(eq(agents.id, holder.agentId));
    expect((await post(workspaceId, {
      request_id: 'apq_deadletter1', recipient_agent_id: recipient.agentId, decision: 'denied',
    }, 'owner-approval-decision:apq_deadletter1')).status).toBe(201);
    const [settled] = await db.select(deliveryState).from(deliveryRows).where(eq(deliveryRows.id, queued[0]!.id));
    expect(settled).toMatchObject({ status: 'dead_lettered', retryable: false });
  });

  it('refuses a system notice when the sender is no longer the reserved identity', async () => {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'approval-sender-lost');
    const sender = await registerAgent(stack.app, workspaceKey, 'ordinary-sender');
    const recipient = await registerAgent(stack.app, workspaceKey, 'ordinary-recipient');
    await expect(sendDm(stack.runtime.deps.db, workspaceId, sender.agentId, {
      to: recipient.name, text: 'must not publish as an ordinary DM', reply_required: false,
    }, { systemNotice: true, recipientAgentId: recipient.agentId })).rejects.toMatchObject({
      code: 'approval_notice_unavailable', status: 503,
    });
    expect(await stack.runtime.deps.db.select().from(messages).where(eq(messages.body, 'must not publish as an ordinary DM'))).toEqual([]);
  });
});
