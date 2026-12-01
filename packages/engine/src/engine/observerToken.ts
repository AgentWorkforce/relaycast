import { and, eq, or, gt, isNull, inArray, ne } from 'drizzle-orm';
import { OBSERVER_SCOPES } from '@relaycast/types';
import type { ObserverScope as SharedObserverScope } from '@relaycast/types';
import type { getDb } from '../db/index.js';
import { channels, dmConversations, files as fileRows, messageAttachments, messages, observerTokens } from '../db/tables.js';
import type { ObserverTokenFilters } from '../db/tables.js';
import { sha256Hex } from '../lib/crypto.js';
import { codedError } from '../lib/httpError.js';
import { queryInChunks } from '../lib/queryChunks.js';
import { generateId } from './snowflake.js';
import { issueCredential } from '../auth/credentials.js';

type Db = ReturnType<typeof getDb>;
export type ObserverToken = typeof observerTokens.$inferSelect;
const LAST_USED_DEBOUNCE_MS = 30_000;

export { OBSERVER_SCOPES };
export type ObserverScope = SharedObserverScope;

export const OBSERVER_SCOPE_SET = new Set<string>(OBSERVER_SCOPES);

export interface PublicObserverToken {
  id: string;
  name: string;
  description: string | null;
  scopes: ObserverScope[];
  filters: ObserverTokenFilters;
  status: string;
  expires_at: string | null;
  created_at: string;
  updated_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  token?: string;
}

export interface CreateObserverTokenInput {
  name: string;
  description?: string | null;
  scopes: ObserverScope[];
  filters?: ObserverTokenFilters;
  expires_at?: string | null;
}

export interface UpdateObserverTokenInput {
  name?: string;
  description?: string | null;
  scopes?: ObserverScope[];
  filters?: ObserverTokenFilters;
  expires_at?: string | null;
}

function parseExpiresAt(value: string | null | undefined): Date | null {
  if (value == null) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw codedError('expires_at must be an ISO-8601 timestamp', 'invalid_request', 400);
  }
  if (date.getTime() <= Date.now()) {
    throw codedError('expires_at must be in the future', 'invalid_request', 400);
  }
  return date;
}

export function normalizeObserverFilters(filters?: ObserverTokenFilters | null): ObserverTokenFilters {
  return {
    ...(filters?.channel_ids?.length ? { channel_ids: [...new Set(filters.channel_ids)] } : {}),
    ...(filters?.channel_names?.length ? { channel_names: [...new Set(filters.channel_names)] } : {}),
    include_dms: filters?.include_dms === true,
    ...(filters?.dm_conversation_ids?.length ? { dm_conversation_ids: [...new Set(filters.dm_conversation_ids)] } : {}),
    ...(filters?.agent_ids?.length ? { agent_ids: [...new Set(filters.agent_ids)] } : {}),
    ...(filters?.event_types?.length ? { event_types: [...new Set(filters.event_types)] } : {}),
    ...(filters?.created_after ? { created_after: filters.created_after } : {}),
  };
}

function normalizeScopes(scopes: string[]): ObserverScope[] {
  const unique = [...new Set(scopes)];
  const invalid = unique.filter((scope) => !OBSERVER_SCOPE_SET.has(scope));
  if (invalid.length > 0) {
    throw codedError(`Invalid observer scopes: ${invalid.join(', ')}`, 'invalid_request', 400);
  }
  if (unique.length === 0) {
    throw codedError('At least one observer scope is required', 'invalid_request', 400);
  }
  return unique as ObserverScope[];
}

function publicScopes(scopes: string[] | null | undefined): ObserverScope[] {
  const unique = [...new Set(scopes ?? [])];
  return unique.filter((scope): scope is ObserverScope => OBSERVER_SCOPE_SET.has(scope));
}

function publicObserverToken(row: ObserverToken, token?: string): PublicObserverToken {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    scopes: publicScopes(row.scopes),
    filters: normalizeObserverFilters(row.filters),
    status: row.status,
    expires_at: row.expiresAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt?.toISOString() ?? null,
    revoked_at: row.revokedAt?.toISOString() ?? null,
    last_used_at: row.lastUsedAt?.toISOString() ?? null,
    ...(token ? { token } : {}),
  };
}

