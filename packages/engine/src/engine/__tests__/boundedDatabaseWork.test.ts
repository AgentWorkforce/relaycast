import { afterEach, describe, expect, it, vi } from 'vitest';
import { brandSqliteEngineDb } from '../../adapters/sqlite-handle.js';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getSqliteDb, runMigrations, type SqliteDbHandle } from '../../adapters/node/database.js';
import * as schema from '../../db/tables.js';
import type { EngineDb } from '../../ports/database.js';
import type { DurableDeliveryFrame, NodeConnectionRegistry } from '../../ports/realtime.js';
import { sendDurableDeliveryBatch } from '../deliverySocket.js';
import { acceptDeliveries, deliverPendingToNode, fetchDueNodeDeliveryEvents } from '../delivery.js';
import { pruneExpired } from '../retention.js';
import { reconcileInventory } from '../node.js';

// bun:sqlite (the standalone binary's driver, under `npm run test:bun`) has no
// user-defined SQL functions, which this visit-counting probe relies on.
const userFunctions = !process.versions.bun;

const handles: SqliteDbHandle[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const handle of handles.splice(0)) handle.sqlite.close(); });

function fixture(history = 10_000, active = 125) {
  const handle = getSqliteDb(':memory:');
  handles.push(handle);
  runMigrations(handle);
  const sqlite = handle.sqlite;
  sqlite.exec(`
    INSERT INTO workspaces(id,name,api_key_hash) VALUES ('ws','test','key');
    INSERT INTO nodes(id,workspace_id,name,token_hash) VALUES ('node','ws','node','node-key');
    INSERT INTO agents(id,workspace_id,name,token_hash,location_type,location_node_id,provider_name)
      VALUES ('agent','ws','recipient','agent-key','via_node','node','provider');
    INSERT INTO channels(id,workspace_id,name) VALUES ('channel','ws','general');
  `);
  const message = sqlite.prepare("INSERT INTO messages(id,workspace_id,channel_id,agent_id,body) VALUES (?,'ws','channel','agent','body')");
  const delivery = sqlite.prepare(`INSERT INTO deliveries(id,workspace_id,message_id,agent_id,status,seq,route_node_kind)
    VALUES (?,'ws',?,'agent',?,?,'ws')`);
  sqlite.transaction(() => {
    for (let n = 1; n <= history + active; n++) {
      const id = String(n).padStart(10, '0');
      message.run(id); delivery.run('d' + id, id, n <= history ? 'acked' : 'queued', n);
    }
  })();
  sqlite.exec('ANALYZE');
  const queries: { sql: string; params: unknown[] }[] = [];
  const db = brandSqliteEngineDb(drizzle(sqlite, { schema, logger: { logQuery: (sql, params) => queries.push({ sql, params }) } }));
  const frames: { seq: number }[] = [];
  const send = vi.fn(async (_ws, _node, _provider, frame) => { frames.push(frame); return true; });
  const ready = vi.fn(() => true);
  const registry = {
    sendToProvider: send, isProviderAgentDeliveryReady: ready,
    // Exercise the actual owner validation/mark/barrier, retaining each test's
    // controlled socket callback and its failure/handoff/cursor mutations.
    sendDurableDeliveryBatchToProvider: (workspace: string, node: string, provider: string, frames: readonly DurableDeliveryFrame[]) =>
      sendDurableDeliveryBatch(db, workspace, node, provider, frames, ({ frame }) => send(workspace, node, provider, frame)),
  } as unknown as NodeConnectionRegistry;
  return { db, sqlite, queries, registry, send, ready, frames };
}

