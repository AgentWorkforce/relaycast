import { messageHasPrivateEvidence, privateEvidenceFlag } from './privateEvidence.js';
import { messageProjection } from '../ports/messageProjection.js';
import { buildThreadReplyEventData } from './deliveryWire.js';
import { buildReplyWebhookWrite } from './threadReplyEvents.js';
import { buildWorkspaceEventWrite } from './workspaceEvents.js';
import { transformForClient } from './wsTransform.js';
import type { SubscriptionMatcher } from './eventSubscription.js';
import { prepareAuthorityFanout } from './deliveryWrites.js';
import { eq, and, sql, lt, lte, gt, count, isNull, max, type SQL } from 'drizzle-orm';
import { toIso } from '../lib/serialize.js';
import type { getDb } from '../db/index.js';
import { messages, channels, agents, directDmIdempotency, dmConversations, dmThreadReads, nodes } from '../db/tables.js';
import { stripDeliveryInternals } from '../middleware/idempotency.js';
import type { UnsignedReplyClaim } from './senderIncarnation.js';
import { activeConversationParticipants, assertMayMessageEach, noteReplyGrants, replyGrantWrites } from './messagingPolicy.js';
import { runAtomicWrites, type AtomicWrite } from '../ports/database.js';
import { generateId } from './snowflake.js';
import {
  buildChannelDeliveryWrite,
  buildGroupDmDeliveryWrite,
  fetchChannelDeliveryOutcomes,
  fetchGroupDeliveryOutcomes,
  type DeliveryOutcomeRecords,
} from './deliveryWrites.js';
import { displayAgentName, publicMessageMetadata, sanitizeUserMessageMetadata } from './messageMetadata.js';
import { DEFAULT_MAILBOX_DEPTH_CAP, DEFAULT_MAILBOX_TTL_MS, DEFAULT_OFFLINE_FANOUT_EXCLUDE_MS, type MailboxConfig } from './mailboxConfig.js';
import type { WorkspaceDeliveryPolicy } from './workspaceDeliveryPolicy.js';
import { codedError } from '../lib/httpError.js';
import { buildMessageSessionWrite, requireSessionRefFromMetadata } from './sessionMessages.js';
import {
  addressNodeSelection,
  senderFields,
  senderStampMetadata,
} from './address.js';
import type { AgentDeviceStamp } from '../ports/auth.js';
import * as sqlx from '../db/sqlx.js';
import { buildReplyLinkWrite, repliedByReplyLinkWrite } from './delivery.js';
import { afterSnowflake, beforeSnowflake, snowflakeAsc } from './retention.js';
import { normalizeObserverFilters, type ObserverToken } from './observerToken.js';

type Db = ReturnType<typeof getDb>;

export type ThreadReplyStats = {
  replyCount: number;
  lastReplyAt: string | null;
  /** The reader's thread cursor; null without a reader or before its first mark-read. */
  lastReadReplyId: string | null;
  /** Replies by others after that cursor (all of them without one); 0 without a reader. */
  unreadReplyCount: number;
};

/** The reader's unread state, as DM history and DM thread reads send it. */
export function threadUnreadFields(stats: ThreadReplyStats | undefined) {
  return {
    unread_reply_count: stats?.unreadReplyCount ?? 0,
    last_read_reply_id: stats?.lastReadReplyId ?? null,
  };
}

/**
 * Reply count and newest reply time for each candidate thread root in one
 * channel, in one grouped query seeking idx_messages_thread by thread_id. The
 * ids bind as one JSON array (`sqlx.inJsonArray`), so a full 100-message
 * history page stays within D1's 100-parameter limit. SQLite cannot estimate a
 * json_each list and would otherwise scan the workspace's messages, hence
 * INDEXED BY. Ids with no replies and no cursor are absent. With `readerId`, the
 * same scan also counts that agent's unread replies. With `observer`, only the
 * replies its agent filter allows count, as the replies route filters them, so a
 * scoped observer learns nothing about replies it cannot read. (Its created_after
 * filter needs no clause: a parent it can read is newer than the cutoff, and so
 * is every reply.)
 */
