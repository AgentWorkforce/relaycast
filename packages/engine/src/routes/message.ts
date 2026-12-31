import { codedError } from '../lib/httpError.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { agents } from '../db/tables.js';
import type { AppEnv } from '../env.js';
import { requireSender, requireWorkspaceKey, requireWorkspaceRead } from '../middleware/auth.js';
import { hideDmChannelFromOutsiders, hideDmMessageFromOutsiders } from '../middleware/dmAccess.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { admitMessage, assertMessageAdmitted } from '../middleware/admission.js';
import { jsonIdempotentOk, parseIdempotencyKey, runIdempotent } from '../middleware/idempotency.js';
import * as messageEngine from '../engine/message.js';
import * as channelEngine from '../engine/channel.js';
import { agentDmAccessForChannelName } from '../engine/dmAccess.js';
import * as triggerEngine from '../engine/trigger.js';
import { resolveMailboxConfig } from '../engine/mailboxConfig.js';
import { resolveWorkspaceDeliveryPolicyFor } from '../engine/workspaceDeliveryPolicy.js';
import { publishWorkspaceEvent } from './fanout.js';
import { notifyDeliveryRejections, routeDeliveryOutcomes } from './deliveryRouting.js';
import { buildMessageCreatedEventData, SENT_DELIVERIES_RESPONSE_MAX, sentDeliveriesResponseFields } from '../engine/deliveryWire.js';
import { awaitSentDeliveries, resolveSendWaitMs, sendWaitMsSchema } from './sendWait.js';
import {
  getChannelObserverResource,
  getMessageObserverResource,
  getObserverTokenFromContext,
  observerAllowsChannel,
  observerAllowsMessageResource,
  observerAllowsMessage,
} from '../engine/observerToken.js';
import { runInBackground } from './background.js';
import { canonicalJson, isEngineOwnedSender } from '../engine/messageMetadata.js';
import { sha256Hex } from '../lib/crypto.js';
import { parsePrivateEvidence } from '../engine/privateEvidence.js';
import { INVALID_OWNER_APPROVAL, parseOwnerApproval } from '../engine/ownerApproval.js';
import { sendWebhookEvent } from './webhookOutbox.js';
import { emitServerEvent, type TelemetryActor } from '../lib/serverTelemetry.js';
import { errorResponse } from '../lib/httpError.js';
import {
  jsonError,
  jsonNotFound,
  jsonOk,
  parseJsonBody,
  parseQueryParams,
} from '../lib/httpResponse.js';
import { parsePaginationQuery, positiveIntQueryParam } from '../lib/httpQuery.js';
import { directNodeIdForAgent, IMPLICIT_DIRECT_NODE_ID_PREFIX } from '../engine/node.js';
import {
  getMessagesBySessionRef,
  SessionRefSchema,
  SESSION_MESSAGE_MAX_LIMIT,
} from '../engine/sessionMessages.js';

export const messageRoutes = new Hono<AppEnv>();

const postMessageSchema = z.object({
  text: z.string().min(1),
  /** Explicit authenticated sender intent; omission remains unknown. */
  reply_required: z.boolean().optional(),
  blocks: z.array(z.unknown()).nullable().optional(),
  attachments: z.array(z.string()).optional(),
  data: z.record(z.string(), z.unknown()).nullable().optional(),
  content_type: z.string().optional(),
  mode: z.enum(['wait', 'steer']).default('wait'),
  // Node-token posts attribute the message to `from` — an agent name resolved
  // strictly within the node token's workspace. Agent-token posts must omit it.
  from: z.string().min(1).optional(),
  // Confirmation budget (ms, 0–2000): park for the recipients' acceptance.
  // Not part of the idempotency fingerprint: a retry may wait differently.
  wait_ms: sendWaitMsSchema.optional(),
  // Validated separately so a bad approval is `invalid_owner_approval`.
  owner_approval: z.unknown().optional(),
  private_evidence: z.unknown().optional(),
});

const sessionMessagesQuerySchema = z.object({
  limit: positiveIntQueryParam({ max: SESSION_MESSAGE_MAX_LIMIT }),
  after: z.string().regex(/^(0|[1-9]\d*)$/, 'after must be a message id').optional(),
});

type ValidationFailure = { error: { issues: Array<{ path: PropertyKey[] }> } };

function postMessageInvalidMessage(failure: ValidationFailure) {
  const field = failure.error.issues[0]?.path[0];
  if (field === 'text') return 'text is required';
  if (field === 'mode') return 'mode must be "wait" or "steer"';
  if (field === 'attachments') return 'attachments must be an array of strings';
  if (field === 'blocks') return 'blocks must be an array';
  if (field === 'data') return 'data must be an object';
  if (field === 'content_type') return 'content_type must be a string';
  if (field === 'wait_ms') return 'wait_ms must be an integer between 0 and 2000';
  return 'invalid message body';
}

