import { tryNextAck } from './pgAckBatch.js';
import { replyIntentField } from './replyIntent.js';
import { nodeLivenessAuthority } from './nodeLiveness.js';
import { parseMessageMentions } from './mentions.js';
import { eq, and, asc, exists, isNull, isNotNull, inArray, lt, ne, not, notInArray, lte, gt, sql, getTableColumns, type AnyColumn, type SQL } from 'drizzle-orm';
import type { getDb } from '../db/index.js';
import { deliveries, messages, agents, nodes, readReceipts, channelMembers, channels, dmConversations } from '../db/tables.js';
import type { DeliveryEvidenceRequest, DeliveryState, DeliveryStatus, RecordedDeliveryEvidence } from '@relaycast/types';
import { hasAtomicWriteCapability, hasTransactionCapability, runAtomic, runAtomicWrites, type AtomicWrite, type RunAtomicWritesOptions } from '../ports/database.js';
import type { EngineUpdateSet } from '../ports/engineDb.js';
import type { DurableDeliveryFrame, NodeConnectionRegistry } from '../ports/realtime.js';
import { isProviderAgentDeliveryReady } from '../ports/realtime.js';
import { buildDeliverFrame, buildDeliverPayload, buildMessageCreatedEventData, buildThreadReplyEventData, buildDmReceivedEventData, buildGroupDmReceivedEventData } from './deliveryWire.js';
import { displayAgentName, isApprovalDecisionNotice, publicMessageMetadata } from './messageMetadata.js';
import { messageHasOwnerApproval, ownerApprovalFlag } from './ownerApproval.js';
import { senderDeviceField, senderFields } from './address.js';
import { toIso } from '../lib/serialize.js';
import { readNodeRedriveCandidates } from './nodeRedriveCandidates.js';
import { fetchAttachmentsBatch, type AttachmentRow } from './attachments.js';
import type { DeliveryFanoutRecord } from './deliveryWrites.js';
import {
  workspaceActiveDepthSql,
  workspaceGrowthLimit,
  WorkspaceDeliveryCapacityError,
  type WorkspaceDeliveryPolicy,
} from './workspaceDeliveryPolicy.js';
import { queryInChunks } from '../lib/queryChunks.js';
import { withEngineOperation } from '../lib/engineDiagnostics.js';
import { advanceDmParticipantReadCursor } from './receipt.js';
import { notifySenderDeliveryReceipts } from './deliveryReceipts.js';
import type { EventDispatchEngine } from './eventDispatch.js';
import * as sqlx from '../db/sqlx.js';
import { deliveryStateOf } from './deliveryState.js';
import { serializeNodeDeliveryOp } from './deliveryLock.js';
export { deliveryStateOf } from './deliveryState.js';

type Db = ReturnType<typeof getDb>;

/**
 * Optional engine ports a node replay uses to tell senders their rows were
 * delivered (`delivery.delivered`). Without them the replay still delivers;
 * only the sender-side notification is skipped.
 */
export type DeliveryReplayDeps = Pick<EventDispatchEngine, 'realtime' | 'nodeConnections'> & {
  config?: EventDispatchEngine['config'];
};

type DeliveryRow = typeof deliveries.$inferSelect;
// SQL-wrapped columns retain Drizzle's timestamp/boolean decoders when FROM
// includes an explicit SQLite INDEXED BY clause rather than a table object.
// Memoised on first use: table bindings are resolved at runtime (db/tables.ts).
let indexedDeliveryColumnsCache: { [K in keyof DeliveryRow]: SQL<DeliveryRow[K]> } | undefined;
function indexedDeliveryColumns(): { [K in keyof DeliveryRow]: SQL<DeliveryRow[K]> } {
  return indexedDeliveryColumnsCache ??= Object.fromEntries(
    Object.entries(getTableColumns(deliveries)).map(([name, column]) => [name, sql`${column}`.mapWith(column)]),
  ) as { [K in keyof DeliveryRow]: SQL<DeliveryRow[K]> };
}
type DeliveryWithChannel = DeliveryRow & { channelId: string };
type PendingDeliveryRow = {
  delivery: DeliveryRow;
  recipientAgentName: string;
  body: string;
  blocks: unknown;
  metadata: unknown;
  hasAttachments: boolean;
  threadId: string | null;
  replyToMessageId: string | null;
  createdAt: Date;
  channelId: string;
  channelName: string;
  conversationId: string | null;
  dmType: string | null;
  senderAgentId: string | null;
  senderAgentName: string | null;
  /** 1 when the message carries an owner approval; its content is never read here. */
  hasOwnerApproval: number;
};

export interface RoutableDeliveryEvent {
  /** Internal immutable fact sidecar; never part of the baseline public event. */
  replyRequired?: boolean | null;
  workspaceId: string;
  delivery: DeliveryFanoutRecord;
  eventType: string;
  eventData: Record<string, unknown>;
}

const ACTIVE_DELIVERY_STATUSES = ['queued', 'delivered'] as const;
const TERMINAL_SUCCESS_STATUS = 'acked';
// Keep expiry work bounded per request and leave ample room under D1's
// 100-parameter ceiling for the UPDATE's SET and status/workspace predicates.
// A larger backlog drains oldest-first across subsequent inbox/delivery reads.
export const DELIVERY_EXPIRY_BATCH_SIZE = 50;

// V1 uses the existing replay-terminal storage status so retention, dispatch
// and legacy ACK all exclude it. Only legacy ACK has an ACK timestamp.
function projectedDeliveryStatus(row: { status: string; settlement: string | null }): DeliveryStatus {
  return row.settlement ? 'delivered' : row.status as DeliveryStatus;
}

function serializeDelivery(row: DeliveryRow & { channelId?: string }) {
  return {
    id: row.id,
    message_id: row.messageId,
    channel_id: row.channelId ?? '',
    agent_id: row.agentId,
    status: projectedDeliveryStatus(row),
    seq: row.seq,
    location_type: row.locationType,
    location_node_id: row.locationNodeId,
    route_node_id: row.routeNodeId,
    route_node_kind: row.routeNodeKind,
    route_node_role: row.routeNodeRole,
    delivery_adapter: row.deliveryAdapter,
    dispatch_attempts: row.dispatchAttempts,
    next_attempt_at: toIso(row.nextAttemptAt),
    last_dispatch_error: row.lastDispatchError,
    mode: row.mode,
    reason: row.reason,
    priority: row.priority,
    retryable: row.retryable ?? null,
    error: row.error,
    available_at: toIso(row.availableAt),
    deadline: toIso(row.deadline),
    expires_at: toIso(row.expiresAt),
    delivered_at: toIso(row.deliveredAt),
    acked_at: toIso(row.ackedAt),
    dead_lettered_at: toIso(row.deadLetteredAt),
    created_at: toIso(row.createdAt) ?? new Date(0).toISOString(),
    updated_at: toIso(row.updatedAt),
  };
}


/**
 * List durable delivery items for an agent. Defaults to the non-terminal
 * (`queued` + `delivered`) queue so an offline consumer can replay what it
 * missed on reconnect, oldest first (FIFO). Each item carries the message
 * payload so the consumer does not need a second round-trip.
 */
export async function listDeliveries(
  db: Db,
  workspaceId: string,
  agentId: string,
  opts: { status?: DeliveryStatus; limit?: number; after_seq?: number; include_reply_intent?: boolean } = {},
) {
  return withEngineOperation('deliveries.list', workspaceId, () => listDeliveriesUnlabeled(db, workspaceId, agentId, opts));
}

async function listDeliveriesUnlabeled(
  db: Db,
  workspaceId: string,
  agentId: string,
  opts: { status?: DeliveryStatus; limit?: number; after_seq?: number; include_reply_intent?: boolean },
) {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 200);
  const statusFilter = opts.status
    ? and(eq(deliveries.status, opts.status), isNull(deliveries.settlement))
    // Keep the default active predicate literal so SQLite can use the partial
    // idx_deliveries_agent_active_created index. Explicit status queries
    // reflect legacy queue states. V1 evidence is exposed through sender snapshots.
    : sql`${deliveries.status} IN ('queued', 'delivered')`;
  // A bounded workspace sweep may spend its batch on another agent's older
  // backlog. Never expose this agent's still-unswept expired rows through the
  // default active queue; explicit status queries continue to reflect stored state.
  const activeExpiryFilter = opts.status
    ? undefined
    : sql`(${deliveries.expiresAt} IS NULL OR ${deliveries.expiresAt} > ${Math.floor(Date.now() / 1000)})`;

  const rows = await db
    .select()
    .from(deliveries)
    .where(
      and(
        eq(deliveries.workspaceId, workspaceId),
        eq(deliveries.agentId, agentId),
        statusFilter,
        activeExpiryFilter,
        opts.after_seq === undefined ? undefined : gt(deliveries.seq, opts.after_seq),
      ),
    )
    .orderBy(...(opts.after_seq === undefined ? [asc(deliveries.createdAt), asc(deliveries.id)] : [asc(deliveries.seq)]))
    .limit(limit);

  if (rows.length === 0) return [];

  const messageIds = [...new Set(rows.map((r) => r.messageId))];
  const msgRows = await db
    .select({
      id: messages.id,
      channelId: messages.channelId,
      agentId: messages.agentId,
      agentName: agents.name,
      body: messages.body,
      metadata: messages.metadata,
      threadId: messages.threadId,
      replyToMessageId: messages.replyToMessageId,
      createdAt: messages.createdAt,
      hasAttachments: messages.hasAttachments,
      hasOwnerApproval: messageHasOwnerApproval(),
      replyRequired: messages.replyRequired,
      conversationId: dmConversations.id,
    })
    .from(messages)
    .leftJoin(agents, eq(messages.agentId, agents.id))
    .leftJoin(dmConversations, eq(dmConversations.channelId, messages.channelId))
    .where(inArray(messages.id, messageIds));
  const msgById = new Map(msgRows.map((m) => [m.id, m]));
  // Only messages flagged with attachments need hydration; text-only replays
  // skip the extra queries.
  const attachmentsByMessageId = await fetchAttachmentsBatch(
    db,
    workspaceId,
    msgRows.filter((m) => m.hasAttachments).map((m) => m.id),
  );

  return rows.map((row) => {
    const msg = msgById.get(row.messageId);
    return {
      ...serializeDelivery(row),
      channel_id: msg?.channelId ?? '',
      message: msg
        ? {
          id: msg.id,
          channel_id: msg.channelId,
          agent_id: msg.agentId ?? null,
          agent_name: msg.agentName ?? null,
          ...senderFields(msg.metadata),
          text: msg.body,
          thread_id: msg.threadId ?? null,
          reply_to_message_id: msg.replyToMessageId ?? null,
          ...(msg.conversationId ? { conversation_id: msg.conversationId } : {}),
          created_at: msg.createdAt.toISOString(),
          attachments: attachmentsByMessageId.get(msg.id) ?? [],
          ...ownerApprovalFlag(msg.hasOwnerApproval),
          ...replyIntentField(msg.replyRequired, opts.include_reply_intent === true),
        }
        : null,
    };
  });
}

/** Read only a still-pending message delivered to this exact agent token.
 * This avoids a queue-page limit and never reveals another agent's messages.
 */
export async function pendingDeliveryForMessage(
  db: Db, workspaceId: string, recipientAgentId: string, messageId: string,
): Promise<{
  message_id: string; sender_agent_id: string | null; workspace_id: string; channel_id: string;
  delivery_reason: string | null; owner_approval: Record<string, unknown> | null;
} | null> {
  const [row] = await db.select({ messageId: deliveries.messageId, senderAgentId: messages.agentId,
    workspaceId: deliveries.workspaceId, channelId: messages.channelId, reason: deliveries.reason,
    ownerApproval: messages.ownerApproval })
    .from(deliveries)
    .innerJoin(messages, and(eq(messages.id, deliveries.messageId), eq(messages.workspaceId, deliveries.workspaceId)))
    .where(and(
      eq(deliveries.workspaceId, workspaceId),
      eq(deliveries.agentId, recipientAgentId),
      eq(deliveries.messageId, messageId),
      sql`${deliveries.status} IN ('queued', 'delivered')`,
      sql`(${deliveries.expiresAt} IS NULL OR ${deliveries.expiresAt} > ${Math.floor(Date.now() / 1000)})`,
    ))
    .limit(1);
  return row ? { message_id: row.messageId, sender_agent_id: row.senderAgentId,
    workspace_id: row.workspaceId, channel_id: row.channelId, delivery_reason: row.reason,
    // The stored server-side object, read from this column only (never metadata).
    owner_approval: row.ownerApproval ?? null } : null;
}

/**
 * Fetch a single delivery owned by the agent, joined to its message so the
 * caller has the `channelId` for serialization. Returns null if not found.
 */
