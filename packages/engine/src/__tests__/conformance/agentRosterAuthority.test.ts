import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_LIVENESS_TTL_MS, AGENT_ROSTER_RECENCY_MS, listAgents } from '../../engine/agent.js';
import { directNodeIdForAgent, NODE_ONLINE_CANDIDATE_RECENCY_MS } from '../../engine/node.js';
import { configureNodeLiveness, inspectNodesLiveness } from '../../engine/nodeLiveness.js';
import { createWorkspace, makeNodeStack, type TestStack } from './harness.js';
import { RESTORE_INDEX } from './livenessRestoreIndex.js';
import { pgTempTableDdl } from './pgSnapshotDdl.js';
import type { NodeLivenessSnapshot } from '../../ports/nodeLiveness.js';

// Rows a hosted (node-authority) roster holds in a large workspace: most are
// long-dead hosted sessions that resolve to offline whatever the node says.
const NOW = 1_800_000_000_000;
const STALE = (NOW - AGENT_ROSTER_RECENCY_MS) / 1_000 - 60;
const FRESH = NOW / 1_000;
const fixtures = [
  // name, status, status_before_liveness_loss, last_seen, node
  ['dead-1', 'offline', null, STALE, 'nd_dead'],
  ['dead-2', 'offline', null, STALE, 'nd_dead'],
  ['dead-3', 'offline', 'offline', STALE, 'nd_dead_2'],
  ['quiet-live', 'offline', 'active', STALE, 'nd_live'],
  ['quiet-waiting', 'offline', 'waiting', STALE, 'nd_live'],
  ['live-a', 'active', null, FRESH, 'nd_live'],
  ['live-b', 'idle', null, FRESH, 'nd_live'],
  ['live-c', 'waiting', null, FRESH, 'nd_live'],
  ['blocked-old', 'blocked', null, STALE, 'nd_live'],
] as const;

const live = (): NodeLivenessSnapshot => ({ status: 'online', providers: [{
  name: 'default', live: true, handlers_live: true, last_received_at: NOW - 1_000, expires_at: NOW + 45_000,
}] });

