import pg from 'pg';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_DETAIL_PENDING_DELIVERY_LIMIT, agentDetailQuery, getAgentByName } from '../../engine/agent.js';
import { addressNodeSelection, formatAgentAddress } from '../../engine/address.js';
import { configureNodeLiveness } from '../../engine/nodeLiveness.js';
import { agents, channelMembers, channels, deliveries, nodes } from '../../db/tables.js';
import * as pgSchema from '../../db/schema.pg.js';
import * as sqlx from '../../db/sqlx.js';
import { pgTempTableDdl } from './pgSnapshotDdl.js';
import { createWorkspace, makeNodeStack, registerAgent, type TestStack } from './harness.js';
import type { EngineDb } from '../../ports/index.js';

// Epoch seconds, read once: Date.now() is pinned to it, and stored
// timestamps are relative to it. The SQL clock (unixepoch()) is real and only
// moves forward, so a row expiring at NOW or earlier is expired to it.
const NOW = Math.floor(Date.now() / 1_000);
const LIMIT = AGENT_DETAIL_PENDING_DELIVERY_LIMIT;

/**
 * The agent detail as it was read before the single statement: the agent with
 * its address node, then memberships, then pending deliveries, as three
 * builder selects. Status is left out; the authority tests cover it.
 */
async function threeReadDetail(db: EngineDb, workspaceId: string, name: string) {
  const [row] = await db
    .select({ agent: agents, node: addressNodeSelection() })
    .from(agents)
    .leftJoin(nodes, eq(nodes.id, agents.locationNodeId))
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.name, name)));
  if (!row) return null;
  const { agent, node } = row;
  const memberships = await db
    .select({ channelId: channelMembers.channelId, channelName: channels.name, role: channelMembers.role, joinedAt: channelMembers.joinedAt })
    .from(channelMembers)
    .innerJoin(channels, eq(channelMembers.channelId, channels.id))
    .where(eq(channelMembers.agentId, agent.id));
  const pending = await db
    .select({ id: deliveries.id, messageId: deliveries.messageId, mode: deliveries.mode, reason: deliveries.reason, status: deliveries.status, createdAt: deliveries.createdAt })
    .from(deliveries)
    .where(and(
      eq(deliveries.workspaceId, workspaceId),
      eq(deliveries.agentId, agent.id),
      sql`${deliveries.status} IN ('queued', 'delivered')`,
      sql`(${deliveries.expiresAt} IS NULL OR ${deliveries.expiresAt} > ${sqlx.now(db)})`,
    ))
    .orderBy(deliveries.createdAt, deliveries.id)
    .limit(50);
  return {
    id: agent.id,
    workspace_id: workspaceId,
    name: agent.name,
    handle: agent.handle ?? `@${agent.name}`,
    address: formatAgentAddress(agent.name, node),
    type: agent.type,
    persona: agent.persona,
    capabilities: agent.capabilities ?? null,
    created_at: agent.createdAt.toISOString(),
    last_seen: agent.lastSeen.toISOString(),
    metadata: agent.metadata,
    origin_node_id: agent.originNodeId ?? null,
    channels: memberships.map(m => ({ id: m.channelId, name: m.channelName, role: m.role, joined_at: m.joinedAt.toISOString() })),
    pending_deliveries: pending.map(d => ({
      id: d.id, message_id: d.messageId, mode: d.mode, reason: d.reason, status: d.status, created_at: d.createdAt.toISOString(),
    })),
  };
}

type Detail = NonNullable<Awaited<ReturnType<typeof getAgentByName>>>;
/** Membership order is unspecified (neither read sorts it); compare as a set. */
const byId = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
const comparable = ({ status: _status, ...detail }: Detail) => ({ ...detail, channels: byId(detail.channels) });

