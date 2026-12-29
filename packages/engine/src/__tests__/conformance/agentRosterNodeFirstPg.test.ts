import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_LIVENESS_TTL_MS } from '../../engine/agent.js';
import { NODE_ONLINE_CANDIDATE_RECENCY_MS } from '../../engine/node.js';
import { pgTempTableDdl } from './pgSnapshotDdl.js';

// The PostgreSQL statement behind listAgents(status=active) under node
// authority. setupFiles binds the process to 'sqlite', so this imports a fresh
// module graph and binds it to 'pg' over a client that records each query and
// answers with no rows. No server is needed to render the statement; the plan
// assertions run only against a scratch server you point it at:
//   RELAYCAST_PG_EXPLAIN_URL=postgres://… npx vitest run src/__tests__/conformance/agentRosterNodeFirstPg.test.ts
// They work in temporary tables built from the latest migrations-pg snapshot
// (pgSnapshotDdl.ts; they shadow any real ones) inside a transaction that is
// rolled back, so nothing persists and no migration runs.
//
// NOW is a quarter second past a whole second, so both cutoffs are fractional
// and PostgreSQL gets their ceilings (sqlx.secondsBound).
const NOW = 1_800_000_000_250;
const TTL_CUTOFF = (NOW - AGENT_LIVENESS_TTL_MS) / 1_000;
const CHECKPOINT_CUTOFF = (NOW - NODE_ONLINE_CANDIDATE_RECENCY_MS) / 1_000;

async function renderActiveRead() {
  vi.resetModules();
  const { brandPgEngineDb } = await import('../../adapters/postgres/engineDb.js');
  const { listAgents } = await import('../../engine/agent.js');
  const { configureNodeLiveness } = await import('../../ports/nodeLiveness.js');
  const queries: Array<{ text: string; values: unknown[] }> = [];
  const client = {
    query: async (config: string | { text: string; values?: unknown[] }, params?: unknown[]) => {
      const text = typeof config === 'string' ? config : config.text;
      queries.push({ text, values: params ?? (typeof config === 'string' ? [] : config.values ?? []) });
      return { rows: [], fields: [], rowCount: 0, command: 'SELECT' };
    },
  };
  const db = brandPgEngineDb(drizzle(client as unknown as pg.Pool));
  configureNodeLiveness(db, { inspect: async () => ({ status: 'offline', providers: [] }) });
  expect(await listAgents(db, 'ws_pg', 'active')).toEqual([]);
  expect(queries).toHaveLength(1);
  return queries[0];
}