export async function fetchThreadReplyStats(
  db: Db,
  workspaceId: string,
  channelId: string,
  rootIds: readonly string[],
  readerId?: string,
  observer?: Pick<ObserverToken, 'filters'>,
): Promise<Map<string, ThreadReplyStats>> {
  const stats = new Map<string, ThreadReplyStats>();
  if (rootIds.length === 0) return stats;
  const query = db
    .select({
      threadId: sql<string | null>`${messages.threadId}`,
      replyCount: count(),
      lastReplyAt: max(messages.createdAt),
      ...(readerId ? {
        // One cursor row per (thread, reader), so max() only unwraps the group.
        // Same statement as the count, so a concurrent mark-read moves both.
        lastReadReplyId: sql<string | null>`max(${dmThreadReads.lastReadId})`,
        unreadReplyCount: sql<number>`count(CASE WHEN ${messages.agentId} <> ${readerId}
          AND (${dmThreadReads.lastReadId} IS NULL
            OR ${sqlx.castNumeric(db, sql`${messages.id}`)} > ${sqlx.castNumeric(db, sql`${dmThreadReads.lastReadId}`)})
          THEN 1 END)`,
      } : {}),
    })
    .from(sql`${messages} ${sqlx.indexedBy(db, 'idx_messages_thread')}`);
  const observerAgentIds = observer ? normalizeObserverFilters(observer.filters).agent_ids : undefined;
  const where = and(
    sqlx.inJsonArray(db, messages.threadId, [...new Set(rootIds)]),
    eq(messages.workspaceId, workspaceId),
    eq(messages.channelId, channelId),
    observerAgentIds ? sqlx.inJsonArray(db, messages.agentId, observerAgentIds) : undefined,
  );
  const rows: {
    threadId: string | null;
    replyCount: number;
    lastReplyAt: Date | null;
    lastReadReplyId?: string | null;
    unreadReplyCount?: number;
  }[] = readerId
    ? await query
      .leftJoin(dmThreadReads, and(eq(dmThreadReads.threadId, messages.threadId), eq(dmThreadReads.agentId, readerId)))
      .where(where)
      .groupBy(messages.threadId)
    : await query.where(where).groupBy(messages.threadId);
  for (const row of rows) {
    if (!row.threadId) continue;
    stats.set(row.threadId, {
      replyCount: Number(row.replyCount),
      lastReplyAt: toIso(row.lastReplyAt),
      lastReadReplyId: row.lastReadReplyId ?? null,
      unreadReplyCount: Number(row.unreadReplyCount ?? 0),
    });
  }
  const withoutReplies = readerId ? [...new Set(rootIds)].filter((id) => !stats.has(id)) : [];
  if (readerId && withoutReplies.length > 0) {
    // A cursor outlives its pruned replies.
    const cursors = await db
      .select({ threadId: dmThreadReads.threadId, lastReadId: dmThreadReads.lastReadId })
      .from(dmThreadReads)
      .where(and(
        sqlx.inJsonArray(db, dmThreadReads.threadId, withoutReplies),
        eq(dmThreadReads.agentId, readerId),
      ));
    for (const cursor of cursors) {
      stats.set(cursor.threadId, { replyCount: 0, lastReplyAt: null, lastReadReplyId: cursor.lastReadId, unreadReplyCount: 0 });
    }
  }
  return stats;
}

export interface CommittedReplyEvent {
  seq: number;
  payload: Record<string, unknown>;
  outboxId?: string;
  webhookData?: Record<string, unknown>;
}

