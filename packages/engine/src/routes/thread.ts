import { captureSenderBody, senderQualification } from '../middleware/senderBody.js';
import { assertNoProtectedSenderClaim, protectedSenderSend, unqualifiedSenderReply } from '../engine/senderIncarnation.js';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env.js';
import { requireAuth, requireWorkspaceRead } from '../middleware/auth.js';
import { hideDmMessageFromOutsiders } from '../middleware/dmAccess.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { admitMessage, assertMessageAdmitted } from '../middleware/admission.js';
import { jsonIdempotentOk, parseIdempotencyKey, runIdempotent, stripDeliveryInternals } from '../middleware/idempotency.js';
import * as threadEngine from '../engine/thread.js';
import { resolveMailboxConfig } from '../engine/mailboxConfig.js';
import { resolveWorkspaceDeliveryPolicyFor } from '../engine/workspaceDeliveryPolicy.js';
import { publishWorkspaceEvent } from './fanout.js';
import { notifyDeliveryRejections, routeDeliveryOutcomes, notifyRepliedDeliveries } from './deliveryRouting.js';
import { buildThreadReplyEventData } from '../engine/deliveryWire.js';
import {
  getMessageObserverResource,
  getObserverTokenFromContext,
  observerAllowsMessageResource,
  observerAllowsMessage,
} from '../engine/observerToken.js';
import { runInBackground } from './background.js';
import { sendWebhookEvent, subscriptionMatchers } from './webhookOutbox.js';
import { emitServerEvent } from '../lib/serverTelemetry.js';
import { errorResponse } from '../lib/httpError.js';
import { jsonError, jsonOk, parseJsonBody } from '../lib/httpResponse.js';
import { parsePaginationQuery } from '../lib/httpQuery.js';

export const threadRoutes = new Hono<AppEnv>();

const postReplySchema = z.object({
  text: z.string().min(1),
  blocks: z.array(z.unknown()).nullable().optional(),
  data: z.record(z.string(), z.unknown()).nullable().optional(),
});

