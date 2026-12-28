import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env.js';
import { isWorkspaceExpired } from '../auth/workspaceExpiry.js';
import { agentNodeBindings, agents, channelMembers, channels, dmParticipants, nodes, senderIncarnations } from '../db/tables.js';
import { sendDm } from '../engine/dm.js';
import { activeAgentNameConflictFilter, buildDeadLetterReleasedAgentDeliveriesWrite, deleteAgent } from '../engine/agent.js';
import { invalidateChannelCache } from '../engine/cache.js';
import { buildDmReceivedEventData } from '../engine/deliveryWire.js';
import { resolveMailboxConfig } from '../engine/mailboxConfig.js';
import { APPROVAL_NOTICE_AGENT_NAME, APPROVAL_NOTICE_ORIGIN, PRIVATE_NOTICE_AGENT_NAME, PRIVATE_NOTICE_ORIGIN } from '../engine/messageMetadata.js';
import { directNodeIdForAgent } from '../engine/node.js';
import { invalidateDirectPresence } from '../engine/nodeLiveness.js';
import { runAtomicWrites } from '../ports/database.js';
import { generateId } from '../engine/snowflake.js';
import { getWorkspaceExpiry } from '../engine/workspace.js';
import { resolveWorkspaceDeliveryPolicyFor } from '../engine/workspaceDeliveryPolicy.js';
import { authorizeNoticeSender } from '../config/noticeSenders.js';
import { sha256Hex } from '../lib/crypto.js';
import { queryInChunks } from '../lib/queryChunks.js';
import { codedError, errorResponse } from '../lib/httpError.js';
import { jsonCreated, jsonError, jsonMalformedBody } from '../lib/httpResponse.js';
import { runInBackground } from './background.js';
import { routeDeliveryOutcomes } from './deliveryRouting.js';
import { rateLimitWindow, RATE_LIMIT_WINDOW_MS, rateLimitWindowResetAt, setRetryContract } from '../lib/throttle.js';

export const LEGACY_APPROVAL_SENDER = {
  name: APPROVAL_NOTICE_AGENT_NAME, purpose: APPROVAL_NOTICE_ORIGIN, persona: 'Agent Relay approval notices',
} as const;
const PRIVATE_SENDER = {
  name: PRIVATE_NOTICE_AGENT_NAME, purpose: PRIVATE_NOTICE_ORIGIN, persona: 'Private workspace notices',
} as const;
// Human-created agents can have type system and arbitrary public metadata.
// A normal token digest is hexadecimal and cannot contain this prefix.
const PRIVATE_SENDER_MARKER = 'unissued:private-notice:';

type NoticeIdentity = typeof LEGACY_APPROVAL_SENDER | typeof PRIVATE_SENDER;

type NoticeNodeConnections = Pick<AppEnv['Variables']['engine']['nodeConnections'], 'disconnectNode'>;

async function noticeSender(db: AppEnv['Variables']['db'], nodeConnections: NoticeNodeConnections, workspaceId: string, identity: NoticeIdentity) {
  const state = await readNoticeSender(db, workspaceId, identity);
  // Only the historical approval sender needs the original reclamation protocol.
  if (identity === PRIVATE_SENDER) return state.sender.id;
  return reclaimNoticeSender(db, nodeConnections, workspaceId, state, identity);
}

type NoticeSenderSnapshot = Awaited<ReturnType<typeof readNoticeSender>>;

/** Read, or provision, every row holding the notice sender name. Exported for tests. */
export async function readNoticeSender(db: AppEnv['Variables']['db'], workspaceId: string, identity: NoticeIdentity = LEGACY_APPROVAL_SENDER) {
  // Match every active spelling, including a pre-0089 duplicate whose
  // canonical_name stayed null. Prefer the row that already has the exact name.
  const read = () => db.select({
    id: agents.id, name: agents.name, type: agents.type, metadata: agents.metadata, tokenHash: agents.tokenHash,
  }).from(agents).where(activeAgentNameConflictFilter(db, workspaceId, identity.name));
  let rows = await read();
  if (!rows.length) {
    // No credential with this hash is issued. Only the engine uses this identity.
    await db.insert(agents).values({
      id: generateId(), workspaceId, name: identity.name, canonicalName: identity.name,
      type: 'system', status: 'offline',
      tokenHash: identity === PRIVATE_SENDER
        ? PRIVATE_SENDER_MARKER + crypto.randomUUID()
        : await sha256Hex(crypto.randomUUID()),
      persona: identity.persona,
      metadata: { system: true, purpose: identity.purpose },
    }).onConflictDoNothing();
    rows = await read();
  }
  const sender = rows.find((row) => row.name === identity.name) ?? rows[0];
  // A newly reserved generic name must never displace a preexisting account.
  if (identity === PRIVATE_SENDER) {
    if (!sender || rows.length !== 1 || sender.name !== identity.name ||
        sender.type !== 'system' || !sender.tokenHash.startsWith(PRIVATE_SENDER_MARKER) ||
        sender.metadata?.system !== true || sender.metadata.purpose !== identity.purpose) {
      throw codedError('Private notice sender is unavailable', 'private_notice_unavailable', 503);
    }
  } else if (!sender) {
    throw codedError('Approval notice sender is unavailable', 'approval_notice_unavailable', 503);
  }
  return { rows, sender };
}

