import { eq, and, sql, isNull, inArray, type SQL } from 'drizzle-orm';
import type { getDb } from '../db/index.js';
import {
  readReceipts,
  messages,
  agents,
  channelMembers,
  channels,
  deliveries,
  dmConversations,
  dmParticipants,
} from '../db/tables.js';
import { runAtomicWrites } from '../ports/database.js';
import { appliedReplyLinks, lockReplyLinks, repliedAtOnTransition, type ReplyLinkState } from './delivery.js';
import * as sqlx from '../db/sqlx.js';
import { isApprovalDecisionNotice } from './messageMetadata.js';

type Db = ReturnType<typeof getDb>;

/** Move a DM participant's unread cursor forward. Channel messages match no row. */
export function advanceDmParticipantReadCursor(
  db: Pick<Db, 'update'>,
  agentId: string,
  channelId: string,
  messageId: string,
  when?: SQL,
) {
  return db
    .update(dmParticipants)
    .set({ lastReadId: messageId })
    .where(and(
      eq(dmParticipants.agentId, agentId),
      isNull(dmParticipants.leftAt),
      sql`${dmParticipants.conversationId} IN (
        SELECT ${dmConversations.id} FROM ${dmConversations}
        WHERE ${dmConversations.channelId} = ${channelId}
      )`,
      sql`(${dmParticipants.lastReadId} IS NULL OR ${sqlx.castNumeric(db, dmParticipants.lastReadId)} < ${sqlx.castNumeric(db, sql`${messageId}`)})`,
      when,
    ));
}

export async function markRead(
  db: Db,
  workspaceId: string,
  messageId: string,
  agentId: string,
) {
  const result = await markReadAndApplyReplies(db, workspaceId, messageId, agentId);
  return result ? result.receipt : null;
}

/**
 * {@link markRead}, plus the ids of the reader's deliveries this read moved to
 * `acked`, and of those whose pending reply link (a reply sent while the row
 * was still `queued`) that same transition applied, so the caller can tell the
 * sender `acked`, then `replied`.
 */