/**
 * Recognize a unique-constraint violation on the `observer_tokens` table (either the
 * `observer_tokens_workspace_name_unique` index on (workspace_id, name), or the
 * `observer_tokens_token_hash_unique` index) regardless of the underlying SQLite driver.
 *
 * Self-hosted engine deployments run on `better-sqlite3`, whose errors carry
 * `.code === 'SQLITE_CONSTRAINT'` / `'SQLITE_CONSTRAINT_UNIQUE'` and a `.message` like
 * `UNIQUE constraint failed: observer_tokens.workspace_id, observer_tokens.name`.
 *
 * The hosted engine (relaycast-cloud) runs on Cloudflare D1 via `drizzle-orm/d1`. D1
 * throws the same `.code` values, but its `.message` is prefixed
 * `D1_ERROR: UNIQUE constraint failed: ...`, and drizzle-orm may additionally re-wrap the
 * original driver error underneath `.cause` instead of surfacing it at the top level. This
 * is confirmed by this engine's own `engine/agent.ts` `isUniqueConstraintError`, added in
 * PR #193 after the exact same class of bug: clean 409 "already exists" handling silently
 * regressing to an uncaught 500 against D1 because the detection only matched
 * better-sqlite3's shape.
 *
 * This walks the `.cause` chain and falls back to a broad, case-insensitive "unique
 * constraint" message match — not just the exact index/column substrings — so a future
 * shift in a driver's error format doesn't silently reopen this bug again. The walk is
 * iterative (not recursive) and tracks every error object visited so far in a `WeakSet`,
 * breaking on *any* revisit rather than only a direct `cause === self` self-reference —
 * a multi-step cycle (`A -> B -> A`) would bypass a direct-reference-only guard and blow
 * the call stack, turning the very check meant to prevent a 500 into one itself.
 *
 * `candidate.code === 'SQLITE_CONSTRAINT'` alone (the bare, non-extended SQLite result
 * code, as opposed to `'SQLITE_CONSTRAINT_UNIQUE'`) is only treated as a match when the
 * message also mentions "unique" — otherwise an unrelated constraint violation on this
 * insert (e.g. a `FOREIGN KEY`/`NOT NULL` failure on `workspace_id`) could be misreported
 * as a name conflict. In practice better-sqlite3 always throws the extended
 * `SQLITE_CONSTRAINT_UNIQUE`/`_FOREIGNKEY`/`_NOTNULL`/`_CHECK` codes (verified locally
 * against the installed better-sqlite3 version — FK, NOT NULL, and CHECK violations each
 * throw their own distinct extended code, never the bare `SQLITE_CONSTRAINT`), and the D1
 * shape confirmed via `engine/agent.ts` also uses the extended `_UNIQUE` code, so the bare
 * code is not known to occur for any of these in the drivers this engine actually runs on
 * today — this check is a defense-in-depth guard, not a fix for an observed false positive.
 *
 * The `observer_tokens` table does have a second unique index (`token_hash`), but a
 * token-hash collision is a collision of a random 192-bit hex token's SHA-256 —
 * astronomically unlikely — so treating any *unique*-constraint violation from this insert
 * as a name conflict (as opposed to disambiguating which of the two unique indexes fired)
 * is an acceptable, deliberately-broad trade-off against risking a silent 500.
 */
export function isObserverTokenNameConflict(err: unknown): boolean {
  const visited = new WeakSet<object>();
  let current: unknown = err;
  while (current && typeof current === 'object') {
    if (visited.has(current)) return false;
    visited.add(current);

    const candidate = current as { code?: string; message?: string; cause?: unknown };
    const message = candidate.message ?? '';
    const lowerMessage = message.toLowerCase();
    const isNameIndexMessage = (
      message.includes('observer_tokens_workspace_name_unique')
      || message.includes('observer_tokens.workspace_id, observer_tokens.name')
    );
    const isGenericUniqueViolation = (
      candidate.code === 'SQLITE_CONSTRAINT_UNIQUE'
      || candidate.code === '23505'
      || lowerMessage.includes('unique constraint failed')
      || (candidate.code === 'SQLITE_CONSTRAINT' && lowerMessage.includes('unique'))
    );
    if (isNameIndexMessage || isGenericUniqueViolation) return true;

    current = candidate.cause;
  }
  return false;
}

