import { Hono } from 'hono';
import { z } from 'zod';
import { and, eq, isNotNull } from 'drizzle-orm';
import type { AppEnv } from '../env.js';
import { requireAgentToken, requireWorkspaceRead } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { jsonError, jsonNotFound, jsonOk, parseJsonBody } from '../lib/httpResponse.js';
import { errorResponse } from '../lib/httpError.js';
import { sha256Hex } from '../lib/crypto.js';
import { agents, directDmIdempotency, messages } from '../db/tables.js';
import { committedSenderRead, completeSenderEnrollment, createSenderChallenge, senderEpoch, senderOutcome } from '../engine/senderIncarnation.js';
import { senderEnrollmentProofSchema, senderEnrollmentSchema, senderHash, senderId } from '../engine/senderProtocol.js';
import { getMessageObserverResource, observerAllowsMessageResource } from '../engine/observerToken.js';

export const senderIncarnationRoutes = new Hono<AppEnv>();
senderIncarnationRoutes.post('/agent/sender-incarnation/challenge', requireAgentToken, rateLimit, async (c) => {
  try {
    const parsed = await parseJsonBody(c, senderEnrollmentSchema, 'invalid sender enrollment');
    if (!parsed.ok) return parsed.response;
    return jsonOk(c, await createSenderChallenge(c.get('db'), c.get('engine').config.senderIncarnations, c.get('workspace').id, c.get('agent')!.id, parsed.data));
  } catch (error) { return errorResponse(c, error); }
});
senderIncarnationRoutes.post('/agent/sender-incarnation/enroll', requireAgentToken, rateLimit, async (c) => {
  try {
    const parsed = await parseJsonBody(c, senderEnrollmentProofSchema, 'invalid sender enrollment proof');
    if (!parsed.ok) return parsed.response;
    return jsonOk(c, await completeSenderEnrollment(c.get('db'), c.get('engine').config.senderIncarnations, c.get('workspace').id, c.get('agent')!.id, parsed.data));
  } catch (error) { return errorResponse(c, error); }
});
senderIncarnationRoutes.get('/agent/sender-incarnations/:id', requireAgentToken, rateLimit, async (c) => {
  try {
    const row = await senderEpoch(c.get('db'), c.get('workspace').id, c.get('agent')!.id, c.req.param('id'));
    return jsonOk(c, { id: row.id, workspace_id: row.workspaceId, agent_id: row.agentId, approved_enrollment_ref: row.enrollmentRef, runtime_public_key: row.publicKey, issued_at: row.issuedAt.toISOString(), retired_at: row.retiredAt?.toISOString() ?? null });
  } catch (error) { return errorResponse(c, error); }
});
senderIncarnationRoutes.post('/agent/sender-incarnation/outcome', requireAgentToken, rateLimit, async (c) => {
  try {
    const parsed = await parseJsonBody(c, z.object({ request_key: senderId, incarnation_id: senderId, original_proof_sha256: senderHash }).strict(), 'invalid original outcome lookup');
    if (!parsed.ok) return parsed.response;
    return jsonOk(c, await senderOutcome(c.get('db'), c.get('workspace').id, c.get('agent')!.id, parsed.data.request_key, parsed.data.incarnation_id, parsed.data.original_proof_sha256));
  } catch (error) { return errorResponse(c, error); }
});
senderIncarnationRoutes.get('/messages/:id/sender-incarnation', requireWorkspaceRead('credential-intake:read', { allowAgent: false, allowNode: false }), rateLimit, async (c) => {
  try {
    // Workspace administrators do not implicitly gain this purpose-specific read.
    const observer = c.get('observerToken');
    if (!observer) return jsonError(c, 'forbidden', 'Purpose-scoped observer required', 403);
    return await committedSenderRead(c.get('db'), async (db) => {
    const workspaceId = c.get('workspace').id, id = c.req.param('id');
    const resource = await getMessageObserverResource(db, workspaceId, id);
    if (!resource || !resource.conversation_id || !observerAllowsMessageResource(observer, resource)) return jsonNotFound(c, 'message_not_found', 'Message not found');
    const [claim] = await db.select().from(directDmIdempotency).where(and(eq(directDmIdempotency.workspaceId, workspaceId), eq(directDmIdempotency.messageId, id), isNotNull(directDmIdempotency.senderBinding)));
    if (!claim?.senderBinding) return jsonOk(c, { status: 'unknown' });
    const binding = claim.senderBinding;
    if (typeof binding.registration_epoch !== 'string') return jsonOk(c, { status: 'unknown' });
    const localObservedAt = new Date().toISOString();
    const epoch = await senderEpoch(db, workspaceId, resource.agent_id, binding.registration_epoch);
    const [message] = await db.select({ body: messages.body }).from(messages).where(and(eq(messages.id, id), eq(messages.workspaceId, workspaceId)));
    const [actor] = await db.select({ status: agents.status }).from(agents).where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, resource.agent_id)));
    if (!message) return jsonNotFound(c, 'message_not_found', 'Message not found');
    const currentTextHash = await sha256Hex(message.body);
    return jsonOk(c, {
      status: 'bound', purpose: 'op-credential-intake.v3', message_id: id, workspace_id: workspaceId, agent_id: resource.agent_id,
      registration_epoch: binding.registration_epoch, approved_enrollment_ref: binding.approved_enrollment_ref, logical_runtime_id: binding.logical_runtime_id,
      accepted_at: binding.accepted_at, original_proof_sha256: binding.original_proof_sha256, accepted_request_sha256: binding.accepted_request_sha256,
      content: { accepted_text_sha256: binding.accepted_text_sha256, current_text_sha256: currentTextHash, unchanged: binding.accepted_text_sha256 === currentTextHash && binding.agent_id === resource.agent_id && binding.workspace_id === workspaceId },
      current: { local_observed_at: localObservedAt, local_epoch_active: !epoch.retiredAt && Boolean(actor && actor.status !== 'released'), retired_at: epoch.retiredAt?.toISOString() ?? null, enrollment_revision: epoch.enrollmentRevision, observed_at: epoch.observedAt.toISOString(), valid_until: epoch.validUntil.toISOString() },
    });
    });
  } catch (error) { return errorResponse(c, error); }
});
