import { batchNextAck, tryNextAck } from '../../engine/pgAckBatch.js';
import { and, eq } from 'drizzle-orm';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agents, channelMembers, deliveries, dmParticipants, messages, readReceipts } from '../../db/tables.js';
import * as delivery from '../../engine/delivery.js';
import { createNodeControlFrameContext, ensureDirectNodeForAgent, handleNodeControlMessage } from '../../engine/node.js';
import { serializeNodeOp } from '../../engine/nodeLock.js';
import { pruneExpired } from '../../engine/retention.js';
import type { RetentionCursorStore, RowidRetentionState } from '../../engine/rowidRetention.js';
import { openPostgresEngineDb } from '../../adapters/postgres/engineDb.js';
import { getSqliteDb } from '../../adapters/node/database.js';
import { conformancePgConfig } from '../setup/conformancePgEnv.js';
import { conformancePgDb } from './pgMode.js';
import { requireTransactionCapability, type BatchCapability, type EngineDb, type TransactionCapability } from '../../ports/database.js';
import { attachDirectNodeSocket, attachFakeBatch, createWorkspace, enforceD1ParameterLimit, FakeSocket, makeNodeStack, registerAgent } from './harness.js';
import type { DurableDeliveryFrame } from '../../ports/realtime.js';
import { sendDurableDeliveryBatch } from '../../engine/deliverySocket.js';

const auth = (token: string) => ({ 'content-type': 'application/json', authorization: `Bearer ${token}` });
function latch() {
  let resolve!: () => void;
  let done = false;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve: () => { done = true; resolve(); }, get done() { return done; } };
}

class ImmediateAckSocket extends FakeSocket {
  onDeliver?: (frame: Record<string, unknown>) => void;
  override send(raw: string) {
    super.send(raw);
    const frame = JSON.parse(raw) as Record<string, unknown>;
    if (frame.type === 'deliver') this.onDeliver?.(frame);
  }
}