describe('agent detail read', () => {
  let stack: TestStack;
  let db: EngineDb;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let workspaceKey: string;
  let token: string;
  let agentId: string;
  /** Statements the SQLite handle executed, in order. */
  let executed: string[];

  beforeEach(async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW * 1_000);
    stack = makeNodeStack();
    db = stack.runtime.deps.db;
    ({ workspaceId, workspaceKey } = await createWorkspace(stack.app, 'detail-read'));
    ({ workspaceId: otherWorkspaceId } = await createWorkspace(stack.app, 'detail-read-other'));
    ({ token, agentId } = await registerAgent(stack.app, workspaceKey, 'subject'));
    executed = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    stack.close();
  });

  /** Record each statement the SQLite handle prepares (one prepare per execution). */
  const countStatements = () => {
    const sqlite = stack.runtime.handle.sqlite;
    const prepare = sqlite.prepare.bind(sqlite);
    executed = [];
    vi.spyOn(sqlite, 'prepare').mockImplementation((source: string) => {
      executed.push(source);
      return prepare(source);
    });
  };

  /**
   * Give the subject a node, JSON fields, `channels` memberships, and
   * deliveries: `active` pending in this workspace, with tied created_at
   * values, beside settled, expired, other-agent and other-workspace rows.
   */
  function seed({ channels: channelCount, active, node = true, json = true }: { channels: number; active: number; node?: boolean; json?: boolean }) {
    const sqlite = stack.runtime.handle.sqlite;
    const other = 'ag_other';
    sqlite.transaction(() => {
      if (node) {
        sqlite.prepare("INSERT INTO nodes (id, workspace_id, name, token_hash, role, machine_id) VALUES ('nd_detail', ?, 'detail-node', 'hash-nd', 'broker', 'machine-1')").run(workspaceId);
      }
      sqlite.prepare(`UPDATE agents SET handle = ?, persona = ?, metadata = ?, capabilities = ?, created_at = ?, last_seen = ?,
        location_type = ?, location_node_id = ? WHERE id = ?`).run(
        json ? '@subject-handle' : null, json ? 'a persona' : null,
        json ? JSON.stringify({ team: 'core', nested: { n: 1, list: [1, 'two', null] } }) : null,
        json ? JSON.stringify({ tools: ['read', 'write'] }) : null,
        NOW - 86_400, NOW - 60, node ? 'via_node' : 'self_connected', node ? 'nd_detail' : null, agentId,
      );
      // Registration may have joined a default channel; count only the seeded ones.
      sqlite.prepare('DELETE FROM channel_members WHERE agent_id = ?').run(agentId);
      sqlite.prepare("INSERT INTO agents (id, workspace_id, name, token_hash, status) VALUES (?, ?, 'other', 'hash-other', 'active')").run(other, workspaceId);
      // The subject's name and id in the other workspace must not leak in.
      sqlite.prepare("INSERT INTO agents (id, workspace_id, name, token_hash, status) VALUES ('ag_twin', ?, 'subject', 'hash-twin', 'active')").run(otherWorkspaceId);
      const channel = sqlite.prepare('INSERT INTO channels (id, workspace_id, name, created_at) VALUES (?, ?, ?, ?)');
      const member = sqlite.prepare('INSERT INTO channel_members (channel_id, agent_id, role, joined_at) VALUES (?, ?, ?, ?)');
      for (let i = 0; i < channelCount; i++) {
        channel.run(`ch_${i}`, workspaceId, `chan-${String(i).padStart(4, '0')}`, NOW - 1_000);
        member.run(`ch_${i}`, agentId, i % 7 === 0 ? 'admin' : 'member', NOW - 1_000 + i);
        if (i % 2 === 0) member.run(`ch_${i}`, other, 'member', NOW);
      }
      channel.run('ch_unjoined', workspaceId, 'unjoined', NOW);
      member.run('ch_unjoined', other, 'member', NOW);
      channel.run('ch_seed', workspaceId, 'seed', NOW);
      channel.run('ch_other_ws', otherWorkspaceId, 'seed', NOW);
      const insertDelivery = sqlite.prepare(`INSERT INTO deliveries (id, workspace_id, message_id, agent_id, mode, reason, status, expires_at, created_at, seq)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const insertMessage = sqlite.prepare("INSERT INTO messages (id, workspace_id, channel_id, agent_id, body) VALUES (?, ?, ?, ?, 'hi')");
      let seq = 0;
      // One message per delivery: (message_id, agent_id) is unique.
      const delivery = {
        run: (id: string, workspace: string, _message: string, ...rest: unknown[]) => {
          const [channel, author] = workspace === workspaceId ? ['ch_seed', other] : ['ch_other_ws', 'ag_twin'];
          insertMessage.run(`msg_${id}`, workspace, channel, author);
          return insertDelivery.run(id, workspace, `msg_${id}`, ...rest, ++seq);
        },
      };
      for (let i = 0; i < active; i++) {
        // Three rows per created_at second, ids out of insertion order: the
        // id breaks ties.
        delivery.run(`dl_${String((i * 37) % active).padStart(5, '0')}_${i}`, workspaceId, 'msg_seed', agentId,
          i % 2 ? 'wait' : 'immediate', i % 3 ? null : `reason ${i}`, i % 4 ? 'queued' : 'delivered',
          i % 5 ? null : NOW + 3_600, NOW - 10_000 + Math.floor(i / 3));
      }
      const early = NOW - 20_000;
      // Older than every pending row: each would sort first if it leaked in.
      delivery.run('dl_acked', workspaceId, 'msg_seed', agentId, 'immediate', null, 'acked', null, early);
      delivery.run('dl_dead', workspaceId, 'msg_seed', agentId, 'immediate', null, 'dead_lettered', null, early);
      delivery.run('dl_expired', workspaceId, 'msg_seed', agentId, 'immediate', null, 'queued', NOW - 1, early);
      delivery.run('dl_expires_now', workspaceId, 'msg_seed', agentId, 'immediate', null, 'queued', NOW, early);
      delivery.run('dl_other_agent', workspaceId, 'msg_seed', other, 'immediate', null, 'queued', null, early);
      delivery.run('dl_other_ws', otherWorkspaceId, 'msg_other_ws', agentId, 'immediate', null, 'queued', null, early);
    })();
  }

  /** The single statement as executed on SQLite, for replay and EXPLAIN. */
  function detailStatement(source: sqlx.DialectSource = db, workspace = workspaceId) {
    const { sql: text, params } = (db as unknown as { dialect: { sqlToQuery(s: unknown): { sql: string; params: unknown[] } } })
      .dialect.sqlToQuery(agentDetailQuery(source, workspace, 'subject'));
    return { text, params };
  }

  it.each([
    ['no memberships, no deliveries, no node, null JSON', { channels: 0, active: 0, node: false, json: false }],
    ['one membership, fewer deliveries than the cap', { channels: 1, active: 7 }],
    ['exactly the cap', { channels: 3, active: LIMIT }],
    ['many memberships, deliveries past the cap', { channels: 600, active: 400 }],
  ])('%s: matches the three-read detail in one statement', async (_label, shape) => {
    seed(shape);
    const expected = await threeReadDetail(db, workspaceId, 'subject');
    countStatements();
    const detail = await getAgentByName(db, workspaceId, 'subject');
    expect(detail).not.toBeNull();
    expect(comparable(detail!)).toEqual({ ...expected!, channels: byId(expected!.channels) });
    expect(executed).toHaveLength(1);

    expect(detail!.channels).toHaveLength(shape.channels);
    expect(detail!.pending_deliveries).toHaveLength(Math.min(shape.active, LIMIT));
    // Oldest first, ties broken by id: the order GET /v1/deliveries uses.
    const order = detail!.pending_deliveries.map(d => [d.created_at, d.id] as const);
    expect(order).toEqual([...order].sort((a, b) => a[0].localeCompare(b[0]) || (a[1] < b[1] ? -1 : 1)));
    const leaked = ['dl_acked', 'dl_dead', 'dl_expired', 'dl_expires_now', 'dl_other_agent', 'dl_other_ws'];
    expect(detail!.pending_deliveries.filter(d => leaked.includes(d.id))).toEqual([]);
    if (shape.json !== false) {
      expect(detail!.metadata).toEqual({ team: 'core', nested: { n: 1, list: [1, 'two', null] } });
      expect(detail!.capabilities).toEqual({ tools: ['read', 'write'] });
      expect(detail!.address).toBe(formatAgentAddress('subject', { name: 'detail-node', role: 'broker', machineId: 'machine-1' }));
    } else {
      expect(detail!.metadata).toBeNull();
      expect(detail!.capabilities).toBeNull();
    }
    expect(detail!.created_at).toBe(new Date((NOW - 86_400) * 1_000).toISOString());
  });

  it('reads the agent, memberships and capped deliveries in one statement of bounded rows', async () => {
    seed({ channels: 600, active: 400 });
    const sqlite = stack.runtime.handle.sqlite;
    const prepare = sqlite.prepare.bind(sqlite);
    const rowsSeen: Array<Array<Record<string, unknown>>> = [];
    vi.spyOn(sqlite, 'prepare').mockImplementation((source: string) => {
      const statement = prepare(source);
      const all = statement.all.bind(statement);
      vi.spyOn(statement, 'all').mockImplementation((...args: unknown[]) => {
        executed.push(source);
        const rows = all(...args) as Array<Record<string, unknown>>;
        rowsSeen.push(rows);
        return rows;
      });
      return statement;
    });
    executed = [];
    await getAgentByName(db, workspaceId, 'subject');
    expect(executed).toHaveLength(1);
    const [rows] = rowsSeen;
    // One agent row, one row per membership, one per pending delivery listed:
    // never memberships x deliveries.
    expect(rows).toHaveLength(1 + 600 + LIMIT);
    const count = (kind: string) => rows.filter(row => row.kind === kind).length;
    expect([count('agent'), count('channel'), count('delivery')]).toEqual([1, 600, LIMIT]);
    // Only the agent row carries the JSON columns (and the other agent-only
    // columns): no row is wider than the agent's.
    const agentOnly = ['metadata', 'capabilities', 'persona', 'handle', 'node_name', 'last_seen'];
    const wide = rows.filter(row => agentOnly.some(column => row[column] !== null));
    expect(wide.map(row => row.kind)).toEqual(['agent']);
  });

  it('returns null, in one statement, for a missing agent', async () => {
    seed({ channels: 2, active: 2 });
    countStatements();
    expect(await getAgentByName(db, workspaceId, 'missing')).toBeNull();
    // The other workspace's agent of the same name stays out.
    expect(await getAgentByName(db, otherWorkspaceId, 'other')).toBeNull();
    expect(executed).toHaveLength(2);
  });

  it('GET /v1/agent is the token read plus the detail read', async () => {
    seed({ channels: 5, active: 5, node: false });
    const request = () => stack.app.request('/v1/agent', { headers: { authorization: `Bearer ${token}` } });
    // The first authenticated request may bring the agent online, which
    // publishes a presence event; measure a steady-state request.
    expect((await request()).status).toBe(200);
    await stack.settle();
    countStatements();
    const response = await request();
    expect(response.status).toBe(200);
    const body = await response.json() as { data: { name: string; channels: unknown[]; pending_deliveries: unknown[] } };
    expect(body.data.name).toBe('subject');
    expect(body.data.channels).toHaveLength(5);
    expect(body.data.pending_deliveries).toHaveLength(5);
    await stack.settle();
    // The token read, then the detail read.
    expect(executed.map(source => source.trim().slice(0, 40))).toEqual([
      expect.stringMatching(/^select "agents"\."id"/),
      expect.stringMatching(/^SELECT 'agent' AS kind/),
    ]);
  });

  it('decides a hosted agent\'s status from a fresh authority answer on every read', async () => {
    seed({ channels: 1, active: 1 });
    const snapshots = [
      { status: 'offline' as const, providers: [] },
      { status: 'online' as const, providers: [{ name: 'default', live: true, handlers_live: true, last_received_at: NOW * 1_000 - 1_000, expires_at: NOW * 1_000 + 45_000 }] },
    ];
    const inspected: string[] = [];
    configureNodeLiveness(db, {
      inspect: async (_workspace, nodeId) => { inspected.push(nodeId); return snapshots[(inspected.length - 1) % 2]; },
    });
    expect((await getAgentByName(db, workspaceId, 'subject'))!.status).toBe('offline');
    expect((await getAgentByName(db, workspaceId, 'subject'))!.status).toBe('active');
    expect(inspected).toEqual(['nd_detail', 'nd_detail']);
  });

  it('SQLite seeks every branch on an index and never sorts the deliveries', async () => {
    seed({ channels: 600, active: 400 });
    const { text, params } = detailStatement();
    const plan = (stack.runtime.handle.sqlite.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...params) as Array<{ detail: string }>)
      .map(step => step.detail);
    const steps = plan.join('\n');
    expect(steps).toMatch(/SEARCH agents USING INDEX agents_workspace_name_unique \(workspace_id=\? AND name=\?\)/);
    expect(steps).toMatch(/SEARCH channel_members USING INDEX idx_channel_members_agent \(agent_id=\?\)/);
    expect(steps).toMatch(/SEARCH channels USING INDEX sqlite_autoindex_channels_1 \(id=\?\)/);
    expect(steps).toMatch(/SEARCH deliveries USING INDEX idx_deliveries_agent_active_created \(workspace_id=\? AND agent_id=\?\)/);
    expect(steps).not.toMatch(/\bSCAN (agents|channel_members|channels|deliveries)\b/);
    // The inner select reads the index in (created_at, id) order and stops at
    // the limit; nothing sorts the deliveries table.
    expect(steps).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/);
  });

  // PostgreSQL: the same statement over the real schema. Runs only against a
  // scratch server you point it at:
  //   RELAYCAST_PG_EXPLAIN_URL=postgres://… npx vitest run src/__tests__/conformance/agentDetailRead.test.ts
  // The tables are temporary ones built from the latest migrations-pg snapshot
  // (pgSnapshotDdl.ts: real columns, unique constraints and indexes; they
  // shadow any real ones) inside a transaction that is rolled back, so no
  // migration runs and nothing persists.
  it.skipIf(!process.env.RELAYCAST_PG_EXPLAIN_URL)('PostgreSQL: real schema, typed decoding and index plans', async () => {
    const ws = 'ws_target';
    const subject = 'ag_subject';
    // The PostgreSQL statement, rendered by the SQLite handle's dialect: the
    // text is PostgreSQL's but for the placeholders.
    const { text, params } = detailStatement('pg', ws);
    let n = 0;
    const query = { sql: text.replace(/\?/g, () => `$${++n}`), params };
    const client = new pg.Client({ connectionString: process.env.RELAYCAST_PG_EXPLAIN_URL });
    await client.connect();
    try {
      await client.query('BEGIN');
      const tables = ['nodes', 'agents', 'channels', 'channel_members', 'deliveries'];
      for (const table of tables) await client.query(pgTempTableDdl(table));
      // W + 1 workspaces, each with 20 nodes, 100 agents, 600 channels and
      // memberships and 1,000 deliveries; the subject also has 600 memberships
      // and 400 active deliveries. The temporary tables have no foreign keys,
      // so workspaces and messages are not seeded.
      const W = 49;
      await client.query(`INSERT INTO nodes (id, workspace_id, name, token_hash, role, machine_id) VALUES ('nd_detail', '${ws}', 'detail-node', 'hash-nd', 'broker', 'machine-1')`);
      // The subject's node is one of many: PostgreSQL reads a one-row table
      // with a sequential scan whatever indexes it has.
      await client.query(`INSERT INTO nodes (id, workspace_id, name, token_hash)
        SELECT 'nd_' || w || '_' || k, CASE WHEN w = 0 THEN '${ws}' ELSE 'ws_' || w END, 'n' || k, 'hash_nd_' || w || '_' || k
        FROM generate_series(0, ${W}) w, generate_series(0, 19) k`);
      await client.query(`INSERT INTO agents (id, workspace_id, name, token_hash, status, location_type, location_node_id, metadata, capabilities, created_at, last_seen)
        VALUES ('${subject}', '${ws}', 'subject', 'hash-subject', 'active', 'via_node', 'nd_detail',
          '{"team":"core","nested":{"n":1}}'::jsonb, '{"tools":["read"]}'::jsonb, ${NOW - 86_400}, ${NOW - 60})`);
      await client.query(`INSERT INTO agents (id, workspace_id, name, token_hash, status, last_seen)
        SELECT 'ag_' || w || '_' || i, CASE WHEN w = 0 THEN '${ws}' ELSE 'ws_' || w END, 'a' || i, 'hash_' || w || '_' || i, 'active', ${NOW}
        FROM generate_series(0, ${W}) w, generate_series(0, 99) i`);
      await client.query(`INSERT INTO channels (id, workspace_id, name, created_at)
        SELECT 'ch_' || w || '_' || c, CASE WHEN w = 0 THEN '${ws}' ELSE 'ws_' || w END, 'c' || c, ${NOW}
        FROM generate_series(0, ${W}) w, generate_series(0, 599) c`);
      await client.query(`INSERT INTO channel_members (channel_id, agent_id, role, joined_at)
        SELECT 'ch_' || w || '_' || c, 'ag_' || w || '_' || (c % 100), 'member', ${NOW}
        FROM generate_series(0, ${W}) w, generate_series(0, 599) c`);
      await client.query(`INSERT INTO channel_members (channel_id, agent_id, role, joined_at)
        SELECT 'ch_0_' || c, '${subject}', CASE WHEN c % 7 = 0 THEN 'admin' ELSE 'member' END, ${NOW - 1_000} + c FROM generate_series(0, 599) c`);
      // One message id per delivery: (message_id, agent_id) is unique.
      await client.query(`INSERT INTO deliveries (id, workspace_id, message_id, agent_id, status, created_at, seq)
        SELECT 'dl_' || w || '_' || i, CASE WHEN w = 0 THEN '${ws}' ELSE 'ws_' || w END, 'msg_' || w || '_' || i, 'ag_' || w || '_' || (i % 100),
          CASE WHEN i % 3 = 0 THEN 'acked' ELSE 'queued' END, ${NOW - 10_000} + i, i
        FROM generate_series(0, ${W}) w, generate_series(0, 999) i`);
      await client.query(`INSERT INTO deliveries (id, workspace_id, message_id, agent_id, mode, reason, status, expires_at, created_at, seq)
        SELECT 'dl_subject_' || lpad(((i * 37) % 400)::text, 5, '0') || '_' || i, '${ws}', 'msg_0_' || i, '${subject}',
          CASE WHEN i % 2 = 1 THEN 'wait' ELSE 'immediate' END, CASE WHEN i % 3 = 0 THEN 'reason ' || i END,
          CASE WHEN i % 4 = 0 THEN 'delivered' ELSE 'queued' END, CASE WHEN i % 5 = 0 THEN ${NOW} + 3600000 END, ${NOW - 10_000} + i / 3, i + 1
        FROM generate_series(0, 399) i`);
      await client.query(`INSERT INTO deliveries (id, workspace_id, message_id, agent_id, status, expires_at, created_at, seq) VALUES
        ('dl_s_acked', '${ws}', 'msg_0_1000', '${subject}', 'acked', NULL, ${NOW - 20_000}, 1001),
        ('dl_s_expired', '${ws}', 'msg_0_1001', '${subject}', 'queued', 1, ${NOW - 20_000}, 1002)`);
      await client.query(`ANALYZE ${tables.join(', ')}`);

      const { rows } = await client.query(query.sql, query.params);
      const agentRow = rows.filter(row => row.kind === 'agent');
      const memberRows = rows.filter(row => row.kind === 'channel');
      const deliveryRows = rows.filter(row => row.kind === 'delivery').sort((a, b) => Number(a.ord) - Number(b.ord));
      expect(agentRow).toHaveLength(1);
      expect(memberRows).toHaveLength(600);
      expect(deliveryRows).toHaveLength(LIMIT);
      expect(rows).toHaveLength(1 + 600 + LIMIT);
      expect(rows.filter(row => row.metadata !== null || row.capabilities !== null).map(row => row.kind)).toEqual(['agent']);
      // Decoding through the PostgreSQL columns gives the builder's types.
      const [a] = agentRow;
      expect(pgSchema.agents.metadata.mapFromDriverValue(a.metadata)).toEqual({ team: 'core', nested: { n: 1 } });
      expect(pgSchema.agents.capabilities.mapFromDriverValue(a.capabilities)).toEqual({ tools: ['read'] });
      expect(pgSchema.agents.createdAt.mapFromDriverValue(a.at)).toEqual(new Date((NOW - 86_400) * 1_000));
      expect(pgSchema.agents.lastSeen.mapFromDriverValue(a.last_seen)).toEqual(new Date((NOW - 60) * 1_000));
      expect([a.node_name, a.node_role, a.node_machine_id]).toEqual(['detail-node', 'broker', 'machine-1']);
      expect(pgSchema.channelMembers.joinedAt.mapFromDriverValue(memberRows.find(row => row.id === 'ch_0_5').at))
        .toEqual(new Date((NOW - 1_000 + 5) * 1_000));
      // Oldest first, ties by id; acked and expired rows stay out.
      const { rows: expected } = await client.query(`SELECT id FROM deliveries WHERE workspace_id = $1 AND agent_id = $2
        AND status IN ('queued', 'delivered') AND (expires_at IS NULL OR expires_at > ${NOW}) ORDER BY created_at, id LIMIT ${LIMIT}`, [ws, subject]);
      expect(deliveryRows.map(row => row.id)).toEqual(expected.map(row => row.id));
      expect(pgSchema.deliveries.createdAt.mapFromDriverValue(deliveryRows[0].at)).toEqual(new Date((NOW - 10_000) * 1_000));

      const { rows: explained } = await client.query(`EXPLAIN (FORMAT JSON) ${query.sql}`, query.params);
      const scans: Array<{ type: string; index?: string; relation?: string; cond?: string; parent?: string }> = [];
      const walk = (node: Record<string, unknown>, parent?: string) => {
        scans.push({ type: node['Node Type'] as string, index: node['Index Name'] as string | undefined,
          relation: node['Relation Name'] as string | undefined, cond: node['Index Cond'] as string | undefined, parent });
        for (const child of (node.Plans as Array<Record<string, unknown>> | undefined) ?? []) walk(child, node['Node Type'] as string);
      };
      walk((explained[0]['QUERY PLAN'] as Array<{ Plan: Record<string, unknown> }>)[0].Plan);
      const summary = JSON.stringify(scans);
      expect(scans.filter(scan => scan.type === 'Seq Scan'), summary).toEqual([]);
      expect(scans.filter(scan => scan.type === 'Sort'), summary).toEqual([]);
      expect(scans.find(scan => scan.index === 'agents_workspace_name_unique'), summary).toBeDefined();
      expect(scans.find(scan => scan.relation === 'nodes')?.index, summary).toBe('nodes_pkey');
      expect(scans.find(scan => scan.index === 'idx_channel_members_agent'), summary).toBeDefined();
      const pending = scans.find(scan => scan.index === 'idx_deliveries_agent_active_created');
      expect(pending?.cond, summary).toMatch(/workspace_id.*agent_id/);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.end();
    }
  });
});