export async function postReply(
  db: Db,
  workspaceId: string,
  parentId: string,
  agentId: string,
  data: { text: string; blocks?: unknown[] | null; data?: Record<string, unknown> | null },
  options: {
    mailbox?: MailboxConfig;
    workspaceDeliveryPolicy?: WorkspaceDeliveryPolicy;
    senderDevice?: AgentDeviceStamp | null;
    /** D1 keyed reply receipt: replayed when committed, else written in the reply's batch. */
    claim?: UnsignedReplyClaim;
    webhookMatchers?: () => Promise<SubscriptionMatcher[] | null>;
    captureReplyEvent?: (event: CommittedReplyEvent) => void;
    /** Runs once the reply is known to be a new send, never for a claim replay (the route's admission refusal). */
    beforeFresh?: () => void;
  } = {},
): Promise<PostReplyResult> {
  const { claim } = options;
  if (claim) {
    // Durable request identity resolves before the parent or any mutable
    // context, so a committed reply replays even after those change.
    const prior = await replayReplyClaim(db, workspaceId, claim);
    if (prior) return prior;
  }
  options.beforeFresh?.();
  // Get the parent message
  const [parent] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, parentId), eq(messages.workspaceId, workspaceId)));

  if (!parent) {
    throw codedError('Parent message not found', 'message_not_found', 404);
  }

  // If parent itself has a thread_id, resolve to root (reply-to-reply goes to original parent)
  const threadId = parent.threadId || parent.id;

  const [ch] = await db.select({ name: channels.name }).from(channels).where(eq(channels.id, parent.channelId));
  const [dmConversation] = await db
    .select({ id: dmConversations.id, dmType: dmConversations.dmType })
    .from(dmConversations)
    .where(eq(dmConversations.channelId, parent.channelId));

  const [agent] = await db
    .select({ name: agents.name, type: agents.type, node: addressNodeSelection() })
    .from(agents)
    .leftJoin(nodes, eq(nodes.id, agents.locationNodeId))
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, agentId)));

  // Messaging policy, DM-backed parents only (channels are out of scope):
  // every other active participant receives this reply. Answering a message
  // the recipient sent this replier is the reply exception.
  const { gate: messagingGate, recipientIds } = dmConversation
    ? await assertMayMessageEach(db, workspaceId, agentId, () => activeConversationParticipants(db, dmConversation.id),
      { surface: 'thread.reply', conversationId: dmConversation.id, replyToMessageId: parent.id })
    : { gate: null, recipientIds: [] as string[] };

  const replyId = generateId();
  // Server-owned sender keys after the caller's sanitized metadata.
  const metadata = {
    ...sanitizeUserMessageMetadata(data.data),
    ...(agent?.name ? senderStampMetadata(agent, options.senderDevice) : {}),
  };
  const sessionRef = requireSessionRefFromMetadata(metadata);
  // A claimed reply stores its response before the batch returns the row, so
  // use the second precision the SQLite column stores.
  const createdAt = claim ? new Date(Math.floor(Date.now() / 1000) * 1000) : new Date();
  const mentionPattern = /(?:^|\s)@([\w-]+)/g;
  const mentionedHandles = new Set<string>();
  for (let match = mentionPattern.exec(data.text); match !== null; match = mentionPattern.exec(data.text)) {
    mentionedHandles.add(match[1]);
  }
  const mailbox = options.mailbox ?? {
    ttlMs: DEFAULT_MAILBOX_TTL_MS,
    depthCap: DEFAULT_MAILBOX_DEPTH_CAP,
    offlineExcludeMs: DEFAULT_OFFLINE_FANOUT_EXCLUDE_MS,
  };

  // Durable writes run as one atomic unit when the adapter supports it; fanout
  // stays in routes. Delivery recipients are derived by the insert-select
  // against current channel membership.
  const authorityLeases = await prepareAuthorityFanout(db, workspaceId, dmConversation
    ? { conversationId: dmConversation.id }
    : { channelId: parent.channelId });
  const claimedResponse = claim ? replyResponse({
    id: replyId, channelId: parent.channelId, agentId, threadId, replyToMessageId: parent.id,
    body: data.text, blocks: data.blocks || null, metadata, hasAttachments: false, createdAt,
  }, ch?.name, dmConversation?.id, agent?.name) : undefined;
  const eventData = claimedResponse && buildThreadReplyEventData(claimedResponse, {
    channelName: claimedResponse.channel_name ?? '', fromName: claimedResponse.agent_name,
  });
  const payload = eventData && transformForClient({
    type: 'thread.reply', workspace_id: workspaceId, channel_id: parent.channelId,
    data: eventData, timestamp: createdAt.toISOString(),
  });
  const matchers = claim ? await options.webhookMatchers?.() ?? null : null;
  let messageIndex = 0;
  let outboxIndex = -1;
  let streamIndex = -1;
  const persist = () => runAtomicWrites(db, (writeDb) => {
    const writes: AtomicWrite[] = [];
    if (claim) {
      // The unique claim is the first statement of the reply's atomic batch: a
      // concurrent loser rolls back before any message or delivery escapes.
      writes.push(writeDb.insert(directDmIdempotency).values({
        id: claim.id, workspaceId, messageId: replyId, fingerprint: claim.fingerprint, response: claimedResponse!, createdAt,
      }));
      writes.push(...(claim.writes?.(writeDb, createdAt) ?? []));
    }
    messageIndex = writes.length;
    writes.push(
      writeDb
        .insert(messages)
        .values({
          id: replyId,
          workspaceId,
          channelId: parent.channelId,
          agentId,
          threadId,
          // The message this reply answers (the thread root when the parent
          // is itself a reply): the sender's `replied` correlation.
          replyToMessageId: parent.id,
          body: data.text,
          blocks: data.blocks || null,
          metadata,
          sessionRef,
          hasAttachments: false,
          createdAt,
        })
        .returning(),
    );

    const sessionWrite = buildMessageSessionWrite(
      writeDb,
      workspaceId,
      sessionRef,
      createdAt,
    );
    if (sessionWrite) writes.push(sessionWrite);

    writes.push(
      dmConversation
        ? buildGroupDmDeliveryWrite(writeDb, {
          workspaceId,
          messageId: replyId,
          conversationId: dmConversation.id,
          senderAgentId: agentId,
          mode: 'immediate',
          ttlMs: mailbox.ttlMs,
          depthCap: mailbox.depthCap,
          offlineExcludeMs: mailbox.offlineExcludeMs,
        authorityLeases,
          excludeLongOffline: dmConversation.dmType !== '1:1',
          workspacePolicy: options.workspaceDeliveryPolicy,
        })
        : buildChannelDeliveryWrite(writeDb, {
          workspaceId,
          messageId: replyId,
          channelId: parent.channelId,
          senderAgentId: agentId,
          mode: 'immediate',
          ttlMs: mailbox.ttlMs,
          depthCap: mailbox.depthCap,
          offlineExcludeMs: mailbox.offlineExcludeMs,
        authorityLeases,
          reason: 'thread-reply',
          mentionHandles: Array.from(mentionedHandles),
          workspacePolicy: options.workspaceDeliveryPolicy,
        }),
    );

    writes.push(...replyGrantWrites(writeDb, workspaceId, messagingGate, agentId, recipientIds, dmConversation?.id));

    writes.push(...(messageProjection(db)?.buildWrites(writeDb, {
      workspaceId, messageId: replyId, channelId: parent.channelId, senderAgentId: agentId,
      threadId, replyToMessageId: parent.id,
      kind: !dmConversation ? 'channel' : dmConversation.dmType === '1:1' ? 'direct' : 'group',
      ...(dmConversation && { conversationId: dmConversation.id }),
      mentionHandles: dmConversation ? [] : Array.from(mentionedHandles),
    }) ?? []));
    if (eventData && payload) {
      // D1 serializes writers. Append both notifications before the claim
      // becomes replayable, even if no post-commit delivery read succeeds.
      const outbox = buildReplyWebhookWrite(writeDb, workspaceId, replyId, eventData, matchers);
      if (outbox) outboxIndex = writes.push(outbox) - 1;
      streamIndex = writes.push(buildWorkspaceEventWrite(writeDb, workspaceId, {
        type: 'thread.reply', channelId: parent.channelId, payload,
      })) - 1;
    }

    // A thread reply answers its parent: that message's delivery to the
    // replier is marked with the reply itself, so a crash after commit cannot
    // lose it and a replayed retry has nothing left to mark. Last statement.
    writes.push(buildReplyLinkWrite(writeDb, workspaceId, {
      messageId: parent.id, recipientAgentId: agentId, replyMessageId: replyId,
    }));

    return writes;
  }, { requireAtomic: Boolean(messageProjection(db)) || Boolean(options.workspaceDeliveryPolicy || claim) });
  let results: unknown[];
  try {
    results = await persist();
  } catch (error) {
    // The whole batch rolled back. A concurrent winner for the same claim is
    // the original reply: replay it, or reject a different payload.
    const winner = claim ? await replayReplyClaim(db, workspaceId, claim) : undefined;
    if (winner) return winner;
    throw error;
  }
  noteReplyGrants(db, workspaceId, messagingGate, agentId, recipientIds, dmConversation?.id);
  if (payload) {
    const [{ seq }] = results[streamIndex] as { seq: number }[];
    const [outbox] = outboxIndex < 0 ? [] : results[outboxIndex] as { payload: Record<string, unknown> }[];
    options.captureReplyEvent?.({
      seq, payload, ...(outbox ? { outboxId: replyId, webhookData: outbox.payload } : {}),
    });
  }
  const [reply] = results[messageIndex] as (typeof messages.$inferSelect)[];
  const repliedDeliveryIds = repliedByReplyLinkWrite(results[results.length - 1] as { id: string; repliedAt: Date | null }[]);
  const deliveryOutcomes: DeliveryOutcomeRecords = dmConversation
    ? await fetchGroupDeliveryOutcomes(db, {
      messageId: replyId,
      conversationId: dmConversation.id,
      senderAgentId: agentId,
      offlineExcludeMs: mailbox.offlineExcludeMs,
        authorityLeases,
      excludeLongOffline: dmConversation.dmType !== '1:1',
    })
    : await fetchChannelDeliveryOutcomes(db, {
      messageId: replyId,
      channelId: parent.channelId,
      senderAgentId: agentId,
      mentionHandles: Array.from(mentionedHandles),
      offlineExcludeMs: mailbox.offlineExcludeMs,
        authorityLeases,
    });

  // Post-commit reads may fail; the committed claim then replays this reply.
  return {
    ...(claimedResponse ?? replyResponse(reply, ch?.name, dmConversation?.id, agent?.name)),
    // Internal: delivery records for recipients — stripped by route before response
    _deliveries: deliveryOutcomes.deliveries,
    _delivery_rejections: deliveryOutcomes.rejections,
    // Internal: deliveries this reply marked `replied`; the route tells their senders.
    _replied_delivery_ids: repliedDeliveryIds,
    ...(claim ? { _notifications_durable: true, _idempotency_ttl_seconds: claimTtlSeconds(createdAt, claim) } : {}),
  };
}

