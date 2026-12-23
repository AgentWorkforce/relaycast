import { sql, type SQL } from 'drizzle-orm';
import * as sqlx from '../db/sqlx.js';
import { agents } from '../db/tables.js';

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
  const matches = sql<boolean>`COALESCE(
    ${sqlx.jsonGet(db, metadata, '$.role')} IN ('host', 'guest')
    AND ${sqlx.jsonType(db, metadata, '$.connect_id')} IN ('text', 'string')
    AND length(${id}) BETWEEN 32 AND 64
    AND ${sqlx.isBase64UrlToken(db, id)}, FALSE)`;
  // PostgreSQL stores jsonb. On SQLite invalid legacy text must not abort
  // another recipient's fanout. CASE guards extraction even if terms reorder.
  const invalid = pg ? sql.empty() : sql`WHEN NOT ${sqlx.jsonValid(db, metadata)} THEN FALSE`;
  // Workspace registration mints this reserved origin. A later fleet claim
  // can change the current node, but a broker-spawned agent has another origin.
  return sql<boolean>`CASE
    WHEN ${agents.originNodeId} IS NULL OR ${agents.originNodeId} <> 'node_direct_' || ${agents.id} THEN FALSE
    ${invalid}
    WHEN ${sqlx.jsonGet(db, metadata, '$.source')} = 'cloud-relay-connect' THEN ${matches}
    ELSE FALSE END`;
}