export async function markReadAndApplyReplies(
  db: Db,
  workspaceId: string,
  messageId: string,
  agentId: string,
): Promise<{
  receipt: { message_id: string; agent_id: string; read_at: string };
  ackedDeliveryIds: string[];
  repliedDeliveryIds: string[];
  approvalNotice?: true;
} | null> {
  // Verify message exists and belongs to workspace
  const [msg] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.workspaceId, workspaceId)));
  if (!msg) return null;

  // Authorize: the agent must be able to see this message — i.e. a member of
  // the channel, or a participant of the DM conversation backing it. Without
  // this, any agent could mark arbitrary message ids read. Treat unauthorized
  // as not-found so we don't reveal message existence.
  const [channelMembership] = await db
    .select({ agentId: channelMembers.agentId })
    .from(channelMembers)
    .where(and(eq(channelMembers.channelId, msg.channelId), eq(channelMembers.agentId, agentId)));
  let authorized = Boolean(channelMembership);
  if (!authorized) {
    const [dmMembership] = await db
      .select({ agentId: dmParticipants.agentId })
      .from(dmParticipants)
      .innerJoin(dmConversations, eq(dmParticipants.conversationId, dmConversations.id))
      .where(and(
        eq(dmConversations.channelId, msg.channelId),
        eq(dmParticipants.agentId, agentId),
        isNull(dmParticipants.leftAt),
      ));
    authorized = Boolean(dmMembership);
  }
  if (!authorized) return null;

  const scope = and(eq(deliveries.messageId, messageId), eq(deliveries.agentId, agentId))!;
  const consumable = and(scope, inArray(deliveries.status, ['queued', 'delivered']));
  // The three read-state writes (receipt + delivery transition + lastReadId)
  // run as one atomic unit when the adapter supports it.
  const results = await runAtomicWrites(db, (writeDb) => [
    // Match the ACK lock order: lock deliveries before writing read receipts.
    // The locked reply-link state also identifies links this transition applies.
    lockReplyLinks(writeDb, scope),

    // Upsert read receipt (idempotent)
    writeDb
      .insert(readReceipts)
      .values({ messageId, agentId })
      .onConflictDoNothing(),

    // Transition delivery status to acked. Reading consumes the message, so
    // clear any in-flight mailbox state; otherwise a delivery would linger in
    // the durable replay queue after the agent has already seen the message.
    // Leaving `queued` applies a reply sent while it was queued in this same
    // write, so no crash can strand the link on a consumed row.
    writeDb
      .update(deliveries)
      .set({ status: 'acked', ackedAt: new Date(), repliedAt: repliedAtOnTransition(writeDb), updatedAt: new Date() })
      .where(consumable)
      .returning({ id: deliveries.id, repliedAt: deliveries.repliedAt }),

    // Update lastReadId for the channel membership (only move forward)
    writeDb
      .update(channelMembers)
      .set({ lastReadId: messageId })
      .where(
        and(
          eq(channelMembers.channelId, msg.channelId),
          eq(channelMembers.agentId, agentId),
          sql`(${channelMembers.lastReadId} IS NULL OR ${sqlx.castNumeric(db, channelMembers.lastReadId)} < ${sqlx.castNumeric(db, sql`${messageId}`)})`,
        ),
      ),

    // DM participants have no channel_members row. The inbox reads this cursor.
    advanceDmParticipantReadCursor(writeDb, agentId, msg.channelId, messageId),
  ]);

  const [receipt] = await db
    .select()
    .from(readReceipts)
    .where(
      and(
        eq(readReceipts.messageId, messageId),
        eq(readReceipts.agentId, agentId),
      ),
    );

  const locked = results[0] as ReplyLinkState[];
  const transitioned = results[2] as { id: string; repliedAt: Date | null }[];
  return {
    receipt: {
      message_id: receipt.messageId,
      agent_id: receipt.agentId,
      read_at: receipt.readAt.toISOString(),
    },
    ackedDeliveryIds: transitioned.map((row) => row.id),
    repliedDeliveryIds: appliedReplyLinks(locked, transitioned),
    ...(isApprovalDecisionNotice(msg.metadata) ? { approvalNotice: true } : {}),
  };
}

export async function getReaders(db: Db, workspaceId: string, messageId: string) {
  const [msg] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.workspaceId, workspaceId)));
  if (!msg) return null;

  const rows = await db
    .select({ agentId: agents.id, agentName: agents.name, readAt: readReceipts.readAt })
    .from(readReceipts)
    .innerJoin(agents, eq(readReceipts.agentId, agents.id))
    .where(eq(readReceipts.messageId, messageId));

  return rows.map((r) => ({
    agent_id: r.agentId,
    agent_name: r.agentName,
    read_at: r.readAt.toISOString(),
  }));
}

export async function getReadStatus(db: Db, workspaceId: string, channelName: string) {
  const [channel] = await db
    .select()
    .from(channels)
    .where(
      and(eq(channels.workspaceId, workspaceId), eq(channels.name, channelName)),
    );
  if (!channel) return null;

  const rows = await db
    .select({
      agentName: agents.name,
      lastReadId: channelMembers.lastReadId,
      lastReadAt: readReceipts.readAt,
    })
    .from(channelMembers)
    .innerJoin(agents, eq(channelMembers.agentId, agents.id))
    .leftJoin(
      readReceipts,
      and(
        eq(readReceipts.messageId, channelMembers.lastReadId),
        eq(readReceipts.agentId, channelMembers.agentId),
      ),
    )
    .where(eq(channelMembers.channelId, channel.id));

  return rows.map((r) => ({
    agent_name: r.agentName,
    last_read_id: r.lastReadId,
    last_read_at: r.lastReadAt ? r.lastReadAt.toISOString() : null,
  }));
}