describe('listAgents(status=active) on PostgreSQL', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders three UNION ALL arms with a loose scan over hosting nodes and whole-second bigint bounds', async () => {
    const { text, values } = await renderActiveRead();
    expect(Number.isInteger(TTL_CUTOFF)).toBe(false);
    expect(Number.isInteger(CHECKPOINT_CUTOFF)).toBe(false);
    // Two arm joins from drizzle (lowercase) plus the recursive CTE's own UNION ALL.
    expect(text.match(/\) union all \(/g)).toHaveLength(2);
    expect(text.match(/\bUNION ALL\b/g)).toHaveLength(1);
    expect(text).toMatch(/WITH RECURSIVE "hosts"\("id"\) AS \(/);
    expect(text).toMatch(/SELECT min\("h"\."location_node_id"\) FROM "agents" "h" WHERE "h"\."workspace_id" = \$\d+/);
    expect(text).toMatch(/"h"\."location_node_id" > "hosts"\."id"/);
    // Every seconds comparison binds a bigint: a numeric bound would cast the
    // indexed column and leave the range to a filter.
    const bound = (pattern: string) => Number(values[Number(new RegExp(`${pattern} \\$(\\d+)::bigint`).exec(text)?.[1]) - 1]);
    expect(bound('"agents"\\."last_seen" >=')).toBe(Math.ceil(TTL_CUTOFF));
    expect(bound('"agents"\\."last_seen" <')).toBe(Math.ceil(TTL_CUTOFF));
    expect(bound('"c"\\."last_heartbeat_at" >=')).toBe(Math.ceil(CHECKPOINT_CUTOFF));
    expect(bound('"nodes"\\."last_heartbeat_at" >=')).toBe(Math.ceil(CHECKPOINT_CUTOFF));
    expect(text).not.toContain('::numeric');
    expect(values.filter(value => typeof value === 'number').every(Number.isInteger)).toBe(true);
    expect(text).toMatch(/"agents"\."status" \|\| '' IN \(\$\d+, \$\d+\)/);
    expect(text).not.toContain('?');
    expect(values.filter(value => value === 'active')).toHaveLength(3);
    expect(values.filter(value => value === 'ws_pg')).toHaveLength(5);
    expect(values).toHaveLength(15);
  });

  it.skipIf(!process.env.RELAYCAST_PG_EXPLAIN_URL)('seeks every arm by index condition, removes almost nothing, and returns the exact rows at fractional cutoffs', async () => {
    const { text, values } = await renderActiveRead();
    const params = values.map(value => value === 'ws_pg' ? 'ws_0' : value);
    const client = new pg.Client({ connectionString: process.env.RELAYCAST_PG_EXPLAIN_URL });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(`${pgTempTableDdl('nodes')};\n${pgTempTableDdl('agents')}`);
      // 100 workspaces, each with 2 live nodes, 20 dead ones and 3,000 stored
      // active hosted rows: 5 fresh and 5 quiet on the live nodes, the rest
      // quiet for a day on the dead ones.
      const fresh = Math.floor(NOW / 1_000);
      const dead = fresh - 30 * 86_400;
      await client.query(`
        INSERT INTO nodes (id, workspace_id, name, token_hash, status, last_heartbeat_at)
        SELECT 'nd_' || w || '_' || k, 'ws_' || w, 'n' || k, 'nh_' || w || '_' || k, CASE WHEN k < 2 THEN 'online' ELSE 'offline' END,
          CASE WHEN k < 2 THEN $1::bigint ELSE $2::bigint END
        FROM generate_series(0, 99) w, generate_series(0, 21) k`, [fresh, dead]);
      await client.query(`
        INSERT INTO agents (id, workspace_id, name, token_hash, status, location_type, location_node_id, last_seen)
        SELECT 'ag_' || w || '_' || i, 'ws_' || w, 'a' || i, 'ah_' || w || '_' || i, 'active', 'via_node',
          'nd_' || w || '_' || CASE WHEN i < 10 THEN i % 2 ELSE 2 + i % 20 END,
          CASE WHEN i < 5 THEN $1::bigint ELSE $1::bigint - 86400 END
        FROM generate_series(0, 99) w, generate_series(0, 2999) i`, [fresh]);
      // Rows on each side of both cutoffs. floor(cutoff) is below the exact
      // cutoff and ceil(cutoff) above it, so each reads as it would in SQLite.
      const [ttlIn, ttlOut] = [Math.ceil(TTL_CUTOFF), Math.floor(TTL_CUTOFF)];
      await client.query(`INSERT INTO nodes (id, workspace_id, name, token_hash, status, last_heartbeat_at) VALUES
        ('nd_ckpt_in', 'ws_0', 'ckpt-in', 'nh_ckpt_in', 'online', $1::bigint),
        ('nd_ckpt_out', 'ws_0', 'ckpt-out', 'nh_ckpt_out', 'online', $2::bigint)`, [Math.ceil(CHECKPOINT_CUTOFF), Math.floor(CHECKPOINT_CUTOFF)]);
      const edges = [
        // id, status, saved, location, node, last_seen
        ['ag_edge_in', 'active', null, 'self_connected', null, ttlIn],
        ['ag_edge_out', 'online', null, 'self_connected', null, ttlOut],
        ['ag_edge_quiet', 'active', null, 'via_node', 'nd_0_0', ttlOut],
        ['ag_ckpt_in', 'active', null, 'via_node', 'nd_ckpt_in', dead],
        ['ag_ckpt_out', 'online', null, 'via_node', 'nd_ckpt_out', dead],
        ['ag_restore_in', 'offline', 'active', 'via_node', 'nd_ckpt_in', dead],
        ['ag_restore_out', 'offline', 'online', 'via_node', 'nd_ckpt_out', dead],
        // A node with no row stays a probe candidate.
        ['ag_gone', 'active', null, 'via_node', 'nd_missing', dead],
        ['ag_released', 'released', null, 'via_node', 'nd_0_0', fresh],
      ] as const;
      for (const [id, status, saved, location, node, lastSeen] of edges) {
        await client.query(`INSERT INTO agents (id, workspace_id, name, token_hash, status, status_before_liveness_loss, location_type, location_node_id, last_seen)
          VALUES ($1, 'ws_0', $1, $1, $2, $3, $4, $5, $6::bigint)`, [id, status, saved, location, node, lastSeen]);
      }
      await client.query('ANALYZE nodes; ANALYZE agents');

      // The exact rows: fresh and quiet rows on live nodes, both "in" edges,
      // the quiet row on a live node at floor(cutoff), and the missing node's row.
      const { rows: result } = await client.query({ text, values: params, rowMode: 'array' });
      expect((result as unknown[][]).map(row => row[0]).sort()).toEqual([
        ...Array.from({ length: 10 }, (_, i) => `ag_0_${i}`),
        'ag_ckpt_in', 'ag_edge_in', 'ag_edge_quiet', 'ag_gone', 'ag_restore_in',
      ].sort());

      const { rows: textPlan } = await client.query(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${text}`, params);
      const planText = (textPlan as Array<Record<string, string>>).map(row => row['QUERY PLAN']).join('\n');
      const { rows } = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params);
      type Scan = { type: string; index?: string; alias?: string; cond: string; filter: string; recheck: string; rows: number; removed: number; loops: number };
      const scans: Scan[] = [];
      const walk = (node: Record<string, unknown>) => {
        if (node['Relation Name'] === 'agents') {
          scans.push({
            type: node['Node Type'] as string, index: node['Index Name'] as string | undefined, alias: node.Alias as string | undefined,
            cond: (node['Index Cond'] as string | undefined) ?? '', filter: (node.Filter as string | undefined) ?? '',
            recheck: (node['Recheck Cond'] as string | undefined) ?? '',
            rows: node['Actual Rows'] as number, loops: node['Actual Loops'] as number,
            removed: ((node['Rows Removed by Filter'] as number | undefined) ?? 0) + ((node['Rows Removed by Index Recheck'] as number | undefined) ?? 0),
          });
        }
        for (const child of (node.Plans as Array<Record<string, unknown>> | undefined) ?? []) walk(child);
      };
      walk((rows[0]['QUERY PLAN'] as Array<{ Plan: Record<string, unknown> }>)[0].Plan);
      // EXPLAIN numbers repeated aliases: agents, agents_1, …; h, h_1.
      const named = (scan: Scan, alias: string) => new RegExp(`^${alias}(_\\d+)?$`).test(scan.alias ?? '');
      const of = (alias: string, index: string) => scans.filter(scan => named(scan, alias) && scan.index === index);

      expect(scans.filter(scan => scan.type === 'Seq Scan' || scan.type === 'Bitmap Heap Scan'), planText).toEqual([]);
      // Nothing on agents is compared through a cast of an indexed column.
      expect(scans.filter(scan => /::numeric/.test(scan.cond + scan.filter + scan.recheck)), planText).toEqual([]);
      // Recent arm: the TTL range is part of the seek on idx_agents_roster.
      const recent = of('agents', 'idx_agents_roster');
      expect(recent, planText).toHaveLength(1);
      expect(recent[0].cond).toMatch(/workspace_id = 'ws_0'/);
      expect(recent[0].cond).toMatch(/status = ANY/);
      expect(recent[0].cond).toContain(`last_seen >= '${ttlIn}'::bigint`);
      // Quiet arm: one seek per candidate node on the hosted index.
      const quiet = of('agents', 'idx_agents_location_node_liveness_revision');
      expect(quiet, planText).toHaveLength(1);
      expect(quiet[0].cond).toMatch(/workspace_id = 'ws_0'/);
      expect(quiet[0].cond).toMatch(/location_node_id = /);
      // Loose scan: one seek per distinct hosting node, each reading one entry.
      const loose = scans.filter(scan => named(scan, 'h'));
      expect(loose.map(scan => scan.index), planText).toEqual(['idx_agents_location_node_liveness_revision', 'idx_agents_location_node_liveness_revision']);
      expect(loose.every(scan => /workspace_id = 'ws_0'/.test(scan.cond))).toBe(true);
      expect(loose.some(scan => /location_node_id > /.test(scan.cond))).toBe(true);
      // Restore arm: offline rows keyed on the saved status.
      const restore = of('agents', 'idx_agents_liveness_restore');
      expect(restore, planText).toHaveLength(1);
      expect(restore[0].cond).toMatch(/status_before_liveness_loss = ANY/);
      // No other agents access, and never a roster seek on status alone.
      expect(scans, planText).toHaveLength(recent.length + quiet.length + loose.length + restore.length);

      // The work, from EXPLAIN ANALYZE. Per scan, actual rows and rows removed
      // are per-loop averages, rounded, so a scan looping n times is checked to
      // within n/2. Recent: the 5 fresh rows and ag_edge_in, nothing removed.
      // Loose: 25 hosting nodes (22 bulk, nd_ckpt_in, nd_ckpt_out, nd_missing),
      // one seek each plus the first and the one that ends the recursion, each
      // reading at most one entry. Quiet: the 4 candidates (nd_0_0, nd_0_1,
      // nd_ckpt_in, nd_missing; the 20 dead nodes and nd_ckpt_out are settled),
      // whose 13 entries are the 5 quiet rows, ag_edge_quiet, ag_ckpt_in and
      // ag_gone, plus the 5 fresh rows the last_seen < filter removes (the
      // recent arm read them). Restore: the two offline rows; the checkpoint
      // join, not the scan, drops ag_restore_out.
      const near = (scan: Scan, field: 'rows' | 'removed', expected: number) =>
        Math.abs(scan[field] * scan.loops - expected) <= scan.loops / 2;
      expect(recent[0], planText).toMatchObject({ rows: 6, removed: 0, loops: 1 });
      expect(loose.map(scan => scan.loops).sort((a, b) => a - b), planText).toEqual([1, 25]);
      expect(loose.every(scan => scan.rows <= 1 && scan.removed === 0), planText).toBe(true);
      expect(quiet[0].loops, planText).toBe(4);
      expect(near(quiet[0], 'rows', 8) && near(quiet[0], 'removed', 5), planText).toBe(true);
      expect(restore[0], planText).toMatchObject({ rows: 2, removed: 0, loops: 1 });
      // Under 50 entries in all, versus over 3,000 stored-active rows in the
      // workspace for a seek on status alone.
      expect(scans.reduce((sum, scan) => sum + (scan.rows + scan.removed) * scan.loops, 0), planText).toBeLessThan(50);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.end();
    }
  });
});
