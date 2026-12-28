import { z } from 'zod';

export const SubscribableEventTypeSchema = z.enum([
  'message.created',
  'message.updated',
  'thread.reply',
  'message.reacted',
  'agent.status.changed',
  'agent.status.idle',
  'agent.status.active',
  'agent.status.blocked',
  'agent.status.waiting',
  'agent.status.offline',
  'agent.exited',
  'node.status.online',
  'node.status.offline',
  'channel.created',
  'channel.updated',
  'channel.archived',
  'member.joined',
  'member.left',
  'dm.received',
  'group_dm.received',
  'message.read',
  'file.uploaded',
  'webhook.received',
  'delivery.accepted',
  'delivery.delivered',
  'delivery.acked',
  'delivery.replied',
  'delivery.deferred',
  'delivery.failed',
  'action.invoked',
  'action.completed',
  'action.failed',
  'action.denied',
]);
export type SubscribableEventType = z.infer<typeof SubscribableEventTypeSchema>;

export const SubscriptionFilterSchema = z.object({
  channel: z.string().optional(),
  mentions: z.string().optional(),
  /** Matches message events with a recipient whose agent name or id is listed. */
  recipients: z.array(z.string().min(1)).min(1).max(500).optional(),
});
export type SubscriptionFilter = z.infer<typeof SubscriptionFilterSchema>;

const HeaderNameSchema = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/);
const HeaderValueSchema = z.string().refine((value) => !/[\r\n]/.test(value), 'header values cannot contain CR/LF');
const SubscriptionHeadersSchema = z.record(HeaderNameSchema, HeaderValueSchema);
export const SubscriptionSignatureSchemeSchema = z.enum(['legacy', 'standard-webhooks']);
export type SubscriptionSignatureScheme = z.infer<typeof SubscriptionSignatureSchemeSchema>;

export const SubscriptionPayloadModeSchema = z.enum(['full', 'signal']);
export type SubscriptionPayloadMode = z.infer<typeof SubscriptionPayloadModeSchema>;

/** A wake-up hint. Never advance a consumer's durable cursor from this value. */
export const WebhookSignalSchema = z.union([
  z.object({ type: z.literal('event.available') }).strict(),
  z.object({ type: z.literal('inbox.changed'), sequence: z.number().int().nonnegative().optional() }).strict(),
]);
export type WebhookSignal = z.infer<typeof WebhookSignalSchema>;

export const EventSubscriptionSchema = z.object({
  id: z.string(),
  events: z.array(z.string()).min(1),
  filter: SubscriptionFilterSchema.nullable(),
  url: z.string(),
  headers: SubscriptionHeadersSchema.nullable().optional(),
  payload_mode: SubscriptionPayloadModeSchema.default('full'),
  signature_scheme: SubscriptionSignatureSchemeSchema,
  is_active: z.boolean(),
  created_at: z.string(),
});
export type EventSubscription = z.infer<typeof EventSubscriptionSchema>;

export const CreateSubscriptionRequestSchema = z.strictObject({
  events: z.array(z.string()).min(1),
  filter: SubscriptionFilterSchema.nullable().optional(),
  url: z.string().min(1),
  headers: SubscriptionHeadersSchema.optional(),
  secret: z.string().nullable().optional(),
  payload_mode: SubscriptionPayloadModeSchema.optional(),
  signature_scheme: SubscriptionSignatureSchemeSchema.optional(),
});
export type CreateSubscriptionRequest = z.infer<typeof CreateSubscriptionRequestSchema>;

/**
 * Partial update, validated by the engine with this schema; `filter: null`
 * clears the filter and `headers: null` the headers. At least one field is
 * required. `events` takes any event name, including `'*'`. Changing `url` on a
 * subscription with stored headers also needs `headers` (400
 * `subscription_headers_required` otherwise).
 */
export const UpdateSubscriptionRequestSchema = z.strictObject({
  events: z.array(z.string()).min(1).optional(),
  filter: SubscriptionFilterSchema.nullable().optional(),
  url: z.string().min(1).optional(),
  headers: SubscriptionHeadersSchema.nullable().optional(),
  secret: z.string().nullable().optional(),
  payload_mode: SubscriptionPayloadModeSchema.optional(),
  signature_scheme: SubscriptionSignatureSchemeSchema.optional(),
  is_active: z.boolean().optional(),
}).refine((value) => Object.keys(value).length > 0, 'at least one field is required');
export type UpdateSubscriptionRequest = z.infer<typeof UpdateSubscriptionRequestSchema>;

/** One `data.recipients` entry on message webhook payloads (webhooks only). */
export const WebhookRecipientSchema = z.object({
  agent_id: z.string(),
  agent_name: z.string(),
  delivery_id: z.string().optional(),
  seq: z.number().int().optional(),
});
export type WebhookRecipient = z.infer<typeof WebhookRecipientSchema>;

export const CreateSubscriptionResponseSchema = EventSubscriptionSchema;
export type CreateSubscriptionResponse = z.infer<typeof CreateSubscriptionResponseSchema>;

export const WebhookDeliveryStatusSchema = z.enum(['pending', 'succeeded', 'failed', 'dead_letter']);
export type WebhookDeliveryStatus = z.infer<typeof WebhookDeliveryStatusSchema>;

export const WebhookDeliverySchema = z.object({
  timing: z.object({
    started_at: z.string().nullable(),
    accepted_at: z.string().nullable(),
  }).optional(),
  id: z.string(),
  event_id: z.string(),
  event_type: z.string(),
  status: WebhookDeliveryStatusSchema,
  attempts: z.number().int().nonnegative(),
  next_attempt_at: z.string().nullable(),
  last_error: z.string().nullable(),
  last_status: z.number().int().nullable(),
  created_at: z.string(),
  completed_at: z.string().nullable(),
});
export type WebhookDelivery = z.infer<typeof WebhookDeliverySchema>;

export const ReplayWebhookDeliveryResponseSchema = z.object({
  id: z.string(),
  status: z.literal('pending'),
});
export type ReplayWebhookDeliveryResponse = z.infer<typeof ReplayWebhookDeliveryResponseSchema>;