async function getOwnedDelivery(
  db: Db,
  workspaceId: string,
  agentId: string,
  deliveryId: string,
): Promise<(DeliveryWithChannel & { approvalNotice: boolean }) | null> {
  const [row] = await db
    .select({ delivery: deliveries, channelId: messages.channelId, metadata: messages.metadata })
    .from(deliveries)
    .innerJoin(messages, eq(deliveries.messageId, messages.id))
    .where(
      and(
        eq(deliveries.id, deliveryId),
        eq(deliveries.workspaceId, workspaceId),
        eq(deliveries.agentId, agentId),
      ),
    );
  return row ? { ...row.delivery, channelId: row.channelId, approvalNotice: isApprovalDecisionNotice(row.metadata) } : null;
}

// The outcome of a transition: the (possibly unchanged) delivery plus whether
// this call actually mutated state. Callers fan out lifecycle events only when
// `changed` is true so idempotent retries don't emit duplicate notifications.
export type TransitionResult = {
  delivery: ReturnType<typeof serializeDelivery>;
  changed: boolean;
  approvalNotice?: true;
  /** Set by {@link ackDelivery}: the ack applied the row's pending reply link (see {@link markDeliveriesReplied}). */
  repliedDeliveryIds?: string[];
};

/**
 * A reply link {@link markDeliveriesReplied} recorded while the row was still
 * `queued`: `reply_message_id` set, `replied_at` not yet.
 */
export function pendingReplyLink(): SQL {
  return sql`(${deliveries.replyMessageId} IS NOT NULL AND ${deliveries.repliedAt} IS NULL)`;
}

/**
 * `replied_at` for a row this statement moves out of `queued`: a pending reply
 * link is applied by the transition's own write, never by a follow-up
 * statement a crash could lose.
 */
export function repliedAtOnTransition(source: sqlx.DialectSource): SQL<Date | null> {
  return sql<Date | null>`CASE WHEN ${pendingReplyLink()} THEN ${sqlx.now(source)} ELSE ${deliveries.repliedAt} END`;
}

/** A row's reply-link columns as {@link lockReplyLinks} read them. */
export type ReplyLinkState = { id: string; replyMessageId: string | null; repliedAt: Date | null };

/**
 * The read that opens a transition's atomic unit: every delivery row `scope`
 * names, in id order, locked until the unit commits on PostgreSQL
 * ({@link sqlx.lockSelectedRows}). `scope` must cover every row the
 * transition's UPDATE can match (its ids, not its status filter), and not only
 * the rows carrying a pending link: under READ COMMITTED an unlocked read lets
 * a reply ({@link markDeliveriesReplied}) commit a link between this read and
 * the UPDATE, which then applies it unreported. Locked, such a reply waits for
 * this unit and, finding the row no longer `queued`, stamps and reports it
 * itself. On SQLite / D1 the unit is already serialized.
 */
export function lockReplyLinks(tx: Db, scope: SQL) {
  return sqlx.lockSelectedRows(tx, tx
    .select({ id: deliveries.id, replyMessageId: deliveries.replyMessageId, repliedAt: deliveries.repliedAt })
    .from(deliveries)
    .where(scope)
    .orderBy(asc(deliveries.id)));
}

/**
 * The rows a transition applied a reply link to: pending when
 * {@link lockReplyLinks} read them, stamped in the UPDATE's RETURNING rows
 * (which carry only the new values). A reply a concurrent write stamped
 * before the unit began is not pending, so it is never reported twice.
 */
export function appliedReplyLinks(
  locked: readonly ReplyLinkState[],
  updated: readonly { id: string; repliedAt: Date | null }[],
): string[] {
  const pending = new Set(locked.filter((row) => row.replyMessageId !== null && row.repliedAt === null).map((row) => row.id));
  return updated.filter((row) => pending.has(row.id) && row.repliedAt !== null).map((row) => row.id);
}

/**
 * Idempotently transition a delivery to `acked`. `acked` is terminal,
 * so repeated acks are no-ops (reported as `changed: false`). Returns null if
 * the delivery is not found / not owned.
 */
export async function ackDelivery(
  db: Db,
  workspaceId: string,
  agentId: string,
  deliveryId: string,
): Promise<TransitionResult | null> {
  const existing = await getOwnedDelivery(db, workspaceId, agentId, deliveryId);
  if (!existing) return null;
  if (existing.status === TERMINAL_SUCCESS_STATUS) return { delivery: serializeDelivery(existing), changed: false };

  // A single per-delivery ack may be out of order (e.g. acking seq 2 while seq 1
  // is still queued). Mark this row acked but do NOT advance the cumulative
  // cursor — `deliverPendingToNode` filters `seq > delivery_ack_seq`, so an
  // over-advanced cursor would skip the lower unacked row forever on node
  // replay. The row's `acked` status already excludes it from replay.
  // The ack applies a reply recorded while the row was queued in the same write.
  const { rows: [updated], repliedIds } = await ackRows(db, workspaceId, agentId, [existing]);
  const result = await resolveTransition(db, workspaceId, agentId, deliveryId, updated, existing);
  return result && repliedIds.length > 0 ? { ...result, repliedDeliveryIds: repliedIds } : result;
}

/**
 * Idempotently record a delivery as `failed`, capturing error text and
 * retryability. `acked`, `dead_lettered`, and `failed` are treated as settled: once a
 * delivery has failed, repeated calls are no-ops that preserve the original
 * failure metadata (no `null` overwrite, no `updatedAt` churn, no duplicate
 * event). The WHERE guard also closes the read→write race against a concurrent
 * ack. Returns null if not found / not owned.
 */
export async function failDelivery(
  db: Db,
  workspaceId: string,
  agentId: string,
  deliveryId: string,
  opts: { error?: string; retryable?: boolean } = {},
): Promise<TransitionResult | null> {
  const existing = await getOwnedDelivery(db, workspaceId, agentId, deliveryId);
  if (!existing) return null;
  if (['acked', 'dead_lettered', 'failed'].includes(existing.status)) {
    return { delivery: serializeDelivery(existing), changed: false };
  }

  // Both `delivered` and `failed` are settled, so the UPDATE only matches a
  // not-yet-settled row. Under concurrent fails the DB lets exactly one win;
  // the loser matches no row, preserves the first failure's metadata, and
  // reports `changed: false` (no duplicate event).
  const [updated] = await db
    .update(deliveries)
    .set({
      status: 'failed',
      error: opts.error ?? null,
      retryable: opts.retryable ?? null,
      updatedAt: new Date(),
    })
    .where(and(eq(deliveries.id, deliveryId), notInArray(deliveries.status, ['acked', 'dead_lettered', 'failed'])))
    .returning();
  return resolveTransition(db, workspaceId, agentId, deliveryId, updated, existing);
}

/**
 * Compatibility shim for the old defer endpoint. The durable state remains
 * `queued`; `available_at` gates client-side retries. A re-defer to the same
 * `available_at`/reason is a no-op (reported as `changed: false`). `acked`
 * is terminal, so a defer never resurrects an already-acked delivery (the WHERE
 * guard also closes the read→write race against a concurrent ack). Returns null
 * if not found / not owned.
 */
export async function deferDelivery(
  db: Db,
  workspaceId: string,
  agentId: string,
  deliveryId: string,
  opts: { availableAt: Date; reason?: string; workspacePolicy?: WorkspaceDeliveryPolicy },
): Promise<TransitionResult | null> {
  const existing = await getOwnedDelivery(db, workspaceId, agentId, deliveryId);
  if (!existing) return null;
  if (['acked', 'dead_lettered'].includes(existing.status)) {
    return { delivery: serializeDelivery(existing), changed: false };
  }

  // The defer reason is its own concept; don't inherit the acceptance reason
  // (message/mention/dm/...) when the caller omits one, or deferred records and
  // delivery.deferred events would carry a misleading reason. Default to null.
  const targetReason = opts.reason ?? null;
  const reasonMatches = targetReason === null
    ? isNull(deliveries.reason)
    : eq(deliveries.reason, targetReason);
  // A real change means: not terminal-delivered, and not already deferred to
  // this exact (available_at, reason). Encoding the no-op predicate in the
  // UPDATE makes it atomic — identical concurrent defers match no row on the
  // loser and report `changed: false`, so no duplicate event fires.
  const isNoop = and(
    eq(deliveries.status, 'queued'),
    eq(deliveries.availableAt, opts.availableAt),
    reasonMatches,
  )!;
  // A failed→queued deferral resurrects a row that was NOT counted in active
  // workspace depth, so it grows the workspace by one. Guard it in the UPDATE
  // itself (not a preflight read) so concurrent restorations cannot overbook.
  // Delta=0 transitions (queued→queued, repeated/no-op defers) stay allowed
  // even at/over cap, and terminal failures are never blocked from draining.
  const workspaceCapacityOk = opts.workspacePolicy
    ? sql`(${deliveries.status} <> 'failed' OR ${deliveries.expiresAt} <= ${sqlx.now(db)} OR (${workspaceActiveDepthSql(workspaceId)}) < ${workspaceGrowthLimit(opts.workspacePolicy, 'targeted')})`
    : undefined;
  const [updated] = await db
    .update(deliveries)
    .set({
      status: 'queued',
      availableAt: opts.availableAt,
      reason: targetReason,
      updatedAt: new Date(),
    })
    .where(and(
      eq(deliveries.id, deliveryId),
      notInArray(deliveries.status, ['acked', 'dead_lettered']),
      not(isNoop),
      workspaceCapacityOk,
    ))
    .returning();
  if (!updated && opts.workspacePolicy) {
    const current = await getOwnedDelivery(db, workspaceId, agentId, deliveryId);
    if (current?.status === 'failed' && (!current.expiresAt || current.expiresAt.getTime() > Date.now())) {
      throw new WorkspaceDeliveryCapacityError('Workspace delivery depth cap prevents restoring a failed delivery');
    }
  }
  return resolveTransition(db, workspaceId, agentId, deliveryId, updated, existing);
}

/** The delivery row this ack is allowed to settle. A dead-lettered row is not one of them. */
function deliveryStillAckable(workspaceId: string, deliveryId: string, guard?: SQL) {
  return sql`EXISTS (
    SELECT 1 FROM ${deliveries}
    WHERE ${deliveries.id} = ${deliveryId}
      AND ${deliveries.workspaceId} = ${workspaceId}
      AND ${deliveries.status} NOT IN ('acked', 'dead_lettered')
      ${guard ? sql`AND ${guard}` : sql``}
  )`;
}

function readCursorWrites(
  tx: Db,
  workspaceId: string,
  agentId: string,
  row: DeliveryWithChannel,
  guard?: SQL,
): AtomicWrite[] {
  // Observe the pre-ack status. These statements run before the status update;
  // after it, the row is already `acked` and this predicate would match nothing.
  const ackable = deliveryStillAckable(workspaceId, row.id, guard);
  return [
    sqlx.insertSelect(
      tx,
      readReceipts,
        tx.select({
          messageId: sql<string>`${row.messageId}`.as('message_id'),
          agentId: sql<string>`${agentId}`.as('agent_id'),
          readAt: sql<Date>`${sqlx.now(tx)}`.as('read_at'),
        }).from(deliveries).where(and(
          eq(deliveries.id, row.id),
          eq(deliveries.workspaceId, workspaceId),
          notInArray(deliveries.status, ['acked', 'dead_lettered']),
          guard,
        )),
      { onConflictDoNothing: true },
    ),
    tx
      .update(channelMembers)
      .set({ lastReadId: row.messageId })
      .where(and(
        eq(channelMembers.channelId, row.channelId),
        eq(channelMembers.agentId, agentId),
        sql`(${channelMembers.lastReadId} IS NULL OR ${sqlx.castNumeric(tx, channelMembers.lastReadId)} < ${sqlx.castNumeric(tx, sql`${row.messageId}`)})`,
        ackable,
      )),
    advanceDmParticipantReadCursor(tx, agentId, row.channelId, row.messageId, ackable),
  ];
}

async function ackRows(
  db: Db,
  workspaceId: string,
  agentId: string,
  rows: DeliveryWithChannel[],
  cumulative?: CumulativeAckScope,
  commitCursor?: number,
): Promise<{ rows: DeliveryRow[]; repliedIds: string[] }> {
  const ids = rows.map((row) => row.id);
  const scope = and(eq(deliveries.workspaceId, workspaceId), inArray(deliveries.id, ids))!;
  const guard = cumulative ? cumulativeRowGuard(workspaceId, agentId, cumulative) : undefined;
  const ackable = and(scope, notInArray(deliveries.status, ['acked', 'dead_lettered']), guard);
  // Keep each row's read/reply effects in the same atomic unit as its ACK.
  // A PostgreSQL final page already owns the agent and prefix locks.
  // Recheck the cursor after settlement under those same locks.
  const results = await runAtomicWrites(db, (tx) => {
    const writes: AtomicWrite[] = [
      tx
        .update(agents)
        .set({
          lastSeen: new Date(),
        })
        .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, agentId), cumulative ? cumulativeAgentGuard(cumulative) : undefined)),
    ];
    if (ids.length > 0) {
      // Lock the rows and read their links just before the ack, so the
      // links seen pending are exactly the ones it applies.
      writes.push(lockReplyLinks(tx, cumulative ? cumulativePrefixScope(workspaceId, agentId, cumulative.eligibleThrough) : scope));
      for (const row of rows) writes.push(...readCursorWrites(tx, workspaceId, agentId, row, guard));
      writes.push(tx
        .update(deliveries)
        .set({
          status: TERMINAL_SUCCESS_STATUS,
          nextAttemptAt: null,
          lastDispatchError: null,
          // Consuming a row implies the receiving software held it.
          acceptedAt: sql`coalesce(${deliveries.acceptedAt}, ${sqlx.now(tx)})`,
          ackedAt: new Date(),
          // Leaving `queued` applies a reply recorded while it was queued.
          repliedAt: repliedAtOnTransition(tx),
          updatedAt: new Date(),
        })
        .where(ackable)
        .returning());
    }
    if (commitCursor !== undefined && cumulative) {
      writes.push(guardedCursorWrite(tx, workspaceId, agentId, commitCursor, cumulative));
    }
    return writes;
  }, cumulative ? { requireAtomic: true } : undefined);
  if (ids.length === 0) return { rows: [], repliedIds: [] };
  // Lock before the legacy read writes so concurrent settlement cannot race
  // their eligibility check. The optional cursor write follows the status update.
  const updated = results[results.length - (commitCursor === undefined ? 1 : 2)] as DeliveryRow[];
  const locked = results[1] as ReplyLinkState[];
  return { rows: updated, repliedIds: appliedReplyLinks(locked, updated) };
}