function observerTokenNameConflict(): never {
  throw codedError('Observer token name already exists in this workspace', 'observer_token_name_conflict', 409);
}

export async function createObserverToken(
  db: Db,
  workspaceId: string,
  input: CreateObserverTokenInput,
): Promise<PublicObserverToken> {
  const token = await issueCredential(db, 'observer', workspaceId);
  const tokenHash = await sha256Hex(token);
  const expiresAt = parseExpiresAt(input.expires_at);
  const scopes = normalizeScopes(input.scopes);
  const filters = normalizeObserverFilters(input.filters);

  let created: ObserverToken | undefined;
  try {
    [created] = await db
      .insert(observerTokens)
      .values({
        id: `ot_${generateId()}`,
        workspaceId,
        name: input.name,
        description: input.description ?? null,
        tokenHash,
        scopes,
        filters,
        expiresAt,
        createdBy: workspaceId,
        createdByType: 'workspace',
      })
      .returning();
  } catch (err: unknown) {
    if (isObserverTokenNameConflict(err)) observerTokenNameConflict();
    throw err;
  }
  if (!created) {
    throw codedError('Failed to create observer token', 'internal_error', 500);
  }

  return publicObserverToken(created, token);
}

export async function listObserverTokens(db: Db, workspaceId: string): Promise<PublicObserverToken[]> {
  const rows = await db
    .select()
    .from(observerTokens)
    .where(eq(observerTokens.workspaceId, workspaceId));
  return rows.map((row) => publicObserverToken(row));
}

export async function getObserverToken(
  db: Db,
  workspaceId: string,
  id: string,
): Promise<PublicObserverToken | null> {
  const [row] = await db
    .select()
    .from(observerTokens)
    .where(and(eq(observerTokens.workspaceId, workspaceId), eq(observerTokens.id, id)));
  return row ? publicObserverToken(row) : null;
}

export async function updateObserverToken(
  db: Db,
  workspaceId: string,
  id: string,
  input: UpdateObserverTokenInput,
): Promise<PublicObserverToken | null> {
  const update: Partial<typeof observerTokens.$inferInsert> = {
    updatedAt: new Date(),
  };
  if (input.name !== undefined) update.name = input.name;
  if (input.description !== undefined) update.description = input.description;
  if (input.scopes !== undefined) update.scopes = normalizeScopes(input.scopes);
  if (input.filters !== undefined) update.filters = normalizeObserverFilters(input.filters);
  if (input.expires_at !== undefined) update.expiresAt = parseExpiresAt(input.expires_at);

  let row: ObserverToken | undefined;
  try {
    [row] = await db
      .update(observerTokens)
      .set(update)
      .where(and(
        eq(observerTokens.workspaceId, workspaceId),
        eq(observerTokens.id, id),
        eq(observerTokens.status, 'active'),
      ))
      .returning();
  } catch (err: unknown) {
    if (isObserverTokenNameConflict(err)) observerTokenNameConflict();
    throw err;
  }

  return row ? publicObserverToken(row) : null;
}

export async function rotateObserverToken(
  db: Db,
  workspaceId: string,
  id: string,
): Promise<PublicObserverToken | null> {
  const token = await issueCredential(db, 'observer', workspaceId);
  const tokenHash = await sha256Hex(token);
  const [row] = await db
    .update(observerTokens)
    .set({ tokenHash, updatedAt: new Date(), lastUsedAt: null })
    .where(and(
      eq(observerTokens.workspaceId, workspaceId),
      eq(observerTokens.id, id),
      eq(observerTokens.status, 'active'),
    ))
    .returning();
  return row ? publicObserverToken(row, token) : null;
}

export async function revokeObserverToken(
  db: Db,
  workspaceId: string,
  id: string,
): Promise<boolean> {
  const now = new Date();
  const [row] = await db
    .update(observerTokens)
    .set({ status: 'revoked', revokedAt: now, updatedAt: now })
    .where(and(
      eq(observerTokens.workspaceId, workspaceId),
      eq(observerTokens.id, id),
      eq(observerTokens.status, 'active'),
    ))
    .returning({ id: observerTokens.id });
  return Boolean(row);
}

