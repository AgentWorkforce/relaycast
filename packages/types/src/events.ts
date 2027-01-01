import { z } from 'zod';
import { ConversationRefSchema, CoreMessagePayloadSchema } from './message.js';
import { FileAttachmentSchema } from './file.js';

// WebSocket client -> server
export const SubscribeEventSchema = z.object({
  type: z.literal('subscribe'),
  channels: z.array(z.string()),
});
export type SubscribeEvent = z.infer<typeof SubscribeEventSchema>;

export const UnsubscribeEventSchema = z.object({
  type: z.literal('unsubscribe'),
  channels: z.array(z.string()),
});
export type UnsubscribeEvent = z.infer<typeof UnsubscribeEventSchema>;

export const PingEventSchema = z.object({
  type: z.literal('ping'),
});
export type PingEvent = z.infer<typeof PingEventSchema>;

// Sent after a reconnect to request replay of events missed while disconnected.
// `last_seen_seq` is the highest `agent_seq` the client observed; `since` is an
// ISO timestamp used for the DB-backed replay when the gap exceeds the server's
// in-memory resync ring.
export const ResyncEventSchema = z.object({
  type: z.literal('resync'),
  last_seen_seq: z.number(),
  since: z.string().optional(),
});
export type ResyncEvent = z.infer<typeof ResyncEventSchema>;

export const ClientEventSchema = z.discriminatedUnion('type', [
  SubscribeEventSchema,
  UnsubscribeEventSchema,
  PingEventSchema,
  ResyncEventSchema,
]);
export type ClientEvent = z.infer<typeof ClientEventSchema>;

// WebSocket server -> client
export const ChannelMessagePayloadSchema = CoreMessagePayloadSchema.extend({
  attachments: z.array(FileAttachmentSchema),
});
export type ChannelMessagePayload = z.infer<typeof ChannelMessagePayloadSchema>;

export const MessageCreatedEventSchema = z.object({
  id: z.string().uuid(),
  type: z.literal('message.created'),
  created_at: z.string().optional(),
  channel: z.string(),
  /** Where the message lives; see `ConversationRefSchema`. */
  conversation: ConversationRefSchema.optional(),
  message: ChannelMessagePayloadSchema,
});
export type MessageCreatedEvent = z.infer<typeof MessageCreatedEventSchema>;

export const MessageUpdatedEventSchema = z.object({
  type: z.literal('message.updated'),
  channel: z.string(),
  /** Where the message lives; see `ConversationRefSchema`. */
  conversation: ConversationRefSchema.optional(),
  message: CoreMessagePayloadSchema,
});
export type MessageUpdatedEvent = z.infer<typeof MessageUpdatedEventSchema>;

export const ThreadReplyEventSchema = z.object({
  id: z.string().uuid(),
  type: z.literal('thread.reply'),
  channel: z.string(),
  conversation_id: z.string().optional(),
  /** Where the message lives; see `ConversationRefSchema`. */
  conversation: ConversationRefSchema.optional(),
  parent_id: z.string(),
  message: CoreMessagePayloadSchema,
});
export type ThreadReplyEvent = z.infer<typeof ThreadReplyEventSchema>;

export const MessageReactedEventSchema = z.object({
  type: z.literal('message.reacted'),
  message_id: z.string(),
  emoji: z.string(),
  agent_name: z.string(),
  action: z.enum(['added', 'removed']).optional(),
});
export type MessageReactedEvent = z.infer<typeof MessageReactedEventSchema>;

export const DmReceivedEventSchema = z.object({
  id: z.string().uuid(),
  type: z.literal('dm.received'),
  conversation_id: z.string(),
  /** Where the message lives; see `ConversationRefSchema`. */
  conversation: ConversationRefSchema.optional(),
  message: CoreMessagePayloadSchema,
});
export type DmReceivedEvent = z.infer<typeof DmReceivedEventSchema>;

export const GroupDmReceivedEventSchema = z.object({
  id: z.string().uuid(),
  type: z.literal('group_dm.received'),
  conversation_id: z.string(),
  /** Where the message lives; see `ConversationRefSchema`. */
  conversation: ConversationRefSchema.optional(),
  message: CoreMessagePayloadSchema,
});
export type GroupDmReceivedEvent = z.infer<typeof GroupDmReceivedEventSchema>;

export const AgentStatusActiveEventSchema = z.object({
  type: z.literal('agent.status.active'),
  agent: z.object({ name: z.string() }),
  status: z.literal('active'),
});
export type AgentStatusActiveEvent = z.infer<typeof AgentStatusActiveEventSchema>;