// POST /v1/channels/:name/messages - post a message
for (const path of ['/channels/:name/messages', '/channels/:name/messages/with-evidence'] as const) messageRoutes.post(
  path,
  requireSender,
  rateLimit,
  admitMessage,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const agent = c.get('agent');
      const node = c.get('node');
      const parsed = await parseJsonBody(c, postMessageSchema, postMessageInvalidMessage);
      if (!parsed.ok) {
        return parsed.response;
      }
      const { text, blocks, attachments, data, content_type, mode, from, reply_required } = parsed.data;
      if (reply_required !== undefined && !agent) {
        return jsonError(c, 'reply_intent_not_allowed', 'Explicit reply intent requires an authenticated agent token', 403);
      }
      const wait = resolveSendWaitMs(c, parsed.data.wait_ms);
      if (!wait.ok) return wait.response;
      const evidence = parsePrivateEvidence(path.endsWith('/with-evidence'), parsed.data);
      if (!evidence.ok) {
        return jsonError(c, 'invalid_private_evidence', 'Use the with-evidence path and supply one valid private_evidence envelope without owner_approval', 400);
      }
      const private_evidence = evidence.value;
      const ownerApproval = parseOwnerApproval(parsed.data.owner_approval);
      if (!ownerApproval.ok) {
        return jsonError(c, INVALID_OWNER_APPROVAL, ownerApproval.message, 400);
      }
      const owner_approval = ownerApproval.value ?? undefined;

      const { key: idempotencyKey, error: idempotencyError } = parseIdempotencyKey(c.req.header('Idempotency-Key'));
      if (idempotencyError) {
        return jsonError(c, 'invalid_idempotency_key', idempotencyError, 400);
      }

      const channelName = c.req.param('name');

      // Resolve channel name to ID
      const channel = await channelEngine.getChannel(db, workspace.id, channelName);
      if (!channel) {
        return jsonNotFound(c, 'channel_not_found', `Channel "${channelName}" not found`);
      }

      // Resolve the sender. An agent token posts as itself; a node token posts
      // as `from`, an agent resolved strictly within the node's workspace (so a
      // node credential can never attribute a message to another workspace).
      let sender: TelemetryActor;
      if (agent) {
        if (from !== undefined) {
          return jsonError(c, 'from_not_allowed', '"from" is only valid with a node token', 400);
        }
        sender = agent;
      } else if (node) {
        if (!from) {
          return jsonError(c, 'from_required', 'A node token must set "from" (an agent name in the node workspace)', 400);
        }
        const [fromAgent] = await db
          .select({
            id: agents.id, name: agents.name, type: agents.type,
            locationNodeId: agents.locationNodeId, tokenHash: agents.tokenHash,
          })
          .from(agents)
          .where(and(eq(agents.workspaceId, workspace.id), eq(agents.name, from)));
        if (!fromAgent) {
          return jsonNotFound(c, 'agent_not_found', `Agent "${from}" not found in this workspace`);
        }
        if (isEngineOwnedSender(fromAgent)) {
          return jsonError(c, 'from_not_allowed', 'A node cannot post as an engine-owned sender', 403);
        }
        // A direct node is one agent's own delivery host: an implicit direct
        // node posts only as the agent whose id it names, and an explicit
        // direct node posts only as the agent located on it. Broker nodes host
        // many agents and keep `from` as before.
        const isOwnDirectAgent = node.id.startsWith(IMPLICIT_DIRECT_NODE_ID_PREFIX)
          ? node.id === directNodeIdForAgent(fromAgent.id)
          : fromAgent.locationNodeId === node.id;
        if (node.role === 'direct' && !isOwnDirectAgent) {
          return jsonError(c, 'from_not_allowed', 'A direct node may post only as its own agent', 403);
        }
        // The by-message proof names this agent as the sender, and Cloud trusts
        // that id for the delegation check. A node may attach an approval only
        // for an agent it hosts, never for any agent name in the workspace.
        if (private_evidence && fromAgent.locationNodeId !== node.id) {
          return jsonError(c, 'private_evidence_not_allowed', 'A node can attach evidence only for a locally hosted sender', 403);
        }
        if (owner_approval && fromAgent.locationNodeId !== node.id) {
          return jsonError(c, 'owner_approval_not_allowed',
            'A node token may attach owner_approval only for an agent hosted on that node', 403);
        }
        const { id, name, type } = fromAgent;
        sender = { id, name, type };
      } else {
        return jsonError(c, 'agent_token_required', 'Agent or node token required to post messages', 403);
      }
      const senderAgentId = sender.id;
      // A DM lives on an ordinary channel row; only its participants may post
      // to it by channel name. Checked on the resolved sender so a node token
      // posting as `from` is held to the same rule.
      const dmAccess = await agentDmAccessForChannelName(db, workspace.id, senderAgentId, channelName);
      if (dmAccess === 'outsider') {
        return jsonNotFound(c, 'channel_not_found', `Channel "${channelName}" not found`);
      }
      // Owner approvals ride on channel posts and `POST /v1/dm` only; a DM or
      // group DM's backing channel never stores one through this route.
      if (private_evidence && dmAccess !== 'not_dm') {
        return jsonError(c, 'invalid_private_evidence', 'Use /v1/dm/with-evidence for a direct message', 400);
      }
      if (owner_approval && dmAccess !== 'not_dm') {
        return jsonError(c, INVALID_OWNER_APPROVAL,
          'owner_approval is accepted on channel posts and POST /v1/dm only, not on a DM channel', 400);
      }
      if (reply_required !== undefined && dmAccess !== 'not_dm') {
        return jsonError(c, 'reply_intent_not_allowed', 'Explicit reply intent on a DM requires POST /v1/dm', 400);
      }
      const senderAgentName = sender.name;

      const mailbox = resolveMailboxConfig(c.get('engine').config, workspace.id);
      const workspaceDeliveryPolicy = await resolveWorkspaceDeliveryPolicyFor(c.get('engine').config, workspace);
      const toMessageCreatedEventData = (data: Awaited<ReturnType<typeof messageEngine.postMessage>>) => buildMessageCreatedEventData(data, {
        channelName,
        fromName: senderAgentName,
        mode,
      });

      const idempotent = await runIdempotent({
        workspaceId: workspace.id,
        actorId: senderAgentId,
        scope: `channel-message:${channel.id}`,
        key: idempotencyKey,
        status: 201,
        fingerprint: JSON.stringify({ channelId: channel.id, text, blocks, attachments, data, content_type, mode, from, owner_approval, ...(private_evidence ? { private_evidence_sha256: await sha256Hex(canonicalJson(private_evidence)) } : {}), ...(reply_required !== undefined ? { reply_required } : {}) }),
        kv: c.get('engine').kv,
        operation: () => {
          assertMessageAdmitted(c);
          return messageEngine.postMessage(
            db,
            workspace.id,
            channel.id,
            senderAgentId,
            { text, blocks, attachments, data, content_type, mode, owner_approval, private_evidence, ...(reply_required !== undefined ? { reply_required } : {}) },
            // An agent posting as itself carries its token's device. A node posting
            // as `from` carries the device its token is bound to, but only for the
            // person whose direct node it is; otherwise the device is unknown.
            {
              mailbox,
              workspaceDeliveryPolicy,
              // A messaging policy denial on a DM-backed channel is the outsider's 404.
              messagingNotFound: () => codedError(`Channel "${channelName}" not found`, 'channel_not_found', 404),
              senderDevice: agent
                ? c.get('agentDevice')
                : node && node.id === directNodeIdForAgent(senderAgentId) ? c.get('nodeDevice') : undefined,
            },
          );
        },
        afterOperation: async (data) => {
          await sendWebhookEvent(c, {
            type: 'message.created',
            workspaceId: workspace.id,
            data: toMessageCreatedEventData(data),
          }, data._deliveries);
        },
      });

      // Durable event queue for webhook delivery; real-time pub/sub still fire-and-forget.
      // Only publish for fresh writes, not idempotent replays.
      if (!idempotent.replayed) {
        const {
          _deliveries,
          _delivery_rejections,
          ...publicData
        } = idempotent.data as typeof idempotent.data & {
          _deliveries?: Parameters<typeof routeDeliveryOutcomes>[1];
          _delivery_rejections?: Parameters<typeof notifyDeliveryRejections>[2];
        };
        const eventData = toMessageCreatedEventData(idempotent.data);
        runInBackground(c, publishWorkspaceEvent(c, 'message.created', eventData, channel.id), 'publish message.created');
        if (_deliveries && _deliveries.length > 0) {
          runInBackground(
            c,
            routeDeliveryOutcomes(c, _deliveries, 'message.created', eventData),
            'route message deliveries',
          );
        }
        if (_delivery_rejections && _delivery_rejections.length > 0) {
          runInBackground(
            c,
            notifyDeliveryRejections(c, senderAgentId, _delivery_rejections),
            'fanout delivery rejected',
          );
        }

        emitServerEvent(c, workspace.id, 'message.created', {
          channel_id: channel.id,
          message_id: String(publicData.id),
          message_kind: publicData.thread_id ? 'thread_reply' : 'channel_message',
          has_attachments: Boolean(publicData.has_attachments),
        }, { actor: sender });

        runInBackground(
          c,
          (async () => {
            const { nodeConnections } = c.get('engine');
            await triggerEngine.fireMessageTriggers({
              db,
              nodeConnections,
              workspaceId: workspace.id,
              message: {
                id: String(publicData.id),
                channel_id: channel.id,
                channel_name: channelName,
                agent_id: senderAgentId,
                agent_name: senderAgentName,
                text: String(publicData.text ?? text),
                mentions: Array.isArray(publicData.mentions) ? publicData.mentions as string[] : [],
                metadata: (publicData.metadata ?? null) as Record<string, unknown> | null,
                created_at: String(publicData.created_at),
              },
            });
          })(),
          'fire message triggers',
        );
      }

      // The sender's handles on the per-recipient delivery rows (capped; see
      // `sentDeliveriesResponseFields`). Replays carry the same rows and never
      // park; a fresh post with `wait_ms` parks for the named rows' acceptance.
      const fields = sentDeliveriesResponseFields(idempotent.data._deliveries);
      if (!idempotent.replayed && wait.waitMs > 0 && fields.deliveries.length > 0) {
        fields.deliveries = await awaitSentDeliveries(
          c, workspace.id, (idempotent.data._deliveries ?? []).slice(0, SENT_DELIVERIES_RESPONSE_MAX), wait.waitMs,
        );
      }
      return jsonIdempotentOk(c, { ...idempotent, data: { ...idempotent.data, ...fields } });
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// GET /v1/sessions/:session_ref/messages - bounded, indexed replay slice.
// A full workspace key is required because one session can span channels and
// DMs; scoped observer-token filters cannot safely authorize that aggregate.
messageRoutes.get(
  '/sessions/:session_ref/messages',
  requireWorkspaceKey,
  rateLimit,
  async (c) => {
    const parsedSessionRef = SessionRefSchema.safeParse(c.req.param('session_ref'));
    if (!parsedSessionRef.success) {
      return jsonError(
        c,
        'invalid_session_ref',
        parsedSessionRef.error.issues[0]?.message ?? 'invalid session_ref',
        400,
      );
    }
    const sessionRef = parsedSessionRef.data;
    const query = parseQueryParams(c, sessionMessagesQuerySchema, 'Invalid session message query');
    if (!query.ok) return query.response;

    const result = await getMessagesBySessionRef(
      c.get('db'),
      c.get('workspace').id,
      sessionRef,
      {
        limit: query.data.limit,
        after: query.data.after,
        deploymentMessageTtlDays: c.get('engine').config.retention?.messageTtlDays,
      },
    );
    return jsonOk(c, result);
  },
);

// GET /v1/channels/:name/messages - list messages
messageRoutes.get(
  '/channels/:name/messages',
  requireWorkspaceRead('messages:read'),
  hideDmChannelFromOutsiders(),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const channelName = c.req.param('name');
      const observer = getObserverTokenFromContext(c);
      if (observer) {
        const resource = await getChannelObserverResource(db, workspace.id, channelName);
        if (!resource || !observerAllowsChannel(observer, resource)) {
          return jsonNotFound(c, 'channel_not_found', `Channel "${channelName}" not found`);
        }
      }
      const channel = await channelEngine.getChannel(db, workspace.id, channelName);
      if (!channel) {
        return jsonNotFound(c, 'channel_not_found', `Channel "${channelName}" not found`);
      }

      const query = parsePaginationQuery(c);
      if (!query.ok) {
        return query.response;
      }
      const { limit, before, after } = query.data;

      const messages = await messageEngine.getMessages(
        db,
        workspace.id,
        channel.id,
        { limit, before, after, observer },
      );
      return jsonOk(c, messages.filter((message) => observerAllowsMessage(observer, message)));
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// GET /v1/messages/:id - get single message
messageRoutes.get(
  '/messages/:id',
  requireWorkspaceRead(['messages:read', 'dms:read']),
  hideDmMessageFromOutsiders,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const messageId = c.req.param('id');
      const observer = getObserverTokenFromContext(c);
      if (observer) {
        const resource = await getMessageObserverResource(db, workspace.id, messageId);
        if (!resource) {
          return jsonNotFound(c, 'message_not_found', 'Message not found');
        }
        if (!observerAllowsMessageResource(observer, resource, { normalScope: 'messages:read' })) {
          return jsonNotFound(c, 'message_not_found', 'Message not found');
        }
      }
      const message = await messageEngine.getMessage(db, workspace.id, messageId, { observer });
      if (!message) {
        return jsonNotFound(c, 'message_not_found', 'Message not found');
      }
      return jsonOk(c, message);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);
