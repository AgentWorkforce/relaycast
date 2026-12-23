import * as sqlx from '../db/sqlx.js';
import { z } from 'zod';
import { eq, and, sql, lte, isNull, inArray, desc, exists } from 'drizzle-orm';
import type { DmMessage, DmThreadReadState } from '@relaycast/types';
import type { getDb } from '../db/index.js';
import {
  messages,
  channels,
  agents,
  dmConversations,
  dmConversationReservations,
  dmParticipants,
  dmThreadReads,
  messageAttachments,
  a2aEgress,
  a2aEgressContext,
  a2aInbound,
  a2aAgents,
  pendingEvents,
  messageLogs,
  nodes,
  directDmIdempotency,
  deliveries,
} from '../db/tables.js';
import { sha256Hex } from '../lib/crypto.js';
import { batchReads, supportsReadBatch, runAtomicWrites, databaseConstraintKind, type AtomicWrite } from '../ports/database.js';
import { generateId } from './snowflake.js';
import * as a2aEngine from './a2a.js';
import { buildMessageLogWrite } from './console.js';
import {
  buildDirectDeliveryWrite,
  fetchDirectDeliveryOutcomes,
  type DeliveryFanoutRecord,
  type DeliveryOutcomeRecords,
} from './deliveryWrites.js';
import { DEFAULT_MAILBOX_DEPTH_CAP, DEFAULT_MAILBOX_TTL_MS, DEFAULT_OFFLINE_FANOUT_EXCLUDE_MS, type MailboxConfig } from './mailboxConfig.js';
import {
  type WorkspaceDeliveryPolicy,
} from './workspaceDeliveryPolicy.js';
import { A2A_EGRESS_RETRY_WINDOW_MS, dispatchA2aEgress, expireA2aEgressForReuse } from './a2aEgress.js';
import { buildDmReceivedEventData } from './deliveryWire.js';
import { fetchThreadReplyStats, threadUnreadFields } from './thread.js';
import { buildReplyLinkWrite, repliedByReplyLinkWrite } from './delivery.js';
import { buildWorkspaceEventWrite } from './workspaceEvents.js';
import { seqLockedWrite } from './seqLock.js';
import { transformForClient } from './wsTransform.js';
import { codedError } from '../lib/httpError.js';
import {
  addressNodeSelection,
  addressNotFound,
  addressSplits,
  PERSON_AGENT_TYPE,
  selectAddressedRecipient,
  senderFields,
  senderStampMetadata,
} from './address.js';
import type { AgentDeviceStamp } from '../ports/auth.js';
import { buildMessageSessionWrite, requireSessionRefFromMetadata } from './sessionMessages.js';
import { fetchAttachmentsBatch, resolveSendAttachments, type AttachmentRow } from './attachments.js';
import { APPROVAL_NOTICE_AGENT_NAME, APPROVAL_NOTICE_ORIGIN, canonicalJson, canonicalUserMessageMetadata, publicMessageMetadata, sanitizeUserMessageMetadata } from './messageMetadata.js';
import { ownerApprovalFlag, type OwnerApproval } from './ownerApproval.js';
import { newestSnowflakePage } from './snowflakePage.js';
import { queryInChunks } from '../lib/queryChunks.js';
import { assertMayMessage, messagingPolicyActive, noteReplyGrants, replyGrantWrites } from './messagingPolicy.js';

type Db = ReturnType<typeof getDb>;
const DIRECT_DM_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

interface SendDmOptions {
  /**
   * The device the sender authenticated as (a person's per-device token).
   * Server-owned: routes pass `c.get('agentDevice')`, never caller input.
   */
  senderDevice?: AgentDeviceStamp | null;
  /** Qualified local admission cannot dispatch external effects before its outer commit. */
  senderQualified?: boolean;
  skipA2aIntercept?: boolean;
  /** Stable request identity for resuming already admitted outbound A2A. */
  idempotencyKey?: string;
  /** Whether durable webhook fanout has any subscriber to receive it (given its webhook data). */
  hasWebhookSubscriptions?: boolean | ((webhookData: Record<string, unknown>) => boolean);
  /** Count an authenticated inbound peer in the same transaction as its DM. */
  receivedA2aAgentId?: string;
  /** Token hash authenticated by the route; checked with registration at SQL admission. */
  receivedA2aTokenHash?: string;
  /** Verified legacy KV response to promote without admitting another message. */
  legacyInbound?: unknown;
  /** Authenticated actor/scope/key identity, never a caller-selected recipient identity. */
  inboundIdentity?: { scope: string; key: string };
  /** Resolve only after durable accepted lookup (cached HTTP replay never calls sendDm). */
  resolveWorkspaceDeliveryPolicy?: () => Promise<WorkspaceDeliveryPolicy | undefined>;
  /** Fast paths only; durable events and delivery already committed before this hook. */
  afterAdmission?: (data: SendDmResult, event: { seq: number; payload: Record<string, unknown>; data: Record<string, unknown>; webhookData: Record<string, unknown>; outboxId?: string }) => void;
  mailbox?: MailboxConfig;
  /** Server-resolved workspace growth policy; absent => no workspace guard. */
  workspaceDeliveryPolicy?: WorkspaceDeliveryPolicy;
  /**
   * `agent@machine` the caller addressed; replaces the `to` lookup. Resolved
   * after durable replay lookup, so an accepted retry still replays after the
   * agent moves, and re-checked inside the admission write.
   */
  address?: string;
  /** Refuse admission if name resolution no longer names this immutable agent ID. */
  expectedRecipientAgentId?: string;
  /** A server-selected recipient for a system notice, never a name or address alias. */
  recipientAgentId?: string;
  /** Set only by the owner-approval notice route. A matching sender name is not enough. */
  systemNotice?: boolean;
  /**
   * Server-derived material included in the direct-DM idempotency claim and
   * not stored on the message. A retry whose rendered text matches still
   * conflicts when this body differs.
   */
  idempotencyBody?: Record<string, unknown>;
}

/**
 * Derivation only: this digest does not resolve or claim a conversation.
 * Callers must atomically reserve the derived id before using it.
 */
async function deriveDmPairKey(workspaceId: string, agentA: string, agentB: string): Promise<string> {
  const [first, second] = [agentA, agentB].sort();
  return (await sha256Hex(`${workspaceId}:${first}:${second}`)).slice(0, 24);
}

/**
 * Recognize a unique-constraint violation on `dm_conversation_reservations`
 * across every driver this engine actually runs on.
 *
 * THIS ENGINE HAS ALREADY REGRESSED THIS EXACT BUG CLASS ONCE. `engine/agent.ts`
 * gained `isUniqueConstraintError` in PR #193 after clean 409 handling silently
 * became an uncaught 500 against D1, because detection only matched
 * better-sqlite3's error shape. `engine/observerToken.ts` documents the same
 * trap. A first version of this handler matched `.code` and `.message` on the
 * top-level error only — which passes against better-sqlite3 in tests and would
 * have reproduced that regression in the hosted engine, where the driver differs
 * from the one the test suite exercises.
 *
 * Self-hosted runs on better-sqlite3: `.code` is `SQLITE_CONSTRAINT_UNIQUE` and
 * `.message` reads `UNIQUE constraint failed: dm_conversation_reservations...`.
 * The hosted engine runs Cloudflare D1 via `drizzle-orm/d1`, which prefixes
 * `D1_ERROR: ` and may re-wrap the driver error under `.cause` rather than
 * surfacing it at the top level. So the chain has to be walked.
 *
 * Two conditions must BOTH hold somewhere in the chain: the failure is a unique
 * violation, and it names this table. The table check is what stops an unrelated
 * constraint failure on this insert — a FK or NOT NULL on `workspace_id` — from
 * being laundered into a tidy 409 that says something untrue about participant
 * pairs. They are tracked independently across the walk because a wrapper may
 * carry the code while only the wrapped cause carries the message.
 *
 * The walk is iterative and records every object visited in a `WeakSet`,
 * breaking on any revisit rather than only a direct self-reference: a multi-step
 * cycle (`A -> B -> A`) would otherwise blow the stack and turn the check meant
 * to prevent a 500 into one itself. Same reasoning as `isObserverTokenNameConflict`.
 */
export function isPairReservationConflict(err: unknown): boolean {
  const visited = new WeakSet<object>();
  let current: unknown = err;
  let sawUniqueViolation = false;
  let namesReservationTable = false;

  while (current && typeof current === 'object') {
    if (visited.has(current)) break;
    visited.add(current);

    const candidate = current as { code?: string; message?: string; cause?: unknown };
    const message = candidate.message ?? '';
    const lowerMessage = message.toLowerCase();

    if (
      candidate.code === 'SQLITE_CONSTRAINT_UNIQUE'
      || candidate.code === '23505'
      || lowerMessage.includes('unique constraint failed')
      || (candidate.code === 'SQLITE_CONSTRAINT' && lowerMessage.includes('unique'))
    ) {
      sawUniqueViolation = true;
    }
    if (lowerMessage.includes('dm_conversation_reservations')) {
      namesReservationTable = true;
    }

    current = candidate.cause;
  }

  return sawUniqueViolation && namesReservationTable;
}