type ReplyRow = Pick<typeof messages.$inferSelect,
  'id' | 'channelId' | 'agentId' | 'threadId' | 'replyToMessageId' | 'body' | 'blocks' | 'metadata' | 'hasAttachments' | 'createdAt'>;

/** The public reply receipt: the fresh response and a claimed reply's stored snapshot. */
function replyResponse(reply: ReplyRow, channelName: string | undefined, conversationId: string | undefined, agentName: string | undefined) {
  return {
    id: reply.id,
    channel_id: reply.channelId,
    channel_name: channelName,
    ...(conversationId ? { conversation_id: conversationId } : {}),
    agent_id: reply.agentId,
    agent_name: agentName || 'unknown',
    ...senderFields(reply.metadata),
    thread_id: reply.threadId,
    reply_to_message_id: reply.replyToMessageId,
    text: reply.body,
    blocks: (reply.blocks as unknown[] | null) || null,
    metadata: publicMessageMetadata(reply.metadata),
    has_attachments: reply.hasAttachments,
    created_at: reply.createdAt.toISOString(),
  };
}

export type PostReplyResult = ReturnType<typeof replyResponse> & {
  _deliveries: DeliveryOutcomeRecords['deliveries'];
  _delivery_rejections: DeliveryOutcomeRecords['rejections'];
  _replied_delivery_ids: string[];
  _notifications_durable?: boolean;
  _idempotency_replayed?: true;
  _idempotency_ttl_seconds?: number;
};