export async function getActiveObserverTokenByHash(
  db: Db,
  tokenHash: string,
): Promise<ObserverToken | null> {
  const now = new Date();
  const [row] = await db
    .select()
    .from(observerTokens)
    .where(and(eq(observerTokens.tokenHash, tokenHash), activeObserverTokenCondition(now)));
  if (!row) return null;
  noteObserverTokenUse(db, row, now);
  return row;
}

/** The observer-token predicate for "usable now": active and unexpired. */
export function activeObserverTokenCondition(now: Date) {
  return and(
    eq(observerTokens.status, 'active'),
    or(isNull(observerTokens.expiresAt), gt(observerTokens.expiresAt, now)),
  );
}

/** Record `last_used_at` (debounced, best effort, detached from the caller). */
export function noteObserverTokenUse(db: Db, row: ObserverToken, now: Date = new Date()): void {
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > LAST_USED_DEBOUNCE_MS) {
    void (async () => {
      try {
        await db
          .update(observerTokens)
          .set({ lastUsedAt: now })
          .where(eq(observerTokens.id, row.id));
      } catch {
        // last_used_at is best-effort audit metadata; authentication should not fail
        // solely because a read replica or adapter rejects this update.
      }
    })();
  }
}

export function hasObserverScope(observer: Pick<ObserverToken, 'scopes'>, scope: ObserverScope): boolean {
  return publicScopes(observer.scopes).includes(scope);
}

export function hasAnyObserverScope(observer: Pick<ObserverToken, 'scopes'>, scopes: ObserverScope[]): boolean {
  return scopes.some((scope) => hasObserverScope(observer, scope));
}

function filterList(values: string[] | undefined): Set<string> | null {
  return values && values.length > 0 ? new Set(values) : null;
}

function hasChannelOrDmFilter(filters: ObserverTokenFilters): boolean {
  return Boolean(
    filters.channel_ids?.length
    || filters.channel_names?.length
    || filters.dm_conversation_ids?.length
    || filters.include_dms,
  );
}

export function observerAllowsChannel(
  observer: Pick<ObserverToken, 'filters'> | undefined,
  channel: { id?: string | null; name?: string | null; channel_type?: number | null },
): boolean {
  if (!observer) return true;
  if (channel.channel_type != null && channel.channel_type !== 0) return false;
  const filters = normalizeObserverFilters(observer.filters);
  const ids = filterList(filters.channel_ids);
  const names = filterList(filters.channel_names);
  if (!ids && !names) return true;
  return Boolean((channel.id && ids?.has(channel.id)) || (channel.name && names?.has(channel.name)));
}

export function observerAllowsConversation(
  observer: Pick<ObserverToken, 'filters' | 'scopes'> | undefined,
  conversationId: string | null | undefined,
): boolean {
  if (!observer) return true;
  const filters = normalizeObserverFilters(observer.filters);
  if (!hasObserverScope(observer, 'dms:read')) return false;
  if (!filters.include_dms) return false;
  const ids = filterList(filters.dm_conversation_ids);
  if (!ids) return true;
  return Boolean(conversationId && ids.has(conversationId));
}

export function observerAllowsAgent(
  observer: Pick<ObserverToken, 'filters'> | undefined,
  agentId: string | null | undefined,
): boolean {
  if (!observer) return true;
  const ids = filterList(normalizeObserverFilters(observer.filters).agent_ids);
  if (!ids) return true;
  return Boolean(agentId && ids.has(agentId));
}

function timestampMillis(value: string | Date | number | null | undefined): number | null {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? null : parsed;
}

export function observerAllowsCreatedAt(
  observer: Pick<ObserverToken, 'filters'> | undefined,
  createdAt: string | Date | number | null | undefined,
): boolean {
  if (!observer) return true;
  const cutoff = normalizeObserverFilters(observer.filters).created_after;
  if (!cutoff) return true;
  const cutoffMs = timestampMillis(cutoff);
  const createdMs = timestampMillis(createdAt);
  if (cutoffMs == null || createdMs == null) return false;
  return createdMs >= cutoffMs;
}

export function observerAllowsMessage(
  observer: Pick<ObserverToken, 'filters'> | undefined,
  message: { agent_id?: string | null; created_at?: string | Date | number | null },
): boolean {
  return observerAllowsAgent(observer, message.agent_id)
    && observerAllowsCreatedAt(observer, message.created_at);
}