/**
 * Atomically resolve or reserve a deterministic 1:1 DM id for one exact tuple.
 *
 * The primary-key conflict and conditional no-op update are one SQL statement.
 * An identical tuple returns the existing reservation; a digest collision makes
 * the conflict predicate false, returns no row, and fails closed.
 *
 * TWO DISTINCT COLLISIONS, and both must fail closed with the same coded 409:
 *
 *   1. Same conversation_id, different pair. Caught by the PRIMARY KEY conflict
 *      target: the conditional update predicate is false, no row is returned.
 *
 *   2. Same pair, different conversation_id. This violates the pair_unique
 *      index, which is NOT the conflict target - SQLite only accepts one - so
 *      the statement raises SQLITE_CONSTRAINT_UNIQUE. Raised in review of PR
 *      #303 and reachable in practice: migration 0033 backfills whatever `dc.id`
 *      a legacy 1:1 already had, without requiring it to equal the current
 *      derivation, so the pair can be reserved under an id the next send will
 *      not re-derive. Left unhandled that surfaced as a 500.
 *
 * Failing closed is not sufficient on its own. It has to fail closed with the
 * documented code, or a caller cannot tell a refused collision from an engine
 * fault - which is the same distinction the rest of this seam exists to make.
 */
async function resolveOrReserveConversation(
  db: Db,
  conversationId: string,
  workspaceId: string,
  sortedPair: readonly [string, string],
): Promise<void> {
  const [participantOneId, participantTwoId] = sortedPair;

  let reservation: { conversationId: string } | undefined;
  try {
    [reservation] = await db
      .insert(dmConversationReservations)
      .values({
        conversationId,
        workspaceId,
        participantOneId,
        participantTwoId,
      })
      .onConflictDoUpdate({
        target: dmConversationReservations.conversationId,
        set: { conversationId: sql`excluded.conversation_id` },
        setWhere: and(
          eq(dmConversationReservations.workspaceId, workspaceId),
          eq(dmConversationReservations.participantOneId, participantOneId),
          eq(dmConversationReservations.participantTwoId, participantTwoId),
        ),
      })
      .returning({ conversationId: dmConversationReservations.conversationId });
  } catch (err) {
    // Collision (2) above.
    if (!isPairReservationConflict(err)) throw err;

    throw codedError(
      'DM participant pair is already reserved under a different conversation identifier',
      'dm_conversation_id_collision',
      409,
    );
  }

  if (!reservation) {
    throw codedError(
      'DM conversation identifier is already reserved for a different participant pair',
      'dm_conversation_id_collision',
      409,
    );
  }
}

async function conversationKeys(workspaceId: string, fromAgentId: string, toAgentId: string) {
  const sortedPair = [fromAgentId, toAgentId].sort() as [string, string];
  const pairKey = await deriveDmPairKey(workspaceId, sortedPair[0], sortedPair[1]);
  return { workspaceId, fromAgentId, toAgentId, sortedPair, pairKey, conversationId: `dm_${pairKey}`, channelId: `dmch_${pairKey}` };
}
type ConversationKeys = Awaited<ReturnType<typeof conversationKeys>>;

// Skip the five metadata writes only when the exact reservation, derived
// channel, conversation and active roster already exist. The unique pair
// index prevents another id for this pair. A miss still uses the atomic
// reservation below, preserving both collision errors and roster repair.
function sqliteConversationQuery(db: Db, keys: ConversationKeys) {
  const { workspaceId, conversationId, channelId } = keys;
  const [participantOneId, participantTwoId] = keys.sortedPair;
  const activeParticipant = (agentId: string) => exists(
    db
      .select({ agentId: dmParticipants.agentId })
      .from(dmParticipants)
      .where(and(
        eq(dmParticipants.conversationId, conversationId),
        eq(dmParticipants.agentId, agentId),
        isNull(dmParticipants.leftAt),
      )),
  );

  return db
    .select({ id: dmConversations.id, channelId: dmConversations.channelId })
    .from(dmConversationReservations)
    .innerJoin(dmConversations, and(
      eq(dmConversations.id, dmConversationReservations.conversationId),
      eq(dmConversations.workspaceId, workspaceId),
      eq(dmConversations.channelId, channelId),
      eq(dmConversations.dmType, '1:1'),
    ))
    .innerJoin(channels, and(
      eq(channels.id, channelId),
      eq(channels.workspaceId, workspaceId),
      eq(channels.channelType, 1),
    ))
    .where(and(
      eq(dmConversationReservations.conversationId, conversationId),
      eq(dmConversationReservations.workspaceId, workspaceId),
      eq(dmConversationReservations.participantOneId, participantOneId),
      eq(dmConversationReservations.participantTwoId, participantTwoId),
      activeParticipant(participantOneId),
      participantTwoId === participantOneId ? undefined : activeParticipant(participantTwoId),
    ))
    .limit(1);
}

async function resolveConversation(
  db: Db,
  keys: ConversationKeys,
  prefetched?: Awaited<ReturnType<typeof sqliteConversationQuery>>,
) {
  const { workspaceId, fromAgentId, toAgentId, sortedPair, pairKey, conversationId, channelId } = keys;
  if (db.engineDialect === 'sqlite') {
    const [steady] = prefetched ?? await sqliteConversationQuery(db, keys);
    if (steady) return steady;
  }

  // PostgreSQL autocommit pays a synchronous commit for each no-op upsert.
  // Resolve a complete, exactly reserved pair in one snapshot. Never infer the
  // participants from the digest, or reuse a stale, partial or legacy roster.
  // Explicit transactions retain the original row-locking behavior.
  if (db.engineDialect === 'pg' && !sqlx.inPgTransaction(db)) {
    const [existing] = await sqlx.all<{ id: string }>(db, sql`
      SELECT c.id FROM dm_conversation_reservations r
      JOIN dm_conversations c ON c.id = r.conversation_id AND c.workspace_id = r.workspace_id
      JOIN channels ch ON ch.id = c.channel_id AND ch.workspace_id = r.workspace_id
      JOIN dm_participants p ON p.conversation_id = c.id AND p.agent_id = r.participant_one_id
      JOIN dm_participants q ON q.conversation_id = c.id AND q.agent_id = r.participant_two_id
      WHERE r.workspace_id = ${workspaceId} AND r.conversation_id = ${conversationId}
        AND r.participant_one_id = ${sortedPair[0]} AND r.participant_two_id = ${sortedPair[1]}
        AND c.dm_type = '1:1' AND c.channel_id = ${channelId} AND ch.channel_type = 1
        AND p.left_at IS NULL AND q.left_at IS NULL
      LIMIT 1
    `);
    if (existing) return { id: existing.id, channelId };
  }

  // This is the mandatory resolution seam. It must happen before any metadata
  // creation so exactly one tuple can win a digest collision.
  await resolveOrReserveConversation(db, conversationId, workspaceId, sortedPair);

  await db.insert(channels).values({
    id: channelId,
    workspaceId,
    name: `dm-${pairKey}`,
    channelType: 1,
  }).onConflictDoNothing();

  await db.insert(dmConversations).values({
    id: conversationId,
    workspaceId,
    channelId,
    dmType: '1:1',
  }).onConflictDoNothing();

  // A deterministic 1:1 is a durable relationship. Re-resolution restores a
  // stale departure marker instead of letting roster state disagree with it.
  const rejoin = {
    target: [dmParticipants.conversationId, dmParticipants.agentId],
    set: { leftAt: null },
  };

  await db.insert(dmParticipants).values({
    conversationId,
    agentId: fromAgentId,
  }).onConflictDoUpdate(rejoin);
  await db.insert(dmParticipants).values({
    conversationId,
    agentId: toAgentId,
  }).onConflictDoUpdate(rejoin);

  const [conv] = await db
    .select({ id: dmConversations.id, channelId: dmConversations.channelId })
    .from(dmConversations)
    .where(
      and(
        eq(dmConversations.id, conversationId),
        eq(dmConversations.workspaceId, workspaceId),
      ),
    );

  if (!conv) {
    throw codedError('Conversation not found', 'not_found', 404);
  }

  return conv;
}

/**
 * Persisted DM metadata. Server-owned keys go after caller metadata so a
 * federated peer cannot override how the local runtime is injected, and
 * `sanitizeUserMessageMetadata` already drops any caller-supplied
 * `__relaycast_` key such as the sender address or device.
 */