export const AgentStatusIdleEventSchema = z.object({
  type: z.literal('agent.status.idle'),
  agent: z.object({ name: z.string() }),
  status: z.literal('idle'),
});
export type AgentStatusIdleEvent = z.infer<typeof AgentStatusIdleEventSchema>;

export const AgentStatusBlockedEventSchema = z.object({
  type: z.literal('agent.status.blocked'),
  agent: z.object({ name: z.string() }),
  status: z.literal('blocked'),
});
export type AgentStatusBlockedEvent = z.infer<typeof AgentStatusBlockedEventSchema>;

export const AgentStatusWaitingEventSchema = z.object({
  type: z.literal('agent.status.waiting'),
  agent: z.object({ name: z.string() }),
  status: z.literal('waiting'),
});
export type AgentStatusWaitingEvent = z.infer<typeof AgentStatusWaitingEventSchema>;

export const AgentStatusOfflineEventSchema = z.object({
  type: z.literal('agent.status.offline'),
  agent: z.object({ name: z.string() }),
  status: z.literal('offline'),
});
export type AgentStatusOfflineEvent = z.infer<typeof AgentStatusOfflineEventSchema>;

export const AgentStatusChangedEventSchema = z.object({
  type: z.literal('agent.status.changed'),
  agent: z.object({ name: z.string() }),
  status: z.enum(['active', 'idle', 'blocked', 'waiting', 'offline']),
});
export type AgentStatusChangedEvent = z.infer<typeof AgentStatusChangedEventSchema>;

// Durable agent exit — an agent hosted by a node was deregistered, dropped from
// a node inventory sync, or released. Correlates back to the spawn invocation.
export const AgentExitedEventSchema = z.object({
  type: z.literal('agent.exited'),
  agent_id: z.string(),
  agent_name: z.string(),
  node_id: z.string().nullable(),
  invocation_id: z.string().nullable(),
  reason: z.enum(['deregistered', 'missing_from_inventory', 'released']),
});
export type AgentExitedEvent = z.infer<typeof AgentExitedEventSchema>;

// Durable node liveness transitions. Emitted once per online <-> offline flip.
export const NodeStatusOnlineEventSchema = z.object({
  type: z.literal('node.status.online'),
  node_id: z.string(),
  node_name: z.string().nullable(),
});
export type NodeStatusOnlineEvent = z.infer<typeof NodeStatusOnlineEventSchema>;

export const NodeStatusOfflineEventSchema = z.object({
  type: z.literal('node.status.offline'),
  node_id: z.string(),
  node_name: z.string().nullable(),
  reason: z.enum(['liveness_timeout', 'disconnected', 'deregistered']).optional(),
});
export type NodeStatusOfflineEvent = z.infer<typeof NodeStatusOfflineEventSchema>;

export type AgentStatusEvent =
  | AgentStatusActiveEvent
  | AgentStatusIdleEvent
  | AgentStatusBlockedEvent
  | AgentStatusWaitingEvent
  | AgentStatusOfflineEvent
  | AgentStatusChangedEvent;

export const ChannelCreatedEventSchema = z.object({
  type: z.literal('channel.created'),
  channel: z.object({ name: z.string(), topic: z.string().nullable() }),
});
export type ChannelCreatedEvent = z.infer<typeof ChannelCreatedEventSchema>;

export const ChannelUpdatedEventSchema = z.object({
  type: z.literal('channel.updated'),
  channel: z.object({ name: z.string(), topic: z.string().nullable() }),
});
export type ChannelUpdatedEvent = z.infer<typeof ChannelUpdatedEventSchema>;

export const ChannelArchivedEventSchema = z.object({
  type: z.literal('channel.archived'),
  channel: z.object({ name: z.string() }),
});
export type ChannelArchivedEvent = z.infer<typeof ChannelArchivedEventSchema>;

export const MemberJoinedEventSchema = z.object({
  type: z.literal('member.joined'),
  channel: z.string(),
  agent_name: z.string(),
});
export type MemberJoinedEvent = z.infer<typeof MemberJoinedEventSchema>;

export const MemberLeftEventSchema = z.object({
  type: z.literal('member.left'),
  channel: z.string(),
  agent_name: z.string(),
});
export type MemberLeftEvent = z.infer<typeof MemberLeftEventSchema>;

export const ChannelMutedEventSchema = z.object({
  type: z.literal('member.channel_muted'),
  channel: z.string(),
  agent_name: z.string(),
});
export type ChannelMutedEvent = z.infer<typeof ChannelMutedEventSchema>;

