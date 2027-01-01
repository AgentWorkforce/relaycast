import { assertMayPostToChannel } from './messagingPolicy.js';
import { prepareAuthorityFanout } from './deliveryWrites.js';
import { eq, and } from 'drizzle-orm';
import type { getDb } from '../db/index.js';
import { webhooks, channels, messages, agents, workspaces, dmConversations } from '../db/tables.js';
import { conversationRef } from './conversationRef.js';
import { isWorkspaceExpired } from '../auth/workspaceExpiry.js';
import { sha256Hex } from '../lib/crypto.js';
import { codedError } from '../lib/httpError.js';
import { generateId } from './snowflake.js';
import { inboundWebhookMessageMetadata, sanitizeUserMessageMetadata, WEBHOOK_AGENT_NAME } from './messageMetadata.js';
import { runAtomicWrites, databaseConstraintKind, type AtomicWrite } from '../ports/database.js';
import { buildChannelDeliveryWrite, fetchChannelDeliveryOutcomes } from './deliveryWrites.js';
import { DEFAULT_MAILBOX_DEPTH_CAP, DEFAULT_MAILBOX_TTL_MS, DEFAULT_OFFLINE_FANOUT_EXCLUDE_MS, type MailboxConfig } from './mailboxConfig.js';
import type { WorkspaceDeliveryPolicy } from './workspaceDeliveryPolicy.js';
import { buildMessageSessionWrite, requireSessionRefFromMetadata } from './sessionMessages.js';
import { issueCredential } from '../auth/credentials.js';
import { upgradedLegacyCredential } from './credentialUpgrade.js';

type Db = ReturnType<typeof getDb>;

async function ensureWebhookAgent(db: Db, workspaceId: string): Promise<string> {
  const [existing] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.name, WEBHOOK_AGENT_NAME)));

  if (existing) return existing.id;

  const token = await issueCredential(db, 'agent', workspaceId);
  const tokenHash = await sha256Hex(token);
  const agentId = generateId();

  await db
    .insert(agents)
    .values({
      id: agentId,
      workspaceId,
      name: WEBHOOK_AGENT_NAME,
      type: 'system',
      tokenHash,
      status: 'offline',
      persona: 'System identity for inbound webhook messages',
      metadata: { system: true, purpose: 'inbound_webhook' },
    })
    .onConflictDoNothing();

  const [created] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.name, WEBHOOK_AGENT_NAME)));

  if (!created) {
    throw codedError('Failed to provision inbound webhook agent identity', 'webhook_agent_provision_failed', 500);
  }

  return created.id;
}

export async function createWebhook(
  db: Db,
  workspaceId: string,
  channelId: string,
  data: { name?: string },
  createdBy?: string,
) {
  const id = `wh_${generateId()}`;
  const token = await issueCredential(db, 'webhook', workspaceId);
  const tokenHash = await sha256Hex(token);
  const postingAgentId = createdBy ?? await ensureWebhookAgent(db, workspaceId);

  const [webhook] = await db
    .insert(webhooks)
    .values({
      id,
      workspaceId,
      channelId,
      name: data.name ?? id,
      createdBy: postingAgentId,
      tokenHash,
    })
    .returning();

  // Get channel name for response
  const [channel] = await db
    .select({ name: channels.name })
    .from(channels)
    .where(eq(channels.id, channelId));

  return {
    webhook_id: webhook.id,
    name: webhook.name,
    channel: channel?.name || '',
    url: `/v1/hooks/${webhook.id}`,
    token,
    is_active: webhook.isActive,
    created_at: webhook.createdAt.toISOString(),
  };
}

export async function listWebhooks(db: Db, workspaceId: string) {
  const rows = await db
    .select({
      id: webhooks.id,
      name: webhooks.name,
      channelId: webhooks.channelId,
      channelName: channels.name,
      isActive: webhooks.isActive,
      createdBy: webhooks.createdBy,
      createdAt: webhooks.createdAt,
    })
    .from(webhooks)
    .innerJoin(channels, eq(webhooks.channelId, channels.id))
    .where(eq(webhooks.workspaceId, workspaceId));

  return rows.map((r) => ({
    id: r.id,
    workspace_id: workspaceId,
    name: r.name,
    channel_id: r.channelId,
    channel_name: r.channelName,
    created_by: r.createdBy,
    // Kept for clients using the original REST response shape.
    channel: r.channelName,
    url: `/v1/hooks/${r.id}`,
    is_active: r.isActive,
    created_at: r.createdAt.toISOString(),
  }));
}

