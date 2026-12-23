import { InProcessRealtime } from '../realtime.js';
import { describe, expect, it, vi } from 'vitest';
import { deliveriesClosing, drainDeliveries, trackDelivery } from '../deliveryDrain.js';
import type { EngineDb } from '../../../ports/database.js';
import { workspaceBatch } from '../../../engine/pgWorkspaceBatch.js';

const handle = () => ({ engineDialect: 'pg' }) as EngineDb;

describe('PostgreSQL delivery groups', () => {
  it('splits by workspace, handle, duplicate identity and page limit', async () => {
    const db = handle();
    const other = handle();
    const apply = vi.fn(async (_db: EngineDb, _workspace: string, values: string[]) =>
      new Map(values.map(value => [value[0]!, value])));
    const group = workspaceBatch(2, 2, apply);
    const actual = await Promise.all([
      group(db, 'a', 'x', 'x1'), group(db, 'a', 'y', 'y1'),
      group(db, 'a', 'z', 'z1'), group(db, 'a', 'z', 'z2'),
      group(other, 'a', 'w', 'w1'), group(db, 'b', 'v', 'v1'),
    ]);
    expect(actual).toEqual(['x1', 'y1', 'z1', 'z2', 'w1', 'v1']);
    expect(apply.mock.calls.map(c => c[2])).toEqual([['x1', 'y1'], ['z1'], ['z2'], ['w1'], ['v1']]);
  });

  it('keeps peer query parameters out of public errors without retrying the transaction', async () => {
    const db = handle();
    const original = new Error('query failed params: agent_alice, agent_bob');
    const apply = vi.fn(async (): Promise<Map<string, string>> => { throw original; });
    const group = workspaceBatch(24, 2, apply);
    const errors = await Promise.all(['alice', 'bob'].map(name =>
      group(db, 'one', name, name).catch((error: Error) => error)));
    expect(apply).toHaveBeenCalledTimes(1);
    for (const error of errors) {
      expect(error).toMatchObject({ message: 'Grouped delivery operation failed', cause: original });
    }
    await expect(group(db, 'one', 'bob', 'bob')).rejects.toBe(original);
  });

  it('closes late frames and interrupts sends after draining an idle handle', async () => {
    const db = handle();
    const registry = new InProcessRealtime(db);
    const socket = { send: vi.fn(), close: vi.fn() };
    const owner = registry.attachNodeSocket('a', 'node', socket, { earlyDrain: false });
    await drainDeliveries(db, 100);
    await owner.handleMessage('{}');
    expect(socket.close).toHaveBeenCalledWith(1012, 'server restarting');
    expect(socket.send).not.toHaveBeenCalled();
    expect(await registry.sendDurableDeliveryBatchToProvider('a', 'node', 'default', []))
      .toEqual({ sent: [], delivered: [], replied: [], interrupted: true });
  });

  it('does not write a delivery when shutdown starts during the ownership query', async () => {
    let resume!: (rows: { id: string }[]) => void;
    const rows = new Promise<{ id: string }[]>(resolve => { resume = resolve; });
    const query = {
      from: () => query, innerJoin: () => query, where: () => query, limit: vi.fn(() => rows),
    };
    const db = Object.assign(handle(), { select: () => query });
    const registry = new InProcessRealtime(db);
    const lookup = vi.spyOn(registry, 'providerConnectionId').mockReturnValue('still-attached');
    const batch = registry.sendDurableDeliveryBatchToProvider('w', 'node', 'default', [{
      frame: { type: 'deliver', agent: 'bob', agent_id: 'b', delivery_id: 'd', msg_id: 'm', seq: 1 },
    } as import('../../../ports/realtime.js').DurableDeliveryFrame]);
    await vi.waitFor(() => expect(query.limit).toHaveBeenCalledOnce());
    const drain = drainDeliveries(db, 1000);
    resume([{ id: 'd' }]);
    expect(await batch).toEqual({ sent: [], delivered: [], replied: [], interrupted: true });
    await drain;
    expect(lookup).not.toHaveBeenCalled();
  });

  it('drains socket work through delayed receipt publication, even on failure', async () => {
    const db = handle();
    const complete = vi.fn();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const group = workspaceBatch<string, string>(24, 2, async () => {
      await pending;
      return new Map();
    });
    const work = trackDelivery(db, group(db, 'one', 'agent', 'id').then(async () => {
      await Promise.resolve();
      throw new Error('sink failed');
    })).catch(() => undefined);
    const drained = drainDeliveries(db, 2000).then(complete);
    expect(deliveriesClosing(db)).toBe(true);
    expect(deliveriesClosing(handle())).toBe(false);
    await drainDeliveries(handle(), 10);
    expect(complete).not.toHaveBeenCalled();
    release();
    await Promise.all([work, drained]);
    expect(complete).toHaveBeenCalledTimes(1);
  });
});
