// Keyed thread replies over HTTP on local workerd D1 (no interactive
// transactions): the scoped receipt and the reply commit in one batch, and a
// retry replays the original after post-commit read, KV or batch failures.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createNodeRuntime } from '../dist/adapters/node/index.js';
import { brandSqliteEngineDb, createEngine, schema } from '../dist/index.js';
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
    let webhookSends = 0; let realtimePublishes = 0; const background = [];
    let denyMessages = false; // host admission refuses fresh sends, never replays
    const config = {
      environment: 'test',
      ...(adapter === 'workerd-d1-incarnations'
        ? { senderIncarnations: { audience: 'http://fixture', resolveEnrollment: async () => { throw new Error('unused'); } } }
        : {}),
    };
    const app = createEngine({
      ...runtime.deps, db, config, kv,
      admission: { admit: async ({ action }) => denyMessages && action === 'message' ? { status: 429, code: 'message_quota_exceeded', message: 'fixture quota' } : null },
      rateLimiter: { check: async () => ({ allowed: true, remaining: 10000, resetAt: Date.now() + 1000 }) },
      webhookQueue: { send: async () => { webhookSends++; } },
      realtime: { ...runtime.deps.realtime, publishToWorkspaceStream: async (...a) => { realtimePublishes++; return runtime.deps.realtime.publishToWorkspaceStream(...a); } },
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
    const claims = (ws) => scalar("SELECT count(*) FROM direct_dm_idempotency WHERE workspace_id=? AND id LIKE 'sreply_%'", ws);
    const effects = async (ws, parentId) => ({ replies: await replies(ws, parentId), deliveries: await replyDeliveries(ws, parentId), events: await replyEvents(ws), webhookSends, realtimePublishes });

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
        assert.equal(await claims(ws), 1);
        const [claim] = await rows("SELECT message_id FROM direct_dm_idempotency WHERE workspace_id=? AND id LIKE 'sreply_%'", ws);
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
        record('8 concurrent same-key replies without a KV fence commit once', { racers: raced.length });
      }
      {
        const { ws, parentId } = await seed('rollback');
        await run(`CREATE TRIGGER fixture_reply_abort BEFORE INSERT ON deliveries WHEN NEW.workspace_id = '${ws}' BEGIN SELECT RAISE(ABORT, 'fixture delivery failure'); END`);
        const failed = await reply(ws, parentId, 'rolled back', 'k-rollback');
        await run('DROP TRIGGER fixture_reply_abort');
        await settle();
        expectStatus(failed, 500);
        assert.equal(await replies(ws, parentId), 0, 'no reply escaped the failed batch');
        assert.equal(await claims(ws), 0, 'no claim escaped the failed batch');
        const retry = await reply(ws, parentId, 'rolled back', 'k-rollback');
        await settle();
        expectStatus(retry, 201);
        assert.equal(retry.replayed, false);
        assert.equal(await replies(ws, parentId), 1);
        assert.equal(await claims(ws), 1);
        record('batch failure rolls back claim and reply; retry commits fresh');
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
