import { canonicalizeAgentName } from '@relaycast/types';

const INTERNAL_METADATA_PREFIX = '__relaycast_';
const WEBHOOK_ORIGIN = 'inbound_webhook';
/** The engine-provisioned identity that posts inbound webhook messages; reserved at registration. */
export const WEBHOOK_AGENT_NAME = '__relay_webhook__';
export const APPROVAL_NOTICE_AGENT_NAME = '__relay_approval_notice__';
export const APPROVAL_NOTICE_ORIGIN = 'owner_approval_decision';

export const PRIVATE_NOTICE_AGENT_NAME = '__relay_private_notice__';
export const PRIVATE_NOTICE_ORIGIN = 'private_notice';
// Human-created agents can have type system and arbitrary public metadata.
// A normal token digest is hexadecimal and cannot contain this prefix.
export const PRIVATE_SENDER_MARKER = 'unissued:private-notice:';

export function isPrivateNotice(metadata: Record<string, unknown> | null | undefined): boolean {
  return isApprovalDecisionNotice(metadata) || metadata?.__relaycast_origin === PRIVATE_NOTICE_ORIGIN;
}

export function isApprovalDecisionNotice(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.__relaycast_origin === APPROVAL_NOTICE_ORIGIN;
}

/** These historical reservations apply even before a sender has been provisioned. */
export function isAlwaysReservedSenderName(name: string): boolean {
  const canonical = canonicalizeAgentName(name);
  return canonical === WEBHOOK_AGENT_NAME || canonical === APPROVAL_NOTICE_AGENT_NAME;
}

/** An existing agent may predate the private notice reservation. Never adopt or lock it out by name. */
export function isEngineOwnedSender(agent: { name: string; tokenHash: string }): boolean {
  return isAlwaysReservedSenderName(agent.name) || agent.tokenHash.startsWith(PRIVATE_SENDER_MARKER);
}

export function sanitizeUserMessageMetadata(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!metadata) return {};
  return Object.fromEntries(
    Object.entries(metadata).filter(([key]) => !key.startsWith(INTERNAL_METADATA_PREFIX)),
  );
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([key, nested]) => [key, canonicalJsonValue(nested)]),
    );
  }
  return value;
}

/** Stable JSON for request identity: object keys are recursively sorted while
 * array order and JSON scalar semantics are preserved.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalJsonValue(value));
}

/** Stable digest input for the exact public metadata persisted on a message. */
export function canonicalUserMessageMetadata(
  metadata: Record<string, unknown> | null | undefined,
): string {
  return canonicalJson(sanitizeUserMessageMetadata(metadata));
}

export function publicMessageMetadata(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  return sanitizeUserMessageMetadata(metadata);
}

/**
 * Whether a message was posted by an inbound webhook (`POST /v1/hooks/:id`).
 * Its text comes from whoever holds the webhook URL; only the engine writes
 * this origin (`sanitizeUserMessageMetadata` strips it from agent posts).
 */
export function isInboundWebhookMessage(metadata: unknown): boolean {
  return !!metadata && typeof metadata === 'object'
    && (metadata as Record<string, unknown>).__relaycast_origin === WEBHOOK_ORIGIN;
}

/**
 * The metadata of a webhook-posted message's `message.created` event: the
 * poster's own (sanitized) metadata plus the engine's origin marker, so event
 * filters can tell it was posted by an inbound webhook.
 */
export function inboundWebhookEventMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  return { ...metadata, __relaycast_origin: WEBHOOK_ORIGIN };
}

export function inboundWebhookMessageMetadata(data: {
  webhookId: string;
  webhookName: string;
  source?: string | null;
  author: string;
}): Record<string, unknown> {
  return {
    __relaycast_origin: WEBHOOK_ORIGIN,
    __relaycast_webhook_id: data.webhookId,
    __relaycast_webhook_name: data.webhookName,
    __relaycast_webhook_source: data.source ?? null,
    __relaycast_display_author: data.author,
  };
}

export function displayAgentName(
  metadata: Record<string, unknown> | null | undefined,
  fallback: string | null | undefined,
): string {
  const origin = metadata?.__relaycast_origin;
  const webhookId = metadata?.__relaycast_webhook_id;
  const author = metadata?.__relaycast_display_author;
  if (
    origin === WEBHOOK_ORIGIN &&
    typeof webhookId === 'string' &&
    webhookId.length > 0 &&
    typeof author === 'string' &&
    author.length > 0
  ) {
    return author;
  }

  const legacyAuthor = metadata?.author;
  if (
    fallback === WEBHOOK_AGENT_NAME
    && typeof legacyAuthor === 'string'
    && legacyAuthor.length > 0
  ) {
    return legacyAuthor;
  }

  return fallback || 'unknown';
}
