import { replyIntentField } from '../engine/replyIntent.js';
import type { Context } from 'hono';
import { and, eq, exists, inArray, isNull, sql } from 'drizzle-orm';
import type { AppEnv, EngineRuntime } from '../env.js';
import * as deliveryEngine from '../engine/delivery.js';
import { backfillMessageMentionFts } from '../engine/inbox.js';
import { buildDeliverFrame, buildDeliverPayload } from '../engine/deliveryWire.js';
import type {
  DeliveryFanoutRecord,
  DeliveryRejectionRecord,
} from '../engine/deliveryWrites.js';
import { isNotDistinct } from '../db/sqlx.js';
import { agents, agentNodeBindings, deliveries as deliveryRows, nodes, messages } from '../db/tables.js';
import { buildHttpPushHeaders, postHttpPush, resolveHttpPushProxy } from '../engine/httpPushDispatch.js';
import { isSafeExternalUrl } from '../lib/ssrf.js';
import { settlePool } from '../lib/settlePool.js';
import { queryInChunks } from '../lib/queryChunks.js';
import { isProviderAgentDeliveryReady, type EngineDb, type EngineDeps } from '../ports/index.js';
import { fanoutToAgents } from './fanout.js';
import { publishEvent, publishEventsToAgents } from '../engine/eventDispatch.js';
import { notifySenderDeliveryReceipts, type SenderDeliveryReceiptStatus } from '../engine/deliveryReceipts.js';
import { isRelayConnectProbePullSql } from '../engine/connectDelivery.js';
import { isApprovalDecisionNotice } from '../engine/messageMetadata.js';
type HonoContext = Context<AppEnv>;
type RoutingEngine = EngineRuntime | EngineDeps;
type RoutingContext = {
  db: EngineDb;
  workspaceId: string;
  engine: RoutingEngine;
};

type LiveTarget = DeliveryTarget | 'probe_pull';

type DeliveryTarget = {
  locationType: string;
  locationNodeId: string | null;
  nodeKind: string | null;
  nodeRole: string | null;
  deliveryAdapter: string | null;
  deliveryConfig: Record<string, unknown> | null;
  providerName?: string;
};

const DISPATCH_RETRY_DELAY_MS = 30_000;
/**
 * A never-attempted ws row is left to its live dispatch for this long before
 * the ordered redrive re-sends it. Without it, a sweep could re-send a row whose
 * live send already reached the socket but whose `delivered` mark had not
 * committed yet, a same-socket duplicate (seen under load in relaycast#659).
 */
export const NODE_REDRIVE_INITIAL_GRACE_SECONDS = 60;
// Fifty 50-row statements expire at most 2,500 deliveries per invocation.
// On a */5 schedule that is 720,000/day: above the measured 519,000/day peak
// while each UPDATE remains well below D1's 100-bound-parameter ceiling.
export const DELIVERY_EXPIRY_MAX_BATCHES = 50;

function routingContextFromHono(c: HonoContext, workspaceIdOverride?: string): RoutingContext {
  const workspaceId = workspaceIdOverride ?? c.get('workspace')?.id;
  if (!workspaceId) {
    throw new Error('Delivery routing requires workspace context');
  }
  return {
    db: c.get('db'),
    workspaceId,
    engine: c.get('engine'),
  };
}

function wireMode(mode: string): 'wait' | 'steer' {
  return mode === 'next-tool-call' ? 'steer' : 'wait';
}

/** Outside tests, node delivery URLs must pass the SSRF-safe external URL check. */
function strictExternalUrl(engine: RoutingEngine): boolean {
  return engine.config?.environment !== 'test';
}

/** Dispatch an agent-scoped routing event (stream + node context) for `agentIds`. */
async function fanoutToAgentsForContext(
  ctx: RoutingContext,
  agentIds: string[],
  type: string,
  data: Record<string, unknown>,
): Promise<void> {
  await publishEvent(
    { db: ctx.db, engine: ctx.engine },
    { workspaceId: ctx.workspaceId, type, data, scope: { kind: 'agents', agentIds } },
  );
}

