// Keyed thread replies over HTTP on local workerd D1 (no interactive
// transactions): the scoped receipt and the reply commit in one batch, and a
// retry replays the original after post-commit read, KV or batch failures.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createNodeRuntime } from '../dist/adapters/node/index.js';
import { brandSqliteEngineDb, createEngine, schema } from '../dist/index.js';
import { deliverEvent, withStoredRecipients } from '../dist/engine/eventDelivery.js';
import { sweepPendingEvents } from '../dist/engine/eventQueue.js';
import { listWorkspaceEvents } from '../dist/engine/workspaceEvents.js';
import { senderRequestId } from '../dist/engine/senderProtocol.js';
import { drizzle } from 'drizzle-orm/d1';
import { createD1TestWorker } from './d1-test-worker.mjs';

const results = [];
const hash = (x) => createHash('sha256').update(x).digest('hex');
const runtime = createNodeRuntime({
  dbPath: ':memory:', baseUrl: 'http://localhost:0', fileDir: `/tmp/thread-reply-d1-files-${randomUUID()}`,
  config: { environment: 'test' }, presence: { sweepIntervalMs: 0 }, eventQueue: { pollIntervalMs: 0 },
});
runtime.webhookQueue.stop(); runtime.presence.stop();
const mf = createD1TestWorker();
try {
  const d1 = await mf.getD1Database('DB');
  const sqlite = runtime.handle.sqlite;
  const shadow = new Set(sqlite.prepare('PRAGMA table_list').all().filter((r) => r.type === 'shadow').map((r) => r.name));
  for (const row of sqlite.prepare("SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid").all()) {
    if (!shadow.has(row.name)) await d1.prepare(row.sql).run();
  }

  // Post-commit fault: once armed, the first deliveries read after a committed
  // batch fails, exactly where the reply's delivery outcomes are fetched.
  let armPostCommit = false; let postCommitArmed = false; let postCommitFailures = 0;
  const faultyD1 = new Proxy(d1, {
    get(target, key) {
      if (key === 'batch') return async (statements) => {
        const out = await target.batch(statements);
        if (armPostCommit) { armPostCommit = false; postCommitArmed = true; }
        return out;
      };
      if (key === 'prepare') return (sql) => {
        if (postCommitArmed && /^select/i.test(sql) && /from "deliveries"/i.test(sql)) {
          postCommitArmed = false; postCommitFailures++;
          throw new Error('fixture post-commit read failure');
        }
        return target.prepare(sql);
      };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  for (const adapter of ['workerd-d1', 'workerd-d1-incarnations', 'node-memory']) {
    const onD1 = adapter.startsWith('workerd');
    const db = onD1 ? brandSqliteEngineDb(drizzle(faultyD1, { schema })) : runtime.deps.db;
    const run = async (sql, ...args) => onD1 ? d1.prepare(sql).bind(...args).run() : sqlite.prepare(sql).run(...args);
    const rows = async (sql, ...args) => onD1 ? (await d1.prepare(sql).bind(...args).all()).results : sqlite.prepare(sql).all(...args);
    const scalar = async (sql, ...args) => Object.values((await rows(sql, ...args))[0])[0];

    const kvMap = new Map(); const kvTtls = [];
    let kvMode = 'ok'; // ok | put-fails | down | amnesiac
    const kv = {
      get: async (k) => { if (kvMode === 'down') throw new Error('fixture KV down'); return kvMode === 'amnesiac' ? null : kvMap.get(k) ?? null; },
      put: async (k, v, o) => {
        if (kvMode === 'down' || (kvMode === 'put-fails' && !k.endsWith(':lock'))) throw new Error('fixture KV put failure');
        if (kvMode === 'amnesiac') return;
        if (!k.endsWith(':lock')) kvTtls.push(o?.expirationTtl);
        kvMap.set(k, v);
      },
      delete: async (k) => { kvMap.delete(k); },
    };
    const queued = []; const published = [];
    let throwSync;
    let webhookSends = 0; let realtimePublishes = 0; const background = [];
    let denyMessages = false; // host admission refuses fresh sends, never replays
    const config = {
      environment: 'test',
      subscriptionSignalsEnabled: true,
      ...(adapter === 'workerd-d1-incarnations'
        ? { senderIncarnations: { audience: 'http://fixture', resolveEnrollment: async () => { throw new Error('unused'); } } }
        : {}),
    };
    const app = createEngine({
      ...runtime.deps, db, config, kv,
      admission: { admit: async ({ action }) => denyMessages && action === 'message' ? { status: 429, code: 'message_quota_exceeded', message: 'fixture quota' } : null },
      rateLimiter: { check: async () => ({ allowed: true, remaining: 10000, resetAt: Date.now() + 1000 }) },
      webhookQueue: { send: (event) => {
        webhookSends++;
        if (event.type === 'thread.reply') {
          if (throwSync === 'webhook') throw new Error('fixture synchronous webhook failure');
          queued.push(event);
        }
        return Promise.resolve();
      } },
      realtime: { ...runtime.deps.realtime, publishToWorkspaceStream: (input) => {
        realtimePublishes++;
        if (input.event.type === 'thread.reply') {
          if (throwSync === 'stream') throw new Error('fixture synchronous stream failure');
          published.push(input);
        }
        return runtime.deps.realtime.publishToWorkspaceStream(input);
      } },
    });
    const post = async (ws, path, body, { key, as = 'sender' } = {}) => {
      const response = await app.fetch(new Request('http://fixture' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer at_live_${ws}${as}`, ...(key ? { 'Idempotency-Key': key } : {}) },
        body: JSON.stringify(body),
      }), {}, { waitUntil: (p) => background.push(p), passThroughOnException() {} });
      return { status: response.status, body: await response.json(), replayed: response.headers.get('Idempotency-Replayed') === 'true' };
    };
    const settle = () => Promise.allSettled(background.splice(0));
    const expectStatus = (r, status) => assert.equal(r.status, status, JSON.stringify(r));
    const record = (test, details = {}) => { results.push({ adapter, test, ...details }); console.log('PASS', adapter, test, JSON.stringify(details)); };

    async function seed(label) {
      const ws = `${adapter}-${label}`;
      await run('INSERT INTO workspaces(id,name,api_key_hash) VALUES(?,?,?)', ws, ws, hash('rk_live_' + ws));
      for (const suffix of ['sender', 'r1', 'r2']) {
        await run("INSERT INTO agents(id,workspace_id,name,token_hash,status) VALUES(?,?,?,?,'offline')", ws + suffix, ws, suffix === 'sender' ? 'sender' : 'recipient-' + suffix.slice(1), hash('at_live_' + ws + suffix));
      }
      await run("INSERT INTO channels(id,workspace_id,name) VALUES(?,?,'general')", ws + 'ch', ws);
      await run('INSERT INTO channel_members(channel_id,agent_id) SELECT ?,id FROM agents WHERE workspace_id=?', ws + 'ch', ws);
      await run('INSERT INTO event_subscriptions(id,workspace_id,events,filter,url) VALUES(?,?,?,?,?)', ws + 'sub', ws, '["thread.reply"]', '{}', 'https://hooks.example/thread');
      const parent = await post(ws, '/v1/channels/general/messages', { text: 'parent' }, { as: 'r1' });
      expectStatus(parent, 201);
      const parent2 = await post(ws, '/v1/channels/general/messages', { text: 'parent two' }, { as: 'r1' });
      expectStatus(parent2, 201);
      await settle();
      return { ws, parentId: parent.body.data.id, parent2Id: parent2.body.data.id };
    }
    const reply = (ws, parentId, text, key, as) => post(ws, `/v1/messages/${parentId}/replies`, { text }, { key, as });
    const replies = (ws, parentId) => scalar('SELECT count(*) FROM messages WHERE workspace_id=? AND thread_id=?', ws, parentId);
    const replyDeliveries = (ws, parentId) => scalar('SELECT count(*) FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE m.workspace_id=? AND m.thread_id=?', ws, parentId);
    const replyEvents = (ws) => scalar("SELECT count(*) FROM pending_events WHERE workspace_id=? AND event_type='thread.reply'", ws);
    const streamEvents = (ws) => scalar("SELECT count(*) FROM workspace_events WHERE workspace_id=? AND type='thread.reply'", ws);
    const claims = (ws) => scalar("SELECT count(*) FROM direct_dm_idempotency WHERE workspace_id=? AND id LIKE 'sreply_%'", ws);
    const effects = async (ws, parentId) => ({ replies: await replies(ws, parentId), deliveries: await replyDeliveries(ws, parentId), events: await replyEvents(ws), stream: await streamEvents(ws), webhookSends, realtimePublishes });

    const sent = (ws) => queued.filter(event => event.workspaceId === ws);
    const live = (ws) => published.filter(event => event.workspaceId === ws);
    const recipients = (id) => rows(`SELECT d.agent_id, a.name AS agent_name, d.id AS delivery_id, d.seq
      FROM deliveries d JOIN agents a ON a.id=d.agent_id WHERE d.message_id=? ORDER BY d.agent_id`, id);
    const frames = async (ws) => (await listWorkspaceEvents(db, ws)).events.filter(event => event.type === 'thread.reply');

    if (onD1) {
      {
        const { ws, parentId } = await seed('postcommit');
        armPostCommit = true;
        const failed = await reply(ws, parentId, 'committed then failed', 'k-post');
        await settle();
        expectStatus(failed, 500);
        assert.equal(postCommitFailures > 0, true, 'post-commit fault fired');
        const afterFailure = await effects(ws, parentId);
        assert.equal(afterFailure.replies, 1, 'reply committed with its claim');
        assert.equal(afterFailure.deliveries, 2);
        assert.equal(afterFailure.events, 1, 'recoverable webhook after the post-commit failure');
        assert.equal(afterFailure.stream, 1, 'recoverable workspace event after the post-commit failure');
        assert.equal(await claims(ws), 1);
        const [claim] = await rows("SELECT message_id FROM direct_dm_idempotency WHERE workspace_id=? AND id LIKE 'sreply_%'", ws);
        // Recovery uses the ordinary outbox sweep and cursor log without
        // re-running the send or relying on a live transport.
        const recovered = (await sweepPendingEvents(db)).filter(event => event.workspaceId === ws);
        assert.equal(recovered.length, 1);
        const [event] = recovered;
        assert.equal(event.id, claim.message_id);
        assert.equal(event.eventType, 'thread.reply');
        assert.deepEqual(event.payload.recipients, await recipients(event.id));
        assert.equal(event.payload.from_name, 'sender');
        assert.equal(event.payload.reply_to_message_id, parentId);
        assert.ok(!Object.keys(event.payload).some(key => key.startsWith('_')));
        const [frame] = await frames(ws);
        assert.ok(frame.seq > 0);
        assert.equal(frame.channel_id, ws + 'ch');
        assert.equal(frame.payload.message.id, claim.message_id);
        assert.equal(frame.payload.message.text, 'committed then failed');
        assert.equal(frame.payload.parent_id, parentId);
        assert.ok(!JSON.stringify(frame.payload).includes('recipients'));
        const retry = await reply(ws, parentId, 'committed then failed', 'k-post');
        await settle();
        expectStatus(retry, 201);
        assert.equal(retry.replayed, true);
        assert.equal(retry.body.data.id, claim.message_id, 'retry replays the original reply');
        assert.equal(retry.body.data.text, 'committed then failed');
        assert.deepEqual(await effects(ws, parentId), afterFailure, 'replay adds no message, delivery, event or notification');
        record('post-commit delivery read failure; retry replays original without duplicate effects', { replyId: claim.message_id });
      }
      {
        const { ws, parentId } = await seed('kv');
        const kvRecords = kvMap.size;
        kvMode = 'put-fails';
        const first = await reply(ws, parentId, 'kv put fails', 'k-kv');
        await settle();
        expectStatus(first, 201);
        assert.equal(first.replayed, false);
        assert.equal(kvMap.size, kvRecords, 'no KV record stored');
        const before = await effects(ws, parentId);
        kvMode = 'down';
        const whileDown = await reply(ws, parentId, 'kv put fails', 'k-kv');
        kvMode = 'ok';
        const afterLoss = await reply(ws, parentId, 'kv put fails', 'k-kv');
        await settle();
        for (const r of [whileDown, afterLoss]) {
          expectStatus(r, 201);
          assert.equal(r.replayed, true);
          assert.deepEqual(r.body, first.body, 'replay is the exact original receipt');
        }
        assert.deepEqual(await effects(ws, parentId), before);
        const ttl = kvTtls.at(-1);
        assert.ok(ttl <= 86400 && ttl > 86000, `KV cache bounded by claim TTL (${ttl})`);
        record('KV store failure, outage and loss replay the original from the D1 claim', { cacheTtl: ttl });
      }
      {
        const { ws, parentId } = await seed('race');
        kvMode = 'amnesiac'; // KV never fences: only the D1 claim decides
        const raced = await Promise.all(Array.from({ length: 8 }, () => reply(ws, parentId, 'raced', 'k-race')));
        kvMode = 'ok';
        await settle();
        for (const r of raced) expectStatus(r, 201);
        const ids = new Set(raced.map((r) => r.body.data.id));
        assert.equal(ids.size, 1, 'every racer receives the same reply');
        assert.equal(raced.filter((r) => !r.replayed).length, 1, 'exactly one fresh winner');
        const e = await effects(ws, parentId);
        assert.equal(e.replies, 1); assert.equal(e.deliveries, 2); assert.equal(e.events, 1);
        assert.equal(e.stream, 1);
        const [frame] = await frames(ws);
        assert.deepEqual(live(ws), [{ workspaceId: ws, event: { ...frame.payload, seq: frame.seq } }]);
        const [stored] = await rows('SELECT id, payload FROM pending_events WHERE workspace_id=?', ws);
        assert.equal(stored.id, raced[0].body.data.id);
        assert.deepEqual(sent(ws), [{ type: 'thread.reply', workspaceId: ws, outboxId: stored.id, data: JSON.parse(stored.payload) }]);
        record('8 concurrent same-key replies without a KV fence commit once', { racers: raced.length });
      }
      for (const transport of ['stream', 'webhook']) {
        const { ws, parentId } = await seed('throw-' + transport);
        throwSync = transport;
        const first = await reply(ws, parentId, 'committed', 'k-throw');
        await settle();
        throwSync = undefined;
        expectStatus(first, 201);
        assert.equal(first.replayed, false);
        assert.equal(live(ws).length, transport === 'stream' ? 0 : 1);
        assert.equal(sent(ws).length, transport === 'webhook' ? 0 : 1);
        const before = await effects(ws, parentId);
        assert.equal(before.events, 1);
        assert.equal(before.stream, 1);
        assert.equal((await frames(ws))[0].payload.message.id, first.body.data.id);
        assert.equal(await scalar('SELECT id FROM pending_events WHERE workspace_id=?', ws), first.body.data.id);
        kvMap.clear();
        const replay = await reply(ws, parentId, 'committed', 'k-throw');
        await settle();
        expectStatus(replay, 201);
        assert.equal(replay.replayed, true);
        assert.deepEqual(replay.body, first.body);
        assert.deepEqual(await effects(ws, parentId), before);
        record('synchronous transport failure preserves the receipt and independent send', { transport });
      }
      for (const table of ['deliveries', 'pending_events', 'workspace_events']) {
        const { ws, parentId } = await seed('rollback-' + table);
        await run(`CREATE TRIGGER fixture_reply_abort BEFORE INSERT ON ${table} WHEN NEW.workspace_id = '${ws}' BEGIN SELECT RAISE(ABORT, 'fixture delivery failure'); END`);
        const failed = await reply(ws, parentId, 'rolled back', 'k-rollback');
        await run('DROP TRIGGER fixture_reply_abort');
        await settle();
        expectStatus(failed, 500);
        assert.equal(await replies(ws, parentId), 0, 'no reply escaped the failed batch');
        assert.equal(await claims(ws), 0, 'no claim escaped the failed batch');
        assert.equal(await replyDeliveries(ws, parentId), 0);
        assert.equal(await replyEvents(ws), 0);
        assert.equal(await streamEvents(ws), 0);
        assert.deepEqual(sent(ws), []);
        assert.deepEqual(live(ws), []);
        const retry = await reply(ws, parentId, 'rolled back', 'k-rollback');
        await settle();
        expectStatus(retry, 201);
        assert.equal(retry.replayed, false);
        assert.equal(await replies(ws, parentId), 1);
        assert.equal(await claims(ws), 1);
        assert.equal(await replyEvents(ws), 1);
        assert.equal(await streamEvents(ws), 1);
        record('failed batch rolls back claim, reply and notifications; retry commits fresh', { table });
      }
      {
        const { ws } = await seed('dm');
        const parent = await post(ws, '/v1/dm', { to: 'sender', text: 'direct' }, { as: 'r1' });
        expectStatus(parent, 201);
        const r = await reply(ws, parent.body.data.id, 'answer', 'k-dm');
        expectStatus(r, 201);
        await settle();
        const [event] = sent(ws);
        const [frame] = await frames(ws);
        const actual = await recipients(r.body.data.id);
        assert.deepEqual(actual.map(row => row.agent_id), [ws + 'r1']);
        assert.deepEqual(event.data.recipients, actual);
        assert.ok(r.body.data.conversation_id);
        assert.equal(event.data.conversation_id, r.body.data.conversation_id);
        assert.equal(frame.payload.conversation_id, r.body.data.conversation_id);
        assert.equal(frame.channel_id, r.body.data.channel_id);
        record('DM reply keeps its conversation and only the other participant');
      }
      {
        const { ws, parentId } = await seed('empty');
        await run('UPDATE channel_members SET is_muted=1 WHERE channel_id=?', ws + 'ch');
        expectStatus(await reply(ws, parentId, 'empty', 'k-empty'), 201);
        await settle();
        assert.deepEqual(sent(ws)[0].data.recipients, []);
        await run('UPDATE event_subscriptions SET is_active=0 WHERE workspace_id=?', ws);
        expectStatus(await reply(ws, parentId, 'unsubscribed', 'k-unsubscribed'), 201);
        await settle();
        assert.equal(await replyEvents(ws), 1);
        assert.equal(sent(ws).length, 1);
        assert.equal(await streamEvents(ws), 2);
        assert.equal(live(ws).length, 2);
        record('empty audience keeps an unfiltered webhook, inactive subscriptions skip it');
      }
      {
        const { ws, parentId } = await seed('filtered');
        await run('UPDATE channel_members SET is_muted=1 WHERE agent_id=?', ws + 'r2');
        const filter = { channel: 'general', recipients: [ws + 'r2'] };
        // Exercise signal registration without relying on internal activation columns.
        await run('DELETE FROM event_subscriptions WHERE workspace_id=?', ws);
        expectStatus(await post(ws, '/v1/subscriptions/signal', {
          events: ['thread.reply'], filter, payload_mode: 'signal', url: 'https://example.com/thread',
        }, { as: 'r2' }), 201);
        expectStatus(await reply(ws, parentId, 'muted', 'k-muted'), 201);
        await settle();
        assert.equal(await replyEvents(ws), 0, 'a muted member receives no delivery or signal');
        assert.equal(await streamEvents(ws), 1);
        assert.deepEqual(sent(ws), []);
        const r = await reply(ws, parentId, 'private text @recipient-2', 'k-signal');
        expectStatus(r, 201);
        await settle();
        assert.equal(await replyEvents(ws), 1);
        assert.equal(await streamEvents(ws), 2);
        const [event] = sent(ws);
        const actual = await recipients(r.body.data.id);
        assert.deepEqual(event.data.recipients, actual);
        const bodies = [];
        const options = {
          subscriptionSignalsEnabled: true,
          eventId: event.outboxId,
          fetch: async (_url, init) => { bodies.push(JSON.parse(init.body)); return new Response(null, { status: 202 }); },
        };
        await deliverEvent(db, ws, event.type, event.data, options);
        await deliverEvent(db, ws, event.type, event.data, options);
        assert.deepEqual(bodies, [{ type: 'inbox.changed', sequence: actual.find(row => row.agent_id === ws + 'r2').seq }]);
        record('signal matches actual recipients only and uses the committed sequence once');
      }
      {
        const { ws, parentId } = await seed('large');
        // Exercise a name filter past the 500-entry body cap and a second
        // late recipient excluded by channel. Compare with the JS path.
        await run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<501)
          INSERT INTO agents(id,workspace_id,name,token_hash,status)
          SELECT ?||i, ?, 'bulk-'||i, ?||i, 'offline' FROM n`, ws + 'bulk', ws, ws + 'hash');
        await run("INSERT INTO channel_members(channel_id,agent_id) SELECT ?,id FROM agents WHERE workspace_id=? AND name LIKE 'bulk-%'", ws + 'ch', ws);
        const matchers = [
          { events: ['*'], filter: { mentions: 'sender', recipients: ['recipient-2'] } },
          { events: ['thread.reply'], filter: { channel: 'wrong', recipients: [ws + 'r1'] } },
        ];
        await run('UPDATE event_subscriptions SET events=?, filter=? WHERE workspace_id=?', '["*"]', JSON.stringify(matchers[0].filter), ws);
        await run('INSERT INTO event_subscriptions(id,workspace_id,events,filter,url) VALUES(?,?,?,?,?)',
          ws + 'sub2', ws, '["thread.reply"]', JSON.stringify(matchers[1].filter), 'https://hooks.example/other');
        const r = await reply(ws, parentId, '@sender large', 'k-large');
        expectStatus(r, 201);
        await settle();
        const actual = await recipients(r.body.data.id);
        assert.equal(actual.length, 503);
        const [event] = sent(ws);
        const { recipients: stored, recipients_truncated, ...data } = event.data;
        assert.equal(stored.length, 501);
        assert.equal(recipients_truncated, true);
        assert.deepEqual(event.data, withStoredRecipients(data, actual, matchers, 'thread.reply'));
        record('large webhook retains late name matches within storage bounds');
      }
      {
        const { ws, parentId } = await seed('conflict');
        const first = await reply(ws, parentId, 'original', 'k-conflict');
        expectStatus(first, 201);
        const viaKv = await reply(ws, parentId, 'different', 'k-conflict');
        kvMap.clear();
        const viaClaim = await reply(ws, parentId, 'different', 'k-conflict');
        const replay = await reply(ws, parentId, 'original', 'k-conflict');
        await settle();
        for (const r of [viaKv, viaClaim]) { expectStatus(r, 409); assert.equal(r.body.error.code, 'idempotency_key_reused'); }
        expectStatus(replay, 201); assert.equal(replay.body.data.id, first.body.data.id);
        assert.equal(await replies(ws, parentId), 1);
        record('reused key with a different payload conflicts through KV and through the claim');
      }
      {
        const { ws, parentId } = await seed('ttl');
        const first = await reply(ws, parentId, 'ages out', 'k-ttl');
        expectStatus(first, 201);
        await run("UPDATE direct_dm_idempotency SET created_at = created_at - 86401 WHERE workspace_id=? AND id LIKE 'sreply_%'", ws);
        kvMap.clear(); // the KV cache expires with the claim
        const fresh = await reply(ws, parentId, 'different after expiry', 'k-ttl');
        await settle();
        expectStatus(fresh, 201);
        assert.equal(fresh.replayed, false);
        assert.notEqual(fresh.body.data.id, first.body.data.id);
        assert.equal(await replies(ws, parentId), 2);
        assert.equal(await claims(ws), 1, 'expired claim replaced');
        record('expired claim releases the key for a fresh reply');
      }
      {
        const { ws, parentId, parent2Id } = await seed('isolation');
        const other = await seed('isolation-other');
        const base = await reply(ws, parentId, 'same', 'k-iso');
        const otherParent = await reply(ws, parent2Id, 'same', 'k-iso');
        const otherSender = await reply(ws, parentId, 'same', 'k-iso', 'r2');
        kvMap.clear();
        const otherWorkspace = await reply(other.ws, other.parentId, 'same', 'k-iso');
        const crossWorkspaceParent = await reply(other.ws, parentId, 'same', 'k-iso');
        await settle();
        for (const r of [base, otherParent, otherSender, otherWorkspace]) { expectStatus(r, 201); assert.equal(r.replayed, false); }
        assert.equal(new Set([base, otherParent, otherSender, otherWorkspace].map((r) => r.body.data.id)).size, 4);
        assert.equal(crossWorkspaceParent.status, 404, JSON.stringify(crossWorkspaceParent));
        assert.equal(await claims(ws), 3);
        assert.equal(await claims(other.ws), 1);
        record('claims isolated by parent, sender and workspace; foreign parent stays hidden');
      }
      {
        const { ws, parentId } = await seed('protected');
        const protectedId = await senderRequestId(ws, ws + 'sender', 'k-protected');
        await run("INSERT INTO direct_dm_idempotency(id,workspace_id,sender_binding,message_id,fingerprint,response,created_at) VALUES(?,?,?,?,?,?,unixepoch())", protectedId, ws, '{"incarnation_id":"fixture"}', '', 'protected', '{}');
        const blocked = await reply(ws, parentId, 'unsigned', 'k-protected');
        await settle();
        expectStatus(blocked, 409);
        assert.equal(await replies(ws, parentId), 0);
        assert.equal(await claims(ws), 0);
        record('protected sender claim still rejects an unsigned reply with the same key');
      }
      {
        const { ws, parentId } = await seed('admission');
        const first = await reply(ws, parentId, 'admitted', 'k-admitted');
        await settle();
        expectStatus(first, 201);
        const before = await effects(ws, parentId);
        denyMessages = true;
        kvMap.clear(); // only the D1 claim still holds the receipt
        const replay = await reply(ws, parentId, 'admitted', 'k-admitted');
        const fresh = await reply(ws, parentId, 'refused', 'k-refused');
        denyMessages = false;
        await settle();
        expectStatus(replay, 201);
        assert.equal(replay.replayed, true);
        assert.deepEqual(replay.body, first.body, 'a refused workspace still replays its committed reply');
        expectStatus(fresh, 429);
        assert.equal(fresh.body.error.code, 'message_quota_exceeded');
        assert.deepEqual(await effects(ws, parentId), before);
        assert.equal(await claims(ws), 1, 'the refused send left no claim');
        record('host admission denial replays the D1 claim and refuses only a fresh keyed reply');
      }
      if (adapter === 'workerd-d1-incarnations') {
        const { ws } = await seed('namespace');
        const marker = await rows("SELECT count(*) n FROM direct_dm_idempotency WHERE workspace_id=? AND id LIKE 'sns_%'", ws);
        assert.equal(marker[0].n, 0);
        const { parentId } = await seed('namespace-reply');
        expectStatus(await reply(`${adapter}-namespace-reply`, parentId, 'marked', 'k-ns'), 201);
        await settle();
        assert.equal(await scalar("SELECT count(*) FROM direct_dm_idempotency WHERE workspace_id=? AND id LIKE 'sns_%'", `${adapter}-namespace-reply`), 1, 'namespace marker committed with the claim');
        record('enabled qualification commits the sender namespace marker in the reply batch');
      }
    }
    {
      // Unkeyed replies are unchanged everywhere; node keeps its prior KV-only path.
      const { ws, parentId } = await seed('unkeyed');
      expectStatus(await reply(ws, parentId, 'one'), 201);
      expectStatus(await reply(ws, parentId, 'one'), 201);
      const keyed = await reply(ws, parentId, 'keyed', 'k-unkeyed-control');
      const keyedReplay = await reply(ws, parentId, 'keyed', 'k-unkeyed-control');
      await settle();
      expectStatus(keyed, 201); expectStatus(keyedReplay, 201);
      assert.equal(keyedReplay.body.data.id, keyed.body.data.id);
      assert.equal(await replies(ws, parentId), 3);
      assert.equal(await replyEvents(ws), 3);
      assert.equal(await streamEvents(ws), 3);
      assert.equal(live(ws).length, 3);
      assert.equal(sent(ws).length, 3);
      assert.equal(await claims(ws), onD1 ? 1 : 0, onD1 ? 'only the keyed reply has a claim' : 'node without qualification keeps KV-only receipts');
      record('unkeyed replies unchanged; adapter receipt path as expected', { claims: onD1 ? 1 : 0 });
    }
  }
  writeFileSync(process.env.CAPACITY_RESULTS ?? '/tmp/thread-reply-d1-regression.json', JSON.stringify({ results }, null, 2) + '\n');
  console.log(`PASS ${results.length} scenario records`);
} finally {
  await mf.dispose();
  runtime.close();
}