/**
 * A node agent's per-delivery consumption (`delivery.ack { delivery_id }`):
 * acks that row only, never moving the cumulative cursor (see
 * {@link ackDelivery}), so an out-of-order success never hides an unconsumed
 * lower seq from reconnect replay. `null` when the agent is not hosted by
 * this node and provider.
 */
export async function ackNodeDelivery(
  db: Db,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  agentName: string,
  deliveryId: string,
): Promise<{ agent_id: string; agent_name: string; acked_delivery_ids: string[]; replied_delivery_ids: string[] } | null> {
  const [agent] = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(and(
      eq(agents.workspaceId, workspaceId),
      eq(agents.name, agentName),
      eq(agents.locationType, 'via_node'),
      eq(agents.locationNodeId, nodeId),
      eq(agents.providerName, providerName),
    ));
  if (!agent) return null;
  const result = await ackDelivery(db, workspaceId, agent.id, deliveryId);
  return {
    agent_id: agent.id,
    agent_name: agent.name,
    acked_delivery_ids: result?.changed ? [result.delivery.id] : [],
    replied_delivery_ids: result?.repliedDeliveryIds ?? [],
  };
}

/**
 * The contiguous-state abstraction used by the bounded CumulativeAck model.
 *
 * `rows` is every delivery with `seq` in `(cursor, upToSeq]`, in ascending
 * `seq`. The prefix is contiguous from `cursor + 1`. A `delivered` row was
 * written to the socket and can be consumed. An `acked` or `dead_lettered`
 * row is already settled and is crossed. A `queued` or `failed` row, or a
 * missing seq, stops the prefix: that row is not consumed, nothing above it
 * is consumed, and the cursor stays in front of the hole so replay can still
 * send it. Runtime cumulative ACKs use {@link cumulativeAckPlan} plus fresh
 * atomic predicates, including allocation/retention and failed-row behavior.
 */
export function cumulativeAckCursor(
  cursor: number,
  rows: readonly { seq: number; status: string }[],
): number {
  let next = cursor;
  for (const row of rows) {
    if (row.seq !== next + 1) break;
    if (row.status !== 'delivered' && row.status !== 'acked' && row.status !== 'dead_lettered') break;
    next = row.seq;
  }
  return next;
}

type CumulativeAckScope = {
  nodeId: string;
  providerName: string;
  agentName: string;
  eligibleThrough: number;
};

function cumulativeAgentGuard(scope: CumulativeAckScope): SQL {
  return and(
    eq(agents.name, scope.agentName), eq(agents.locationType, 'via_node'),
    eq(agents.locationNodeId, scope.nodeId),
    sql`COALESCE(${agents.providerName}, 'default') = ${scope.providerName}`,
  )!;
}

/** Lock live predecessor states too: a failed row can be restored to queued. */
function cumulativePrefixScope(workspaceId: string, agentId: string, upper: number): SQL {
  return and(
    eq(deliveries.workspaceId, workspaceId), eq(deliveries.agentId, agentId),
    lte(deliveries.seq, upper), notInArray(deliveries.status, ['acked', 'dead_lettered']),
  )!;
}

function cumulativeRowGuard(workspaceId: string, agentId: string, scope: CumulativeAckScope): SQL {
  return sql`${deliveries.status} = 'delivered'
    AND ${deliveries.seq} <= ${scope.eligibleThrough}
    AND EXISTS (SELECT 1 FROM ${agents}
      WHERE ${agents.workspaceId} = ${workspaceId} AND ${agents.id} = ${agentId}
        AND ${cumulativeAgentGuard(scope)} AND ${agents.deliverySeq} >= ${deliveries.seq})
    AND NOT EXISTS (
      SELECT 1 FROM ${deliveries} AS ack_barrier
      WHERE ack_barrier.workspace_id = ${workspaceId} AND ack_barrier.agent_id = ${agentId}
        AND ack_barrier.seq <= ${deliveries.seq}
        AND (ack_barrier.status NOT IN ('delivered', 'acked', 'dead_lettered', 'failed')
          OR (ack_barrier.status = 'delivered' AND NOT EXISTS
            (SELECT 1 FROM ${messages} WHERE ${messages.id} = ack_barrier.message_id
              AND ${messages.workspaceId} = ${workspaceId})))
    )`;
}

/**
 * Missing positions are retired only below the allocation counter. Failed rows
 * pin the cursor, while exact delivered rows above them can still be consumed.
 * A queued/unknown row stops both kinds of progress. This is a plan, not write
 * authority: every batch revalidates current state under its database locks.
 */
export function cumulativeAckPlan(
  cursor: number,
  allocatedThrough: number,
  rows: readonly { seq: number; status: string }[],
): { cursorTarget: number; eligibleThrough: number } {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(allocatedThrough) || allocatedThrough < cursor) {
    return { cursorTarget: cursor, eligibleThrough: cursor };
  }
  let cursorTarget = allocatedThrough;
  let eligibleThrough = allocatedThrough;
  let previous = cursor;
  for (const row of rows) {
    if (!Number.isSafeInteger(row.seq) || row.seq <= previous || row.seq > allocatedThrough) {
      return { cursorTarget: cursor, eligibleThrough: cursor };
    }
    previous = row.seq;
    if (row.status === 'failed') cursorTarget = Math.min(cursorTarget, row.seq - 1);
    else if (!['delivered', 'acked', 'dead_lettered'].includes(row.status)) {
      cursorTarget = Math.min(cursorTarget, row.seq - 1);
      eligibleThrough = row.seq - 1;
      break;
    }
  }
  return { cursorTarget, eligibleThrough };
}

function guardedCursorWrite(tx: Db, workspaceId: string, agentId: string, target: number, scope: CumulativeAckScope) {
  return tx.update(agents).set({ deliveryAckSeq: target }).where(and(
    eq(agents.workspaceId, workspaceId), eq(agents.id, agentId), cumulativeAgentGuard(scope),
    lt(agents.deliveryAckSeq, target), sql`${agents.deliverySeq} >= ${target}`,
    sql`NOT EXISTS (SELECT 1 FROM ${deliveries}
      WHERE ${deliveries.workspaceId} = ${workspaceId} AND ${deliveries.agentId} = ${agentId}
        AND ${deliveries.seq} > ${agents.deliveryAckSeq} AND ${deliveries.seq} <= ${target}
        AND ${deliveries.status} NOT IN ('acked', 'dead_lettered'))`,
  ));
}

async function advanceCumulativeCursor(
  db: Db, workspaceId: string, agentId: string, target: number, scope: CumulativeAckScope,
): Promise<void> {
  await runAtomicWrites(db, tx => [
    // Agent-before-delivery lock order matches named ACK and allocation.
    tx.update(agents).set({ lastSeen: new Date() }).where(and(
      eq(agents.workspaceId, workspaceId), eq(agents.id, agentId), cumulativeAgentGuard(scope),
    )),
    lockReplyLinks(tx, cumulativePrefixScope(workspaceId, agentId, target)),
    guardedCursorWrite(tx, workspaceId, agentId, target, scope),
  ], { requireAtomic: true });
}

type CumulativeAckResult = {
  agent_id: string; agent_name: string; up_to_seq: number; acked: number;
  acked_delivery_ids: string[]; replied_delivery_ids: string[];
};

/** A later database unit failed after earlier ACK/reply transitions committed.
 * Private storage keeps arbitrary database failure objects out of serialization.
 * The node caller reports committed transitions best-effort, then preserves the
 * original failure response. This is not a durable notification outbox.
 */