async function resolveLiveLocations(
  ctx: RoutingContext,
  deliveries: DeliveryFanoutRecord[],
): Promise<Map<string, LiveTarget>> {
  const uniqueAgentIds = [...new Set(deliveries.map((delivery) => delivery.agentId))];
  if (uniqueAgentIds.length === 0) return new Map();

  const bindings = await queryInChunks(uniqueAgentIds, chunk => ctx.db
    .select({
      agentId: agentNodeBindings.agentId,
      nodeId: agentNodeBindings.nodeId,
      nodeKind: nodes.kind,
      nodeRole: nodes.role,
      deliveryAdapter: nodes.deliveryAdapter,
      deliveryConfig: nodes.deliveryConfig,
      providerName: agents.providerName,
    })
    .from(agentNodeBindings)
    .innerJoin(agents, and(
      eq(agentNodeBindings.agentId, agents.id),
      eq(agents.locationType, 'via_node'),
      eq(agents.locationNodeId, agentNodeBindings.nodeId),
    ))
    .innerJoin(nodes, eq(agentNodeBindings.nodeId, nodes.id))
    .where(and(
      eq(agentNodeBindings.workspaceId, ctx.workspaceId),
      eq(agentNodeBindings.status, 'active'),
      inArray(agentNodeBindings.agentId, chunk),
    ))
    .orderBy(sql`${agentNodeBindings.priority} DESC`, agentNodeBindings.createdAt));

  const byAgent = new Map<string, LiveTarget>();
  for (const binding of bindings) {
    if (byAgent.has(binding.agentId)) continue;
    byAgent.set(binding.agentId, {
      locationType: 'via_node',
      locationNodeId: binding.nodeId,
      nodeKind: binding.nodeKind,
      nodeRole: binding.nodeRole,
      deliveryAdapter: binding.deliveryAdapter,
      deliveryConfig: binding.deliveryConfig as Record<string, unknown> | null,
      providerName: binding.providerName,
    });
  }

  const fallbackRows = await queryInChunks(uniqueAgentIds, chunk => ctx.db
    .select({
      id: agents.id,
      locationType: agents.locationType,
      locationNodeId: agents.locationNodeId,
      nodeKind: nodes.kind,
      nodeRole: nodes.role,
      deliveryAdapter: nodes.deliveryAdapter,
      deliveryConfig: nodes.deliveryConfig,
      providerName: agents.providerName,
      probePull: isRelayConnectProbePullSql(ctx.db),
    })
    .from(agents)
    .leftJoin(nodes, eq(agents.locationNodeId, nodes.id))
    .where(and(eq(agents.workspaceId, ctx.workspaceId), inArray(agents.id, chunk))));

  for (const row of fallbackRows) {
    // This read covers every recipient, including those with active bindings.
    if (row.probePull) {
      byAgent.set(row.id, 'probe_pull');
      continue;
    }
    if (byAgent.has(row.id)) continue;
    byAgent.set(row.id, {
      locationType: row.locationType,
      locationNodeId: row.locationNodeId,
      nodeKind: row.nodeKind ?? (row.locationNodeId ? 'ws' : null),
      nodeRole: row.nodeRole ?? (row.locationNodeId ? 'broker' : null),
      deliveryAdapter: row.deliveryAdapter ?? (row.locationNodeId ? 'ws.node.v1' : null),
      deliveryConfig: row.deliveryConfig as Record<string, unknown> | null,
      providerName: row.providerName,
    });
  }

  return byAgent;
}

async function resolveRecordedTargets(
  ctx: RoutingContext,
  deliveries: DeliveryFanoutRecord[],
): Promise<Map<string, DeliveryTarget>> {
  const routeNodeIds = [...new Set(deliveries.flatMap((delivery) => (
    delivery.routeNodeId ? [delivery.routeNodeId] : []
  )))];
  const nodesById = new Map<string, typeof nodes.$inferSelect>();
  if (routeNodeIds.length > 0) {
    const rows = await ctx.db
      .select()
      .from(nodes)
      .where(and(
        eq(nodes.workspaceId, ctx.workspaceId),
        inArray(nodes.id, routeNodeIds),
      ));
    for (const row of rows) {
      nodesById.set(row.id, row);
    }
  }

  const byDelivery = new Map<string, DeliveryTarget>();
  for (const delivery of deliveries) {
    if (!delivery.routeNodeId) continue;
    const node = nodesById.get(delivery.routeNodeId);
    byDelivery.set(delivery.id, {
      locationType: 'via_node',
      locationNodeId: delivery.routeNodeId,
      nodeKind: delivery.routeNodeKind ?? node?.kind ?? null,
      nodeRole: delivery.routeNodeRole ?? node?.role ?? null,
      deliveryAdapter: delivery.deliveryAdapter ?? node?.deliveryAdapter ?? null,
      deliveryConfig: (node?.deliveryConfig as Record<string, unknown> | null | undefined) ?? null,
    });
  }
  return byDelivery;
}

function normalizeDeliveryAdapter(adapter: string | null | undefined, nodeKind: string | null | undefined): string | null {
  if (adapter === 'fleet.ws.v1' || adapter === 'direct.ws.v1') return 'ws.node.v1';
  if (adapter) return adapter;
  if (nodeKind === 'ws' || nodeKind === 'fleet_ws' || nodeKind === 'direct_ws') return 'ws.node.v1';
  if (nodeKind === 'http_push') return 'http.basic.v1';
  return null;
}

// A concurrent sweep may have cleared this snapshot while a send was in
// flight. Neither a late failure nor an HTTP claim may restore its deadline.
function sameDispatchRoute(db: EngineDb, delivery: DeliveryFanoutRecord) {
  return and(
    eq(deliveryRows.locationType, delivery.locationType),
    isNotDistinct(db, deliveryRows.locationNodeId, sql`${delivery.locationNodeId}`),
    isNotDistinct(db, deliveryRows.routeNodeId, sql`${delivery.routeNodeId}`),
    isNotDistinct(db, deliveryRows.routeNodeKind, sql`${delivery.routeNodeKind}`),
    isNotDistinct(db, deliveryRows.routeNodeRole, sql`${delivery.routeNodeRole}`),
    isNotDistinct(db, deliveryRows.deliveryAdapter, sql`${delivery.deliveryAdapter}`),
  )!;
}

async function recordDispatchRetry(
  ctx: RoutingContext,
  delivery: DeliveryFanoutRecord,
  error: string,
  opts: { incrementAttempts?: boolean } = {},
): Promise<void> {
  await ctx.db
    .update(deliveryRows)
    .set({
      ...(opts.incrementAttempts ? { dispatchAttempts: sql`coalesce(${deliveryRows.dispatchAttempts}, 0) + 1` } : {}),
      lastDispatchError: error,
      nextAttemptAt: new Date(Date.now() + DISPATCH_RETRY_DELAY_MS),
      updatedAt: new Date(),
    })
    .where(and(
      eq(deliveryRows.workspaceId, ctx.workspaceId),
      eq(deliveryRows.id, delivery.id),
      sameDispatchRoute(ctx.db, delivery),
      eq(deliveryRows.status, 'queued'),
    ));
}

