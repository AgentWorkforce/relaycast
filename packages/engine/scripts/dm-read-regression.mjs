// Run after building @relaycast/engine. Counts D1 binding calls, including
// concurrent outcome reads, without assuming anything about network latency.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/d1';
import { brandSqliteEngineDb, schema } from '../dist/index.js';
import { getSqliteDb, runMigrations } from '../dist/adapters/node/database.js';
import { sendDm } from '../dist/engine/dm.js';
import { putMessagingPolicy } from '../dist/engine/messagingPolicy.js';
import { APPROVAL_NOTICE_AGENT_NAME } from '../dist/engine/messageMetadata.js';
import { a2aAgentByRelayNameQuery, a2aAgentFromRows, getA2aAgentByRelayName } from '../dist/engine/a2a.js';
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
  const results = [];
  const db = brandSqliteEngineDb(drizzle({
    prepare(sql) {
      return {
        bind(...params) {
          const stmt = d1.prepare(sql).bind(...params);
          function execute(method, args) {
            calls.push([sql]);
            return stmt[method](...args);
          }
          return {
            stmt, sql,
            run: (...args) => execute('run', args),
            raw: (...args) => execute('raw', args),
            all: (...args) => execute('all', args),
          };
        },
      };
    },
    batch(statements) {
      calls.push(statements.map(item => item.sql));
      return d1.batch(statements.map(item => item.stmt));
    },
  }, { schema }));
  await db.insert(schema.workspaces).values({ id: 'ws', name: 'ws', apiKeyHash: 'hash' });
  await db.insert(schema.agents).values(['alice', 'bob'].map(name => ({ id: name, workspaceId: 'ws', name, tokenHash: name })));
  const send = (key, to = 'bob', options = {}) => sendDm(db, 'ws', 'alice', { to, text: 'hello' }, { idempotencyKey: key, ...options });
  function report(test, expected) {
    // Policy refresh is time-based, so tolerate a refresh on slow CI.
    const measured = calls.filter(batch => !batch[0].includes('from "messaging_policies"'));
    const result = { test, requests: calls.length, statements: calls.flat().length, policyReads: calls.length - measured.length };
    results.push(result);
    console.log(result);
    assert.equal(measured.length, expected);
    calls.length = 0;
  }
  calls.length = 0;
  const first = await send('one');
  report('first', 12);
  const repeat = await send('two');
  assert.equal(first.conversation_id, repeat.conversation_id);
  assert.equal(calls.filter(batch => batch.some(sql => !sql.startsWith('select '))).length, 1);
  report('repeat', 6);

  const replay = await send('two', 'bob', { resolveWorkspaceDeliveryPolicy: () => assert.fail('policy ran on replay') });
  assert.equal(replay.id, repeat.id);
  assert.equal(replay._idempotency_replayed, true);
  assert.equal(replay._delivery.id, repeat._delivery.id);
  assert.equal(calls[0].length, 2);
  report('replay', 1);
  await assert.rejects(send('two', 'unknown'), { code: 'idempotency_key_reused', status: 409 });
  report('conflict', 1);
  await send(undefined);
  report('unkeyed', 5);
  const self = await send('self', '@self');
  report('self first', 10);
  const again = await send('self2', '@self');
  assert.equal(again.conversation_id, self.conversation_id);
  assert.equal(again._delivery, null);
  report('self repeat', 4);

  // A conditional claim delete invalidates both rows in the first read batch.
  await d1.prepare('UPDATE direct_dm_idempotency SET created_at = 0').run();
  const fresh = await send('two');
  assert.notEqual(fresh.id, repeat.id);
  const deleted = calls.findIndex(batch => batch[0].startsWith('delete from "direct_dm_idempotency"'));
  assert.ok(deleted > 0);
  assert.match(calls[deleted + 1][0], /from "direct_dm_idempotency"/);
  assert.match(calls[deleted + 2][0], /from "a2a_egress"/);

  // Joined names and statuses must survive D1's object-keyed batch results.
  await db.insert(schema.nodes).values({
    id: 'node', workspaceId: 'ws', name: 'laptop', tokenHash: 'node-token', machineId: 'machine',
  });
  await d1.prepare("UPDATE agents SET location_node_id='node' WHERE id='alice'").run();
  const stamped = await send('stamp');
  const metadata = await d1.prepare('SELECT metadata FROM messages WHERE id=?').bind(stamped.id).first('metadata');
  assert.match(metadata, /alice@laptop/);
  await db.insert(schema.agents).values({ id: 'carol', name: 'carol', workspaceId: 'ws', tokenHash: 'carol', status: 'offline' });
  await db.insert(schema.a2aAgents).values({
    id: 'peer', workspaceId: 'ws', relayAgentId: 'carol', externalUrl: 'https://peer.example', status: 'paused',
    agentCard: { name: 'peer', url: 'https://peer.example', version: '1', skills: [{ id: 'chat', name: 'chat' }] },
  });
  const [target] = await db.batch([a2aAgentByRelayNameQuery(db, 'ws', 'carol')]);
  assert.deepEqual(a2aAgentFromRows(target), await getA2aAgentByRelayName(db, 'ws', 'carol'));
  const mismatch = { code: 'recipient_identity_mismatch', status: 409 };
  await assert.rejects(send('external', 'carol', { expectedRecipientAgentId: 'carol' }), mismatch);
  await assert.rejects(send('qualified', 'carol', { senderQualified: true }), { code: 'sender_incarnation_invalid' });
  await assert.rejects(send('moved', 'bob', {
    expectedRecipientAgentId: 'bob',
    async resolveWorkspaceDeliveryPolicy() {
      await d1.prepare("UPDATE agents SET name='renamed' WHERE id='bob'").run();
    },
  }), mismatch);
  await d1.prepare("UPDATE agents SET name='bob' WHERE id='bob'").run();

  await putMessagingPolicy(db, 'ws', {
    generation: 1, mode: 'enforce', defaultScope: 'everyone', guestGrants: [],
    people: ['alice', 'bob'].map(personId => ({ personId, scope: 'only', allow: [], teams: [], admin: false, guest: false })),
    agents: ['alice', 'bob'].map(agentId => ({ agentId, personId: agentId })),
  });
  calls.length = 0;
  await assert.rejects(send('denied', 'bob', { expectedRecipientAgentId: 'bob' }), { code: 'agent_not_found', status: 404 });
  assert.ok(!calls.flat().some(sql => sql.includes('dm_conversation_reservations')));
  assert.equal((await send('two')).id, fresh.id);

  const notice = { systemNotice: true, skipA2aIntercept: true, recipientAgentId: 'bob', idempotencyKey: 'notice' };
  await assert.rejects(send('notice', 'bob', notice), { code: 'approval_notice_unavailable' });
  await db.insert(schema.agents).values({
    id: 'system', name: APPROVAL_NOTICE_AGENT_NAME, workspaceId: 'ws', tokenHash: 'system', type: 'system',
  });
  const privateSend = await sendDm(db, 'ws', 'system', { to: 'bob', text: 'private decision' }, notice);
  assert.equal(privateSend._delivery.agentId, 'bob');
  assert.equal(await d1.prepare('SELECT count(*) FROM message_logs WHERE message_id=?').bind(privateSend.id).first('count(*)'), 0);
  assert.equal(await d1.prepare("SELECT count(*) FROM workspace_events WHERE payload LIKE '%private decision%'").first('count(*)'), 0);
  if (process.env.CAPACITY_RESULTS) writeFileSync(process.env.CAPACITY_RESULTS, JSON.stringify({ results }, null, 2));
} finally {
  handle.sqlite.close();
  await worker.dispose();
}
