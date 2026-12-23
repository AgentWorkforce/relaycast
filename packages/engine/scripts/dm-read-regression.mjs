// Run after building @relaycast/engine. Counts D1 binding calls, including
// concurrent outcome reads, without assuming anything about network latency.
import assert from 'node:assert/strict';
import { drizzle } from 'drizzle-orm/d1';
import { brandSqliteEngineDb, schema } from '../dist/index.js';
import { getSqliteDb, runMigrations } from '../dist/adapters/node/database.js';
import { sendDm } from '../dist/engine/dm.js';
import { createD1TestWorker } from './d1-test-worker.mjs';

const worker = createD1TestWorker();
const handle = getSqliteDb(':memory:');
try {
  const d1 = await worker.getD1Database('DB');
  runMigrations(handle);
  const { sqlite } = handle;
  const shadow = new Set(sqlite.prepare('PRAGMA table_list').all().filter(row => row.type === 'shadow').map(row => row.name));
  for (const row of sqlite.prepare(`SELECT name, sql FROM sqlite_schema
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, rowid`).all()) {
    if (!shadow.has(row.name)) await d1.prepare(row.sql).run();
  }

  // Drizzle hands bound statements to batch() or executes each individually.
  const calls = [];
  const db = brandSqliteEngineDb(drizzle({
    prepare(sql) {
      return { bind(...params) {
        const stmt = d1.prepare(sql).bind(...params);
        return { stmt, sql, ...Object.fromEntries(['run', 'raw', 'all'].map(method => [method, (...args) => {
          calls.push([sql]);
          return stmt[method](...args);
        }])) };
      }};
    },
    batch(statements) {
      calls.push(statements.map(item => item.sql));
      return d1.batch(statements.map(item => item.stmt));
    },
  }, { schema }));
  await db.insert(schema.workspaces).values({ id: 'ws', name: 'ws', apiKeyHash: 'hash' });
  await db.insert(schema.agents).values(['alice', 'bob'].map(name => ({ id: name, workspaceId: 'ws', name, tokenHash: name })));
  const send = (key, to = 'bob', options = {}) => sendDm(db, 'ws', 'alice', { to, text: 'hello' }, { idempotencyKey: key, ...options });
  function report(label) {
    console.log(label, calls.length, 'requests', calls.flat().length, 'statements', calls.map(batch => batch.map(sql => sql.match(/(?:into|from|update) "([^"]+)"/i)?.[1]).join('+')).join(' '));
    calls.length = 0;
  }
  calls.length = 0;
  const first = await send('one');
  report('first');
  const repeat = await send('two');
  assert.equal(first.conversation_id, repeat.conversation_id);
  report('repeat');
  const replay = await send('two');
  assert.equal(replay.id, repeat.id);
  assert.equal(replay._idempotency_replayed, true);
  report('replay');
  await send(undefined);
  report('unkeyed');
  await send('self', '@self');
  report('self first');
  await send('self2', '@self');
  report('self repeat');
} finally {
  handle.sqlite.close();
  await worker.dispose();
}