export class CumulativeAckCommittedError extends Error {
  readonly #committed: CumulativeAckResult;
  readonly #failure: unknown;
  constructor(committed: CumulativeAckResult, failure: unknown) {
    super('Cumulative acknowledgement did not complete after partial settlement');
    this.name = 'CumulativeAckCommittedError';
    this.#committed = { ...committed,
      acked_delivery_ids: [...committed.acked_delivery_ids],
      replied_delivery_ids: [...committed.replied_delivery_ids] };
    this.#failure = failure;
  }
  get committed(): CumulativeAckResult { return this.#committed; }
  get originalFailure(): unknown { return this.#failure; }
}

export async function ackDeliveriesUpToSeq(
  db: Db,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  agentName: string,
  upToSeq: number,
  currentConnection?: () => boolean,
  capturedAgentId?: string,
): Promise<{ agent_id: string; agent_name: string; up_to_seq: number; acked: number; acked_delivery_ids: string[]; replied_delivery_ids: string[] } | null> {
  if (currentConnection && !currentConnection()) return null;
  const [captured] = await db.select({ id: agents.id }).from(agents).where(and(
    eq(agents.workspaceId, workspaceId), eq(agents.name, agentName),
    capturedAgentId === undefined ? undefined : eq(agents.id, capturedAgentId),
    eq(agents.locationType, 'via_node'), eq(agents.locationNodeId, nodeId),
    sql`COALESCE(${agents.providerName}, 'default') = ${providerName}`,
  )).limit(1);
  if (!captured) return null;
  return serializeNodeDeliveryOp(workspaceId, nodeId, () => ackDeliveriesUpToSeqOwned(
    db, workspaceId, nodeId, providerName, agentName, captured.id, upToSeq, currentConnection,
  ));
}

async function ackDeliveriesUpToSeqOwned(
  db: Db,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  agentName: string,
  agentId: string,
  upToSeq: number,
  currentConnection?: () => boolean,
): Promise<{ agent_id: string; agent_name: string; up_to_seq: number; acked: number; acked_delivery_ids: string[]; replied_delivery_ids: string[] } | null> {
  if (currentConnection && !currentConnection()) return null;
  if (db.engineDialect === 'pg' && !sqlx.inPgTransaction(db) && Number.isSafeInteger(upToSeq) && upToSeq > 0) {
    const result = await tryNextAck(db, workspaceId, {
      agentId, agentName, nodeId, providerName, seq: upToSeq, current: currentConnection,
    });
    if (result) return {
      agent_id: agentId, agent_name: agentName, up_to_seq: upToSeq, acked: 1,
      acked_delivery_ids: [result.id], replied_delivery_ids: result.replied ? [result.id] : [],
    };
    if (currentConnection && !currentConnection()) return null;
    // Re-plan stale candidates, retired rows and wider prefixes normally.
  }
  const [agent] = await db
    .select()
    .from(agents)
    .where(and(
      eq(agents.workspaceId, workspaceId),
      eq(agents.name, agentName),
      eq(agents.id, agentId),
      eq(agents.locationType, 'via_node'),
      eq(agents.locationNodeId, nodeId),
      sql`COALESCE(${agents.providerName}, 'default') = ${providerName}`,
    ));
  if (!agent) return null;

  if (!Number.isSafeInteger(upToSeq) || upToSeq < 0) return null;
  if (upToSeq <= agent.deliveryAckSeq) {
    return { agent_id: agent.id, agent_name: agent.name, up_to_seq: upToSeq, acked: 0, acked_delivery_ids: [], replied_delivery_ids: [] };
  }

  const allocatedThrough = Math.min(upToSeq, agent.deliverySeq);
  if (allocatedThrough <= agent.deliveryAckSeq) {
    return { agent_id: agent.id, agent_name: agent.name, up_to_seq: upToSeq, acked: 0, acked_delivery_ids: [], replied_delivery_ids: [] };
  }

  const rows = await db
    .select({ delivery: deliveries, channelId: messages.channelId })
    .from(deliveries)
    .leftJoin(messages, and(eq(deliveries.messageId, messages.id), eq(messages.workspaceId, workspaceId)))
    .where(and(
      eq(deliveries.workspaceId, workspaceId),
      eq(deliveries.agentId, agent.id),
      gt(deliveries.seq, agent.deliveryAckSeq),
      lte(deliveries.seq, allocatedThrough),
    ))
    .orderBy(asc(deliveries.seq));

  const { cursorTarget, eligibleThrough } = cumulativeAckPlan(
    agent.deliveryAckSeq,
    allocatedThrough,
    rows.map((row) => ({ seq: row.delivery.seq,
      status: row.delivery.status === 'delivered' && row.channelId === null ? 'unknown' : row.delivery.status })),
  );
  const none = { agent_id: agent.id, agent_name: agent.name, up_to_seq: upToSeq, acked: 0, acked_delivery_ids: [], replied_delivery_ids: [] };
  const scope: CumulativeAckScope = { nodeId, providerName, agentName, eligibleThrough };

  const pending = rows
    .flatMap((row) => row.delivery.status === 'delivered' && row.delivery.seq <= eligibleThrough && row.channelId !== null
      ? [{ ...row.delivery, channelId: row.channelId }] : []);
  // Each row adds three cursor statements, and `up_to_seq` is caller-supplied.
  // Every batch rechecks live predecessor states and exact candidate status.
  // The final cursor write follows every successful batch and cannot cross a
  // row that an independent defer/fail left unconsumed.
  if (pending.length === 0) {
    if (cursorTarget > agent.deliveryAckSeq) await advanceCumulativeCursor(db, workspaceId, agent.id, cursorTarget, scope);
    return none;
  }
  const ackedDeliveryIds: string[] = [];
  const repliedDeliveryIds: string[] = [];
  const committed = (): CumulativeAckResult => ({
    agent_id: agent.id, agent_name: agent.name, up_to_seq: upToSeq,
    acked: ackedDeliveryIds.length,
    acked_delivery_ids: ackedDeliveryIds, replied_delivery_ids: repliedDeliveryIds,
  });
  // Empty pages use advanceCumulativeCursor above. Only combine a guarded
  // cursor covered by this prefix. A failed final page then rolls back as a
  // unit, with earlier committed pages still reported to the node.
  const combine = db.engineDialect === 'pg' && cursorTarget > agent.deliveryAckSeq && cursorTarget <= eligibleThrough;
  try {
    for (let offset = 0; offset < pending.length; offset += DELIVERY_EXPIRY_BATCH_SIZE) {
      const chunk = pending.slice(offset, offset + DELIVERY_EXPIRY_BATCH_SIZE);
      const { rows: updated, repliedIds } = await ackRows(db, workspaceId, agent.id, chunk, scope,
        combine && offset + chunk.length === pending.length ? cursorTarget : undefined);
      for (const row of updated) ackedDeliveryIds.push(row.id);
      repliedDeliveryIds.push(...repliedIds);
    }
    if (!combine && cursorTarget > agent.deliveryAckSeq) await advanceCumulativeCursor(db, workspaceId, agent.id, cursorTarget, scope);
  } catch (failure) {
    // A failing later page or cursor transaction cannot erase earlier
    // committed transition evidence. Never report a rolled-back page.
    if (ackedDeliveryIds.length > 0 || repliedDeliveryIds.length > 0) {
      throw new CumulativeAckCommittedError(committed(), failure);
    }
    throw failure;
  }
  return committed();
}

/**
 * `column <rest>` with SQLite's unary `+` on the column, which disqualifies the
 * term from index selection, so `id IN (...)` is the only indexable term of a
 * bounded id-page write. Without it the planner can pick a workspace/status
 * index and scan retained history. This replaces `INDEXED BY`, which drizzle's
 * update builder cannot emit, and a raw UPDATE cannot join the atomic unit in
 * {@link transitionWithReplyLinks}: on Node a raw `tx.all` executes when it is
 * built (before the pre-read), and on D1 drizzle's `batch()` cannot bind a raw
 * statement's parameters (see inbox.ts). PostgreSQL has no such planner pin;
 * there the term is emitted unchanged ({@link sqlx.unindexed}).
 */
function onlyIdIndex(db: Db, column: AnyColumn, rest: SQL): SQL {
  return sql`${sqlx.unindexed(db, column)} ${rest}`;
}

/**
 * One atomic unit (see {@link ackRows}): lock and read the rows `scope` names
 * ({@link lockReplyLinks}), then move the ones that also match `where` with
 * `set`, applying their pending reply links in the same UPDATE
 * ({@link repliedAtOnTransition}). A row reports a reply only if this unit saw
 * its link pending and the UPDATE returned it stamped, never because its
 * `replied_at` equals some timestamp: a reply a concurrent write stamped
 * before this unit began is not reported twice.
 */
async function transitionWithReplyLinks(
  db: Db,
  scope: SQL,
  where: SQL,
  set: EngineUpdateSet<typeof deliveries>,
  options?: RunAtomicWritesOptions,
): Promise<{ updated: { id: string }[]; appliedReplies: string[] }> {
  const [locked, updated] = await runAtomicWrites(db, (tx) => [
    lockReplyLinks(tx, scope),
    tx.update(deliveries)
      .set({ ...set, repliedAt: repliedAtOnTransition(tx) })
      .where(and(scope, where))
      .returning({ id: deliveries.id, repliedAt: deliveries.repliedAt }),
  ], options) as [ReplyLinkState[], { id: string; repliedAt: Date | null }[]];
  return { updated, appliedReplies: appliedReplyLinks(locked, updated) };
}

/**
 * Mark still-queued rows delivered using bounded, explicit ID-index writes.
 * Returns the ids that transitioned (`queued` -> `delivered`), so the caller
 * can tell their senders, and the ids whose pending reply link the same
 * statement applied (see {@link markDeliveriesReplied}); the caller reports
 * those `replied` after the `delivered`. `accepted` also stamps `accepted_at`: the transport itself
 * proved the receiving software took the row (an `http_push` 2xx), which a
 * socket write does not.
 */
export async function markDeliveriesDelivered(
  db: Db,
  workspaceId: string,
  deliveryIds: string[],
  opts: { accepted?: boolean } = {},
): Promise<{ delivered: string[]; replied: string[] }> {
  const delivered: string[] = [];
  const replied: string[] = [];
  const ids = [...new Set(deliveryIds)];
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  for (let offset = 0; offset < ids.length; offset += 50) {
    const page = ids.slice(offset, offset + 50);
    const { updated, appliedReplies } = await transitionWithReplyLinks(db, and(
      onlyIdIndex(db, deliveries.workspaceId, sql`= ${workspaceId}`),
      inArray(deliveries.id, page),
    )!, onlyIdIndex(db, deliveries.status, sql`= 'queued'`), {
      status: 'delivered',
      nextAttemptAt: null,
      lastDispatchError: null,
      deliveredAt: now,
      ...(opts.accepted ? { acceptedAt: now } : {}),
      updatedAt: now,
    });
    for (const row of updated) delivered.push(row.id);
    replied.push(...appliedReplies);
  }
  return { delivered, replied };
}

/** Rows one `delivery.accepted` frame settles per statement (D1-safe: no IN list, a seq range). */
export const DELIVERY_ACCEPT_BATCH_SIZE = DELIVERY_EXPIRY_BATCH_SIZE;

/**
 * The receiving software's acceptance of a node agent's deliveries
 * (`delivery.accepted` frame): cumulative up to `upToSeq`, or a single row by
 * `deliveryId` (which wins when both are given). Every not-yet-accepted row that is still `queued` or
 * `delivered` moves to `delivered` (`delivered_at` set if unset) and records
 * `accepted_at`. A row the recipient already consumed or that failed is left
 * alone. Returns the ids this call stamped, so the caller can tell their
 * senders, and the ids whose pending reply link the same statement applied
 * (see {@link markDeliveriesReplied}), reported `replied` after the `delivered`;
 * `null` when the agent is not hosted by this node and provider.
 *
 * Bounded like a cumulative ack: `up_to_seq` is caller-supplied, so the
 * range is settled in id-indexed pages of {@link DELIVERY_ACCEPT_BATCH_SIZE}
 * rather than one unbounded UPDATE.
 */
export async function acceptDeliveries(
  db: Db,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  agentName: string,
  target: { upToSeq?: number; deliveryId?: string },
): Promise<{ agent_id: string; agent_name: string; accepted_delivery_ids: string[]; replied_delivery_ids: string[] } | null> {
  const [agent] = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(and(
      eq(agents.workspaceId, workspaceId),
      eq(agents.name, agentName),
      eq(agents.locationType, 'via_node'),
      eq(agents.locationNodeId, nodeId),
      eq(agents.providerName, providerName),
    ));
  if (!agent) return null;

  const accepted: string[] = [];
  const replied: string[] = [];
  // A named row is accepted on its own; `up_to_seq` is then ignored. A client
  // whose persistence failed for N but succeeded for N+1 names N+1, and a
  // cumulative watermark must never be inferred across that gap.
  const rowMatch = target.deliveryId !== undefined
    ? sql`${deliveries.id} = ${target.deliveryId}`
    : sql`${deliveries.seq} <= ${target.upToSeq ?? 0}`;
  for (;;) {
    const page = await db
      .select({ id: deliveries.id })
      .from(deliveries)
      .where(and(
        eq(deliveries.workspaceId, workspaceId),
        eq(deliveries.agentId, agent.id),
        inArray(deliveries.status, ['queued', 'delivered']),
        isNull(deliveries.acceptedAt),
        rowMatch,
      ))
      .orderBy(asc(deliveries.seq))
      .limit(DELIVERY_ACCEPT_BATCH_SIZE);
    if (page.length === 0) break;
    const nowSeconds = Math.floor(Date.now() / 1000);
    const now = new Date(nowSeconds * 1000);
    // Leaving `queued` applies a pending reply link in this same write (a
    // `delivered` row left with one is repaired too). A reply stamped between
    // the page read and this write is not pending, so it is not reported again.
    const { updated, appliedReplies } = await transitionWithReplyLinks(db, and(
      onlyIdIndex(db, deliveries.workspaceId, sql`= ${workspaceId}`),
      inArray(deliveries.id, page.map((row) => row.id)),
    )!, and(
      onlyIdIndex(db, deliveries.status, sql`IN ('queued', 'delivered')`),
      onlyIdIndex(db, deliveries.acceptedAt, sql`IS NULL`),
    )!, {
      status: 'delivered',
      nextAttemptAt: null,
      lastDispatchError: null,
      deliveredAt: sql`coalesce(${deliveries.deliveredAt}, ${nowSeconds})`,
      acceptedAt: now,
      updatedAt: now,
    });
    for (const row of updated) accepted.push(row.id);
    replied.push(...appliedReplies);
    // A concurrent ack can settle a selected row first; the page then shrinks
    // without emptying. Stop once nothing in it was ours to stamp.
    if (updated.length === 0 || page.length < DELIVERY_ACCEPT_BATCH_SIZE) break;
  }
  return { agent_id: agent.id, agent_name: agent.name, accepted_delivery_ids: accepted, replied_delivery_ids: replied };
}

type EvidenceConflict = 'evidence_conflict' | 'delivery_terminal' | 'settlement_required';
type EvidenceWriteResult =
  | { evidence: RecordedDeliveryEvidence; changed: boolean; replied: boolean }
  | { error: EvidenceConflict }
  | null;

function parseRecordedEvidence(value: string | null): RecordedDeliveryEvidence | null {
  return value === null ? null : JSON.parse(value) as RecordedDeliveryEvidence;
}

/**
 * Whether this handle can record settlement and explicit consume safely, and so
 * may advertise `delivery.settle_without_read.v1`: an interactive transaction,
 * or a D1 native batch for the compare-and-set path.
 */
export function supportsDeliveryEvidence(db: Db): boolean {
  return hasAtomicWriteCapability(db);
}

/**
 * Attempts the batch path makes. A lost compare-and-set means a concurrent
 * write landed; the columns it guards are write-once, so the next read
 * classifies it (replay, conflict, terminal). Only a row that is deleted and
 * recreated mid-call could need more, and that is reported as an error.
 */
const EVIDENCE_WRITE_ATTEMPTS = 3;

type EvidenceRowState = { status: string; settlement: string | null; explicitConsume: string | null };

/**
 * Classify `request` against the row as read: a replay or rejection to return
 * as-is, or `undefined` when the write should proceed.
 */
function checkEvidence(request: DeliveryEvidenceRequest, row: EvidenceRowState): EvidenceWriteResult | undefined {
  const settlement = parseRecordedEvidence(row.settlement);
  const consuming = request.kind === 'explicit_consume';
  const existing = consuming ? parseRecordedEvidence(row.explicitConsume) : settlement;
  if (existing) {
    const { delivery_id: _deliveryId, recipient_agent_id: _recipientId, recorded_at: _recordedAt, ...stored } = existing;
    const matches = Object.keys(request).length === Object.keys(stored).length
      && Object.entries(request).every(([key, value]) => stored[key as keyof typeof stored] === value);
    return matches ? { evidence: existing, changed: false, replied: false } : { error: 'evidence_conflict' };
  }
  if (consuming) {
    if (!settlement) return { error: 'settlement_required' };
    if (request.evidence_id === settlement.evidence_id
        || request.adapter !== settlement.adapter
        || request.session_id !== settlement.session_id || request.turn_id !== settlement.turn_id) {
      return { error: 'evidence_conflict' };
    }
  } else if (!ACTIVE_DELIVERY_STATUSES.some((status) => status === row.status)) {
    return { error: 'delivery_terminal' };
  }
  return undefined;
}

/**
 * Record a recipient's `native_accepted` settlement or later `explicit_consume`
 * for exactly one delivery: owned by `agentId` in `workspaceId`, for
 * `request.message_id`. Neither touches read receipts, read cursors or
 * `acked_at`.
 *
 * A handle with an interactive transaction (Node SQLite, PostgreSQL, durable
 * actors) reads, classifies and writes inside one transaction on its `tx`
 * handle. Every read and write must stay there: the shared `:memory:` Node
 * handle runs bare statements on the same connection as any open transaction,
 * so a bare read could replay, or a bare write acknowledge, evidence that an
 * unrelated transaction then rolls back. A batch-only handle (hosted D1) uses
 * {@link recordDeliveryEvidenceByBatch}.
 */
export async function recordDeliveryEvidence(
  db: Db,
  workspaceId: string,
  agentId: string,
  deliveryId: string,
  request: DeliveryEvidenceRequest,
): Promise<EvidenceWriteResult> {
  const scope = and(
    eq(deliveries.workspaceId, workspaceId),
    eq(deliveries.agentId, agentId),
    eq(deliveries.id, deliveryId),
    eq(deliveries.messageId, request.message_id),
  )!;
  if (!hasTransactionCapability(db)) return recordDeliveryEvidenceByBatch(db, scope, agentId, deliveryId, request);
  return runAtomic(db, async (tx) => {
    const [row] = await sqlx.lockSelectedRows(tx, tx.select().from(deliveries).where(scope));
    if (!row) return null;
    const checked = checkEvidence(request, row);
    if (checked !== undefined) return checked;

    const consuming = request.kind === 'explicit_consume';
    const now = new Date();
    const evidence = { ...request, delivery_id: deliveryId, recipient_agent_id: agentId, recorded_at: now.toISOString() };
    await tx.update(deliveries).set(consuming
      ? { explicitConsume: JSON.stringify(evidence), updatedAt: now }
      : {
          settlement: JSON.stringify(evidence),
          status: TERMINAL_SUCCESS_STATUS,
          acceptedAt: sql`coalesce(${deliveries.acceptedAt}, ${sqlx.now(tx)})`,
          nextAttemptAt: null,
          lastDispatchError: null,
          repliedAt: repliedAtOnTransition(tx),
          updatedAt: now,
        }).where(scope);
    return { evidence, changed: true, replied: !consuming && row.replyMessageId !== null && row.repliedAt === null };
  });
}

/**
 * {@link recordDeliveryEvidence} on a handle with a native batch but no
 * interactive transaction (hosted D1). Both writes are compare-and-set:
 *  - settlement moves an active row to the replay-terminal status only while
 *    `settlement IS NULL AND status IN ('queued', 'delivered')`, so a racing
 *    fail or expiry and a racing settlement each have one winner. The guarded
 *    UPDATE shares one D1 batch with the reply-link pre-read
 *    ({@link transitionWithReplyLinks}), so a pending reply it applies is
 *    reported exactly once.
 *  - consume writes only while `explicit_consume IS NULL` and `settlement` is
 *    still the exact text whose adapter, session and turn it was checked
 *    against: one statement.
 *
 * A caller that loses the race re-reads and gets the winner's stored evidence
 * back unchanged when its request is identical, otherwise a conflict.
 */
async function recordDeliveryEvidenceByBatch(
  db: Db,
  scope: SQL,
  agentId: string,
  deliveryId: string,
  request: DeliveryEvidenceRequest,
): Promise<EvidenceWriteResult> {
  const consuming = request.kind === 'explicit_consume';
  for (let attempt = 0; attempt < EVIDENCE_WRITE_ATTEMPTS; attempt += 1) {
    const [row] = await db
      .select({ status: deliveries.status, settlement: deliveries.settlement, explicitConsume: deliveries.explicitConsume })
      .from(deliveries)
      .where(scope);
    if (!row) return null;
    const checked = checkEvidence(request, row);
    if (checked !== undefined) return checked;

    const now = new Date();
    const evidence = { ...request, delivery_id: deliveryId, recipient_agent_id: agentId, recorded_at: now.toISOString() };
    if (consuming) {
      const written = await db.update(deliveries)
        .set({ explicitConsume: JSON.stringify(evidence), updatedAt: now })
        .where(and(scope, isNull(deliveries.explicitConsume), eq(deliveries.settlement, row.settlement!)))
        .returning({ id: deliveries.id });
      if (written.length > 0) return { evidence, changed: true, replied: false };
    } else {
      const { updated, appliedReplies } = await transitionWithReplyLinks(db, scope, and(
        isNull(deliveries.settlement),
        inArray(deliveries.status, [...ACTIVE_DELIVERY_STATUSES]),
      )!, {
        settlement: JSON.stringify(evidence),
        status: TERMINAL_SUCCESS_STATUS,
        acceptedAt: sql`coalesce(${deliveries.acceptedAt}, ${sqlx.now(db)})`,
        nextAttemptAt: null,
        lastDispatchError: null,
        updatedAt: now,
      }, { requireAtomic: true });
      if (updated.length > 0) return { evidence, changed: true, replied: appliedReplies.length > 0 };
    }
  }
  throw new Error('Delivery evidence write did not settle after repeated concurrent changes');
}

/** The current sender-facing state of each of `deliveryIds`, read in D1-safe chunks. */
export async function readDeliveryStates(
  db: Db,
  workspaceId: string,
  deliveryIds: readonly string[],
): Promise<Map<string, {
  id: string;
  agentId: string;
  status: DeliveryStatus;
  state: DeliveryState;
  acceptedAt: Date | null;
  repliedAt: Date | null;
  replyMessageId: string | null;
  error: string | null;
  expiresAt: Date | null;
}>> {
  const ids = [...new Set(deliveryIds)];
  const rows = await queryInChunks(ids, (chunk) => db
    .select({
      id: deliveries.id,
      agentId: deliveries.agentId,
      status: deliveries.status,
      settlement: deliveries.settlement,
      explicitConsume: deliveries.explicitConsume,
      acceptedAt: deliveries.acceptedAt,
      repliedAt: deliveries.repliedAt,
      replyMessageId: deliveries.replyMessageId,
      error: deliveries.error,
      expiresAt: deliveries.expiresAt,
    })
    .from(deliveries)
    .where(and(eq(deliveries.workspaceId, workspaceId), inArray(deliveries.id, chunk))));
  return new Map(rows.map((row) => [row.id, {
    id: row.id,
    agentId: row.agentId,
    status: projectedDeliveryStatus(row),
    state: deliveryStateOf(row),
    acceptedAt: row.acceptedAt,
    repliedAt: row.repliedAt,
    // A pending link (recorded while queued) is not a reply yet.
    replyMessageId: row.repliedAt ? row.replyMessageId : null,
    error: row.error,
    expiresAt: row.expiresAt,
  }]));
}

/** Whether a sender waiting on this row has anything left to wait for: anything past `queued` is accepted or better. */
export function deliveryStateSettled(row: { state: DeliveryState }): boolean {
  return row.state !== 'queued';
}

/**
 * The recipient answered `messageId` with `replyMessageId` (a DM's
 * `reply_to_message_id`, or a thread reply's parent): mark exactly that
 * message's delivery to the replier `replied_at` / `reply_message_id`.
 * Explicit correlation only — nothing is inferred from conversation order.
 * The first reply wins; a later one changes nothing.
 *
 * A row already `delivered` or `acked` is marked at once. A row still raw
 * `queued` may already be in the recipient's hands (reconnect replay sends a
 * whole page before marking it delivered; a polling recipient answers before
 * it acks), so the reply is kept as a pending link — `reply_message_id` alone,
 * `replied_at` unset — which reads as `queued` and tells the sender nothing.
 * The transition out of `queued` (`markDeliveriesDelivered`,
 * `acceptDeliveries`, an ack, a read) applies it in its own UPDATE
 * ({@link repliedAtOnTransition}), so no crash can leave a consumed row with
 * an unapplied link; its caller reports `replied` after the `delivered` /
 * `acked`. A failed or dead-lettered row is never marked: a
 * reply to one is dropped, and a pending link on a row that later fails or
 * expires stays inert (never applied, never shown) unless the row is
 * restored and delivered. Both writes are this one statement, so a reply
 * racing the transition is applied by whichever lands second.
 *
 * Returns the ids marked `replied` now (at most one per recipient), so the
 * caller can tell the sender; a pending link returns nothing.
 */
export async function markDeliveriesReplied(
  db: Db,
  workspaceId: string,
  input: { messageId: string; recipientAgentId: string; replyMessageId: string },
): Promise<string[]> {
  return repliedByReplyLinkWrite(await buildReplyLinkWrite(db, workspaceId, input));
}

/**
 * {@link markDeliveriesReplied}'s UPDATE, built but not executed, so a reply's
 * send joins it to the atomic unit that inserts the reply message: the link is
 * durable with the reply, and an idempotent retry that replays the send has
 * nothing left to redo. Read its rows with {@link repliedByReplyLinkWrite}.
 */
export function buildReplyLinkWrite(
  db: Db,
  workspaceId: string,
  input: { messageId: string; recipientAgentId: string; replyMessageId: string },
) {
  const now = new Date();
  return db
    .update(deliveries)
    .set({
      // Transitions apply a pending link in their own write, so a delivered
      // row with an unapplied link is only legacy state; repair it here, and
      // that earlier reply wins.
      replyMessageId: sql`coalesce(${deliveries.replyMessageId}, ${input.replyMessageId})`,
      repliedAt: sql`CASE WHEN ${deliveries.status} IN ('delivered', 'acked') THEN ${sqlx.now(db)} ELSE NULL END`,
      updatedAt: now,
    })
    .where(and(
      eq(deliveries.workspaceId, workspaceId),
      eq(deliveries.messageId, input.messageId),
      eq(deliveries.agentId, input.recipientAgentId),
      isNull(deliveries.repliedAt),
      sql`(${deliveries.status} IN ('delivered', 'acked') OR (${deliveries.status} = 'queued' AND ${deliveries.replyMessageId} IS NULL))`,
    ))
    .returning({ id: deliveries.id, repliedAt: deliveries.repliedAt });
}

/** The ids a {@link buildReplyLinkWrite} statement marked `replied` now; a pending link is not one. */
export function repliedByReplyLinkWrite(rows: readonly { id: string; repliedAt: Date | null }[]): string[] {
  return rows.filter((row) => row.repliedAt !== null).map((row) => row.id);
}

/** Most delivery rows `getMessageDeliveries` returns for one message. */
export const MESSAGE_DELIVERIES_MAX = 500;

/**
 * The sender-side view of a message's deliveries: every recipient's row joined
 * to that recipient's read receipt. One read, no IN list, capped at
 * {@link MESSAGE_DELIVERIES_MAX} rows in creation order. Returns `null` when
 * the message is not in the workspace; `sender_agent_id` lets the caller
 * decide who may see the result.
 */
export async function getMessageDeliveries(
  db: Db,
  workspaceId: string,
  messageId: string,
): Promise<{
  message_id: string;
  sender_agent_id: string | null;
  deliveries: Array<{
    id: string;
    agent_id: string;
    agent_name: string;
    status: DeliveryStatus;
    state: DeliveryState;
    created_at: string;
    delivered_at: string | null;
    accepted_at: string | null;
    acked_at: string | null;
    replied_at: string | null;
    reply_message_id: string | null;
    dead_lettered_at: string | null;
    error: string | null;
    read_at: string | null;
    settlement: RecordedDeliveryEvidence | null;
    explicit_consume: RecordedDeliveryEvidence | null;
  }>;
} | null> {
  const [message] = await db
    .select({ id: messages.id, agentId: messages.agentId })
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.workspaceId, workspaceId)));
  if (!message) return null;

  const rows = await db
    .select({
      id: deliveries.id,
      agentId: deliveries.agentId,
      agentName: agents.name,
      status: deliveries.status,
      settlement: deliveries.settlement,
      explicitConsume: deliveries.explicitConsume,
      createdAt: deliveries.createdAt,
      deliveredAt: deliveries.deliveredAt,
      acceptedAt: deliveries.acceptedAt,
      ackedAt: deliveries.ackedAt,
      repliedAt: deliveries.repliedAt,
      replyMessageId: deliveries.replyMessageId,
      deadLetteredAt: deliveries.deadLetteredAt,
      error: deliveries.error,
      readAt: readReceipts.readAt,
    })
    .from(deliveries)
    .innerJoin(agents, eq(deliveries.agentId, agents.id))
    .leftJoin(readReceipts, and(
      eq(readReceipts.messageId, deliveries.messageId),
      eq(readReceipts.agentId, deliveries.agentId),
    ))
    .where(and(eq(deliveries.workspaceId, workspaceId), eq(deliveries.messageId, messageId)))
    .orderBy(asc(deliveries.createdAt), asc(deliveries.id))
    .limit(MESSAGE_DELIVERIES_MAX);

  return {
    message_id: message.id,
    sender_agent_id: message.agentId ?? null,
    deliveries: rows.map((row) => ({
      id: row.id,
      agent_id: row.agentId,
      agent_name: row.agentName,
      status: projectedDeliveryStatus(row),
      state: deliveryStateOf(row),
      created_at: toIso(row.createdAt) ?? new Date(0).toISOString(),
      delivered_at: toIso(row.deliveredAt),
      accepted_at: toIso(row.acceptedAt),
      acked_at: toIso(row.ackedAt),
      replied_at: toIso(row.repliedAt),
      // A pending link (recorded while queued) is not a reply yet.
      reply_message_id: row.repliedAt ? row.replyMessageId : null,
      dead_lettered_at: toIso(row.deadLetteredAt),
      error: row.error,
      read_at: toIso(row.readAt),
      settlement: parseRecordedEvidence(row.settlement),
      explicit_consume: parseRecordedEvidence(row.explicitConsume),
    })),
  };
}

