import { sql, type SQL } from 'drizzle-orm';
import * as sqlx from '../db/sqlx.js';
import { agentRecoveryCredentials, agents } from '../db/tables.js';

/**
 * Match Cloud's Connect host/guest registration and parseConnectId contract.
 * The cloud machine prefix is shared with other hosted agents. Metadata is a
 * routing hint only, never proof of ownership. Use one predicate for writes,
 * live dispatch and socket revalidation so those decisions cannot diverge.
 */
export function isRelayConnectProbePullSql(db: sqlx.DialectSource): SQL<boolean> {
  const metadata = agents.metadata;
  const id = sqlx.jsonGet(db, metadata, '$.connect_id');
  const pg = sqlx.dialectOf(db) === 'pg';
  // PostgreSQL stores jsonb. On SQLite invalid legacy text must not abort
  // another recipient's fanout. CASE guards extraction even if terms reorder.
  const invalid = pg ? sql.empty() : sql`WHEN NOT ${sqlx.jsonValid(db, metadata)} THEN FALSE`;
  // A fleet claim can outlive its implicit direct node. Deleting that node
  // clears the origin FK and a later claim can replace it with a broker id.
  // Cloud registers a recovery credential in the same transaction as the
  // participant. Its enrollment belongs to the agent, independent of nodes.
  const registered = sql`CASE WHEN ${agents.originNodeId} = 'node_direct_' || ${agents.id} THEN TRUE
    ELSE EXISTS (SELECT 1 FROM ${agentRecoveryCredentials}
      WHERE ${agentRecoveryCredentials.workspaceId} = ${agents.workspaceId}
        AND ${agentRecoveryCredentials.agentId} = ${agents.id}) END`;
  return sql<boolean>`CASE
    ${invalid}
    WHEN ${sqlx.jsonGet(db, metadata, '$.source')} = 'cloud-relay-connect'
      AND ${sqlx.jsonGet(db, metadata, '$.role')} IN ('host', 'guest')
      AND ${sqlx.jsonType(db, metadata, '$.connect_id')} IN ('text', 'string')
      AND length(${id}) BETWEEN 32 AND 64
      AND ${sqlx.isBase64UrlToken(db, id)}
    THEN ${registered} ELSE FALSE END`;
}
