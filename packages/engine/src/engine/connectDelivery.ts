import { and, eq, exists, inArray, isNull, not, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import * as sqlx from '../db/sqlx.js';
import { agentIdentityAudit, agents, deliveries, nodes } from '../db/tables.js';
import type { EngineDb } from '../ports/database.js';

// The audit key is unique per engine-issued identity. Keep the lookup a primary
// key seek, independent of how many recovery/rotation events the agent has.
function directOriginAuditId() {
  return sql<string>`'aid_direct_origin_' || ${agents.id}`;
}

/** Archive only the agent's own direct origin before the FK clears it. */
export function preserveDirectOrigin(
  db: EngineDb, workspaceId: string, agentId: string, nodeId: string, nodeStillDeletable: SQL,
) {
  return sqlx.insertSelect(db, agentIdentityAudit, db.select({
    id: directOriginAuditId(),
    workspaceId: agents.workspaceId,
    agentId: agents.id,
    agentName: agents.name,
    action: sql<string>`'direct_origin_preserved'`,
    authority: sql<string>`'workspace_admin'`,
    actor: sql<string>`'workspace'`,
    reason: sql<string>`'implicit direct node deletion'`,
    sessionRef: sql<null>`NULL`,
    nodeId: agents.originNodeId,
    originActor: sql<string>`'engine'`,
    createdAt: sql<Date>`${sqlx.now(db)}`,
  }).from(agents).where(and(
    eq(agents.workspaceId, workspaceId), eq(agents.id, agentId),
    eq(agents.originNodeId, nodeId), nodeStillDeletable,
  )), { onConflictDoNothing: true });
}

/**
 * Match Cloud's Connect host/guest registration and parseConnectId contract.
 * The cloud machine prefix is shared with other hosted agents. Metadata is a
 * routing hint only, never proof of ownership. Use one predicate for writes,
 * live dispatch and socket revalidation so those decisions cannot diverge.
 */
export function isRelayConnectProbePullSql(db: sqlx.DialectSource, metadata: SQLWrapper = agents.metadata): SQL<boolean> {
  const id = sqlx.jsonGet(db, metadata, '$.connect_id');
  const pg = sqlx.dialectOf(db) === 'pg';
  // PostgreSQL stores jsonb. On SQLite invalid legacy text must not abort
  // another recipient's fanout. CASE guards extraction even if terms reorder.
  const invalid = pg ? sql.empty() : sql`WHEN NOT ${sqlx.jsonValid(db, metadata)} THEN FALSE`;
  // A fleet claim can outlive its implicit direct node. Deleting that node
  // clears the origin FK and a later claim can replace it with a broker id.
  // A recovery credential proves nothing about where the agent registered.
  const registered = sql`CASE WHEN ${agents.originNodeId} = 'node_direct_' || ${agents.id} THEN TRUE
    ELSE EXISTS (SELECT 1 FROM ${agentIdentityAudit}
      WHERE ${agentIdentityAudit.id} = ${directOriginAuditId()}
        AND ${agentIdentityAudit.workspaceId} = ${agents.workspaceId}
        AND ${agentIdentityAudit.agentId} = ${agents.id}
        AND ${agentIdentityAudit.nodeId} = 'node_direct_' || ${agents.id}
        AND ${agentIdentityAudit.action} = 'direct_origin_preserved') END`;
  return sql<boolean>`CASE
    ${invalid}
    WHEN ${sqlx.jsonGet(db, metadata, '$.source')} = 'cloud-relay-connect'
      AND ${sqlx.jsonGet(db, metadata, '$.role')} IN ('host', 'guest')
      AND ${sqlx.jsonType(db, metadata, '$.connect_id')} IN ('text', 'string')
      AND length(${id}) BETWEEN 32 AND 64
      AND ${sqlx.isBase64UrlToken(db, id)}
    THEN ${registered} ELSE FALSE END`;
}

function routingFields(metadata: Record<string, unknown>) {
  const { source, role, connect_id } = metadata;
  return sql`${JSON.stringify({ source, role, connect_id })}`;
}

const routeKeys = ['source', 'role', 'connect_id'] as const;

export function couldLeaveConnect(snapshot?: Record<string, unknown>, patch?: Record<string, unknown>) {
  return snapshot?.source === 'cloud-relay-connect' && patch !== undefined
    && routeKeys.some(key => Object.hasOwn(patch, key) && patch[key] !== snapshot[key]);
}

/** Even a skills-only PATCH merges a snapshot containing the route fields. */
export function sameConnectMetadata(db: EngineDb, snapshot: Record<string, unknown>) {
  const previous = routingFields(snapshot);
  return and(...routeKeys.flatMap(key => {
    const path = { bind: `$.${key}` };
    // PostgreSQL text extraction alone conflates a numeric ID with a string.
    return [
      sqlx.isNotDistinct(db, sqlx.jsonType(db, agents.metadata, path), sqlx.jsonType(db, previous, path)),
      sqlx.isNotDistinct(db, sqlx.jsonGet(db, agents.metadata, path), sqlx.jsonGet(db, previous, path)),
    ];
  }));
}

/** Compare the same fields before the write and again before immediate replay. */
export function nodesAfterConnectHandoff(
  db: EngineDb, workspaceId: string, agentId: string, previous: Record<string, unknown>,
) {
  return handoffNodes(db, workspaceId, agentId, routingFields(previous), agents.metadata);
}

function handoffNodes(
  db: EngineDb, workspaceId: string, agentId: string, before: SQLWrapper, after: SQLWrapper, updateGuard?: SQL,
) {
  return db.select({ id: nodes.id, providerName: agents.providerName })
    .from(agents)
    .innerJoin(nodes, and(eq(nodes.id, agents.locationNodeId), eq(nodes.workspaceId, workspaceId)))
    .where(and(
      eq(agents.workspaceId, workspaceId), eq(agents.id, agentId),
      eq(agents.locationType, 'via_node'), inArray(nodes.kind, ['ws', 'fleet_ws', 'direct_ws']),
      updateGuard, isRelayConnectProbePullSql(db, before), not(isRelayConnectProbePullSql(db, after)),
    ));
}

/**
 * Commit the retry with the metadata change, before attempting socket I/O.
 * Queue a WebSocket transport without pinning a node ID. A recorded route
 * would let the old node receive the retry after a provider handoff. Instead
 * the ordered sweep resolves and rechecks the live binding at socket write.
 */
export function scheduleConnectHandoffRetry(
  db: EngineDb, workspaceId: string, agentId: string, next: Record<string, unknown>,
  updateGuard: SQL,
) {
  return db.update(deliveries).set({
    locationType: 'via_node',
    routeNodeKind: 'ws',
    deliveryAdapter: 'ws.node.v1',
    nextAttemptAt: new Date(Date.now() + 30_000),
    updatedAt: new Date(),
  }).where(and(
    eq(deliveries.workspaceId, workspaceId), eq(deliveries.agentId, agentId),
    eq(deliveries.status, 'queued'), eq(deliveries.locationType, 'self_connected'),
    isNull(deliveries.locationNodeId), isNull(deliveries.routeNodeId), isNull(deliveries.routeNodeKind),
    exists(handoffNodes(db, workspaceId, agentId, agents.metadata, routingFields(next), updateGuard)),
  ));
}