export type MessageObserverResource = {
  channel_id: string;
  channel_name: string;
  channel_type: number;
  conversation_id: string | null;
  agent_id: string;
  created_at: string;
};

export function observerAllowsMessageResource(
  observer: Pick<ObserverToken, 'filters' | 'scopes'> | undefined,
  resource: MessageObserverResource,
  options: { normalScope?: ObserverScope } = {},
): boolean {
  if (!observer) return true;
  if (!observerAllowsMessage(observer, resource)) return false;
  if (resource.channel_type !== 0) {
    return observerAllowsConversation(observer, resource.conversation_id);
  }
  if (options.normalScope && !hasObserverScope(observer, options.normalScope)) return false;
  return observerAllowsChannel(observer, {
    id: resource.channel_id,
    name: resource.channel_name,
    channel_type: resource.channel_type,
  });
}

export type FileObserverResource = {
  id: string;
  uploaded_by_id: string;
  created_at: string;
  attachments: Array<{
    channel_id: string;
    channel_name: string;
    channel_type: number;
    conversation_id: string | null;
  }>;
};

export function observerAllowsFile(
  observer: Pick<ObserverToken, 'filters' | 'scopes'> | undefined,
  file: FileObserverResource,
): boolean {
  if (!observer) return true;
  if (!observerAllowsAgent(observer, file.uploaded_by_id)) return false;
  if (!observerAllowsCreatedAt(observer, file.created_at)) return false;
  if (file.attachments.length === 0) {
    return !hasChannelOrDmFilter(normalizeObserverFilters(observer.filters));
  }
  return file.attachments.some((attachment) => (
    attachment.conversation_id
      ? observerAllowsConversation(observer, attachment.conversation_id)
      : observerAllowsChannel(observer, {
        id: attachment.channel_id,
        name: attachment.channel_name,
        channel_type: attachment.channel_type,
      })
  ));
}

function nestedRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function eventChannelName(event: Record<string, unknown>): string | null {
  const channel = event.channel;
  if (typeof channel === 'string') return channel;
  const channelObject = nestedRecord(channel);
  return typeof channelObject.name === 'string' ? channelObject.name : null;
}

function eventAgentId(event: Record<string, unknown>): string | null {
  const message = nestedRecord(event.message);
  const agent = nestedRecord(event.agent);
  return (typeof event.agent_id === 'string' ? event.agent_id : null)
    ?? (typeof event.subject_agent_id === 'string' ? event.subject_agent_id : null)
    ?? (typeof message.agent_id === 'string' ? message.agent_id : null)
    ?? (typeof agent.id === 'string' ? agent.id : null);
}

function eventCreatedAt(event: Record<string, unknown>): string | Date | null {
  const message = nestedRecord(event.message);
  return (typeof event.created_at === 'string' ? event.created_at : null)
    ?? (typeof event.timestamp === 'string' ? event.timestamp : null)
    ?? (typeof message.created_at === 'string' ? message.created_at : null)
    ?? null;
}

/**
 * Event types that are intrinsically scoped to a single channel. These must
 * carry channel metadata to be visible to a channel-filtered observer; if the
 * metadata is missing they are rejected (fail closed). Workspace-wide events
 * (e.g. `agent.status.*`, `delivery.*`, `node.*`) are not channel-bound, so the
 * channel filter only applies to them when they actually reference a channel.
 */
function isChannelScopedEventType(type: string): boolean {
  return (
    type === 'message.created'
    || type === 'message.updated'
    || type === 'message.read'
    || type === 'message.reacted'
    || type === 'thread.reply'
    || type === 'webhook.received'
    || type.startsWith('member.')
    || type.startsWith('channel.')
  );
}

function eventRequiredScopes(type: string): ObserverScope[] {
  if (type === 'message.created' || type === 'message.updated' || type === 'message.read' || type === 'webhook.received') return ['messages:read'];
  if (type === 'thread.reply') return ['threads:read'];
  if (type === 'message.reacted') return ['reactions:read'];
  if (type === 'dm.received' || type === 'group_dm.received') return ['dms:read'];
  if (type === 'file.uploaded') return ['files:read'];
  if (type.startsWith('agent.status.') || type === 'agent.exited') return ['agents:read'];
  if (type.startsWith('member.') || type.startsWith('channel.')) return ['channels:read'];
  if (type.startsWith('delivery.')) return ['deliveries:read'];
  if (type.startsWith('node.')) return ['nodes:read'];
  return ['activity:read'];
}