export async function getWebhook(db: Db, workspaceId: string, webhookId: string) {
  const [row] = await db
    .select({
      id: webhooks.id,
      name: webhooks.name,
      channelId: webhooks.channelId,
      channelName: channels.name,
      isActive: webhooks.isActive,
      createdBy: webhooks.createdBy,
      createdAt: webhooks.createdAt,
    })
    .from(webhooks)
    .innerJoin(channels, eq(webhooks.channelId, channels.id))
    .where(and(eq(webhooks.id, webhookId), eq(webhooks.workspaceId, workspaceId)));

  if (!row) return null;

  return {
    id: row.id,
    name: row.name,
    channel: row.channelName,
    url: `/v1/hooks/${row.id}`,
    is_active: row.isActive,
    created_at: row.createdAt.toISOString(),
  };
}

export async function deleteWebhook(db: Db, workspaceId: string, webhookId: string) {
  const result = await db
    .delete(webhooks)
    .where(and(eq(webhooks.id, webhookId), eq(webhooks.workspaceId, workspaceId)))
    .returning();

  return result.length > 0;
}

function rethrowMailboxError(error: unknown): never {
  const kind = databaseConstraintKind(error);
  if (kind === 'mailbox_capacity') {
    throw codedError('A recipient mailbox is full; retry this event after capacity becomes available', 'mailbox_full', 503);
  }
  throw error;
}

/** Longest raw webhook JSON rendered into message text, in UTF-16 code units. */
export const RAW_WEBHOOK_EVENT_TEXT_LIMIT = 16_000;
const RAW_WEBHOOK_EVENT_TRUNCATED_SUFFIX = '… [truncated]';

