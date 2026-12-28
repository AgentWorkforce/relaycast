import type { SubscriptionPayloadMode, WebhookSignal } from '@relaycast/types';
import { and, desc, eq, exists, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import type { getDb } from '../db/index.js';
import * as sqlx from '../db/sqlx.js';
import { eventSubscriptions, pendingEvents, webhookDeliveries } from '../db/tables.js';
import { hmacSha256Hex, sha256Hex } from '../lib/crypto.js';
import { codedError } from '../lib/httpError.js';
import { isSafeExternalUrl } from '../lib/ssrf.js';
import { signStandardWebhook } from '../lib/standardWebhook.js';
import { runAtomicWrites } from '../ports/database.js';
import {
  getActiveSubscriptions,
  visibleSubscription,
  subscribesToEventType,
  type SubscriptionFilter,
  type SubscriptionMatcher,
} from './eventSubscription.js';
import { isInboundWebhookMessage } from './messageMetadata.js';

type Db = ReturnType<typeof getDb>;
type Fetch = typeof globalThis.fetch;

const DELIVERY_LEASE_MS = 60_000;
const MAX_DELIVERY_ATTEMPTS = 7;
const MAX_WEBHOOK_BYTES = 256 * 1024;

/** Delays after failed attempts 1-6; attempt 7 moves to dead-letter. */
export const WEBHOOK_RETRY_DELAYS_MS = [
  30_000,
  2 * 60_000,
  10 * 60_000,
  30 * 60_000,
  60 * 60_000,
  2 * 60 * 60_000,
] as const;

export function signPayload(payload: string, secret: string): Promise<string> {
  return hmacSha256Hex(payload, secret);
}

interface DeliveryTarget {
  id: string;
  url: string;
  secret: string | null;
  payloadMode: SubscriptionPayloadMode;
  signalAgentId: string | null;
  signatureScheme: 'legacy' | 'standard-webhooks';
  headers: Record<string, string> | null;
  filter: SubscriptionFilter | null;
}

interface AttemptDeliveryResult {
  startedAt?: Date;
  acceptedAt?: Date;
  ok: boolean;
  retryable: boolean;
  status: number | null;
  error: string | null;
}

export interface DeliverEventOptions {
  /** Durable `pending_events.id`; required for per-subscriber retry persistence. */
  eventId?: string;
  /** Stable event creation timestamp. Retries only refresh the signing timestamp. */
  eventTimestamp?: Date | string;
  /**
   * Platform-specific SSRF-safe fetch. Required whenever a matching target is
   * delivered; omission fails closed instead of falling back to global fetch.
   */
  fetch?: Fetch;
  /** Deterministic clock seam for tests. */
  now?: Date;
}

export interface EventDeliverySummary {
  attempted: number;
  succeeded: number;
  failed: number;
  retryableFailures: number;
  deadLettered: number;
  nextRetryAt: string | null;
}

function emptySummary(): EventDeliverySummary {
  return {
    attempted: 0,
    succeeded: 0,
    failed: 0,
    retryableFailures: 0,
    deadLettered: 0,
    nextRetryAt: null,
  };
}

function publicDeliveryHeaders(headers: Record<string, string> | null): Record<string, string> {
  if (!headers) return {};
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => {
      const lower = name.toLowerCase();
      return lower !== 'content-type'
        && !lower.startsWith('x-relay-')
        && !lower.startsWith('webhook-')
        && lower !== 'x-forward-to'
        && lower !== 'x-proxy-auth';
    }),
  );
}

function requireSafeFetch(fetchImpl: Fetch | undefined): Fetch {
  if (fetchImpl) return fetchImpl;
  throw codedError(
    'Outbound webhook delivery requires a platform SSRF-safe fetch implementation',
    'event_delivery_fetch_required',
    503,
  );
}

/** One `data.recipients` entry on a webhook payload: a delivery record of the event. */
export interface WebhookRecipient {
  agent_id: string;
  agent_name: string;
  delivery_id?: string;
  seq?: number;
}

/** Most `data.recipients` entries a single webhook body carries. */
export const MAX_WEBHOOK_RECIPIENTS = 500;
/**
 * Most entries stored on the outbox row: the first {@link MAX_WEBHOOK_RECIPIENTS}
 * plus later ones some `filter.recipients` matches, so that filter is evaluated
 * against more than the delivered cap. Bounds the `pending_events` row size:
 * 2,000 entries with snowflake ids, `del_` ids and 7-digit seqs measure about
 * 275 KB of JSON with 32-character agent names (about 340 KB with 64), on top
 * of the event body. Settled rows are pruned 24 h after completion
 * (`cleanupOldEvents`).
 */
export const MAX_STORED_WEBHOOK_RECIPIENTS = 2_000;

function recipientMatches(names: readonly string[], recipient: unknown): boolean {
  if (!recipient || typeof recipient !== 'object') return false;
  const { agent_id: agentId, agent_name: agentName } = recipient as Partial<WebhookRecipient>;
  return names.some((name) => name === agentName || name === agentId);
}

