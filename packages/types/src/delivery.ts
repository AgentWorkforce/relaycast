import { z } from 'zod';
import { FileAttachmentSchema } from './file.js';

// Durable delivery status lifecycle:
//   queued    -> durable row accepted, not yet sent to the current location
//   delivered -> sent to the current location, awaiting cumulative ack
//   acked     -> recipient location acknowledged through the seq cursor
//
// Failed/dead-lettered rows are terminal failure states used for explicit
// failure reports and TTL expiry respectively.
export const DeliveryStatusSchema = z.enum(['queued', 'delivered', 'acked', 'failed', 'dead_lettered']);
export type DeliveryStatus = z.infer<typeof DeliveryStatusSchema>;

// The sender-facing delivery state, derived from the stored row (the raw
// `status` is kept beside it for compatibility):
//   failed    -> status failed / dead_lettered (`error` says why)
//   replied   -> the recipient sent a DM back in the conversation (`replied_at`)
//   consumed  -> the recipient acked (status acked)
//   delivered -> the receiving software accepted it (`accepted_at`: the
//                `delivery.accepted` frame or an http_push 2xx). A host-side
//                socket write (raw status `delivered`, `delivered_at`) is NOT
//                enough: it proves nothing about the client, so it stays
//   queued    -> the row exists and delivery continues
export const DeliveryStateSchema = z.enum(['queued', 'delivered', 'consumed', 'replied', 'failed']);
export type DeliveryState = z.infer<typeof DeliveryStateSchema>;

// The message payload carried alongside a queued delivery item so an offline
// consumer can recover what it missed without a second round-trip.
export const DeliveryMessageSchema = z.object({
  /** Only present after explicit recipient transport negotiation. */
  reply_required: z.boolean().optional(),
  id: z.string(),
  channel_id: z.string(),
  agent_id: z.string().nullable(),
  agent_name: z.string().nullable(),
  /** Sender's `agent@machine` address at send time when the server recorded one, on direct messages and thread replies. Omitted when the sender has no location node. */
  agent_address: z.string().optional(),
  text: z.string(),
  thread_id: z.string().nullable(),
  created_at: z.string(),
  /** Stored files attached to the message; `GET /v1/files/{file_id}` returns a `download_url` for the bytes. */
  attachments: z.array(FileAttachmentSchema).optional(),
  /** `true` when the sender attached an owner approval; ask Cloud to attest it. Never the approval itself. */
  has_owner_approval: z.literal(true).optional(),
});
export type DeliveryMessage = z.infer<typeof DeliveryMessageSchema>;

export const DeliverySchema = z.object({
  id: z.string(),
  message_id: z.string(),
  channel_id: z.string(),
  agent_id: z.string(),
  status: DeliveryStatusSchema,
  seq: z.number(),
  location_type: z.string(),
  location_node_id: z.string().nullable(),
  route_node_id: z.string().nullable(),
  route_node_kind: z.string().nullable(),
  route_node_role: z.string().nullable(),
  delivery_adapter: z.string().nullable(),
  dispatch_attempts: z.number(),
  next_attempt_at: z.string().nullable(),
  last_dispatch_error: z.string().nullable(),
  mode: z.string(),
  reason: z.string().nullable(),
  priority: z.string(),
  retryable: z.boolean().nullable(),
  error: z.string().nullable(),
  available_at: z.string().nullable(),
  deadline: z.string().nullable(),
  expires_at: z.string().nullable(),
  delivered_at: z.string().nullable(),
  acked_at: z.string().nullable(),
  dead_lettered_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string().nullable(),
});
export type Delivery = z.infer<typeof DeliverySchema>;

// A queued delivery item: the delivery record plus the message it carries.
export const DeliveryItemSchema = DeliverySchema.extend({
  message: DeliveryMessageSchema.nullable(),
});
export type DeliveryItem = z.infer<typeof DeliveryItemSchema>;

export const ListDeliveriesQuerySchema = z.object({
  include_reply_intent: z.preprocess(value => value === 'true' ? true : value === 'false' ? false : value, z.boolean()).optional(),
  status: DeliveryStatusSchema.optional(),
  // Coerce so the same schema validates both typed callers and raw HTTP query strings.
  limit: z.coerce.number().int().positive().max(200).optional(),
  /** Exclusive per-recipient sequence cursor; zero starts an ordered scan. */
  after_seq: z.preprocess(
    value => typeof value === 'string' && value.trim() === '' ? Number.NaN : value,
    z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  ).optional(),
  // Long-poll: milliseconds to hold an empty answer open until a delivery arrives.
  // A blank value is rejected rather than coerced to 0.
  wait: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? Number.NaN : value),
    z.coerce.number().int().min(0).max(25_000),
  ).optional(),
});
export type ListDeliveriesQuery = z.infer<typeof ListDeliveriesQuerySchema>;

export const FailDeliveryRequestSchema = z.object({
  error: z.string().optional(),
  retryable: z.boolean().optional(),
});
export type FailDeliveryRequest = z.infer<typeof FailDeliveryRequestSchema>;

export const DeferDeliveryRequestSchema = z.object({
  available_at: z.iso.datetime(),
  reason: z.string().optional(),
});
export type DeferDeliveryRequest = z.infer<typeof DeferDeliveryRequestSchema>;

export const DELIVERY_SETTLEMENT_CAPABILITY = 'delivery.settle_without_read.v1';
export const DeliveryCapabilitiesSchema = z.object({ capabilities: z.array(z.string()) });
export type DeliveryCapabilities = z.infer<typeof DeliveryCapabilitiesSchema>;