async function fixture(memory = false) {
  const home = conformancePgDb() || memory ? undefined : mkdtempSync(join(tmpdir(), 'rc729-'));
  const dbPath = home ? join(home, 'engine.db') : undefined;
  const stack = makeNodeStack({ ttlMs: 60_000, dbPath });
  const close = stack.close.bind(stack);
  stack.close = async () => { try { await close(); } finally { if (home) rmSync(home, { recursive: true, force: true }); } };
  const ws = await createWorkspace(stack.app, 'cumulative-safety');
  const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
  const nodeId = 'node_ack_safety';
  expect((await stack.app.request('/v1/nodes', {
    method: 'POST', headers: auth(ws.workspaceKey),
    body: JSON.stringify({ node_id: nodeId, name: nodeId, capabilities: ['spawn:claude'], max_agents: 4, tags: ['test'], version: 'test' }),
  })).status).toBe(201);
  const socket = new ImmediateAckSocket();
  const handle = stack.runtime.realtime.attachNodeSocket(ws.workspaceId, nodeId, socket);
  await handle.handleMessage(JSON.stringify({ v: 1, id: 'register', type: 'node.register', node_id: nodeId, name: nodeId,
    provider: { name: 'default', instance_id: 'ack-safety-instance' },
    capabilities: [{ name: 'spawn:claude', kind: 'capacity' }], max_agents: 4, tags: ['test'], version: 'test', resume_cursor: null }));
  await handle.handleMessage(JSON.stringify({ v: 1, type: 'node.heartbeat', load: 0, active_agents: 0, handlers_live: true }));
  await handle.handleMessage(JSON.stringify({ v: 1, id: 'bob', type: 'agent.register', name: 'bob', resumable: true }));
  const bob = (socket.ofType('reply').find(frame => frame.id === 'bob') as { data: { agent_id: string; token: string } }).data;
  const db = requireTransactionCapability(stack.runtime.deps.db);
  const [agent] = await db.select().from(agents).where(eq(agents.id, bob.agent_id));
  const send = async (text: string) => {
    const response = await stack.app.request('/v1/dm', { method: 'POST', headers: auth(alice.token), body: JSON.stringify({ to: 'bob', text }) });
    expect(response.status).toBe(201);
    return (await response.json() as { data: { id: string; delivery: { id: string } } }).data;
  };
  const row = async (id: string) => (await db.select().from(deliveries).where(eq(deliveries.id, id)))[0]!;
  const cursor = async () => (await db.select({ seq: agents.deliveryAckSeq }).from(agents).where(eq(agents.id, bob.agent_id)))[0]!.seq;
  const ack = (seq: number) => delivery.ackDeliveriesUpToSeq(db, ws.workspaceId, nodeId, agent!.providerName ?? 'default', 'bob', seq);
  return { stack, ws, alice, bob, nodeId, socket, handle, db, dbPath, send, row, cursor, ack, provider: agent!.providerName ?? 'default' };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('cumulative ACK durable safety', () => {
  it.skipIf(!conformancePgDb())('groups distinct recipients and skips stale routes without partial read effects', async () => {
    const f = await fixture();
    try {
      const inputs = [];
      for (const name of ['bob', 'carol', 'dave']) {
        if (name !== 'bob') {
          await f.handle.handleMessage(JSON.stringify({ v: 1, id: name, type: 'agent.register', name, resumable: true }));
        }
        const response = await f.stack.app.request('/v1/dm', {
          method: 'POST', headers: auth(f.alice.token), body: JSON.stringify({ to: name, text: name }),
        });
        expect(response.status).toBe(201);
        const { data } = await response.json() as { data: { delivery: { id: string } } };
        await f.stack.settle();
        const row = await f.row(data.delivery.id);
        inputs.push({ agentId: row.agentId, agentName: name, deliveryId: row.id, seq: row.seq,
          nodeId: name === 'dave' ? 'stale' : f.nodeId, providerName: f.provider });
      }
      const transaction = vi.spyOn(f.db, 'withTransaction');
      const results = await Promise.all(inputs.map(c => tryNextAck(f.db, f.ws.workspaceId, c)));
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(results.map(r => r?.id)).toEqual([inputs[0]!.deliveryId, inputs[1]!.deliveryId, undefined]);
      for (const c of inputs) {
        const valid = c.agentName !== 'dave';
        const row = await f.row(c.deliveryId);
        expect(row.status).toBe(valid ? 'acked' : 'delivered');
        const [agent] = await f.db.select().from(agents).where(eq(agents.id, c.agentId));
        expect(agent?.deliveryAckSeq).toBe(valid ? 1 : 0);
        expect(await f.db.select().from(readReceipts).where(and(
          eq(readReceipts.agentId, c.agentId), eq(readReceipts.messageId, row.messageId),
        ))).toHaveLength(valid ? 1 : 0);
      }
      expect(await Promise.all(inputs.map(c => batchNextAck(f.db, f.ws.workspaceId, c)))).toEqual([undefined, undefined, undefined]);
    } finally {
      await f.stack.close();
    }
  });

  it.skipIf(!conformancePgDb())('does not replay or expose another recipient on an ambiguous grouped commit', async () => {
    const f = await fixture();
    const original = f.db.withTransaction;
    try {
      const sent = await f.send('ambiguous');
      await f.stack.settle();
      const request = {
        agentId: f.bob.agent_id, agentName: 'bob', deliveryId: sent.delivery.id,
        seq: 1, nodeId: f.nodeId, providerName: f.provider,
      };
      let attempts = 0;
      f.db.withTransaction = async fn => {
        attempts++;
        await original.call(f.db, fn);
        throw new Error('commit reply lost for bob and another agent');
      };
      const outcomes = await Promise.allSettled([request, { ...request, agentId: 'other', agentName: 'other' }]
        .map(input => batchNextAck(f.db, f.ws.workspaceId, input)));
      expect(attempts).toBe(1);
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({ status: 'rejected', reason: { message: 'Grouped delivery operation failed' } });
      }
      expect(await f.cursor()).toBe(1);
      expect((await f.row(sent.delivery.id)).status).toBe('acked');
    } finally {
      f.db.withTransaction = original;
      await f.stack.close();
    }
  });

  it.skipIf(!conformancePgDb())('falls back for a failed row behind a legacy cursor', async () => {
    const f = await fixture();
    try {
      const old = await f.send('old failure');
      const current = await f.send('new delivery');
      await f.stack.settle();
      await f.db.update(deliveries).set({ status: 'failed' }).where(eq(deliveries.id, old.delivery.id));
      await f.db.update(agents).set({ deliveryAckSeq: 1 }).where(eq(agents.id, f.bob.agent_id));
      expect(await f.ack(2)).toMatchObject({ acked_delivery_ids: [current.delivery.id] });
      expect(await f.cursor()).toBe(2);
      expect((await f.row(old.delivery.id)).status).toBe('failed');
    } finally {
      await f.stack.close();
    }
  });

  it.skipIf(!conformancePgDb())('advances without reporting an ACK when the candidate retired before locking', async () => {
    const f = await fixture();
    const transaction = f.db.withTransaction;
    try {
      const sent = await f.send('retired');
      await f.stack.settle();
      f.db.withTransaction = async fn => {
        f.db.withTransaction = transaction;
        await f.db.update(deliveries).set({ status: 'dead_lettered' }).where(eq(deliveries.id, sent.delivery.id));
        return transaction.call(f.db, fn);
      };
      expect(await f.ack(1)).toMatchObject({ acked_delivery_ids: [], replied_delivery_ids: [] });
      expect(await f.cursor()).toBe(1);
      expect((await f.row(sent.delivery.id)).status).toBe('dead_lettered');
    } finally {
      f.db.withTransaction = transaction;
      await f.stack.close();
    }
  });

  it.each(['delivered', 'queued'] as const)('applies singleton read effects only for actual settlement of a %s row', async state => {
    const f = await fixture();
    const transaction = f.db.withTransaction;
    try {
      const sent = await f.send('singleton');
      await f.stack.settle();
      const [message] = await f.db.select().from(messages).where(eq(messages.id, sent.id));
      const member = { channelId: message!.channelId, agentId: f.bob.agent_id };
      await f.db.insert(channelMembers).values(member).onConflictDoNothing();
      const id = sent.delivery.id;
      const linked = await f.send('link target');
      await f.stack.settle();
      await f.db.update(deliveries).set({ replyMessageId: linked.id, repliedAt: null }).where(eq(deliveries.id, id));
      if (state === 'queued') {
        // Simulate a deferral after candidate selection and before the page locks.
        f.db.withTransaction = async fn => {
          f.db.withTransaction = transaction;
          await f.db.update(deliveries).set({ status: 'queued' }).where(eq(deliveries.id, id));
          return transaction.call(f.db, fn);
        };
      }
      const expected = state === 'delivered' ? [id] : [];
      expect(await f.ack(1)).toMatchObject({ acked_delivery_ids: expected, replied_delivery_ids: expected });
      expect(await f.cursor()).toBe(expected.length);
      const receipts = await f.db.select().from(readReceipts).where(and(
        eq(readReceipts.agentId, member.agentId), eq(readReceipts.messageId, sent.id),
      ));
      expect(receipts).toHaveLength(expected.length);
      const [channel] = await f.db.select().from(channelMembers).where(and(
        eq(channelMembers.agentId, member.agentId), eq(channelMembers.channelId, member.channelId),
      ));
      const [dm] = await f.db.select().from(dmParticipants).where(eq(dmParticipants.agentId, member.agentId));
      expect(channel?.lastReadId).toBe(state === 'delivered' ? sent.id : null);
      expect(dm?.lastReadId).toBe(state === 'delivered' ? sent.id : null);
      expect((await f.row(id)).repliedAt !== null).toBe(state === 'delivered');
    } finally {
      f.db.withTransaction = transaction;
      await f.stack.close();
    }
  });

  it.skipIf(!conformancePgDb())('settles a PG final page and its cursor in a single rollback boundary', async () => {
    const f = await fixture();
    const transaction = f.db.withTransaction;
    try {
      const sent = await f.send('guarded final page');
      await f.stack.settle();
      const failure = new Error('injected failure before commit');
      f.db.withTransaction = fn => transaction.call(f.db, async tx => {
        await fn(tx);
        const [agent] = await tx.select().from(agents).where(eq(agents.id, f.bob.agent_id));
        expect(agent!.deliveryAckSeq).toBe(1);
        const [row] = await tx.select().from(deliveries).where(eq(deliveries.id, sent.delivery.id));
        expect(row!.status).toBe('acked');
        throw failure;
      });
      await expect(f.ack(1)).rejects.toBe(failure);
      expect(await f.cursor()).toBe(0);
      expect((await f.row(sent.delivery.id)).status).toBe('delivered');
      expect(await f.db.select().from(readReceipts).where(and(
        eq(readReceipts.messageId, sent.id), eq(readReceipts.agentId, f.bob.agent_id),
      ))).toHaveLength(0);
      f.db.withTransaction = transaction;
      const spy = vi.spyOn(f.db, 'withTransaction');
      expect(await f.ack(1)).toMatchObject({ acked: 1, acked_delivery_ids: [sent.delivery.id] });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await f.cursor()).toBe(1);
      expect(await f.ack(1)).toMatchObject({ acked: 0 });
    } finally {
      f.db.withTransaction = transaction;
      await f.stack.close();
    }
  });

  it.skipIf(!conformancePgDb())('reports only earlier committed PG pages after a final cursor failure', async () => {
    const f = await fixture();
    const transaction = f.db.withTransaction;
    try {
      const ids: string[] = [];
      const end = delivery.DELIVERY_EXPIRY_BATCH_SIZE + 1;
      for (let n = 1; n <= end; n++) ids.push((await f.send('page ' + n)).delivery.id);
      await f.stack.settle();
      const failure = new Error('injected last page rollback');
      let page = 0;
      f.db.withTransaction = fn => transaction.call(f.db, async tx => {
        const result = await fn(tx);
        if (++page === 2) {
          const [agent] = await tx.select().from(agents).where(eq(agents.id, f.bob.agent_id));
          expect(agent!.deliveryAckSeq).toBe(end);
          throw failure;
        }
        return result;
      });
      const error: unknown = await f.ack(end).catch((err: unknown) => err);
      if (!(error instanceof delivery.CumulativeAckCommittedError)) throw new Error('expected a committed first page');
      expect(error.originalFailure).toBe(failure);
      expect(error.committed.acked_delivery_ids.sort()).toEqual(ids.slice(0, -1).sort());
      expect(await f.cursor()).toBe(0);
      const last = ids[end - 1]!;
      expect((await f.row(last)).status).toBe('delivered');
      f.db.withTransaction = transaction;
      expect(await f.ack(end)).toMatchObject({ acked: 1, acked_delivery_ids: [last] });
      expect(await f.cursor()).toBe(end);
    } finally {
      f.db.withTransaction = transaction;
      await f.stack.close();
    }
  }, 30_000);

  it('accepts only the durable recorded route while current-route replay follows the same immutable recipient to its new socket', async () => {
    const f = await fixture();
    try {
      const message = await f.send('recorded route'); await f.stack.settle();
      const frame = f.socket.ofType('deliver')[0] as unknown as DurableDeliveryFrame['frame'];
      expect((await f.row(message.delivery.id)).routeNodeId).toBe(f.nodeId);
      await ensureDirectNodeForAgent(f.db, f.ws.workspaceId, { id: f.bob.agent_id, name: 'bob', locationNodeId: f.nodeId }, { force: true, online: true });
      const current = await attachDirectNodeSocket(f.stack, f.ws.workspaceId, { agentId: f.bob.agent_id, token: f.bob.token, name: 'bob' });
      await f.stack.settle();
      // Registration already performed a real current-route replay.
      expect(current.sock.ofType('deliver').map(value => value.delivery_id)).toEqual([message.delivery.id]);
      // A real current, ready socket exists: rejecting the flag is not merely
      // a missing-provider result. Caller assertion cannot rewrite route_node_id.
      expect(f.stack.runtime.realtime.isProviderAgentDeliveryReady(f.ws.workspaceId, current.nodeId, 'default', f.bob.agent_id)).toBe(true);
      expect(await f.stack.runtime.realtime.sendDurableDeliveryBatchToProvider(f.ws.workspaceId, current.nodeId, 'default', [{ frame, route: 'recorded' }]))
        .toMatchObject({ sent: [], delivered: [], interrupted: true });
      expect(current.sock.ofType('deliver')).toHaveLength(1);
      expect(await f.stack.runtime.realtime.sendDurableDeliveryBatchToProvider(f.ws.workspaceId, current.nodeId, 'default', [{ frame }]))
        .toMatchObject({ sent: [message.delivery.id], delivered: [], interrupted: false });
      expect(current.sock.ofType('deliver')).toHaveLength(2);
      expect(await f.cursor()).toBe(0);
    } finally { await f.stack.close(); }
  });

  it.each(['queued', 'retried', 'missing'] as const)('never rebinds a %s logical cumulative ACK to a recreated same-name agent', async mode => {
    const f = await fixture();
    const release = latch(); const entered = latch(); const captured = latch();
    let held: Promise<unknown> | undefined;
    let ack: Promise<unknown> | undefined;
    let closeOther: (() => Promise<void>) | undefined;
    try {
      const oldMessage = await f.send('old generation'); await f.stack.settle();
      let writer: EngineDb;
      if (conformancePgDb()) {
        const other = await openPostgresEngineDb(conformancePgConfig('runtime'));
        writer = other.db; closeOther = () => other.close();
      } else {
        const other = getSqliteDb(f.dbPath!);
        writer = other.db; closeOther = async () => { other.sqlite.close(); };
      }
      // Observe the REAL subject query finishing, without replacing its result.
      // The callback cannot be a timing-only proof that the old ID was sampled.
      const observingDb: EngineDb = new Proxy(f.db, {
        get(target, key) {
          const member = Reflect.get(target, key, target);
          if (key !== 'select') return typeof member === 'function' ? member.bind(target) : member;
          return (fields: { id?: unknown } | undefined) => {
            const root = Reflect.apply(member, target, [fields]);
            if (fields?.id !== agents.id) return root;
            const observe = (query: object): object => new Proxy(query, {
              get(object, name) {
                const value = Reflect.get(object, name, object);
                if (typeof value !== 'function') return value;
                if (name === 'limit') return (...args: unknown[]) => Promise.resolve(Reflect.apply(value, object, args))
                  .then((rows: { id: string }[]) => {
                    if (rows[0]?.id === f.bob.agent_id || rows.length === 0) captured.resolve();
                    return rows;
                  });
                return (...args: unknown[]) => observe(Reflect.apply(value, object, args));
              },
            });
            return observe(root);
          };
        },
      });
      const context = createNodeControlFrameContext();
      const raw = JSON.stringify({ v: 1, type: 'delivery.ack', agent: 'bob', up_to_seq: 1 });
      const receive = (frameContext = context, frame = raw) => handleNodeControlMessage({
        db: observingDb, registry: f.stack.runtime.realtime, workspaceId: f.ws.workspaceId,
        nodeId: f.nodeId, socket: f.socket, connectionId: f.handle.connectionId, raw: frame, frameContext,
      });
      if (mode === 'missing') await writer.update(agents).set({ name: 'retired-bob', canonicalName: 'retired-bob' }).where(eq(agents.id, f.bob.agent_id));
      if (mode === 'queued') {
        held = serializeNodeOp(f.ws.workspaceId, f.nodeId, async () => { entered.resolve(); await release.promise; });
        await entered.promise;
        ack = receive();
        await vi.waitFor(() => expect(captured.done).toBe(true), { timeout: 2000 });
      } else {
        // `retried` means a second attempt of THIS logical ACK/context, not a
        // failed delivery row. Its first real execution settles the old row;
        // retrying that same frame after replacement must not adopt the new ID.
        await receive();
        expect(captured.done).toBe(true);
        expect((await f.row(oldMessage.delivery.id)).status).toBe(mode === 'missing' ? 'delivered' : 'acked');
      }
      const [old] = await writer.select().from(agents).where(eq(agents.id, f.bob.agent_id));
      const replacementId = `${f.bob.agent_id}-replacement`;
      await writer.update(agents).set({ name: 'retired-bob', canonicalName: 'retired-bob' }).where(eq(agents.id, f.bob.agent_id));
      // PostgreSQL owns the GENERATED ALWAYS physical row id; clone only agent fields.
      const replacement = { ...old! };
      const rowid = Reflect.get(replacement, 'rowid');
      expect(Reflect.deleteProperty(replacement, 'rowid')).toBe(true);
      if (conformancePgDb()) expect(rowid).toBeDefined();
      else expect(rowid).toBeUndefined();
      await writer.insert(agents).values({ ...replacement, id: replacementId, name: 'bob', canonicalName: 'bob',
        tokenHash: `${old!.tokenHash}-replacement`, deliverySeq: 0, deliveryAckSeq: 0 });
      f.stack.runtime.realtime.markProviderAgentsDeliveryReady(f.ws.workspaceId, f.nodeId, f.provider, f.handle.connectionId, [replacementId]);
      const current = await f.send('new generation'); await f.stack.settle();
      expect((await f.row(current.delivery.id))).toMatchObject({ agentId: replacementId, status: 'delivered', seq: 1 });
      expect(f.socket.ofType('deliver').some(frame => frame.delivery_id === current.delivery.id && frame.agent_id === replacementId)).toBe(true);
      if (mode !== 'queued') ack = receive();
      release.resolve(); await held; await ack;
      expect((await f.row(current.delivery.id)).status).toBe('delivered');
      expect((await f.db.select().from(readReceipts).where(and(eq(readReceipts.agentId, replacementId), eq(readReceipts.messageId, current.id))))).toEqual([]);
      expect((await writer.select().from(agents).where(eq(agents.id, replacementId)))[0]!.deliveryAckSeq).toBe(0);
      // A context is one logical frame, not a mutable raw-message ID bypass.
      await receive(context, JSON.stringify({ v: 1, type: 'delivery.ack', agent: 'bob', up_to_seq: 2 }));
      expect(f.socket.ofType('error').at(-1)).toMatchObject({ code: 'invalid_message' });
      expect((await f.row(current.delivery.id)).status).toBe('delivered');
      await receive(createNodeControlFrameContext());
      expect((await f.row(current.delivery.id)).status).toBe('acked');
      expect((await writer.select().from(agents).where(eq(agents.id, replacementId)))[0]!.deliveryAckSeq).toBe(1);
    } finally {
      release.resolve(); await Promise.allSettled([held, ack].filter(work => work !== undefined));
      await closeOther?.(); await f.stack.close();
    }
  });

  it('leaves durable work queued when the adapter lacks the owner port, then replays after support returns', async () => {
    const f = await fixture();
    const registry = f.stack.runtime.deps.nodeConnections;
    const owner = registry.sendDurableDeliveryBatchToProvider;
    try {
      registry.sendDurableDeliveryBatchToProvider = undefined;
      const message = await f.send('downlevel adapter'); await f.stack.settle();
      expect(f.socket.ofType('deliver')).toHaveLength(0);
      expect((await f.row(message.delivery.id)).status).toBe('queued');
      registry.sendDurableDeliveryBatchToProvider = owner;
      expect(await delivery.deliverPendingToNode(f.db, registry, f.ws.workspaceId, f.nodeId)).toBe(1);
      expect(f.socket.ofType('deliver').map(frame => frame.delivery_id)).toEqual([message.delivery.id]);
      expect((await f.row(message.delivery.id)).status).toBe('delivered');
    } finally { registry.sendDurableDeliveryBatchToProvider = owner; await f.stack.close(); }
  });

  it('refuses a superseded socket cumulative ACK while preserving named in-flight and current-owner ACKs', async () => {
    const f = await fixture();
    try {
      const first = await f.send('old connection'); const second = await f.send('second'); await f.stack.settle();
      const replacement = new FakeSocket();
      const current = f.stack.runtime.realtime.attachNodeSocket(f.ws.workspaceId, f.nodeId, replacement);
      await current.handleMessage(JSON.stringify({ v: 1, id: 'replacement', type: 'node.register', node_id: f.nodeId, name: f.nodeId,
        provider: { name: 'default', instance_id: 'ack-safety-instance' },
        capabilities: [{ name: 'spawn:claude', kind: 'capacity' }], max_agents: 4, tags: ['test'], version: 'test', resume_cursor: null }));
      expect(replacement.ofType('reply').some(frame => frame.id === 'replacement' && frame.ok === true)).toBe(true);
      await f.handle.handleMessage(JSON.stringify({ v: 1, type: 'delivery.ack', agent: 'bob', up_to_seq: 2 }));
      expect((await f.row(first.delivery.id)).status).toBe('delivered');
      expect((await f.row(second.delivery.id)).status).toBe('delivered');
      expect(await f.cursor()).toBe(0);
      await f.handle.handleMessage(JSON.stringify({ v: 1, type: 'delivery.ack', agent: 'bob', delivery_id: first.delivery.id }));
      expect((await f.row(first.delivery.id)).status).toBe('acked');
      expect(await f.cursor()).toBe(0);
      await current.handleMessage(JSON.stringify({ v: 1, type: 'delivery.ack', agent: 'bob', up_to_seq: 2 }));
      expect((await f.row(second.delivery.id)).status).toBe('acked');
      expect(await f.cursor()).toBe(2);
    } finally { await f.stack.close(); }
  });

  it.each(['live', 'replay'] as const)('settles a fast actual socket ACK after the %s owner commits the delayed mark', async mode => {
    const f = await fixture();
    const release = latch();
    let markEntered = false;
    let ackWork: Promise<void> | undefined;
    let replayWork: Promise<number> | undefined;
    let sendWork: ReturnType<typeof f.send> | undefined;
    let ackFinished = false;
    try {
      if (mode === 'replay') {
        const skip = vi.spyOn(f.stack.runtime.realtime, 'sendDurableDeliveryBatchToProvider')
          .mockResolvedValue({ sent: [], delivered: [], replied: [], interrupted: true });
        await f.send('wait for replay');
        await f.stack.settle();
        skip.mockRestore();
        expect(f.socket.ofType('deliver')).toHaveLength(0);
      }
      const original = delivery.markDeliveriesDelivered;
      vi.spyOn(delivery, 'markDeliveriesDelivered').mockImplementation(async (...args) => {
        markEntered = true; await release.promise;
        return original(...args);
      });
      f.socket.onDeliver = frame => {
        ackWork = f.handle.handleMessage(JSON.stringify({ v: 1, type: 'delivery.ack', agent: 'bob', up_to_seq: frame.seq }))
          .then(() => { ackFinished = true; });
      };
      if (mode === 'live') sendWork = f.send('fast ACK');
      else replayWork = delivery.deliverPendingToNode(f.db, f.stack.runtime.realtime, f.ws.workspaceId, f.nodeId);
      await vi.waitFor(() => { expect(f.socket.ofType('deliver')).toHaveLength(1); expect(ackWork).toBeDefined(); expect(markEntered).toBe(true); }, { timeout: 2000 });
      expect(ackFinished).toBe(false);
      const id = f.socket.ofType('deliver')[0]!.delivery_id as string;
      expect((await f.row(id)).status).toBe('queued');
      expect(await f.cursor()).toBe(0);
      release.resolve();
      await ackWork; await replayWork; await sendWork; await f.stack.settle();
      expect((await f.row(id)).status).toBe('acked');
      expect(await f.cursor()).toBe(1);
      expect(f.socket.ofType('deliver')).toHaveLength(1);
      expect(f.socket.ofType('error')).toHaveLength(0);
    } finally {
      release.resolve();
      await Promise.allSettled([ackWork, replayWork, sendWork].filter(work => work !== undefined));
      await f.stack.close();
    }
  });

  for (const mode of ['indexed', 'rowid'] as const) {
  it.skipIf(mode === 'rowid' && !!conformancePgDb()).each(['acked', 'failed', 'dead_lettered'] as const)(`crosses an actually ${mode}-pruned %s without crossing an unallocated future sequence`, async status => {
    const f = await fixture();
    const registry = f.stack.runtime.deps.nodeConnections;
    const owner = registry.sendDurableDeliveryBatchToProvider;
    try {
      // Dead-letter an actually unwritten row: retirement may cross it without
      // pretending that it was consumed or received on this socket.
      if (status === 'dead_lettered') registry.sendDurableDeliveryBatchToProvider = undefined;
      const first = await f.send('retire first'); await f.stack.settle();
      registry.sendDurableDeliveryBatchToProvider = owner;
      const second = await f.send('consume second');
      await f.stack.settle();
      if (status === 'acked') await delivery.ackNodeDelivery(f.db, f.ws.workspaceId, f.nodeId, f.provider, 'bob', first.delivery.id);
      else if (status === 'failed') await delivery.failDelivery(f.db, f.ws.workspaceId, f.bob.agent_id, first.delivery.id, { error: 'retired failure', retryable: true });
      else {
        expect(f.socket.ofType('deliver').some(frame => frame.delivery_id === first.delivery.id)).toBe(false);
        await f.db.update(deliveries).set({ expiresAt: new Date(0) }).where(eq(deliveries.id, first.delivery.id));
        expect((await delivery.expireDueDeliveryBatch(f.db, f.ws.workspaceId)).expiredCount).toBe(1);
      }
      expect((await f.row(first.delivery.id)).status).toBe(status);
      expect(await f.cursor()).toBe(0);
      await f.db.update(deliveries).set({ updatedAt: new Date(0), createdAt: new Date(0) }).where(eq(deliveries.id, first.delivery.id));
      let checkpoint: RowidRetentionState | undefined;
      const cursorStore: RetentionCursorStore = {
        load: async () => structuredClone(checkpoint),
        save: async next => { checkpoint = structuredClone(next); },
      };
      expect((await pruneExpired(f.db, { now: new Date(), defaults: { deliveryTtlDays: 1 }, ...(mode === 'rowid' ? { cursorStore } : {}) })).deliveries).toBe(1);
      expect(await f.db.select({ id: deliveries.id }).from(deliveries).where(eq(deliveries.id, first.delivery.id))).toEqual([]);
      expect((await f.ack(1000))?.acked_delivery_ids).toEqual([second.delivery.id]);
      expect(await f.cursor()).toBe(2);
      const third = await f.send('allocated later'); await f.stack.settle();
      expect((await f.row(third.delivery.id)).seq).toBe(3);
      expect((await f.row(third.delivery.id)).status).toBe('delivered');
      expect(await f.cursor()).toBe(2);
    } finally { registry.sendDurableDeliveryBatchToProvider = owner; await f.stack.close(); }
  });
  }

  it('consumes exact higher delivered rows while a failed row stays replayable at its original sequence', async () => {
    const f = await fixture();
    try {
      const first = await f.send('retry me'); const second = await f.send('handled later'); await f.stack.settle();
      await delivery.failDelivery(f.db, f.ws.workspaceId, f.bob.agent_id, first.delivery.id, { error: 'retryable test failure', retryable: true });
      expect((await f.ack(2))?.acked_delivery_ids).toEqual([second.delivery.id]);
      expect(await f.row(first.delivery.id)).toMatchObject({ status: 'failed', error: 'retryable test failure', retryable: true, seq: 1 });
      expect(await f.cursor()).toBe(0);
      await delivery.deferDelivery(f.db, f.ws.workspaceId, f.bob.agent_id, first.delivery.id, { availableAt: new Date(0) });
      const before = f.socket.ofType('deliver').length;
      await delivery.deliverPendingToNode(f.db, f.stack.runtime.realtime, f.ws.workspaceId, f.nodeId);
      expect(f.socket.ofType('deliver').slice(before).map(frame => frame.delivery_id)).toEqual([first.delivery.id]);
      expect(await f.cursor()).toBe(0);
      expect((await f.ack(2))?.acked_delivery_ids).toEqual([first.delivery.id]);
      expect(await f.cursor()).toBe(2);
    } finally { await f.stack.close(); }
  });

  for (const mode of ['transaction', 'D1 batch'] as const) {
  it.skipIf(mode === 'D1 batch' && !!conformancePgDb()).each(['defer', 'fail'] as const)(`revalidates independent ${mode} %s after selection before cumulative receipt and cursor writes`, async kind => {
    const f = await fixture();
    let closeOther: (() => Promise<void>) | undefined;
    const transaction = f.db.withTransaction;
    const mutable: EngineDb & Partial<BatchCapability> & Partial<TransactionCapability> = f.db;
    const batch = mutable.batch;
    try {
      const first = await f.send('independent transition'); const second = await f.send('higher'); await f.stack.settle();
      // Both variants commit through an independently opened database handle.
      let writer: EngineDb;
      if (conformancePgDb()) {
        const other = await openPostgresEngineDb(conformancePgConfig('runtime'));
        writer = other.db; closeOther = () => other.close();
      } else {
        const other = getSqliteDb(f.dbPath!);
        writer = other.db; closeOther = async () => { other.sqlite.close(); };
      }
      let hit = false;
      const transition = async () => {
        if (!hit) {
          hit = true;
          if (kind === 'defer') await delivery.deferDelivery(writer, f.ws.workspaceId, f.bob.agent_id, first.delivery.id, { availableAt: new Date(0) });
          else await delivery.failDelivery(writer, f.ws.workspaceId, f.bob.agent_id, first.delivery.id, { error: 'independent failure', retryable: false });
        }
      };
      if (mode === 'transaction') f.db.withTransaction = async fn => { await transition(); return transaction.call(f.db, fn); };
      else attachFakeBatch(f.stack, f.db, transition);
      const result = await f.ack(2);
      expect(hit).toBe(true);
      expect(result?.acked_delivery_ids).toEqual(kind === 'defer' ? [] : [second.delivery.id]);
      expect(await f.row(first.delivery.id)).toMatchObject(kind === 'defer' ? { status: 'queued' } : { status: 'failed', error: 'independent failure', retryable: false });
      expect(await f.cursor()).toBe(0);
      const reads = await f.db.select().from(readReceipts).where(and(eq(readReceipts.agentId, f.bob.agent_id), eq(readReceipts.messageId, first.id)));
      expect(reads).toEqual([]);
      const higherReads = await f.db.select().from(readReceipts).where(and(eq(readReceipts.agentId, f.bob.agent_id), eq(readReceipts.messageId, second.id)));
      expect(higherReads).toHaveLength(kind === 'defer' ? 0 : 1);
    } finally {
      f.db.withTransaction = transaction;
      if (batch) mutable.batch = batch; else delete mutable.batch;
      await closeOther?.(); await f.stack.close();
    }
  });
  }

  it.skipIf(!!conformancePgDb())('keeps fresh cumulative guards inside D1-shaped atomic pages at the real parameter ceiling', async () => {
    const f = await fixture();
    let restore: (() => void) | undefined;
    try {
      for (let i = 0; i < 51; i++) await f.send(`page ${i}`);
      await f.stack.settle();
      const batches = attachFakeBatch(f.stack, f.db);
      const bound = enforceD1ParameterLimit(f.stack); restore = bound.restore;
      expect((await f.ack(51))?.acked_delivery_ids).toHaveLength(51);
      expect(await f.cursor()).toBe(51);
      expect(bound.maxObserved()).toBeLessThanOrEqual(100);
      expect(batches).toHaveLength(3); // two candidate pages, one guarded cursor commit
    } finally { restore?.(); await f.stack.close(); }
  });

  it.skipIf(!!conformancePgDb())('does not turn an uncommitted in-memory allocation counter into cursor authority after rollback', async () => {
    const f = await fixture(true);
    const release = latch(); const held = latch(); const ackWaiting = latch();
    const transaction = f.db.withTransaction;
    let writing: Promise<void> | undefined;
    let ackWork: ReturnType<typeof f.ack> | undefined;
    try {
      const first = await f.send('committed'); await f.stack.settle();
      const [message] = await f.db.select().from(messages).where(eq(messages.id, first.id));
      const originalRow = await f.row(first.delivery.id);
      const rolledBack = new Error('intentional allocation rollback');
      writing = transaction.call(f.db, async tx => {
        await tx.insert(messages).values({ ...message!, id: '999999999999999999' });
        await tx.insert(deliveries).values({ ...originalRow, id: 'rollback_delivery', messageId: '999999999999999999', seq: 2 });
        held.resolve(); await release.promise;
        throw rolledBack;
      }).then(() => { throw new Error('expected rollback'); }, error => { expect(error).toBe(rolledBack); });
      await vi.waitFor(() => { expect(held.done).toBe(true); }, { timeout: 2000 });
      expect((await f.db.select({ seq: agents.deliverySeq }).from(agents).where(eq(agents.id, f.bob.agent_id)))[0]!.seq).toBe(2);
      f.db.withTransaction = fn => { ackWaiting.resolve(); return transaction.call(f.db, fn); };
      ackWork = f.ack(2);
      await vi.waitFor(() => { expect(ackWaiting.done).toBe(true); }, { timeout: 2000 });
      release.resolve(); await writing;
      expect((await ackWork)?.acked_delivery_ids).toEqual([first.delivery.id]);
      expect(await f.cursor()).toBe(0); // sampled target 2 is refused by current counter 1
      expect(await f.db.select().from(deliveries).where(eq(deliveries.id, 'rollback_delivery'))).toEqual([]);
      const later = await f.send('allocated after rollback'); await f.stack.settle();
      expect(await f.row(later.delivery.id)).toMatchObject({ seq: 2, status: 'delivered' });
      expect(await f.cursor()).toBe(0);
      expect((await f.ack(2))?.acked_delivery_ids).toEqual([later.delivery.id]);
      expect(await f.cursor()).toBe(2);
    } finally {
      release.resolve(); await Promise.allSettled([writing, ackWork].filter(work => work !== undefined));
      f.db.withTransaction = transaction; await f.stack.close();
    }
  });

  it('keeps a legacy queued predecessor below the current cursor as a cumulative barrier without blocking an exact named ACK', async () => {
    const f = await fixture();
    try {
      const first = await f.send('legacy predecessor');
      const second = await f.send('later delivered');
      await f.stack.settle();
      // Explicit legacy/mixed-writer state, not a normal new-engine cursor
      // transition. Existing compatibility does not prove settled<=cursor.
      await f.db.update(deliveries).set({ status: 'queued' }).where(eq(deliveries.id, first.delivery.id));
      await f.db.update(agents).set({ deliveryAckSeq: 1 }).where(eq(agents.id, f.bob.agent_id));
      expect((await f.ack(2))?.acked_delivery_ids).toEqual([]);
      expect((await f.row(first.delivery.id)).status).toBe('queued');
      expect((await f.row(second.delivery.id)).status).toBe('delivered');
      expect(await f.cursor()).toBe(1);
      await f.handle.handleMessage(JSON.stringify({ v: 1, type: 'delivery.ack', agent: 'bob', delivery_id: second.delivery.id }));
      expect((await f.row(second.delivery.id)).status).toBe('acked');
      expect((await f.row(first.delivery.id)).status).toBe('queued');
      expect(await f.cursor()).toBe(1);
    } finally { await f.stack.close(); }
  });

  it('skips a middle row named-ACKed during an earlier actual replay socket write and continues the suffix, preserving live resends', async () => {
    const f = await fixture();
    const entered = latch();
    const release = latch();
    let replay: Promise<number> | undefined;
    let restoreOwner: (() => void) | undefined;
    try {
      const first = await f.send('first already written');
      const second = await f.send('middle already written');
      const third = await f.send('suffix already written');
      await f.stack.settle();
      const before = f.socket.ofType('deliver').length;
      expect(before).toBe(3); // the recipient actually knows the named row
      const registry = f.stack.runtime.realtime;
      const actualSend = registry.sendToProvider.bind(registry);
      const connection = registry.providerConnectionId(f.ws.workspaceId, f.nodeId, f.provider);
      expect(connection).toBeDefined();
      const owner = vi.spyOn(registry, 'sendDurableDeliveryBatchToProvider').mockImplementation((ws, node, provider, frames) =>
        sendDurableDeliveryBatch(f.db, ws, node, provider, frames, async item => {
          if (registry.providerConnectionId(ws, node, provider) !== connection) return false;
          // Actual current provider/socket selection and real FakeSocket.send;
          // only its completion is held, after the wire witness is visible.
          const sent = await actualSend(ws, node, provider, item.frame, item.projection);
          if (item.frame.delivery_id === first.delivery.id) { entered.resolve(); await release.promise; }
          return sent;
        }));
      restoreOwner = () => owner.mockRestore();
      replay = delivery.deliverPendingToNode(f.db, registry, f.ws.workspaceId, f.nodeId);
      await vi.waitFor(() => { expect(entered.done).toBe(true); expect(f.socket.ofType('deliver').slice(before).map(frame => frame.delivery_id)).toEqual([first.delivery.id]); }, { timeout: 2000 });
      await f.handle.handleMessage(JSON.stringify({ v: 1, type: 'delivery.ack', agent: 'bob', delivery_id: second.delivery.id }));
      expect((await f.row(second.delivery.id)).status).toBe('acked');
      expect(await f.cursor()).toBe(0);
      expect(f.socket.ofType('deliver').slice(before).map(frame => frame.delivery_id)).toEqual([first.delivery.id]);
      release.resolve();
      expect(await replay).toBe(2);
      expect(f.socket.ofType('deliver').slice(before).map(frame => frame.delivery_id)).toEqual([first.delivery.id, third.delivery.id]);
      expect((await f.row(second.delivery.id)).status).toBe('acked');
      restoreOwner(); restoreOwner = undefined;
      const originalFrame = f.socket.ofType('deliver').find(frame => frame.delivery_id === second.delivery.id) as unknown as DurableDeliveryFrame['frame'];
      for (const recorded of [false, true]) {
        const result = await registry.sendDurableDeliveryBatchToProvider(f.ws.workspaceId, f.nodeId, f.provider,
          [{ frame: originalFrame, ...(recorded ? { route: 'recorded' as const } : {}) }]);
        expect(result).toMatchObject({ sent: [second.delivery.id], delivered: [], interrupted: false });
      }
      expect(f.socket.ofType('deliver').slice(before).map(frame => frame.delivery_id))
        .toEqual([first.delivery.id, third.delivery.id, second.delivery.id, second.delivery.id]);
    } finally {
      release.resolve();
      await Promise.allSettled([replay].filter(work => work !== undefined));
      restoreOwner?.(); await f.stack.close();
    }
  });
  it.each(['queued', 'delivered', 'swept-queued', 'swept-delivered'] as const)('continues actual replay past an exact %s row that expires while an earlier socket write is held', async status => {
    const f = await fixture();
    const entered = latch(); const release = latch();
    let replay: Promise<number> | undefined;
    let restoreOwner: (() => void) | undefined;
    try {
      const first = await f.send('first real wire');
      const middle = await f.send('middle expires after hydration');
      const last = await f.send('live suffix');
      await f.stack.settle();
      expect(f.socket.ofType('deliver')).toHaveLength(3);
      // Explicit active-row fixture state, before real replay hydration.
      const originalStatus = status.endsWith('queued') ? 'queued' : 'delivered';
      const swept = status.startsWith('swept-');
      await f.db.update(deliveries).set({ status: originalStatus }).where(eq(deliveries.id, middle.delivery.id));
      // Only the middle row is eligible for the actual expiry sweep.
      for (const id of [first.delivery.id, last.delivery.id]) {
        await f.db.update(deliveries).set({ expiresAt: null }).where(eq(deliveries.id, id));
      }
      const baseline = f.socket.ofType('deliver').length;
      const registry = f.stack.runtime.realtime;
      const actualWrite = registry.sendToProvider.bind(registry);
      const connection = registry.providerConnectionId(f.ws.workspaceId, f.nodeId, f.provider);
      expect(connection).toBeDefined();
      const owner = vi.spyOn(registry, 'sendDurableDeliveryBatchToProvider').mockImplementation((ws, node, provider, frames) =>
        sendDurableDeliveryBatch(f.db, ws, node, provider, frames, async item => {
          if (registry.providerConnectionId(ws, node, provider) !== connection) return false;
          const written = await actualWrite(ws, node, provider, item.frame, item.projection);
          if (item.frame.delivery_id === first.delivery.id) { entered.resolve(); await release.promise; }
          return written;
        }));
      restoreOwner = () => owner.mockRestore();
      replay = delivery.deliverPendingToNode(f.db, registry, f.ws.workspaceId, f.nodeId);
      await vi.waitFor(() => {
        expect(entered.done).toBe(true);
        expect(f.socket.ofType('deliver').slice(baseline).map(frame => frame.delivery_id)).toEqual([first.delivery.id]);
      }, { timeout: 2000 });
      await f.db.update(deliveries).set({ expiresAt: new Date(0) }).where(eq(deliveries.id, middle.delivery.id));
      if (swept) {
        const sweep = await delivery.expireDueDeliveryBatch(f.db, f.ws.workspaceId);
        expect(sweep.expiredCount).toBe(1);
        expect(sweep.notices.map(notice => notice.delivery_id)).toEqual([middle.delivery.id]);
      }
      const expired = await f.row(middle.delivery.id);
      expect(expired.status).toBe(swept ? 'dead_lettered' : originalStatus);
      if (swept) expect(expired).toMatchObject({ error: 'delivery TTL expired', retryable: false });
      release.resolve();
      expect(await replay).toBe(2);
      expect(f.socket.ofType('deliver').slice(baseline).map(frame => frame.delivery_id)).toEqual([first.delivery.id, last.delivery.id]);
      expect(await f.row(middle.delivery.id)).toEqual(expired); // no invented write, mark, failure or ACK
      expect(await f.cursor()).toBe(0);
      expect(await f.db.select().from(readReceipts).where(and(eq(readReceipts.agentId, f.bob.agent_id), eq(readReceipts.messageId, middle.id)))).toEqual([]);
      restoreOwner(); restoreOwner = undefined;
      const frame = f.socket.ofType('deliver').find(value => value.delivery_id === middle.delivery.id) as unknown as DurableDeliveryFrame['frame'];
      const tail = f.socket.ofType('deliver').find(value => value.delivery_id === last.delivery.id) as unknown as DurableDeliveryFrame['frame'];
      for (const recorded of [false, true]) {
        const route = recorded ? { route: 'recorded' as const } : {};
        expect(await registry.sendDurableDeliveryBatchToProvider(f.ws.workspaceId, f.nodeId, f.provider,
          [{ frame, ...route }, { frame: tail, ...route }]))
          .toMatchObject({ sent: [], delivered: [], replied: [], interrupted: true });
        expect(await registry.sendDurableDeliveryBatchToProvider(f.ws.workspaceId, f.nodeId, f.provider,
          [{ frame, ...route, replay: true }, { frame: tail, ...route, replay: true }]))
          .toMatchObject({ sent: [last.delivery.id], delivered: [], replied: [], interrupted: false });
      }
      expect(f.socket.ofType('deliver').slice(baseline).map(value => value.delivery_id))
        .toEqual([first.delivery.id, last.delivery.id, last.delivery.id, last.delivery.id]);
      expect(await f.row(middle.delivery.id)).toEqual(expired);
    } finally {
      release.resolve(); await Promise.allSettled([replay].filter(work => work !== undefined));
      restoreOwner?.(); await f.stack.close();
    }
  });

  it('keeps bare ACKs closed without current-provider identity while preserving named ACKs and a verified current-owner positive', async () => {
    const f = await fixture();
    try {
      const first = await f.send('missing owner identity first');
      const second = await f.send('missing owner identity second');
      await f.stack.settle();
      expect(f.socket.ofType('deliver')).toHaveLength(2);
      const registry = new Proxy(f.stack.runtime.realtime, {
        get(target, key) {
          if (key === 'providerConnectionId') return undefined;
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const receive = (body: object) => handleNodeControlMessage({ db: f.db, registry,
        workspaceId: f.ws.workspaceId, nodeId: f.nodeId, socket: f.socket,
        connectionId: f.handle.connectionId, raw: JSON.stringify(body) });
      await receive({ v: 1, type: 'delivery.ack', agent: 'bob', up_to_seq: 2 });
      expect((await f.row(first.delivery.id)).status).toBe('delivered');
      expect((await f.row(second.delivery.id)).status).toBe('delivered');
      expect(await f.cursor()).toBe(0);
      expect(await f.db.select().from(readReceipts).where(eq(readReceipts.agentId, f.bob.agent_id))).toEqual([]);
      await receive({ v: 1, type: 'delivery.ack', agent: 'bob', delivery_id: first.delivery.id });
      expect((await f.row(first.delivery.id)).status).toBe('acked');
      expect((await f.row(second.delivery.id)).status).toBe('delivered');
      expect(await f.cursor()).toBe(0);
      await f.handle.handleMessage(JSON.stringify({ v: 1, type: 'delivery.ack', agent: 'bob', up_to_seq: 2 }));
      expect((await f.row(second.delivery.id)).status).toBe('acked');
      expect(await f.cursor()).toBe(2);
    } finally { await f.stack.close(); }
  });

});