/**
 * The sender-side delivery receipts (`delivery.acked`, `delivery.replied`, and
 * `delivery.delivered` with its sender-side `status`) describe one message, so
 * an observer sees them only where it may see that message, as for
 * `GET /v1/messages/:id/deliveries`. The recipient's own `delivery.delivered`
 * (`{ delivery_id, message_id }`, no `status`) is not one of them.
 */
export function isSenderDeliveryReceipt(event: Record<string, unknown>): boolean {
  const type = event.type;
  return type === 'delivery.acked'
    || type === 'delivery.replied'
    || (type === 'delivery.delivered' && event.status === 'delivered');
}

/**
 * Whether an observer may see a message wherever it lives: no channel filter
 * and DM access to every conversation. The fail-closed test for a sender
 * receipt whose message context is missing (or could not be resolved).
 */
function observerAllowsAnyMessageContext(observer: Pick<ObserverToken, 'filters' | 'scopes'>): boolean {
  return observerAllowsChannel(observer, {}) && observerAllowsConversation(observer, null);
}

/**
 * The message a sender delivery receipt describes: its author and creation
 * time. Observer `agent_ids` and `created_after` filters match a receipt by
 * these, as `GET /v1/messages/:id/deliveries` does, never by the receipt's own
 * `agent_id` (the recipient) or its emission time. Filter-only: it travels
 * beside the published frame and is never sent to subscribers.
 */
export type ObserverEventMessage = {
  agent_id: string | null;
  created_at: string | Date | null;
};

export function observerAllowsAnyEventType(
  observer: Pick<ObserverToken, 'filters'> | undefined,
  eventTypes: string[],
): boolean {
  if (!observer) return true;
  const filters = normalizeObserverFilters(observer.filters);
  if (!filters.event_types?.length) return true;
  return eventTypes.some((type) => filters.event_types?.includes(type));
}

/**
 * Whether an observer may see a workspace event. A sender delivery receipt
 * ({@link isSenderDeliveryReceipt}) is matched against `message`, the message
 * it describes: without it, `agent_ids` and `created_after` filters fail
 * closed for the receipt. Other events ignore `message`.
 */
export function observerAllowsEvent(
  observer: Pick<ObserverToken, 'filters' | 'scopes'> | undefined,
  event: Record<string, unknown>,
  message?: ObserverEventMessage,
): boolean {
  if (!observer) return true;
  const filters = normalizeObserverFilters(observer.filters);
  const type = typeof event.type === 'string' ? event.type : '';
  const senderReceipt = isSenderDeliveryReceipt(event);

  if (filters.event_types?.length && !filters.event_types.includes(type)) {
    return false;
  }

  if (!hasAnyObserverScope(observer, eventRequiredScopes(type))) {
    return false;
  }

  if (!observerAllowsCreatedAt(observer, senderReceipt ? message?.created_at : eventCreatedAt(event))) {
    return false;
  }

  const conversationId = typeof event.conversation_id === 'string' ? event.conversation_id : null;
  const isDm = conversationId !== null || type === 'dm.received' || type === 'group_dm.received';
  if (isDm) {
    if (!observerAllowsConversation(observer, conversationId)) {
      return false;
    }
  } else {
    const channelId = typeof event.channel_id === 'string' ? event.channel_id : null;
    const channelName = eventChannelName(event);
    const hasChannelContext = Boolean(channelId || channelName);
    // A sender receipt with neither channel nor conversation context (a null
    // `conversation_id` included) fails closed for any restricted observer.
    if (!hasChannelContext && senderReceipt && !observerAllowsAnyMessageContext(observer)) {
      return false;
    }
    // Only apply the channel filter when the event carries channel context, or
    // when its type is intrinsically channel-scoped (so missing metadata fails
    // closed). Workspace-wide events with no channel context skip this check so
    // agent_id matching can still apply.
    if (
      (hasChannelContext || isChannelScopedEventType(type))
      && !observerAllowsChannel(observer, { id: channelId, name: channelName })
    ) {
      return false;
    }
  }

  return observerAllowsAgent(observer, senderReceipt ? message?.agent_id : eventAgentId(event));
}