const evidenceId = z.string().min(1).refine((id) => new TextEncoder().encode(id).length <= 256);
const evidenceFields = {
  message_id: evidenceId,
  evidence_id: evidenceId,
  adapter: evidenceId,
  session_id: evidenceId,
  turn_id: evidenceId.nullable(),
  source_at: z.iso.datetime().nullable(),
  source_authority: evidenceId.nullable(),
  observed_at: z.iso.datetime(),
};
const settlementEvidence = z.strictObject({
  ...evidenceFields,
  kind: z.literal('native_accepted'),
});
const consumeEvidence = z.strictObject({
  ...evidenceFields,
  kind: z.literal('explicit_consume'),
  consume_turn_id: evidenceId.optional(),
});
function hasConsistentSource(evidence: { source_at: string | null; source_authority: string | null }) {
  return (evidence.source_at === null) === (evidence.source_authority === null);
}
export const DeliverySettlementRequestSchema = settlementEvidence.refine(hasConsistentSource);
export const DeliveryConsumeRequestSchema = consumeEvidence.refine(hasConsistentSource);
export type DeliveryEvidenceRequest = z.infer<typeof DeliverySettlementRequestSchema>
  | z.infer<typeof DeliveryConsumeRequestSchema>;

const recordedEvidenceFields = {
  delivery_id: evidenceId,
  recipient_agent_id: evidenceId,
  recorded_at: z.iso.datetime(),
};
export const RecordedDeliveryEvidenceSchema = z.discriminatedUnion('kind', [
  settlementEvidence.extend(recordedEvidenceFields),
  consumeEvidence.extend(recordedEvidenceFields),
]).refine(hasConsistentSource);
export type RecordedDeliveryEvidence = z.infer<typeof RecordedDeliveryEvidenceSchema>;
/** Recorded evidence of an explicit consume alone; native acceptance is not one. */
export const RecordedExplicitConsumeSchema = consumeEvidence.extend(recordedEvidenceFields).refine(hasConsistentSource);
export type RecordedExplicitConsume = z.infer<typeof RecordedExplicitConsumeSchema>;

// A delivery row as reported to the sender in a send response: enough to
// correlate later `delivery.*` events and `GET /v1/messages/:id/deliveries`.
export const SentDeliverySchema = z.object({
  id: z.string(),
  agent_id: z.string(),
  status: DeliveryStatusSchema,
  /** Derived sender-facing state; `queued` at send time unless the send waited (`wait_ms`). `delivered` means the receiving software accepted it. */
  state: DeliveryStateSchema,
  /** When the receiving software accepted the row (`delivery.accepted`); `null` until then. */
  accepted_at: z.string().nullable(),
  /** When the recipient's explicit answer was recorded against the delivered row (a reply sent while the row was still queued is recorded when the row is delivered); `null` until then. */
  replied_at: z.string().nullable(),
  /** The recipient's reply once `replied_at` is set. */
  reply_message_id: z.string().nullable(),
  /** Failure reason once `state` is `failed`. */
  error: z.string().nullable(),
  expires_at: z.string().nullable(),
  /** `explicit_consume.recorded_at`, else `null` (a legacy ack or read does not set it here); present only with `explicit_consume`. */
  read_at: z.string().nullable().optional(),
  /**
   * Set when the send waited (`wait_ms`) and read this row before answering: the recorded explicit consume,
   * or `null` when none was recorded yet. Omitted when the row was not read (no wait, a replay, a host that
   * cannot park). `GET /v1/messages/:id/deliveries` has the later state.
   */
  explicit_consume: RecordedExplicitConsumeSchema.nullable().optional(),
});
export type SentDelivery = z.infer<typeof SentDeliverySchema>;

// One recipient's delivery and read state for a message, as the sender sees it
// through `GET /v1/messages/:id/deliveries`.
export const MessageDeliveryReceiptSchema = z.object({
  id: z.string(),
  agent_id: z.string(),
  agent_name: z.string(),
  status: DeliveryStatusSchema,
  /** Derived sender-facing state (see `DeliveryStateSchema`). */
  state: DeliveryStateSchema,
  created_at: z.string(),
  delivered_at: z.string().nullable(),
  /** When the receiving software accepted the row (`delivery.accepted`, or an `http_push` 2xx). */
  accepted_at: z.string().nullable(),
  acked_at: z.string().nullable(),
  /** When the recipient's explicit answer was recorded against the delivered row (a reply sent while the row was still queued is recorded when the row is delivered); `null` until then (DMs only). */
  replied_at: z.string().nullable(),
  /** The recipient's reply message once `replied_at` is set. */
  reply_message_id: z.string().nullable(),
  dead_lettered_at: z.string().nullable(),
  error: z.string().nullable(),
  /**
   * `explicit_consume.recorded_at` once an explicit consume is recorded; otherwise when the recipient
   * marked the message read (or acked it, which also reads it). `null` until either. Only a non-null
   * `explicit_consume` attests runtime consumption; `read_at` alone does not.
   */
  read_at: z.string().nullable(),
  settlement: RecordedDeliveryEvidenceSchema.nullable().optional(),
  explicit_consume: RecordedDeliveryEvidenceSchema.nullable().optional(),
});
export type MessageDeliveryReceipt = z.infer<typeof MessageDeliveryReceiptSchema>;

export const MessageDeliveriesResponseSchema = z.object({
  message_id: z.string(),
  deliveries: z.array(MessageDeliveryReceiptSchema),
});
export type MessageDeliveriesResponse = z.infer<typeof MessageDeliveriesResponseSchema>;
