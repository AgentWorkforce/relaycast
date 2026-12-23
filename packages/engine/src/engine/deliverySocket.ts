import { inPgTransaction } from '../db/sqlx.js';
import { workspaceBatch } from './pgWorkspaceBatch.js';
import { and, eq, gt, inArray, lte, not, or, sql } from 'drizzle-orm';
import { agents, deliveries } from '../db/tables.js';
import type { EngineDb } from '../ports/database.js';
import type { DurableDeliveryBatchResult, DurableDeliveryFrame } from '../ports/realtime.js';
import { markDeliveriesDelivered } from './delivery.js';
import { isRelayConnectProbePullSql } from './connectDelivery.js';
import { serializeNodeDeliveryOp } from './deliveryLock.js';

// Channel fanout writes one frame per node. Share the existing atomic
// transition, retaining the same 50-row bound as markDeliveriesDelivered.
const markSocketPage = workspaceBatch<string, boolean>(50, 2, async (db, workspace, ids) => {
  const { delivered, replied } = await markDeliveriesDelivered(db, workspace, ids);
  const replies = new Set(replied);
  return new Map(delivered.map(id => [id, replies.has(id)]));
});

async function markSent(db: EngineDb, workspace: string, ids: string[]) {
  if (db.engineDialect !== 'pg' || ids.length !== 1 || inPgTransaction(db)) {
    return markDeliveriesDelivered(db, workspace, ids);
  }
  const id = ids[0]!;
  const replied = await markSocketPage(db, workspace, id, id);
  return { delivered: replied === undefined ? [] : [id], replied: replied ? [id] : [] };
}

/** Shared owner implementation for local adapters and out-of-process owners. */
export function sendDurableDeliveryBatch(
  db: EngineDb,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  frames: readonly DurableDeliveryFrame[],
  write: (item: DurableDeliveryFrame) => Promise<boolean>,
): Promise<DurableDeliveryBatchResult> {
  if (frames.length > 50) throw new Error('durable delivery page exceeds 50 frames');
  const ids = new Set<string>();
  for (const { frame } of frames) {
    if (frame.type !== 'deliver' || !frame.delivery_id || !frame.agent_id || !frame.msg_id
      || !Number.isSafeInteger(frame.seq) || frame.seq <= 0 || ids.has(frame.delivery_id)) {
      throw new Error('invalid durable delivery page');
    }
    ids.add(frame.delivery_id);
  }
  return serializeNodeDeliveryOp(workspaceId, nodeId, async () => {
    const sent: string[] = [];
    let interrupted = false;
    for (const item of frames) {
      const frame = item.frame;
      const ownership = and(
        eq(deliveries.workspaceId, workspaceId), eq(deliveries.id, frame.delivery_id),
        eq(deliveries.agentId, frame.agent_id), eq(deliveries.messageId, frame.msg_id),
        eq(deliveries.seq, frame.seq), eq(agents.name, frame.agent),
        // A probe may take ownership while a live or replay batch is in flight.
        not(isRelayConnectProbePullSql(db)),
        item.route === 'recorded'
          ? eq(deliveries.routeNodeId, nodeId)
          : and(eq(agents.locationType, 'via_node'), eq(agents.locationNodeId, nodeId)),
        sql`COALESCE(${agents.providerName}, 'default') = ${providerName}`,
      );
      const now = Math.floor(Date.now() / 1000);
      const unexpired = sql`(${deliveries.expiresAt} IS NULL OR ${deliveries.expiresAt} > ${now})`;
      const expired = sql`${deliveries.expiresAt} IS NOT NULL AND ${deliveries.expiresAt} <= ${now}`;
      const [current] = await db.select({ id: deliveries.id }).from(deliveries)
        .innerJoin(agents, and(eq(agents.id, deliveries.agentId), eq(agents.workspaceId, deliveries.workspaceId)))
        .where(and(ownership, unexpired,
          inArray(deliveries.status, item.replay ? ['queued', 'delivered'] : ['queued', 'delivered', 'acked']),
          or(gt(deliveries.seq, agents.deliveryAckSeq), eq(deliveries.status, 'acked')),
        )).limit(1);
      if (!current) {
        // Replay hydration may precede an ACK or TTL expiry. Skip those exact,
        // still-owned rows (including a completed TTL sweep) and continue the
        // suffix without writing/marking them.
        // Missing/changed identity or route and unsupported statuses interrupt.
        // The existing covered-active rule still requires an unexpired row.
        // Explicit live recorded-route retries keep their existing behavior;
        // already-acked resends remain accepted by the current predicate above.
        const skippable = or(
          // An exact ACK is already terminal even when its TTL has elapsed.
          // Only replay skips it; explicit live resends remain supported.
          item.replay ? eq(deliveries.status, 'acked') : undefined,
          item.replay ? and(expired, inArray(deliveries.status, ['queued', 'delivered', 'dead_lettered'])) : undefined,
          item.route === 'recorded' ? undefined : and(unexpired,
            inArray(deliveries.status, ['queued', 'delivered']),
            lte(deliveries.seq, agents.deliveryAckSeq)),
        );
        const [covered] = !skippable ? [] : await db.select({ id: deliveries.id }).from(deliveries)
          .innerJoin(agents, and(eq(agents.id, deliveries.agentId), eq(agents.workspaceId, deliveries.workspaceId)))
          .where(and(ownership, skippable)).limit(1);
        if (covered) continue;
        interrupted = true; break;
      }
      // The adapter retains its readiness, liveness, projection and actual
      // selected-socket checks. It must not enter the node-control queue here.
      if (!await write(item)) { interrupted = true; break; }
      sent.push(frame.delivery_id);
    }
    // Keep the barrier until this commit settles. An exception preserves the
    // existing sent-but-uncommitted replay uncertainty; it is not a success.
    const changed = await markSent(db, workspaceId, sent);
    return { sent, delivered: changed.delivered, replied: changed.replied, interrupted };
  });
}
