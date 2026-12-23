import { Hono } from 'hono';
import type { AppEnv } from '../env.js';
import { requireAuth, requireAgentToken } from '../middleware/auth.js';
import { hideDmChannelFromOutsiders, hideDmMessageFromOutsiders } from '../middleware/dmAccess.js';
import { rateLimit } from '../middleware/rateLimit.js';
import * as receiptEngine from '../engine/receipt.js';
import { notifySenderDeliveryReceipts } from '../engine/deliveryReceipts.js';
import { and, eq } from 'drizzle-orm';
import { dmConversations, messages } from '../db/tables.js';
import { fanoutToChannel } from './fanout.js';
import { sendNodeDeliveriesForChannel } from '../engine/nodeDeliver.js';
import { runInBackground } from './background.js';
import { sendWebhookEvent } from './webhookOutbox.js';
import { emitServerEvent } from '../lib/serverTelemetry.js';
import { errorResponse } from '../lib/httpError.js';
import { jsonNotFound, jsonOk } from '../lib/httpResponse.js';
import { ephemeralEventFetch } from '../ports/index.js';

export const receiptRoutes = new Hono<AppEnv>();

// POST /v1/messages/:id/read - Mark message as read
receiptRoutes.post(
  '/messages/:id/read',
  requireAgentToken,
  hideDmMessageFromOutsiders,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const agent = c.get('agent');
      const marked = await receiptEngine.markReadAndApplyReplies(
        db,
        workspace.id,
        c.req.param('id'),
        agent!.id,
      );
      if (!marked) {
        return jsonNotFound(c, 'message_not_found', 'Message not found');
      }
      const result = marked.receipt;
      // Reading consumes the row (`acked`), as `POST /v1/deliveries/:id/ack`
      // does: the sender hears `delivery.acked` and a send parked on the row
      // wakes. That same write applied a reply the reader sent while the row
      // was still queued, so `delivery.replied` follows once the ack attempt
      // settles, whether or not it succeeded; each failure is logged under
      // its own label.
      const { ackedDeliveryIds: acked, repliedDeliveryIds: replied } = marked;
      const receiptDeps = { db, engine: c.get('engine') };
      const ackAttempt = acked.length > 0
        ? notifySenderDeliveryReceipts(receiptDeps, workspace.id, acked, 'acked')
        : Promise.resolve();
      if (acked.length > 0) runInBackground(c, ackAttempt, 'notify sender delivery.acked');
      if (replied.length > 0) {
        const settled = () => undefined;
        runInBackground(
          c,
          ackAttempt.then(settled, settled).then(() => notifySenderDeliveryReceipts(receiptDeps, workspace.id, replied, 'replied')),
          'notify sender delivery.replied',
        );
      }

      if (marked.approvalNotice) return jsonOk(c, result);

      const eventData = { ...result, agent_name: agent!.name };
      try {
        const [row] = await db
          .select({ channelId: messages.channelId, conversationId: dmConversations.id })
          .from(messages)
          .leftJoin(dmConversations, eq(dmConversations.channelId, messages.channelId))
          .where(and(eq(messages.id, c.req.param('id')), eq(messages.workspaceId, workspace.id)));
        if (row?.channelId) {
          const enriched = {
            ...eventData,
            ...(row.conversationId ? { conversation_id: row.conversationId } : {}),
          };
          runInBackground(c, fanoutToChannel(c, row.channelId, 'message.read', enriched), 'fanout message.read');
          runInBackground(
            c,
            sendNodeDeliveriesForChannel(
              {
                db,
                nodeConnections: c.get('engine').nodeConnections,
                environment: c.get('engine').config?.environment,
                httpPushProxy: c.get('engine').config?.httpPushProxy,
                ephemeralEventFetch: ephemeralEventFetch(c.get('engine').config),
                workspaceId: workspace.id,
              },
              {
                channelId: row.channelId,
                messageId: result.message_id,
                event: 'message.read',
                eventKey: `${result.message_id}:${result.agent_id}:${result.read_at}`,
                data: enriched,
              },
            ),
            'node deliver message.read',
          );
        }
      } catch {
        // Ignore fanout failures
      }

      await sendWebhookEvent(c, {
        type: 'message.read',
        workspaceId: workspace.id,
        data: eventData,
      });
      emitServerEvent(c, workspace.id, 'message.read.marked', {
        message_id: result.message_id,
        agent_id: result.agent_id,
      });

      return jsonOk(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// GET /v1/messages/:id/readers - List agents who read
receiptRoutes.get(
  '/messages/:id/readers',
  requireAuth,
  hideDmMessageFromOutsiders,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const result = await receiptEngine.getReaders(
        db,
        workspace.id,
        c.req.param('id'),
      );
      if (result === null) {
        return jsonNotFound(c, 'message_not_found', 'Message not found');
      }

      return jsonOk(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// GET /v1/channels/:name/read-status - Per-member read positions
receiptRoutes.get(
  '/channels/:name/read-status',
  requireAuth,
  hideDmChannelFromOutsiders(),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const result = await receiptEngine.getReadStatus(
        db,
        workspace.id,
        c.req.param('name'),
      );
      if (result === null) {
        return jsonNotFound(c, 'channel_not_found', 'Channel not found');
      }

      return jsonOk(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);
