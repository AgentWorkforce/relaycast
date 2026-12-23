import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { workspaceEvents } from '../db/tables.js';
import type { EngineDb } from '../ports/database.js';
import * as sqlx from '../db/sqlx.js';
import { withSeqLock } from './seqLock.js';
import type { ObserverEventMessage } from './observerToken.js';

/** Default page size for {@link listWorkspaceEvents}. */
export const WORKSPACE_EVENT_LIST_DEFAULT_LIMIT = 200;
/** Max page size for {@link listWorkspaceEvents}. */
export const WORKSPACE_EVENT_LIST_MAX_LIMIT = 500;

export interface WorkspaceEventInput {
  type: string;
  channelId?: string | null;
  /** The exact `transformForClient(event)` frame published to the workspace stream (without `seq`). */
  payload: Record<string, unknown>;
}

export interface WorkspaceEventRecord {
  seq: number;
  type: string;
  channel_id: string | null;
  payload: Record<string, unknown>;
  created_at: string;
}

// Each VALUES row binds workspace_id, type, channel_id, and payload. Twenty-four
// rows use 96 bindings, below D1's 100-bound-parameter ceiling, while allowing
// one maintenance statement to append events for many workspaces.
const WORKSPACE_EVENT_APPEND_BATCH_SIZE = 24;

export interface ScopedWorkspaceEventInput {
  workspaceId: string;
  input: WorkspaceEventInput;
  /** Filter-only context for observer streams; not appended or published. */
  observerMessage?: ObserverEventMessage;
}

function nextSeqSql(workspaceId: string) {
  return sql<number>`(
    SELECT COALESCE(MAX(we.seq), 0) + 1
    FROM workspace_events we
    WHERE we.workspace_id = ${workspaceId}
  )`;
}

/**
 * The sequence lock that serializes `nextSeqSql` for one workspace on
 * PostgreSQL (a no-op on SQLite, whose writers are already serialized).
 */
function workspaceSeqLock(workspaceId: string): sqlx.SeqLockTarget {
  return { kind: 'workspace_event', workspaceId };
}

/**
 * Build a strict append for callers that atomically admit the event with a mutation.
 * On PostgreSQL wrap it in `seqLockedWrite(db, { kind: 'workspace_event', workspaceId }, ...)`
 * so the per-workspace sequence lock is taken in the same transaction.
 */
export function buildWorkspaceEventWrite(db: EngineDb, workspaceId: string, input: WorkspaceEventInput) {
  return db.insert(workspaceEvents).values({
    workspaceId, seq: nextSeqSql(workspaceId), type: input.type,
    channelId: input.channelId ?? null, payload: JSON.stringify(input.payload),
  }).returning({ seq: workspaceEvents.seq });
}

/**
 * Append one event to the durable workspace event log. `seq` is per-workspace
 * monotonic from 1, assigned inside the INSERT itself (same pattern as the
 * deliveries mailbox `nextSeqSql`).
 *
 * Best-effort by contract: on any failure this logs a warning and returns
 * `null` — callers still publish to the live stream and must never fail the
 * request because the log append did.
 *
 * @returns The assigned seq, or `null` when the append failed.
 */