/**
 * Remove a stale node snapshot without erasing the failed node attempt. The
 * queued row remains visible to GET /deliveries, where the Connect probe owns
 * acknowledgment and local handoff.
 */
async function normalizeProbePullDelivery(
  ctx: RoutingContext,
  deliveryId: string,
): Promise<void> {
  await ctx.db
    .update(deliveryRows)
    .set({
      locationType: 'self_connected',
      locationNodeId: null,
      routeNodeId: null,
      routeNodeKind: null,
      routeNodeRole: null,
      deliveryAdapter: null,
      nextAttemptAt: null,
      updatedAt: new Date(),
    })
    .where(and(
      eq(deliveryRows.workspaceId, ctx.workspaceId),
      eq(deliveryRows.id, deliveryId),
      eq(deliveryRows.status, 'queued'),
      // A handoff back to node delivery can race an ordered backlog sweep.
      exists(ctx.db.select({ id: agents.id }).from(agents).where(and(
        eq(agents.workspaceId, ctx.workspaceId),
        eq(agents.id, deliveryRows.agentId),
        isRelayConnectProbePullSql(ctx.db),
      ))),
    ));
}

async function dispatchHttpPush(args: {
  ctx: RoutingContext;
  delivery: DeliveryFanoutRecord;
  target: DeliveryTarget;
  eventType: string;
  eventData: Record<string, unknown>;
  /** Collects rows whose pending reply link a receiver ack applied. */
  repliedIds: string[];
  replyRequired?: boolean | null;
  approvalNotice: boolean;
}): Promise<'delivered' | 'acked' | 'resent' | 'failed'> {
  const config = args.target.deliveryConfig ?? {};
  const url = typeof config.url === 'string' ? config.url : null;
  if (!url) {
    await recordDispatchRetry(args.ctx, args.delivery, 'invalid http_push delivery config: missing url', { incrementAttempts: true });
    return 'failed';
  }
  const strict = strictExternalUrl(args.ctx.engine);
  if (!isSafeExternalUrl(url, { strict, requireHttps: strict })) {
    await recordDispatchRetry(args.ctx, args.delivery, 'unsafe http_push delivery url', { incrementAttempts: true });
    return 'failed';
  }

  // Optional egress proxy: when the node opts in with `use_proxy`, route the POST
  // through the deployment-configured forwarder instead of the destination
  // directly (real target rides in X-Forward-To). Used to reach receivers that
  // block the engine's own network origin (e.g. a webhook behind Cloudflare bot
  // rules that reject Cloudflare Workers). The real `url` is still SSRF-checked
  // above; the proxy requires both a url and a secret.
  const proxied = resolveHttpPushProxy(url, config, args.ctx.engine.config?.httpPushProxy);
  if (!proxied.ok) {
    await recordDispatchRetry(args.ctx, args.delivery, proxied.reason, { incrementAttempts: true });
    return 'failed';
  }
  const requestUrl = proxied.requestUrl;
  const proxyHeaders = proxied.proxyHeaders;

  const ackMode = config.ack_mode === 'on_2xx' || config.ack_mode === 'response'
    ? config.ack_mode
    : 'manual';
  const timestamp = new Date().toISOString();
  const { reply_required: _legacy, ...baselineData } = args.eventData;
  const body = JSON.stringify({
    type: args.eventType,
    workspace_id: args.ctx.workspaceId,
    delivery_id: args.delivery.id,
    message_id: args.delivery.messageId,
    agent_id: args.delivery.agentId,
    agent_name: args.delivery.agentName,
    seq: args.delivery.seq,
    mode: wireMode(args.delivery.mode),
    timestamp,
    data: { ...baselineData, ...replyIntentField(args.replyRequired, config.reply_intent_v1 === true) },
  });

  try {
    const claimConditions = [
      eq(deliveryRows.workspaceId, args.ctx.workspaceId),
      eq(deliveryRows.id, args.delivery.id),
      sameDispatchRoute(args.ctx.db, args.delivery),
      eq(deliveryRows.status, 'queued'),
    ];
    if (args.delivery.nextAttemptAt) {
      claimConditions.push(eq(deliveryRows.nextAttemptAt, args.delivery.nextAttemptAt));
    } else {
      // Never-attempted rows (nextAttemptAt IS NULL) are now selectable by the
      // sweep. status stays 'queued' across the async fetch below, so without a
      // compare-and-swap token on nextAttemptAt two concurrent dispatchers
      // (inline vs cron, or two overlapping sweeps) could both match and
      // double-POST the webhook. Claiming on `nextAttemptAt IS NULL` makes this
      // atomic: the first claim stamps a non-null retry time, so the second no
      // longer matches and bails.
      claimConditions.push(isNull(deliveryRows.nextAttemptAt));
    }

    const started = await args.ctx.db
      .update(deliveryRows)
      .set({
        dispatchAttempts: sql`coalesce(${deliveryRows.dispatchAttempts}, 0) + 1`,
        lastDispatchError: null,
        nextAttemptAt: new Date(Date.now() + DISPATCH_RETRY_DELAY_MS),
        updatedAt: new Date(),
      })
      .where(and(...claimConditions))
      .returning({ id: deliveryRows.id });
    if (started.length === 0) return 'failed';

    // Build headers inside the claim/retry boundary so a signing failure is
    // recorded as a retryable dispatch error rather than rejecting uncaught.
    const headers = { ...(await buildHttpPushHeaders(config, args.eventType, args.delivery.id, body, timestamp)), ...proxyHeaders };
    // Do not follow redirects: a 3xx could point the configured URL at an
    // internal address and bypass its SSRF validation.
    const response = await postHttpPush(requestUrl, {
      headers,
      body,
      signal: AbortSignal.timeout(10_000),
    }, args.ctx.engine.config?.outboundWebhookFetch);

    // `redirect: 'manual'` surfaces a redirect as a 3xx status (or an
    // opaqueredirect response with status 0); treat both as a hard failure.
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await recordDispatchRetry(args.ctx, args.delivery, `redirect not allowed (HTTP ${response.status})`);
      return 'failed';
    }

    if (!response.ok) {
      await recordDispatchRetry(args.ctx, args.delivery, `HTTP ${response.status}`);
      return 'failed';
    }

    if (ackMode === 'on_2xx') {
      const acked = await deliveryEngine.ackDelivery(
        args.ctx.db,
        args.ctx.workspaceId,
        args.delivery.agentId,
        args.delivery.id,
      );
      args.repliedIds.push(...(acked?.repliedDeliveryIds ?? []));
      if (!acked?.changed) return 'resent';
      if (!args.approvalNotice) await fanoutToAgentsForContext(args.ctx, [args.delivery.agentId], 'delivery.delivered', {
        delivery_id: args.delivery.id,
        message_id: args.delivery.messageId,
      });
      return 'acked';
    }

    if (ackMode === 'response') {
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        const responseBody = await response.json().catch(() => null) as { ack?: unknown; delivery_status?: unknown } | null;
        if (responseBody?.ack === true || responseBody?.delivery_status === 'acked') {
          const acked = await deliveryEngine.ackDelivery(
            args.ctx.db,
            args.ctx.workspaceId,
            args.delivery.agentId,
            args.delivery.id,
          );
          args.repliedIds.push(...(acked?.repliedDeliveryIds ?? []));
          if (!acked?.changed) return 'resent';
          if (!args.approvalNotice) await fanoutToAgentsForContext(args.ctx, [args.delivery.agentId], 'delivery.delivered', {
            delivery_id: args.delivery.id,
            message_id: args.delivery.messageId,
          });
          return 'acked';
        }
      }
      await recordDispatchRetry(args.ctx, args.delivery, 'response ack not signaled');
      return 'failed';
    }

    return 'delivered';
  } catch (err) {
    await recordDispatchRetry(args.ctx, args.delivery, err instanceof Error ? err.message : 'HTTP delivery failed');
    return 'failed';
  }
}