/**
 * Reclaim the sender from a snapshot that may already be stale. Exported for
 * tests, so a concurrent reclaim can run between the read and this step.
 */
export async function reclaimNoticeSender(
  db: AppEnv['Variables']['db'], nodeConnections: NoticeNodeConnections, workspaceId: string,
  { rows, sender }: NoticeSenderSnapshot, identity: NoticeIdentity = LEGACY_APPROVAL_SENDER,
) {
  // Free the exact name before renaming the chosen row onto it. Release each
  // extra spelling through the agent-removal path. That path also drops its
  // channels, DMs and node binding, and dead-letters its pending deliveries.
  // The release trigger retires its incarnations in the same statement.
  // Close the socket first: once the row is released, a later notice no longer
  // finds it, so a close after the release would never be retried.
  for (const row of rows) {
    if (row.id === sender.id) continue;
    await nodeConnections.disconnectNode(workspaceId, directNodeIdForAgent(row.id));
    await deleteAgent(db, workspaceId, row.name);
  }
  // A pre-reservation row being reclaimed also loses its DMs and its queued
  // deliveries. An engine-owned sender keeps its DMs, because it is a
  // participant in every notice conversation it has sent. Clearing them on
  // every notice, or on a replayed retry that never rejoins, would leave
  // recipients seeing earlier notices as from 'unknown'.
  // Both writes are guarded on the token hash this request read. Every reclaim
  // rotates it, so a concurrent request that already reclaimed the row turns
  // them into no-ops.
  const engineOwned = sender.type === 'system' && sender.metadata?.purpose === identity.purpose;
  const now = new Date();
  const unchanged = sql`EXISTS (SELECT 1 FROM ${agents} WHERE ${agents.id} = ${sender.id} AND ${agents.tokenHash} = ${sender.tokenHash})`;
  const reclaimedTokenHash = await sha256Hex(crypto.randomUUID());
  const results = await runAtomicWrites(db, (writeDb) => [
    writeDb.delete(channelMembers).where(eq(channelMembers.agentId, sender.id))
      .returning({ channelId: channelMembers.channelId }),
    ...(engineOwned ? [] : [
      writeDb.delete(dmParticipants).where(and(eq(dmParticipants.agentId, sender.id), unchanged)),
      buildDeadLetterReleasedAgentDeliveriesWrite(writeDb, workspaceId, sender.id, now, unchanged),
    ]),
    writeDb.update(agents).set({
      name: identity.name,
      canonicalName: identity.name,
      handle: `@${identity.name}`,
      type: 'system',
      tokenHash: reclaimedTokenHash,
      previousTokenHash: null,
      previousTokenExpiresAt: null,
      locationType: 'self_connected',
      locationNodeId: null,
      metadata: { system: true, purpose: identity.purpose },
    }).where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, sender.id))),
    writeDb.delete(agentNodeBindings).where(eq(agentNodeBindings.agentId, sender.id)),
    writeDb.delete(nodes).where(eq(nodes.id, directNodeIdForAgent(sender.id))),
    writeDb.update(senderIncarnations).set({
      retiredAt: now,
      fence: sql`${senderIncarnations.fence} + 1`,
    }).where(and(
      eq(senderIncarnations.workspaceId, workspaceId),
      eq(senderIncarnations.agentId, sender.id),
      isNull(senderIncarnations.retiredAt),
    )),
  ], { requireAtomic: true });
  // The sender is matched on every notice, so a failed close here is retried.
  await nodeConnections.disconnectNode(workspaceId, directNodeIdForAgent(sender.id));
  await invalidateDirectPresence(db, workspaceId, rows.map((row) => row.id));
  // Channel details are cached with their member list, so drop the cache
  // entry for every channel the sender just left.
  const left = results[0] as Array<{ channelId: string }>;
  if (left.length) {
    const rooms = await queryInChunks(left.map((row) => row.channelId), (ids) => db
      .select({ name: channels.name }).from(channels)
      .where(and(eq(channels.workspaceId, workspaceId), inArray(channels.id, ids))));
    await Promise.all(rooms.map((room) => invalidateChannelCache(workspaceId, room.name)));
  }
  return sender.id;
}