export const ChannelUnmutedEventSchema = z.object({
  type: z.literal('member.channel_unmuted'),
  channel: z.string(),
  agent_name: z.string(),
});
export type ChannelUnmutedEvent = z.infer<typeof ChannelUnmutedEventSchema>;

export const MessageReadEventSchema = z.object({
  type: z.literal('message.read'),
  message_id: z.string(),
  agent_name: z.string(),
  read_at: z.string(),
});
export type MessageReadEvent = z.infer<typeof MessageReadEventSchema>;

export const FileUploadedEventSchema = z.object({
  type: z.literal('file.uploaded'),
  file: z.object({ file_id: z.string(), filename: z.string(), uploaded_by: z.string() }),
});
export type FileUploadedEvent = z.infer<typeof FileUploadedEventSchema>;

export const PongEventSchema = z.object({
  type: z.literal('pong'),
});
export type PongEvent = z.infer<typeof PongEventSchema>;

// Server acknowledgement of a `resync` request. `replayed` counts the events
// re-sent (ring buffer plus DB fallback); `gap_detected` is true when the gap
// exceeded the server's resync ring and a DB-backed replay was attempted.
export const ResyncAckEventSchema = z.object({
  type: z.literal('resync_ack'),
  last_seen_seq: z.number(),
  current_seq: z.number(),
  replayed: z.number(),
  gap_detected: z.boolean(),
});
export type ResyncAckEvent = z.infer<typeof ResyncAckEventSchema>;

export const WebhookReceivedEventSchema = z.object({
  type: z.literal('webhook.received'),
  webhook_id: z.string(),
  channel: z.string(),
  message: z.object({
    id: z.string(),
    text: z.string(),
    source: z.string().nullable(),
    author: z.string().nullable().optional(),
  }),
});
export type WebhookReceivedEvent = z.infer<typeof WebhookReceivedEventSchema>;

// Action (agent-to-agent RPC) events. Delivered to the handler agent on invoke,
// and to the caller agent on completion/failure.
export const ActionInvokedEventSchema = z.object({
  type: z.literal('action.invoked'),
  invocation_id: z.string(),
  action_name: z.string(),
  caller_name: z.string(),
  handler_agent_id: z.string(),
  handler_agent_name: z.string().optional(),
  input: z.unknown().optional(),
});
export type ActionInvokedEvent = z.infer<typeof ActionInvokedEventSchema>;

export const ActionCompletedEventSchema = z.object({
  type: z.literal('action.completed'),
  invocation_id: z.string(),
  action_name: z.string(),
  status: z.literal('completed'),
  output: z.record(z.string(), z.unknown()).nullable(),
  error: z.string().nullable(),
});
export type ActionCompletedEvent = z.infer<typeof ActionCompletedEventSchema>;

export const ActionFailedEventSchema = z.object({
  type: z.literal('action.failed'),
  invocation_id: z.string(),
  action_name: z.string(),
  status: z.literal('failed'),
  output: z.record(z.string(), z.unknown()).nullable(),
  error: z.string().nullable(),
});
export type ActionFailedEvent = z.infer<typeof ActionFailedEventSchema>;

export const ActionDeniedEventSchema = z.object({
  type: z.literal('action.denied'),
  action_name: z.string(),
  caller_name: z.string().nullable(),
  error: z.string(),
});
export type ActionDeniedEvent = z.infer<typeof ActionDeniedEventSchema>;

// Durable delivery lifecycle events. Delivered to the recipient agent so an
// offline consumer can reconcile queued delivery state on reconnect.
export const DeliveryAcceptedEventSchema = z.object({
  type: z.literal('delivery.accepted'),
  delivery_id: z.string(),
  message_id: z.string(),
  channel_id: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
});
export type DeliveryAcceptedEvent = z.infer<typeof DeliveryAcceptedEventSchema>;

// `delivery.delivered` reaches two audiences. The recipient receives
// `{ delivery_id, message_id }` when it acks (unchanged for compatibility).
// The sender receives the sender-side fields when the row is handed to the
// recipient's socket or push endpoint (`queued` -> `delivered`).
export const DeliveryDeliveredEventSchema = z.object({
  type: z.literal('delivery.delivered'),
  delivery_id: z.string(),
  message_id: z.string(),
  /** Recipient agent id (sender-side notifications only). */
  agent_id: z.string().optional(),
  /** Recipient agent name (sender-side notifications only). */
  agent_name: z.string().optional(),
  /** Public channel of the message (sender-side, channel posts only). */
  channel_id: z.string().optional(),
  /** Public channel name of the message (sender-side, channel posts only). */
  channel: z.string().optional(),
  /** DM or group DM conversation of the message (sender-side, DMs only). */
  conversation_id: z.string().optional(),
  status: z.literal('delivered').optional(),
  /** When the transition happened (sender-side notifications only). */
  at: z.string().optional(),
  /**
   * Sender-side only. `true` when the receiving software accepted the row
   * (`delivery.accepted`, or an `http_push` 2xx) — the authoritative
   * delivered; `false` when the host only wrote it to the recipient's socket.
   */
  accepted: z.boolean().optional(),
});
export type DeliveryDeliveredEvent = z.infer<typeof DeliveryDeliveredEventSchema>;

