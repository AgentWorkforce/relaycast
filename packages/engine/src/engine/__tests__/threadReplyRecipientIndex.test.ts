import { afterEach, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { brandSqliteEngineDb } from '../../adapters/sqlite-handle.js';
import { getSqliteDb, runMigrations, type SqliteDbHandle } from '../../adapters/node/database.js';
import * as schema from '../../db/tables.js';
import { buildReplyWebhookWrite, selectReplyRecipients } from '../threadReplyEvents.js';

const handles: SqliteDbHandle[] = [];
afterEach(() => { for (const handle of handles.splice(0)) handle.sqlite.close(); });

// Retained workspace history and no ANALYZE: without statistics SQLite can seek
// any workspace-leading deliveries index on `workspace_id = ?` and filter the
// retained rows, instead of the (message_id, agent_id) unique index.
function fixture() {
  const handle = getSqliteDb(':memory:');
  handles.push(handle);
  runMigrations(handle);
  const { sqlite } = handle;
  sqlite.exec(`
    INSERT INTO workspaces(id,name,api_key_hash) VALUES ('ws','test','key'), ('other','other','other-key');
    INSERT INTO agents(id,workspace_id,name,token_hash) VALUES
      ('a1','ws','alpha','t1'), ('a2','ws','beta','t2'), ('a3','ws','gamma','t3'), ('foreign','other','intruder','t4');
    INSERT INTO channels(id,workspace_id,name) VALUES ('channel','ws','general');
    INSERT INTO messages(id,workspace_id,channel_id,agent_id,body) VALUES ('reply','ws','channel','a1','reply');
  `);
  const message = sqlite.prepare(`INSERT INTO messages(id,workspace_id,channel_id,agent_id,body) VALUES (?,'ws','channel','a1','old')`);
  const delivery = sqlite.prepare(`INSERT INTO deliveries(id,workspace_id,message_id,agent_id,status,seq) VALUES (?,?,?,?,?,?)`);
  sqlite.transaction(() => {
    for (let n = 0; n < 3_000; n++) {
      message.run('old-' + n);
      delivery.run('old-del-' + n, 'ws', 'old-' + n, 'a2', 'acked', n + 1);
    }
    delivery.run('del-3', 'ws', 'reply', 'a3', 'queued', 1);
    delivery.run('del-2', 'ws', 'reply', 'a2', 'queued', 3_001);
    // A malformed historical row naming this message from another workspace.
    delivery.run('del-foreign', 'other', 'reply', 'foreign', 'queued', 1);
  })();
  const db = brandSqliteEngineDb(drizzle(sqlite, { schema }));
  const plan = (query: { sql: string; params: unknown[] }) =>
    JSON.stringify(sqlite.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params));
  return { sqlite, db, plan };
}

function expectMessageSeek(plan: string) {
  expect(plan).toContain('SEARCH deliveries USING INDEX deliveries_message_agent_unique (message_id=?)');
  expect(plan).not.toMatch(/idx_deliveries_(status|expires|agent_status|agent_active)|deliveries_agent_seq_unique/);
  expect(plan).not.toContain('SCAN deliveries');
}

const expected = [
  { agent_id: 'a2', agent_name: 'beta', delivery_id: 'del-2', seq: 3_001 },
  { agent_id: 'a3', agent_name: 'gamma', delivery_id: 'del-3', seq: 1 },
];

describe('thread reply recipient reads with retained workspace history', () => {
  it('seeks the transactional recipient read by message and keeps the workspace guard', async () => {
    const f = fixture();
    const query = selectReplyRecipients(f.db, 'ws', 'reply');
    expectMessageSeek(f.plan(query.toSQL()));
    expect(query.toSQL().sql).toContain('+"deliveries"."workspace_id" = ?');
    const rows = await query;
    expect([...rows].sort((a, b) => a.agent_id.localeCompare(b.agent_id))).toEqual(expected);
    expect(await selectReplyRecipients(f.db, 'other', 'reply')).toEqual([
      { agent_id: 'foreign', agent_name: 'intruder', delivery_id: 'del-foreign', seq: 1 },
    ]);
    expect(await selectReplyRecipients(f.db, 'missing', 'reply')).toEqual([]);
  });

  it('seeks the D1 pending_events INSERT ... SELECT by message and keeps the workspace guard', async () => {
    const f = fixture();
    const data = { parent_id: 'parent', channel_name: 'general' };
    const write = buildReplyWebhookWrite(f.db, 'ws', 'reply', data, null)!;
    expectMessageSeek(f.plan(write.toSQL()));
    expect(write.toSQL().sql).toContain('+"deliveries"."workspace_id" = ?');
    const [row] = await write;
    expect(row!.payload).toEqual({ ...data, recipients: expected });

    // A recipient-filtered subscription keeps the same seek and the same guard.
    f.sqlite.exec(`DELETE FROM pending_events`);
    const filtered = buildReplyWebhookWrite(f.db, 'ws', 'reply', data, [{ events: ['thread.reply'], filter: { recipients: ['gamma', 'intruder'] } }])!;
    expectMessageSeek(f.plan(filtered.toSQL()));
    expect((await filtered)[0]!.payload).toEqual({ ...data, recipients: expected });
    f.sqlite.exec(`DELETE FROM pending_events`);
    // `intruder` is a delivery recipient only in the other workspace.
    expect(await buildReplyWebhookWrite(f.db, 'ws', 'reply', data, [{ events: ['thread.reply'], filter: { recipients: ['intruder'] } }])!).toEqual([]);
    expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM pending_events').get()).toEqual({ n: 0 });
  });
});