export async function deliverPrivateNotice(
  c: Context<AppEnv>, workspaceId: string,
  { sender, recipientId, key, text, idempotencyBody }: {
    sender: NoticeIdentity; recipientId: string; key: string; text: string; idempotencyBody?: Record<string, unknown>;
  },
) {
  const engine = c.get('engine');
  const db = c.get('db');
  const workspace = await getWorkspaceExpiry(db, workspaceId);
  if (!workspace || isWorkspaceExpired(workspace)) return jsonError(c, 'not_found', 'Workspace not found', 404);
  const senderId = await noticeSender(db, engine.nodeConnections, workspaceId, sender);
  const result = await sendDm(db, workspaceId, senderId, {
    to: recipientId,
    text, reply_required: false,
  }, {
    recipientAgentId: recipientId, idempotencyKey: key, skipA2aIntercept: true,
    systemNotice: sender === LEGACY_APPROVAL_SENDER ? true : 'private', idempotencyBody,
    mailbox: resolveMailboxConfig(engine.config, workspaceId),
    resolveWorkspaceDeliveryPolicy: () => resolveWorkspaceDeliveryPolicyFor(engine.config, { id: workspaceId }),
  });
  if (result._delivery && !result._idempotency_replayed) {
    const eventData = buildDmReceivedEventData(result, { fromName: sender.name });
    runInBackground(c, routeDeliveryOutcomes(c, [result._delivery], 'dm.received', eventData, { workspaceId }),
      'deliver private notice');
  }
  if (result._idempotency_replayed) c.header('Idempotency-Replayed', 'true');
  return jsonCreated(c, { message_id: result.id, delivery_id: result._delivery?.id ?? null });
}

const noticeBody = z.object({
  recipient_agent_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  text: z.string().min(1).max(2048).refine(value => value.trim() !== '' && !value.includes('\0')),
}).strict();

async function boundedBody(request: Request): Promise<string | null> {
  // Bound streamed data too. A content length is optional and not authoritative.
  const reader = request.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let body = '';
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return body + decoder.decode();
    size += value.byteLength;
    if (size > 16_384) {
      await reader.cancel();
      return null;
    }
    body += decoder.decode(value, { stream: true });
  }
}

/** Service credential only. Never accept a workspace key or admin token. */
export async function sendPrivateNotice(c: Context<AppEnv>, workspaceId: string) {
  try {
    const { config, rateLimiter } = c.get('engine');
    const senders = config.noticeSenders;
    if (!senders?.some(entry => entry.workspaceId === workspaceId) || (config.workspaceId !== undefined && config.workspaceId !== workspaceId)) {
      return jsonError(c, 'not_found', 'Route not found', 404);
    }
    const producer = await authorizeNoticeSender(senders, workspaceId, c.req.header('Authorization') ?? '');
    if (!producer) return jsonError(c, 'unauthorized', 'Invalid notice credential', 401);
    const now = Date.now();
    const { allowed } = await rateLimiter.check({
      bucketKey: `private-notice:${workspaceId}:${producer.producerId}:${rateLimitWindow(now)}`,
      limit: 600, windowMs: RATE_LIMIT_WINDOW_MS,
    });
    if (!allowed) {
      setRetryContract(c, rateLimitWindowResetAt(now), now);
      return jsonError(c, 'rate_limit_exceeded', 'Private notice rate limit exceeded', 429);
    }
    const key = c.req.header('Idempotency-Key');
    if (!key || !/^[!-~]{1,256}$/.test(key)) {
      return jsonError(c, 'invalid_idempotency_key', 'A stable Idempotency-Key is required', 400);
    }
    let body: unknown;
    try {
      const raw = await boundedBody(c.req.raw);
      if (raw === null) return jsonError(c, 'payload_too_large', 'Notice body exceeds 16 KiB', 413);
      body = JSON.parse(raw);
    } catch {
      return jsonMalformedBody(c);
    }
    const parsed = noticeBody.safeParse(body);
    if (!parsed.success) return jsonError(c, 'invalid_request', 'Invalid private notice', 400);
    return await deliverPrivateNotice(c, workspaceId, {
      sender: PRIVATE_SENDER, recipientId: parsed.data.recipient_agent_id, text: parsed.data.text,
      key: JSON.stringify([producer.producerId, key]),
    });
  } catch (error) {
    return errorResponse(c, error);
  }
}
