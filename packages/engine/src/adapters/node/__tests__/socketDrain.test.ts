import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import type { EngineDb } from '../../../ports/database.js';
import { drainDeliveries } from '../deliveryDrain.js';
import { bindSocketClose, disconnectSockets } from '../socketDrain.js';

afterEach(() => { vi.useRealTimers(); });

it.each([
  ['pg', true], ['pg', false], ['sqlite', true], ['sqlite', false],
] as const)('drains %s offline writes including previously closing sockets (early=%s)', async (engineDialect, early) => {
  vi.useFakeTimers();
  const db = { engineDialect } as EngineDb;
  const socket = Object.assign(new EventEmitter(), { close: vi.fn(), terminate: vi.fn() });
  const ws = socket as unknown as WebSocket;
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const cleanup = vi.fn(() => pending);
  bindSocketClose(db, ws, cleanup);
  if (early) socket.emit('close');
  disconnectSockets(early ? [] : [ws]);
  const done = vi.fn();
  const drain = drainDeliveries(db, 5000).then(done);
  if (!early) {
    expect(socket.close).toHaveBeenCalledWith(1012, 'server restarting');
    socket.emit('close');
  }
  await vi.advanceTimersByTimeAsync(1100);
  expect(socket.terminate).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(done).not.toHaveBeenCalled();
  finish();
  await drain;
  expect(done).toHaveBeenCalledOnce();
});

it('terminates an unresponsive peer within the drain budget', async () => {
  vi.useFakeTimers();
  const socket = Object.assign(new EventEmitter(), { close: vi.fn(), terminate: vi.fn() });
  disconnectSockets([socket as unknown as WebSocket]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(socket.terminate).toHaveBeenCalledOnce();
});