export async function appendWorkspaceEvent(
  db: EngineDb,
  workspaceId: string,
  input: WorkspaceEventInput,
): Promise<number | null> {
  try {
    const [row] = await withSeqLock(db, workspaceSeqLock(workspaceId), (tx) => buildWorkspaceEventWrite(tx, workspaceId, input));
    return row?.seq ?? null;
  } catch (err) {
    console.warn('[workspace.events] append failed', {
      workspace_id: workspaceId,
      event_type: input.type,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Append several events with one monotonic sequence allocation per SQL batch.
 * The high-water lookup and all inserts live in the same statement, so concurrent
 * appenders cannot reserve the same sequence range. Results align with inputs;
 * a failed batch is represented by nulls and does not stop later batches.
 */
export async function appendWorkspaceEventBatch(
  db: EngineDb,
  inputs: readonly ScopedWorkspaceEventInput[],
): Promise<Array<number | null>> {
  return appendEventBatches(db, inputs);
}

// Encode each caller's payload before it can enter a shared statement. A
// serialization error must reject only its own caller. Never share observer
// filters, publishers or error callbacks between dispatches.
function prepareEvent({ workspaceId, input }: ScopedWorkspaceEventInput) {
  return { workspaceId, type: input.type, channelId: input.channelId ?? null, payload: JSON.stringify(input.payload) };
}

type PreparedEvent = ReturnType<typeof prepareEvent>;

async function appendEventBatches(
  db: EngineDb,
  inputs: readonly (ScopedWorkspaceEventInput | PreparedEvent)[],
): Promise<Array<number | null>> {
  const assigned: Array<number | null> = [];

  for (let offset = 0; offset < inputs.length; offset += WORKSPACE_EVENT_APPEND_BATCH_SIZE) {
    const batch = inputs.slice(offset, offset + WORKSPACE_EVENT_APPEND_BATCH_SIZE)
      .map(event => 'input' in event ? prepareEvent(event) : event);
    const values = sql.join(batch.map((event, index) => sql`(
      ${sql.raw(String(index))},
      ${event.workspaceId},
      ${event.type},
      ${event.channelId},
      ${event.payload}
    )`), sql`, `);

    try {
      // A grouped MAX over a join walks all retained events. Seek the end of
      // the existing (workspace_id, seq) key once per distinct workspace instead.
      // Materialize before inserting so every event uses the same base even if
      // SQLite would otherwise inline the CTE and observe this batch's inserts.
      const locks = [...new Set(batch.map((event) => event.workspaceId))].sort().map(workspaceSeqLock);
      const rows = await withSeqLock(db, locks, (tx) => sqlx.all<{ workspace_id: string; seq: number }>(tx, sql`
        WITH
          input_events(global_ord, workspace_id, type, channel_id, payload) AS (VALUES ${values}),
          ranked AS (
            SELECT
              input_events.*,
              ROW_NUMBER() OVER (
                PARTITION BY input_events.workspace_id
                ORDER BY input_events.global_ord
              ) AS workspace_ord
            FROM input_events
          ),
          bases AS MATERIALIZED (
            SELECT
              workspaces.workspace_id,
              COALESCE((
                SELECT we.seq
                FROM workspace_events we
                WHERE we.workspace_id = workspaces.workspace_id
                ORDER BY we.seq DESC
                LIMIT 1
              ), 0) AS base_seq
            FROM (SELECT DISTINCT workspace_id FROM input_events) workspaces
          )
        INSERT INTO workspace_events (workspace_id, seq, type, channel_id, payload)
        SELECT
          ranked.workspace_id,
          bases.base_seq + ranked.workspace_ord,
          ranked.type,
          ranked.channel_id,
          ranked.payload
        FROM ranked
        INNER JOIN bases ON bases.workspace_id = ranked.workspace_id
        ORDER BY ranked.global_ord
        RETURNING workspace_id, seq
      `));
      if ((rows ?? []).length !== batch.length) {
        throw new Error(`expected ${batch.length} appended events, received ${(rows ?? []).length}`);
      }
      const seqsByWorkspace = new Map<string, number[]>();
      for (const row of rows ?? []) {
        const seqs = seqsByWorkspace.get(row.workspace_id) ?? [];
        seqs.push(row.seq);
        seqsByWorkspace.set(row.workspace_id, seqs);
      }
      for (const seqs of seqsByWorkspace.values()) seqs.sort((a, b) => a - b);
      assigned.push(...batch.map((event) => seqsByWorkspace.get(event.workspaceId)?.shift() ?? null));
    } catch (err) {
      console.warn('[workspace.events] batch append failed', {
        workspace_count: new Set(batch.map((event) => event.workspaceId)).size,
        event_count: batch.length,
        error: err instanceof Error ? err.message : String(err),
      });
      assigned.push(...batch.map(() => null));
    }
  }

  return assigned;
}

export async function appendWorkspaceEvents(
  db: EngineDb,
  workspaceId: string,
  inputs: readonly WorkspaceEventInput[],
): Promise<Array<number | null>> {
  return appendWorkspaceEventBatch(
    db,
    inputs.map((input) => ({ workspaceId, input })),
  );
}

function parsePayload(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through — a corrupt row must not fail the whole page.
  }
  return {};
}

/**
 * List workspace events with `seq > since`, ordered by seq ascending.
 * `latestSeq` is `MAX(seq)` for the workspace (0 when the log is empty), so
 * clients can tell whether they are caught up.
 */
export async function listWorkspaceEvents(
  db: EngineDb,
  workspaceId: string,
  opts: { since?: number; limit?: number } = {},
): Promise<{ events: WorkspaceEventRecord[]; latestSeq: number }> {
  const since = Math.max(0, opts.since ?? 0);
  const limit = Math.min(
    Math.max(1, opts.limit ?? WORKSPACE_EVENT_LIST_DEFAULT_LIMIT),
    WORKSPACE_EVENT_LIST_MAX_LIMIT,
  );

  const [rows, [latest]] = await Promise.all([
    db
      .select()
      .from(workspaceEvents)
      .where(and(eq(workspaceEvents.workspaceId, workspaceId), gt(workspaceEvents.seq, since)))
      .orderBy(asc(workspaceEvents.seq))
      .limit(limit),
    db
      .select({ latestSeq: sql<number>`COALESCE(MAX(${workspaceEvents.seq}), 0)` })
      .from(workspaceEvents)
      .where(eq(workspaceEvents.workspaceId, workspaceId)),
  ]);

  return {
    events: rows.map((row) => ({
      seq: row.seq,
      type: row.type,
      channel_id: row.channelId,
      payload: parsePayload(row.payload),
      created_at: row.createdAt.toISOString(),
    })),
    latestSeq: latest?.latestSeq ?? 0,
  };
}

interface WorkspaceStreamPublisher {
  publishToWorkspaceStream(args: { workspaceId: string; event: Record<string, unknown>; observerMessage?: ObserverEventMessage }): Promise<void>;
}

/**
 * Shared "append + stamp + publish" path used by every workspace stream call
 * site: append the frame to the durable log first, stamp the assigned seq onto
 * the published frame as a top-level `seq` field, then publish. Both steps are
 * best-effort — an append failure publishes the unstamped frame, and a publish
 * failure is reported via `onPublishError` rather than thrown.
 */
export async function appendAndPublishWorkspaceEvent(
  deps: { db: EngineDb; realtime: WorkspaceStreamPublisher },
  workspaceId: string,
  input: WorkspaceEventInput,
  onPublishError?: (err: unknown) => void,
): Promise<void> {
  const seq = await appendWorkspaceEvent(deps.db, workspaceId, input);
  const event = seq == null ? input.payload : { ...input.payload, seq };
  try {
    await deps.realtime.publishToWorkspaceStream({ workspaceId, event });
  } catch (err) {
    onPublishError?.(err);
  }
}

/**
 * Append and publish only when a database predicate is still true at the
 * insertion point. The predicate and INSERT are one statement, so a competing
 * state transition either follows the appended event or wins and suppresses
 * it; there is no check-then-publish window.
 */
export async function appendAndPublishWorkspaceEventWhen(
  deps: { db: EngineDb; realtime: WorkspaceStreamPublisher },
  workspaceId: string,
  input: WorkspaceEventInput,
  predicate: SQL,
  onPublishError?: (err: unknown) => void,
): Promise<boolean> {
  let seq: number;
  try {
    const rows = await withSeqLock(deps.db, workspaceSeqLock(workspaceId), (tx) => sqlx.all<{ seq: number }>(tx, sql`
      INSERT INTO workspace_events (workspace_id, seq, type, channel_id, payload)
      SELECT
        ${workspaceId},
        ${nextSeqSql(workspaceId)},
        ${input.type},
        ${input.channelId ?? null},
        ${JSON.stringify(input.payload)}
      WHERE ${predicate}
      RETURNING seq
    `));
    const row = rows?.[0];
    if (!row) return false;
    seq = row.seq;
  } catch (err) {
    console.warn('[workspace.events] guarded append failed', {
      workspace_id: workspaceId,
      event_type: input.type,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }

  try {
    await deps.realtime.publishToWorkspaceStream({
      workspaceId,
      event: { ...input.payload, seq },
    });
  } catch (err) {
    onPublishError?.(err);
  }
  return true;
}

/** Batch form used by bounded maintenance jobs to stay under D1 query limits. */
export async function appendAndPublishWorkspaceEvents(
  deps: { db: EngineDb; realtime: WorkspaceStreamPublisher },
  workspaceId: string,
  inputs: readonly WorkspaceEventInput[],
  onPublishError?: (err: unknown) => void,
): Promise<void> {
  await appendAndPublishWorkspaceEventBatch(
    deps,
    inputs.map((input) => ({ workspaceId, input })),
    onPublishError,
  );
}

interface ReceiptBatch {
  events: PreparedEvent[] | null;
  started: boolean;
  result: Promise<Array<number | null>>;
}

interface ReceiptQueue {
  tails: Map<string, ReceiptBatch>;
  pending: Map<string, number>;
  total: number;
  closing: boolean;
  direct: number;
  empty?: Promise<void>;
  resolveEmpty?: () => void;
}

const receiptQueues = new WeakMap<EngineDb, ReceiptQueue>();
// Count events, including multi-receipt calls and the in-flight batch.
// Overflow uses the original append path with its normal pool timeouts,
// preserving the chance of replay without growing the promise chain.
const MAX_WORKSPACE_RECEIPTS = 16 * WORKSPACE_EVENT_APPEND_BATCH_SIZE;
const MAX_HANDLE_RECEIPTS = 16 * MAX_WORKSPACE_RECEIPTS;

function receiptQueue(db: EngineDb): ReceiptQueue {
  let queue = receiptQueues.get(db);
  if (!queue) {
    queue = { tails: new Map(), pending: new Map(), total: 0, closing: false, direct: 0 };
    receiptQueues.set(db, queue);
  }
  return queue;
}

/** Fence the coalescer before ending a PostgreSQL pool. The tail includes
 * every preceding flush. Bound this drain, independently of pool shutdown. */
export async function drainReceiptAppends(db: EngineDb, timeoutMs = 5000): Promise<void> {
  const queue = receiptQueue(db);
  queue.closing = true;
  if (!queue.total && !queue.direct) return;
  queue.empty ??= new Promise<void>(resolve => { queue.resolveEmpty = resolve; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      queue.empty,
      new Promise<void>(resolve => {
        timer = setTimeout(() => {
          console.warn('[workspace.events] receipt drain timed out', { pending: queue.total + queue.direct });
          resolve();
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Concurrent ACKs for a hot workspace otherwise occupy a pool connection each
 * waiting for the same sequence lock. Keep one append in flight per handle and
 * workspace. Collect arrivals until their turn, with no timer or background
 * work after callers settle. A large existing dispatch keeps its own SQL
 * chunks and callers never straddle two coalesced groups.
 */
async function appendReceiptEvents(
  db: EngineDb,
  workspaceId: string,
  inputs: readonly ScopedWorkspaceEventInput[],
): Promise<Array<number | null>> {
  const queue = receiptQueue(db);
  const pending = queue.pending.get(workspaceId) ?? 0;
  if (queue.closing || pending + inputs.length > MAX_WORKSPACE_RECEIPTS ||
      queue.total + inputs.length > MAX_HANDLE_RECEIPTS) {
    // Track even an oversized dispatch across every chunk. As before batching,
    // concurrent direct appends can acquire the sequence lock in either order.
    queue.direct += inputs.length;
    try {
      return await appendWorkspaceEventBatch(db, inputs);
    } finally {
      queue.direct -= inputs.length;
      if (!queue.total && !queue.direct) queue.resolveEmpty?.();
    }
  }
  // Only merge singleton ACKs. Already batched calls wait their turn but
  // retain their own chunk boundaries and sequential publication loop.
  const events = inputs.length === 1 ? inputs.map(prepareEvent) : null;
  const { tails } = queue;
  queue.total += inputs.length;
  queue.pending.set(workspaceId, pending + inputs.length);
  const tail = tails.get(workspaceId);
  if (events && tail?.events && !tail.started && tail.events.length < WORKSPACE_EVENT_APPEND_BATCH_SIZE) {
    const offset = tail.events.length;
    tail.events.push(...events);
    return (await tail.result).slice(offset, offset + events.length);
  }

  const flush = async () => {
    batch.started = true;
    try {
      return await appendEventBatches(db, events ?? inputs);
    } finally {
      const count = events?.length ?? inputs.length;
      queue.total -= count;
      if (!queue.total && !queue.direct) queue.resolveEmpty?.();
      const left = queue.pending.get(workspaceId)! - count;
      if (left) queue.pending.set(workspaceId, left);
      else queue.pending.delete(workspaceId);
      if (tails.get(workspaceId) === batch) tails.delete(workspaceId);
    }
  };
  // A previous failure must not poison the next batch. Never retry an
  // ambiguous commit. The normal append path already returns nulls on error.
  const previous = tail?.result ?? Promise.resolve();
  const batch: ReceiptBatch = { events, started: false, result: previous.then(flush, flush) };
  tails.set(workspaceId, batch);
  return (await batch.result).slice(0, inputs.length);
}

function isSenderReceipt(type: string): boolean {
  return type === 'delivery.acked' || type === 'delivery.delivered' || type === 'delivery.replied';
}

/** Batch form that can append and publish events across several workspaces. */
export async function appendAndPublishWorkspaceEventBatch(
  deps: { db: EngineDb; realtime: WorkspaceStreamPublisher },
  events: readonly ScopedWorkspaceEventInput[],
  onPublishError?: (err: unknown) => void,
): Promise<void> {
  const receiptWorkspace = events[0]?.workspaceId;
  const coalesce = receiptWorkspace !== undefined && deps.db.engineDialect === 'pg'
    && !sqlx.inPgTransaction(deps.db)
    && events.every((e) => e.workspaceId === receiptWorkspace && isSenderReceipt(e.input.type));
  const seqs = coalesce
    ? await appendReceiptEvents(deps.db, receiptWorkspace, events)
    : await appendWorkspaceEventBatch(deps.db, events);
  for (let index = 0; index < events.length; index++) {
    const { workspaceId, input, observerMessage } = events[index];
    const seq = seqs[index];
    const event = seq == null ? input.payload : { ...input.payload, seq };
    try {
      await deps.realtime.publishToWorkspaceStream({ workspaceId, event, ...(observerMessage ? { observerMessage } : {}) });
    } catch (err) {
      onPublishError?.(err);
    }
  }
}
