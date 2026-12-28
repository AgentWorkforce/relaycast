import { eq, sql } from 'drizzle-orm';
import { agents, deliveries, pendingEvents } from '../db/tables.js';
import * as sqlx from '../db/sqlx.js';
import type { EngineDb } from '../ports/database.js';
import {
  MAX_STORED_WEBHOOK_RECIPIENTS,
  MAX_WEBHOOK_RECIPIENTS,
  subscriptionWantsEvent,
} from './eventDelivery.js';
import type { SubscriptionMatcher } from './eventSubscription.js';

/**
 * One reply's delivery rows, still guarded by workspace. Without ANALYZE,
 * SQLite can seek a workspace-leading deliveries index on `workspace_id = ?`
 * and filter all retained history. SQLite's unary `+` keeps that term a filter,
 * so `deliveries_message_agent_unique` seeks the message's rows. PostgreSQL
 * gets the bare term ({@link sqlx.unindexed}).
 */
export function replyDeliveries(db: sqlx.DialectSource, workspaceId: string, messageId: string) {
  return sql`${sqlx.unindexed(db, deliveries.workspaceId)} = ${workspaceId} AND ${deliveries.messageId} = ${messageId}`;
}

/** The webhook recipients of a committed reply (the transactional sender path). */
export function selectReplyRecipients(db: EngineDb, workspaceId: string, messageId: string) {
  return db.select({ agent_id: deliveries.agentId, agent_name: agents.name, delivery_id: deliveries.id, seq: deliveries.seq })
    .from(deliveries).innerJoin(agents, eq(agents.id, deliveries.agentId))
    .where(replyDeliveries(db, workspaceId, messageId));
}

/**
 * D1 cannot call withStoredRecipients between the delivery INSERT and commit.
 * Apply the same send-time filter and bounds in the batch, then return exactly
 * the stored payload for the queue. Only actual deliveries have a mailbox seq.
 */
export function buildReplyWebhookWrite(
  db: EngineDb,
  workspaceId: string,
  messageId: string,
  data: Record<string, unknown>,
  matchers: SubscriptionMatcher[] | null,
) {
  // Resolve type, channel and mentions now. A recipient match must wait for
  // delivery allocation. An unavailable subscription probe keeps all up to
  // the storage bound, just like the ordinary webhook path.
  const candidates = matchers?.filter(({ events, filter }) => subscriptionWantsEvent(
    { events, filter: { ...filter, recipients: undefined } }, 'thread.reply', data,
  ));
  if (candidates?.length === 0) return undefined;
  const unconditional = !candidates || candidates.some(({ filter }) => !filter?.recipients);
  const names = [...new Set(candidates?.flatMap(({ filter }) => filter?.recipients ?? []))];
  const matched = !candidates ? sql`1` : names.length === 0 ? sql`0` : sql`(
    ${sqlx.inJsonArray(db, deliveries.agentId, names)} OR ${sqlx.inJsonArray(db, agents.name, names)}
  )`;

  // Keep the first 500 and any later matches up to the outbox cap. Count
  // before filtering, including when all later recipients are discarded.
  const recipient = sqlx.jsonObject(db, sql`
    'agent_id', agent_id, 'agent_name', agent_name, 'delivery_id', delivery_id, 'seq', seq
  `);
  const summary = sql`(
    SELECT ${sqlx.jsonAgg(db, recipient)} AS recipients, MAX(total) AS total, MAX(matched) AS wanted
    FROM (
      SELECT * FROM (
        SELECT ${deliveries.agentId} AS agent_id, ${agents.name} AS agent_name,
          ${deliveries.id} AS delivery_id, ${deliveries.seq} AS seq, ${matched} AS matched,
          ROW_NUMBER() OVER (ORDER BY ${deliveries.agentId}) AS position, COUNT(*) OVER () AS total
        FROM ${deliveries} JOIN ${agents} ON ${agents.id} = ${deliveries.agentId}
        WHERE ${replyDeliveries(db, workspaceId, messageId)}
      ) WHERE position <= ${MAX_WEBHOOK_RECIPIENTS} OR matched
      ORDER BY position LIMIT ${MAX_STORED_WEBHOOK_RECIPIENTS}
    )
  ) AS summary`;
  const body = sql`CASE WHEN summary.total > ${MAX_WEBHOOK_RECIPIENTS}
    THEN ${JSON.stringify({ ...data, recipients_truncated: true })} ELSE ${JSON.stringify(data)} END`;
  const payload = sqlx.jsonSet(db, body, '$.recipients', sqlx.json(db, sql`summary.recipients`), 'json');
  return db.insert(pendingEvents).select((qb) => qb.select({
    id: sql`${messageId}`,
    workspaceId: sql`${workspaceId}`,
    eventType: sql`'thread.reply'`,
    payload,
    status: sql`'pending'`,
    attempts: sql`0`,
    maxAttempts: sql`32`,
    webhookInitialized: sql`0`,
    lastError: sql`NULL`,
    createdAt: sqlx.now(db),
    processAfter: sqlx.now(db),
    completedAt: sql`NULL`,
  }).from(summary).where(unconditional ? undefined : sql`summary.wanted`))
    .returning({ payload: pendingEvents.payload });
}
