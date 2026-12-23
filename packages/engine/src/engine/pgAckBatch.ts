import { workspaceBatch } from './pgWorkspaceBatch.js';
import { sql, type SQL } from 'drizzle-orm';
import { runAtomicWrites, type AtomicWrite, type EngineDb } from '../ports/database.js';
import * as sqlx from '../db/sqlx.js';

interface Candidate {
  agentId: string;
  nodeId: string;
  providerName: string;
  agentName: string;
  deliveryId: string;
  seq: number;
  current?: () => boolean;
}
type Result = { id: string; agent_id: string; replied: boolean };
function statement(tx: EngineDb, query: SQL, rejected: (error: unknown) => void): AtomicWrite {
  return {
    getSQL: () => query,
    then(yes, no) { return sqlx.all(tx, query).catch(error => {
      rejected(error);
      throw error;
    }).then(yes, no); },
  };
}

/** Only consecutive single-row cumulative ACKs from distinct agents.
 * No cross-workspace joins. No caller-supplied cursor jumps. */
async function settle(db: EngineDb, workspace: string, candidates: Candidate[]) {
  let failedStatement: { error: unknown } | undefined;
  const results = await runAtomicWrites(db, tx => {
    failedStatement = undefined;
    const lazy = (query: SQL) => statement(tx, query, error => { failedStatement = { error }; });
    const active = candidates.filter(c => !c.current || c.current());
    if (!active.length) return [];
    const input = sql`requested(agent_id, node_id, provider, name, delivery_id, seq) AS (VALUES
      ${sql.join(active.map(c => sql`(${c.agentId}::text, ${c.nodeId}::text, ${c.providerName}::text,
        ${c.agentName}::text, ${c.deliveryId}::text, ${c.seq}::bigint)`), sql`,`)})`;
    const now = sqlx.now(tx);
    // Keep allocation's agent-first lock order. Separate statements ensure a
    // fresh snapshot after each lock wait, even across different PG clients.
    return [
      lazy(sql`WITH ${input}
        SELECT a.id FROM agents a JOIN requested r ON r.agent_id = a.id
        WHERE a.workspace_id = ${workspace} ORDER BY a.id FOR NO KEY UPDATE OF a`),
      lazy(sql`WITH ${input}
        SELECT d.id FROM deliveries d JOIN requested r ON d.agent_id = r.agent_id
        WHERE d.workspace_id = ${workspace} AND d.seq <= r.seq
          AND d.status NOT IN ('acked','dead_lettered')
        ORDER BY d.id FOR NO KEY UPDATE OF d`),
      lazy(sql`WITH ${input}, eligible AS MATERIALIZED (
        SELECT d.id, d.agent_id, d.message_id, m.channel_id, d.seq,
          (d.reply_message_id IS NOT NULL AND d.replied_at IS NULL) AS replied
        FROM requested r JOIN agents a ON a.id = r.agent_id
        JOIN deliveries d ON d.id = r.delivery_id AND d.agent_id = a.id AND d.seq = r.seq
        JOIN messages m ON m.id = d.message_id AND m.workspace_id = d.workspace_id
        WHERE a.workspace_id = ${workspace} AND d.workspace_id = a.workspace_id
          AND a.name = r.name AND a.location_type = 'via_node' AND a.location_node_id = r.node_id
          AND COALESCE(a.provider_name,'default') = r.provider
          AND d.status = 'delivered' AND a.delivery_ack_seq = r.seq - 1 AND a.delivery_seq >= r.seq
          AND NOT EXISTS (SELECT 1 FROM deliveries p
            WHERE p.workspace_id = d.workspace_id AND p.agent_id = a.id AND p.seq < d.seq
              AND p.status NOT IN ('acked','dead_lettered'))
      ), settled AS (
        UPDATE deliveries d SET status = 'acked', next_attempt_at = NULL, last_dispatch_error = NULL,
          accepted_at = COALESCE(d.accepted_at,${now}), acked_at = ${now}, updated_at = ${now},
          replied_at = CASE WHEN e.replied THEN ${now} ELSE d.replied_at END
        FROM eligible e WHERE d.id = e.id AND d.workspace_id = ${workspace} AND d.status = 'delivered'
        RETURNING e.*
      ), receipts AS (
        INSERT INTO read_receipts (message_id,agent_id,read_at)
        SELECT message_id,agent_id,${now} FROM settled ON CONFLICT DO NOTHING
      ), channel_reads AS (
        UPDATE channel_members c SET last_read_id = s.message_id FROM settled s
        WHERE c.channel_id = s.channel_id AND c.agent_id = s.agent_id
          AND (c.last_read_id IS NULL OR c.last_read_id::numeric < s.message_id::numeric)
      ), dm_reads AS (
        UPDATE dm_participants p SET last_read_id = s.message_id
        FROM settled s JOIN dm_conversations c ON c.channel_id = s.channel_id
        WHERE c.workspace_id = ${workspace} AND p.conversation_id = c.id
          AND p.agent_id = s.agent_id AND p.left_at IS NULL
          AND (p.last_read_id IS NULL OR p.last_read_id::numeric < s.message_id::numeric)
      )
      UPDATE agents a SET delivery_ack_seq = s.seq, last_seen = ${now}
      FROM settled s WHERE a.id = s.agent_id AND a.workspace_id = ${workspace}
      RETURNING s.id, s.agent_id, s.replied`),
    ];
  }, { requireAtomic: true }).catch(error => {
    // A statement rejection aborts this transaction before COMMIT. Let each
    // recipient retry through its independent guarded page. Never replay an
    // ambiguous commit or a connection acquisition failure.
    if (candidates.length > 1 && failedStatement && failedStatement.error === error) return [];
    throw error;
  });
  const settled = (results[2] ?? []) as Result[];
  return new Map(settled.map(r => [r.agent_id, r]));
}

