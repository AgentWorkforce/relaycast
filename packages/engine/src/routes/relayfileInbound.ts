import { errorResponse } from '../lib/httpError.js';
import { WorkspaceDeliveryCapacityError } from '../engine/workspaceDeliveryPolicy.js';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import type { AppEnv } from '../env.js';
import { channels } from '../db/tables.js';
import { requireWorkspaceKey } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { jsonCreated, jsonError, jsonNotFound, jsonOk, parseJsonBody } from '../lib/httpResponse.js';
import { getRequestLogger } from '../lib/logger.js';
import { runIdempotent } from '../middleware/idempotency.js';
import * as inboundWebhookEngine from '../engine/inboundWebhook.js';
import { fanoutToChannel } from './fanout.js';
import { routeDeliveryOutcomes } from './deliveryRouting.js';
import { resolveMailboxConfig } from '../engine/mailboxConfig.js';
import { resolveWorkspaceDeliveryPolicyById } from '../engine/workspaceDeliveryPolicy.js';
import { runInBackground } from './background.js';
import { sendWebhookEvent } from './webhookOutbox.js';
import { emitServerEvent } from '../lib/serverTelemetry.js';
import {
  createTargetSchema, deriveRelayfileInboundSecret, formatRelayfileEventMessage, normalizePathGlob, normalizeProvider,
  readRelayfileDelivery, relayfileMessage, relayfileRecordMetadataMaxBytes, relayfileTarget,
} from '../adapters/relayfile/inbound.js';

// Keep the original helper imports available to bridge consumers and regression fixtures.
export {
  DEFAULT_RELAYFILE_RECORD_METADATA_MAX_BYTES, boundRelayfileRecord, deriveRelayfileInboundSecret,
  formatRelayfileEventMessage, verifyRelayfileSignature, type RelayfileRecordOmitted,
} from '../adapters/relayfile/inbound.js';

export const relayfileInboundRoutes = new Hono<AppEnv>();

const IDEMPOTENCY_TTL_SECONDS = 60 * 60 * 24 * 30;

relayfileInboundRoutes.post('/integrations/relayfile/inbound-target', requireWorkspaceKey, rateLimit,
/**
 * Provision a channel callback using workspace-key authority.
 * Numeric GitHub PR targets receive an HMAC-bound semantic opt-in; other targets
 * retain literal matching. The response returns the callback and signing secret.
 */
async (c) => {
  const parsed = await parseJsonBody(c, createTargetSchema, 'invalid relayfile inbound target body');
  if (!parsed.ok) return parsed.response;

  const workspace = c.get('workspace');
  const db = c.get('db');
  const channel = await getChannelByName(db, workspace.id, parsed.data.channel);
  if (!channel) {
    return jsonNotFound(c, 'channel_not_found', `Channel "${parsed.data.channel}" not found`);
  }

  const master = c.get('engine').config?.relayfileInboundSecret?.trim();
  if (!master) {
    return jsonError(c, 'relayfile_inbound_unavailable', 'Relayfile inbound bridge is not configured', 503);
  }

  // Only this workspace-key route can authorize semantic matching for a new target.
  const { provider, pathGlob, githubPrIdentityAuthorized } = relayfileTarget(parsed.data.provider, parsed.data.path_glob);
  const secret = await deriveRelayfileInboundSecret(master, {
    workspaceId: workspace.id,
    channelId: channel.id,
    provider,
    pathGlob,
    githubPrIdentityAuthorized,
  });
  const url = new URL(`/v1/integrations/relayfile/inbound/${encodeURIComponent(workspace.id)}/${encodeURIComponent(channel.id)}`, c.req.url);
  url.searchParams.set('provider', provider);
  url.searchParams.set('path_glob', pathGlob);
  if (githubPrIdentityAuthorized) url.searchParams.set('github_pr_identity', '1');

  return jsonCreated(c, {
    url: url.toString(),
    secret,
    workspace_id: workspace.id,
    channel_id: channel.id,
    channel: channel.name,
    provider,
    path_glob: pathGlob,
  });
});