export interface DeliveryFailureNotice {
  workspace_id: string;
  delivery_id: string;
  message_id: string;
  sender_agent_id: string;
  target_agent_id: string;
  target_agent_name: string;
  seq: number;
  reason: 'ttl_expired' | 'node_unreachable';
  error: string;
  retryable: false;
}

export interface ExpiredDeliveryBatch {
  expiredCount: number;
  notices: DeliveryFailureNotice[];
}

/**
 * Transition one D1-safe batch of due deliveries and report both the number of
 * rows changed and the sender notices that can be emitted for those rows.
 * `expiredCount` deliberately stays separate from `notices.length`: system
 * messages have no sender, but must not make a multi-batch sweep stop early.
 */
export async function expireDueDeliveryBatch(
  db: Db,
  workspaceId: string | undefined,
  now: Date = new Date(),
): Promise<ExpiredDeliveryBatch> {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const due = await db
    .select({
      delivery: deliveries,
      senderAgentId: messages.agentId,
      metadata: messages.metadata,
      targetAgentName: agents.name,
    })
    .from(deliveries)
    .innerJoin(messages, eq(deliveries.messageId, messages.id))
    .innerJoin(agents, eq(deliveries.agentId, agents.id))
    .where(and(
      workspaceId ? eq(deliveries.workspaceId, workspaceId) : undefined,
      // Keep these literals aligned with idx_deliveries_active_expiry. SQLite
      // can only select a partial index when its predicate is visible while
      // planning; parameterizing the two statuses would hide that implication.
      sql`${deliveries.status} IN ('queued', 'delivered')`,
      sql`${deliveries.expiresAt} IS NOT NULL AND ${deliveries.expiresAt} <= ${nowSeconds}`,
    ))
    .orderBy(asc(deliveries.expiresAt), asc(deliveries.id))
    .limit(DELIVERY_EXPIRY_BATCH_SIZE);

  if (due.length === 0) return { expiredCount: 0, notices: [] };

  const ids = due.map((row) => row.delivery.id);
  const updated = await db
    .update(deliveries)
    .set({
      status: 'dead_lettered',
      error: 'delivery TTL expired',
      retryable: false,
      deadLetteredAt: now,
      updatedAt: now,
    })
    .where(and(
      workspaceId ? eq(deliveries.workspaceId, workspaceId) : undefined,
      inArray(deliveries.id, ids),
      notInArray(deliveries.status, ['acked', 'dead_lettered', 'failed']),
    ))
    .returning({ id: deliveries.id });
  const updatedIds = new Set(updated.map((row) => row.id));

  const notices = due
    .filter((row) => row.senderAgentId && updatedIds.has(row.delivery.id) && !isApprovalDecisionNotice(row.metadata))
    .map((row) => ({
      workspace_id: row.delivery.workspaceId,
      delivery_id: row.delivery.id,
      message_id: row.delivery.messageId,
      sender_agent_id: row.senderAgentId,
      target_agent_id: row.delivery.agentId,
      target_agent_name: row.targetAgentName,
      seq: row.delivery.seq,
      reason: 'ttl_expired' as const,
      error: 'delivery TTL expired',
      retryable: false as const,
    }));
  return { expiredCount: updated.length, notices };
}