describe('hosted roster reads under node authority', () => {
  let stack: TestStack;
  let workspaceId: string;
  let workspaceKey: string;
  let inspected: string[];
  let materialized: number[];
  let statements: Array<{ source: string; params: unknown[] }>;

  beforeEach(async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    stack = makeNodeStack();
    ({ workspaceId, workspaceKey } = await createWorkspace(stack.app, 'hosted-roster'));
    const sqlite = stack.runtime.handle.sqlite;
    const insertNode = sqlite.prepare('INSERT INTO nodes (id, workspace_id, name, token_hash) VALUES (?, ?, ?, ?)');
    for (const node of new Set(fixtures.map(row => row[4]))) insertNode.run(node, workspaceId, node, `hash-${node}`);
    const insert = sqlite.prepare(`
      INSERT INTO agents (id, workspace_id, name, token_hash, status, status_before_liveness_loss, last_seen, location_type, location_node_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'via_node', ?)
    `);
    for (const [name, status, before, lastSeen, node] of fixtures) {
      insert.run(`ag_${name}`, workspaceId, name, `hash-${name}`, status, before, lastSeen, node);
    }
    inspected = [];
    configureNodeLiveness(stack.runtime.deps.db, {
      inspect: async (_workspace, nodeId) => {
        inspected.push(nodeId);
        return nodeId === 'nd_live' ? live() : { status: 'offline', providers: [] };
      },
    });
    materialized = [];
    statements = [];
    const prepare = sqlite.prepare.bind(sqlite);
    vi.spyOn(sqlite, 'prepare').mockImplementation((source: string) => {
      const statement = prepare(source);
      if (/^select .* from "agents"/i.test(source)) {
        const all = statement.all.bind(statement);
        vi.spyOn(statement, 'all').mockImplementation((...params: unknown[]) => {
          const rows = all(...params);
          statements.push({ source, params });
          materialized.push(rows.length);
          return rows;
        });
      }
      return statement;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    stack.close();
  });

  const names = (rows: Array<{ name: string }>) => rows.map(row => row.name).sort();
  const get = (path: string, headers: Record<string, string> = {}) => stack.app.request(path, {
    headers: { authorization: `Bearer ${workspaceKey}`, ...headers },
  });

  it('leaves dead hosted rows out of the default roster without probing their nodes', async () => {
    const roster = await listAgents(stack.runtime.deps.db, workspaceId);
    expect(names(roster)).toEqual(['blocked-old', 'live-a', 'live-b', 'live-c', 'quiet-live', 'quiet-waiting']);
    expect(roster.find(row => row.name === 'quiet-live')?.status).toBe('active');
    // Six candidate rows on one node: one SELECT of six rows, one probe.
    expect(materialized).toEqual([6]);
    expect(inspected).toEqual(['nd_live']);
  });

  it('still lists every row with include_stale', async () => {
    const roster = await listAgents(stack.runtime.deps.db, workspaceId, 'all', { includeStale: true });
    expect(roster).toHaveLength(fixtures.length);
    expect(inspected.sort()).toEqual(['nd_dead', 'nd_dead_2', 'nd_live']);
  });

  it.each([
    ['active', ['live-a', 'quiet-live']],
    ['online', ['live-a', 'quiet-live']],
    ['waiting', ['live-c', 'quiet-waiting']],
    ['idle', ['live-b']],
    ['blocked', ['blocked-old']],
  ])('bounds status=%s in SQL to rows that can hold it', async (status, expected) => {
    const roster = await listAgents(stack.runtime.deps.db, workspaceId, status);
    expect(names(roster)).toEqual(expected);
    expect(materialized).toEqual([expected.length]);
    expect(inspected).toEqual(['nd_live']);
  });

  it('keeps the unbounded scan for status=offline, which any row can resolve to', async () => {
    const roster = await listAgents(stack.runtime.deps.db, workspaceId, 'offline');
    expect(names(roster)).toEqual(['dead-1', 'dead-2', 'dead-3']);
  });

  it('serves the roster SELECTs from the roster index', async () => {
    for (const status of [undefined, 'waiting', 'active']) await listAgents(stack.runtime.deps.db, workspaceId, status);
    expect(statements).toHaveLength(3);
    const sqlite = stack.runtime.handle.sqlite;
    vi.mocked(sqlite.prepare).mockRestore();
    for (const { source, params } of statements) {
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${source}`).all(...params) as Array<{ detail: string }>;
      expect(plan.map(step => step.detail).join('\n')).toMatch(/SEARCH agents USING INDEX idx_agents_roster \(workspace_id=/);
    }
  });

  describe('GET /v1/agents?names=', () => {
    it('returns the named agents, whatever their age, in one read', async () => {
      const response = await get('/v1/agents?names=dead-1&names=live-a&names=missing&names=live-a');
      expect(response.status).toBe(200);
      const body = await response.json() as { data: Array<{ name: string; status: string; metadata: unknown }> };
      expect(body.data.map(row => [row.name, row.status]).sort()).toEqual([['dead-1', 'offline'], ['live-a', 'active']]);
      expect(materialized).toEqual([2]);
      expect(inspected.sort()).toEqual(['nd_dead', 'nd_live']);
      const plan = stack.runtime.handle.sqlite.prepare(`EXPLAIN QUERY PLAN ${statements[0].source}`)
        .all(...statements[0].params) as Array<{ detail: string }>;
      expect(plan.map(step => step.detail).join('\n')).toMatch(/SEARCH agents USING INDEX (agents_workspace_name_unique|idx_agents_roster)/);
    });

    it('drops metadata on request', async () => {
      const body = await (await get('/v1/agents?names=live-a&include_metadata=0')).json() as { data: Array<{ metadata: unknown }> };
      expect(body.data).toEqual([expect.objectContaining({ metadata: {} })]);
    });

    it.each([
      ['/v1/agents?names=a&status=all'],
      ['/v1/agents?names=a&include_stale=1'],
      ['/v1/agents?names='],
      [`/v1/agents?${Array.from({ length: 101 }, (_, i) => `names=a${i}`).join('&')}`],
    ])('refuses %s', async (path) => {
      expect((await get(path)).status).toBe(400);
    });
  });

  describe('roster validators', () => {
    it('answers an unchanged roster with a bodiless 304 and a changed one with 200', async () => {
      const first = await get('/v1/agents?status=all');
      expect(first.status).toBe(200);
      const etag = first.headers.get('etag');
      expect(etag).toMatch(/^W\/"[0-9a-f]{32}"$/);
      const firstBody = await first.json() as { ok: boolean; data: unknown[] };
      expect(firstBody.ok).toBe(true);

      const unchanged = await get('/v1/agents?status=all', { 'if-none-match': etag! });
      expect(unchanged.status).toBe(304);
      expect(await unchanged.text()).toBe('');
      expect(unchanged.headers.get('etag')).toBe(etag);

      vi.mocked(stack.runtime.handle.sqlite.prepare).mockRestore();
      stack.runtime.handle.sqlite.prepare("UPDATE agents SET status = 'blocked' WHERE name = 'live-b'").run();
      const changed = await get('/v1/agents?status=all', { 'if-none-match': etag! });
      expect(changed.status).toBe(200);
      expect(changed.headers.get('etag')).not.toBe(etag);
    });
  });
});

// The per-status read before the split: one OR, which leaves SQLite only the
// workspace prefix of idx_agents_roster.
const OLD_STATUS_READ = `SELECT "agents"."id" FROM "agents" LEFT JOIN "nodes" ON "nodes"."id" = "agents"."location_node_id"
  WHERE "agents"."workspace_id" = ? AND "agents"."status" <> 'released'
    AND ("agents"."status" IN (?, ?) OR ("agents"."status" = 'offline' AND "agents"."status_before_liveness_loss" IN (?, ?)))`;

// Work is measured two ways. The range count runs everywhere: for each SEARCH
// the real plan reports, it counts the entries of that index matching exactly
// the equality terms the plan seeks on (its own plan must name the same index
// and terms). Under Node a user function also counts the entries a cursor
// actually reaches, and the two must agree. bun:sqlite (the standalone
// binary's driver, under `npm run test:bun`) has no user-defined SQL
// functions, so there the range count stands alone.
const userFunctions = !process.versions.bun;

// visit() runs once per index entry a branch's cursor reaches. rowid is in
// every index, so SQLite tests it before any table lookup. "h" is the active
// read's loose scan over hosting nodes.
const counted = (source: string) => source
  .replaceAll('"agents"."workspace_id" = ?', '"agents"."workspace_id" = ? AND visit("agents".rowid)')
  .replaceAll('"h"."workspace_id" = ?', '"h"."workspace_id" = ? AND visit("h".rowid)');

// One SEARCH step: the index and the equality terms it seeks on, as SQLite
// prints them (an IN list prints as one `column=?`).
const SEARCH = /^SEARCH agents USING (?:COVERING )?INDEX (\w+) \((.+)\)$/;
type Terms = Record<string, readonly unknown[]>;
// A seek: equality terms, then at most one range term SQLite prints as
// `column>?` (for > and >=) or `column<?` (for < and <=).
type Seek = { terms: Terms; range?: [column: string, op: '>=' | '<', value: unknown] };
const seekText = ({ terms, range }: Seek) => [
  ...Object.keys(terms).map(column => `${column}=?`),
  ...(range ? [`${range[0]}${range[1][0]}?`] : []),
].join(' AND ');

describe('status reads beside many offline rows', () => {
  // Rows that resolve offline whatever any authority says: dead hosted
  // sessions on nodes whose checkpoint is too old to be reported online,
  // sweep-written rows not hosted via a node, and rows with no saved status.
  const SETTLED_AT = (NOW - NODE_ONLINE_CANDIDATE_RECENCY_MS) / 1_000 - 1;
  const EDGE_AT = (NOW - NODE_ONLINE_CANDIDATE_RECENCY_MS) / 1_000;
  const VISIBLE = ['direct', 'live-a', 'quiet-live', 'quiet-online', 'quiet-unchecked'];
  let stack: TestStack;
  let workspaceId: string;
  let inspected: string[];
  let materialized: number[];
  let statements: Array<{ source: string; params: unknown[] }>;
  let visits = 0;

  beforeEach(async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    stack = makeNodeStack();
    ({ workspaceId } = await createWorkspace(stack.app, 'crowded-roster'));
    const sqlite = stack.runtime.handle.sqlite;
    if (userFunctions) {
      sqlite.function('visit', { deterministic: false }, (_rowid: unknown) => {
        visits++;
        return 1;
      });
    }
    inspected = [];
    configureNodeLiveness(stack.runtime.deps.db, {
      inspect: async (_workspace, nodeId) => {
        inspected.push(nodeId);
        return nodeId === 'nd_edge' || nodeId.startsWith('nd_settled_') ? { status: 'offline', providers: [] } : live();
      },
    });
    materialized = [];
    statements = [];
    const prepare = sqlite.prepare.bind(sqlite);
    vi.spyOn(sqlite, 'prepare').mockImplementation((source: string) => {
      const statement = prepare(source);
      if (/^select .* from "agents"/i.test(source)) {
        const all = statement.all.bind(statement);
        vi.spyOn(statement, 'all').mockImplementation((...params: unknown[]) => {
          const rows = all(...params);
          statements.push({ source, params });
          materialized.push(rows.length);
          return rows;
        });
      }
      return statement;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    stack.close();
  });

  /**
   * `unrelated` offline rows, a third of each dead kind, beside six visible
   * rows and `restorable` offline rows a live node brings back to active.
   */
  function seed({ unrelated, restorable, index = true }: { unrelated: number; restorable: number; index?: boolean }) {
    const sqlite = stack.runtime.handle.sqlite;
    // Migrations (SQLite 0100) create the index; drop it to model a database
    // that has not applied 0100 yet.
    if (!index) sqlite.exec(`DROP INDEX ${RESTORE_INDEX}`);
    const direct = directNodeIdForAgent('ag_direct');
    const insertNode = sqlite.prepare('INSERT INTO nodes (id, workspace_id, name, token_hash, last_heartbeat_at) VALUES (?, ?, ?, ?, ?)');
    const insert = sqlite.prepare(`
      INSERT INTO agents (id, workspace_id, name, token_hash, status, status_before_liveness_loss, last_seen, location_type, location_node_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    sqlite.transaction(() => {
      for (const [node, heartbeat] of [['nd_live', FRESH], ['nd_unchecked', null], ['nd_edge', EDGE_AT], [direct, FRESH]] as const) {
        insertNode.run(node, workspaceId, node, `hash-${node}`, heartbeat);
      }
      for (let n = 0; n < 20; n++) insertNode.run(`nd_settled_${n}`, workspaceId, `nd_settled_${n}`, `hash-settled-${n}`, n === 0 ? SETTLED_AT : SETTLED_AT - 30 * 86_400);
      for (let i = 0; i < unrelated; i++) {
        const kind = i % 3;
        const node = kind === 0 ? `nd_settled_${i % 20}` : kind === 2 ? 'nd_live' : null;
        insert.run(`ag_old_${i}`, workspaceId, `old-${i}`, `hash-old-${i}`, 'offline', kind === 2 ? null : 'active',
          STALE - i, kind === 1 ? 'self_connected' : 'via_node', node);
      }
      for (let i = 0; i < restorable; i++) {
        insert.run(`ag_back-${i}`, workspaceId, `back-${i}`, `hash-back-${i}`, 'offline', 'active', STALE, 'via_node', 'nd_live');
      }
      const visible = [
        // name, status, saved, last_seen, node
        ['live-a', 'active', null, FRESH, 'nd_live'],
        ['quiet-live', 'offline', 'active', STALE, 'nd_live'],
        ['quiet-online', 'offline', 'online', STALE, 'nd_live'],
        ['quiet-unchecked', 'offline', 'active', STALE, 'nd_unchecked'],
        ['edge', 'offline', 'active', STALE, 'nd_edge'],
        ['direct', 'offline', 'active', STALE, direct],
      ] as const;
      for (const [name, status, saved, lastSeen, node] of visible) {
        insert.run(`ag_${name}`, workspaceId, name, `hash-${name}`, status, saved, lastSeen, 'via_node', node);
      }
    })();
  }

  /**
   * Read `status` through listAgents, then replay its statement and the old
   * one, counting index entries visited. Without the restore index, the
   * offline branch can seek only (workspace_id, status) of idx_agents_roster.
   */
  async function measure(status: string, { index = true, candidates = ['nd_live'] }: { index?: boolean; candidates?: string[] } = {}) {
    const db = stack.runtime.deps.db;
    const everything = await listAgents(db, workspaceId, 'all', { includeStale: true });
    const statusOf = new Map(everything.map(row => [row.id, row.status]));
    const expected = everything.filter(row => row.status === 'active').map(row => row.name).sort();
    inspected = [];
    materialized = [];
    statements = [];
    const roster = await listAgents(db, workspaceId, status);
    const read = { names: roster.map(row => row.name).sort(), materialized: [...materialized], probes: [...inspected].sort() };
    expect(statements).toHaveLength(1);
    const [{ source, params }] = statements;
    expect(source).toMatch(/^select "agents"\."id", /);

    const sqlite = stack.runtime.handle.sqlite;
    vi.mocked(sqlite.prepare).mockRestore();
    const plan = (text: string, args: unknown[]) => (sqlite.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...args) as Array<{ detail: string }>)
      .map(step => step.detail);
    // Entries of `index` (so within its partial predicate) matching `terms`,
    // counted through a seek on exactly those terms.
    const entries = (index: string, seek: Seek) => {
      const { terms, range } = seek;
      const { sql: ddl } = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(index) as { sql: string };
      const partial = /\sWHERE\s([\s\S]+)$/i.exec(ddl)?.[1];
      const where = Object.entries(terms).map(([column, values]) => `"agents"."${column}" IN (${values.map(() => '?').join(', ')})`);
      if (range) where.push(`"agents"."${range[0]}" ${range[1]} ?`);
      const text = `SELECT count(*) AS n FROM agents INDEXED BY ${index} WHERE ${[...where, ...(partial ? [`(${partial})`] : [])].join(' AND ')}`;
      const args = [...Object.values(terms).flat(), ...(range ? [range[2]] : [])];
      const [step, ...rest] = plan(text, args);
      expect(rest).toEqual([]);
      expect(SEARCH.exec(step)?.slice(1)).toEqual([index, seekText(seek)]);
      return (sqlite.prepare(text).get(...args) as { n: number }).n;
    };
    // The active read's loose scan seeks idx_agents_location_node_liveness_revision
    // once per distinct hosting node and reads one entry each time.
    const hostingNodes = () => (sqlite.prepare(`SELECT count(DISTINCT location_node_id) AS n FROM agents
      WHERE workspace_id = ? AND location_type = 'via_node' AND location_node_id IS NOT NULL AND status NOT IN ('offline', 'released')`)
      .get(workspaceId) as { n: number }).n;
    // Per compound branch, in plan order: the one agents step must be a SEARCH
    // on exactly `terms`; the branch visits that range.
    const ranges = (steps: string[], branches: Seek[]) => {
      const split = steps.join('\n').split('\nUNION ALL\n').map(branch => branch.split('\n').filter(step => /^(SCAN|SEARCH) agents\b/.test(step)));
      expect(split.map(branch => branch.length)).toEqual(branches.map(() => 1));
      return branches.reduce((total, seek, i) => {
        const [, index, terms] = SEARCH.exec(split[i][0]) ?? [];
        expect(terms, split[i][0]).toBe(seekText(seek));
        return total + entries(index, seek);
      }, 0);
    };
    const replay = (text: string, args: unknown[], branches: Seek[]) => {
      const steps = plan(text, args);
      // Loose-scan seeks (alias "h"), each reading one index entry.
      const loose = steps.some(step => /^SEARCH h USING/.test(step)) ? hostingNodes() : 0;
      const ranged = ranges(steps, branches) + loose;
      const ids = (sqlite.prepare(text).raw(true).all(...args) as unknown[][]).map(row => row[0] as string);
      if (userFunctions) {
        // The counter measures the work; it does not change the plan or rows.
        expect(plan(counted(text), args)).toEqual(steps);
        visits = 0;
        const countedIds = (sqlite.prepare(counted(text)).raw(true).all(...args) as unknown[][]).map(row => row[0] as string);
        expect(countedIds).toEqual(ids);
        expect(visits, 'entries the cursors reached').toBe(ranged);
      }
      return { ids, visits: ranged, loose, plan: steps };
    };
    const stored = ['active', 'online'];
    // The statement binds the stored statuses once per branch.
    expect(params.filter(param => stored.includes(param as string))).toEqual([...stored, ...stored, ...stored]);
    const workspace = { workspace_id: [workspaceId] };
    const ttlCutoff = (NOW - AGENT_LIVENESS_TTL_MS) / 1_000;
    return {
      expected, statusOf, read, params,
      before: replay(OLD_STATUS_READ, [workspaceId, ...stored, ...stored], [{ terms: workspace }]),
      after: replay(source, params, [
        { terms: { ...workspace, status: stored }, range: ['last_seen', '>=', ttlCutoff] },
        { terms: { ...workspace, location_node_id: candidates } },
        index
          ? { terms: { ...workspace, status: ['offline'], status_before_liveness_loss: stored } }
          : { terms: { ...workspace, status: ['offline'] } },
      ]),
    };
  }

  const probed = () => ['nd_edge', 'nd_live', 'nd_unchecked', directNodeIdForAgent('ag_direct')].sort();

  it.each([
    ['sparse', 'active', 3_000, 0],
    ['sparse', 'online', 3_000, 0],
    ['dense', 'active', 300, 1_500],
    ['dense', 'online', 300, 1_500],
  ])('%s workspace, status=%s: the split read matches the old read and visits only its two index ranges', async (_shape, status, unrelated, restorable) => {
    seed({ unrelated, restorable });
    const { expected, statusOf, read, params, before, after } = await measure(status);
    const back = Array.from({ length: restorable }, (_, i) => `back-${i}`);
    expect(expected).toEqual([...VISIBLE, ...back].sort());

    // Parity: the roster equals the unbounded read and the old predicate's.
    expect(read.names).toEqual(expected);
    const oldRoster = before.ids.filter(id => statusOf.get(id) === 'active').map(id => id.slice('ag_'.length)).sort();
    expect(oldRoster).toEqual(expected);
    expect(after.ids.every(id => before.ids.includes(id))).toBe(true);
    expect(new Set(after.ids).size).toBe(after.ids.length);
    // Same candidates and probes: the edge node is still a candidate (probed,
    // answers offline); the settled nodes, one a second past the bound, are not.
    expect(read.materialized).toEqual([expected.length + 1]);
    expect(read.probes).toEqual(probed());

    // Old: one range over the workspace prefix, visiting every row in it.
    expect(before.plan.join('\n')).toMatch(/^SEARCH agents USING INDEX idx_agents_roster \(workspace_id=\?\)$/m);
    expect(before.visits).toBe(VISIBLE.length + 1 + unrelated + restorable);
    // New: recently seen stored rows from idx_agents_roster, quiet hosted ones
    // per candidate node, offline rows from the restore index keyed on the
    // saved status; never an offline range by workspace and status alone.
    const [recentBranch, quietBranch, restoreBranch] = after.plan.join('\n').split('\nUNION ALL\n');
    expect(recentBranch).toMatch(/^COMPOUND QUERY\nLEFT-MOST SUBQUERY\n/);
    expect(recentBranch).toMatch(/^SEARCH agents USING INDEX idx_agents_roster \(workspace_id=\? AND status=\? AND last_seen>\?\)$/m);
    expect(quietBranch).toMatch(/^SEARCH agents USING INDEX idx_agents_location_node_liveness_revision \(workspace_id=\? AND location_node_id=\?\)$/m);
    expect(restoreBranch).toMatch(/^SEARCH agents USING INDEX idx_agents_liveness_restore \(workspace_id=\? AND status=\? AND status_before_liveness_loss=\?\)$/m);
    expect(restoreBranch).not.toMatch(/idx_agents_roster/);
    expect(params).not.toContain('offline');
    // Visited: live-a in the recent range; one loose-scan seek for nd_live (the
    // only node hosting a non-offline row) and live-a again in its node range,
    // where it is too recent to match; then every offline hosted row that
    // saved `active`. The dead sessions on settled nodes are in that range;
    // the node join drops them.
    const settledSessions = Math.ceil(unrelated / 3);
    expect(after.loose).toBe(1);
    expect(after.visits).toBe(1 + 2 + VISIBLE.length + restorable + settledSessions);
    expect(after.ids).toHaveLength(after.visits - settledSessions - 2);
    expect(after.visits).toBeLessThan(before.visits);
  });

  it('without the restore index (0100 not applied) still answers, from idx_agents_roster', async () => {
    seed({ unrelated: 3_000, restorable: 0, index: false });
    const { expected, read, before, after } = await measure('active', { index: false });
    expect(read.names).toEqual(expected);
    expect(read.probes).toEqual(probed());
    expect(after.plan.join('\n')).not.toMatch(/idx_agents_liveness_restore/);
    expect(after.plan.join('\n')).toMatch(/^SEARCH agents USING INDEX idx_agents_roster \(workspace_id=\? AND status=\?\)$/m);
    // Every offline row in the workspace, as the old read did, plus the quiet
    // branch's loose-scan seek and node range (live-a's node, nd_live).
    expect(after.visits).toBe(before.visits + 2);
  });

  /**
   * `dead` stored-active hosted rows, quiet past the agent TTL, on 20 nodes
   * whose checkpoints are too old to be reported online (the sweep leaves
   * hosted rows' stored status alone under node authority), beside one row of
   * each shape the active read must get right.
   */
  async function seedStoredDead(dead: number) {
    const sqlite = stack.runtime.handle.sqlite;
    const { workspaceId: otherWorkspace } = await createWorkspace(stack.app, `other-${dead}`);
    const insertNode = sqlite.prepare('INSERT INTO nodes (id, workspace_id, name, token_hash, status, last_heartbeat_at) VALUES (?, ?, ?, ?, ?, ?)');
    const insert = sqlite.prepare(`
      INSERT INTO agents (id, workspace_id, name, token_hash, status, status_before_liveness_loss, last_seen, location_type, location_node_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const directFresh = directNodeIdForAgent('ag_direct-fresh');
    const directQuiet = directNodeIdForAgent('ag_direct-quiet');
    const nodeRows = [
      ['nd_live', workspaceId, 'online', FRESH],
      ['nd_nullhb', workspaceId, 'offline', null],
      ['nd_edge', workspaceId, 'online', EDGE_AT],
      ['nd_idle', workspaceId, 'online', FRESH],
      // Matched by id alone, as the checkpoint join is.
      ['nd_other', otherWorkspace, 'online', FRESH],
      [directFresh, workspaceId, 'offline', SETTLED_AT],
      [directQuiet, workspaceId, 'offline', SETTLED_AT],
      // Checkpointed online once, a second past the bound: still settled.
      ['nd_settled_0', workspaceId, 'online', SETTLED_AT],
      ...Array.from({ length: 19 }, (_, n) => [`nd_settled_${n + 1}`, workspaceId, 'offline', SETTLED_AT - 30 * 86_400]),
    ] as const;
    const rows = [
      // name, status, saved, last_seen, location, node
      ['quiet-live', 'active', null, STALE, 'via_node', 'nd_live'],
      ['quiet-online', 'online', null, STALE, 'via_node', 'nd_live'],
      ['quiet-null', 'active', null, STALE, 'via_node', 'nd_nullhb'],
      ['quiet-edge', 'active', null, STALE, 'via_node', 'nd_edge'],
      ['quiet-gone', 'active', null, STALE, 'via_node', 'nd_gone'],
      ['quiet-other', 'active', null, STALE, 'via_node', 'nd_other'],
      ['restored', 'offline', 'active', STALE, 'via_node', 'nd_live'],
      ['waiting-live', 'waiting', null, STALE, 'via_node', 'nd_live'],
      ['waiting-idle', 'waiting', null, STALE, 'via_node', 'nd_idle'],
      ['recent-dead', 'active', null, FRESH, 'via_node', 'nd_settled_0'],
      ['direct-fresh', 'active', null, FRESH, 'via_node', directFresh],
      ['direct-quiet', 'active', null, STALE, 'via_node', directQuiet],
      ['self-fresh', 'active', null, FRESH, 'self_connected', null],
      ['self-quiet', 'online', null, STALE, 'self_connected', null],
      // A row hosted via a node that lost its node id (ON DELETE SET NULL).
      ['orphan-fresh', 'active', null, FRESH, 'via_node', null],
    ] as const;
    // nd_gone has no row: leave the FK unenforced while inserting it.
    sqlite.pragma('foreign_keys = OFF');
    try {
      sqlite.transaction(() => {
        for (const [id, workspace, status, heartbeat] of nodeRows) insertNode.run(id, workspace, id, `hash-${id}`, status, heartbeat);
        for (let i = 0; i < dead; i++) {
          insert.run(`ag_dead_${i}`, workspaceId, `dead-${i}`, `hash-dead-${i}`, i % 2 ? 'online' : 'active', null,
            STALE - i, 'via_node', `nd_settled_${i % 20}`);
        }
        for (const [name, status, saved, lastSeen, location, node] of rows) {
          insert.run(`ag_${name}`, workspaceId, name, `hash-${name}`, status, saved, lastSeen, location, node);
        }
      })();
    } finally {
      sqlite.pragma('foreign_keys = ON');
    }
  }

  // The stored-status branch before the node-first split.
  const PRIOR_STORED_READ = `SELECT "agents"."id" FROM "agents" LEFT JOIN "nodes" ON "nodes"."id" = "agents"."location_node_id"
    WHERE "agents"."workspace_id" = ? AND "agents"."status" <> 'released' AND "agents"."status" IN (?, ?)`;

  it.each([['active'], ['online']])('status=%s reads stored-active rows node first: parity, same probes, visits flat in dead rows', async (status) => {
    const runs = [];
    for (const dead of [0, 3_000]) {
      vi.restoreAllMocks();
      stack.close();
      // A fresh stack per size; beforeEach's spies and authority come back below.
      stack = makeNodeStack();
      ({ workspaceId } = await createWorkspace(stack.app, `stored-dead-${dead}`));
      vi.spyOn(Date, 'now').mockReturnValue(NOW);
      const sqlite = stack.runtime.handle.sqlite;
      if (userFunctions) sqlite.function('visit', { deterministic: false }, (_rowid: unknown) => { visits++; return 1; });
      configureNodeLiveness(stack.runtime.deps.db, {
        inspect: async (_workspace, nodeId) => {
          inspected.push(nodeId);
          return nodeId === 'nd_edge' || nodeId.startsWith('nd_settled_') ? { status: 'offline', providers: [] } : live();
        },
      });
      const prepare = sqlite.prepare.bind(sqlite);
      vi.spyOn(sqlite, 'prepare').mockImplementation((source: string) => {
        const statement = prepare(source);
        if (/^select .* from "agents"/i.test(source)) {
          const all = statement.all.bind(statement);
          vi.spyOn(statement, 'all').mockImplementation((...params: unknown[]) => {
            const rows = all(...params);
            statements.push({ source, params });
            materialized.push(rows.length);
            return rows;
          });
        }
        return statement;
      });
      await seedStoredDead(dead);
      const result = await measure(status, { candidates: ['nd_live', 'nd_nullhb', 'nd_edge', 'nd_gone', 'nd_other', 'nd_idle'] });
      // The old stored branch walked every stored-active row in the workspace.
      const prior = sqlite.prepare(`EXPLAIN QUERY PLAN ${PRIOR_STORED_READ}`).all(workspaceId, 'active', 'online') as Array<{ detail: string }>;
      expect(prior.map(step => step.detail).join('\n')).toMatch(/SEARCH agents USING INDEX idx_agents_roster \(workspace_id=\? AND status=\?\)/);
      const priorVisits = (sqlite.prepare(`SELECT count(*) AS n FROM agents INDEXED BY idx_agents_roster
        WHERE workspace_id = ? AND status IN ('active', 'online') AND status <> 'released'`).get(workspaceId) as { n: number }).n;
      runs.push({ dead, ...result, priorVisits });
    }
    for (const { expected, read, after } of runs) {
      // Parity with the unbounded read, which resolves every row.
      expect(expected).toEqual(['direct-fresh', 'orphan-fresh', 'quiet-gone', 'quiet-live', 'quiet-null', 'quiet-online', 'quiet-other', 'restored', 'self-fresh']);
      expect(read.names).toEqual(expected);
      expect(new Set(after.ids).size).toBe(after.ids.length);
      // Read: four recent stored rows (direct-fresh, orphan-fresh and self-fresh
      // resolve by TTL; recent-dead's node is settled, so it reads offline
      // unprobed), six quiet rows on candidate nodes, one restored
      // row. The probes are exactly the candidate nodes of those rows; never a
      // settled node, a direct node past its checkpoint, or nd_idle, which
      // hosts no row that can read active.
      expect(read.materialized).toEqual([11]);
      expect(read.probes).toEqual(['nd_edge', 'nd_gone', 'nd_live', 'nd_nullhb', 'nd_other']);
    }
    const [empty, crowded] = runs;
    // The old stored branch grows with every dead row; the new read grows only
    // by one loose-scan seek per newly hosting dead node (19: nd_settled_0
    // already hosts recent-dead), never per dead row.
    expect(crowded.priorVisits - empty.priorVisits).toBe(3_000);
    expect(crowded.after.loose - empty.after.loose).toBe(19);
    expect(crowded.after.visits - empty.after.visits).toBe(19);
    expect(crowded.after.visits).toBeLessThan(60);
  });

  it('keeps unrelated rows out of other bounded statuses', async () => {
    seed({ unrelated: 3_000, restorable: 0 });
    expect(await listAgents(stack.runtime.deps.db, workspaceId, 'waiting')).toEqual([]);
    expect(materialized).toEqual([0]);
    expect(inspected).toEqual([]);
  });

  // PostgreSQL plan for the same statement. It runs only against a scratch
  // server you point it at:
  //   RELAYCAST_PG_EXPLAIN_URL=postgres://… npx vitest run src/__tests__/conformance/agentRosterAuthority.test.ts
  // It works in temporary tables built from the latest migrations-pg snapshot
  // (which shadow any real ones) inside a transaction it rolls back, so
  // nothing persists and no migration runs. agentRosterNodeFirstPg.test.ts
  // checks the statement listAgents actually renders for PostgreSQL.
  it.skipIf(!process.env.RELAYCAST_PG_EXPLAIN_URL)('PostgreSQL seeks the restore branch on idx_agents_liveness_restore', async () => {
    seed({ unrelated: 300, restorable: 0 });
    await listAgents(stack.runtime.deps.db, workspaceId, 'active');
    const [{ source, params }] = statements;
    // The SQLite text is the PostgreSQL text but for placeholders and the
    // whole-second bigint bounds (sqlx.secondsBound) on every seconds comparison.
    let n = 0;
    const pgParams = [...params];
    const text = source.replace(/("(?:last_seen|last_heartbeat_at)" (?:>=|<) )?\?/g, (_, seconds: string | undefined) => {
      const i = n++;
      if (!seconds) return `$${i + 1}`;
      pgParams[i] = Math.ceil(params[i] as number);
      return `${seconds}$${i + 1}::bigint`;
    });
    expect(n).toBe(params.length);
    const client = new pg.Client({ connectionString: process.env.RELAYCAST_PG_EXPLAIN_URL });
    await client.connect();
    try {
      await client.query('BEGIN');
      // The real columns and indexes, from the latest migrations-pg snapshot.
      await client.query(`${pgTempTableDdl('nodes')};\n${pgTempTableDdl('agents')}`);
      // 200 workspaces of 500 rows; in each, mostly dead offline rows.
      await client.query(`
        INSERT INTO nodes (id, workspace_id, name, token_hash, status, last_heartbeat_at)
        SELECT 'nd_' || w || '_' || k, CASE WHEN w = 0 THEN $1 ELSE 'ws_' || w END, 'n' || k, 'nh_' || w || '_' || k,
          CASE WHEN k = 0 THEN 'online' ELSE 'offline' END, CASE WHEN k = 0 THEN $2::bigint ELSE $3::bigint END
        FROM generate_series(0, 199) w, generate_series(0, 9) k`, [workspaceId, FRESH, SETTLED_AT - 30 * 86_400]);
      await client.query(`
        INSERT INTO agents (id, workspace_id, name, token_hash, status, status_before_liveness_loss, location_type, location_node_id, last_seen)
        SELECT 'ag_' || w || '_' || i, CASE WHEN w = 0 THEN $1 ELSE 'ws_' || w END, 'a' || i, 'ah_' || w || '_' || i,
          CASE WHEN i % 50 = 0 THEN 'active' ELSE 'offline' END,
          CASE WHEN i % 3 = 2 THEN NULL ELSE 'active' END,
          CASE WHEN i % 3 = 1 THEN 'self_connected' ELSE 'via_node' END,
          CASE WHEN i % 3 = 1 THEN NULL ELSE 'nd_' || w || '_' || (i % 10) END,
          $2::bigint - i
        FROM generate_series(0, 199) w, generate_series(0, 499) i`, [workspaceId, STALE]);
      await client.query('ANALYZE nodes; ANALYZE agents');
      const { rows } = await client.query(`EXPLAIN (FORMAT JSON) ${text}`, pgParams);
      const scans: Array<{ type: string; index?: string; relation?: string; cond?: string; filter?: string }> = [];
      const walk = (node: Record<string, unknown>) => {
        scans.push({ type: node['Node Type'] as string, index: node['Index Name'] as string | undefined,
          relation: node['Relation Name'] as string | undefined, cond: node['Index Cond'] as string | undefined,
          filter: node.Filter as string | undefined });
        for (const child of (node.Plans as Array<Record<string, unknown>> | undefined) ?? []) walk(child);
      };
      walk((rows[0]['QUERY PLAN'] as Array<{ Plan: Record<string, unknown> }>)[0].Plan);
      expect(scans.find(scan => scan.index === RESTORE_INDEX)?.cond).toMatch(/status_before_liveness_loss/);
      expect(scans.filter(scan => scan.relation === 'agents' && scan.type === 'Seq Scan')).toEqual([]);
      expect(scans.filter(scan => scan.index === 'idx_agents_roster' && /offline/.test(scan.cond ?? ''))).toEqual([]);
      // The TTL range is part of the recent arm's seek (on whichever last_seen
      // index the planner prefers at this size), never a cast filter.
      expect(scans.filter(scan => scan.relation === 'agents' && /last_seen >= '\d+'::bigint/.test(scan.cond ?? ''))).toHaveLength(1);
      expect(scans.filter(scan => /::numeric/.test(`${scan.cond ?? ''} ${scan.filter ?? ''}`))).toEqual([]);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.end();
    }
  });
});

describe('inspectNodesLiveness', () => {
  it('asks once per distinct node with at most eight in flight', async () => {
    const stack = makeNodeStack();
    try {
      const db = stack.runtime.deps.db;
      const asked: string[] = [];
      let active = 0; let peak = 0;
      configureNodeLiveness(db, { inspect: async (_w, id) => {
        asked.push(id); peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, 1));
        --active;
        return { status: 'offline', providers: [] };
      } });
      const ids = Array.from({ length: 40 }, (_, i) => `nd_${i % 20}`);
      const snapshots = await inspectNodesLiveness(db, 'ws', ids);
      expect(snapshots.size).toBe(20);
      expect(asked.sort()).toEqual([...new Set(ids)].sort());
      expect(peak).toBe(8);
      configureNodeLiveness(db);
      expect((await inspectNodesLiveness(db, 'ws', ids)).size).toBe(0);
    } finally {
      stack.close();
    }
  });
});