export async function getMessageObserverResource(
  db: Db,
  workspaceId: string,
  messageId: string,
): Promise<MessageObserverResource | null> {
  const [row] = await db
    .select({
      channel_id: channels.id,
      channel_name: channels.name,
      channel_type: channels.channelType,
      conversation_id: dmConversations.id,
      agent_id: messages.agentId,
      created_at: messages.createdAt,
    })
    .from(messages)
    .innerJoin(channels, eq(messages.channelId, channels.id))
    .leftJoin(dmConversations, eq(dmConversations.channelId, channels.id))
    .where(and(eq(messages.id, messageId), eq(messages.workspaceId, workspaceId)));
  return row ? { ...row, created_at: row.created_at.toISOString() } : null;
}

/**
 * The columns a sender-receipt query selects (beside `messages`, `channels`
 * and a left join of `dmConversations` on the channel) to build both the
 * receipt's message context ({@link messageObserverEventContext}) and the
 * filter-only {@link ObserverEventMessage}. A function: the tables resolve
 * only once a dialect is bound, never at import.
 */
export function messageObserverColumns() {
  return {
    messageAgentId: messages.agentId,
    messageCreatedAt: messages.createdAt,
    channelId: channels.id,
    channelName: channels.name,
    channelType: channels.channelType,
    conversationId: dmConversations.id,
  };
}

type MessageObserverRow = {
  messageAgentId: string | null;
  messageCreatedAt: Date;
  channelId: string;
  channelName: string;
  channelType: number;
  conversationId: string | null;
};

/**
 * A message's channel (`channel_id`, `channel`) or DM conversation
 * (`conversation_id`) in the observer-event shape {@link observerAllowsEvent}
 * reads. A DM without a conversation row maps to `{}`, which fails closed for
 * a sender receipt.
 */
export function messageObserverEventContext(row: MessageObserverRow): Record<string, string> {
  return row.channelType === 0
    ? { channel_id: row.channelId, channel: row.channelName }
    : (row.conversationId ? { conversation_id: row.conversationId } : {});
}

/** The {@link ObserverEventMessage} of a {@link messageObserverColumns} row. */
export function observerEventMessage(row: MessageObserverRow): ObserverEventMessage {
  return { agent_id: row.messageAgentId, created_at: row.messageCreatedAt };
}

/**
 * The context and {@link ObserverEventMessage} of each message, keyed by
 * message id, for replaying sender receipts. A message outside the workspace
 * is absent, so its receipts fail closed. Chunked under D1's bound-parameter
 * cap; one query per chunk.
 */
export async function getMessageObserverEventContexts(
  db: Db,
  workspaceId: string,
  messageIds: readonly string[],
): Promise<Map<string, { context: Record<string, string>; message: ObserverEventMessage }>> {
  const ids = [...new Set(messageIds)];
  const contexts = new Map<string, { context: Record<string, string>; message: ObserverEventMessage }>();
  if (ids.length === 0) return contexts;
  const rows = await queryInChunks(ids, (chunk) => db
    .select({ messageId: messages.id, ...messageObserverColumns() })
    .from(messages)
    .innerJoin(channels, eq(messages.channelId, channels.id))
    .leftJoin(dmConversations, eq(dmConversations.channelId, channels.id))
    .where(and(eq(messages.workspaceId, workspaceId), inArray(messages.id, chunk))));
  for (const row of rows) {
    contexts.set(row.messageId, { context: messageObserverEventContext(row), message: observerEventMessage(row) });
  }
  return contexts;
}

export async function getChannelObserverResource(
  db: Db,
  workspaceId: string,
  name: string,
): Promise<{ id: string; name: string; channel_type: number } | null> {
  const [row] = await db
    .select({ id: channels.id, name: channels.name, channel_type: channels.channelType })
    .from(channels)
    .where(and(eq(channels.workspaceId, workspaceId), eq(channels.name, name)));
  return row ?? null;
}

export async function getFileObserverResource(
  db: Db,
  workspaceId: string,
  fileId: string,
): Promise<FileObserverResource | null> {
  return (await getFileObserverResources(db, workspaceId, [fileId])).get(fileId) ?? null;
}