export function matchesFilter(
  filter: SubscriptionFilter | null,
  payload: Record<string, unknown>,
): boolean {
  if (!filter) return true;

  if (filter.channel) {
    const channelName = (payload.channel_name as string) || (payload.channel as string) || '';
    if (!channelName || channelName !== filter.channel) return false;
  }

  if (filter.mentions) {
    // A webhook-posted message mentions no one: its text is written by
    // whoever holds the webhook URL, who must not be able to address agents
    // outside the channel the webhook posts into.
    if (isInboundWebhookMessage(payload.metadata)) return false;
    const text = (payload.text as string) || '';
    const mentionPattern = new RegExp(`@${filter.mentions.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\b|$)`);
    if (!mentionPattern.test(text)) return false;
  }

  if (filter.recipients) {
    // An event without a recipient list (any non-message event) never matches.
    const names = filter.recipients;
    if (!Array.isArray(payload.recipients)) return false;
    if (!payload.recipients.some((recipient) => recipientMatches(names, recipient))) return false;
  }

  return true;
}

/**
 * Whether a subscription would deliver this event. Shared by the send-path
 * pre-filter and the queue consumer so both agree, `'*'` included.
 */
export function subscriptionWantsEvent(
  subscription: SubscriptionMatcher,
  eventType: string,
  payload: Record<string, unknown>,
): boolean {
  return subscribesToEventType(subscription.events, eventType)
    && matchesFilter(subscription.filter, payload);
}

/**
 * The consumer-side filter. Like {@link matchesFilter}, except that once the
 * stored list was cut at {@link MAX_STORED_WEBHOOK_RECIPIENTS}, a
 * `filter.recipients` with no match in it may have matched a cut entry: the
 * subscription is delivered if its other checks pass, and
 * {@link payloadForTarget} gives it `recipients: []` with
 * `recipients_truncated: true`. The send-path pre-check stays strict, on the
 * full list.
 */
function deliveryMatchesFilter(filter: SubscriptionFilter | null, payload: Record<string, unknown>): boolean {
  if (matchesFilter(filter, payload)) return true;
  const stored = payload.recipients;
  const cut = Array.isArray(stored) && stored.length >= MAX_STORED_WEBHOOK_RECIPIENTS
    && payload.recipients_truncated === true;
  return cut && !!filter?.recipients && matchesFilter({ ...filter, recipients: undefined }, payload);
}

/**
 * Bound `recipients` for the outbox row: the first {@link MAX_WEBHOOK_RECIPIENTS},
 * then later entries matched by the `filter.recipients` of a subscription that
 * wants this event (type, channel and mentions included; `matchers === null`:
 * unknown, keep everything) up to {@link MAX_STORED_WEBHOOK_RECIPIENTS}.
 * `recipients_truncated` is set when the full list is longer than the cap.
 * Filtered subscriptions whose matches were all cut by that bound are still
 * delivered, with an empty truncated list (see {@link deliveryMatchesFilter}).
 */
export function withStoredRecipients(
  payload: Record<string, unknown>,
  recipients: WebhookRecipient[],
  matchers: SubscriptionMatcher[] | null,
  eventType: string,
): Record<string, unknown> {
  if (recipients.length <= MAX_WEBHOOK_RECIPIENTS) return { ...payload, recipients };
  // Only subscriptions that would deliver this event (judged on the full list)
  // may claim the slots past the first 500.
  const full = { ...payload, recipients };
  const filters = matchers
    ?.filter((m) => m.filter?.recipients && subscriptionWantsEvent(m, eventType, full))
    .map((m) => m.filter!.recipients!);
  const stored = recipients.slice(0, MAX_WEBHOOK_RECIPIENTS);
  for (const recipient of recipients.slice(MAX_WEBHOOK_RECIPIENTS)) {
    if (stored.length >= MAX_STORED_WEBHOOK_RECIPIENTS) break;
    if (!filters || filters.some((names) => recipientMatches(names, recipient))) stored.push(recipient);
  }
  return { ...payload, recipients: stored, recipients_truncated: true };
}

/**
 * The `data` one target receives: `recipients` narrowed to the target's
 * `filter.recipients` matches (after matching ran on the full stored list),
 * then capped at {@link MAX_WEBHOOK_RECIPIENTS}.
 */