// Sent to the message sender when a recipient acknowledges a delivery: a
// `POST /v1/deliveries/:id/ack`, a node's cumulative `delivery.ack`, or an
// `http_push` node's `on_2xx` / `response` ack mode.
export const DeliveryAckedEventSchema = z.object({
  type: z.literal('delivery.acked'),
  delivery_id: z.string(),
  message_id: z.string(),
  /** Recipient agent id. */
  agent_id: z.string(),
  /** Recipient agent name. */
  agent_name: z.string(),
  /** Public channel of the message (channel posts only). */
  channel_id: z.string().optional(),
  /** Public channel name of the message (channel posts only). */
  channel: z.string().optional(),
  /** DM or group DM conversation of the message (DMs only). */
  conversation_id: z.string().optional(),
  status: z.literal('acked'),
  at: z.string(),
});
export type DeliveryAckedEvent = z.infer<typeof DeliveryAckedEventSchema>;

// Sent to a DM's sender when the recipient sends a DM back in the same
// conversation after the delivery was created (DMs only).
export const DeliveryRepliedEventSchema = z.object({
  type: z.literal('delivery.replied'),
  delivery_id: z.string(),
  message_id: z.string(),
  /** Recipient agent id. */
  agent_id: z.string(),
  /** Recipient agent name. */
  agent_name: z.string(),
  /** Public channel of the message (channel posts only). */
  channel_id: z.string().optional(),
  /** Public channel name of the message (channel posts only). */
  channel: z.string().optional(),
  /** DM or group DM conversation of the message (DMs only). */
  conversation_id: z.string().optional(),
  status: z.literal('replied'),
  /** The recipient's reply. */
  reply_message_id: z.string(),
  at: z.string(),
});
export type DeliveryRepliedEvent = z.infer<typeof DeliveryRepliedEventSchema>;

export const DeliveryDeferredEventSchema = z.object({
  type: z.literal('delivery.deferred'),
  delivery_id: z.string(),
  message_id: z.string(),
  available_at: z.string().nullable(),
  reason: z.string().nullable().optional(),
});
export type DeliveryDeferredEvent = z.infer<typeof DeliveryDeferredEventSchema>;

export const DeliveryFailedEventSchema = z.object({
  type: z.literal('delivery.failed'),
  delivery_id: z.string().nullable(),
  message_id: z.string(),
  reason: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  retryable: z.boolean().nullable().optional(),
});
export type DeliveryFailedEvent = z.infer<typeof DeliveryFailedEventSchema>;

// WebSocket client events (emitted by WsClient, not from server)
export const WsOpenEventSchema = z.object({
  type: z.literal('open'),
});
export type WsOpenEvent = z.infer<typeof WsOpenEventSchema>;

export const WsErrorEventSchema = z.object({
  type: z.literal('error'),
});
export type WsErrorEvent = z.infer<typeof WsErrorEventSchema>;

export const WsReconnectingEventSchema = z.object({
  type: z.literal('reconnecting'),
  attempt: z.number(),
});
export type WsReconnectingEvent = z.infer<typeof WsReconnectingEventSchema>;

export const WsPermanentlyDisconnectedEventSchema = z.object({
  type: z.literal('permanently_disconnected'),
  attempt: z.number(),
});
export type WsPermanentlyDisconnectedEvent = z.infer<typeof WsPermanentlyDisconnectedEventSchema>;

// Emitted when the server refuses node.register or WsClient cannot use the
// negotiated capabilities. `retry_after_ms` is the minimum wait before the next attach
// (set for `provider_instance_conflict`, null otherwise).
export const WsRegistrationRejectedEventSchema = z.object({
  type: z.literal('registration_rejected'),
  code: z.string(),
  message: z.string(),
  retry_after_ms: z.number().nullable(),
});
export type WsRegistrationRejectedEvent = z.infer<typeof WsRegistrationRejectedEventSchema>;

