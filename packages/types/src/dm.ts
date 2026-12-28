import { PrivateEvidenceSchema } from './privateEvidence.js';
import { z } from 'zod';
import { SentDeliverySchema } from './delivery.js';
import { AgentTypeSchema } from './agent.js';
import { CoreMessagePayloadSchema, MessageInjectionModeSchema, OwnerApprovalSchema } from './message.js';

export const DmTypeSchema = z.enum(['1:1', 'group']);
export type DmType = z.infer<typeof DmTypeSchema>;

export const DmConversationSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  channel_id: z.string(),
  dm_type: DmTypeSchema,
  name: z.string().nullable(),
  created_at: z.string(),
});
export type DmConversation = z.infer<typeof DmConversationSchema>;

export const DmParticipantSchema = z.object({
  conversation_id: z.string(),
  agent_id: z.string(),
  joined_at: z.string(),
  left_at: z.string().nullable(),
});
export type DmParticipant = z.infer<typeof DmParticipantSchema>;

export const DmInjectionModeSchema = MessageInjectionModeSchema;

/** Exactly one of `to` (agent name) or `address` (`agent@machine`). */
export const SendDmRequestSchema = z.object({
  /** Explicit authenticated sender intent; omission remains unknown. */
  reply_required: z.boolean().optional(),
  to: z.string().optional(),
  address: z.string().optional(),
  /** Immutable recipient identity checked at message admission; requires Idempotency-Key. */
  expected_recipient_id: z.string().optional(),
  text: z.string(),
  attachments: z.array(z.string()).optional(),
  data: z.record(z.string(), z.unknown()).nullable().optional(),
  mode: DmInjectionModeSchema.default('wait'),
  /** The recipient's message this DM answers: must be theirs, in this conversation (else 400). Marks its delivery `replied`. */
  reply_to_message_id: z.string().optional(),
  /** Confirmation budget in ms (0–2000; 1000 recommended): the response parks for the recipient's acceptance. */
  wait_ms: z.number().int().min(0).max(2000).optional(),
  owner_approval: OwnerApprovalSchema.nullable().optional(),
  private_evidence: PrivateEvidenceSchema.optional(),
});
export type SendDmRequest = z.infer<typeof SendDmRequestSchema>;

export const CreateGroupDmRequestSchema = z.object({
  participants: z.array(z.string()),
  name: z.string().optional(),
});
export type CreateGroupDmRequest = z.infer<typeof CreateGroupDmRequestSchema>;

export const DmConversationParticipantSchema = z.object({
  agent_id: z.string(),
  agent_name: z.string(),
});
export type DmConversationParticipant = z.infer<typeof DmConversationParticipantSchema>;

export const DmLastMessageSchema = z.object({
  id: z.string(),
  text: z.string(),
  agent_id: z.string(),
  agent_type: AgentTypeSchema.optional(),
  /** Thread root id when the newest message is a thread reply; null when it is top-level. */
  thread_id: z.string().nullable().optional(),
  /** The message it explicitly answers. */
  reply_to_message_id: z.string().nullable().optional(),
  created_at: z.string(),
});
export type DmLastMessage = z.infer<typeof DmLastMessageSchema>;

export const DmConversationSummarySchema = z.object({
  id: z.string(),
  type: DmTypeSchema,
  name: z.string().nullable(),
  participants: z.array(DmConversationParticipantSchema),
  last_message: DmLastMessageSchema.nullable(),
  unread_count: z.number(),
  created_at: z.string(),
});
export type DmConversationSummary = z.infer<typeof DmConversationSummarySchema>;

export const SendDmResponseSchema = z.object({
  conversation_id: z.string(),
  message: CoreMessagePayloadSchema,
  created_at: z.string(),
  /** The recipient's durable delivery row, or `null` when none was created (for example a replayed A2A acceptance). */
  delivery: SentDeliverySchema.omit({ agent_id: true }).nullable(),
});
export type SendDmResponse = z.infer<typeof SendDmResponseSchema>;

export const CreateGroupDmResponseSchema = z.object({
  id: z.string(),
  channel_id: z.string(),
  dm_type: z.literal('group'),
  name: z.string().nullable(),
  participants: z.array(z.object({ agent_id: z.string() })),
  created_at: z.string(),
});
export type CreateGroupDmResponse = z.infer<typeof CreateGroupDmResponseSchema>;

export const GroupDmMessageResponseSchema = z.object({
  conversation_id: z.string(),
  message: CoreMessagePayloadSchema,
  created_at: z.string(),
});
export type GroupDmMessageResponse = z.infer<typeof GroupDmMessageResponseSchema>;

export const DmMessageSchema = CoreMessagePayloadSchema.extend({
  /** Thread root id when this DM is a thread reply (`POST /v1/messages/{id}/replies`); null on top-level DMs. */
  thread_id: z.string().nullable().optional(),
  /** Number of thread replies under this message (0 unless it is a thread root). */
  reply_count: z.number().optional(),
  /** `created_at` of the newest thread reply under this message; null when it has none. */
  last_reply_at: z.string().nullable().optional(),
  /** Thread replies by others after the caller's thread cursor; all of them when `last_read_reply_id` is null. */
  unread_reply_count: z.number().optional(),
  /** The caller's cursor in this thread; null until `POST /v1/dm/{conversation_id}/threads/{thread_id}/read`. */
  last_read_reply_id: z.string().nullable().optional(),
  created_at: z.string(),
});
export type DmMessage = z.infer<typeof DmMessageSchema>;

export const MarkDmThreadReadRequestSchema = z.object({
  /** The newest reply read; must be a reply in the thread. */
  message_id: z.string(),
});
export type MarkDmThreadReadRequest = z.infer<typeof MarkDmThreadReadRequestSchema>;

export const DmThreadReadStateSchema = z.object({
  conversation_id: z.string(),
  thread_id: z.string(),
  reply_count: z.number(),
  last_reply_at: z.string().nullable(),
  /** Thread replies by others after the caller's thread cursor; all of them when `last_read_reply_id` is null. */
  unread_reply_count: z.number(),
  /** The caller's cursor in this thread; null until `POST /v1/dm/{conversation_id}/threads/{thread_id}/read`. */
  last_read_reply_id: z.string().nullable(),
});
export type DmThreadReadState = z.infer<typeof DmThreadReadStateSchema>;

export const GroupDmParticipantResponseSchema = z.object({
  conversation_id: z.string(),
  agent: z.string(),
  already_member: z.boolean(),
});
export type GroupDmParticipantResponse = z.infer<typeof GroupDmParticipantResponseSchema>;
