import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import type { Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env.js';
import { isWorkspaceExpired } from '../auth/workspaceExpiry.js';
import { agents, senderIncarnations } from '../db/tables.js';
import { sendDm } from '../engine/dm.js';
import { buildDmReceivedEventData } from '../engine/deliveryWire.js';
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

const APPROVAL_ID = /^apv_[A-Za-z0-9]{8,64}$/;
const ENGINE_NOTICE_PURPOSE = 'owner_approval_decision';
const noticeTimestamp = z.string().datetime({ offset: true });
const noticeDecisions = ['approved', 'denied', 'expired'] as const;
type NoticeDecision = (typeof noticeDecisions)[number];

const noticeSchema = z.object({
  recipient_agent_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  request_id: z.string().regex(/^apq_[A-Za-z0-9]{8,64}$/),
  decision: z.enum(noticeDecisions),
  decided_at: noticeTimestamp.nullable().optional(),
  approval_id: z.string().regex(APPROVAL_ID).optional(),
  approval_expires_at: noticeTimestamp.nullable().optional(),
}).strict();

/** The legacy key is one claim per request. The longer key is one claim per recipient and decision. */
function noticeIdempotencyKey(header: string | undefined, requestId: string, recipientId: string, decision: NoticeDecision): string | null {
  const legacy = `owner-approval-decision:${requestId}`;
  const perRecipient = `owner-approval-decision:${requestId}:${recipientId}:${decision}`;
  return header === legacy || header === perRecipient ? header : null;
}

function noticeText(input: {
  requestId: string;
  decision: NoticeDecision;
  decidedAt?: string | null;
  approvalId?: string;
  approvalExpiresAt?: string | null;
}): string {
  const lookup = `Use get_owner_approval_request with request_id "${input.requestId}" to read the exact decision. This notice grants no authority.`;
  const lead = input.decision === 'expired'
    ? `Agent Relay notification: owner approval request ${input.requestId} expired${input.decidedAt ? ` at ${input.decidedAt}` : ''}.`
    : `Agent Relay notification: owner approval request ${input.requestId} was ${input.decision}.`;
  const details: string[] = [];
  if (input.decidedAt && input.decision !== 'expired') details.push(`Decided at ${input.decidedAt}.`);
  if (input.approvalId && input.decision === 'approved') {
    details.push(input.approvalExpiresAt
      ? `Approval ${input.approvalId} expires at ${input.approvalExpiresAt}.`
      : `Approval ${input.approvalId}.`);
  }
  return [lead, ...details, lookup].join(' ');
}

async function noticeSender(db: AppEnv['Variables']['db'], workspaceId: string) {
  // Match the canonical name, not the stored spelling. A pre-reservation row
  // can be `__Relay_Approval_Notice__` with canonical_name already lowercase,
  // and an exact-name insert then collides forever.
  const where = and(
    eq(agents.workspaceId, workspaceId),
    eq(agents.canonicalName, APPROVAL_NOTICE_AGENT_NAME),
    ne(agents.status, 'released'),
  );
  const read = async () => (await db.select({ id: agents.id }).from(agents).where(where).limit(1))[0];
  let sender = await read();
  if (!sender) {
    // No credential with this hash is issued. Only the engine uses this identity.
    await db.insert(agents).values({
      id: generateId(), workspaceId, name: APPROVAL_NOTICE_AGENT_NAME, canonicalName: APPROVAL_NOTICE_AGENT_NAME,
      type: 'system', tokenHash: await sha256Hex(crypto.randomUUID()), status: 'offline',
      persona: 'Agent Relay approval notices',
      metadata: { system: true, purpose: ENGINE_NOTICE_PURPOSE },
    }).onConflictDoNothing();
    sender = await read();
  }
  if (!sender) throw codedError('Approval notice sender is unavailable', 'approval_notice_unavailable', 503);
  // A row that existed before this name was reserved may be any type and may
  // still hold an issued token, a grace slot, or a live sender incarnation.
  // Reclaim it on every notice. External auth also refuses the name.
  await db.update(agents).set({
    name: APPROVAL_NOTICE_AGENT_NAME,
    canonicalName: APPROVAL_NOTICE_AGENT_NAME,
    type: 'system',
    tokenHash: await sha256Hex(crypto.randomUUID()),
    previousTokenHash: null,
    previousTokenExpiresAt: null,
    metadata: { system: true, purpose: ENGINE_NOTICE_PURPOSE },
  }).where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, sender.id)));
  await db.update(senderIncarnations).set({
    retiredAt: new Date(),
    fence: sql`${senderIncarnations.fence} + 1`,
  }).where(and(
    eq(senderIncarnations.workspaceId, workspaceId),
    eq(senderIncarnations.agentId, sender.id),
    isNull(senderIncarnations.retiredAt),
  ));
  return sender.id;
}