function dmMessageMetadata(
  data: { mode?: 'wait' | 'steer'; data?: Record<string, unknown> | null },
  senderStamp: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  return {
    ...sanitizeUserMessageMetadata(data.data),
    injection_mode: data.mode ?? 'wait',
    ...(senderStamp ?? {}),
  };
}

/**
 * Build the message + attachment-junction inserts for a DM without executing
 * them, so the send path can run them inside one atomic unit. The message
 * insert is always first and carries `.returning()`.
 */
function buildDmMessageWrites(
  db: Db,
  workspaceId: string,
  fromAgentId: string,
  channelId: string,
  data: {
    text: string;
    attachments?: string[];
    mode?: 'wait' | 'steer';
    data?: Record<string, unknown> | null;
    reply_to_message_id?: string;
    reply_required?: boolean;
    owner_approval?: OwnerApproval | null;
  },
  attachments: AttachmentRow[],
  messageId: string,
  metadata: Record<string, unknown>,
  createdAt = new Date(),
  inboundRegistration?: { id: string; tokenHash?: string },
  addressedRecipient?: { agentId: string; name: string; nodeId: string; machine: string; anyMachine?: boolean },
  expectedRecipient?: { agentId: string; name?: string },
): AtomicWrite[] {
  const hasAttachments = attachments.length > 0;
  const sessionRef = requireSessionRefFromMetadata(metadata);
  const writes: AtomicWrite[] = [
    db
      .insert(messages)
      .values({
        id: messageId,
        workspaceId,
        channelId,
        replyToMessageId: data.reply_to_message_id ?? null,
        replyRequired: data.reply_required ?? null,
        // NULL violates messages.agent_id inside the atomic write. A vanished,
        // reassigned registration or rotated caller token cannot silently make
        // the later counter UPDATE affect zero rows while the DM commits.
        agentId: inboundRegistration ? sql<string>`(
          SELECT a.id FROM agents a JOIN a2a_agents peer ON peer.relay_agent_id = a.id
          WHERE peer.id = ${inboundRegistration.id} AND peer.workspace_id = ${workspaceId}
            AND a.id = ${fromAgentId} AND a.workspace_id = ${workspaceId}
            ${inboundRegistration.tokenHash === undefined ? sql`` : sql`AND a.token_hash = ${inboundRegistration.tokenHash}`}
        )` : fromAgentId,
        // NULL violates messages.body when an addressed recipient left the
        // addressed node (or was released) after it was selected, so the whole
        // admission rolls back instead of delivering to its new location.
        body: addressedRecipient || expectedRecipient ? sql<string>`(
          SELECT ${data.text} WHERE
          ${expectedRecipient ? sql`EXISTS (
            SELECT 1 FROM agents a WHERE a.id = ${expectedRecipient.agentId}
              AND a.workspace_id = ${workspaceId} AND a.status <> 'released'
              ${expectedRecipient.name === undefined ? sql`` : sql`AND a.name = ${expectedRecipient.name}`}
          )` : sql`1 = 1`}
          AND ${addressedRecipient ? sql`EXISTS (
            SELECT 1 FROM agents a JOIN nodes n ON n.id = a.location_node_id
            WHERE a.id = ${addressedRecipient.agentId} AND a.name = ${addressedRecipient.name}
              AND a.workspace_id = ${workspaceId}
              AND a.status <> 'released' AND a.location_node_id = ${addressedRecipient.nodeId}
              AND (${addressedRecipient.anyMachine ? 1 : 0} = 1 OR
                (n.role = 'direct' AND (${addressedRecipient.machine} = 'direct' OR n.machine_id = ${addressedRecipient.machine}))
                OR (n.role <> 'direct' AND ${addressedRecipient.machine} <> 'direct'
                  AND (n.name = ${addressedRecipient.machine} OR n.machine_id = ${addressedRecipient.machine}))
              )
          )` : sql`1 = 1`}
        )` : data.text,
        hasAttachments,
        metadata,
        sessionRef,
        ownerApproval: data.owner_approval ?? null,
        createdAt,
      })
      .returning(),
  ];

  if (expectedRecipient) {
    // On PostgreSQL, hold the same recipient row lock used by delivery
    // allocation before checking identity in the message insert. A release
    // must then happen wholly before this check (which rejects it) or after
    // the delivery has committed. SQLite already serializes these writes.
    writes[0] = seqLockedWrite(db, {
      kind: 'delivery', workspaceId, agentIds: [expectedRecipient.agentId],
    }, writes[0]!);
  }

  const sessionWrite = buildMessageSessionWrite(
    db,
    workspaceId,
    sessionRef,
    createdAt,
  );
  if (sessionWrite) writes.push(sessionWrite);

  if (attachments.length > 0) {
    const attachmentValues = attachments.map((attachment, idx) => ({
      messageId,
      fileId: attachment.file_id,
      position: idx,
    }));
    writes.push(db.insert(messageAttachments).values(attachmentValues));
  }

  return writes;
}

function buildDmResult(
  message: Pick<typeof messages.$inferSelect, 'id' | 'agentId' | 'body' | 'metadata' | 'createdAt'>
    & Partial<Pick<typeof messages.$inferSelect, 'ownerApproval'>>,
  conv: { id: string }, fromAgent: { name: string }, data: { to: string; mode?: 'wait' | 'steer'; reply_to_message_id?: string },
  attachments: AttachmentRow[],
) {
  const injectionMode = data.mode ?? 'wait';
  const approvalFlag = ownerApprovalFlag(message.ownerApproval);
  return {
    // Canonical converged shape (new)
    conversation_id: conv.id,
    message: {
      id: message.id,
      agent_id: message.agentId,
      agent_name: fromAgent.name,
      ...senderFields(message.metadata),
      text: message.body,
      injection_mode: injectionMode,
      attachments,
      metadata: publicMessageMetadata(message.metadata),
      reply_to_message_id: data.reply_to_message_id ?? null,
      ...approvalFlag,
    },
    created_at: message.createdAt.toISOString(),

    // Legacy compatibility fields (scheduled for removal in next major).
    id: message.id,
    from_agent_id: message.agentId,
    to: data.to,
    text: message.body,
    injection_mode: injectionMode,
    attachments,
    metadata: publicMessageMetadata(message.metadata),
    ...approvalFlag,
  };
}

export type AcceptedDmResult = ReturnType<typeof buildDmResult>;
export type SendDmResult = AcceptedDmResult & {
  _delivery: DeliveryOutcomeRecords['deliveries'][number] | null;
  _delivery_rejections: DeliveryOutcomeRecords['rejections'];
  /**
   * The deliveries this send's `reply_to_message_id` marked `replied`, in the
   * admission's own atomic unit; the caller tells their senders. Absent on a
   * replay, which created nothing new.
   */
  _replied_delivery_ids?: string[];
  _notifications_durable?: boolean;
  _idempotency_replayed?: boolean;
  _idempotency_ttl_seconds?: number;
};

const legacyPublicFields = {
  injection_mode: z.enum(['wait', 'steer']), attachments: z.array(z.never()),
  metadata: z.record(z.string(), z.unknown()),
};
const legacyInboundSchema = z.object({
  conversation_id: z.string().min(1), created_at: z.string().datetime(),
  id: z.string().min(1), from_agent_id: z.string().min(1), to: z.string().min(1), text: z.string(),
  ...legacyPublicFields,
  message: z.object({ id: z.string().min(1), agent_id: z.string().min(1), agent_name: z.string().min(1), text: z.string(), ...legacyPublicFields }),
});