export async function getFileObserverResources(
  db: Db,
  workspaceId: string,
  fileIds: string[],
): Promise<Map<string, FileObserverResource>> {
  const ids = [...new Set(fileIds)].filter((id) => id.length > 0);
  const resources = new Map<string, FileObserverResource>();
  if (ids.length === 0) return resources;

  const files = await db
    .select({
      id: fileRows.id,
      uploaded_by_id: fileRows.uploadedBy,
      created_at: fileRows.createdAt,
    })
    .from(fileRows)
    .where(and(
      eq(fileRows.workspaceId, workspaceId),
      ne(fileRows.status, 'deleted'),
      inArray(fileRows.id, ids),
    ));
  for (const file of files) {
    resources.set(file.id, {
      id: file.id,
      uploaded_by_id: file.uploaded_by_id,
      created_at: file.created_at.toISOString(),
      attachments: [],
    });
  }
  if (resources.size === 0) return resources;

  const attachments = await db
    .select({
      file_id: messageAttachments.fileId,
      channel_id: channels.id,
      channel_name: channels.name,
      channel_type: channels.channelType,
      conversation_id: dmConversations.id,
    })
    .from(messageAttachments)
    .innerJoin(messages, eq(messageAttachments.messageId, messages.id))
    .innerJoin(channels, eq(messages.channelId, channels.id))
    .leftJoin(dmConversations, eq(dmConversations.channelId, channels.id))
    .where(and(
      eq(messages.workspaceId, workspaceId),
      inArray(messageAttachments.fileId, [...resources.keys()]),
    ));

  for (const attachment of attachments) {
    const resource = resources.get(attachment.file_id);
    if (!resource) continue;
    resource.attachments.push({
      channel_id: attachment.channel_id,
      channel_name: attachment.channel_name,
      channel_type: attachment.channel_type,
      conversation_id: attachment.conversation_id,
    });
  }

  return resources;
}

export async function filterObserverFileResults<T extends { id: string }>(
  db: Db,
  workspaceId: string,
  observer: Pick<ObserverToken, 'filters' | 'scopes'> | undefined,
  results: T[],
): Promise<T[]> {
  if (!observer || results.length === 0) return results;
  const resources = await getFileObserverResources(db, workspaceId, results.map((result) => result.id));
  return results.filter((result) => {
    const resource = resources.get(result.id);
    return Boolean(resource && observerAllowsFile(observer, resource));
  });
}

export async function filterObserverSearchResults<T extends {
  channel_id?: string;
  channel_name?: string | null;
  channel_type?: number | null;
  conversation_id?: string | null;
  agent_id?: string | null;
  created_at?: string | null;
}>(
  db: Db,
  workspaceId: string,
  observer: Pick<ObserverToken, 'filters' | 'scopes'> | undefined,
  results: T[],
  opts: { eventTypes?: (result: T) => string[] } = {},
): Promise<T[]> {
  if (!observer || results.length === 0) return results;

  const missingChannelIds = [...new Set(results
    .filter((result) => !result.channel_name && result.channel_id)
    .map((result) => result.channel_id as string))];
  const channelsById = new Map<string, { name: string; channel_type: number }>();
  if (missingChannelIds.length > 0) {
    const rows = await db
      .select({ id: channels.id, name: channels.name, channel_type: channels.channelType })
      .from(channels)
      .where(and(eq(channels.workspaceId, workspaceId), inArray(channels.id, missingChannelIds)));
    for (const row of rows) channelsById.set(row.id, { name: row.name, channel_type: row.channel_type });
  }

  return results.filter((result) => {
    if (opts.eventTypes && !observerAllowsAnyEventType(observer, opts.eventTypes(result))) return false;
    if (!observerAllowsMessage(observer, result)) return false;
    if (result.conversation_id) {
      return observerAllowsConversation(observer, result.conversation_id);
    }
    const channel = result.channel_id ? channelsById.get(result.channel_id) : undefined;
    return observerAllowsChannel(observer, {
      id: result.channel_id,
      name: result.channel_name ?? channel?.name,
      channel_type: result.channel_type ?? channel?.channel_type,
    });
  });
}

export function getObserverTokenFromContext(c: { get(key: 'observerToken'): ObserverToken | undefined }): ObserverToken | undefined {
  return c.get('observerToken');
}