export async function expireDueDeliveries(
  db: Db,
  workspaceId: string | undefined,
  now: Date = new Date(),
): Promise<DeliveryFailureNotice[]> {
  return (await expireDueDeliveryBatch(db, workspaceId, now)).notices;
}

/**
 * Nodes that have been offline past this window are treated as permanently
 * unreachable for delivery purposes: their queued mail can never dispatch, and
 * every minute it lingers it consumes the workspace delivery-depth cap.
 * Well under the delivery TTL (minutes, not seconds) so a routine node
 * restart or deploy never burns queued mail.
 */
export const UNREACHABLE_NODE_GRACE_MS = 30 * 60 * 1000;

/**
 * Dead-letter one bounded batch of deliveries routed to a node that has been
 * offline past {@link UNREACHABLE_NODE_GRACE_MS}. Mirrors
 * {@link expireDueDeliveryBatch} — same transition, same sender notices — but
 * the trigger is reachability rather than TTL: a delivery whose
 * `location_node_id` node cannot come back inside the row's useful life only
 * serves to pin the workspace depth cap until expiry.
 *
 * One bounded join read then a guarded update. Driving the scan from
 * deliveries joined to nodes (rather than a fixed page of stale node ids)
 * means a crowd of delivery-free stale nodes cannot starve later nodes that
 * still hold mail; ordering oldest-heartbeat-first drains the longest-dead
 * targets first.
 *
 * Eligibility is deliberately narrow:
 * - `kind = 'ws'` only. `http_push`/`poll` nodes have no socket liveness
 *   contract — `offline` + a stale heartbeat is their normal resting state —
 *   and their mail dispatches via the host-driven redrive sweep or next poll.
 * - `last_heartbeat_at IS NOT NULL` — a node that has never connected may
 *   simply be mid-startup; its deliveries keep the ordinary TTL path.
 * - The UPDATE rechecks node staleness inside the statement via a correlated
 *   EXISTS, so a node that reconnects between the read and the write keeps
 *   its mail.
 */
export async function deadLetterUnreachableDeliveryBatch(
  db: Db,
  workspaceId: string | undefined,
  offlineGraceMs: number = UNREACHABLE_NODE_GRACE_MS,
  now: Date = new Date(),
): Promise<ExpiredDeliveryBatch> {
  // A projection cannot atomically fence reconnect. Keep ordinary bounded TTL
  // expiry; only an owner-fenced transition may accelerate dead-lettering.
  if (nodeLivenessAuthority(db)) return { expiredCount: 0, notices: [] };
  const graceMs = Number.isFinite(offlineGraceMs) && offlineGraceMs > 0
    ? offlineGraceMs
    : UNREACHABLE_NODE_GRACE_MS;
  const staleBefore = new Date(now.getTime() - graceMs);
  const staleNodePredicate = and(
    eq(nodes.id, deliveries.locationNodeId),
    eq(nodes.kind, 'ws'),
    ne(nodes.status, 'online'),
    isNotNull(nodes.lastHeartbeatAt),
    lt(nodes.lastHeartbeatAt, staleBefore),
  );

  // Pinned to the active-only location index: without it SQLite drove this
  // from idx_deliveries_location_node_fk, reading every delivery ever routed
  // to a node (~250k rows, 3.5-4.6s per run in production) to find the few
  // still active, and stalled the shared D1 for every tenant while it ran.
  const due = await db
    .select({
      delivery: indexedDeliveryColumns(),
      senderAgentId: messages.agentId,
      metadata: messages.metadata,
      targetAgentName: agents.name,
    })
    .from(sql`${deliveries} ${sqlx.indexedBy(db, 'idx_deliveries_active_location_node')}`)
    .innerJoin(nodes, staleNodePredicate)
    .innerJoin(messages, eq(deliveries.messageId, messages.id))
    .innerJoin(agents, eq(deliveries.agentId, agents.id))
    .where(and(
      workspaceId ? eq(deliveries.workspaceId, workspaceId) : undefined,
      // Literal statuses, as in expireDueDeliveryBatch: parameterizing them
      // hides the predicate from SQLite's partial-index selection.
      sql`${deliveries.status} IN ('queued', 'delivered')`,
      isNotNull(deliveries.locationNodeId),
    ))
    .orderBy(asc(nodes.lastHeartbeatAt), asc(deliveries.expiresAt), asc(deliveries.id))
    .limit(DELIVERY_EXPIRY_BATCH_SIZE);

  if (due.length === 0) return { expiredCount: 0, notices: [] };

  const ids = due.map((row) => row.delivery.id);
  const updated = await db
    .update(deliveries)
    .set({
      status: 'dead_lettered',
      error: 'target node unreachable',
      retryable: false,
      deadLetteredAt: now,
      updatedAt: now,
    })
    .where(and(
      workspaceId ? eq(deliveries.workspaceId, workspaceId) : undefined,
      inArray(deliveries.id, ids),
      notInArray(deliveries.status, ['acked', 'dead_lettered', 'failed']),
      exists(db.select({ id: nodes.id }).from(nodes).where(staleNodePredicate)),
    ))
    .returning({ id: deliveries.id });
  const updatedIds = new Set(updated.map((row) => row.id));

  const notices = due
    .filter((row) => row.senderAgentId && updatedIds.has(row.delivery.id) && !isApprovalDecisionNotice(row.metadata))
    .map((row) => ({
      workspace_id: row.delivery.workspaceId,
      delivery_id: row.delivery.id,
      message_id: row.delivery.messageId,
      sender_agent_id: row.senderAgentId,
      target_agent_id: row.delivery.agentId,
      target_agent_name: row.targetAgentName,
      seq: row.delivery.seq,
      reason: 'node_unreachable' as const,
      error: 'target node unreachable',
      retryable: false as const,
    }));
  return { expiredCount: updated.length, notices };
}

function wireMode(mode: string): 'wait' | 'steer' {
  return mode === 'next-tool-call' ? 'steer' : 'wait';
}

function buildRoutableDeliveryEvent(
  row: PendingDeliveryRow,
  attachments: AttachmentRow[],
): { eventType: string; eventData: Record<string, unknown> } {
  const senderName = displayAgentName(row.metadata as Record<string, unknown> | null, row.senderAgentName);
  const injectionMode = row.delivery.mode === 'next-tool-call' ? 'steer' : 'wait';
  const approvalFlag = ownerApprovalFlag(row.hasOwnerApproval);
  // Thread replies route as `thread.reply` in the live path even inside a DM /
  // group DM (see routes/thread.ts fanout), so a missed thread reply must
  // replay with the same event type/shape. Check `threadId` before `dmType`.
  const eventType = row.threadId
    ? 'thread.reply'
    : (row.dmType
      ? (row.dmType === 'group' ? 'group_dm.received' : 'dm.received')
      : 'message.created');

  if (eventType === 'dm.received') {
    return {
      eventType,
      eventData: buildDmReceivedEventData({
        conversation_id: row.conversationId,
        message: {
          id: row.delivery.messageId,
          agent_id: row.senderAgentId,
          agent_name: senderName,
          ...senderFields(row.metadata as Record<string, unknown> | null),
          text: row.body,
          injection_mode: injectionMode,
          attachments,
          metadata: publicMessageMetadata(row.metadata as Record<string, unknown> | null),
          reply_to_message_id: row.replyToMessageId,
          ...approvalFlag,
        },
        created_at: row.createdAt.toISOString(),
        id: row.delivery.messageId,
        from_agent_id: row.senderAgentId,
        to: row.recipientAgentName,
        text: row.body,
        injection_mode: injectionMode,
        attachments,
        metadata: publicMessageMetadata(row.metadata as Record<string, unknown> | null),
        ...approvalFlag,
      }, { fromName: senderName }),
    };
  }

  if (eventType === 'group_dm.received') {
    return {
      eventType,
      eventData: buildGroupDmReceivedEventData({
        conversation_id: row.conversationId,
        message: {
          id: row.delivery.messageId,
          agent_id: row.senderAgentId,
          agent_name: senderName,
          // Group DMs carry no sender address; the device stamp replays like the live event.
          ...senderDeviceField(row.metadata as Record<string, unknown> | null),
          text: row.body,
          injection_mode: injectionMode,
          attachments,
          metadata: publicMessageMetadata(row.metadata as Record<string, unknown> | null),
        },
        created_at: row.createdAt.toISOString(),
        id: row.delivery.messageId,
        agent_id: row.senderAgentId,
        text: row.body,
        injection_mode: injectionMode,
        attachments,
        metadata: publicMessageMetadata(row.metadata as Record<string, unknown> | null),
      }, { fromName: senderName }),
    };
  }

  if (eventType === 'thread.reply') {
    return {
      eventType,
      eventData: buildThreadReplyEventData({
        id: row.delivery.messageId,
        channel_id: row.channelId,
        channel_name: row.channelName,
        ...(row.conversationId ? { conversation_id: row.conversationId } : {}),
        agent_id: row.senderAgentId,
        agent_name: senderName,
        ...senderFields(row.metadata as Record<string, unknown> | null),
        thread_id: row.threadId,
        reply_to_message_id: row.replyToMessageId,
        text: row.body,
        blocks: (row.blocks as unknown[] | null) || null,
        metadata: publicMessageMetadata(row.metadata as Record<string, unknown> | null),
        has_attachments: row.hasAttachments,
        created_at: row.createdAt.toISOString(),
      }, { channelName: row.channelName, fromName: senderName }),
    };
  }

  const mentions = parseMessageMentions(row.body);
  return {
    eventType,
    eventData: buildMessageCreatedEventData({
      id: row.delivery.messageId,
      channel_id: row.channelId,
      agent_id: row.senderAgentId,
      agent_name: senderName,
      ...senderDeviceField(row.metadata as Record<string, unknown> | null),
      text: row.body,
      blocks: (row.blocks as unknown[] | null) || null,
      metadata: publicMessageMetadata(row.metadata as Record<string, unknown> | null),
      has_attachments: row.hasAttachments,
      thread_id: row.threadId,
      reply_to_message_id: row.replyToMessageId,
      created_at: row.createdAt.toISOString(),
      mentions,
      attachments,
      injection_mode: injectionMode,
      ...approvalFlag,
    }, { channelName: row.channelName, fromName: senderName, mode: injectionMode }),
  };
}