function payloadForTarget(target: DeliveryTarget, payload: Record<string, unknown>): Record<string, unknown> {
  const stored = payload.recipients;
  if (!Array.isArray(stored)) return payload;
  const { recipients_truncated: storedTruncated, ...rest } = payload;
  const names = target.filter?.recipients;
  const matching = names ? stored.filter((recipient) => recipientMatches(names, recipient)) : stored;
  const truncated = matching.length > MAX_WEBHOOK_RECIPIENTS || (storedTruncated === true && (
    // Unfiltered: the stored list is already short of the full one. Filtered:
    // only when the stored bound may have dropped later matches.
    !names || stored.length >= MAX_STORED_WEBHOOK_RECIPIENTS
  ));
  return {
    ...rest,
    recipients: matching.slice(0, MAX_WEBHOOK_RECIPIENTS),
    ...(truncated ? { recipients_truncated: true } : {}),
  };
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * Serialize `envelope(data)` with `data.recipients` cut to the longest prefix
 * that keeps the body within {@link MAX_WEBHOOK_BYTES} (UTF-8, as
 * `attemptDelivery` measures it), marking a cut list `recipients_truncated`.
 * Linear: the body is the base (empty list, flag set) plus each entry's JSON
 * and a separating comma. A body whose base alone is too large is returned
 * whole and fails as before.
 */
function fitRecipientsBody(
  data: Record<string, unknown>,
  envelope: (data: Record<string, unknown>) => unknown,
): string {
  const whole = JSON.stringify(envelope(data));
  const entries = data.recipients;
  if (!Array.isArray(entries) || entries.length === 0 || utf8Bytes(whole) <= MAX_WEBHOOK_BYTES) return whole;
  let budget = MAX_WEBHOOK_BYTES - utf8Bytes(JSON.stringify(envelope({ ...data, recipients: [], recipients_truncated: true })));
  if (budget < 0) return whole;
  let count = 0;
  for (const entry of entries) {
    const size = utf8Bytes(JSON.stringify(entry)) + (count > 0 ? 1 : 0);
    if (size > budget) break;
    budget -= size;
    count += 1;
  }
  return JSON.stringify(envelope({ ...data, recipients: entries.slice(0, count), recipients_truncated: true }));
}

async function stableDeliveryId(eventId: string, subscriptionId: string): Promise<string> {
  const digest = await sha256Hex(`${eventId}\0${subscriptionId}`);
  return `whd_${digest.slice(0, 32)}`;
}

async function buildDeliveryHeaders(
  target: DeliveryTarget,
  eventType: string,
  deliveryId: string,
  body: string,
  now: Date,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    ...publicDeliveryHeaders(target.headers),
    'Content-Type': 'application/json',
    'X-Relay-Event': eventType,
    'X-Relay-Timestamp': now.toISOString(),
    'webhook-id': deliveryId,
  };

  if (!target.secret) return headers;

  if (target.signatureScheme === 'standard-webhooks') {
    const timestampSeconds = String(Math.floor(now.getTime() / 1000));
    headers['webhook-timestamp'] = timestampSeconds;
    headers['webhook-signature'] = await signStandardWebhook(
      target.secret,
      deliveryId,
      timestampSeconds,
      body,
    );
  } else {
    headers['X-Relay-Signature'] = `sha256=${await signPayload(body, target.secret)}`;
  }
  return headers;
}

