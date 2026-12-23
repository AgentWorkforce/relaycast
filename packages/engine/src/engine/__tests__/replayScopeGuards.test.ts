import { afterEach, describe, expect, it, vi } from 'vitest';
import { brandSqliteEngineDb } from '../../adapters/sqlite-handle.js';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getSqliteDb, runMigrations, type SqliteDbHandle } from '../../adapters/node/database.js';
import * as schema from '../../db/tables.js';
import type { EngineDb } from '../../ports/database.js';
import type { DurableDeliveryFrame, NodeConnectionRegistry } from '../../ports/realtime.js';
import { sendDurableDeliveryBatch } from '../deliverySocket.js';
import { deliverPendingToNode } from '../delivery.js';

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
  sqlite.prepare('UPDATE agents SET delivery_ack_seq = ? WHERE id = ?').run(history, 'agent');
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

describe('mainline replay scope and handoff guards', () => {
  it('keeps a distinct result for a trigger arriving during an active replay', async () => {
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

  it('serializes overlapping node and agent scopes without dropping the trailing scope', async () => {
    const f = fixture(0, 2);
    let finish!: () => void;
    f.send.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = () => resolve(true); }));
    const first = deliverPendingToNode(f.db, f.registry, 'ws', 'node', { agentIds: ['agent'], providerName: 'provider' });
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
    const second = deliverPendingToNode(f.db, f.registry, 'ws', 'node');
    expect(second).not.toBe(first);
    await Promise.resolve();
    expect(f.send).toHaveBeenCalledOnce();
    finish();
    await Promise.all([first, second]);
    expect(f.send.mock.calls.map(call => call[3].seq)).toEqual([1, 2, 1, 2]);
  });

  it('reports errors only to their scope and continues queued work after failure', async () => {
    const f = fixture(0, 1);
    let fail!: () => void;
    f.send.mockImplementationOnce(() => new Promise<boolean>((_resolve, reject) => {
      fail = () => reject(new Error('first scope failed'));
    }));
    const first = deliverPendingToNode(f.db, f.registry, 'ws', 'node', { agentIds: ['agent'] });
    const firstResult = first.catch(error => error.message);
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
    const second = deliverPendingToNode(f.db, f.registry, 'ws', 'node');
    const duplicate = deliverPendingToNode(f.db, f.registry, 'ws', 'node');
    expect(duplicate).toBe(second);
    fail();
    expect(await firstResult).toBe('first scope failed');
    expect(await second).toBe(1);
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it('rechecks cumulative ACKs after a send within a hydrated page', async () => {
    const f = fixture(0, 4);
    f.send.mockImplementation(async (_ws, _node, _provider, frame) => {
      f.frames.push(frame);
      if (frame.seq === 1) f.sqlite.exec("UPDATE agents SET delivery_ack_seq = 3 WHERE id = 'agent'");
      return true;
    });
    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node')).toBe(2);
    expect(f.frames.map(frame => frame.seq)).toEqual([1, 4]);
  });

  it.each(['provider', 'location', 'status', 'message', 'unexpired-dead-lettered', 'unknown-expiry-dead-lettered'] as const)('does not treat a covered row with changed %s as skippable replay work', async change => {
    const f = fixture(0, 4);
    f.send.mockImplementation(async (_ws, _node, _provider, frame) => {
      f.frames.push(frame);
      if (frame.seq === 1) {
        f.sqlite.exec("UPDATE agents SET delivery_ack_seq = 3 WHERE id = 'agent'");
        f.sqlite.exec("UPDATE deliveries SET expires_at = 1 WHERE seq = 2");
        if (change === 'provider') f.sqlite.exec("UPDATE agents SET provider_name = 'replacement' WHERE id = 'agent'");
        else if (change === 'location') f.sqlite.exec("UPDATE agents SET location_type = 'self_connected' WHERE id = 'agent'");
        else if (change === 'status') f.sqlite.exec("UPDATE deliveries SET status = 'failed' WHERE seq = 2");
        else if (change === 'unexpired-dead-lettered') f.sqlite.exec("UPDATE deliveries SET status = 'dead_lettered', expires_at = 253402300799 WHERE seq = 2");
        else if (change === 'unknown-expiry-dead-lettered') f.sqlite.exec("UPDATE deliveries SET status = 'dead_lettered', expires_at = NULL WHERE seq = 2");
        else f.sqlite.exec(`
          INSERT INTO messages(id,workspace_id,channel_id,agent_id,body)
            VALUES ('9999999999','ws','channel','agent','replacement body');
          UPDATE deliveries SET message_id = '9999999999' WHERE seq = 2;
        `);
      }
      return true;
    });
    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node')).toBe(1);
    expect(f.frames.map(frame => frame.seq)).toEqual([1]);
    if (change === 'message') expect(f.sqlite.prepare("SELECT message_id FROM deliveries WHERE seq = 2").get())
      .toEqual({ message_id: '9999999999' });
    expect(f.sqlite.prepare("SELECT status FROM deliveries WHERE seq = 4").get()).toEqual({ status: 'queued' });
    // Only the frame actually written before the concurrent change is marked.
    expect(f.sqlite.prepare("SELECT status FROM deliveries WHERE seq = 1").get()).toEqual({ status: 'delivered' });
  });

  it('does not send remaining hydrated rows to the old provider after handoff', async () => {
    const f = fixture(0, 4);
    f.send.mockImplementation(async (_ws, _node, _provider, frame) => {
      f.frames.push(frame);
      f.sqlite.exec("UPDATE agents SET provider_name = 'new-provider' WHERE id = 'agent'");
      return true;
    });
    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node')).toBe(1);
    expect(f.frames.map(frame => frame.seq)).toEqual([1]);
  });

  function registerConnectGuest(f: ReturnType<typeof fixture>) {
    f.sqlite.exec(`
      INSERT INTO nodes(id,workspace_id,name,token_hash,role,machine_id)
        VALUES ('node_direct_agent','ws','direct-agent','direct-key','direct','cloud-agent');
      UPDATE agents SET origin_node_id = 'node_direct_agent',
        metadata = '{"source":"cloud-relay-connect","connect_id":"abcdefghijklmnopqrstuvwxyz0123456789","role":"guest"}'
        WHERE id = 'agent';
    `);
  }

  it('does not replay queued or delivered rows owned by a Relay Connect probe', async () => {
    const f = fixture(0, 2);
    registerConnectGuest(f);
    f.sqlite.exec("UPDATE deliveries SET status = 'delivered' WHERE seq = 2");

    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node')).toBe(0);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('stops replay when an agent becomes probe-pulled during a hydrated page', async () => {
    const f = fixture(0, 2);
    f.send.mockImplementation(async (_ws, _node, _provider, frame) => {
      f.frames.push(frame);
      registerConnectGuest(f);
      return true;
    });

    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node')).toBe(1);
    expect(f.frames.map(frame => frame.seq)).toEqual([1]);
  });

  it('keeps replaying a broker identity with copied Connect metadata', async () => {
    const f = fixture(0, 1);
    registerConnectGuest(f);
    f.sqlite.exec("UPDATE agents SET origin_node_id = 'node' WHERE id = 'agent'");
    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node')).toBe(1);
  });

  it('uses an indexed origin lookup and keeps a legacy agent without proof on its node', async () => {
    const f = fixture(0, 1);
    registerConnectGuest(f);
    f.sqlite.exec(`
      UPDATE agents SET origin_node_id = NULL WHERE id = 'agent';
      WITH RECURSIVE history(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM history WHERE n < 2000)
      INSERT INTO agent_identity_audit(id,workspace_id,agent_id,agent_name,action,authority,actor,reason,origin_actor)
      SELECT 'old-' || n, 'ws', 'agent', 'recipient', 'recover', 'workspace_admin', 'test', 'test', 'test'
      FROM history;
      ANALYZE;
    `);
    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node', { agentIds: ['agent'] })).toBe(1);
    const roster = f.queries.find(q => q.sql.includes('from "agents"'))!;
    const plan = f.sqlite.prepare('EXPLAIN QUERY PLAN ' + roster.sql).all(...roster.params) as { detail: string }[];
    expect(plan.map(row => row.detail)).toContainEqual(
      expect.stringMatching(/SEARCH agent_identity_audit USING INDEX .* \(id=\?\)/),
    );
  });

  it('bounds the roster read to the scoped agent ids instead of scanning the node', async () => {
    const f = fixture(0, 1);
    // Retained identities accumulate on a node's location_node_id forever. A
    // scoped replay (agent.register / agent.recover) must not read them all.
    f.sqlite.exec(`
      INSERT INTO nodes(id,workspace_id,name,token_hash) VALUES ('other-node','ws','other-node','nk');
      INSERT INTO agents(id,workspace_id,name,token_hash,location_type,location_node_id,provider_name,status)
        VALUES ('released-peer','ws','released-peer','k1','via_node','node','provider','released'),
               ('offline-peer','ws','offline-peer','k2','via_node','node','provider','offline'),
               ('other-node-agent','ws','other-node-agent','k3','via_node','other-node','provider','active')
    `);
    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node', { agentIds: ['agent'] })).toBe(1);
    const roster = f.queries.find(q => q.sql.includes('from "agents"'));
    expect(roster).toBeDefined();
    expect(roster!.sql).toContain('in (');
    expect(roster!.params).toContain('agent');
    expect(roster!.params).not.toContain('released-peer');
    expect(roster!.params).not.toContain('offline-peer');
    expect(f.frames.map(frame => frame.seq)).toEqual([1]);
  });

  it('orders a multi-chunk scoped roster in SQLite BINARY (UTF-8) name order', async () => {
    const f = fixture(0, 0);
    // `Ｚ` (U+FF3A, BMP) sorts before `🚀` (U+1F680, non-BMP) under SQLite's
    // BINARY collation — UTF-8 EF... < F0... — while UTF-16 code-unit order
    // puts `🚀` first (D83D < FF3A). The JS-side merge must match the
    // database or replay frames go out in a different order than the unscoped
    // `ORDER BY name` produced.
    f.sqlite.exec(`
      INSERT INTO agents(id,workspace_id,name,token_hash,status,location_type,location_node_id,provider_name)
        VALUES ('a-z','ws','Ｚ','k1','active','via_node','node','provider'),
               ('a-rocket','ws','🚀','k2','active','via_node','node','provider');
      INSERT INTO messages(id,workspace_id,channel_id,agent_id,body) VALUES ('mz','ws','channel','agent','z');
      INSERT INTO deliveries(id,workspace_id,message_id,agent_id,status,seq,route_node_kind)
        VALUES ('dz','ws','mz','a-z','queued',1,'ws');
      INSERT INTO messages(id,workspace_id,channel_id,agent_id,body) VALUES ('mr','ws','channel','agent','r');
      INSERT INTO deliveries(id,workspace_id,message_id,agent_id,status,seq,route_node_kind)
        VALUES ('dr','ws','mr','a-rocket','queued',1,'ws');
    `);
    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node', { agentIds: ['a-z', 'a-rocket'] })).toBe(2);
    expect(f.frames.map(frame => (frame as { agent: string }).agent)).toEqual(['Ｚ', '🚀']);
  });

  it('stops replay on an actual refused write without marking it or truncating ownership checks', async () => {
    const f = fixture(0, 3);
    f.send.mockImplementation(async (_ws, _node, _provider, frame) => {
      if (frame.seq === 2) return false;
      f.frames.push(frame); return true;
    });
    expect(await deliverPendingToNode(f.db, f.registry, 'ws', 'node')).toBe(1);
    expect(f.send.mock.calls.map(call => call[3].seq)).toEqual([1, 2]);
    expect(f.frames.map(frame => frame.seq)).toEqual([1]);
    expect(f.sqlite.prepare('SELECT seq, status FROM deliveries ORDER BY seq').all())
      .toEqual([{ seq: 1, status: 'delivered' }, { seq: 2, status: 'queued' }, { seq: 3, status: 'queued' }]);
  });

});