async function promoteLegacyInbound(
  db: Db, workspaceId: string, fromAgentId: string, inboundId: string, fingerprint: string,
  data: { to: string; text: string; mode?: 'wait' | 'steer'; data?: Record<string, unknown> | null },
  options: SendDmOptions,
): Promise<SendDmResult> {
  const parsed = legacyInboundSchema.safeParse(options.legacyInbound);
  const unverified = () => codedError('Legacy A2A acceptance cannot be verified', 'a2a_legacy_replay_unavailable', 503);
  if (!parsed.success || !options.receivedA2aAgentId || !options.receivedA2aTokenHash) throw unverified();
  const legacy = parsed.data;
  const createdAt = new Date(legacy.created_at);
  const expectedMetadata = canonicalUserMessageMetadata({ ...sanitizeUserMessageMetadata(data.data), injection_mode: data.mode ?? 'wait' });
  if (legacy.id !== legacy.message.id || legacy.from_agent_id !== fromAgentId || legacy.message.agent_id !== fromAgentId
    || legacy.to !== data.to || legacy.text !== data.text || legacy.message.text !== data.text
    || legacy.injection_mode !== (data.mode ?? 'wait') || legacy.message.injection_mode !== legacy.injection_mode
    || canonicalUserMessageMetadata(legacy.metadata) !== expectedMetadata
    || canonicalUserMessageMetadata(legacy.message.metadata) !== expectedMetadata || createdAt.getTime() > Date.now()) throw unverified();
  // Published records carry no KV expiry timestamp. Source creation is a
  // conservative lower bound for the original KV write, never a renewed TTL.
  if (createdAt.getTime() + 86_400_000 <= Date.now()) throw codedError('Legacy A2A replay window expired', 'a2a_message_not_retained', 410);
  const [source] = await db.select().from(messages).where(eq(messages.id, legacy.id));
  if (source && (source.workspaceId !== workspaceId || source.agentId !== fromAgentId || source.createdAt.getTime() !== createdAt.getTime())) throw unverified();
  const sourceId = sql`(SELECT m.id FROM messages m JOIN dm_conversations dc ON dc.channel_id = m.channel_id
    WHERE m.id = ${legacy.id} AND m.workspace_id = ${workspaceId} AND m.agent_id = ${fromAgentId}
      AND m.created_at = ${Math.floor(createdAt.getTime() / 1000)} AND dc.id = ${legacy.conversation_id})`;
  // One atomic statement adopts the retained source or a content-free tombstone.
  // A delete racing promotion cannot strand plaintext after source pruning.
  try {
    await db.insert(a2aInbound).values({
      id: inboundId,
      workspaceId: sql<string>`(SELECT a.workspace_id FROM a2a_agents peer JOIN agents a ON a.id = peer.relay_agent_id
        WHERE peer.id = ${options.receivedA2aAgentId} AND peer.workspace_id = ${workspaceId}
          AND a.id = ${fromAgentId} AND a.workspace_id = ${workspaceId} AND a.token_hash = ${options.receivedA2aTokenHash})`,
      messageId: sourceId, fingerprint, createdAt,
      response: sql`CASE WHEN ${sourceId} IS NOT NULL THEN ${JSON.stringify(legacy)} ELSE NULL END`,
    }).onConflictDoNothing();
  } catch (error) {
    if (databaseConstraintKind(error) === 'a2a_registration_changed') throw codedError('Authenticated A2A registration changed before admission', 'a2a_registration_changed', 401);
    throw error;
  }
  const [retained] = await db.select().from(a2aInbound).where(eq(a2aInbound.id, inboundId));
  if (!retained) throw unverified();
  if (retained.fingerprint !== fingerprint) throw codedError('Idempotency-Key was reused with a different request payload', 'idempotency_key_reused', 409);
  if (!retained.messageId || !retained.response || retained.createdAt.getTime() + 86_400_000 <= Date.now()) throw codedError('Accepted A2A message is no longer retained', 'a2a_message_not_retained', 410);
  return { ...retained.response, _delivery: null, _delivery_rejections: [], _notifications_durable: true };
}

/** The sender's receipt the admission batch stamps onto a durable response record. */
type StoredDeliveryReceipt = Pick<DeliveryFanoutRecord, 'id' | 'agentId' | 'status'> & { expiresAt: string | null };

/**
 * `_delivery` for a durably replayed send: the receipt `sendDm`'s admission
 * batch stamped onto the record (`direct_dm_idempotency`, `a2a_egress_context`)
 * once the delivery row existed, so the replay repeats the original `delivery`
 * after the row is settled or pruned, as a KV replay does. Only the receipt
 * fields are kept, and a replay never routes the row again
 * (`_notifications_durable`), so the narrower shape stands in for the record.
 * Records written before the stamp existed carry nothing and replay as `null`.
 */
function storedDelivery(response: object): SendDmResult['_delivery'] {
  const { _delivery } = response as { _delivery?: StoredDeliveryReceipt | null };
  return (_delivery ?? null) as SendDmResult['_delivery'];
}

async function replayAcceptedA2aEgress(db: Db, id: string): Promise<void> {
  try {
    await dispatchA2aEgress(db, id);
  } catch (error) {
    // The durable receipt is stable only while another sender or retry lease
    // owns transport. Retention, target, expiry, and upstream errors still
    // preserve their original typed replay contract.
    if ((error as { code?: string }).code !== 'a2a_egress_in_progress') throw error;
  }
}

/** Shared exact recipient resolution for admission lock planning and the write. */
export async function resolveDirectRecipient(db: Db, workspaceId: string, fromAgentId: string, to: string, address?: string,
  recipientAgentId?: string) {
  const recipientQuery = db
    .select({ agent: agents, node: addressNodeSelection() })
    .from(agents)
    .leftJoin(nodes, eq(nodes.id, agents.locationNodeId));
  const [recipient] = address !== undefined
    ? [selectAddressedRecipient(address, await recipientQuery.where(and(
      eq(agents.workspaceId, workspaceId),
      inArray(agents.name, addressSplits(address).map((split) => split.agent)),
    )))]
    : await recipientQuery.where(and(
      eq(agents.workspaceId, workspaceId),
      recipientAgentId ? eq(agents.id, recipientAgentId) : to === '@self' ? eq(agents.id, fromAgentId) : eq(agents.name, to),
    ));
  return recipient;
}

export function recipientIdentityMismatch() {
  return codedError('Recipient identity changed before DM admission', 'recipient_identity_mismatch', 409);
}

