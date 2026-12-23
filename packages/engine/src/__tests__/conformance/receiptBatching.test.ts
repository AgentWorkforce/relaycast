import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendAndPublishWorkspaceEventBatch, drainReceiptAppends, listWorkspaceEvents } from '../../engine/workspaceEvents.js';
import { requireTransactionCapability, type EngineDb } from '../../ports/database.js';
import { conformancePgDb } from './pgMode.js';

const db = conformancePgDb();
const receipt = (n: number, workspaceId = 'hot') => ({
  workspaceId,
  input: { type: 'delivery.acked', payload: { delivery_id: String(n) } },
  observerMessage: { agent_id: 'sender-' + n, created_at: null },
});

describe.skipIf(!db)('PostgreSQL sender receipt batching', () => {
  afterEach(() => vi.restoreAllMocks());

  it('uses three transactions for 55 concurrent ACKs and keeps each publisher and filter private', async () => {
    const handle = requireTransactionCapability(db!);
    const transactions = vi.spyOn(handle, 'withTransaction');
    const calls = Array.from({ length: 55 }, (_, i) => ({
      item: receipt(i),
      realtime: { publishToWorkspaceStream: vi.fn().mockResolvedValue(undefined) },
    }));
    const order: number[] = [];
    await Promise.all(calls.map(({ item, realtime }, i) =>
      appendAndPublishWorkspaceEventBatch({ db: handle, realtime }, [item]).then(() => order.push(i))));
    expect(transactions).toHaveBeenCalledTimes(3);
    expect(order).toEqual(calls.map((_, i) => i));
    calls.forEach(({ item, realtime }, i) => {
      expect(realtime.publishToWorkspaceStream).toHaveBeenCalledExactlyOnceWith({
        workspaceId: 'hot', event: { ...item.input.payload, seq: i + 1 }, observerMessage: item.observerMessage,
      });
    });
    const log = await listWorkspaceEvents(handle, 'hot');
    expect(log.events.map(({ seq, payload }) => [seq, payload])).toEqual(
      calls.map(({ item }, i) => [i + 1, item.input.payload]),
    );
  });

  it('preserves the sequence around multi-receipt calls and leaves unrelated appends alone', async () => {
    const handle = requireTransactionCapability(db!);
    const transactions = vi.spyOn(handle, 'withTransaction');
    const realtime = { publishToWorkspaceStream: vi.fn().mockResolvedValue(undefined) };
    const publish = (items: ReturnType<typeof receipt>[]) =>
      appendAndPublishWorkspaceEventBatch({ db: handle, realtime }, items);
    const batch = Array.from({ length: 25 }, (_, i) => receipt(i + 1));
    const delivered = receipt(26);
    delivered.input.type = 'delivery.delivered';
    const replied = receipt(27);
    replied.input.type = 'delivery.replied';
    await Promise.all([publish([receipt(0)]), publish(batch), publish([delivered]), publish([replied])]);
    expect(transactions).toHaveBeenCalledTimes(4);
    const log = await listWorkspaceEvents(handle, 'hot');
    expect(log.events.map(e => e.payload.delivery_id)).toEqual(Array.from({ length: 28 }, (_, i) => String(i)));
    expect(log.events.slice(-2).map(e => e.type)).toEqual(['delivery.delivered', 'delivery.replied']);
    const other = receipt(28);
    other.input.type = 'delivery.failed';
    await Promise.all([publish([other]), publish([other])]);
    expect(transactions).toHaveBeenCalledTimes(6);
  });

  it('lets other handles and workspaces proceed during an in-flight append', async () => {
    const handle = requireTransactionCapability(db!);
    const other: EngineDb = Object.create(handle);
    const realtime = { publishToWorkspaceStream: vi.fn().mockResolvedValue(undefined) };
    const publish = (db: EngineDb, i: number, workspaceId = 'hot') =>
      appendAndPublishWorkspaceEventBatch({ db, realtime }, [receipt(i, workspaceId)]);
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const real = handle.withTransaction;
    const transactions = vi.spyOn(handle, 'withTransaction').mockImplementationOnce(async (fn) => {
      await paused;
      return real(fn);
    });
    const first = publish(handle, 1);
    await Promise.resolve();
    const waiting = [publish(handle, 2), publish(handle, 3)];
    try {
      await Promise.all([publish(handle, 4, 'cold'), publish(other, 5)]);
      expect(transactions).toHaveBeenCalledTimes(3);
      expect(realtime.publishToWorkspaceStream).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await Promise.all([first, ...waiting]);
    }
    expect(transactions).toHaveBeenCalledTimes(4);
    expect((await listWorkspaceEvents(handle, 'hot')).events.map(e => e.payload.delivery_id)).toEqual(['5', '1', '2', '3']);
  });

  it('isolates bad payloads and publication failures, publishes unstamped on DB failure and resumes', async () => {
    const handle = requireTransactionCapability(db!);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(handle, 'withTransaction').mockRejectedValueOnce(new Error('forced failure'));
    const bad = { ...receipt(2), input: { type: 'delivery.acked', payload: { bad: 1n } } };
    const publishToWorkspaceStream = vi.fn().mockRejectedValueOnce(new Error('sink failure')).mockResolvedValue(undefined);
    const deps = { db: handle, realtime: { publishToWorkspaceStream } };
    const errA = vi.fn();
    const errB = vi.fn();
    await Promise.all([
      appendAndPublishWorkspaceEventBatch(deps, [receipt(1)], errA),
      expect(appendAndPublishWorkspaceEventBatch(deps, [bad])).rejects.toThrow(),
      appendAndPublishWorkspaceEventBatch(deps, [receipt(3)], errB),
    ]);
    expect(errA).toHaveBeenCalledOnce();
    expect(errB).not.toHaveBeenCalled();
    expect(publishToWorkspaceStream.mock.calls.map(([e]) => e.event)).toEqual([receipt(1).input.payload, receipt(3).input.payload]);
    await appendAndPublishWorkspaceEventBatch(deps, [receipt(4)]);
    expect(publishToWorkspaceStream.mock.lastCall?.[0].event).toEqual({ delivery_id: '4', seq: 1 });
  });

  it('bounds waiting work per workspace, drains accepted writes and bypasses a closing queue', async () => {
    const handle = requireTransactionCapability(db!);
    const isolated: EngineDb = Object.create(handle);
    const realtime = { publishToWorkspaceStream: vi.fn().mockResolvedValue(undefined) };
    const publish = (n: number) => appendAndPublishWorkspaceEventBatch({ db: isolated, realtime }, [receipt(n)]);
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const real = handle.withTransaction;
    vi.spyOn(handle, 'withTransaction').mockImplementationOnce(async fn => {
      await paused;
      return real(fn);
    });
    const first = publish(0);
    await Promise.resolve();
    const waiting = Array.from({ length: 383 }, (_, i) => publish(i + 1));
    let drained = false;
    try {
      await publish(384);
      expect(realtime.publishToWorkspaceStream).toHaveBeenCalledOnce();
      const drain = drainReceiptAppends(isolated).then(() => { drained = true; });
      await publish(385);
      expect(realtime.publishToWorkspaceStream).toHaveBeenCalledTimes(2);
      expect(drained).toBe(false);
      release();
      await drain;
      expect((await listWorkspaceEvents(isolated, 'hot')).latestSeq).toBe(386);
    } finally {
      release();
      await Promise.all([first, ...waiting]);
    }
    expect(realtime.publishToWorkspaceStream).toHaveBeenCalledTimes(386);
  });

  it('drains every chunk of a direct oversized receipt append before pool closure', async () => {
    const handle = requireTransactionCapability(db!);
    const isolated: EngineDb = Object.create(handle);
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const real = handle.withTransaction;
    const transactions = vi.spyOn(handle, 'withTransaction').mockImplementationOnce(async fn => {
      await paused;
      return real(fn);
    });
    const write = appendAndPublishWorkspaceEventBatch({
      db: isolated, realtime: { publishToWorkspaceStream: vi.fn().mockResolvedValue(undefined) },
    }, Array.from({ length: 385 }, (_, i) => receipt(i)));
    let drained = false;
    const drain = drainReceiptAppends(isolated).then(() => { drained = true; });
    try {
      await Promise.resolve();
      expect(drained).toBe(false);
    } finally {
      release();
      await drain;
      await write;
    }
    expect(transactions).toHaveBeenCalledTimes(17);
    expect((await listWorkspaceEvents(isolated, 'hot')).latestSeq).toBe(385);
  });

  it('bounds shutdown when a receipt append stalls', async () => {
    const handle = requireTransactionCapability(db!);
    const isolated: EngineDb = Object.create(handle);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const real = handle.withTransaction;
    vi.spyOn(handle, 'withTransaction').mockImplementationOnce(async fn => {
      await paused;
      return real(fn);
    });
    const write = appendAndPublishWorkspaceEventBatch({
      db: isolated, realtime: { publishToWorkspaceStream: vi.fn().mockResolvedValue(undefined) },
    }, [receipt(0)]);
    try {
      await drainReceiptAppends(isolated, 5);
      expect(warn).toHaveBeenCalledWith('[workspace.events] receipt drain timed out', { pending: 1 });
    } finally {
      release();
      await write;
    }
  });

  it('keeps transaction-scoped appends inside the caller rollback', async () => {
    const handle = requireTransactionCapability(db!);
    const realtime = { publishToWorkspaceStream: vi.fn().mockResolvedValue(undefined) };
    await expect(handle.withTransaction(async tx => {
      await appendAndPublishWorkspaceEventBatch({ db: tx, realtime }, [receipt(1)]);
      expect((await listWorkspaceEvents(tx, 'hot')).latestSeq).toBe(1);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect((await listWorkspaceEvents(handle, 'hot')).latestSeq).toBe(0);
  });
});