function claimTtlSeconds(createdAt: Date, claim: UnsignedReplyClaim): number {
  return Math.max(0, Math.floor((createdAt.getTime() + claim.ttlMs - Date.now()) / 1000));
}

/**
 * The committed receipt for a live claim, or undefined when none is live. A
 * claim reused with a different payload, or bound to a qualified sender, is a
 * conflict. An expired unbound claim is released for a fresh reply; the
 * conditional delete never removes a concurrent fresh claim.
 */
async function replayReplyClaim(db: Db, workspaceId: string, claim: UnsignedReplyClaim): Promise<PostReplyResult | undefined> {
  const read = async () => (await db.select().from(directDmIdempotency)
    .where(and(eq(directDmIdempotency.id, claim.id), eq(directDmIdempotency.workspaceId, workspaceId))))[0];
  let prior = await read();
  if (prior && !prior.senderBinding && prior.createdAt.getTime() + claim.ttlMs <= Date.now()) {
    await db.delete(directDmIdempotency).where(and(
      eq(directDmIdempotency.id, claim.id),
      isNull(directDmIdempotency.senderBinding),
      lte(directDmIdempotency.createdAt, new Date(Date.now() - claim.ttlMs)),
    ));
    prior = await read();
  }
  if (!prior) return undefined;
  if (prior.senderBinding || prior.fingerprint !== claim.fingerprint) {
    throw codedError('Idempotency-Key was reused with a different request payload', 'idempotency_key_reused', 409);
  }
  return {
    ...(stripDeliveryInternals(prior.response) as ReturnType<typeof replyResponse>),
    _deliveries: [],
    _delivery_rejections: [],
    _replied_delivery_ids: [],
    _idempotency_replayed: true,
    _idempotency_ttl_seconds: claimTtlSeconds(prior.createdAt, claim),
  };
}