function fanoutRecordFromDeliveryRow(row: PendingDeliveryRow): DeliveryFanoutRecord {
  return {
    id: row.delivery.id,
    agentId: row.delivery.agentId,
    agentName: row.recipientAgentName,
    messageId: row.delivery.messageId,
    seq: row.delivery.seq,
    mode: row.delivery.mode,
    reason: row.delivery.reason ?? 'message',
    status: row.delivery.status,
    locationType: row.delivery.locationType,
    locationNodeId: row.delivery.locationNodeId,
    routeNodeId: row.delivery.routeNodeId,
    routeNodeKind: row.delivery.routeNodeKind,
    routeNodeRole: row.delivery.routeNodeRole,
    deliveryAdapter: row.delivery.deliveryAdapter,
    nextAttemptAt: row.delivery.nextAttemptAt,
    expiresAt: row.delivery.expiresAt,
    createdAt: row.delivery.createdAt,
  };
}

// Node kinds the periodic sweep redrives from a durable delivery row: http_push
// (its agent never "comes online" to pull, so the cron is its only guaranteed
// path) and the ws node kinds (a lost inline dispatch or a failed live send
// otherwise strands the row until the mailbox TTL dead-letters it — the sweep
// re-attempts once the node is connected + delivery-ready). Mirrors
// `WS_NODE_KINDS` in `nodeDeliver.ts`.
const NODE_REDRIVE_KINDS = ['http_push', 'ws', 'fleet_ws', 'direct_ws'] as const;

/** Hydrate bounded resumable redrive windows; empty windows resume next sweep. */
export async function fetchDueNodeDeliveryEvents(
  db: Db,
  opts: { workspaceId?: string; now?: Date; limit?: number } = {},
): Promise<RoutableDeliveryEvent[]> {
  const limit = Number.isFinite(opts.limit) ? Math.min(Math.max(Math.floor(opts.limit!), 1), 200) : 50;
  const now = opts.now ?? new Date();
  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (!Number.isFinite(nowSeconds)) throw new Error('Invalid node redrive clock: expected a finite Date');
  const conditions = [
    eq(deliveries.status, 'queued'),
    inArray(deliveries.routeNodeKind, [...NODE_REDRIVE_KINDS]),
    sql`(${deliveries.expiresAt} IS NULL OR ${deliveries.expiresAt} > ${nowSeconds})`,
  ];
  if (opts.workspaceId) {
    conditions.push(eq(deliveries.workspaceId, opts.workspaceId));
  }

  const fetchRows = (ids: string[]) => db
    .select({
      delivery: indexedDeliveryColumns(),
      recipientAgentName: agents.name,
      body: messages.body,
      blocks: messages.blocks,
      metadata: messages.metadata,
      hasAttachments: messages.hasAttachments,
      threadId: messages.threadId,
      replyToMessageId: messages.replyToMessageId,
      createdAt: messages.createdAt,
      channelId: messages.channelId,
      channelName: channels.name,
      conversationId: dmConversations.id,
      dmType: dmConversations.dmType,
      senderAgentId: messages.agentId,
      senderAgentName: sql<string | null>`(
        SELECT a.name FROM agents a WHERE a.id = ${messages.agentId}
      )`,
      hasOwnerApproval: messageHasOwnerApproval(),
    })
    .from(sql`${deliveries} ${sqlx.indexedBy(db, 'idx_deliveries_id_lookup')}`)
    .innerJoin(agents, eq(deliveries.agentId, agents.id))
    .innerJoin(messages, eq(deliveries.messageId, messages.id))
    .innerJoin(channels, eq(messages.channelId, channels.id))
    .leftJoin(dmConversations, eq(dmConversations.channelId, messages.channelId))
    .where(and(...conditions, inArray(deliveries.id, ids),
      sql`(${deliveries.nextAttemptAt} IS NULL OR ${deliveries.nextAttemptAt} <= ${nowSeconds})`))
    .orderBy(
      asc(deliveries.nextAttemptAt),
      asc(deliveries.createdAt),
      asc(deliveries.id),
    );

  // Scan at most one metadata window per lane. Expiry is checked AFTER LIMIT,
  // and a durable cursor advances past excluded rows instead of repeatedly
  // scanning the same prefix. Hydration rechecks mutable eligibility by ID.
  const neverAttempted = await readNodeRedriveCandidates(db, { workspaceId: opts.workspaceId, retry: false, limit, nowSeconds });
  const dueRetries = neverAttempted.length < limit
    ? await readNodeRedriveCandidates(db, { workspaceId: opts.workspaceId, retry: true, limit: limit - neverAttempted.length, nowSeconds })
    : [];
  const ids = [...neverAttempted, ...dueRetries];
  const rows: Awaited<ReturnType<typeof fetchRows>> = [];
  for (let offset = 0; offset < ids.length; offset += 50) {
    rows.push(...await fetchRows(ids.slice(offset, offset + 50)));
  }

  // Attachment hydration must respect the same bind budget as delivery rows.
  const fetchRedriveAttachments = async (workspaceId: string, messageIds: string[]) => {
    const attachments = new Map<string, AttachmentRow[]>();
    const uniqueIds = [...new Set(messageIds)];
    for (let offset = 0; offset < uniqueIds.length; offset += 50) {
      const page = await fetchAttachmentsBatch(db, workspaceId, uniqueIds.slice(offset, offset + 50));
      for (const [id, items] of page) attachments.set(id, items);
    }
    return attachments;
  };

  if (!opts.workspaceId && rows.length > 0) {
    const workspaceAttachments = new Map<string, AttachmentRow[]>();
    for (const workspaceId of [...new Set(rows.map((row) => row.delivery.workspaceId))]) {
      const workspaceMessageIds = rows
        .filter((row) => row.delivery.workspaceId === workspaceId)
        .map((row) => row.delivery.messageId);
      const batch = await fetchRedriveAttachments(workspaceId, workspaceMessageIds);
      for (const [messageId, attachments] of batch) workspaceAttachments.set(messageId, attachments);
    }
    return rows.map((row) => {
      const pendingRow = row as PendingDeliveryRow;
      const { eventType, eventData } = buildRoutableDeliveryEvent(
        pendingRow,
        workspaceAttachments.get(row.delivery.messageId) ?? [],
      );
      return {
        workspaceId: row.delivery.workspaceId,
        delivery: fanoutRecordFromDeliveryRow(pendingRow),
        eventType,
        eventData,
      };
    });
  }

  const attachmentsByMessageId = opts.workspaceId
    ? await fetchRedriveAttachments(opts.workspaceId, rows.map((row) => row.delivery.messageId))
    : new Map<string, AttachmentRow[]>();

  return rows.map((row) => {
    const pendingRow = row as PendingDeliveryRow;
    const { eventType, eventData } = buildRoutableDeliveryEvent(
      pendingRow,
      attachmentsByMessageId.get(row.delivery.messageId) ?? [],
    );
    return {
      workspaceId: row.delivery.workspaceId,
      delivery: fanoutRecordFromDeliveryRow(pendingRow),
      eventType,
      eventData,
    };
  });
}

/**
 * @deprecated Renamed to {@link fetchDueNodeDeliveryEvents}, which also matches
 * queued ws-node rows. Kept as a thin alias for out-of-tree callers.
 */
export const fetchDueHttpPushDeliveryEvents = fetchDueNodeDeliveryEvents;

// The ws node kinds only (http_push is excluded): the sweep redrives a ws
// agent's backlog as an ordered, seq-monotonic stream, whereas http_push rows
// are independent single-shot webhooks with no ordering relationship.
const WS_NODE_REDRIVE_KINDS = ['ws', 'fleet_ws', 'direct_ws'] as const;

/**
 * Fetch an agent's full queued ws-node backlog in ascending `seq` order,
 * regardless of each row's `next_attempt_at` due-ness. The periodic sweep uses
 * this to redrive a ws agent's whole queued backlog once ANY of its rows comes
 * due, mirroring {@link deliverPendingToNode}'s reconnect-replay ordering.
 *
 * Durable delivery rows always carry `seq >= 1` (see `nextDeliverySeqSql` in
 * `deliveryWrites.ts`: `MAX(deliverySeq, deliveryAckSeq) + 1`), so there is no
 * seq-0 fan-out row to reason about here — every returned row participates in
 * the broker's monotonic-seq gate and must be sent in order.
 */
export async function fetchQueuedWsBacklogEvents(
  db: Db,
  workspaceId: string,
  agentId: string,
  opts: { now?: Date; limit?: number } = {},
): Promise<RoutableDeliveryEvent[]> {
  // SQLite LIMIT accepts only a finite integer. Match the bounded redrive
  // option's existing semantics: floor fractions, clamp positive values, and
  // use the safe default for NaN, infinities, or omitted limits.
  const limit = Number.isFinite(opts.limit)
    ? Math.min(Math.max(Math.floor(opts.limit!), 1), 500)
    : 200;
  const now = opts.now ?? new Date();
  const nowSeconds = Math.floor(now.getTime() / 1000);

  const rows = await db
    .select({
      delivery: deliveries,
      recipientAgentName: agents.name,
      replyRequired: messages.replyRequired,
      body: messages.body,
      blocks: messages.blocks,
      metadata: messages.metadata,
      hasAttachments: messages.hasAttachments,
      threadId: messages.threadId,
      replyToMessageId: messages.replyToMessageId,
      createdAt: messages.createdAt,
      channelId: messages.channelId,
      channelName: channels.name,
      conversationId: dmConversations.id,
      dmType: dmConversations.dmType,
      senderAgentId: messages.agentId,
      senderAgentName: sql<string | null>`(
        SELECT a.name FROM agents a WHERE a.id = ${messages.agentId}
      )`,
      hasOwnerApproval: messageHasOwnerApproval(),
    })
    .from(deliveries)
    .innerJoin(agents, eq(deliveries.agentId, agents.id))
    .innerJoin(messages, eq(deliveries.messageId, messages.id))
    .innerJoin(channels, eq(messages.channelId, channels.id))
    .leftJoin(dmConversations, eq(dmConversations.channelId, messages.channelId))
    .where(and(
      eq(deliveries.workspaceId, workspaceId),
      eq(deliveries.agentId, agentId),
      eq(deliveries.status, 'queued'),
      inArray(deliveries.routeNodeKind, [...WS_NODE_REDRIVE_KINDS]),
      sql`(${deliveries.expiresAt} IS NULL OR ${deliveries.expiresAt} > ${nowSeconds})`,
    ))
    .orderBy(asc(deliveries.seq))
    .limit(limit);

  const attachmentsByMessageId = await fetchAttachmentsBatch(db, workspaceId, [...new Set(rows.map((row) => row.delivery.messageId))]);

  return rows.map((row) => {
    const pendingRow = row as PendingDeliveryRow;
    const { eventType, eventData } = buildRoutableDeliveryEvent(
      pendingRow,
      attachmentsByMessageId.get(row.delivery.messageId) ?? [],
    );
    return {
      workspaceId,
      replyRequired: row.replyRequired,
      delivery: fanoutRecordFromDeliveryRow(pendingRow),
      eventType,
      eventData,
    };
  });
}

export interface NodeDeliveryReplayScope {
  /** Limit replay to agents registered through this provider connection. */
  providerName?: string;
  /** Limit replay to identities whose broker-side cursor is ready. */
  agentIds?: readonly string[];
}

type ReplayJob = {
  scope: NodeDeliveryReplayScope;
  deps?: DeliveryReplayDeps;
  promise: Promise<number>;
  resolve: (count: number) => void;
  reject: (error: unknown) => void;
};
type ReplayFlight = { pending: Map<string, ReplayJob> };
const replayFlights = new WeakMap<NodeConnectionRegistry, Map<string, ReplayFlight>>();