function noticeClaimBody(input: {
  decision: NoticeDecision;
  decidedAt?: string | null;
  approvalId?: string;
  approvalExpiresAt?: string | null;
}): Record<string, unknown> {
  return {
    decision: input.decision,
    decided_at: input.decidedAt ?? null,
    approval_id: input.approvalId ?? null,
    approval_expires_at: input.approvalExpiresAt ?? null,
  };
}

// This is a private wake from the engine, with no owner-approval attachment.
// The agent reads the exact scope through Cloud's authenticated request lookup.
export async function sendApprovalDecisionNotice(c: Context<AppEnv>, workspaceId: string) {
  try {
    const parsed = await parseJsonBody(c, noticeSchema, 'Invalid approval decision notice');
    if (!parsed.ok) return parsed.response;
    const { request_id: requestId, recipient_agent_id: recipientId, decision } = parsed.data;
    const key = noticeIdempotencyKey(c.req.header('Idempotency-Key'), requestId, recipientId, decision);
    if (!key) {
      return jsonError(c, 'invalid_idempotency_key', 'The approval request supplies the notice idempotency key', 400);
    }
    const engine = c.get('engine');
    const db = c.get('db');
    const workspace = await getWorkspaceExpiry(db, workspaceId);
    if (!workspace || isWorkspaceExpired(workspace)) return jsonError(c, 'not_found', 'Workspace not found', 404);
    const senderId = await noticeSender(db, workspaceId);
    const result = await sendDm(db, workspaceId, senderId, {
      to: recipientId,
      text: noticeText({
        requestId, decision, decidedAt: parsed.data.decided_at,
        approvalId: parsed.data.approval_id, approvalExpiresAt: parsed.data.approval_expires_at,
      }),
      reply_required: false,
    }, {
      recipientAgentId: recipientId, idempotencyKey: key, skipA2aIntercept: true, systemNotice: true,
      idempotencyBody: noticeClaimBody({
        decision, decidedAt: parsed.data.decided_at,
        approvalId: parsed.data.approval_id, approvalExpiresAt: parsed.data.approval_expires_at,
      }),
      mailbox: resolveMailboxConfig(engine.config, workspaceId),
      resolveWorkspaceDeliveryPolicy: () => resolveWorkspaceDeliveryPolicyFor(engine.config, { id: workspaceId }),
    });
    if (result._delivery && !result._idempotency_replayed) {
      const eventData = buildDmReceivedEventData(result, { fromName: APPROVAL_NOTICE_AGENT_NAME });
      runInBackground(c, routeDeliveryOutcomes(c, [result._delivery], 'dm.received', eventData, { workspaceId }),
        'deliver approval decision notice');
    }
    if (result._idempotency_replayed) c.header('Idempotency-Replayed', 'true');
    return jsonCreated(c, { message_id: result.id, delivery_id: result._delivery?.id ?? null });
  } catch (error) {
    return errorResponse(c, error);
  }
}
