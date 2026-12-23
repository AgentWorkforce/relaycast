import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { startPostgresServer, startServer, type RunningServer } from '../entrypoints/node.js';

/**
 * `StartServerOptions.hostname` (the CLI's `--host` / `RELAYCAST_HOST`) binds
 * one interface; leaving it unset keeps listening on every interface.
 */
describe('node server bind address', () => {
  let running: RunningServer | null = null;

  afterEach(async () => {
    await running?.stop();
    running = null;
  });

  const listening = async (server: RunningServer['server']): Promise<AddressInfo> => {
    if (!server.listening) await once(server, 'listening');
    return server.address() as AddressInfo;
  };

  it('binds only the given hostname', async () => {
    running = startServer({ dbPath: ':memory:', port: 0, hostname: '127.0.0.1', migrate: true, config: { environment: 'test' } });
    const addr = await listening(running.server);
    expect(addr.address).toBe('127.0.0.1');
    const res = await fetch(`http://127.0.0.1:${addr.port}/health`);
    expect(res.status).toBe(200);
  });

  it('listens on every interface without a hostname', async () => {
    running = startServer({ dbPath: ':memory:', port: 0, migrate: true, config: { environment: 'test' } });
    const addr = await listening(running.server);
    expect(['::', '0.0.0.0']).toContain(addr.address);
    const res = await fetch(`http://127.0.0.1:${addr.port}/health`);
    expect(res.status).toBe(200);
  });

  it('rejects blank hostnames before opening either database', async () => {
    const options = { port: 0, hostname: '   ' };
    expect(() => startServer({ ...options, dbPath: ':memory:' })).toThrow(/hostname/);
    await expect(startPostgresServer({ ...options, env: {} })).rejects.toThrow(/hostname/);
  });

  it('closes the runtime on a failed bind even when the caller handles the error', async () => {
    const options = { dbPath: ':memory:', hostname: '127.0.0.1', config: { environment: 'test' } };
    running = startServer({ ...options, port: 0 });
    const { port } = await listening(running.server);
    const failed = startServer({ ...options, port });
    const close = vi.spyOn(failed.runtime, 'close');
    try {
      await expect(once(failed.server, 'listening')).rejects.toMatchObject({ code: 'EADDRINUSE' });
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await failed.stop();
    }
    expect(close).toHaveBeenCalledOnce();
  });
});