/**
 * Result of routing a single delivery row.
 * - `delivered`: the row was sent and this call moved it `queued` -> `delivered`
 *   (a ws socket write: `accepted_at` stays unset).
 * - `accepted`: an `http_push` receiver answered 2xx without an ack signal
 *   (`manual` ack mode), so this call moved the row `queued` -> `delivered`
 *   and stamped `accepted_at`: the receiving software's own answer, the
 *   sender's authoritative `delivered` (`accepted: true`).
 * - `resent`: the row was sent but had already left `queued` (a concurrent
 *   replay or ack settled it first), so there is no new transition to report
 *   to the sender. An ordered ws redrive keeps draining past it.
 * - `acked`: an `http_push` receiver acknowledged the row in its response
 *   (`on_2xx` / `response` ack mode), so this call moved it `queued` -> `acked`
 *   directly. A receiver ack that found the row already settled (the recipient
 *   acked it over REST while the POST was in flight) is `resent`, not a second
 *   `delivery.acked` for the sender.
 * - `deferred`: the row stayed queued and was stamped for a later retry (a
 *   readiness skip or a failed live send). An ordered ws redrive stops its
 *   agent's backlog here so a later seq never outruns this one.
 * - `probe_pull`: the row stayed queued for the Connect probe. A legacy node
 *   snapshot is rewritten to `self_connected` without erasing dispatch history;
 *   a row already snapshotted that way is left untouched. An ordered redrive
 *   continues so the rest of that backlog is normalized in the same sweep.
 * - `skipped`: the socket owner confirmed a replay row was already covered
 *   or expired. Continue in order without reporting a send.
 * - `noop`: no realtime target remained (legacy/unbound row); nothing to do.
 */
type DeliveryDispatchOutcome = 'delivered' | 'accepted' | 'resent' | 'acked' | 'deferred' | 'probe_pull' | 'skipped' | 'noop';

/**
 * Tell senders about the rows a routing pass transitioned, one read per
 * status for the whole pass, then `replied` for the rows whose pending reply
 * link those transitions applied (`repliedIds`), so a sender sees the
 * `delivered` / `acked` first. Best-effort: routing already committed.
 */