export async function sendDm(
  db: Db,
  workspaceId: string,
  fromAgentId: string,
  data: {
    to: string;
    text: string;
    attachments?: string[];
    mode?: 'wait' | 'steer';
    data?: Record<string, unknown> | null;
    /** The recipient's message this DM answers; must be theirs, in this conversation. */
    reply_to_message_id?: string;
    reply_required?: boolean;
    owner_approval?: OwnerApproval | null;
  },
  options: SendDmOptions = {},
): Promise<SendDmResult> {
  const startedAtMs = Date.now();
  const directRequestId = options.idempotencyKey
    ? `dmid_${await sha256Hex(JSON.stringify([workspaceId, fromAgentId, options.idempotencyKey]))}`
    : null;
  const directFingerprint = directRequestId
    ? await sha256Hex(canonicalJson({ data, address: options.address ?? null,
      ...(options.expectedRecipientAgentId ? { expected_recipient_id: options.expectedRecipientAgentId } : {}),
      ...(options.recipientAgentId ? { recipient_agent_id: options.recipientAgentId } : {}),
      ...(options.idempotencyBody !== undefined ? { idempotency_body: options.idempotencyBody } : {}) }))
    : '';
  // The request claim is transport-independent. If the recipient changes
  // between direct and A2A routing, both attempts still contend on one ID.
  const requestEgressId = !options.skipA2aIntercept && options.idempotencyKey
    ? `a2ae_${await sha256Hex(JSON.stringify([workspaceId, fromAgentId, options.idempotencyKey]))}`
    : null;
  const requestEgressFingerprint = requestEgressId
    ? await sha256Hex(canonicalJson(options.expectedRecipientAgentId ? { data, expected_recipient_id: options.expectedRecipientAgentId } : data))
    : '';
  const legacyRequestEgressFingerprint = requestEgressId
    ? await sha256Hex(JSON.stringify(options.expectedRecipientAgentId ? { data, expected_recipient_id: options.expectedRecipientAgentId } : data))
    : '';
  const idempotencyNow = new Date();
  // Only durable identities may precede replay. Mutable recipient and sender
  // data must be resolved after the workspace policy callback.
  const directRead = (id: string) => db.select().from(directDmIdempotency).where(eq(directDmIdempotency.id, id));
  const egressRead = (id: string) => db.select().from(a2aEgress).where(eq(a2aEgress.id, id));
  let claims = directRequestId && requestEgressId && supportsReadBatch(db)
    ? await batchReads(db, [directRead(directRequestId), egressRead(requestEgressId)])
    : undefined;
  let [acceptedDirect] = claims?.[0] ?? (directRequestId ? await directRead(directRequestId) : []);
  if (
    acceptedDirect
    && !acceptedDirect.senderBinding
    && acceptedDirect.createdAt.getTime() + DIRECT_DM_IDEMPOTENCY_TTL_MS <= idempotencyNow.getTime()
  ) {
    await db.delete(directDmIdempotency).where(and(
      eq(directDmIdempotency.id, acceptedDirect.id),
      lte(directDmIdempotency.createdAt, new Date(idempotencyNow.getTime() - DIRECT_DM_IDEMPOTENCY_TTL_MS)),
    ));
    // A concurrent re-admission may have replaced either claim.
    claims = undefined;
    [acceptedDirect] = await directRead(directRequestId!);
  }
  const readEgress = async () => claims?.[1] ?? (requestEgressId ? await egressRead(requestEgressId) : []);
  if (acceptedDirect) {
    if (acceptedDirect.fingerprint !== directFingerprint) {
      throw codedError('Idempotency-Key was reused with a different request payload', 'idempotency_key_reused', 409);
    }
    const [acceptedEgress] = await readEgress();
    if (acceptedEgress) await replayAcceptedA2aEgress(db, acceptedEgress.id);
    return {
      ...(acceptedDirect.response as Omit<SendDmResult, '_delivery' | '_delivery_rejections'>),
      _delivery: storedDelivery(acceptedDirect.response),
      _delivery_rejections: [],
      _notifications_durable: true,
      _idempotency_replayed: true,
      _idempotency_ttl_seconds: Math.max(0, Math.floor(
        (acceptedDirect.createdAt.getTime() + DIRECT_DM_IDEMPOTENCY_TTL_MS - Date.now()) / 1000,
      )),
    };
  }
  // Resolve durable request identity before mutable recipient/attachment metadata.
  // A removed/recreated target must never turn an accepted retry into a new send.
  let accepted: typeof a2aEgress.$inferSelect | undefined = (await readEgress())[0];
  if (
    accepted
    && accepted.createdAt.getTime() + A2A_EGRESS_RETRY_WINDOW_MS <= idempotencyNow.getTime()
  ) {
    const deleted = await expireA2aEgressForReuse(db, accepted.id, idempotencyNow);
    if (deleted) {
      accepted = undefined;
    } else {
      // A live transport lease may have won between the read and conditional
      // delete. Re-read the row rather than admitting a competing identity.
      [accepted] = await egressRead(requestEgressId!);
    }
  }
  if (accepted) {
    if (
      accepted.fingerprint !== requestEgressFingerprint
      && accepted.fingerprint !== legacyRequestEgressFingerprint
    ) {
      throw codedError('Idempotency-Key was reused with a different request payload', 'idempotency_key_reused', 409);
    }
    await replayAcceptedA2aEgress(db, accepted.id);
    let [context] = await db.select().from(a2aEgressContext).where(eq(a2aEgressContext.id, accepted.id));
    if (!context) {
      // Upgrade compatibility for admissions predating 0058: recover only from
      // the original retained message/log, never recipient-name resolution or
      // conversation creation. New admissions always carry the atomic snapshot.
      const [source] = await db.select({ message: messages, conversationId: messageLogs.conversationId, senderName: agents.name })
        .from(messages)
        .leftJoin(messageLogs, eq(messageLogs.messageId, messages.id))
        .leftJoin(agents, eq(agents.id, messages.agentId))
        .where(and(eq(messages.id, accepted.messageId), eq(messages.workspaceId, workspaceId)));
      if (!source) throw codedError('Accepted A2A message is no longer retained', 'a2a_message_not_retained', 410);
      const retainedAttachments = await fetchAttachmentsBatch(db, workspaceId, [source.message.id]);
      const response = buildDmResult(source.message, {
        id: source.conversationId ?? source.message.channelId.replace(/^dmch_/, 'dm_'),
      }, { name: source.senderName ?? fromAgentId }, data, retainedAttachments.get(source.message.id) ?? []);
      await db.insert(a2aEgressContext).values({ id: accepted.id, messageId: accepted.messageId, response }).onConflictDoNothing();
      [context] = await db.select().from(a2aEgressContext).where(eq(a2aEgressContext.id, accepted.id));
    }
    return { ...context.response, _delivery: storedDelivery(context.response), _delivery_rejections: [], _notifications_durable: true };
  }

  const inboundId = options.inboundIdentity
    ? `a2ai_${await sha256Hex(JSON.stringify([workspaceId, fromAgentId, options.inboundIdentity.scope, options.inboundIdentity.key]))}`
    : null;
  const inboundFingerprint = inboundId ? await sha256Hex(JSON.stringify(data)) : '';
  if (inboundId) {
    const [retained] = await db.select().from(a2aInbound).where(eq(a2aInbound.id, inboundId));
    if (retained && retained.createdAt.getTime() + 86_400_000 > Date.now()) {
      if (retained.fingerprint !== inboundFingerprint) throw codedError('Idempotency-Key was reused with a different request payload', 'idempotency_key_reused', 409);
      if (!retained.messageId || !retained.response) throw codedError('Accepted A2A message is no longer retained', 'a2a_message_not_retained', 410);
      return { ...retained.response, _delivery: null, _delivery_rejections: [], _notifications_durable: true };
    }
    if (retained) await db.delete(a2aInbound).where(and(eq(a2aInbound.id, inboundId), lte(a2aInbound.createdAt, new Date(Date.now() - 86_400_000))));
  }
  if (options.legacyInbound !== undefined) {
    if (!inboundId) throw codedError('Legacy A2A identity is missing', 'a2a_legacy_replay_unavailable', 503);
    return promoteLegacyInbound(db, workspaceId, fromAgentId, inboundId, inboundFingerprint, data, options);
  }
  const workspacePolicy = options.resolveWorkspaceDeliveryPolicy
    ? await options.resolveWorkspaceDeliveryPolicy() : options.workspaceDeliveryPolicy;

  const recipient = await resolveDirectRecipient(db, workspaceId, fromAgentId, data.to, options.address, options.recipientAgentId);
  // A person's machine part is display only (machineMatches): the admission
  // guard still checks the agent, its node and its status, but not the machine.
  const addressedRecipient = options.address !== undefined && recipient?.agent.locationNodeId
    ? {
      agentId: recipient.agent.id,
      name: recipient.agent.name,
      nodeId: recipient.agent.locationNodeId,
      machine: addressSplits(options.address).find((split) => split.agent === recipient.agent.name)!.machine,
      anyMachine: recipient.agent.type === PERSON_AGENT_TYPE,
    }
    : undefined;
  const toAgent = recipient?.agent;
  if (options.expectedRecipientAgentId !== undefined && toAgent?.id !== options.expectedRecipientAgentId) {
    throw recipientIdentityMismatch();
  }
  if (!toAgent || (options.recipientAgentId && toAgent.status === 'released')) {
    throw codedError(`Agent "${data.to}" not found`, 'agent_not_found', 404);
  }
  // Messaging policy: a denial is the same 404 as a missing agent. The
  // owner-approval notice is a server-selected system message, never policy-gated.
  const keys = await conversationKeys(workspaceId, fromAgentId, toAgent.id);
  const messagingGate = options.systemNotice === true || !(await messagingPolicyActive(db, workspaceId))
    ? null
    : await assertMayMessage(db, workspaceId, fromAgentId, toAgent.id, {
      surface: 'dm',
      // The 1:1 conversation id is derived from the pair: replies count only in it.
      conversationId: keys.conversationId,
      replyToMessageId: data.reply_to_message_id,
      notFound: () => codedError(`Agent "${data.to}" not found`, 'agent_not_found', 404),
    });

  // Batch only after recipient identity and messaging policy checks. Leave
  // private notices, inbound sends and attachment validation on their lazy
  // paths. No metadata is created until the transport guards have passed.
  const senderRead = db
    .select({
      // Alias the agent name, leaving the nullable node join intact.
      name: sql<string>`${agents.name}`.as('sender_name'),
      type: agents.type,
      node: addressNodeSelection(),
    })
    .from(agents)
    .leftJoin(nodes, eq(nodes.id, agents.locationNodeId))
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, fromAgentId)));
  const lookups = !options.systemNotice && !options.skipA2aIntercept && !data.attachments?.length && supportsReadBatch(db)
    ? await batchReads(db, [
      senderRead,
      a2aEngine.a2aAgentByRelayNameQuery(db, workspaceId, toAgent.name),
      sqliteConversationQuery(db, keys),
    ])
    : undefined;
  const [fromAgent] = lookups?.[0] ?? await senderRead;

  if (!fromAgent?.name) {
    throw codedError('Sender agent not found', 'internal_error', 500);
  }
  const senderStamp = senderStampMetadata(fromAgent, options.senderDevice);
  const approvalNotice = options.systemNotice === true
    && fromAgent.name === APPROVAL_NOTICE_AGENT_NAME
    && fromAgent.type === 'system';
  // A notice is private to its recipient. If the sender row changed after the
  // route resolved it, fail closed: an ordinary DM would publish the decision
  // to the workspace stream and the message log. Nothing has been written yet.
  if (options.systemNotice === true && !approvalNotice) {
    throw codedError('Approval notice sender is unavailable', 'approval_notice_unavailable', 503);
  }

  // Resolved once: the owner-approval guard below and the dispatch decision
  // must agree on whether this recipient is an external A2A agent.
  const a2aTarget = options.skipA2aIntercept
    ? null
    : lookups ? a2aEngine.a2aAgentFromRows(lookups[1]) : await a2aEngine.getA2aAgentByRelayName(db, workspaceId, toAgent.name);
  if (a2aTarget && options.senderQualified) throw codedError('Qualified sender requires a local DM recipient', 'sender_incarnation_invalid', 403);
  if (a2aTarget && options.expectedRecipientAgentId !== undefined) throw codedError('Guarded DM requires a local recipient', 'recipient_identity_mismatch', 409);
  // Reply intent is not negotiated on A2A. Refuse rather than claiming the
  // external transport carries the sender fact. An external A2A agent also
  // has no relay node to ask Cloud for an approval attestation
  // and no by-message proof route, so an approval sent there would be
  // reported as attached while the recipient never learns of it. Refuse it
  // before anything is written.
  if (data.reply_required !== undefined && (a2aTarget || options.receivedA2aAgentId)) {
    throw codedError('Explicit reply intent is not supported for A2A transport', 'reply_intent_not_allowed', 400);
  }
  if (data.owner_approval && a2aTarget) {
    throw codedError('owner_approval cannot be sent to an external A2A agent', 'invalid_owner_approval', 400);
  }

  // Resolve attachments first so invalid attachments fail before any DM
  // metadata (channel/conversation/participant rows) is created.
  const attachments = await resolveSendAttachments(db, workspaceId, data.attachments);
  const conv = await resolveConversation(db, keys, lookups?.[2]);
  if (data.reply_to_message_id !== undefined) {
    // An explicit correlation must be one the recipient can verify: their own
    // message, in this conversation. Anything else is a bad request, never a
    // silently dropped hint.
    const [answered] = await db
      .select({ channelId: messages.channelId, agentId: messages.agentId })
      .from(messages)
      .where(and(eq(messages.id, data.reply_to_message_id), eq(messages.workspaceId, workspaceId)));
    if (!answered || answered.channelId !== conv.channelId || answered.agentId !== toAgent.id) {
      throw codedError('reply_to_message_id must name a message from the recipient in this conversation', 'invalid_request', 400);
    }
  }
  const egressId = a2aTarget
    ? `a2ae_${await sha256Hex(JSON.stringify([workspaceId, fromAgentId, options.idempotencyKey ?? generateId()]))}`
    : null;
  const fingerprint = egressId
    ? requestEgressFingerprint || await sha256Hex(canonicalJson(data))
    : '';
  const messageId = generateId();
  // Match SQLite timestamp precision so live, retained response and delivery replay agree.
  const createdAt = new Date(Math.floor(Date.now() / 1000) * 1000);
  const mailbox = options.mailbox ?? {
    ttlMs: DEFAULT_MAILBOX_TTL_MS,
    depthCap: DEFAULT_MAILBOX_DEPTH_CAP,
    offlineExcludeMs: DEFAULT_OFFLINE_FANOUT_EXCLUDE_MS,
  };

  let egressPayload: ReturnType<typeof a2aEngine.translateRelayToA2a> | undefined;
  if (a2aTarget) {
    const payload = a2aEngine.translateRelayToA2a({
      id: messageId,
      agent_id: fromAgentId,
      agent_name: fromAgent.name,
      text: data.text,
      created_at: createdAt.toISOString(),
      thread_id: conv.id,
      attachments,
      metadata: sanitizeUserMessageMetadata(data.data),
    });

    payload.params = {
      ...payload.params,
      target_agent:
        typeof a2aTarget.relay_metadata?.a2a_target_agent === 'string'
          ? a2aTarget.relay_metadata.a2a_target_agent
          : toAgent.name,
      metadata: {
        target_agent: fromAgent.name,
        relay_conversation_id: conv.id,
      },
    };

    egressPayload = payload;
  }

  const deliveryId = toAgent.id !== fromAgentId ? `del_${generateId()}` : null;
  const metadata = dmMessageMetadata(data, senderStamp);
  if (approvalNotice) metadata.__relaycast_origin = APPROVAL_NOTICE_ORIGIN;

  const publicResult = buildDmResult({
    id: messageId, agentId: fromAgentId, body: data.text, createdAt,
    metadata,
    ownerApproval: data.owner_approval ?? null,
  }, conv, fromAgent, options.address !== undefined ? { ...data, to: toAgent.name } : data, attachments);
  const eventData = buildDmReceivedEventData(publicResult, { fromName: fromAgent.name });
  const workspacePayload = transformForClient({
    type: 'dm.received', workspace_id: workspaceId, data: eventData, timestamp: createdAt.toISOString(),
  });
  const directClaimId = directRequestId;
  const notificationsDurable = Boolean(options.senderQualified || egressId || options.receivedA2aAgentId || inboundId || directClaimId);
  const publishWorkspaceEvent = notificationsDurable && !approvalNotice;
  // Webhook payload only. The subscription pre-filter sees the intended
  // recipient; the stored and delivered copies carry what the committed
  // delivery row says (none for a self-DM or a mailbox rejection).
  const intendedWebhookData = {
    ...eventData,
    recipients: deliveryId ? [{ agent_id: toAgent.id, agent_name: toAgent.name, delivery_id: deliveryId }] : [],
  };
  const persistWebhookOutbox = publishWorkspaceEvent && (typeof options.hasWebhookSubscriptions === 'function'
    ? options.hasWebhookSubscriptions(intendedWebhookData)
    : options.hasWebhookSubscriptions !== false);
  // The optional webhook outbox, observer cursor log, response context,
  // delivery and reply link share admission. None can escape a capacity
  // rollback, or depend on external transport success.
  let replyLinkIndex = -1;
  const persist = () => runAtomicWrites(db, (writeDb) => {
    const writes = buildDmMessageWrites(writeDb, workspaceId, fromAgentId, conv.channelId, data, attachments, messageId, metadata, createdAt,
      options.receivedA2aAgentId ? { id: options.receivedA2aAgentId, tokenHash: options.receivedA2aTokenHash } : undefined,
      addressedRecipient,
      options.expectedRecipientAgentId === undefined ? undefined : {
        agentId: options.expectedRecipientAgentId,
        ...(options.address === undefined && data.to !== '@self' ? { name: data.to } : {}),
      });

    if (directClaimId) {
      // The unique claim is the first statement in the atomic admission. A
      // concurrent loser rolls back before any message or delivery can escape.
      writes.unshift(writeDb.insert(directDmIdempotency).values({
        id: directClaimId,
        workspaceId,
        messageId,
        fingerprint: directFingerprint,
        response: publicResult,
        createdAt,
      }));
    }

    if (egressId && a2aTarget && egressPayload) {
      // First statement owns the request identity; a competing attempt rolls
      // back before it can consume capacity or invoke the external transport.
      writes.unshift(writeDb.insert(a2aEgress).values({
        id: egressId, workspaceId, messageId, targetId: a2aTarget.id,
        externalUrl: a2aTarget.external_url, fingerprint, payload: egressPayload,
      }));
    }
    if (options.receivedA2aAgentId) {
      writes.push(writeDb.update(a2aAgents).set({ messagesRecv: sql`${a2aAgents.messagesRecv} + 1`, updatedAt: createdAt })
        .where(and(eq(a2aAgents.id, options.receivedA2aAgentId), eq(a2aAgents.workspaceId, workspaceId), eq(a2aAgents.relayAgentId, fromAgentId))));
    }
    if (deliveryId) {
      writes.push(
        buildDirectDeliveryWrite(writeDb, {
          deliveryId,
          workspaceId,
          messageId,
          agentId: toAgent.id,
          mode: data.mode === 'steer' ? 'next-tool-call' : 'immediate',
          reason: 'dm',
          ttlMs: mailbox.ttlMs,
          depthCap: mailbox.depthCap,
          workspacePolicy,
        }),
      );
    }

    if (!approvalNotice) writes.push(
      buildMessageLogWrite(writeDb, {
        workspaceId,
        messageId,
        channelId: conv.channelId,
        agentId: fromAgentId,
        conversationId: conv.id,
        deliveryKind: 'dm',
        body: data.text,
        contentType: 'text/plain',
        metadata: {
          target_agent: toAgent.name,
          injection_mode: data.mode ?? 'wait',
          ...(a2aTarget ? { a2a_target_url: a2aTarget.external_url } : {}),
        },
        attachmentCount: attachments.length,
        mentionCount: 0,
        latencyMs: Date.now() - startedAtMs,
      }),
    );

    if (data.reply_to_message_id !== undefined) {
      // The answered message's delivery to this sender (verified above) is
      // marked with the reply itself: a crash after commit cannot lose it,
      // and a replayed retry has nothing left to mark.
      replyLinkIndex = writes.length;
      writes.push(buildReplyLinkWrite(writeDb, workspaceId, {
        messageId: data.reply_to_message_id, recipientAgentId: fromAgentId, replyMessageId: messageId,
      }));
    }
    if (inboundId) writes.push(writeDb.insert(a2aInbound).values({ id: inboundId, workspaceId, messageId, fingerprint: inboundFingerprint, response: publicResult }));
    if (egressId) writes.push(writeDb.insert(a2aEgressContext).values({ id: egressId, messageId, response: publicResult }));
    if (deliveryId && (directClaimId || egressId)) {
      // The claim and the egress context store the public response before the
      // delivery row exists. Stamp the sender's receipt onto them in this same
      // batch, so a durable replay repeats the original `delivery` even after
      // the row is settled or pruned; a mailbox-rejected send (no row) stamps
      // `null`. `json()` keeps the subquery result an object, not a string.
      const receiptObject = sqlx.jsonObject(writeDb, sql`
        'id', ${deliveries.id}, 'agentId', ${deliveries.agentId}, 'status', ${deliveries.status},
        'expiresAt', ${sqlx.isoFromEpoch(writeDb, deliveries.expiresAt, 'iso-ms')}
      `);
      const receipt = sqlx.json(writeDb, sql`(SELECT ${receiptObject} FROM ${deliveries} WHERE ${deliveries.id} = ${deliveryId})`);
      if (directClaimId) {
        writes.push(writeDb.update(directDmIdempotency)
          .set({ response: sqlx.jsonSet(writeDb, directDmIdempotency.response, '$._delivery', receipt, 'json') })
          .where(eq(directDmIdempotency.id, directClaimId)));
      }
      if (egressId) {
        writes.push(writeDb.update(a2aEgressContext)
          .set({ response: sqlx.jsonSet(writeDb, a2aEgressContext.response, '$._delivery', receipt, 'json') })
          .where(eq(a2aEgressContext.id, egressId)));
      }
    }
    // Reply exception (mode not off): the recipient may answer this sender.
    if (deliveryId) writes.push(...replyGrantWrites(writeDb, workspaceId, messagingGate, fromAgentId, [toAgent.id], conv.id));
    if (persistWebhookOutbox) {
      // `recipients` is read from the delivery row written earlier in this
      // batch, so the stored copy carries its SQL-assigned `seq`; no row
      // (mailbox rejection) aggregates to `[]`. `json()` keeps the subquery
      // result an array, not a string.
      const recipientObject = sqlx.jsonObject(writeDb, sql`
        'agent_id', ${deliveries.agentId}, 'agent_name', ${sqlx.textParam(writeDb, toAgent.name)},
        'delivery_id', ${deliveries.id}, 'seq', ${deliveries.seq}
      `);
      const payload = deliveryId
        ? sqlx.jsonSet(
          writeDb,
          sqlx.json(writeDb, sqlx.textParam(writeDb, JSON.stringify(eventData))),
          '$.recipients',
          sqlx.json(writeDb, sql`(SELECT ${sqlx.jsonAgg(writeDb, recipientObject)} FROM ${deliveries} WHERE ${deliveries.id} = ${deliveryId})`),
          'json',
        )
        : { ...eventData, recipients: [] };
      writes.push(writeDb.insert(pendingEvents).values({
        id: messageId,
        workspaceId,
        eventType: 'dm.received',
        payload,
        // Migration 0067 cannot change SQLite's existing column default; set
        // the per-target retry headroom explicitly on this direct insert.
        maxAttempts: 32,
      }));
    }
    if (publishWorkspaceEvent) {
      writes.push(seqLockedWrite(
        writeDb,
        { kind: 'workspace_event', workspaceId },
        buildWorkspaceEventWrite(writeDb, workspaceId, { type: 'dm.received', payload: workspacePayload }),
      ));
    }
    return writes;
  }, { requireAtomic: Boolean(workspacePolicy || a2aTarget || options.receivedA2aAgentId || inboundId || directClaimId) || data.reply_required !== undefined });
  let admittedEventSeq: number | undefined;
  let repliedDeliveryIds: string[] | undefined;
  try {
    const results = await persist();
    if (publishWorkspaceEvent) admittedEventSeq = (results[results.length - 1] as { seq: number }[])[0].seq;
    if (replyLinkIndex >= 0) {
      repliedDeliveryIds = repliedByReplyLinkWrite(results[replyLinkIndex] as { id: string; repliedAt: Date | null }[]);
    }
  } catch (error) {
    if (options.expectedRecipientAgentId !== undefined && databaseConstraintKind(error) === 'address_changed') {
      throw recipientIdentityMismatch();
    }
    if (options.address !== undefined && databaseConstraintKind(error) === 'address_changed') {
      throw addressNotFound(options.address);
    }
    if (options.receivedA2aAgentId && databaseConstraintKind(error) === 'a2a_registration_changed') {
      throw codedError('Authenticated A2A registration changed before admission', 'a2a_registration_changed', 401);
    }
    if (inboundId) {
      const [winner] = await db.select().from(a2aInbound).where(eq(a2aInbound.id, inboundId));
      if (winner) {
        if (winner.fingerprint !== inboundFingerprint) throw codedError('Idempotency-Key was reused with a different request payload', 'idempotency_key_reused', 409);
        return sendDm(db, workspaceId, fromAgentId, data, options);
      }
    }
    if (directClaimId) {
      const [winner] = await db.select().from(directDmIdempotency).where(eq(directDmIdempotency.id, directClaimId));
      if (winner) {
        if (winner.fingerprint !== directFingerprint) {
          throw codedError('Idempotency-Key was reused with a different request payload', 'idempotency_key_reused', 409);
        }
        return sendDm(db, workspaceId, fromAgentId, data, options);
      }
    }
    // Inspect the actual committed winner after the losing atomic batch rolls back.
    const [winner] = egressId ? await db.select().from(a2aEgress).where(eq(a2aEgress.id, egressId)) : [];
    if (!winner) throw error;
    if (
      winner.fingerprint !== fingerprint
      && winner.fingerprint !== legacyRequestEgressFingerprint
    ) {
      throw codedError('Idempotency-Key was reused with a different request payload', 'idempotency_key_reused', 409);
    }
    return sendDm(db, workspaceId, fromAgentId, data, options);
  }
  noteReplyGrants(db, workspaceId, messagingGate, fromAgentId, [toAgent.id], conv.id);
  const deliveryOutcomes: DeliveryOutcomeRecords = deliveryId
    ? await fetchDirectDeliveryOutcomes(db, { messageId, recipientAgentId: toAgent.id })
    : { deliveries: [], rejections: [] };
  const dmDelivery = deliveryOutcomes.deliveries[0] ?? null;
  // Same entry the outbox INSERT built in SQL from the same delivery row.
  const webhookData = {
    ...eventData,
    recipients: dmDelivery
      ? [{ agent_id: dmDelivery.agentId, agent_name: toAgent.name, delivery_id: dmDelivery.id, seq: dmDelivery.seq }]
      : [],
  };

  const result: SendDmResult = {
    ...publicResult,
    _delivery: dmDelivery,
    _delivery_rejections: deliveryOutcomes.rejections,
    ...(repliedDeliveryIds ? { _replied_delivery_ids: repliedDeliveryIds } : {}),
    ...(notificationsDurable ? { _notifications_durable: true } : {}),
  };
  if (publishWorkspaceEvent) {
    // Local fast paths run independently of transport. A crash here still leaves
    // any needed webhook outbox, workspace cursor log and queued delivery recoverable.
    options.afterAdmission?.(result, {
      seq: admittedEventSeq!, payload: workspacePayload, data: eventData, webhookData,
      ...(persistWebhookOutbox ? { outboxId: messageId } : {}),
    });
  }
  if (egressId) await dispatchA2aEgress(db, egressId);
  if (directClaimId) {
    // Compute this after transport work so a slow A2A dispatch cannot refill KV
    // beyond the authoritative claim's absolute 24-hour lifetime.
    result._idempotency_ttl_seconds = Math.max(0, Math.floor(
      (createdAt.getTime() + DIRECT_DM_IDEMPOTENCY_TTL_MS - Date.now()) / 1000,
    ));
  }
  return result;
}

