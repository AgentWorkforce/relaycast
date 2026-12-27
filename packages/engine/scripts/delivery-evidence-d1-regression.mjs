// Recipient settlement and explicit consume through the real HTTP engine on
// local workerd D1 (miniflare, no live resources): the handle hosted
// relaycast-cloud builds, `brandSqliteEngineDb(drizzle(env.DB, { schema }))`,
// which has `batch()` but no `withTransaction`. Statement gates force every
// race deterministically into the window between a caller's pre-read and its
// compare-and-set write.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { createNodeRuntime } from '../dist/adapters/node/index.js';
import { brandSqliteEngineDb, createEngine, schema } from '../dist/index.js';
import { recordDeliveryEvidence, supportsDeliveryEvidence } from '../dist/engine/delivery.js';
import { createD1TestWorker } from './d1-test-worker.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const UNWRAP = Symbol('unwrap');
const passed = [];
const pass = (name) => { passed.push(name); console.log('PASS workerd-d1', name); };

// One-shot hooks: each matching statement (or batch) execution takes the
// first pending hook for it and runs it before executing.
let hooks = [];
const onNext = (match, fn) => hooks.push({ match, fn });
async function runHooks(kind, sql) {
  const index = hooks.findIndex((hook) => hook.match(kind, sql));
  if (index < 0) return;
  const [hook] = hooks.splice(index, 1);
  await hook.fn();
}
/** Hold the next `n` matching executions until all `n` have arrived. */
function barrier(n, match) {
  let release;
  const all = new Promise((resolve) => { release = resolve; });
  let arrived = 0;
  for (let i = 0; i < n; i += 1) {
    onNext(match, async () => { arrived += 1; if (arrived === n) release(); await all; });
  }
}
function gateStatement(statement, sql) {
  return new Proxy(statement, {
    get(target, key) {
      if (key === UNWRAP) return target;
      if (key === 'bind') return (...args) => gateStatement(target.bind(...args), sql);
      if (['all', 'raw', 'run', 'first'].includes(key)) {
        return async (...args) => { await runHooks('statement', sql); return target[key](...args); };
      }
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
function gateD1(d1, batchLog) {
  return new Proxy(d1, {
    get(target, key) {
      if (key === 'prepare') return (sql) => gateStatement(target.prepare(sql), sql);
      if (key === 'batch') {
        return async (statements) => {
          await runHooks('batch', '');
          batchLog.push(statements.length);
          return target.batch(statements.map((statement) => statement[UNWRAP] ?? statement));
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
const isBatch = (kind) => kind === 'batch';
const isConsumeWrite = (kind, sql) => kind === 'statement' && /^update "deliveries" set "explicit_consume"/i.test(sql);

const runtime = createNodeRuntime({
  dbPath: ':memory:', baseUrl: 'http://localhost:0', fileDir: `/tmp/delivery-evidence-files-${randomUUID()}`,
  config: { environment: 'test' }, presence: { sweepIntervalMs: 0 }, eventQueue: { pollIntervalMs: 0 },
});
runtime.webhookQueue.stop();
runtime.presence.stop();
const mf = createD1TestWorker();
try {
  const d1 = await mf.getD1Database('DB');
  const sqlite = runtime.handle.sqlite;
  const shadow = new Set(sqlite.prepare('PRAGMA table_list').all().filter((row) => row.type === 'shadow').map((row) => row.name));
  for (const row of sqlite.prepare("SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid").all()) {
    if (!shadow.has(row.name)) await d1.prepare(row.sql).run();
  }
  const scalar = async (sql, ...args) => Object.values(await d1.prepare(sql).bind(...args).first())[0];

  // Evidence that drizzle's D1 batch is all-or-nothing on workerd: a failing
  // second statement rolls back the first, which already executed.
  await d1.prepare("INSERT INTO workspaces(id,name,api_key_hash) VALUES ('atomic','atomic','atomic')").run();
  const raw = drizzle(d1, { schema });
  await assert.rejects(raw.batch([
    raw.update(schema.workspaces).set({ name: 'changed' }).where(eq(schema.workspaces.id, 'atomic')),
    raw.insert(schema.workspaces).values({ id: 'atomic', name: 'duplicate', apiKeyHash: 'duplicate' }),
  ]));
  assert.equal(await scalar("SELECT name FROM workspaces WHERE id='atomic'"), 'atomic');
  pass('drizzle D1 batch rolls back an executed statement when a later one fails');

  const batchLog = [];
  const db = brandSqliteEngineDb(drizzle(gateD1(d1, batchLog), { schema }));
  assert.equal(typeof db.withTransaction, 'undefined');
  assert.equal(supportsDeliveryEvidence(db), true);
  const background = [];
  const app = createEngine({
    ...runtime.deps, db,
    config: { environment: 'test' },
    kv: { get: async () => null, put: async () => {}, delete: async () => {} },
    rateLimiter: { check: async () => ({ allowed: true, remaining: 10000, resetAt: Date.now() + 1000 }) },
    webhookQueue: { send: async () => {} },
  });
  const settleBackground = async () => { while (background.length) await Promise.allSettled(background.splice(0)); };
  const call = async (token, method, path, body) => {
    const response = await app.fetch(new Request(`http://fixture${path}`, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), {}, { waitUntil: (promise) => background.push(promise), passThroughOnException() {} });
    return { status: response.status, body: await response.json() };
  };

  for (const ws of ['ws', 'foreign']) {
    await d1.prepare('INSERT INTO workspaces(id,name,api_key_hash) VALUES (?,?,?)').bind(ws, ws, hash(`rk_live_${ws}`)).run();
    for (const name of ['sender', 'recipient', 'bystander']) {
      await d1.prepare("INSERT INTO agents(id,workspace_id,name,token_hash,status) VALUES (?,?,?,?,'offline')")
        .bind(`${ws}-${name}`, ws, name, hash(`at_live_${ws}-${name}`)).run();
    }
  }
  const token = (ws, name) => `at_live_${ws}-${name}`;
  const sender = token('ws', 'sender');
  const recipient = token('ws', 'recipient');
  const send = async (to = 'recipient', from = sender, extra = {}) => {
    const sent = await call(from, 'POST', '/v1/dm', { to, text: 'request', ...extra });
    assert.equal(sent.status, 201, JSON.stringify(sent));
    // Drain routing work so a gate below catches only the write under test.
    await settleBackground();
    return sent.body.data;
  };
  const evidence = (sent, overrides = {}) => ({
    message_id: sent.id, evidence_id: `accept-${sent.id}`, kind: 'native_accepted',
    adapter: 'codex', session_id: 'session', turn_id: 'turn',
    source_at: null, source_authority: null, observed_at: '2026-11-30T06:15:00Z', ...overrides,
  });
  const consume = (sent, overrides = {}) =>
    evidence(sent, { kind: 'explicit_consume', evidence_id: `consume-${sent.id}`, consume_turn_id: 'turn-later', ...overrides });
  const write = (sent, path, body, as = recipient) => call(as, 'POST', `/v1/deliveries/${sent.delivery.id}/${path}`, body);
  const row = (sent) => d1.prepare('SELECT status, settlement, explicit_consume, accepted_at, acked_at, replied_at, reply_message_id, error FROM deliveries WHERE id=?').bind(sent.delivery.id).first();
  const repliedEvents = (sent) => scalar("SELECT count(*) FROM workspace_events WHERE workspace_id='ws' AND type='delivery.replied' AND payload LIKE ?", `%${sent.delivery.id}%`);
  const readState = async () => ({
    cursor: await scalar("SELECT delivery_ack_seq FROM agents WHERE id='ws-recipient'"),
    receipts: await scalar("SELECT count(*) FROM read_receipts WHERE agent_id='ws-recipient'"),
    dmRead: await scalar("SELECT count(*) FROM dm_participants WHERE agent_id='ws-recipient' AND last_read_id IS NOT NULL"),
  });
  const unread = await readState();

  const discovery = await call(recipient, 'GET', '/v1/deliveries/capabilities');
  assert.deepEqual(discovery.body.data, { capabilities: ['delivery.settle_without_read.v1'] });
  pass('discovery advertises delivery.settle_without_read.v1 on the hosted D1 handle');

  // Ownership and binding: foreign workspace, other agent, wrong message, unknown row.
  const owned = await send();
  const other = await send();
  const notFound = await write(owned, 'settle', evidence(owned), sender);
  assert.equal(notFound.status, 404);
  assert.equal(notFound.body.error.code, 'delivery_not_found');
  assert.deepEqual(await write(owned, 'settle', evidence(owned), token('ws', 'bystander')), notFound);
  assert.deepEqual(await write(owned, 'settle', evidence(owned), token('foreign', 'recipient')), notFound);
  assert.deepEqual(await write(owned, 'settle', evidence(owned, { message_id: other.id })), notFound);
  assert.deepEqual(await call(recipient, 'POST', '/v1/deliveries/del_missing/settle', evidence(owned)), notFound);
  assert.equal((await write(owned, 'settle', { ...evidence(owned), observed_at: 'not-a-date' })).status, 400);
  assert.equal((await row(owned)).settlement, null);
  pass('foreign workspace, other agent, mismatched message and unknown rows answer one 404; bad body 400');

  // Consume before settlement, then settle, exact replay, conflicts.
  assert.equal((await write(owned, 'consume', consume(owned))).body.error.code, 'settlement_required');
  const settled = await write(owned, 'settle', evidence(owned));
  assert.equal(settled.status, 200, JSON.stringify(settled));
  assert.deepEqual(settled.body.data, { ...evidence(owned), delivery_id: owned.delivery.id, recipient_agent_id: 'ws-recipient', recorded_at: settled.body.data.recorded_at });
  assert.deepEqual(await write(owned, 'settle', evidence(owned)), settled);
  assert.equal((await write(owned, 'settle', evidence(owned, { turn_id: null }))).body.error.code, 'evidence_conflict');
  assert.equal((await write(owned, 'settle', evidence(owned, { evidence_id: 'different' }))).body.error.code, 'evidence_conflict');
  for (const mismatch of [{ adapter: 'claude' }, { session_id: 'other' }, { turn_id: 'other' }, { turn_id: null }, { evidence_id: `accept-${owned.id}` }]) {
    const rejected = await write(owned, 'consume', consume(owned, mismatch));
    assert.equal(rejected.body.error?.code, 'evidence_conflict', JSON.stringify(mismatch));
  }
  const consumed = await write(owned, 'consume', consume(owned));
  assert.equal(consumed.status, 200, JSON.stringify(consumed));
  assert.deepEqual(await write(owned, 'consume', consume(owned)), consumed);
  assert.equal((await write(owned, 'consume', consume(owned, { consume_turn_id: 'another' }))).body.error.code, 'evidence_conflict');
  const stored = await row(owned);
  assert.equal(stored.status, 'acked');
  assert.notEqual(stored.accepted_at, null);
  assert.equal(stored.acked_at, null);
  assert.deepEqual(JSON.parse(stored.settlement), settled.body.data);
  assert.deepEqual(JSON.parse(stored.explicit_consume), consumed.body.data);
  const [receipt] = (await call(sender, 'GET', `/v1/messages/${owned.id}/deliveries`)).body.data.deliveries;
  assert.equal(receipt.state, 'consumed');
  assert.deepEqual(receipt.settlement, settled.body.data);
  assert.deepEqual(receipt.explicit_consume, consumed.body.data);
  pass('settlement_required, exact replay, payload conflicts, binding mismatches, consume replay, sender snapshot');

  // Concurrent identical settlements: all three pre-read before any batch.
  const raced = await send();
  barrier(3, isBatch);
  const batchesBefore = batchLog.length;
  const settles = await Promise.all([1, 2, 3].map(() => write(raced, 'settle', evidence(raced))));
  assert.ok(settles.every((result) => result.status === 200), JSON.stringify(settles));
  assert.equal(new Set(settles.map((result) => JSON.stringify(result.body))).size, 1);
  assert.equal(batchLog.length - batchesBefore, 3);
  assert.ok(batchLog.slice(batchesBefore).every((size) => size === 2));
  assert.deepEqual(JSON.parse((await row(raced)).settlement), settles[0].body.data);
  pass('three concurrent identical settlements: one write, all return the same recorded_at');

  // Concurrent different settlements: exactly one wins, the rest conflict.
  const contested = await send();
  barrier(3, isBatch);
  const contestedResults = await Promise.all(['a', 'b', 'c'].map((session) => write(contested, 'settle', evidence(contested, { session_id: session }))));
  assert.equal(contestedResults.filter((result) => result.status === 200).length, 1, JSON.stringify(contestedResults));
  assert.equal(contestedResults.filter((result) => result.body.error?.code === 'evidence_conflict').length, 2);
  pass('three concurrent different settlements: exactly one wins, two evidence_conflict');

  // Concurrent consumes: all pre-read before any compare-and-set.
  barrier(3, isConsumeWrite);
  const consumes = await Promise.all([
    write(raced, 'consume', consume(raced)), write(raced, 'consume', consume(raced)),
    write(raced, 'consume', consume(raced, { consume_turn_id: 'other' })),
  ]);
  const consumeWinners = consumes.filter((result) => result.status === 200);
  assert.ok(consumeWinners.length >= 1 && consumeWinners.length <= 2, JSON.stringify(consumes));
  assert.equal(new Set(consumeWinners.map((result) => JSON.stringify(result.body))).size, 1);
  assert.equal(consumes.length - consumeWinners.length, consumes.filter((result) => result.body.error?.code === 'evidence_conflict').length);
  assert.deepEqual(JSON.parse((await row(raced)).explicit_consume), consumeWinners[0].body.data);
  pass('three concurrent consumes: one stored record, identical retries replay it, the other conflicts');

  // A failure wins between the settle pre-read and its batch.
  const failing = await send();
  onNext(isBatch, async () => {
    assert.equal((await write(failing, 'fail', { error: 'adapter failed' })).status, 200);
  });
  const lostToFailure = await write(failing, 'settle', evidence(failing));
  assert.equal(lostToFailure.body.error?.code, 'delivery_terminal', JSON.stringify(lostToFailure));
  const failedRow = await row(failing);
  assert.equal(failedRow.status, 'failed');
  assert.equal(failedRow.settlement, null);
  assert.equal(failedRow.acked_at, null);
  // Settlement wins first: the later failure cannot resurrect or fail it.
  const settledFirst = await send();
  assert.equal((await write(settledFirst, 'settle', evidence(settledFirst))).status, 200);
  await write(settledFirst, 'fail', { error: 'late failure' });
  assert.equal((await row(settledFirst)).status, 'acked');
  assert.equal((await row(settledFirst)).error, null);
  // Expired and dead rows reject settlement.
  const expired = await send();
  await d1.prepare("UPDATE deliveries SET status='expired' WHERE id=?").bind(expired.delivery.id).run();
  assert.equal((await write(expired, 'settle', evidence(expired))).body.error?.code, 'delivery_terminal');
  pass('failure winning the race leaves failed/unsettled; settlement winning first ignores late failure; expired rejects');

  // Pending reply on a queued row: the settlement batch applies it, once.
  const pending = await send();
  const pendingReply = await send('sender', recipient, { reply_to_message_id: pending.id });
  await settleBackground();
  assert.equal((await row(pending)).replied_at, null);
  assert.equal(await repliedEvents(pending), 0);
  const settledReply = await write(pending, 'settle', evidence(pending));
  assert.equal(settledReply.status, 200);
  assert.deepEqual(await write(pending, 'settle', evidence(pending)), settledReply);
  await settleBackground();
  assert.equal((await row(pending)).reply_message_id, pendingReply.id);
  assert.notEqual((await row(pending)).replied_at, null);
  assert.equal(await repliedEvents(pending), 1);
  // A reply racing into the window between pre-read and batch.
  const racingReply = await send();
  let lateReply;
  onNext(isBatch, async () => { lateReply = await send('sender', recipient, { reply_to_message_id: racingReply.id }); });
  assert.equal((await write(racingReply, 'settle', evidence(racingReply))).status, 200);
  await settleBackground();
  assert.equal((await row(racingReply)).reply_message_id, lateReply.id);
  assert.equal(await repliedEvents(racingReply), 1);
  // A reply after settlement links normally; the first linked reply wins.
  const later = await send();
  assert.equal((await write(later, 'settle', evidence(later))).status, 200);
  const firstReply = await send('sender', recipient, { reply_to_message_id: later.id });
  await send('sender', recipient, { reply_to_message_id: later.id });
  await settleBackground();
  assert.equal((await row(later)).reply_message_id, firstReply.id);
  assert.equal(await repliedEvents(later), 1);
  pass('pending, racing and later replies: each reported exactly once, first reply kept');

  assert.deepEqual(await readState(), unread);
  pass('no read receipt, DM read cursor or delivery ack cursor written by settle or consume');

  // A fresh Drizzle handle on the same database replays canonical records.
  const reopened = brandSqliteEngineDb(drizzle(d1, { schema }));
  const replay = await recordDeliveryEvidence(reopened, 'ws', 'ws-recipient', owned.delivery.id, evidence(owned));
  assert.deepEqual(replay, { evidence: settled.body.data, changed: false, replied: false });
  const consumeReplay = await recordDeliveryEvidence(reopened, 'ws', 'ws-recipient', owned.delivery.id, consume(owned));
  assert.deepEqual(consumeReplay, { evidence: consumed.body.data, changed: false, replied: false });
  pass('fresh D1 handle replays the original settlement and consume records unchanged');

  // A handle with neither transaction nor batch: nothing advertised, 501.
  const bare = brandSqliteEngineDb(drizzle(d1, { schema }));
  Object.defineProperty(bare, 'batch', { value: undefined });
  assert.equal(supportsDeliveryEvidence(bare), false);
  const bareApp = createEngine({ ...runtime.deps, db: bare, config: { environment: 'test' },
    kv: { get: async () => null, put: async () => {}, delete: async () => {} },
    rateLimiter: { check: async () => ({ allowed: true, remaining: 10000, resetAt: Date.now() + 1000 }) },
    webhookQueue: { send: async () => {} } });
  const bareCall = async (method, path, body) => {
    const response = await bareApp.fetch(new Request(`http://fixture${path}`, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${recipient}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), {}, { waitUntil: (promise) => background.push(promise), passThroughOnException() {} });
    return { status: response.status, body: await response.json() };
  };
  assert.deepEqual((await bareCall('GET', '/v1/deliveries/capabilities')).body.data, { capabilities: [] });
  const unsupported = await send();
  const rejected = await bareCall('POST', `/v1/deliveries/${unsupported.delivery.id}/settle`, evidence(unsupported));
  assert.equal(rejected.status, 501);
  assert.equal(rejected.body.error.code, 'capability_unavailable');
  assert.equal((await row(unsupported)).settlement, null);
  pass('a handle without transaction or batch advertises nothing and answers 501');
  await settleBackground();

  console.log(`PASS workerd-d1 delivery evidence (${passed.length} checks)`);
} finally {
  runtime.handle.sqlite.close();
  await mf.dispose();
}