describe('bounded database work with retained history', () => {
  it('replays every page in order using active-mailbox and primary-key seeks', async () => {
    const f = fixture();
    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node', { providerName: 'provider' })).toBe(125);
    expect(f.frames.map(frame => frame.seq)).toEqual(Array.from({ length: 125 }, (_, n) => 10_001 + n));
    const pages = f.queries.filter(q => q.sql.includes('INDEXED BY idx_deliveries_agent_active_seq'));
    expect(pages).toHaveLength(3);
    for (const query of pages) {
      expect(query.params.at(-1)).toBe(50);
      const plan = JSON.stringify(f.sqlite.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params));
      expect(plan).toContain('SEARCH deliveries USING INDEX idx_deliveries_agent_active_seq');
      expect(plan).not.toContain('USE TEMP B-TREE');
    }
    const idReads = f.queries.filter(q => q.sql.startsWith('select') && q.sql.includes('INDEXED BY idx_deliveries_id_lookup'));
    const hydration = idReads.filter(q => q.sql.includes('inner join "messages"'));
    expect(hydration).toHaveLength(3);
    const revalidation = idReads.filter(q => !q.sql.includes('inner join "messages"'));
    expect(revalidation).toHaveLength(125);
    for (const query of revalidation) expect(query.params.at(-1)).toBe(1);
    for (const query of idReads) {
      expect(query.params.length).toBeLessThan(100);
      const plan = JSON.stringify(f.sqlite.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params));
      expect(plan).toContain('SEARCH deliveries USING INDEX idx_deliveries_id_lookup');
    }
  });

  it('settles delivered and accepted id pages with id-index seeks, never a status or workspace index', async () => {
    const f = fixture();
    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node', { providerName: 'provider' })).toBe(125);
    const accepted = await acceptDeliveries(f.db, 'ws', 'node', 'provider', 'recipient', { upToSeq: 10_125 });
    expect(accepted?.accepted_delivery_ids).toHaveLength(125);
    const writes = f.queries.filter(q => /^update "deliveries"/.test(q.sql) || (q.sql.startsWith('select "id", "reply_message_id", "replied_at" from "deliveries"') && q.sql.includes('"deliveries"."id" in (')));
    // Three replay pages and three acceptance pages, each a pending-reply read plus its transition.
    expect(writes).toHaveLength(12);
    for (const query of writes) {
      const plan = JSON.stringify(f.sqlite.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params));
      expect(plan).toMatch(/SEARCH deliveries USING INDEX (idx_deliveries_id_lookup|sqlite_autoindex_deliveries_1) \(id=\?\)/);
    }
  });

  it('does not overtake a failed lower sequence and resumes it on the next trigger', async () => {
    const f = fixture(0, 125);
    f.send.mockImplementation(async (_ws, _node, _provider, frame) => {
      if (frame.seq === 3) return false;
      f.frames.push(frame); return true;
    });
    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node')).toBe(2);
    expect(f.frames.map(frame => frame.seq)).toEqual([1, 2]);
    f.send.mockImplementation(async (_ws, _node, _provider, frame) => { f.frames.push(frame); return true; });
    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node')).toBe(125);
  });

  it('rechecks cumulative ACKs between pages without stranding later work', async () => {
    const f = fixture(0, 125);
    f.send.mockImplementation(async (_ws, _node, _provider, frame) => {
      f.frames.push(frame);
      if (frame.seq === 50) f.sqlite.exec("UPDATE agents SET delivery_ack_seq = 100 WHERE id = 'agent'");
      return true;
    });
    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node')).toBe(75);
    expect(f.frames.map(frame => frame.seq)).toEqual([
      ...Array.from({ length: 50 }, (_, n) => n + 1), ...Array.from({ length: 25 }, (_, n) => n + 101),
    ]);
  });

  it('coalesces concurrent triggers and schedules a trailing pass for changed readiness', async () => {
    const f = fixture(0, 1);
    let finish!: () => void;
    f.send.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = () => resolve(true); }));
    const first = deliverPendingToNode(f.db, f.registry, 'ws', 'node');
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
    const second = deliverPendingToNode(f.db, f.registry, 'ws', 'node');
    expect(second).not.toBe(first);
    finish();
    await Promise.all([first, second]);
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it('uses the initial-attempt seek rather than scanning settled history for cron redrive', async () => {
    const f = fixture(10_000, 3);
    expect(await fetchDueNodeDeliveryEvents(f.db)).toHaveLength(3);
    const query = f.queries.find(q => q.sql.includes('INDEXED BY idx_deliveries_node_initial') && !q.sql.includes('DESC'))!;
    expect(query).toBeDefined();
    const plan = JSON.stringify(f.sqlite.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params));
    expect(plan).toContain('SEARCH deliveries USING INDEX idx_deliveries_node_initial');
  });

  it.skipIf(!userFunctions).each([100, 10_000])('counts redrive candidate visits through %i expired rows', async (history) => {
    const f = fixture(0, history + 1);
    f.sqlite.prepare('UPDATE deliveries SET expires_at = 1 WHERE seq <= ?').run(history);
    let visits = 0;
    f.sqlite.function('record_redrive_visit', () => { visits++; return 1; });

    // The production query observed in #389 filters expiry before LIMIT.
    // Even though it returns one ID, it walks every expired candidate first.
    const baseline = f.sqlite.prepare(`
      SELECT id FROM deliveries
      WHERE record_redrive_visit() = 1
        AND status = ? AND route_node_kind IN (?, ?, ?, ?)
        AND (expires_at IS NULL OR expires_at > ?)
        AND next_attempt_at IS NULL
      ORDER BY created_at, id LIMIT ?
    `).all('queued', 'http_push', 'ws', 'fleet_ws', 'direct_ws', 2, 25);
    expect(baseline).toHaveLength(1);
    expect(visits).toBe(history + 1);

    expect(await fetchDueNodeDeliveryEvents(f.db, { now: new Date(2_000), limit: 25 })).toHaveLength(0);
    const reads = f.queries.filter(q => q.sql.includes('INDEXED BY idx_deliveries_node_initial'));
    expect(reads).toHaveLength(2); // One high-water seek and one metadata window.
    const counts = reads.map(query => {
      visits = 0;
      // Keep the actual engine predicates, bounds, ordering and index. Count
      // candidate visits before post-page expiry filtering, not result rows.
      const counted = query.sql.replace('WHERE', 'WHERE record_redrive_visit() = 1 AND');
      f.sqlite.prepare(counted).all(...query.params);
      return visits;
    });
    expect(counts).toEqual([1, 25]);
  });

  it.each([undefined, 'ws'])('keeps maximum redrive hydration under the D1 bind limit (workspace=%s)', async (workspaceId) => {
    const f = fixture(0, 200);
    expect(await fetchDueNodeDeliveryEvents(f.db, { workspaceId, limit: 200 })).toHaveLength(200);
    expect(f.queries.every(query => query.params.length <= 100)).toBe(true);
    expect(f.queries.filter(query => query.sql.includes('from "message_attachments"'))).toHaveLength(4);
  });

  it.each([false, true])('bounds excluded candidates and resumes past expired rows (retry=%s)', async (retry) => {
    const f = fixture(10_000, 55);
    f.sqlite.exec(`UPDATE deliveries SET status = 'queued', route_node_kind = 'other' WHERE seq <= 10000;
      UPDATE deliveries SET expires_at = 1 WHERE seq > 10000 AND seq <= 10050;`);
    if (retry) f.sqlite.exec('UPDATE deliveries SET next_attempt_at = 1');
    const opts = { limit: 25 };
    expect(await fetchDueNodeDeliveryEvents(f.db, opts)).toHaveLength(0);
    // A new adapter handle reads durable progress, not process-local state.
    const nextDb = brandSqliteEngineDb(drizzle(f.sqlite, { schema }));
    expect(await fetchDueNodeDeliveryEvents(nextDb, opts)).toHaveLength(0);
    const due = await fetchDueNodeDeliveryEvents(f.db, opts);
    expect(due.map(event => event.delivery.seq)).toEqual([10051, 10052, 10053, 10054, 10055]);
    const index = retry ? 'idx_deliveries_node_retry' : 'idx_deliveries_node_initial';
    const scans = f.queries.filter(q => q.sql.includes('INDEXED BY ' + index) && !q.sql.includes('DESC'));
    for (const query of scans) {
      expect(query.params.at(-1)).toBe(25);
      expect(f.sqlite.prepare(query.sql).all(...query.params).length).toBeLessThanOrEqual(25);
      expect(query.sql.split('WHERE')[1]).not.toContain('expires_at');
      const plan = JSON.stringify(f.sqlite.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params));
      expect(plan).toContain('SEARCH deliveries USING INDEX ' + index);
      expect(plan).not.toContain('USE TEMP B-TREE');
    }
  });

  it('seeks scoped redrive without traversing another workspace or advancing its cursor', async () => {
    const f = fixture(10_000, 3);
    f.sqlite.exec(`INSERT INTO workspaces(id,name,api_key_hash) VALUES ('other','other','other-key');
      UPDATE deliveries SET workspace_id = 'other', status = 'queued' WHERE seq <= 10000;`);
    expect(await fetchDueNodeDeliveryEvents(f.db, { workspaceId: 'ws' })).toHaveLength(3);
    const query = f.queries.find(q => q.sql.includes('INDEXED BY idx_deliveries_node_initial_workspace') && !q.sql.includes('DESC'))!;
    const plan = JSON.stringify(f.sqlite.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params));
    expect(plan).toContain('workspace_id=?');
    expect(f.sqlite.prepare("SELECT count(*) AS n FROM maintenance_cursors WHERE id LIKE '%other%'").get()).toEqual({ n: 0 });
  });

  it('wraps redrive at its captured fence even if more queued rows arrive', async () => {
    const f = fixture(0, 4);
    const opts = { limit: 2 };
    expect((await fetchDueNodeDeliveryEvents(f.db, opts)).map(e => e.delivery.seq)).toEqual([1, 2]);
    f.sqlite.exec(`INSERT INTO messages(id,workspace_id,channel_id,agent_id,body) VALUES ('0000000005','ws','channel','agent','new');
      INSERT INTO deliveries(id,workspace_id,message_id,agent_id,status,seq,route_node_kind)
      VALUES ('d0000000005','ws','0000000005','agent','queued',5,'ws');`);
    expect((await fetchDueNodeDeliveryEvents(f.db, opts)).map(e => e.delivery.seq)).toEqual([3, 4]);
    expect((await fetchDueNodeDeliveryEvents(f.db, opts)).map(e => e.delivery.seq)).toEqual([1, 2]);
  });

  it.each(['{broken', 'null', '{"next":99}', '[]'])('repairs a malformed retention cursor: %s', async (cursor) => {
    const f = fixture(1, 0);
    f.sqlite.prepare("INSERT INTO maintenance_cursors(id,cursor) VALUES ('retention-v1',?)").run(cursor);
    await expect(pruneExpired(f.db)).resolves.toMatchObject({ deliveries: 0 });
    const saved = f.sqlite.prepare("SELECT cursor FROM maintenance_cursors WHERE id = 'retention-v1'").get() as { cursor: string };
    expect(JSON.parse(saved.cursor)).toMatchObject({ next: 0, positions: {}, highs: {} });
  });

  it('rejects invalid retention clocks before mutation when a default or workspace TTL is active', async () => {
    const f = fixture(1, 0);
    await expect(pruneExpired(f.db, { now: new Date(NaN) })).rejects.toThrow('Invalid retention clock');
    expect(f.queries.some(q => /^(DELETE|INSERT|UPDATE)/i.test(q.sql.trim()))).toBe(false);
    const defaults = { messageTtlDays: null, deliveryTtlDays: null, messageLogTtlDays: null, workspaceEventTtlDays: null };
    await expect(pruneExpired(f.db, { now: new Date(NaN), defaults })).resolves.toMatchObject({ deliveries: 0 });
    f.sqlite.exec(`UPDATE workspaces SET retention = '{"message_ttl_days":7}'`);
    await expect(pruneExpired(f.db, { now: new Date(NaN), defaults })).rejects.toThrow('Invalid retention clock');
  });

  it('advances retained-only candidate pages durably and never scans active deliveries for retention', async () => {
    const f = fixture();
    f.sqlite.exec(`UPDATE deliveries SET created_at = 1;
      UPDATE workspaces SET retention = '{"delivery_ttl_days":null}'`);
    const opts = { batchLimit: 10, maxBatches: 1 };
    expect((await pruneExpired(f.db, opts)).deliveries).toBe(0);
    const cursor = () => JSON.parse((f.sqlite.prepare("SELECT cursor FROM maintenance_cursors WHERE id = 'retention-v1'").get() as { cursor: string }).cursor);
    expect(cursor().positions.deliveries[1]).toBe('d0000000010');
    // A new handle simulates the next isolate; progress is not process memory.
    const nextDb = brandSqliteEngineDb(drizzle(f.sqlite, { schema }));
    await pruneExpired(nextDb, opts);
    expect(cursor().positions.deliveries[1]).toBe('d0000000020');
    const pages = f.queries.filter(q => q.sql.includes('WITH page AS MATERIALIZED'));
    expect(pages).toHaveLength(4); // globally disabled message retention does no candidate scan
    for (const query of pages) {
      expect(query.params.at(-1)).toBe(10);
      expect(f.sqlite.prepare(query.sql).all(...query.params).length).toBeLessThanOrEqual(10);
      expect(query.sql).not.toContain('SELECT *');
    }
  });

  it('makes progress past event high-water rows and wraps without resetting event sequence authority', async () => {
    const f = fixture(0, 0);
    const insert = f.sqlite.prepare("INSERT INTO workspace_events(workspace_id,seq,type,payload,created_at) VALUES (?,?,'test','{}',1)");
    f.sqlite.transaction(() => {
      for (let n = 0; n < 250; n++) insert.run('retained-' + String(n).padStart(3, '0'), 1);
      insert.run('z-target', 1); insert.run('z-target', 2);
    })();
    for (let pass = 0; pass < 6; pass++) await pruneExpired(f.db, { batchLimit: 50, maxBatches: 1 });
    expect(f.sqlite.prepare("SELECT seq FROM workspace_events WHERE workspace_id = 'z-target'").all()).toEqual([{ seq: 2 }]);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM workspace_events').get()).toEqual({ n: 251 });
    // Every candidate query stays bounded even though almost every row must remain.
    const eventPages = f.queries.filter(q => q.sql.includes('WITH page AS MATERIALIZED') && q.sql.includes('idx_workspace_events_retention'));
    expect(eventPages).toHaveLength(6);
    for (const query of eventPages.slice(1)) {
      const plan = JSON.stringify(f.sqlite.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params));
      expect(plan).toContain('SEARCH workspace_events USING COVERING INDEX idx_workspace_events_retention');
    }
  });

  it('wraps a retained-only traversal at its captured fence despite continuous new arrivals', async () => {
    const f = fixture(4, 0);
    f.sqlite.exec(`UPDATE deliveries SET created_at = 1;
      UPDATE workspaces SET retention = '{"delivery_ttl_days":null}'`);
    const opts = { batchLimit: 2, maxBatches: 1 };
    const cursor = () => JSON.parse((f.sqlite.prepare("SELECT cursor FROM maintenance_cursors WHERE id = 'retention-v1'").get() as { cursor: string }).cursor);
    await pruneExpired(f.db, opts);
    expect(cursor().positions.deliveries[1]).toBe('d0000000002');
    expect(cursor().highs.deliveries[1]).toBe('d0000000004');
    f.sqlite.exec(`
      INSERT INTO messages(id,workspace_id,channel_id,agent_id,body) VALUES ('0000000005','ws','channel','agent','new');
      INSERT INTO deliveries(id,workspace_id,message_id,agent_id,status,seq,created_at)
        VALUES ('d0000000005','ws','0000000005','agent','acked',5,1);
    `);
    await pruneExpired(f.db, opts);
    expect(cursor().positions.deliveries).toBeUndefined();
    expect(cursor().highs.deliveries).toBeUndefined();
    await pruneExpired(f.db, opts);
    expect(cursor().positions.deliveries[1]).toBe('d0000000002');
    expect(cursor().highs.deliveries[1]).toBe('d0000000005');
  });

  it('checkpoints the next table before yielding to the elapsed run budget', async () => {
    const f = fixture(4, 0);
    let clock = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const original = f.db.run.bind(f.db);
    vi.spyOn(f.db, 'run').mockImplementation((query) => { clock += 2; return original(query); });
    await pruneExpired(f.db, { maxDurationMs: 1, defaults: { messageTtlDays: 30 } });
    const state = JSON.parse((f.sqlite.prepare("SELECT cursor FROM maintenance_cursors WHERE id = 'retention-v1'").get() as { cursor: string }).cursor);
    expect(state.next).toBe(1);
    expect(f.queries.filter(q => q.sql.includes('WITH page AS MATERIALIZED'))).toHaveLength(1);
  });
});