relayfileInboundRoutes.post('/integrations/relayfile/inbound/:workspaceId/:channelId',
/**
 * Verify a Relayfile delivery before matching it against its authenticated target.
 * Accepted events become channel messages and subscriber deliveries; replayed
 * events are deduplicated and nonmatching events receive an explicit skip result.
 */
async (c) => {
  const logger = getRequestLogger(c, 'relayfile.inbound');
  const workspaceId = c.req.param('workspaceId');
  const channelId = c.req.param('channelId');
  const provider = normalizeProvider(c.req.query('provider') ?? '');
  const rawPathGlob = c.req.query('path_glob')?.trim();
  if (!workspaceId || !channelId || !provider || !rawPathGlob) {
    return jsonError(c, 'bad_request', 'missing relayfile inbound route parameters', 400);
  }
  const pathGlob = normalizePathGlob(rawPathGlob);
  const githubPrIdentityAuthorized = c.req.query('github_pr_identity') === '1';

  const master = c.get('engine').config?.relayfileInboundSecret?.trim();
  if (!master) {
    return jsonError(c, 'relayfile_inbound_unavailable', 'Relayfile inbound bridge is not configured', 503);
  }

  const delivery = await readRelayfileDelivery(c.req.raw, master, {
    workspaceId, channelId, provider, pathGlob, githubPrIdentityAuthorized,
  });
  if (delivery.outcome === 'too_large') {
    return jsonError(c, 'payload_too_large', 'relayfile event body exceeds maximum size', 413);
  }
  if (delivery.outcome === 'unauthorized') {
    logger.warn('relayfile inbound signature rejected', { workspace_id: workspaceId, channel_id: channelId, reason: delivery.reason });
    return jsonError(c, 'unauthorized', 'invalid relayfile signature', 401);
  }
  if (delivery.outcome === 'malformed') {
    return jsonError(c, 'bad_request', 'invalid relayfile event body', 400);
  }
  if (delivery.outcome === 'skipped') {
    if (delivery.reason === 'missing_event_id') {
      logger.warn('relayfile inbound missing event id', { workspace_id: workspaceId, channel_id: channelId });
    }
    return jsonOk(c, { skipped: delivery.reason });
  }
  const { event, deliveryEventId } = delivery;

  const channel = await getChannelById(c.get('db'), workspaceId, channelId);
  if (!channel) {
    return jsonOk(c, { skipped: 'channel_not_found' });
  }

  const message = formatRelayfileEventMessage(event, provider);
  if (!message) {
    return jsonOk(c, { skipped: 'unformatted_event' });
  }

  const mailbox = resolveMailboxConfig(c.get('engine').config, workspaceId);
  const recordLimit = relayfileRecordMetadataMaxBytes(c.get('engine').config?.relayfileRecordMetadataMaxBytes);
  try {
    const result = await runIdempotent({
      workspaceId,
      actorId: 'relayfile-inbound',
      scope: `relayfile-inbound:${channelId}`,
      key: deliveryEventId,
      fingerprint: delivery.fingerprint,
      kv: c.get('engine').kv,
      requireKv: true,
      ttlSeconds: IDEMPOTENCY_TTL_SECONDS,
      operation: async () => inboundWebhookEngine.triggerIntegrationMessage(
        c.get('db'), workspaceId, channelId, relayfileMessage(delivery, provider, message, recordLimit),
        { mailbox, workspaceDeliveryPolicy: await resolveWorkspaceDeliveryPolicyById(c.get('db'), c.get('engine').config, workspaceId) },
      ),
    });

    if (!result.replayed) {
      const eventData = {
        id: result.data.message_id,
        channel: result.data.channel,
        channel_name: result.data.channel,
        channel_id: result.data.channel_id,
        text: result.data.text,
        created_at: result.data.created_at,
        from_name: result.data.author,
        metadata: result.data.metadata,
      };
      try {
        await sendWebhookEvent(c, { type: 'message.created', workspaceId, data: eventData }, result.data._deliveries);
      } catch (err) {
        logger.error('relayfile inbound outbox enqueue failed', {
          workspace_id: workspaceId,
          channel_id: channelId,
          provider,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      // Fan out to workspace-stream subscribers (dashboard/websocket) and
      // dispatch the computed mailbox deliveries to node-connected (broker)
      // agents. Without routeDeliveryOutcomes, fanoutToChannel alone reaches only
      // workspace-stream subscribers and node agents get nothing. Both run in the
      // background so a delivery-routing hiccup never fails the ingress — it must
      // return 2xx fast, since the transport retries (and eventually DLQs) non-2xx.
      runInBackground(
        c,
        fanoutToChannel(c, channelId, 'message.created', eventData, workspaceId),
        'relayfile inbound fanout',
      );
      const deliveries = result.data._deliveries;
      if (deliveries && deliveries.length > 0) {
        runInBackground(
          c,
          routeDeliveryOutcomes(c, deliveries, 'message.created', eventData, { workspaceId }),
          'relayfile inbound deliveries',
        );
      }
      runInBackground(
        c,
        (async () => {
          emitServerEvent(c, workspaceId, 'relayfile.inbound.delivered', {
            channel_id: channelId,
            message_id: result.data.message_id,
            provider,
          }, {});
        })(),
        'emit relayfile inbound telemetry',
      );
    }

    return jsonCreated(c, { replayed: result.replayed, message_id: result.data.message_id });
  } catch (err) {
    const code = (err as Error & { code?: string }).code;
    // A messaging policy denial into a DM-backed channel skips like a missing channel.
    if (code === 'channel_not_found') return jsonOk(c, { skipped: 'channel_not_found' });
    if (code === 'mailbox_full') {
      c.header('Retry-After', '30');
      return jsonError(c, 'mailbox_full', 'A recipient mailbox is full; retry this event', 503);
    }
    if (err instanceof WorkspaceDeliveryCapacityError) return errorResponse(c, err);
    if (code === 'idempotency_in_progress') {
      c.header('Retry-After', '1');
      return jsonError(c, code, 'Event is still processing; retry to confirm acceptance', 409);
    }
    if (code === 'idempotency_key_reused') {
      logger.warn('relayfile inbound event id reused with different payload', { workspace_id: workspaceId, event_id: deliveryEventId });
      return jsonOk(c, { skipped: 'event_id_reused' });
    }
    if (code === 'idempotency_unavailable') {
      logger.error('relayfile inbound idempotency storage unavailable', { workspace_id: workspaceId, event_id: deliveryEventId });
      return jsonError(c, 'idempotency_unavailable', 'idempotency storage unavailable', 503);
    }
    logger.error('relayfile inbound delivery failed', {
      workspace_id: workspaceId,
      channel_id: channelId,
      provider,
      error: err instanceof Error ? err.message : String(err),
    });
    // Unknown failures here mean the message insert / delivery-row write itself
    // failed — most likely transient (DB/infra), not a poison payload. Return 5xx
    // so relayfile-cloud's queue consumer retries (and eventually DLQs) instead of
    // recording the drop as a successful 2xx and silently losing the message.
    return jsonError(c, 'delivery_failed', 'inbound delivery failed', 500);
  }
});

async function getChannelByName(db: AppEnv['Variables']['db'], workspaceId: string, name: string) {
  const [row] = await db
    .select({ id: channels.id, name: channels.name })
    .from(channels)
    .where(and(eq(channels.workspaceId, workspaceId), eq(channels.name, name)));
  return row ?? null;
}

async function getChannelById(db: AppEnv['Variables']['db'], workspaceId: string, channelId: string) {
  const [row] = await db
    .select({ id: channels.id, name: channels.name })
    .from(channels)
    .where(and(eq(channels.workspaceId, workspaceId), eq(channels.id, channelId)));
  return row ?? null;
}