async function notifySendersForOutcomes(
  ctx: RoutingContext,
  outcomes: ReadonlyArray<{ deliveryId: string; outcome: DeliveryDispatchOutcome }>,
  repliedIds: readonly string[],
): Promise<void> {
  // A ws `delivered` is a socket write (`accepted: false`, and dropped if the
  // row was accepted or acked meanwhile); an `http_push` 2xx stamped
  // `accepted_at` in the same transition and is reported as `accepted: true`.
  const idsFor = (outcome: DeliveryDispatchOutcome) => outcomes.filter((entry) => entry.outcome === outcome).map((entry) => entry.deliveryId);
  const batches: Array<{ ids: readonly string[]; status: SenderDeliveryReceiptStatus; accepted?: boolean }> = [
    { ids: idsFor('delivered'), status: 'delivered' },
    { ids: idsFor('accepted'), status: 'delivered', accepted: true },
    { ids: idsFor('acked'), status: 'acked' },
    { ids: repliedIds, status: 'replied' },
  ];
  for (const batch of batches) {
    const ids = batch.ids;
    if (ids.length === 0) continue;
    const status = batch.status;
    try {
      await notifySenderDeliveryReceipts(
        { db: ctx.db, engine: ctx.engine },
        ctx.workspaceId,
        ids,
        status,
        batch.accepted ? { accepted: true } : {},
      );
    } catch (err) {
      console.warn(`[delivery.route] sender delivery.${status} notify failed`, {
        workspace_id: ctx.workspaceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function isCleanProbePullSnapshot(delivery: DeliveryFanoutRecord): boolean {
  return delivery.locationType === 'self_connected'
    && delivery.locationNodeId == null
    && delivery.routeNodeId == null
    && delivery.routeNodeKind == null
    && delivery.routeNodeRole == null
    && delivery.deliveryAdapter == null;
}

async function routeOneDeliveryOutcome(
  ctx: RoutingContext,
  liveLocations: Map<string, LiveTarget>,
  recordedTargets: Map<string, DeliveryTarget>,
  delivery: DeliveryFanoutRecord,
  eventType: string,
  eventData: Record<string, unknown>,
  /** Collects rows whose pending reply link this transition applied. */
  repliedIds: string[],
  replyRequired?: boolean | null,
  approvalNotice = false,
): Promise<DeliveryDispatchOutcome> {
  const recordedTarget = recordedTargets.get(delivery.id);
  const liveLocation = liveLocations.get(delivery.agentId);
  if (liveLocation === 'probe_pull') {
    // New rows are inserted as self_connected with null route fields. Rewriting
    // every one of them on the inline pass is unnecessary; legacy via_node rows
    // still need the snapshot removed.
    if (!isCleanProbePullSnapshot(delivery)) {
      await normalizeProbePullDelivery(ctx, delivery.id);
    }
    return 'probe_pull';
  }
  const target = recordedTarget ?? liveLocation;
  const locationType = target?.locationType ?? delivery.locationType;
  const locationNodeId = target?.locationNodeId ?? delivery.locationNodeId;
  const nodeKind = target?.nodeKind ?? (locationNodeId ? 'ws' : null);
  const deliveryAdapter = normalizeDeliveryAdapter(target?.deliveryAdapter ?? delivery.deliveryAdapter, nodeKind);

  // A Connect handoff requests live WebSocket replay. Never turn that
  // request into an HTTP push if the binding changed before the retry.
  const liveWsRetry = delivery.routeNodeKind === 'ws' && delivery.deliveryAdapter === 'ws.node.v1'
    && !delivery.routeNodeId && !delivery.locationNodeId && !delivery.routeNodeRole;
  if (liveWsRetry && nodeKind === 'http_push') {
    await recordDispatchRetry(ctx, delivery, 'WebSocket handoff deferred: live binding is http_push');
    return 'deferred';
  }

  if (locationType === 'via_node' && locationNodeId && deliveryAdapter === 'ws.node.v1') {
    const providerName = liveLocation?.providerName ?? recordedTarget?.providerName ?? 'default';
    if (!isProviderAgentDeliveryReady(
      ctx.engine.nodeConnections,
      ctx.workspaceId,
      locationNodeId,
      providerName,
      delivery.agentId,
    )) {
      // The provider connection has not marked this identity delivery-ready
      // (cursor negotiation pending). Leave the row queued but stamp it so the
      // skip is observable and a later sweep retries it, instead of the row
      // silently sitting until its mailbox TTL dead-letters it. This is a skip,
      // not a dispatch attempt, so dispatch_attempts is not incremented.
      await recordDispatchRetry(ctx, delivery, 'provider connection not delivery-ready for agent');
      console.warn('[delivery.route] provider not delivery-ready; delivery deferred', {
        workspace_id: ctx.workspaceId,
        node_id: locationNodeId,
        provider_name: providerName,
        agent_id: delivery.agentId,
        delivery_id: delivery.id,
      });
      return 'deferred';
    }
    const frame = buildDeliverFrame({
      delivery_id: delivery.id,
      agent_id: delivery.agentId,
      agent: delivery.agentName,
      msg_id: delivery.messageId,
      seq: delivery.seq,
      mode: wireMode(delivery.mode),
      payload: buildDeliverPayload(eventType, eventData),
    });
    const result = await ctx.engine.nodeConnections.sendDurableDeliveryBatchToProvider?.(
      ctx.workspaceId, locationNodeId, providerName, [{
        frame, projection: { replyRequired },
        ...(delivery.routeNodeId ? { route: 'recorded' as const } : {}),
        ...(liveWsRetry ? { replay: true as const } : {}),
      }],
    );
    if (result?.sent.includes(delivery.id)) {
      repliedIds.push(...result.replied);
      return result.delivered.includes(delivery.id) ? 'delivered' : 'resent';
    }
    if (liveWsRetry && result?.interrupted === false && result.sent.length === 0) return 'skipped';
    // The provider was delivery-ready but the live send did not land (no open
    // socket, the provider detached mid-send, or `socket.send` threw). Leave the
    // row queued but stamp it so the periodic node sweep re-attempts with ~30s
    // spacing, instead of the row sitting silently until its mailbox TTL
    // dead-letters it. Unlike the readiness skip above this is a real dispatch
    // attempt, so it counts toward dispatch_attempts.
    await recordDispatchRetry(ctx, delivery, 'node socket send failed', { incrementAttempts: true });
    console.warn('[delivery.route] node send failed; delivery deferred', {
      workspace_id: ctx.workspaceId,
      node_id: locationNodeId,
      provider_name: providerName,
      agent_id: delivery.agentId,
      delivery_id: delivery.id,
    });
    return 'deferred';
  }

  if (locationType === 'via_node' && locationNodeId && nodeKind === 'http_push' && target) {
    const result = await dispatchHttpPush({ ctx, delivery, target, eventType, eventData, repliedIds, replyRequired, approvalNotice });
    if (result === 'delivered') {
      // A 2xx is the receiving software's own answer, not a socket write: it
      // counts as acceptance (`accepted_at`), so a parked send is answered
      // and the sender hears `delivered` with `accepted: true`.
      const transitioned = await deliveryEngine.markDeliveriesDelivered(ctx.db, ctx.workspaceId, [delivery.id], { accepted: true });
      repliedIds.push(...transitioned.replied);
      return transitioned.delivered.length > 0 ? 'accepted' : 'resent';
    }
    if (result === 'acked' || result === 'resent') return result;
    return 'deferred';
  }

  // No agent-owned realtime socket exists anymore. If a legacy/unbound row
  // reaches this point, leave it queued so a later node binding/replay can
  // deliver it instead of falsely marking it delivered.
  return 'noop';
}

async function routeDeliveryOutcomesForContext(
  ctx: RoutingContext,
  deliveries: DeliveryFanoutRecord[],
  eventType: string,
  eventData: Record<string, unknown>,
): Promise<void> {
  if (deliveries.length === 0) return;

  // Read the immutable message fact, scoped by the already-authorized delivery.
  // Do not infer it from event data, body, sender name or reply correlation.
  const messageIds = [...new Set(deliveries.map(delivery => delivery.messageId))];
  const messageFacts = new Map<string, { intent: boolean | null; approvalNotice: boolean }>();
  for (let offset = 0; offset < messageIds.length; offset += 50) {
    const rows = await ctx.db.select({ id: messages.id, intent: messages.replyRequired, metadata: messages.metadata }).from(messages)
      .where(and(eq(messages.workspaceId, ctx.workspaceId), inArray(messages.id, messageIds.slice(offset, offset + 50))));
    for (const row of rows) messageFacts.set(row.id, { intent: row.intent, approvalNotice: isApprovalDecisionNotice(row.metadata) });
  }
  const liveLocations = await resolveLiveLocations(ctx, deliveries);
  const recordedTargets = await resolveRecordedTargets(ctx, deliveries);
  const repliedIds: string[] = [];
  const settled = await Promise.allSettled(deliveries.map((delivery) => {
    const facts = messageFacts.get(delivery.messageId);
    return routeOneDeliveryOutcome(ctx, liveLocations, recordedTargets, delivery, eventType, eventData, repliedIds,
      facts?.intent, facts?.approvalNotice);
  }));
  await notifySendersForOutcomes(ctx, settled.flatMap((result, index) => (
    result.status === 'fulfilled' ? [{ deliveryId: deliveries[index]!.id, outcome: result.value }] : []
  )), repliedIds);
}

export async function routeDeliveryOutcomes(
  c: HonoContext,
  deliveries: DeliveryFanoutRecord[],
  eventType: string,
  eventData: Record<string, unknown>,
  opts: { workspaceId?: string } = {},
): Promise<void> {
  const ctx = routingContextFromHono(c, opts.workspaceId);
  // Socket delivery never waits on the long-poll signal: the notify runs
  // beside routing and is only awaited, bounded, once routing is done.
  const notified = notifyDeliveryWaiters(ctx, deliveries);
  await routeDeliveryOutcomesForContext(ctx, deliveries, eventType, eventData);
  await notified;
}

/** How long delivery routing's background work waits on a waiter notify. */
export const DELIVERY_WAITER_NOTIFY_TIMEOUT_MS = 2_000;

/**
 * Wake long-polls parked on these recipients (`GET /v1/deliveries?wait=`).
 * Never rejects: a failed or slow notify costs a parked poll latency, never a
 * delivery, so it is logged and abandoned after the timeout.
 */
async function notifyDeliveryWaiters(ctx: RoutingContext, deliveries: DeliveryFanoutRecord[]): Promise<void> {
  const waiters = ctx.engine.deliveryWaiters;
  if (!waiters || deliveries.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), DELIVERY_WAITER_NOTIFY_TIMEOUT_MS);
  });
  try {
    const outcome = await Promise.race([
      waiters.notify(ctx.workspaceId, [...new Set(deliveries.map((delivery) => delivery.agentId))]),
      timeout,
    ]);
    if (outcome === 'timeout') {
      console.warn('[delivery.route] delivery waiter notify timed out', {
        workspace_id: ctx.workspaceId,
        timeout_ms: DELIVERY_WAITER_NOTIFY_TIMEOUT_MS,
      });
    }
  } catch (err) {
    console.warn('[delivery.route] delivery waiter notify failed', {
      workspace_id: ctx.workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Redrive a single ws-node agent's queued backlog in ascending `seq` order,
 * serially, stopping at the first row that does not deliver.
 *
 * A `ws.node.v1` deliver frame whose `seq != received_up_to_seq + 1` is treated
 * by the broker as a Gap and is NOT injected (it waits for the missing earlier
 * seq), while the engine's `sendToProvider` returns `true` on a successful
 * socket write — so a naive concurrent/unordered redrive can mark a higher seq
 * "delivered" while the broker silently held it, stranding the row until
 * reconnect replay or the mailbox TTL. To avoid that we always redrive from the
 * agent's LOWEST queued seq regardless of the individual row's `next_attempt_at`
 * due-ness (matching {@link deliverPendingToNode}'s replay ordering): once ANY
 * of the agent's rows is due, the whole queued backlog is re-attempted in order.
 * The moment a row cannot be delivered (readiness skip or failed send —
 * `routeOneDeliveryOutcome` has already stamped it for the next retry) we stop,
 * so a later seq can never outrun an earlier undelivered one.
 */
async function redriveWsBacklogForAgent(
  ctx: RoutingContext,
  agentId: string,
  now: Date,
  wsBacklogLimit: number | undefined,
): Promise<void> {
  const backlog = await deliveryEngine.fetchQueuedWsBacklogEvents(
    ctx.db,
    ctx.workspaceId,
    agentId,
    { now, limit: wsBacklogLimit },
  );
  if (backlog.length === 0) return;

  const backlogDeliveries = backlog.map((event) => event.delivery);
  const liveLocations = await resolveLiveLocations(ctx, backlogDeliveries);
  const recordedTargets = await resolveRecordedTargets(ctx, backlogDeliveries);

  const outcomes: Array<{ deliveryId: string; outcome: DeliveryDispatchOutcome }> = [];
  const repliedIds: string[] = [];
  const freshSince = Math.floor(now.getTime() / 1000) - NODE_REDRIVE_INITIAL_GRACE_SECONDS;
  try {
    for (const event of backlog) {
      // A never-attempted row this young still belongs to its live dispatch,
      // which may already have sent it; stop here (in order) rather than send
      // it twice. A later sweep picks it up if that dispatch was lost.
      const createdAt = event.delivery.createdAt;
      if (event.delivery.nextAttemptAt == null && createdAt && Math.floor(createdAt.getTime() / 1000) > freshSince) break;
      const outcome = await routeOneDeliveryOutcome(
        ctx,
        liveLocations,
        recordedTargets,
        event.delivery,
        event.eventType,
        event.eventData,
        repliedIds,
        event.replyRequired,
      );
      outcomes.push({ deliveryId: event.delivery.id, outcome });
      if (outcome !== 'delivered' && outcome !== 'accepted' && outcome !== 'resent' && outcome !== 'probe_pull' && outcome !== 'skipped') break;
    }
  } finally {
    await notifySendersForOutcomes(ctx, outcomes, repliedIds);
  }
}

/**
 * Periodic redrive for queued node deliveries whose `next_attempt_at` is due (or
 * was never stamped). Covers http_push rows (their agent never connects to pull)
 * and ws-node rows whose single background dispatch was lost or failed.
 *
 * http_push rows are independent single-shot webhooks with no ordering
 * relationship, so they are dispatched concurrently per row (each re-routed
 * through {@link routeOneDeliveryOutcome}). ws-node rows for the same agent form
 * a monotonic `seq` stream that the broker injects in order, so they are grouped
 * per agent and redriven serially in ascending seq (see
 * {@link redriveWsBacklogForAgent}); different agents (and different nodes) are
 * still processed concurrently. Returns the number of due rows the sweep found.
 */
export async function sweepDueNodeDeliveries(
  engine: EngineDeps,
  opts: { workspaceId?: string; now?: Date; limit?: number; wsBacklogLimit?: number } = {},
): Promise<number> {
  const now = opts.now ?? new Date();
  const due = await deliveryEngine.fetchDueNodeDeliveryEvents(engine.db, {
    workspaceId: opts.workspaceId,
    limit: opts.limit,
    now,
  });

  const httpPushEvents: typeof due = [];
  const wsAgents: { workspaceId: string; agentId: string }[] = [];
  const seenWsAgents = new Set<string>();
  for (const event of due) {
    if (event.delivery.routeNodeKind === 'http_push') {
      httpPushEvents.push(event);
      continue;
    }
    // Collision-safe key: workspace and agent ids are free-form, so encode the
    // tuple rather than joining on a separator (matches groupByNodeProvider).
    const key = JSON.stringify([event.workspaceId, event.delivery.agentId]);
    if (seenWsAgents.has(key)) continue;
    seenWsAgents.add(key);
    wsAgents.push({ workspaceId: event.workspaceId, agentId: event.delivery.agentId });
  }

  const tasks = [
    ...httpPushEvents.map((event) => () => (
      routeDeliveryOutcomesForContext(
        { db: engine.db, workspaceId: event.workspaceId, engine },
        [event.delivery],
        event.eventType,
        event.eventData,
      )
    )),
    ...wsAgents.map((agent) => () => (
      redriveWsBacklogForAgent(
        { db: engine.db, workspaceId: agent.workspaceId, engine },
        agent.agentId,
        now,
        opts.wsBacklogLimit,
      )
    )),
  ];
  // A single cron must not fan out up to 50 simultaneous D1-heavy dispatch
  // pipelines. Preserve independent failure handling and per-agent ordering.
  await settlePool(tasks, 4);
  return due.length;
}

/**
 * @deprecated Renamed to {@link sweepDueNodeDeliveries}, which also sweeps queued
 * ws-node rows. Kept as a thin alias because relaycast-cloud's cron imports this
 * name; delete once that host migrates.
 */
export const sweepDueHttpPushDeliveries = sweepDueNodeDeliveries;

/** Dispatch one `delivery.failed` event per undeliverable notice as a single bounded batch. */
async function notifyDeliveryFailures(
  engine: EngineDeps,
  notices: deliveryEngine.DeliveryFailureNotice[],
): Promise<void> {
  if (notices.length === 0) return;
  const notifications = notices.map((notice) => ({
    workspaceId: notice.workspace_id,
    agentId: notice.sender_agent_id,
    data: {
      delivery_id: notice.delivery_id,
      message_id: notice.message_id,
      target_agent_id: notice.target_agent_id,
      target_agent_name: notice.target_agent_name,
      seq: notice.seq,
      reason: notice.reason,
      error: notice.error,
      retryable: notice.retryable,
    },
  }));
  await publishEventsToAgents(
    { db: engine.db, engine },
    notifications.map((notification) => ({
      workspaceId: notification.workspaceId,
      agentId: notification.agentId,
      type: 'delivery.failed',
      data: notification.data,
    })),
  );
}

/**
 * Scheduled TTL expiry maintenance. One invocation advances through a bounded
 * number of small D1-safe statements, then batches the best-effort failure
 * fanout so increasing the drain rate does not multiply D1 reads per notice.
 */
async function advanceMentionIndex(engine: { db?: EngineDeps['db'] }): Promise<void> {
  if (!engine.db) return;
  try {
    await backfillMessageMentionFts(engine.db);
  } catch (error) {
    // Mention catch-up is maintenance. A failed page must not skip the
    // delivery sweep that this call exists to run.
    console.warn('[delivery.sweep] mention index backfill failed; continuing delivery sweep', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function sweepExpiredDeliveries(
  engine: EngineDeps,
  opts: { workspaceId?: string; now?: Date; maxBatches?: number } = {},
): Promise<number> {
  await advanceMentionIndex(engine);
  const now = opts.now ?? new Date();
  const requestedMaxBatches = opts.maxBatches ?? DELIVERY_EXPIRY_MAX_BATCHES;
  const maxBatches = Number.isFinite(requestedMaxBatches)
    ? Math.min(Math.max(Math.floor(requestedMaxBatches), 1), DELIVERY_EXPIRY_MAX_BATCHES)
    : DELIVERY_EXPIRY_MAX_BATCHES;
  let expiredCount = 0;
  for (let batchNumber = 0; batchNumber < maxBatches; batchNumber++) {
    const batch = await deliveryEngine.expireDueDeliveryBatch(engine.db, opts.workspaceId, now);
    expiredCount += batch.expiredCount;
    // Flush every committed batch before another state transition can fail.
    // Otherwise a later D1 error would strand already-dead-lettered rows with
    // notices held only in this invocation's memory.
    await notifyDeliveryFailures(engine, batch.notices);
    if (batch.expiredCount < deliveryEngine.DELIVERY_EXPIRY_BATCH_SIZE) break;
  }
  return expiredCount;
}

/** Same per-invocation bound as the TTL sweep; see `sweepExpiredDeliveries`. */
export const UNREACHABLE_DELIVERY_MAX_BATCHES = DELIVERY_EXPIRY_MAX_BATCHES;

/**
 * Scheduled unreachable-target drain. Dead-letters active deliveries whose
 * routing node has been offline past `offlineGraceMs`, flushing every batch's
 * `delivery.failed` notices before the next transition so an interrupted run
 * cannot strand dead-lettered rows whose senders were never told.
 */
export async function sweepUnreachableDeliveries(
  engine: EngineDeps,
  opts: { workspaceId?: string; offlineGraceMs?: number; now?: Date; maxBatches?: number } = {},
): Promise<number> {
  await advanceMentionIndex(engine);
  const now = opts.now ?? new Date();
  const requestedMaxBatches = opts.maxBatches ?? UNREACHABLE_DELIVERY_MAX_BATCHES;
  const maxBatches = Number.isFinite(requestedMaxBatches)
    ? Math.min(Math.max(Math.floor(requestedMaxBatches), 1), UNREACHABLE_DELIVERY_MAX_BATCHES)
    : UNREACHABLE_DELIVERY_MAX_BATCHES;
  let expiredCount = 0;
  for (let batchNumber = 0; batchNumber < maxBatches; batchNumber++) {
    const batch = await deliveryEngine.deadLetterUnreachableDeliveryBatch(
      engine.db,
      opts.workspaceId,
      opts.offlineGraceMs,
      now,
    );
    expiredCount += batch.expiredCount;
    await notifyDeliveryFailures(engine, batch.notices);
    if (batch.expiredCount < deliveryEngine.DELIVERY_EXPIRY_BATCH_SIZE) break;
  }
  return expiredCount;
}

/**
 * Tell the senders of `deliveryIds` that the recipient explicitly answered
 * (`delivery.replied` with the reply's id). The send that carried the reply
 * (a DM's `reply_to_message_id`, a thread reply's parent) already marked the
 * rows in its own atomic unit (`buildReplyLinkWrite`), so only this
 * notification is best-effort. A row still `queued` kept the reply as a
 * pending link and is not among the ids; its transition out of `queued`
 * applies and reports it.
 */
export async function notifyRepliedDeliveries(c: HonoContext, deliveryIds: readonly string[] | undefined): Promise<void> {
  if (!deliveryIds || deliveryIds.length === 0) return;
  const ctx = routingContextFromHono(c);
  await notifySenderDeliveryReceipts({ db: ctx.db, engine: ctx.engine }, ctx.workspaceId, [...deliveryIds], 'replied');
}

export async function notifyDeliveryRejections(
  c: HonoContext,
  senderAgentId: string,
  rejections: DeliveryRejectionRecord[],
  workspaceIdOverride?: string,
): Promise<void> {
  if (rejections.length === 0) return;
  for (const rejection of rejections) {
    await fanoutToAgents(c, [senderAgentId], 'delivery.failed', {
      delivery_id: null,
      message_id: rejection.messageId,
      target_agent_id: rejection.agentId,
      target_agent_name: rejection.agentName,
      reason: rejection.reason,
      error: rejection.error,
      retryable: rejection.retryable,
    }, workspaceIdOverride);
  }
}