// Production D1 has no ANALYZE stats. Without them SQLite answered the
// per-node agent lookups from a workspace-leading index, reading every agent
// in the workspace (avg ~5.7k rows) to find one node's handful.
describe('per-node agent lookups in a large workspace without ANALYZE', () => {
  function crowdedWorkspace() {
    const handle = getSqliteDb(':memory:');
    handles.push(handle);
    runMigrations(handle);
    const sqlite = handle.sqlite;
    sqlite.exec(`
      INSERT INTO workspaces(id,name,api_key_hash) VALUES ('ws','test','key');
      INSERT INTO nodes(id,workspace_id,name,token_hash) VALUES ('node','ws','node','node-key');
      INSERT INTO agents(id,workspace_id,name,token_hash,location_type,location_node_id,provider_name)
        VALUES ('agent','ws','recipient','agent-key','via_node','node','provider');
    `);
    const agent = sqlite.prepare("INSERT INTO agents(id,workspace_id,name,token_hash) VALUES (?,'ws',?,?)");
    sqlite.transaction(() => {
      for (let n = 0; n < 2_000; n++) agent.run(`other-${n}`, `other-${n}`, `other-key-${n}`);
    })();
    const queries: { sql: string; params: unknown[] }[] = [];
    const db = brandSqliteEngineDb(drizzle(sqlite, { schema, logger: { logQuery: (sql, params) => queries.push({ sql, params }) } }));
    const registry = {
      sendToProvider: vi.fn(async () => true),
      isProviderAgentDeliveryReady: vi.fn(() => true),
    } as unknown as NodeConnectionRegistry;
    const planOf = (query: { sql: string; params: unknown[] }) =>
      JSON.stringify(sqlite.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params));
    return { db, queries, registry, planOf };
  }
  const nodeAgentReads = (queries: { sql: string }[]) => queries.filter((q) =>
    q.sql.startsWith('select') && q.sql.includes('"agents"."location_node_id" = ?') && !q.sql.includes('"agents"."id" in'));

  it('replays a node roster through the node index', async () => {
    const f = crowdedWorkspace();
    await deliverPendingToNode(f.db, f.registry, 'ws', 'node', { providerName: 'provider' });
    const reads = nodeAgentReads(f.queries).filter((q) => q.sql.includes('order by "agents"."name"'));
    expect(reads.length).toBeGreaterThan(0);
    for (const query of reads) expect(f.planOf(query)).toContain('idx_agents_location_node_fk');
  });

  it('reconciles a provider inventory through the node index', async () => {
    const f = crowdedWorkspace();
    await reconcileInventory(f.db, f.registry, 'ws', 'node', 'provider', []);
    const reads = nodeAgentReads(f.queries).filter((q) => q.sql.includes('"metadata" from "agents"'));
    expect(reads.length).toBeGreaterThan(0);
    for (const query of reads) expect(f.planOf(query)).toContain('idx_agents_location_node_fk');
  });
});