export async function getThread(
  db: Db,
  workspaceId: string,
  parentId: string,
  opts: { limit?: number; before?: string; after?: string; readerId?: string; observer?: Pick<ObserverToken, 'filters'> } = {},
) {
  const limit = Math.min(Math.max(opts.limit || 50, 1), 100);

  // Get the parent message with agent name
  const [parent] = await db
    .select({
      id: messages.id,
      channelId: messages.channelId,
      agentId: messages.agentId,
      agentName: agents.name,
      threadId: messages.threadId,
      replyToMessageId: messages.replyToMessageId,
      body: messages.body,
      blocks: messages.blocks,
      metadata: messages.metadata,
      hasAttachments: messages.hasAttachments,
      createdAt: messages.createdAt,
      hasPrivateEvidence: messageHasPrivateEvidence(),
      conversationId: dmConversations.id,
    })
    .from(messages)
    .leftJoin(agents, eq(messages.agentId, agents.id))
    .leftJoin(dmConversations, eq(dmConversations.channelId, messages.channelId))
    .where(and(eq(messages.id, parentId), eq(messages.workspaceId, workspaceId)));

  if (!parent) {
    throw codedError('Parent message not found', 'message_not_found', 404);
  }
  // Replies share the parent's channel, so they share its DM conversation.
  const conversationField = parent.conversationId ? { conversation_id: parent.conversationId } : {};

  // Read cursors exist for DM threads only.
  const readerId = parent.conversationId ? opts.readerId : undefined;
  const stats = (await fetchThreadReplyStats(db, workspaceId, parent.channelId, [parentId], readerId, opts.observer)).get(parentId);

  // Replies live in the parent's workspace and channel.
  const observerAgentIds = opts.observer
    ? normalizeObserverFilters(opts.observer.filters).agent_ids
    : undefined;
  const conditions = [
    eq(messages.threadId, parentId),
    eq(messages.workspaceId, workspaceId),
    eq(messages.channelId, parent.channelId),
    ...(observerAgentIds ? [sqlx.inJsonArray(db, messages.agentId, observerAgentIds)] : []),
  ];
  let orderBy: SQL;
  if (parent.conversationId) {
    // DM threads page oldest-first in numeric snowflake order (length(id), id):
    // ids widened from 17 to 18 digits in 2025-10, so text order misorders a
    // thread spanning that change. idx_messages_thread still seeks only this
    // thread; the numeric order is a sort of that one thread's replies.
    if (opts.before) conditions.push(beforeSnowflake(messages.id, opts.before, db));
    if (opts.after) conditions.push(afterSnowflake(messages.id, opts.after, db));
    orderBy = snowflakeAsc(messages.id, db);
  } else {
    if (opts.before) conditions.push(lt(messages.id, opts.before));
    if (opts.after) conditions.push(gt(messages.id, opts.after));
    orderBy = sql`${messages.id} ASC`;
  }

  const replies = await db
    .select({
      id: sql`${messages.id}`.mapWith(messages.id),
      channelId: sql`${messages.channelId}`.mapWith(messages.channelId),
      agentId: sql`${messages.agentId}`.mapWith(messages.agentId),
      agentName: agents.name,
      threadId: sql`${messages.threadId}`.mapWith(messages.threadId),
      replyToMessageId: sql`${messages.replyToMessageId}`.mapWith(messages.replyToMessageId),
      body: sql`${messages.body}`.mapWith(messages.body),
      blocks: sql`${messages.blocks}`.mapWith(messages.blocks),
      metadata: sql`${messages.metadata}`.mapWith(messages.metadata),
      hasAttachments: sql`${messages.hasAttachments}`.mapWith(messages.hasAttachments),
      createdAt: sql`${messages.createdAt}`.mapWith(messages.createdAt),
    })
    // SQLite can otherwise prefer the workspace/id index and scan unrelated
    // history. This existing index seeks the thread and supports id pagination.
    .from(sql`${messages} ${sqlx.indexedBy(db, 'idx_messages_thread')}`)
    .leftJoin(agents, eq(messages.agentId, agents.id))
    .where(and(...conditions))
    .orderBy(orderBy)
    .limit(limit);

  return {
    parent: {
      id: parent.id,
      channel_id: parent.channelId,
      ...conversationField,
      agent_id: parent.agentId,
      agent_name: displayAgentName(parent.metadata, parent.agentName),
      ...senderFields(parent.metadata),
      text: parent.body,
      blocks: (parent.blocks as unknown[] | null) || null,
      metadata: publicMessageMetadata(parent.metadata),
      has_attachments: parent.hasAttachments,
      ...privateEvidenceFlag(parent.hasPrivateEvidence),
      thread_id: parent.threadId,
      reply_to_message_id: parent.replyToMessageId,
      created_at: parent.createdAt.toISOString(),
      reply_count: stats?.replyCount ?? 0,
      last_reply_at: stats?.lastReplyAt ?? null,
      ...(readerId ? threadUnreadFields(stats) : {}),
    },
    replies: replies.map((r) => ({
      id: r.id,
      channel_id: r.channelId,
      ...conversationField,
      agent_id: r.agentId,
      agent_name: displayAgentName(r.metadata, r.agentName),
      ...senderFields(r.metadata),
      thread_id: r.threadId,
      reply_to_message_id: r.replyToMessageId,
      text: r.body,
      blocks: (r.blocks as unknown[] | null) || null,
      metadata: publicMessageMetadata(r.metadata),
      has_attachments: r.hasAttachments,
      created_at: r.createdAt.toISOString(),
    })),
  };
}
