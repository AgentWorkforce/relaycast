import type { Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env.js';
import { errorResponse } from '../lib/httpError.js';
import { jsonError, parseJsonBody } from '../lib/httpResponse.js';
import { deliverPrivateNotice, LEGACY_APPROVAL_SENDER } from './privateNotice.js';

// Keep the original test surface and the wire-compatible v1 adapter.
export { readNoticeSender, reclaimNoticeSender } from './privateNotice.js';

const APPROVAL_ID = /^apv_[A-Za-z0-9]{8,64}$/;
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
    return await deliverPrivateNotice(c, workspaceId, {
      sender: LEGACY_APPROVAL_SENDER, recipientId, key,
      text: noticeText({
        requestId, decision, decidedAt: parsed.data.decided_at,
        approvalId: parsed.data.approval_id, approvalExpiresAt: parsed.data.approval_expires_at,
      }),
      idempotencyBody: noticeClaimBody({
        decision, decidedAt: parsed.data.decided_at,
        approvalId: parsed.data.approval_id, approvalExpiresAt: parsed.data.approval_expires_at,
      }),
    });
  } catch (error) {
    return errorResponse(c, error);
  }
}
