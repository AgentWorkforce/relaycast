import { sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { reportEngineProgress } from '../lib/engineDiagnostics.js';
import { D1_SAFE_IN_QUERY_CHUNK_SIZE } from '../lib/queryChunks.js';
import * as sqlx from '../db/sqlx.js';

/**
 * Bounded deletion of one workspace's bulk rows, ahead of the final
 * `DELETE FROM workspaces` cascade.
 *
 * Deleting a workspace used to be ONE statement batch: the `workspaces` row's
 * ON DELETE CASCADE removed every message, delivery, log and event of the
 * tenant in a single transaction, firing per-row triggers (mention/search FTS,
 * file cleanup), retried up to five times on failure. On a shared D1 a large
 * tenant held the database for minutes — every other tenant's requests queued
 * behind it (`D1 DB is overloaded`). The reaper drained expired workspaces the
 * same way, including a background reap after every workspace creation.
 *
 * For a workspace above `WORKSPACE_ATOMIC_DELETE_MAX_ROWS`, the bulk tables are
 * drained first in small statements, each followed by an idle pause, so the
 * cleanup never takes more than a fixed share of database time and stops at a
 * wall-clock budget. Only once they are empty does the caller run the final
 * cascade, which then touches a small tenant. Smaller workspaces keep the
 * atomic single-transaction delete.
 *
 * Order matters: `messages.thread_id`, `messages.agent_id` and
 * `channels.created_by` are NO ACTION references, enforced per statement. So
 * messages are drained newest first (a reply is always newer than its root)
 * with the retention guard that never removes a root still holding replies,
 * and agents go last, guarded against any remaining reference. Tables that
 * cascade from messages (deliveries, message_logs) are drained before them so
 * each message statement stays small.
 */
interface DrainStep {
  table: string;
  chunk: number;
  where?: string;
  order?: string;
  /**
   * Fan-out tables keyed by this one's `id` and without a `workspace_id` of
   * their own. Each round reads ONE page of this table's ids (at most
   * D1_SAFE_IN_QUERY_CHUNK_SIZE, so they can be bound), drains those parents'
   * children through the foreign-key index, then deletes exactly those ids.
   * Neither a child query nor a parent cascade ever searches or removes more
   * than one page's worth, and an overlapping drain of the same workspace
   * finds the page already gone instead of moving on to an undrained one.
   */
  children?: readonly { table: string; key: string; chunk?: number }[];
}

const CHILD_CHUNK = 500;

const DRAIN_STEPS: readonly DrainStep[] = [
  { table: 'deliveries', chunk: 500 },
  { table: 'message_logs', chunk: 500 },
  { table: 'workspace_events', chunk: 500 },
  { table: 'session_events', chunk: 500 },
  { table: 'action_invocations', chunk: 500 },
  { table: 'usage_records', chunk: 500 },
  // Append-only history that outlives message retention and agent deletion.
  { table: 'message_sessions', chunk: 500 },
  { table: 'agent_identity_audit', chunk: 500 },
  { table: 'direct_dm_idempotency', chunk: 500 },
  { table: 'routing_failures', chunk: 500 },
  { table: 'a2a_inbound', chunk: 500 },
  { table: 'a2a_egress', chunk: D1_SAFE_IN_QUERY_CHUNK_SIZE, children: [{ table: 'a2a_egress_context', key: 'id' }] },
  // One webhook delivery per (event, matching subscription).
  { table: 'pending_events', chunk: D1_SAFE_IN_QUERY_CHUNK_SIZE, children: [{ table: 'webhook_deliveries', key: 'event_id' }] },
  // Coalescing trigger buffers and their waiting messages.
  { table: 'trigger_buffers', chunk: D1_SAFE_IN_QUERY_CHUNK_SIZE, children: [{ table: 'trigger_buffer_events', key: 'buffer_id' }] },
  // Per-message fan-out (one receipt per reader). Deleting a message fires
  // the FTS delete triggers.
  {
    table: 'messages',
    chunk: D1_SAFE_IN_QUERY_CHUNK_SIZE,
    where: 'NOT EXISTS (SELECT 1 FROM messages replies WHERE replies.thread_id = messages.id)',
    order: 'length(id) DESC, id DESC',
    children: [
      { table: 'read_receipts', key: 'message_id' },
      { table: 'reactions', key: 'message_id' },
      { table: 'message_attachments', key: 'message_id' },
      { table: 'dm_thread_reads', key: 'thread_id' },
    ],
  },
  // Each file row enqueues its blob in the durable cleanup outbox (trigger),
  // which the reaper drains.
  { table: 'files', chunk: 200 },
  { table: 'dm_conversations', chunk: D1_SAFE_IN_QUERY_CHUNK_SIZE, children: [{ table: 'dm_participants', key: 'conversation_id' }] },
  // Cascades webhooks.
  { table: 'channels', chunk: D1_SAFE_IN_QUERY_CHUNK_SIZE, children: [{ table: 'channel_members', key: 'channel_id' }] },
  // A person agent can hold many device tokens. Drain them in pages before the
  // agents cascade removes them in one statement.
  { table: 'agent_device_tokens', chunk: 500 },
  { table: 'mobile_push_devices', chunk: 500 },
  // Limit each alert delete to at most 500 cascading delivery rows.
  {
    table: 'owner_inbox_alert_scopes', chunk: D1_SAFE_IN_QUERY_CHUNK_SIZE, children: [
      { table: 'owner_inbox_alerts', key: 'scope_id', chunk: 25 },
      { table: 'owner_inbox_alert_credentials', key: 'scope_id' },
    ],
  },
  // Last of the bulk tables: messages, channels and files are NO ACTION
  // references to agents, so an agent still referenced is left to the cascade.
  {
    table: 'agents',
    chunk: 200,
    where: [
      'NOT EXISTS (SELECT 1 FROM messages m WHERE m.agent_id = agents.id)',
      'NOT EXISTS (SELECT 1 FROM channels c WHERE c.created_by = agents.id)',
      'NOT EXISTS (SELECT 1 FROM files f WHERE f.uploaded_by = agents.id)',
      'NOT EXISTS (SELECT 1 FROM webhooks w WHERE w.created_by = agents.id)',
    ].join(' AND '),
  },
  { table: 'nodes', chunk: 200 },
  // Append sender cleanup after the existing tenant cleanup order.
  { table: 'sender_challenges', chunk: 500 },
  { table: 'sender_enrollment_operations', chunk: 500 },
  { table: 'sender_incarnations', chunk: 500 },
  // Messaging policy snapshot (up to tens of thousands of rows) and reply grants.
  { table: 'messaging_reply_grants', chunk: 500 },
  { table: 'messaging_policy_agents', chunk: 500 },
  { table: 'messaging_policy_guest_grants', chunk: 500 },
  { table: 'messaging_policy_people', chunk: 500 },
  { table: 'messaging_policies', chunk: 500 },
];

/** Tables the drain pages through, children included (for coverage checks). */
export function drainedWorkspaceTables(): string[] {
  return DRAIN_STEPS.flatMap(step => [step.table, ...(step.children ?? []).map(child => child.table)]);
}

// Names below are the constants above, never input.

/**
 * One page of `step` in this workspace, as `column` values. The child deletes
 * and the parent delete of a round embed this exact subquery (ids are not
 * bound: a page would exceed D1's 100-parameter limit), so they see the same
 * rows. Its LIMIT bounds the parent search.
 */
function pageSql(db: object, step: DrainStep, workspaceId: string, column: 'id' | 'rowid', limit = step.chunk) {
  return sql`
    SELECT ${column === 'rowid' ? sqlx.rowid(db) : sql.raw(column)} FROM ${sql.raw(step.table)}
    WHERE workspace_id = ${workspaceId}${step.where ? sql.raw(` AND ${step.where}`) : sql``}
    ${step.order ? sql.raw(`ORDER BY ${step.order}`) : sql``}
    LIMIT ${limit}
  `;
}

function childPageSql(db: object, child: { table: string; key: string }, parentPage: ReturnType<typeof pageSql>, limit: number) {
  return sql`
    SELECT ${sqlx.rowid(db)} FROM ${sql.raw(child.table)}
    WHERE ${sql.raw(child.key)} IN (${parentPage})
    LIMIT ${limit}
  `;
}

/**
 * Bulk rows above which a workspace is too large to delete in one atomic
 * transaction. Below it, deletion keeps its atomic contract (all or nothing,
 * storage failures reported synchronously); above it, the workspace is
 * tombstoned and drained in bounded steps.
 */
export const WORKSPACE_ATOMIC_DELETE_MAX_ROWS = 2_000;

/**
 * True when the workspace holds more than `maxRows` bulk rows. Each probe is an
 * index range capped at the remaining allowance, so the check itself is
 * bounded no matter how large the tenant is.
 */
export async function exceedsAtomicDeleteSize(
  db: Db,
  workspaceId: string,
  maxRows = WORKSPACE_ATOMIC_DELETE_MAX_ROWS,
): Promise<boolean> {
  let seen = 0;
  const count = async (query: ReturnType<typeof sql>) => {
    const [row] = await sqlx.all<{ n: number }>(db, sql`SELECT count(*) AS n FROM (${query})`);
    seen += Number(row?.n ?? 0);
    return seen > maxRows;
  };
  for (const step of DRAIN_STEPS) {
    // Unguarded, unordered: the probe counts rows, it does not choose a page.
    const plain = { ...step, where: undefined, order: undefined };
    if (await count(pageSql(db, plain, workspaceId, 'rowid', maxRows - seen + 1))) return true;
    for (const child of step.children ?? []) {
      // Children of at most the first maxRows + 1 parents: if there are more
      // parents than that, the parent count above already decided.
      const parents = pageSql(db, plain, workspaceId, 'id', maxRows + 1);
      if (await count(childPageSql(db, child, parents, maxRows - seen + 1))) return true;
      if (child.table === 'owner_inbox_alerts') {
        const alerts = sql`SELECT id FROM owner_inbox_alerts WHERE scope_id IN (${parents}) LIMIT ${maxRows + 1}`;
        if (await count(childPageSql(db, { table: 'owner_inbox_alert_deliveries', key: 'alert_id' }, alerts, maxRows - seen + 1))) return true;
      }
    }
  }
  return false;
}

/** Default wall-clock budget for one drain call. */
export const WORKSPACE_DRAIN_MAX_DURATION_MS = 2_000;
/**
 * Fraction of wall time spent in drain statements; the rest is idle. At 0.5
 * every statement is followed by a pause as long as it took.
 */
export const WORKSPACE_DRAIN_DUTY_CYCLE = 0.5;

export interface WorkspaceDrainOptions {
  /** Absolute wall-clock deadline (ms since epoch); overrides maxDurationMs. */
  deadline?: number;
  maxDurationMs?: number;
  dutyCycle?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface WorkspaceDrainResult {
  /** True when every bulk table is empty for this workspace. */
  complete: boolean;
  rows: number;
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function drainWorkspaceRows(
  db: Db,
  workspaceId: string,
  options: WorkspaceDrainOptions = {},
): Promise<WorkspaceDrainResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = options.deadline ?? now() + (options.maxDurationMs ?? WORKSPACE_DRAIN_MAX_DURATION_MS);
  const duty = Math.min(Math.max(options.dutyCycle ?? WORKSPACE_DRAIN_DUTY_CYCLE, 0.05), 1);
  let rows = 0;

  // The deadline stops a call only once it has deleted something. Every call
  // re-checks the already-empty tables first; were those cheap probes allowed
  // to spend a short slice (the reaper splits its budget across workspaces),
  // a call could end before reaching the rows left, and every later call the
  // same way. The overrun is bounded: at most one probe per step plus a page.
  const spent = () => rows > 0 && now() >= deadline;

  // One paced, deadline-checked statement. Returns rows deleted, or null when
  // the budget is spent before it could run.
  const run = async (table: string, rowids: ReturnType<typeof sql>): Promise<number | null> => {
    if (spent()) return null;
    const started = now();
    const deleted = await sqlx.all(db, sql`DELETE FROM ${sql.raw(table)} WHERE ${sqlx.rowid(db)} IN (${rowids}) RETURNING 1`);
    const elapsed = now() - started;
    rows += deleted.length;
    if (deleted.length > 0) {
      reportEngineProgress({
        operation: 'workspace.delete', workspaceId, phase: 'batch', table, rows: deleted.length,
        remaining: null, durationMs: elapsed,
      });
      // Every page that deleted rows is paced, a table's last one included.
      const idle = elapsed * (1 / duty - 1);
      if (idle > 0) await sleep(Math.min(idle, Math.max(0, deadline - now())));
    }
    return deleted.length;
  };

  for (const step of DRAIN_STEPS) {
    for (;;) {
      if (spent()) return { complete: false, rows };
      let deleted: number | null;
      let pageSize: number;
      if (step.children) {
        const ids = (await sqlx.all<{ id: string }>(db, pageSql(db, step, workspaceId, 'id'))).map(row => row.id);
        pageSize = ids.length;
        if (ids.length === 0) break;
        const page = sql.join(ids.map(id => sql`${id}`), sql`, `);
        for (const child of step.children) {
          const chunk = child.chunk ?? CHILD_CHUNK;
          for (;;) {
            const removed = await run(child.table, sql`
              SELECT ${sqlx.rowid(db)} FROM ${sql.raw(child.table)} WHERE ${sql.raw(child.key)} IN (${page}) LIMIT ${chunk}
            `);
            if (removed === null) return { complete: false, rows };
            if (removed < chunk) break;
          }
        }
        // Exactly the parents whose children were drained, guard re-checked.
        deleted = await run(step.table, sql`
          SELECT ${sqlx.rowid(db)} FROM ${sql.raw(step.table)}
          WHERE id IN (${page})${step.where ? sql.raw(` AND ${step.where}`) : sql``}
        `);
      } else {
        deleted = await run(step.table, pageSql(db, step, workspaceId, 'rowid'));
        pageSize = deleted ?? 0;
      }
      if (deleted === null) return { complete: false, rows };
      // Unguarded: a short page means the table is empty. Guarded (messages,
      // agents): a short page can still precede rows the guard held back (a
      // root behind its replies), so only an empty page ends the step; rows
      // the guard holds back for good are left to the final cascade.
      // A page an overlapping drain already removed (deleted 0 of a non-empty
      // page) is not the end: the next round reads the next page.
      if (step.where ? pageSize === 0 : pageSize < step.chunk) break;
    }
  }
  return { complete: true, rows };
}