/** Serialize overlapping scopes at the socket owner, including a trailing replay
 * when readiness/cursors changed during an outstanding drain. This is local
 * replay coordination, not a global database admission semaphore.
 * `deps` (realtime + node connections) lets the replay tell senders their
 * rows were delivered; a coalesced job keeps the deps of its first caller. */
export function deliverPendingToNode(
  db: Db,
  registry: NodeConnectionRegistry,
  workspaceId: string,
  nodeId: string,
  scope: NodeDeliveryReplayScope = {},
  deps?: DeliveryReplayDeps,
): Promise<number> {
  let flights = replayFlights.get(registry);
  if (!flights) { flights = new Map(); replayFlights.set(registry, flights); }
  const key = JSON.stringify([workspaceId, nodeId]);
  const snapshot = { ...scope, agentIds: scope.agentIds ? [...new Set(scope.agentIds)].sort() : undefined };
  const scopeKey = JSON.stringify([snapshot.providerName, snapshot.agentIds]);
  let flight = flights.get(key);
  const existing = flight?.pending.get(scopeKey);
  if (existing) return existing.promise;
  let resolve!: ReplayJob['resolve'];
  let reject!: ReplayJob['reject'];
  const promise = new Promise<number>((done, fail) => { resolve = done; reject = fail; });
  const job: ReplayJob = { scope: snapshot, deps, promise, resolve, reject };
  if (flight) {
    flight.pending.set(scopeKey, job);
    return promise;
  }
  flight = { pending: new Map([[scopeKey, job]]) };
  const activeFlight = flight;
  flights.set(key, activeFlight);
  void Promise.resolve().then(async () => {
    try {
      while (activeFlight.pending.size) {
        const [pendingKey, pendingJob] = activeFlight.pending.entries().next().value!;
        // A trigger during this pass queues a new trailing job. Identical
        // not-yet-started jobs coalesce, but each scope owns its own result.
        activeFlight.pending.delete(pendingKey);
        try {
          pendingJob.resolve(await replayPendingToNode(db, registry, workspaceId, nodeId, pendingJob.scope, pendingJob.deps));
        } catch (error) {
          pendingJob.reject(error);
        }
      }
    } finally {
      if (flights.get(key) === activeFlight) flights.delete(key);
    }
  });
  return promise;
}

// SQLite's `ORDER BY name` is BINARY collation — UTF-8 byte order. JS string
// comparison is UTF-16 code-unit order, which diverges once a name leaves the
// BMP (a non-BMP name like `🚀` encodes to a surrogate pair whose first code
// unit sorts below `Ｚ`, while its UTF-8 leading byte sorts above). The scoped
// path merges chunks in JS, so it must reproduce the same ordering the
// unscoped `ORDER BY` used or replay frames go out in a different order.
const utf8BinaryOrder = (() => {
  const encoder = new TextEncoder();
  return (a: string, b: string): number => {
    const x = encoder.encode(a);
    const y = encoder.encode(b);
    const n = Math.min(x.length, y.length);
    for (let i = 0; i < n; i++) {
      if (x[i] !== y[i]) return x[i]! - y[i]!;
    }
    return x.length - y.length;
  };
})();

/** Drain a finite per-agent high-water mark in ordered, readiness-checked pages. */
async function replayPendingToNode(
  db: Db,
  registry: NodeConnectionRegistry,
  workspaceId: string,
  nodeId: string,
  scope: NodeDeliveryReplayScope = {},
  deps?: DeliveryReplayDeps,
): Promise<number> {
  const wantedIds = scope.agentIds ? new Set(scope.agentIds) : undefined;
  if (wantedIds?.size === 0) return 0;

  // Resolve the small node roster first. A delivery-first join lets SQLite
  // choose the workspace/status index and scan millions of retained rows.
  // A scoped replay must bound the roster read the same way: agents are never
  // unlinked from location_node_id, so released/offline identities accumulate
  // on a busy node — filtering `wantedIds` in JS here read every retained row
  // (≈6.5k on production) for every single-agent register/recover replay.
  // Push the scope into the primary-key IN list instead; the set is deduped and
  // chunked to stay under D1's bound-parameter cap.
  // The unscoped roster is pinned to the node FK index: D1 keeps no ANALYZE
  // stats, so SQLite otherwise walks agents_workspace_name_unique to satisfy
  // the ORDER BY, reading every agent in the workspace (avg ~5.7k rows,
  // ~33ms in production) to find one node's handful.
  const rosterQuery = (ids?: string[]) => db.select({
    id: sql`${agents.id}`.mapWith(agents.id),
    name: sql`${agents.name}`.mapWith(agents.name),
    providerName: sql`${agents.providerName}`.mapWith(agents.providerName),
    ackSeq: sql`${agents.deliveryAckSeq}`.mapWith(agents.deliveryAckSeq),
  }).from(ids === undefined ? sql`${agents} ${sqlx.indexedBy(db, 'idx_agents_location_node_fk')}` : sql`${agents}`).where(and(
    eq(agents.workspaceId, workspaceId),
    eq(agents.locationType, 'via_node'),
    eq(agents.locationNodeId, nodeId),
    scope.providerName === undefined ? undefined : eq(agents.providerName, scope.providerName),
    ids === undefined ? undefined : inArray(agents.id, ids),
  ));
  const scopedIds = wantedIds ? [...wantedIds].sort() : undefined;
  const recipients = scopedIds === undefined
    ? await rosterQuery().orderBy(asc(agents.name))
    : (await queryInChunks(scopedIds, chunk => rosterQuery(chunk)))
      .sort((a, b) => utf8BinaryOrder(a.name, b.name));

  let delivered = 0;
  for (const recipient of recipients) {
    if (wantedIds && !wantedIds.has(recipient.id)) continue;
    const ready = () => isProviderAgentDeliveryReady(
      registry, workspaceId, nodeId, recipient.providerName, recipient.id,
    );
    if (!ready()) continue;
    // Capture a finite high-water mark: arrivals during replay are handled by
    // live dispatch/the next reconnect, not an indefinitely growing drain.
    const [highWater] = await db.select({ seq: deliveries.seq })
      .from(deliveries).where(and(
        eq(deliveries.workspaceId, workspaceId), eq(deliveries.agentId, recipient.id),
      )).orderBy(sql`${deliveries.seq} DESC`).limit(1);
    if (!highWater) continue;
    let cursor = recipient.ackSeq;
    while (cursor < highWater.seq && ready()) {
      // The literal predicate is essential: SQLite must prove that this
      // query qualifies for the partial index even with bound parameters.
      const page = await db.select({ id: sql<string>`${deliveries.id}`, seq: sql<number>`${deliveries.seq}` })
        .from(sql`${deliveries} ${sqlx.indexedBy(db, 'idx_deliveries_agent_active_seq')}`)
        .where(and(
          eq(deliveries.workspaceId, workspaceId), eq(deliveries.agentId, recipient.id),
          sql`${deliveries.status} IN ('queued', 'delivered')`,
          gt(deliveries.seq, cursor), lte(deliveries.seq, highWater.seq),
        )).orderBy(asc(deliveries.seq)).limit(50);
      if (!page.length) break;
      cursor = page[page.length - 1]!.seq;
      // Hydrate only this bounded ID page. Re-check ownership, ACK, expiry and
      // status here because each await can race a handoff or cumulative ACK.
      const rows = await db.select({
        delivery: indexedDeliveryColumns(),
        recipientAgentName: agents.name,
        recipientProviderName: agents.providerName,
        ackSeq: agents.deliveryAckSeq,
        body: messages.body, blocks: messages.blocks, metadata: messages.metadata,
        replyRequired: messages.replyRequired,
        hasAttachments: messages.hasAttachments, threadId: messages.threadId,
      replyToMessageId: messages.replyToMessageId,
        createdAt: messages.createdAt, channelId: messages.channelId,
        channelName: channels.name, conversationId: dmConversations.id,
        dmType: dmConversations.dmType, senderAgentId: messages.agentId,
        senderAgentName: sql<string | null>`(
          SELECT a.name FROM agents a WHERE a.id = ${messages.agentId}
        )`,
        hasOwnerApproval: messageHasOwnerApproval(),
      }).from(sql`${deliveries} ${sqlx.indexedBy(db, 'idx_deliveries_id_lookup')}`)
        .innerJoin(agents, eq(deliveries.agentId, agents.id))
        .innerJoin(messages, eq(deliveries.messageId, messages.id))
        .innerJoin(channels, eq(messages.channelId, channels.id))
        .leftJoin(dmConversations, eq(dmConversations.channelId, messages.channelId))
        .where(and(
          inArray(deliveries.id, page.map(row => row.id)),
          eq(deliveries.workspaceId, workspaceId),
          eq(agents.locationType, 'via_node'), eq(agents.locationNodeId, nodeId),
          eq(agents.id, recipient.id),
          recipient.providerName === null
            ? isNull(agents.providerName) : eq(agents.providerName, recipient.providerName),
          inArray(deliveries.status, [...ACTIVE_DELIVERY_STATUSES]),
          gt(deliveries.seq, agents.deliveryAckSeq),
          sql`(${deliveries.expiresAt} IS NULL OR ${deliveries.expiresAt} > ${Math.floor(Date.now() / 1000)})`,
        )).orderBy(asc(deliveries.seq));

      const attachments = await fetchAttachmentsBatch(db, workspaceId, [...new Set(rows.map(row => row.delivery.messageId))]);
      const frames: DurableDeliveryFrame[] = [];
      let interrupted = false;
      for (const row of rows) {
        // ACKs and handoffs can race attachment hydration or an earlier send.
        // Revalidate one exact ID without scanning mailbox history.
        const [current] = await db.select({ id: sql<string>`${deliveries.id}` })
          .from(sql`${deliveries} ${sqlx.indexedBy(db, 'idx_deliveries_id_lookup')}`)
          .innerJoin(agents, eq(deliveries.agentId, agents.id))
          .where(and(
            eq(deliveries.id, row.delivery.id), eq(deliveries.workspaceId, workspaceId),
            eq(agents.id, recipient.id), eq(agents.locationType, 'via_node'),
            eq(agents.locationNodeId, nodeId),
            recipient.providerName === null
              ? isNull(agents.providerName) : eq(agents.providerName, recipient.providerName),
            gt(deliveries.seq, agents.deliveryAckSeq),
            inArray(deliveries.status, [...ACTIVE_DELIVERY_STATUSES]),
            sql`(${deliveries.expiresAt} IS NULL OR ${deliveries.expiresAt} > ${Math.floor(Date.now() / 1000)})`,
          )).limit(1);
        if (!current) continue;
        if (!ready()) { interrupted = true; break; }
        const { eventType, eventData } = buildRoutableDeliveryEvent(row, attachments.get(row.delivery.messageId) ?? []);
        frames.push({ frame: buildDeliverFrame({
          delivery_id: row.delivery.id, agent_id: recipient.id,
          agent: row.recipientAgentName, msg_id: row.delivery.messageId,
          seq: row.delivery.seq, mode: wireMode(row.delivery.mode),
          payload: buildDeliverPayload(eventType, eventData),
        }), projection: { replyRequired: row.replyRequired }, replay: true });
      }
      const transitioned = await registry.sendDurableDeliveryBatchToProvider?.(
        workspaceId, nodeId, recipient.providerName, frames,
      ) ?? { sent: [], delivered: [], replied: [], interrupted: true };
      interrupted ||= transitioned.interrupted;
      delivered += transitioned.sent.length;
      // One sender read per replay page and status, never per row; a notify
      // failure must not interrupt the drain. A reply the recipient sent
      // while this page was in flight lands after its `delivered`.
      if (deps) {
        for (const [ids, status] of [[transitioned.delivered, 'delivered'], [transitioned.replied, 'replied']] as const) {
          if (ids.length === 0) continue;
          await notifySenderDeliveryReceipts({ db, engine: deps }, workspaceId, ids, status)
            .catch((err: unknown) => {
              console.warn(`[delivery.replay] sender ${status} notify failed`, {
                workspace_id: workspaceId,
                node_id: nodeId,
                error: err instanceof Error ? err.message : String(err),
              });
            });
        }
      }
      if (interrupted) break;
    }
  }
  return delivered;
}
/**
 * Resolve a status-guarded transition: when the write landed,
 * report the updated row as changed. When it did not (the row was deleted, or a
 * concurrent ack won the race and the row is now terminal), re-read and return
 * the current state as unchanged — never resurrecting it or emitting an event.
 */
async function resolveTransition(
  db: Db,
  workspaceId: string,
  agentId: string,
  deliveryId: string,
  updated: DeliveryRow | undefined,
  existing: { channelId: string; approvalNotice: boolean },
): Promise<TransitionResult | null> {
  if (updated) return {
    delivery: serializeDelivery({ ...updated, channelId: existing.channelId }),
    changed: true,
    ...(existing.approvalNotice ? { approvalNotice: true } : {}),
  };
  const current = await getOwnedDelivery(db, workspaceId, agentId, deliveryId);
  return current ? { delivery: serializeDelivery(current), changed: false } : null;
}