// POST /v1/messages/:id/replies - post a reply
threadRoutes.post(
  '/messages/:id/replies',
  requireAuth,
  hideDmMessageFromOutsiders,
  rateLimit,
  captureSenderBody,
  admitMessage,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const agent = c.get('agent');
      const signedRawBody = c.get('senderRawBody');
      const parsed = await parseJsonBody(c, postReplySchema, 'invalid reply body');
      if (!parsed.ok) {
        return parsed.response;
      }
      const { text, blocks, data } = parsed.data;

      const { key: idempotencyKey, error: idempotencyError } = parseIdempotencyKey(c.req.header('Idempotency-Key'));
      if (idempotencyError) {
        return jsonError(c, 'invalid_idempotency_key', idempotencyError, 400);
      }

      const agentId = agent?.id;
      if (!agentId) {
        return jsonError(c, 'agent_token_required', 'Agent token required to post replies', 403);
      }

      const { incarnation, proof: runtimeProof, translation, qualified } = senderQualification(c.req);
      if (!qualified) await assertNoProtectedSenderClaim(db, workspace.id, agentId, idempotencyKey);
      const fingerprint = JSON.stringify({ parentId: c.req.param('id'), text, blocks, data });
      const parentId = c.req.param('id');
      const mailbox = resolveMailboxConfig(c.get('engine').config, workspace.id);
      let workspaceDeliveryPolicy = qualified ? undefined : await resolveWorkspaceDeliveryPolicyFor(c.get('engine').config, workspace);
      const toThreadReplyEventData = (data: Awaited<ReturnType<typeof threadEngine.postReply>>) => buildThreadReplyEventData(stripDeliveryInternals(data), {
        channelName: data.channel_name ?? '',
        fromName: agent?.name ?? 'unknown',
      });

      let capturedReplyEvent: threadEngine.CommittedReplyEvent | undefined;
      const protectedResult = qualified ? await protectedSenderSend({
        db, config: c.get('engine').config.senderIncarnations, legacyKv: c.get('engine').kv, legacyScope: `thread-reply:${parentId}`, workspaceId: workspace.id, agentId,
        prepareFresh: async () => { workspaceDeliveryPolicy = await resolveWorkspaceDeliveryPolicyFor(c.get('engine').config, workspace); },
        captureReplyEvent: (event) => { capturedReplyEvent = event; },
        path: c.req.path, rawBody: signedRawBody!, incarnation: incarnation!, proof: runtimeProof!, translation, requestKey: idempotencyKey,
        operation: (tx) => { assertMessageAdmitted(c); return threadEngine.postReply(tx, workspace.id, parentId, agentId, { text, blocks, data }, { mailbox, workspaceDeliveryPolicy, senderDevice: c.get('agentDevice') }); },
      }) : undefined;
      const idempotent = protectedResult ? { ...protectedResult, status: 201 } : await runIdempotent({
        workspaceId: workspace.id,
        actorId: agentId,
        scope: `thread-reply:${parentId}`,
        key: idempotencyKey,
        status: 201,
        ttlSecondsForResult: (result) => (result as { _idempotency_ttl_seconds?: number })._idempotency_ttl_seconds,
        fingerprint,
        kv: c.get('engine').kv,
        // Admission refuses only a fresh send: a durable receipt (the D1 claim,
        // or the transactional claim checked before this callback) replays first.
        operation: () => unqualifiedSenderReply(db, workspace.id, agentId, idempotencyKey, c.req.path, fingerprint, (tx, claim) => threadEngine.postReply(
          tx,
          workspace.id,
          parentId,
          agentId,
          { text, blocks, data },
          {
            mailbox, workspaceDeliveryPolicy, senderDevice: c.get('agentDevice'), claim,
            beforeFresh: () => assertMessageAdmitted(c),
            webhookMatchers: () => subscriptionMatchers(c, workspace.id, 'thread.reply'),
            captureReplyEvent: (event) => { capturedReplyEvent = event; },
          },
        ), Boolean(c.get('engine').config.senderIncarnations)),
        afterOperation: async (data) => {
          if (data._idempotency_replayed || data._notifications_durable) return;
          await sendWebhookEvent(c, {
            type: 'thread.reply',
            workspaceId: workspace.id,
            data: toThreadReplyEventData(data),
          }, data._deliveries);
        },
      });

      const effectiveIdempotent = (idempotent.data as { _idempotency_replayed?: boolean })._idempotency_replayed
        ? { ...idempotent, replayed: true } : idempotent;
      const notificationsDurable = Boolean((idempotent.data as { _notifications_durable?: boolean })._notifications_durable);
      if (!effectiveIdempotent.replayed && capturedReplyEvent) {
        const { payload, seq, webhookData, outboxId } = capturedReplyEvent;
        // Defer each transport so even synchronous adapter errors stay in its background task.
        runInBackground(c, Promise.resolve().then(() => c.get('engine').realtime.publishToWorkspaceStream({
          workspaceId: workspace.id, event: { ...payload, seq },
        })), 'publish committed reply');
        if (webhookData && outboxId) {
          runInBackground(c, Promise.resolve().then(() => c.get('engine').webhookQueue.send({
            type: 'thread.reply', workspaceId: workspace.id, data: webhookData, outboxId,
          })), 'queue committed reply');
        }
      }
      if (protectedResult && !protectedResult.replayed && !notificationsDurable) await sendWebhookEvent(c, { type: 'thread.reply', workspaceId: workspace.id, data: toThreadReplyEventData(protectedResult.data) }, protectedResult.data._deliveries);

      if (!effectiveIdempotent.replayed) {
        const {
          _deliveries,
          _delivery_rejections,
          _replied_delivery_ids,
          ...publicReplyData
        } = idempotent.data as typeof idempotent.data & {
          _deliveries?: Parameters<typeof routeDeliveryOutcomes>[1];
          _delivery_rejections?: Parameters<typeof notifyDeliveryRejections>[2];
        };
        const eventData = toThreadReplyEventData(idempotent.data);
        if (publicReplyData.channel_id && !notificationsDurable) {
          runInBackground(
            c,
            publishWorkspaceEvent(c, 'thread.reply', eventData, publicReplyData.channel_id),
            'publish thread.reply',
          );
        }

        if (_deliveries && _deliveries.length > 0) {
          runInBackground(
            c,
            routeDeliveryOutcomes(c, _deliveries, 'thread.reply', eventData),
            'route thread deliveries',
          );
        }
        if (_delivery_rejections && _delivery_rejections.length > 0) {
          runInBackground(
            c,
            notifyDeliveryRejections(c, agentId, _delivery_rejections),
            'fanout delivery rejected',
          );
        }

        // A thread reply answers its parent: the reply's own write marked
        // that message's delivery to the replier; tell the parent's sender.
        if (_replied_delivery_ids && _replied_delivery_ids.length > 0) {
          runInBackground(c, notifyRepliedDeliveries(c, _replied_delivery_ids), 'notify replied delivery');
        }

        emitServerEvent(c, workspace.id, 'thread.reply.created', {
          message_id: publicReplyData.id,
          parent_message_id: parentId,
          channel_id: publicReplyData.channel_id ?? null,
        });
      }

      return jsonIdempotentOk(c, effectiveIdempotent);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// GET /v1/messages/:id/replies - get thread
threadRoutes.get(
  '/messages/:id/replies',
  requireWorkspaceRead('threads:read'),
  hideDmMessageFromOutsiders,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const query = parsePaginationQuery(c);
      if (!query.ok) {
        return query.response;
      }
      const { limit, before, after } = query.data;

      const parentId = c.req.param('id');
      const observer = getObserverTokenFromContext(c);
      if (observer) {
        const resource = await getMessageObserverResource(db, workspace.id, parentId);
        if (!resource) {
          return jsonError(c, 'message_not_found', 'Parent message not found', 404);
        }
        if (!observerAllowsMessageResource(observer, resource)) {
          return jsonError(c, 'message_not_found', 'Parent message not found', 404);
        }
      }
      const result = await threadEngine.getThread(
        db,
        workspace.id,
        parentId,
        { limit, before, after, readerId: c.get('agent')?.id, observer },
      );
      if (!observer) return jsonOk(c, result);
      const replies = result.replies.filter((reply) => observerAllowsMessage(observer, reply));
      return jsonOk(c, {
        ...result,
        replies,
      });
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);
