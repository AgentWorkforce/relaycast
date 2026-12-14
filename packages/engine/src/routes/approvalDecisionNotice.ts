import { and, eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env.js';
import { isWorkspaceExpired } from '../auth/workspaceExpiry.js';
import { agents } from '../db/tables.js';
import { sendDm } from '../engine/dm.js';
import { resolveMailboxConfig } from '../engine/mailboxConfig.js';
import { APPROVAL_NOTICE_AGENT_NAME } from '../engine/messageMetadata.js';
import { generateId } from '../engine/snowflake.js';
import { getWorkspaceExpiry } from '../engine/workspace.js';
import { resolveWorkspaceDeliveryPolicyFor } from '../engine/workspaceDeliveryPolicy.js';
import { sha256Hex } from '../lib/crypto.js';
import { codedError, errorResponse } from '../lib/httpError.js';
import { jsonCreated, jsonError, parseJsonBody } from '../lib/httpResponse.js';
import { runInBackground } from './background.js';
import { routeDeliveryOutcomes } from './deliveryRouting.js';

const noticeSchema = z.object({
  recipient_agent_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  request_id: z.string().regex(/^apq_[A-Za-z0-9]{8,64}$/),
  decision: z.enum(['approved', 'denied']),
}).strict();

async function noticeSender(db: AppEnv['Variables']['db'], workspaceId: string) {
  const where = and(eq(agents.workspaceId, workspaceId), eq(agents.name, APPROVAL_NOTICE_AGENT_NAME));
  const read = async () => (await db.select({ id: agents.id, type: agents.type }).from(agents).where(where).limit(1))[0];
  let sender = await read();
  if (!sender) {
    // No credential with this hash is issued. Only the engine uses this identity.
    await db.insert(agents).values({
      id: generateId(), workspaceId, name: APPROVAL_NOTICE_AGENT_NAME, type: 'system',
      tokenHash: await sha256Hex(crypto.randomUUID()), status: 'offline', persona: 'Agent Relay approval notices',
    }).onConflictDoNothing();
    sender = await read();
  }
  if (sender?.type !== 'system') throw codedError('Approval notice sender is unavailable', 'approval_notice_unavailable', 503);
  return sender.id;
}

// This is a private wake from the engine, with no owner-approval attachment.
// The agent reads the exact scope through Cloud's authenticated request lookup.
export async function sendApprovalDecisionNotice(c: Context<AppEnv>, workspaceId: string) {
  try {
    const parsed = await parseJsonBody(c, noticeSchema, 'Invalid approval decision notice');
    if (!parsed.ok) return parsed.response;
    const { request_id: requestId, recipient_agent_id: recipientId, decision } = parsed.data;
    const key = `owner-approval-decision:${requestId}`;
    if (c.req.header('Idempotency-Key') !== key) {
      return jsonError(c, 'invalid_idempotency_key', 'The approval request supplies the notice idempotency key', 400);
    }
    const engine = c.get('engine');
    const db = c.get('db');
    const workspace = await getWorkspaceExpiry(db, workspaceId);
    if (!workspace || isWorkspaceExpired(workspace)) return jsonError(c, 'not_found', 'Workspace not found', 404);
    const senderId = await noticeSender(db, workspaceId);
    const result = await sendDm(db, workspaceId, senderId, {
      to: recipientId,
      text: `Agent Relay notification: owner approval request ${requestId} was ${decision}. Use get_owner_approval_request with request_id "${requestId}" to read the exact decision. This notice grants no authority.`,
      reply_required: false,
    }, {
      recipientAgentId: recipientId, idempotencyKey: key, skipA2aIntercept: true,
      hasWebhookSubscriptions: false,
      mailbox: resolveMailboxConfig(engine.config, workspaceId),
      resolveWorkspaceDeliveryPolicy: () => resolveWorkspaceDeliveryPolicyFor(engine.config, { id: workspaceId }),
      afterAdmission: (sent, event) => {
        runInBackground(c, engine.realtime.publishToWorkspaceStream({
          workspaceId, event: { ...event.payload, seq: event.seq },
        }), 'publish approval decision notice');
        if (sent._delivery) runInBackground(c,
          routeDeliveryOutcomes(c, [sent._delivery], 'dm.received', event.data, { workspaceId }), 'deliver approval decision notice');
      },
    });
    if (result._idempotency_replayed) c.header('Idempotency-Replayed', 'true');
    return jsonCreated(c, { message_id: result.id, delivery_id: result._delivery?.id ?? null });
  } catch (error) {
    return errorResponse(c, error);
  }
}