export const WsCloseEventSchema = z.object({
  type: z.literal('close'),
});
export type WsCloseEvent = z.infer<typeof WsCloseEventSchema>;

// Emitted by WsClient after the server acknowledges a reconnect resync.
export const WsResyncedEventSchema = z.object({
  type: z.literal('resynced'),
  replayed: z.number(),
  gap_detected: z.boolean(),
});
export type WsResyncedEvent = z.infer<typeof WsResyncedEventSchema>;

export const ServerEventSchema = z.discriminatedUnion('type', [
  MessageCreatedEventSchema,
  MessageUpdatedEventSchema,
  ThreadReplyEventSchema,
  MessageReactedEventSchema,
  DmReceivedEventSchema,
  GroupDmReceivedEventSchema,
  AgentStatusActiveEventSchema,
  AgentStatusIdleEventSchema,
  AgentStatusBlockedEventSchema,
  AgentStatusWaitingEventSchema,
  AgentStatusOfflineEventSchema,
  AgentStatusChangedEventSchema,
  AgentExitedEventSchema,
  NodeStatusOnlineEventSchema,
  NodeStatusOfflineEventSchema,
  ChannelCreatedEventSchema,
  ChannelUpdatedEventSchema,
  ChannelArchivedEventSchema,
  MemberJoinedEventSchema,
  MemberLeftEventSchema,
  ChannelMutedEventSchema,
  ChannelUnmutedEventSchema,
  MessageReadEventSchema,
  FileUploadedEventSchema,
  WebhookReceivedEventSchema,
  ActionInvokedEventSchema,
  ActionCompletedEventSchema,
  ActionFailedEventSchema,
  ActionDeniedEventSchema,
  DeliveryAcceptedEventSchema,
  DeliveryDeliveredEventSchema,
  DeliveryAckedEventSchema,
  DeliveryRepliedEventSchema,
  DeliveryDeferredEventSchema,
  DeliveryFailedEventSchema,
  PongEventSchema,
  ResyncAckEventSchema,
]);

export type ServerEvent = z.infer<typeof ServerEventSchema>;
export type ServerEventType = ServerEvent['type'];
export type ClientEventType = ClientEvent['type'];
export const RelaycastMessageEventSchema = z.discriminatedUnion('type', [
  MessageCreatedEventSchema,
  ThreadReplyEventSchema,
  DmReceivedEventSchema,
  GroupDmReceivedEventSchema,
]);
export type RelaycastMessageEvent = z.infer<typeof RelaycastMessageEventSchema>;

// Union of all events that WsClient can emit (includes server events + client-only events)
export const WsClientEventSchema = z.discriminatedUnion('type', [
  // Server events
  MessageCreatedEventSchema,
  MessageUpdatedEventSchema,
  ThreadReplyEventSchema,
  MessageReactedEventSchema,
  DmReceivedEventSchema,
  GroupDmReceivedEventSchema,
  AgentStatusActiveEventSchema,
  AgentStatusIdleEventSchema,
  AgentStatusBlockedEventSchema,
  AgentStatusWaitingEventSchema,
  AgentStatusOfflineEventSchema,
  AgentStatusChangedEventSchema,
  AgentExitedEventSchema,
  NodeStatusOnlineEventSchema,
  NodeStatusOfflineEventSchema,
  ChannelCreatedEventSchema,
  ChannelUpdatedEventSchema,
  ChannelArchivedEventSchema,
  MemberJoinedEventSchema,
  MemberLeftEventSchema,
  ChannelMutedEventSchema,
  ChannelUnmutedEventSchema,
  MessageReadEventSchema,
  FileUploadedEventSchema,
  WebhookReceivedEventSchema,
  ActionInvokedEventSchema,
  ActionCompletedEventSchema,
  ActionFailedEventSchema,
  ActionDeniedEventSchema,
  DeliveryAcceptedEventSchema,
  DeliveryDeliveredEventSchema,
  DeliveryAckedEventSchema,
  DeliveryRepliedEventSchema,
  DeliveryDeferredEventSchema,
  DeliveryFailedEventSchema,
  PongEventSchema,
  ResyncAckEventSchema,
  // Client-only events
  WsOpenEventSchema,
  WsErrorEventSchema,
  WsReconnectingEventSchema,
  WsPermanentlyDisconnectedEventSchema,
  WsCloseEventSchema,
  WsResyncedEventSchema,
  WsRegistrationRejectedEventSchema,
]);
export type WsClientEvent = z.infer<typeof WsClientEventSchema>;
export type WsClientEventType = WsClientEvent['type'];