export async function listConversations(
  db: Db,
  workspaceId: string,
  agentId: string,
  opts: { limit?: number } = {},
) {
  // Conversation ids are deterministic hashes, while created_at only has
  // second precision. SQLite's insertion rowid supplies the chronological
  // tiebreaker for conversations created within the same second.
  const insertionOrder = sqlx.rowid(db, dmConversations);
  const conversationQuery = db
    .select({
      id: dmConversations.id,
      dmType: dmConversations.dmType,
      name: dmConversations.name,
      channelId: dmConversations.channelId,
      createdAt: dmConversations.createdAt,
    })
    .from(dmConversations)
    .innerJoin(dmParticipants, eq(dmParticipants.conversationId, dmConversations.id))
    .where(
      and(
        eq(dmConversations.workspaceId, workspaceId),
        eq(dmParticipants.agentId, agentId),
        isNull(dmParticipants.leftAt),
      ),
    )
    .orderBy(
      desc(dmConversations.createdAt),
      desc(insertionOrder),
    );
  const conversationRows = opts.limit === undefined
    ? await conversationQuery
    : await conversationQuery.limit(opts.limit);

  if (conversationRows.length === 0) {
    return [];
  }

  const conversationIds = conversationRows.map((row) => row.id);
  const channelIds = conversationRows.map((row) => row.channelId);

  const participantRows = await queryInChunks(conversationIds, (ids) => db
    .select({
      conversationId: dmParticipants.conversationId,
      agentId: dmParticipants.agentId,
      agentName: agents.name,
    })
    .from(dmParticipants)
    .innerJoin(agents, eq(dmParticipants.agentId, agents.id))
    .where(inArray(dmParticipants.conversationId, ids)));

  const counts = await queryInChunks(channelIds, (ids) => db
    .select({ channelId: messages.channelId, count: sql<number>`count(*)` })
    .from(messages)
    .where(inArray(messages.channelId, ids))
    .groupBy(messages.channelId));

  // Newest by numeric snowflake order (length, then text): one
  // idx_messages_channel_length_id seek per conversation.
  const latestMessageIds = await queryInChunks(conversationIds, (ids) => db
    .select({
      lastId: sql<string | null>`(
        SELECT m.id FROM messages m WHERE m.channel_id = dm_conversations.channel_id
        ORDER BY length(m.id) DESC, ${sqlx.binaryText(db, sql`m.id`)} DESC LIMIT 1
      )`,
    })
    .from(dmConversations)
    .where(inArray(dmConversations.id, ids)));

  const lastIds = latestMessageIds.flatMap((row) => row.lastId ?? []);
  const lastMessages = await queryInChunks(lastIds, (ids) => db
    .select({
      id: messages.id,
      channelId: messages.channelId,
      agentId: messages.agentId,
      body: messages.body,
      threadId: messages.threadId,
      replyToMessageId: messages.replyToMessageId,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(inArray(messages.id, ids)));

  const participantsByConversation = new Map<string, Array<{ agent_id: string; agent_name: string }>>();
  for (const row of participantRows) {
    const list = participantsByConversation.get(row.conversationId) || [];
    list.push({ agent_id: row.agentId, agent_name: row.agentName });
    participantsByConversation.set(row.conversationId, list);
  }

  const countByChannel = new Map<string, number>(
    counts.map((row) => [row.channelId, row.count]),
  );

  const lastMessageByChannel = new Map<string, typeof lastMessages[number]>(
    lastMessages.map((row) => [row.channelId, row]),
  );

  return conversationRows.map((conv) => {
    const lastMessage = lastMessageByChannel.get(conv.channelId);
    return {
      id: conv.id,
      type: conv.dmType,
      name: conv.name,
      participants: participantsByConversation.get(conv.id) || [],
      last_message: lastMessage
        ? {
          id: lastMessage.id,
          text: lastMessage.body,
          agent_id: lastMessage.agentId,
          thread_id: lastMessage.threadId,
          reply_to_message_id: lastMessage.replyToMessageId,
          created_at: lastMessage.createdAt.toISOString(),
        }
        : null,
      unread_count: countByChannel.get(conv.channelId) ?? 0,
      created_at: conv.createdAt.toISOString(),
    };
  });
}

/** The conversation, provided `agentId` currently takes part in it. */
async function requireDmParticipation(db: Db, workspaceId: string, conversationId: string, agentId: string) {
  // Verify agent is a participant
  const [participant] = await db
    .select()
    .from(dmParticipants)
    .where(
      and(
        eq(dmParticipants.conversationId, conversationId),
        eq(dmParticipants.agentId, agentId),
        isNull(dmParticipants.leftAt),
      ),
    );

  if (!participant) {
    throw codedError('Not a participant in this conversation', 'forbidden', 403);
  }

  // Get the conversation to find the channel
  const [conv] = await db
    .select()
    .from(dmConversations)
    .where(
      and(
        eq(dmConversations.id, conversationId),
        eq(dmConversations.workspaceId, workspaceId),
      ),
    );

  if (!conv) {
    throw codedError('Conversation not found', 'not_found', 404);
  }

  return conv;
}

export async function getDmMessages(
  db: Db,
  workspaceId: string,
  conversationId: string,
  agentId: string,
  opts: { limit?: number; before?: string; after?: string } = {},
): Promise<DmMessage[]> {
  const limit = Math.min(Math.max(opts.limit || 50, 1), 100);

  const conv = await requireDmParticipation(db, workspaceId, conversationId, agentId);

  // Snowflake ids are variable-width decimal TEXT: page numerically over
  // idx_messages_channel_length_id (channel_id, length(id), id).
  const rows = await newestSnowflakePage(db, messages.id, { ...opts, limit }, (cursor, orderBy, pageLimit) =>
    db
      .select({
        id: messages.id,
        agentId: messages.agentId,
        agentName: agents.name,
        body: messages.body,
        metadata: messages.metadata,
        threadId: messages.threadId,
        replyToMessageId: messages.replyToMessageId,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .innerJoin(agents, eq(messages.agentId, agents.id))
      .where(and(eq(messages.channelId, conv.channelId), cursor))
      .orderBy(orderBy)
      .limit(pageLimit));

  const pageIds = rows.map((r) => r.id);
  const [attachmentMap, threadStats] = await Promise.all([
    fetchAttachmentsBatch(db, workspaceId, pageIds),
    // Only top-level messages can be thread roots.
    fetchThreadReplyStats(db, workspaceId, conv.channelId, rows.filter((r) => !r.threadId).map((r) => r.id), agentId),
  ]);

  return rows.map((r) => ({
    id: r.id,
    agent_id: r.agentId,
    agent_name: r.agentName,
    ...senderFields(r.metadata),
    text: r.body,
    injection_mode: r.metadata?.injection_mode as 'wait' | 'steer' | undefined,
    metadata: publicMessageMetadata(r.metadata),
    attachments: attachmentMap.get(r.id) || [],
    reply_to_message_id: r.replyToMessageId,
    thread_id: r.threadId,
    reply_count: threadStats.get(r.id)?.replyCount ?? 0,
    last_reply_at: threadStats.get(r.id)?.lastReplyAt ?? null,
    ...threadUnreadFields(threadStats.get(r.id)),
    created_at: r.createdAt.toISOString(),
  }));
}

/**
 * Move `agentId`'s cursor in one DM thread forward to `messageId`, a reply in
 * it. An older or repeated id changes nothing. Only this cursor moves: no read
 * receipt, delivery acknowledgement or conversation cursor, and no event.
 */
export async function markDmThreadRead(
  db: Db,
  workspaceId: string,
  conversationId: string,
  threadId: string,
  agentId: string,
  messageId: string,
): Promise<DmThreadReadState> {
  const conv = await requireDmParticipation(db, workspaceId, conversationId, agentId);

  const rows = await db
    .select({ id: messages.id, threadId: messages.threadId })
    .from(messages)
    .where(and(
      inArray(messages.id, [threadId, messageId]),
      eq(messages.workspaceId, workspaceId),
      eq(messages.channelId, conv.channelId),
    ));
  const root = rows.find((row) => row.id === threadId);
  // Only a top-level message is a thread root.
  if (!root || root.threadId) {
    throw codedError('Thread not found', 'thread_not_found', 404);
  }
  if (rows.find((row) => row.id === messageId)?.threadId !== threadId) {
    throw codedError('"message_id" must be a reply in this thread', 'message_not_in_thread', 400);
  }

  const updatedAt = new Date();
  await db
    .insert(dmThreadReads)
    .values({ threadId, agentId, lastReadId: messageId, updatedAt })
    .onConflictDoUpdate({
      target: [dmThreadReads.threadId, dmThreadReads.agentId],
      set: { lastReadId: messageId, updatedAt },
      setWhere: sql`${sqlx.castNumeric(db, dmThreadReads.lastReadId)} < ${sqlx.castNumeric(db, sql`${messageId}`)}`,
    });

  const stats = (await fetchThreadReplyStats(db, workspaceId, conv.channelId, [threadId], agentId)).get(threadId);
  return {
    conversation_id: conversationId,
    thread_id: threadId,
    reply_count: stats?.replyCount ?? 0,
    last_reply_at: stats?.lastReplyAt ?? null,
    ...threadUnreadFields(stats),
  };
}