/** Render a raw third-party webhook body as JSON text, capped at RAW_WEBHOOK_EVENT_TEXT_LIMIT. */
export function renderRawWebhookEvent(event: Record<string, unknown>): string {
  const json = JSON.stringify(event);
  if (json.length <= RAW_WEBHOOK_EVENT_TEXT_LIMIT) return json;
  let end = RAW_WEBHOOK_EVENT_TEXT_LIMIT - RAW_WEBHOOK_EVENT_TRUNCATED_SUFFIX.length;
  // Do not split a surrogate pair.
  const last = json.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${json.slice(0, end)}${RAW_WEBHOOK_EVENT_TRUNCATED_SUFFIX}`;
}

export async function triggerWebhook(
  db: Db,
  webhookId: string,
  token: string | null,
  data: {
    text?: string;
    source?: string;
    author?: string;
    payload?: Record<string, unknown>;
    /**
     * A third-party JSON body posted as-is (no webhook envelope fields). It is
     * rendered into the message text only; its fields are never read as
     * message metadata, session_ref or delivery control flags.
     */
    rawEvent?: Record<string, unknown>;
  },
  options: {
    mailbox?: MailboxConfig | ((workspaceId: string) => MailboxConfig);
    workspaceDeliveryPolicy?: WorkspaceDeliveryPolicy | ((workspaceId: string) => WorkspaceDeliveryPolicy | undefined | Promise<WorkspaceDeliveryPolicy | undefined>);
  } = {},
) {
  // Look up webhook
  const [webhook] = await db
    .select()
    .from(webhooks)
    .where(and(eq(webhooks.id, webhookId), eq(webhooks.isActive, true)));

  if (!webhook) return null;
  // A hook dies with its workspace's credentials: once the workspace is past
  // its expiry (including a deleted workspace still being drained), behave as
  // if the hook were gone rather than accept messages into it.
  const [workspace] = await db
    .select({ expiresAt: workspaces.expiresAt })
    .from(workspaces)
    .where(eq(workspaces.id, webhook.workspaceId));
  if (!workspace || isWorkspaceExpired(workspace)) return null;
  if (webhook.tokenHash) {
    if (!token) {
      throw codedError('Webhook bearer token required', 'webhook_token_required', 401);
    }
    const tokenHash = await sha256Hex(token);
    // An upgraded legacy token works during its grace (`POST /v1/credentials/upgrade`).
    if (tokenHash !== webhook.tokenHash
      && (await upgradedLegacyCredential(db, 'webhook', tokenHash))?.principalId !== webhook.id) {
      throw codedError('Invalid webhook bearer token', 'webhook_token_invalid', 401);
    }
  }

  // Build message text from payload or text
  const text =
    data.text ||
    (data.payload
      ? `Webhook ${webhook.name}: ${JSON.stringify(data.payload)}`
      : data.rawEvent
        ? `Webhook ${webhook.name}: ${renderRawWebhookEvent(data.rawEvent)}`
        : `Webhook event from ${data.source || 'external'}`);
  const author = data.author || data.source || webhook.name;

  // Webhook must have a creator agent to post messages
  if (!webhook.createdBy) {
    throw codedError('Webhook has no associated agent and cannot post messages', 'webhook_no_agent', 422);
  }
  const postingAgentId = webhook.createdBy;
  // Messaging policy: a hook bound to a DM-backed channel posts into that
  // conversation; a denial is the 404 of a missing hook.
  await assertMayPostToChannel(db, webhook.workspaceId, webhook.channelId, postingAgentId, {
    surface: 'webhook.dm_post',
    notFound: () => codedError('Webhook not found or inactive', 'webhook_not_found', 404),
  });

  // Create message in the bound channel using the webhook creator's identity
  const messageId = generateId();
  const metadata = {
    ...inboundWebhookMessageMetadata({
      webhookId: webhook.id,
      webhookName: webhook.name,
      source: data.source ?? null,
      author,
    }),
    ...sanitizeUserMessageMetadata(data.payload),
  };
  // Legacy tokenless hooks accept arbitrary public payloads. Preserve their
  // metadata, but do not let an unauthenticated session_ref allocate a durable
  // replay-ledger row. Token-protected hooks may opt into replay correlation.
  const sessionRef = webhook.tokenHash ? requireSessionRefFromMetadata(metadata) : null;
  const createdAt = new Date();
  const mailbox = typeof options.mailbox === 'function' ? options.mailbox(webhook.workspaceId) : options.mailbox ?? {
    ttlMs: DEFAULT_MAILBOX_TTL_MS, depthCap: DEFAULT_MAILBOX_DEPTH_CAP, offlineExcludeMs: DEFAULT_OFFLINE_FANOUT_EXCLUDE_MS,
  };
  const workspacePolicy = typeof options.workspaceDeliveryPolicy === 'function'
    ? await options.workspaceDeliveryPolicy(webhook.workspaceId)
    : options.workspaceDeliveryPolicy;
  const authorityLeases = await prepareAuthorityFanout(db, webhook.workspaceId, { channelId: webhook.channelId });
  const results = await runAtomicWrites(db, (writeDb) => {
    const writes: AtomicWrite[] = [
      writeDb
        .insert(messages)
        .values({
          id: messageId,
          workspaceId: webhook.workspaceId,
          channelId: webhook.channelId,
          agentId: postingAgentId,
          body: text,
          metadata,
          sessionRef,
          createdAt,
        })
        .returning(),
    ];
    const sessionWrite = buildMessageSessionWrite(
      writeDb,
      webhook.workspaceId,
      sessionRef,
      createdAt,
    );
    if (sessionWrite) writes.push(sessionWrite);
    writes.push(buildChannelDeliveryWrite(writeDb, {
      workspaceId: webhook.workspaceId, messageId, channelId: webhook.channelId,
      senderAgentId: postingAgentId, mode: 'immediate',
      ttlMs: mailbox.ttlMs, depthCap: mailbox.depthCap, offlineExcludeMs: mailbox.offlineExcludeMs,
        authorityLeases, rejectOnOverflow: true,
      workspacePolicy,
    }));
    return writes;
  }, { requireAtomic: true }).catch(rethrowMailboxError);
  const [message] = results[0] as (typeof messages.$inferSelect)[];

  // Get channel name, and where the message lives for its `message.created`.
  const [channel] = await db
    .select({ name: channels.name, channelType: channels.channelType, conversationId: dmConversations.id, dmType: dmConversations.dmType })
    .from(channels)
    .leftJoin(dmConversations, eq(dmConversations.channelId, channels.id))
    .where(eq(channels.id, webhook.channelId));

  const outcomes = await fetchChannelDeliveryOutcomes(db, {
    messageId, channelId: webhook.channelId, senderAgentId: postingAgentId,
    offlineExcludeMs: mailbox.offlineExcludeMs,
        authorityLeases,
  });
  return {
    _deliveries: outcomes.deliveries,
    _delivery_rejections: outcomes.rejections,
    /** Whether the bearer token authenticated the call (the webhook requires one). */
    _token_verified: webhook.tokenHash !== null,
    /** For the `message.created` event only; the webhook response does not carry it. */
    _conversation: channel ? conversationRef({ ...channel, channelId: webhook.channelId }) : undefined,
    message_id: message.id,
    agent_id: message.agentId,
    webhook_id: webhook.id,
    workspace_id: webhook.workspaceId,
    channel_id: webhook.channelId,
    channel: channel?.name || '',
    text: message.body,
    source: data.source || null,
    author,
    created_at: message.createdAt.toISOString(),
    metadata: sanitizeUserMessageMetadata(data.payload),
  };
}

export async function triggerIntegrationMessage(
  db: Db,
  workspaceId: string,
  channelId: string,
  data: {
    text: string;
    source: string;
    author: string;
    payload?: Record<string, unknown>;
    webhookId?: string;
    webhookName?: string;
    mode?: 'wait' | 'steer';
  },
  options: { mailbox?: MailboxConfig; workspaceDeliveryPolicy?: WorkspaceDeliveryPolicy } = {},
) {
  const postingAgentId = await ensureWebhookAgent(db, workspaceId);
  // Messaging policy, as for a webhook: a denial is a missing channel.
  await assertMayPostToChannel(db, workspaceId, channelId, postingAgentId, {
    surface: 'integration.dm_post',
    notFound: () => codedError('Channel not found', 'channel_not_found', 404),
  });
  const messageId = generateId();
  const webhookId = data.webhookId ?? `relayfile:${data.source}`;
  const webhookName = data.webhookName ?? data.source;
  const metadata = {
    ...inboundWebhookMessageMetadata({
      webhookId,
      webhookName,
      source: data.source,
      author: data.author,
    }),
    ...sanitizeUserMessageMetadata(data.payload),
  };
  const sessionRef = requireSessionRefFromMetadata(metadata);
  const createdAt = new Date();

  const mailbox = options.mailbox ?? {
    ttlMs: DEFAULT_MAILBOX_TTL_MS,
    depthCap: DEFAULT_MAILBOX_DEPTH_CAP,
    offlineExcludeMs: DEFAULT_OFFLINE_FANOUT_EXCLUDE_MS,
  };

  // Insert the message AND compute channel deliveries in one atomic unit — the
  // delivery rows are what `routeDeliveryOutcomes` dispatches to node-connected
  // agents. A bare insert (the previous behavior) produced no deliveries, so
  // broker/node agents never received inbound integration messages.
  const authorityLeases = await prepareAuthorityFanout(db, workspaceId, { channelId });
  const results = await runAtomicWrites(db, (writeDb) => {
    const writes: AtomicWrite[] = [
      writeDb
        .insert(messages)
        .values({
          id: messageId,
          workspaceId,
          channelId,
          agentId: postingAgentId,
          body: data.text,
          metadata,
          sessionRef,
          createdAt,
        })
        .returning(),
    ];

    const sessionWrite = buildMessageSessionWrite(
      writeDb,
      workspaceId,
      sessionRef,
      createdAt,
    );
    if (sessionWrite) writes.push(sessionWrite);

    writes.push(
      buildChannelDeliveryWrite(writeDb, {
        workspaceId,
        messageId,
        channelId,
        senderAgentId: postingAgentId,
        mode: data.mode === 'steer' ? 'next-tool-call' : 'immediate',
        ttlMs: mailbox.ttlMs,
        depthCap: mailbox.depthCap,
        offlineExcludeMs: mailbox.offlineExcludeMs,
        authorityLeases,
        rejectOnOverflow: true,
        workspacePolicy: options.workspaceDeliveryPolicy,
      }),
    );

    return writes;
  }, { requireAtomic: true }).catch(rethrowMailboxError);
  const [message] = results[0] as (typeof messages.$inferSelect)[];

  const [channel] = await db
    .select({ name: channels.name, channelType: channels.channelType, conversationId: dmConversations.id, dmType: dmConversations.dmType })
    .from(channels)
    .leftJoin(dmConversations, eq(dmConversations.channelId, channels.id))
    .where(eq(channels.id, channelId));

  const outcomes = await fetchChannelDeliveryOutcomes(db, {
    messageId,
    channelId,
    senderAgentId: postingAgentId,
    offlineExcludeMs: mailbox.offlineExcludeMs,
        authorityLeases,
  });

  return {
    message_id: message.id,
    workspace_id: workspaceId,
    channel_id: channelId,
    channel: channel?.name || '',
    text: message.body,
    source: data.source,
    author: data.author,
    created_at: message.createdAt.toISOString(),
    metadata: sanitizeUserMessageMetadata(data.payload),
    _deliveries: outcomes.deliveries,
    _delivery_rejections: outcomes.rejections,
    _conversation: channel ? conversationRef({ ...channel, channelId }) : undefined,
  };
}