const groupedAck = workspaceBatch(24, 3, settle);

export function batchNextAck(db: EngineDb, workspace: string, c: Candidate) {
  return groupedAck(db, workspace, c.agentId, c);
}

type Request = Omit<Candidate, 'deliveryId'>;

// Resolve the exact next row under the socket owner's barrier, before opening
// any write transaction. The transaction independently rechecks this snapshot.
const findNext = workspaceBatch(32, 2, async (db, workspace, inputs: Request[]) => {
  const values = sql.join(inputs.map(c => sql`(${c.agentId}::text, ${c.nodeId}::text,
    ${c.providerName}::text, ${c.agentName}::text, ${c.seq}::bigint)`), sql`,`);
  const rows = await sqlx.all(db, sql`WITH requested(agent_id,node_id,provider,name,seq) AS (VALUES ${values})
    SELECT a.id AS agent_id, d.id AS delivery_id FROM requested r JOIN agents a ON a.id = r.agent_id
    JOIN deliveries d ON d.workspace_id = a.workspace_id AND d.agent_id = a.id AND d.seq = r.seq
    JOIN messages m ON m.id = d.message_id AND m.workspace_id = d.workspace_id
    WHERE a.workspace_id = ${workspace} AND a.name = r.name AND a.location_type = 'via_node'
      AND a.location_node_id = r.node_id AND COALESCE(a.provider_name,'default') = r.provider
      AND a.delivery_ack_seq = r.seq - 1 AND a.delivery_seq >= r.seq AND d.status = 'delivered'`) as { agent_id: string; delivery_id: string }[];
  return new Map(rows.map(row => [row.agent_id, row.delivery_id]));
});

export async function tryNextAck(db: EngineDb, workspace: string, input: Request) {
  const deliveryId = await findNext(db, workspace, input.agentId, input);
  return deliveryId ? batchNextAck(db, workspace, { ...input, deliveryId }) : undefined;
}