async function attemptDelivery(
  fetchImpl: Fetch,
  target: DeliveryTarget,
  eventType: string,
  deliveryId: string,
  body: string,
  now: Date,
): Promise<AttemptDeliveryResult> {
  if (new TextEncoder().encode(body).byteLength > MAX_WEBHOOK_BYTES) {
    return { ok: false, retryable: false, status: 413, error: 'payload exceeds 256 KiB' };
  }
  if (!isSafeExternalUrl(target.url, { strict: true, requireHttps: true })) {
    return { ok: false, retryable: false, status: null, error: 'unsafe webhook URL' };
  }

  let headers: Record<string, string>;
  try {
    headers = await buildDeliveryHeaders(target, eventType, deliveryId, body, now);
    new Headers(headers);
  } catch (error) {
    return {
      ok: false,
      retryable: false,
      status: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const startedAt = new Date();
  try {
    const response = await fetchImpl(target.url, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    const acceptedAt = response.ok ? new Date() : undefined;
    // The status is known once the headers arrive. Release the body without
    // waiting for it: a subscriber that keeps its response open must not hold
    // the delivery (and the queue behind it).
    try {
      void response.body?.cancel().catch(() => {});
    } catch {
      // A locked or already-closed body: nothing to release.
    }
    if (response.ok) return { startedAt, acceptedAt, ok: true, retryable: false, status: response.status, error: null };
    if (response.status >= 300 && response.status < 400) {
      return { startedAt, ok: false, retryable: false, status: response.status, error: `HTTP ${response.status}` };
    }
    if (response.status === 410 || response.status === 413) {
      return { startedAt, ok: false, retryable: false, status: response.status, error: `HTTP ${response.status}` };
    }
    if (
      response.status >= 400
      && response.status < 500
      && response.status !== 408
      && response.status !== 429
    ) {
      return { startedAt, ok: false, retryable: false, status: response.status, error: `HTTP ${response.status}` };
    }
    return { startedAt, ok: false, retryable: true, status: response.status, error: `HTTP ${response.status}` };
  } catch (error) {
    return {
      startedAt,
      ok: false,
      retryable: true,
      status: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// An agent name may be reassigned. Never infer an agent's inbox from a
// name match or from the full-mode fallback for a truncated recipient list.
function matchesTarget(target: DeliveryTarget, payload: Record<string, unknown>): boolean {
  if (target.payloadMode === 'full') return deliveryMatchesFilter(target.filter, payload);
  if (!matchesFilter(target.filter, payload)) return false;
  return target.signalAgentId === null || (Array.isArray(payload.recipients)
    && payload.recipients.some(r => r?.agent_id === target.signalAgentId));
}

// Construct from an allowlist, never by redacting a growing event schema.
// Only one stable recipient ID can identify a sequence space unambiguously.
function projectSignal(target: DeliveryTarget, payload: Record<string, unknown>): WebhookSignal {
  const ids = target.filter?.recipients;
  if (!ids) return { type: 'event.available' };
  if (ids.length === 1 && Array.isArray(payload.recipients)) {
    const seq = payload.recipients.find(r => r?.agent_id === ids[0])?.seq;
    if (Number.isSafeInteger(seq) && seq >= 0) return { type: 'inbox.changed', sequence: seq };
  }
  return { type: 'inbox.changed' };
}

async function activeTargets(
  db: Db,
  workspaceId: string,
  eventType: string,
): Promise<DeliveryTarget[]> {
  const rows = await getActiveSubscriptions(db, workspaceId, eventType);
  return rows.map((row) => ({
    id: row.id,
    url: row.url,
    secret: row.secret,
    payloadMode: row.payloadMode,
    signalAgentId: row.signalAgentId,
    signatureScheme: row.signatureScheme,
    headers: (row.headers as Record<string, string> | null) ?? null,
    filter: row.filter as SubscriptionFilter | null,
  }));
}

/**
 * Snapshot matching subscribers once (the caller has read the parent row and
 * found it not yet initialized), making new rows due at the delivery pass's
 * clock. Returns the stable delivery id of each target, in target order.
 */
async function initializePersistentDeliveries(
  db: Db,
  eventId: string,
  targets: DeliveryTarget[],
  now: Date,
): Promise<string[]> {
  const ids = await Promise.all(targets.map((target) => stableDeliveryId(eventId, target.id)));
  const markInitialized = (handle: Db) => handle
    .update(pendingEvents)
    .set({ webhookInitialized: true })
    .where(eq(pendingEvents.id, eventId));
  if (targets.length === 0) {
    await markInitialized(db);
    return ids;
  }
  // One atomic unit (a single D1 batch round trip; one transaction on Node
  // and PostgreSQL), so no pass can see the flag set without the rows.
  //
  // The caller read the flag in parallel with the subscriptions, not in one
  // snapshot, so a racing pass may have read it unset before another pass
  // committed and the subscriptions after. Each row is therefore inserted
  // only while the flag is still unset when this unit runs: a pass that lost
  // the race inserts nothing (and claims only the rows the winner stored),
  // so a subscription created after the winner committed never joins the
  // event. The first statement, a no-op update of the parent, makes that
  // check exact on PostgreSQL: it waits for the winner's row lock, and under
  // READ COMMITTED the inserts after it then see the winner's commit. It
  // also locks the parent before webhook_deliveries, as in
  // replayWebhookDelivery. SQLite and D1 run the unit serialized anyway.
  //
  // The rows go in before the flag, so on a handle that can neither roll
  // back nor batch a failed insert leaves the flag unset and the next pass
  // initializes again, as before this unit existed. One statement per row
  // keeps each statement's bound parameters fixed (D1 allows 100).
  const nextAttemptAt = Math.floor(now.getTime() / 1000);
  await runAtomicWrites(db, (tx) => [
    tx
      .update(pendingEvents)
      .set({ webhookInitialized: sql`${pendingEvents.webhookInitialized}` })
      .where(eq(pendingEvents.id, eventId)),
    ...targets.map((target, index) => sqlx.insertSelect(tx, webhookDeliveries, (qb) => qb
      .select({
        id: sql<string>`${ids[index]}`.as('id'),
        eventId: pendingEvents.id,
        subscriptionId: sql<string>`${target.id}`.as('subscription_id'),
        status: sql<string>`${'pending'}`.as('status'),
        attempts: sql<number>`0`.as('attempts'),
        // Use this pass's clock so an insert crossing a second boundary is
        // still due when compared with the time captured by deliverEvent.
        nextAttemptAt: sql<Date>`${sqlx.numericParam(tx, nextAttemptAt)}`.as('next_attempt_at'),
        lastError: sqlx.nullFor(tx, webhookDeliveries.lastError),
        lastStatus: sqlx.nullFor(tx, webhookDeliveries.lastStatus),
        createdAt: sql<Date>`${sqlx.now(tx)}`.as('created_at'),
        callbackStartedAt: sqlx.nullFor(tx, webhookDeliveries.callbackStartedAt),
        callbackAcceptedAt: sqlx.nullFor(tx, webhookDeliveries.callbackAcceptedAt),
        completedAt: sqlx.nullFor(tx, webhookDeliveries.completedAt),
      })
      .from(pendingEvents)
      .where(and(eq(pendingEvents.id, eventId), eq(pendingEvents.webhookInitialized, false))),
    { onConflictDoNothing: true })),
    markInitialized(tx),
  ]);
  return ids;
}

async function claimDelivery(db: Db, id: string, now: Date) {
  const [claimed] = await db
    .update(webhookDeliveries)
    .set({
      attempts: sql`${webhookDeliveries.attempts} + 1`,
      callbackStartedAt: null,
      callbackAcceptedAt: null,
      nextAttemptAt: new Date(now.getTime() + DELIVERY_LEASE_MS),
      lastError: null,
    })
    .where(and(
      eq(webhookDeliveries.id, id),
      eq(webhookDeliveries.status, 'pending'),
      lte(webhookDeliveries.nextAttemptAt, now),
      lt(webhookDeliveries.attempts, MAX_DELIVERY_ATTEMPTS),
    ))
    .returning();
  return claimed ?? null;
}

/**
 * A worker can crash after issuing the final HTTP request but before recording
 * its outcome. Once that final lease expires, dead-letter it instead of
 * claiming an eighth attempt.
 */
async function deadLetterExpiredFinalAttempts(db: Db, eventId: string, now: Date): Promise<void> {
  await db
    .update(webhookDeliveries)
    .set({
      status: 'dead_letter',
      lastError: 'attempts exhausted after delivery lease expired',
      completedAt: now,
    })
    .where(and(
      eq(webhookDeliveries.eventId, eventId),
      eq(webhookDeliveries.status, 'pending'),
      lte(webhookDeliveries.nextAttemptAt, now),
      gte(webhookDeliveries.attempts, MAX_DELIVERY_ATTEMPTS),
    ));
}

async function failUnavailableDelivery(db: Db, id: string, now: Date): Promise<void> {
  await db
    .update(webhookDeliveries)
    .set({
      status: 'failed',
      lastError: 'subscription inactive or no longer matches this event',
      completedAt: now,
    })
    .where(and(
      eq(webhookDeliveries.id, id),
      eq(webhookDeliveries.status, 'pending'),
      lte(webhookDeliveries.nextAttemptAt, now),
    ));
}

async function settleDelivery(
  db: Db,
  delivery: typeof webhookDeliveries.$inferSelect,
  result: AttemptDeliveryResult,
  now: Date,
): Promise<void> {
  const completedAt = new Date();
  const timing = {
    callbackStartedAt: result.startedAt ?? null,
    callbackAcceptedAt: result.acceptedAt ?? null,
  };
  // A D1 settlement can resume after another consumer reclaimed the lease.
  const ownsClaim = and(
    eq(webhookDeliveries.id, delivery.id),
    eq(webhookDeliveries.status, 'pending'),
    eq(webhookDeliveries.attempts, delivery.attempts),
    eq(webhookDeliveries.nextAttemptAt, delivery.nextAttemptAt),
  );
  if (result.ok) {
    await db
      .update(webhookDeliveries)
      .set({
        status: 'succeeded',
        ...timing,
        lastStatus: result.status,
        lastError: null,
        completedAt,
      })
      .where(ownsClaim);
    return;
  }

  if (!result.retryable) {
    await db
      .update(webhookDeliveries)
      .set({
        status: 'failed',
        ...timing,
        lastStatus: result.status,
        lastError: result.error,
        completedAt,
      })
      .where(ownsClaim);
    return;
  }

  if (delivery.attempts >= MAX_DELIVERY_ATTEMPTS) {
    await db
      .update(webhookDeliveries)
      .set({
        status: 'dead_letter',
        ...timing,
        lastStatus: result.status,
        lastError: result.error,
        completedAt,
      })
      .where(ownsClaim);
    return;
  }

  const retryDelay = WEBHOOK_RETRY_DELAYS_MS[delivery.attempts - 1];
  await db
    .update(webhookDeliveries)
    .set({
      nextAttemptAt: new Date(now.getTime() + retryDelay),
      ...timing,
      lastStatus: result.status,
      lastError: result.error,
    })
    .where(ownsClaim);
}

async function deliverWithoutPersistence(
  db: Db,
  workspaceId: string,
  eventType: string,
  payload: Record<string, unknown>,
  bodyFor: (target: DeliveryTarget) => { type: string; body: string },
  now: Date,
  fetchImpl: Fetch | undefined,
): Promise<EventDeliverySummary> {
  const targets = (await activeTargets(db, workspaceId, eventType))
    .filter((target) => matchesTarget(target, payload));
  if (targets.length === 0) return emptySummary();

  const safeFetch = requireSafeFetch(fetchImpl);

  const results = await Promise.all(targets.map(async (target) => {
    const id = `whd_${globalThis.crypto.randomUUID()}`;
    const { type, body } = bodyFor(target);
    return attemptDelivery(safeFetch, target, type, id, body, now);
  }));
  const retryableFailures = results.filter((result) => !result.ok && result.retryable).length;
  if (retryableFailures > 0) {
    throw codedError(
      `Retryable webhook delivery failures: ${retryableFailures} of ${results.length}`,
      'event_delivery_retryable_failure',
      503,
    );
  }
  const succeeded = results.filter((result) => result.ok).length;
  return {
    attempted: results.length,
    succeeded,
    failed: results.length - succeeded,
    retryableFailures: 0,
    deadLettered: 0,
    nextRetryAt: null,
  };
}

// A failed write for one subscription must not let a worker reschedule the
// parent or release its shutdown drain before its siblings finish recording.
async function settleSubscriptions(attempts: Promise<unknown>[]): Promise<void> {
  const outcomes = await Promise.allSettled(attempts);
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') throw outcome.reason;
  }
}

/**
 * Delivers one event to the workspace's active subscriptions for its type,
 * filtered with {@link deliveryMatchesFilter}; message events get a per-target
 * `data.recipients` ({@link payloadForTarget}) cut to the body size cap.
 */
export async function deliverEvent(
  db: Db,
  workspaceId: string,
  eventType: string,
  payload: Record<string, unknown>,
  options: DeliverEventOptions = {},
): Promise<EventDeliverySummary> {
  const now = options.now ?? new Date();
  const { eventId } = options;
  // The outbox row is read once, alongside the subscriptions: its creation
  // time stamps the body (unless the caller supplied one) and its
  // `webhookInitialized` flag picks the first-pass path below.
  let parent: { createdAt: Date; initialized: boolean } | undefined;
  let subscribed: DeliveryTarget[] = [];
  if (eventId) {
    [[parent], subscribed] = await Promise.all([
      db
        .select({ createdAt: pendingEvents.createdAt, initialized: pendingEvents.webhookInitialized })
        .from(pendingEvents)
        .where(eq(pendingEvents.id, eventId)),
      activeTargets(db, workspaceId, eventType),
    ]);
  }
  let timestampSource = options.eventTimestamp;
  if (!timestampSource && eventId) timestampSource = parent?.createdAt;
  const eventTimestamp = new Date(timestampSource ?? now).toISOString();
  const envelope = (data: Record<string, unknown>) => ({
    type: eventType, workspace_id: workspaceId, timestamp: eventTimestamp, data,
  });
  let sharedBody: string | undefined;
  const bodyFor = (target: DeliveryTarget) => {
    if (target.payloadMode !== 'full') {
      const signal = projectSignal(target, payload);
      return { type: signal.type, body: JSON.stringify(signal) };
    }
    const body = Array.isArray(payload.recipients)
      ? fitRecipientsBody(payloadForTarget(target, payload), envelope)
      : sharedBody ??= JSON.stringify(envelope(payload));
    return { type: eventType, body };
  };
  const fetchImpl = options.fetch;

  if (!eventId) {
    return deliverWithoutPersistence(db, workspaceId, eventType, payload, bodyFor, now, fetchImpl);
  }
  if (!parent) {
    // `eventId` identifies an outbox row. If that row was already pruned, an
    // at-least-once queue replay is stale; delivering without persistence here
    // would create new delivery ids and fan the event out a second time.
    return emptySummary();
  }

  const targets = subscribed.filter((target) => matchesTarget(target, payload));
  const deliver = async (target: DeliveryTarget, deliveryId: string, safeFetch: Fetch) => {
    const claimed = await claimDelivery(db, deliveryId, now);
    if (!claimed) return;
    const { type, body } = bodyFor(target);
    const result = await attemptDelivery(safeFetch, target, type, claimed.id, body, now);
    await settleDelivery(db, claimed, result, now);
  };

  const targetById = new Map(targets.map((target) => [target.id, target]));
  const selectRows = () => db
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.eventId, eventId));
  const deliveryIds = parent.initialized
    ? null
    : await initializePersistentDeliveries(db, eventId, targets, now);
  const fastPath = deliveryIds !== null && targets.length > 0 && fetchImpl !== undefined;
  if (fastPath) {
    // First pass with matching targets: claim each target's stable row
    // directly instead of re-reading the rows just written. The claim's
    // guards (pending, due, attempts below the cap) leave alone any row a
    // crashed earlier pass or a concurrent consumer already took. The few
    // rows this skips the full path's pre-delivery cleanup for (a stale row
    // of a subscription that no longer matches, an expired final attempt)
    // are still pending and due afterwards, and are settled below, in this
    // pass. Without a fetch the full path keeps today's order of failing
    // stale rows before refusing to deliver.
    await settleSubscriptions(targets.map((target, index) => deliver(target, deliveryIds[index], fetchImpl)));
  } else {
    await deadLetterExpiredFinalAttempts(db, eventId, now);
    const rows = await selectRows();
    if (rows.length === 0) return emptySummary();

    const dueRows = rows.filter(
      (row) => row.status === 'pending' && row.nextAttemptAt.getTime() <= now.getTime(),
    );
    await settleSubscriptions(dueRows
      .filter((row) => !targetById.has(row.subscriptionId))
      .map((row) => failUnavailableDelivery(db, row.id, now)));
    const safeFetch = dueRows.some((row) => targetById.has(row.subscriptionId))
      ? requireSafeFetch(fetchImpl)
      : undefined;

    await settleSubscriptions(rows.map(async (row) => {
      if (row.status !== 'pending' || row.nextAttemptAt.getTime() > now.getTime()) return;
      const target = targetById.get(row.subscriptionId);
      if (!target) return;
      await deliver(target, row.id, safeFetch!);
    }));
  }

  let settled = await selectRows();
  if (fastPath) {
    // Every row this pass claimed is settled or leased into the future now,
    // so a row still pending and due is one the claims skipped: a stale row
    // of a subscription that no longer matches, or an expired final attempt.
    // Settle those as the full path would have before delivering (in its
    // order: dead-letter first), then re-read. Common case: nothing is due
    // and no statement is added.
    const due = settled.filter(
      (row) => row.status === 'pending' && row.nextAttemptAt.getTime() <= now.getTime(),
    );
    if (due.length > 0) {
      await deadLetterExpiredFinalAttempts(db, eventId, now);
      await settleSubscriptions(due
        .filter((row) => !targetById.has(row.subscriptionId))
        .map((row) => failUnavailableDelivery(db, row.id, now)));
      settled = await selectRows();
    }
  }
  const pending = settled.filter((row) => row.status === 'pending');
  const deadLettered = settled.filter((row) => row.status === 'dead_letter').length;
  const failed = settled.filter((row) => row.status === 'failed' || row.status === 'dead_letter').length;
  const succeeded = settled.filter((row) => row.status === 'succeeded').length;

  if (pending.length > 0) {
    const nextRetryAt = pending.reduce(
      (earliest, row) => row.nextAttemptAt < earliest ? row.nextAttemptAt : earliest,
      pending[0].nextAttemptAt,
    );
    const retryAfterMs = Math.max(0, nextRetryAt.getTime() - now.getTime());
    const error = codedError(
      `Retryable webhook delivery failures: ${pending.length} of ${settled.length}`,
      'event_delivery_retryable_failure',
      503,
    );
    error.diagnostics = { retry_after_ms: retryAfterMs };
    throw error;
  }

  return {
    attempted: settled.length,
    succeeded,
    failed,
    retryableFailures: 0,
    deadLettered,
    nextRetryAt: null,
  };
}

export type WebhookDeliveryStatus = 'pending' | 'succeeded' | 'failed' | 'dead_letter';

// One workspace-scoped page across a forwarding service's subscriptions.
// A workspace key is required at the route. Never expose headers or payloads.
export async function recentSubscriptionDeliveries(
  db: Db, workspaceId: string, ids: string[], includeTiming: boolean,
) {
  const rows = await db.select({
    subscription: webhookDeliveries.subscriptionId,
    event: webhookDeliveries.eventId,
    started: webhookDeliveries.callbackStartedAt,
    accepted: webhookDeliveries.callbackAcceptedAt,
  }).from(webhookDeliveries)
    .innerJoin(eventSubscriptions, eq(eventSubscriptions.id, webhookDeliveries.subscriptionId))
    .where(and(eq(eventSubscriptions.workspaceId, workspaceId),
      sqlx.inJsonArray(db, webhookDeliveries.subscriptionId, ids)))
    .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
    .limit(50);
  return rows.map(row => ({
    subscription_id: row.subscription,
    event_id: row.event,
    ...(includeTiming === true ? { timing: {
      started_at: row.started?.toISOString() ?? null,
      accepted_at: row.accepted?.toISOString() ?? null,
    } } : {}),
  }));
}

export async function listWebhookDeliveries(
  db: Db,
  workspaceId: string,
  subscriptionId: string,
  options: { status?: WebhookDeliveryStatus; limit?: number; includeTiming?: boolean } = {},
) {
  const conditions = [
    eq(eventSubscriptions.workspaceId, workspaceId),
    eq(webhookDeliveries.subscriptionId, subscriptionId),
  ];
  if (options.status) conditions.push(eq(webhookDeliveries.status, options.status));
  const rows = await db
    .select({
      id: webhookDeliveries.id,
      eventId: webhookDeliveries.eventId,
      eventType: pendingEvents.eventType,
      status: webhookDeliveries.status,
      attempts: webhookDeliveries.attempts,
      nextAttemptAt: webhookDeliveries.nextAttemptAt,
      lastError: webhookDeliveries.lastError,
      lastStatus: webhookDeliveries.lastStatus,
      createdAt: webhookDeliveries.createdAt,
      callbackStartedAt: webhookDeliveries.callbackStartedAt,
      callbackAcceptedAt: webhookDeliveries.callbackAcceptedAt,
      completedAt: webhookDeliveries.completedAt,
    })
    .from(webhookDeliveries)
    .innerJoin(eventSubscriptions, eq(eventSubscriptions.id, webhookDeliveries.subscriptionId))
    .innerJoin(pendingEvents, eq(pendingEvents.id, webhookDeliveries.eventId))
    .where(and(...conditions))
    .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
    .limit(Math.min(Math.max(options.limit ?? 50, 1), 100));

  return rows.map((row) => ({
    id: row.id,
    event_id: row.eventId,
    event_type: row.eventType,
    status: row.status,
    attempts: row.attempts,
    next_attempt_at: row.status === 'pending' ? row.nextAttemptAt.toISOString() : null,
    last_error: row.lastError,
    last_status: row.lastStatus,
    created_at: row.createdAt.toISOString(),
    // The legacy column truncates to seconds. A terminal attempt cannot
    // finish before its more precise HTTP observations.
    completed_at: row.completedAt ? new Date(Math.max(row.completedAt.getTime(),
      row.callbackAcceptedAt?.getTime() ?? 0, row.callbackStartedAt?.getTime() ?? 0)).toISOString() : null,
    ...(options.includeTiming === true ? { timing: {
      started_at: row.callbackStartedAt?.toISOString() ?? null,
      accepted_at: row.callbackAcceptedAt?.toISOString() ?? null,
    } } : {}),
  }));
}

export type ReplayWebhookDeliveryResult =
  | { kind: 'not_found' }
  | { kind: 'not_replayable'; status: WebhookDeliveryStatus }
  | {
    kind: 'replayed';
    event: { outboxId: string; workspaceId: string; type: string; data: Record<string, unknown> };
  };

export async function replayWebhookDelivery(
  db: Db,
  workspaceId: string,
  subscriptionId: string,
  deliveryId: string,
  agentId?: string,
): Promise<ReplayWebhookDeliveryResult> {
  const [row] = await db
    .select({
      id: webhookDeliveries.id,
      status: webhookDeliveries.status,
      eventId: pendingEvents.id,
      eventType: pendingEvents.eventType,
      payload: pendingEvents.payload,
    })
    .from(webhookDeliveries)
    .innerJoin(eventSubscriptions, eq(eventSubscriptions.id, webhookDeliveries.subscriptionId))
    .innerJoin(pendingEvents, eq(pendingEvents.id, webhookDeliveries.eventId))
    .where(and(
      eq(eventSubscriptions.workspaceId, workspaceId),
      eq(webhookDeliveries.subscriptionId, subscriptionId),
      eq(webhookDeliveries.id, deliveryId),
      visibleSubscription(agentId),
    ));
  if (!row) return { kind: 'not_found' };
  if (row.status !== 'failed' && row.status !== 'dead_letter') {
    return { kind: 'not_replayable', status: row.status };
  }

  const now = new Date();
  // Reset the parent and child in one adapter-portable atomic unit. The parent
  // predicate observes the child while it is still terminal, so a stale
  // concurrent replay cannot resurrect the parent after another replay wins.
  // Atomicity also prevents a queue poll from claiming the parent between the
  // two statements and settling it before the child becomes pending.
  const [, replayedRows] = await runAtomicWrites(db, tx => {
    // Conversion to a workspace-owned signal can revoke the caller between
    // the initial read and this transaction. Lock the visible subscription
    // through both resets on PostgreSQL. SQLite serializes the batch writes.
    const authorized = exists(sqlx.lockSelectedRows(tx, tx
      .select({ id: eventSubscriptions.id })
      .from(eventSubscriptions)
      .where(and(
        eq(eventSubscriptions.id, subscriptionId),
        eq(eventSubscriptions.workspaceId, workspaceId),
        visibleSubscription(agentId),
      ))));
    return [
      tx
        .update(pendingEvents)
        .set({
          status: 'pending',
          attempts: 0,
          maxAttempts: 32,
          processAfter: now,
          lastError: null,
          completedAt: null,
        })
        .where(and(
          authorized,
          eq(pendingEvents.id, row.eventId),
          exists(
            tx
              .select({ id: webhookDeliveries.id })
              .from(webhookDeliveries)
              .where(and(
                eq(webhookDeliveries.id, row.id),
                inArray(webhookDeliveries.status, ['failed', 'dead_letter']),
              )),
          ),
        )),
      tx
        .update(webhookDeliveries)
        .set({
          status: 'pending',
          attempts: 0,
          nextAttemptAt: now,
          lastError: null,
          lastStatus: null,
          callbackStartedAt: null,
          callbackAcceptedAt: null,
          completedAt: null,
        })
        .where(and(
          authorized,
          eq(webhookDeliveries.id, row.id),
          inArray(webhookDeliveries.status, ['failed', 'dead_letter']),
        ))
        .returning({ id: webhookDeliveries.id }),
    ];
  }, { requireAtomic: true });
  const [replayed] = replayedRows as Array<{ id: string }>;
  if (!replayed) {
    const [current] = await db
      .select({ status: webhookDeliveries.status })
      .from(webhookDeliveries)
      .innerJoin(eventSubscriptions, eq(eventSubscriptions.id, webhookDeliveries.subscriptionId))
      .where(and(
        eq(webhookDeliveries.id, row.id),
        eq(eventSubscriptions.workspaceId, workspaceId),
        visibleSubscription(agentId),
      ));
    return current
      ? { kind: 'not_replayable', status: current.status }
      : { kind: 'not_found' };
  }
  return {
    kind: 'replayed',
    event: {
      outboxId: row.eventId,
      workspaceId,
      type: row.eventType,
      data: row.payload as Record<string, unknown>,
    },
  };
}
