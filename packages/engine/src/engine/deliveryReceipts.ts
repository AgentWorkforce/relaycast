import { inPgTransaction } from '../db/sqlx.js';
import { workspaceBatch } from './pgWorkspaceBatch.js';
import { and, eq, inArray } from 'drizzle-orm';
import { agents, channels, deliveries, dmConversations, messages } from '../db/tables.js';
import { queryInChunks } from '../lib/queryChunks.js';
import { toIso } from '../lib/serialize.js';
import { publishEventsToAgents, type EventDispatchDeps } from './eventDispatch.js';
import { isApprovalDecisionNotice } from './messageMetadata.js';
import { messageObserverColumns, messageObserverEventContext, observerEventMessage } from './observerToken.js';

/** The delivery transitions a sender is told about. */
export type SenderDeliveryReceiptStatus = 'delivered' | 'acked' | 'replied';

/**
 * Tell each message sender that one of its deliveries moved to `status`:
 * `delivery.delivered` when the row was handed to the recipient (`queued` ->
 * `delivered`) or the receiving software accepted it (`accepted: true`),
 * `delivery.acked` when the recipient consumed it, `delivery.replied` when the
 * recipient sent a DM back (`reply_message_id`). The event reaches the sender
 * through the agent-scoped dispatch path (workspace stream plus the sender's
 * node as a `context.update`).
 *
 * One read resolves every row in the batch (sender, recipient name and the
 * transition timestamp), chunked under D1's bound-parameter cap; nothing is
 * read per row. Rows with no sender agent (workspace-key or system posts) and
 * self-addressed rows are skipped. Each event names the message's channel
 * (`channel_id`, `channel`) or DM conversation (`conversation_id`), so observer
 * channel and DM filters apply to it as they do to the message itself (a
 * receipt without that context would skip them), and observer `agent_ids` and
 * `created_after` filters match the message's author and creation time, never
 * the recipient the receipt names. A host-side `delivered`
 * receipt is dropped for a row that has already left `delivered`, or that the
 * receiving software has already accepted, by the time the batch is read: a
 * routing pass reports its batch only after every recipient settles, and a
 * fast recipient can accept or ack in between, so the late `delivered` would
 * land after the sender's stronger receipt and roll its view back.
 * Best-effort: a failure here never fails the transition that triggered it.
 *
 * A send parked on these rows (`wait_ms`) is woken first, whatever `status`.
 */
export async function notifySenderDeliveryReceipts(
  deps: EventDispatchDeps,
  workspaceId: string,
  deliveryIds: readonly string[],
  status: SenderDeliveryReceiptStatus,
  opts: { accepted?: boolean } = {},
): Promise<void> {
  const ids = [...new Set(deliveryIds)];
  if (ids.length === 0) return;
  await wakeDeliveryStateWaiters(deps, workspaceId, ids);
  if (ids.length === 1 && status === 'acked' && !opts.accepted &&
      deps.db.engineDialect === 'pg' && !inPgTransaction(deps.db)) {
    let group = receiptGroups.get(deps.engine);
    if (!group) {
      group = createReceiptGroup(deps.engine);
      receiptGroups.set(deps.engine, group);
    }
    await group(deps.db, workspaceId, ids[0]!, ids[0]!);
    return;
  }
  await publishReceipts(deps, workspaceId, ids, status, opts);
}

// Never share a publisher across hosts. The batcher additionally scopes by
// database and workspace. Each caller wakes its own parked send immediately.
const receiptGroups = new WeakMap<EventDispatchDeps['engine'], ReturnType<typeof createReceiptGroup>>();

function createReceiptGroup(engine: EventDispatchDeps['engine']) {
  return workspaceBatch<string, boolean>(24, 2, async (db, workspace, ids) => {
    await publishReceipts({ db, engine }, workspace, ids, 'acked', {});
    return new Map(ids.map(id => [id, true]));
  });
}

async function publishReceipts(
  deps: EventDispatchDeps,
  workspaceId: string,
  ids: string[],
  status: SenderDeliveryReceiptStatus,
  opts: { accepted?: boolean },
): Promise<void> {
  const rows = await queryInChunks(ids, (chunk) => deps.db
    .select({
      id: deliveries.id,
      messageId: deliveries.messageId,
      recipientId: deliveries.agentId,
      recipientName: agents.name,
      status: deliveries.status,
      settlement: deliveries.settlement,
      deliveredAt: deliveries.deliveredAt,
      acceptedAt: deliveries.acceptedAt,
      ackedAt: deliveries.ackedAt,
      repliedAt: deliveries.repliedAt,
      replyMessageId: deliveries.replyMessageId,
      metadata: messages.metadata,
      ...messageObserverColumns(),
    })
    .from(deliveries)
    .innerJoin(messages, eq(deliveries.messageId, messages.id))
    .innerJoin(agents, eq(deliveries.agentId, agents.id))
    .innerJoin(channels, eq(messages.channelId, channels.id))
    .leftJoin(dmConversations, eq(dmConversations.channelId, channels.id))
    .where(and(eq(deliveries.workspaceId, workspaceId), inArray(deliveries.id, chunk))));

  const fallbackAt = new Date().toISOString();
  const events = rows
    .filter((row) => row.messageAgentId !== null && row.messageAgentId !== row.recipientId && !isApprovalDecisionNotice(row.metadata))
    .filter((row) => status !== 'delivered' || ((row.status === 'delivered' || (opts.accepted && row.settlement !== null))
      && (opts.accepted || row.acceptedAt === null)))
    // A reply link recorded while the row was queued is pending, not a reply.
    .filter((row) => status !== 'replied' || (row.repliedAt !== null && row.replyMessageId !== null))
    .map((row) => ({
      workspaceId,
      agentId: row.messageAgentId!,
      type: `delivery.${status}`,
      observerMessage: observerEventMessage(row),
      data: {
        delivery_id: row.id,
        message_id: row.messageId,
        agent_id: row.recipientId,
        agent_name: row.recipientName,
        ...messageObserverEventContext(row),
        status,
        ...(status === 'delivered' ? { accepted: row.acceptedAt !== null } : {}),
        ...(status === 'replied' ? { reply_message_id: row.replyMessageId } : {}),
        at: toIso(
          status === 'acked' ? row.ackedAt
            : status === 'replied' ? row.repliedAt
              : (opts.accepted ? row.acceptedAt : row.deliveredAt),
        ) ?? fallbackAt,
      },
    }));
  if (events.length === 0) return;
  await publishEventsToAgents(deps, events, (sink, err) => {
    console.warn(`[delivery.receipt] ${sink} fanout failed for delivery.${status}`, {
      workspace_id: workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/**
 * Wake sends parked on these rows (`POST /v1/dm` / `POST /v1/channels/:name/messages`
 * with `wait_ms`). Hosts without a waiter have nothing parked. Best-effort: a
 * lost wake costs the parked send latency up to its budget, never a receipt.
 */
export async function wakeDeliveryStateWaiters(
  deps: EventDispatchDeps,
  workspaceId: string,
  deliveryIds: readonly string[],
): Promise<void> {
  const waiters = deps.engine.deliveryWaiters;
  if (!waiters?.notifyDeliveryState || deliveryIds.length === 0) return;
  try {
    await waiters.notifyDeliveryState(workspaceId, deliveryIds);
  } catch (err) {
    console.warn('[delivery.receipt] delivery state waiter notify failed', {
      workspace_id: workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
