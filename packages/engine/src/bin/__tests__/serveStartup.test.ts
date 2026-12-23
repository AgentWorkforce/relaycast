/**
 * Spawn the real CLI with tsx to exercise host selection, startup reporting,
 * and refusal of invalid host or PostgreSQL settings before opening SQLite.
 */
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SERVE = fileURLToPath(new URL('../serve.ts', import.meta.url));
const ENGINE_DIR = fileURLToPath(new URL('../../../', import.meta.url));
const FAKE_PASSWORD = 'fake-pw-not-a-secret';
const FAKE_URL = `postgres://u:${FAKE_PASSWORD}@127.0.0.1:1/app`;

/** The parent's environment without any RELAYCAST_* or PORT variable. */
function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith('RELAYCAST_') && name !== 'PORT' && name !== 'NODE_EXTRA_CA_CERTS') env[name] = value;
  }
  return { ...env, ...extra };
}

/** A loopback port nothing listens on: bind port 0, read it, close. */
async function freePort(host = '127.0.0.1'): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === 'string') throw new Error('no TCP address');
  return address.port;
}

/** Resolve 'connected' or the connect error code for the given loopback address. */
function tryConnect(port: number, host = '127.0.0.1'): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    socket.setTimeout(2_000);
    socket.once('connect', () => {
      socket.destroy();
      resolve('connected');
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve('timeout');
    });
    socket.once('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? 'error'));
  });
}

interface Child {
  stdout: () => string;
  stderr: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  kill: (signal: NodeJS.Signals) => boolean;
  isRunning: () => boolean;
}

function startServe(args: string[], env: NodeJS.ProcessEnv, preload?: string): Child {
  const child = spawn(process.execPath, ['--import', 'tsx', ...(preload ? ['--require', preload] : []), SERVE, ...args], {
    cwd: ENGINE_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  let running = true;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      running = false;
      resolve({ code, signal });
    });
  });
  return {
    stdout: () => stdout,
    stderr: () => stderr,
    exited,
    kill: (signal) => child.kill(signal),
    isRunning: () => running,
  };
}

async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms: ${what}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** SIGTERM, then SIGKILL if the child has not exited in 10s; resolves when it has. */
async function stop(child: Child) {
  if (!child.isRunning()) return child.exited;
  child.kill('SIGTERM');
  try {
    return await within(child.exited, 10_000, 'SIGTERM shutdown');
  } catch {
    child.kill('SIGKILL');
    return within(child.exited, 10_000, 'SIGKILL');
  }
}

describe('relaycast-engine serve startup (spawned process)', { timeout: 90_000 }, () => {
  let dir: string;
  let secretDir: string;
  const children: Child[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'serve-startup-'));
    secretDir = mkdtempSync(join(tmpdir(), 'serve-startup-secret-'));
  });

  afterEach(async () => {
    await Promise.all(children.splice(0).map((child) => stop(child).catch(() => {})));
    rmSync(dir, { recursive: true, force: true });
    rmSync(secretDir, { recursive: true, force: true });
  });

  async function expectRefused(env: NodeJS.ProcessEnv, variable: string, args: string[] = []) {
    const port = await freePort();
    const db = join(dir, 'refused.db');
    const child = startServe(['--db', db, '--port', String(port), ...args], env);
    children.push(child);
    // Watch the whole lifetime: the SQLite file must never appear and the port
    // must never accept, not only after exit (stop watching on a violation).
    const seen: string[] = [];
    const deadline = Date.now() + 60_000;
    while (child.isRunning() && seen.length === 0 && Date.now() < deadline) {
      if (existsSync(db)) seen.push('database file created');
      if ((await tryConnect(port)) === 'connected') seen.push('port accepted a connection');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(seen).toEqual([]);
    const { code, signal } = await within(child.exited, 10_000, 'refused server exit');
    const output = child.stdout() + child.stderr();

    expect(signal).toBeNull();
    expect(code).toBe(64);
    expect(child.stderr()).toContain(variable);
    expect(output).not.toContain(FAKE_PASSWORD);
    expect(output).not.toContain(FAKE_URL);
    // Refused before SQLite was opened: no database file, journal or tmp files.
    for (const file of [db, `${db}-wal`, `${db}-shm`, `${db}-journal`]) expect(existsSync(file)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    // ... and before listening: nothing accepts on the chosen port.
    expect(await tryConnect(port)).toBe('ECONNREFUSED');
  }

  it('exits 64 with RELAYCAST_DATABASE_URL set, before creating the SQLite file or listening', async () => {
    await expectRefused(cleanEnv({ RELAYCAST_DATABASE_URL: FAKE_URL }), 'RELAYCAST_DATABASE_CA_FILE');
  });

  it('exits 64 with RELAYCAST_DATABASE_URL_FILE set, without echoing the file', async () => {
    const urlFile = join(secretDir, 'database-url');
    writeFileSync(urlFile, `${FAKE_URL}\n`, { mode: 0o600 });
    await expectRefused(cleanEnv({ RELAYCAST_DATABASE_URL_FILE: urlFile }), 'RELAYCAST_DATABASE_CA_FILE');
  });

  it.each([
    ['missing', ['--host']],
    ['option instead of a value', ['--host', '--base-url', 'https://example.com']],
    ['blank', ['--host', '   ']],
    ['numeric shorthand', ['--host', '0']],
    ['duplicate', ['--host', '127.0.0.1', '--host', '0.0.0.0']],
    ['empty assignment', ['--host=']],
    ['URL instead of a hostname', ['--host', 'http://localhost']],
  ] as const)('rejects a %s host even with an environment default', async (_, args) => {
    await expectRefused(cleanEnv({ RELAYCAST_HOST: '127.0.0.1' }), '--host', [...args]);
  });

  it('rejects a blank host from the environment', async () => {
    await expectRefused(cleanEnv({ RELAYCAST_HOST: ' ' }), 'RELAYCAST_HOST');
  });

  it.each([
    ['listen', 'localhost', 'SIGTERM'],
    ['URL lookup', '127.0.0.1', 'SIGINT'],
  ] as const)('honors a shutdown signal during %s without announcing readiness', async (_, host, signal) => {
    // Delay only the child process's lookup. Deliver the signal after the CLI
    // has yielded, then let DNS finish to catch a late bind or startup banner.
    const preload = join(dir, 'delayed-dns.cjs');
    writeFileSync(preload, `
      const dns = require('node:dns');
      const interrupt = () => setImmediate(() => {
        if (process.platform === 'win32') process.emit('${signal}');
        else process.kill(process.pid, '${signal}');
      });
      const lookup = dns.lookup;
      dns.lookup = (name, ...args) => {
        if (name !== 'localhost') return lookup(name, ...args);
        interrupt();
        setTimeout(() => lookup('127.0.0.1', ...args), 100);
      };
      dns.promises.lookup = async () => {
        interrupt();
        await new Promise(resolve => setTimeout(resolve, 100));
        return [{ address: '127.0.0.1', family: 4 }];
      };
      require('node:module').syncBuiltinESMExports();
    `);
    const port = await freePort();
    const child = startServe(['--db', ':memory:', '--host', host, '--port', String(port)], cleanEnv(), preload);
    children.push(child);
    const exit = await within(child.exited, 15_000, 'shutdown during startup');
    expect(exit, child.stderr()).toEqual({ code: 0, signal: null });
    expect(child.stdout()).toContain('Shutting down');
    expect(child.stdout()).not.toContain('listening on');
    expect(await tryConnect(port)).toBe('ECONNREFUSED');
  });

  // Windows child.kill() terminates the process without delivering a POSIX signal.
  it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM'] as const)(
    'lets a second %s force exit while shutdown is stalled',
    async (signal) => {
      const preload = join(dir, 'stalled-close.cjs');
      writeFileSync(preload, `
        // Leave the listener open and its close callback pending.
        require('node:http').Server.prototype.close = function () {
          process.stdout.write('close pending\\n');
          return this;
        };
      `);
      const port = await freePort();
      const child = startServe(['--db', ':memory:', '--host', '127.0.0.1', '--port', String(port)], cleanEnv(), preload);
      children.push(child);
      await expect.poll(child.stdout, { timeout: 15_000 }).toContain('curl -XPOST');
      child.kill(signal);
      await expect.poll(child.stdout, { timeout: 5_000 }).toContain('close pending');
      child.kill(signal);
      const exit = await within(child.exited, 5_000, 'second signal');
      expect(exit, child.stderr()).toEqual({ code: null, signal });
    },
  );

  it('reports a bind error without claiming to be listening', async () => {
    const busy = createServer().listen(0, '127.0.0.1');
    await once(busy, 'listening');
    try {
      const address = busy.address();
      if (!address || typeof address === 'string') throw new Error('no TCP address');
      const child = startServe(['--db', ':memory:', '--port', String(address.port), '--host', '127.0.0.1'], cleanEnv());
      children.push(child);
      expect((await within(child.exited, 60_000, 'busy port')).code).toBe(1);
      expect(child.stderr()).toContain('EADDRINUSE');
      expect(child.stdout()).not.toContain('listening');
    } finally {
      await new Promise<void>((resolve) => busy.close(() => resolve()));
    }
  });

  it.for([
    { source: 'loopback alias', args: ['--host', '127.0.0.2'], env: {}, host: '127.0.0.2' },
    { source: 'default', args: [], env: {}, host: undefined },
    { source: 'environment', args: [], env: { RELAYCAST_HOST: ' 127.0.0.1 ' }, host: '127.0.0.1' },
    {
      source: 'flag over environment',
      args: ['--host', '127.0.0.1', '--base-url', 'https://example.com'],
      env: { RELAYCAST_HOST: '0.0.0.0' },
      host: '127.0.0.1',
    },
    { source: 'explicit wildcard', args: ['--host', '0.0.0.0'], env: {}, host: '0.0.0.0' },
  ])('serves from SQLite with the $source bind address', async ({ args, env, host }, ctx) => {
    const concrete = host && host !== '0.0.0.0';
    const target = concrete ? host : '127.0.0.1';
    let port: number;
    try {
      port = await freePort(target);
    } catch (err) {
      if (target === '127.0.0.2' && (err as NodeJS.ErrnoException).code === 'EADDRNOTAVAIL') {
        return ctx.skip('Loopback alias is not configured on this system');
      }
      throw err;
    }
    const db = join(dir, 'control.db');
    const child = startServe(['--db', db, '--port', String(port), ...args], cleanEnv(env));
    children.push(child);

    const deadline = Date.now() + 60_000;
    let health: number | undefined;
    while (Date.now() < deadline && child.isRunning()) {
      if (child.stdout().includes('curl -XPOST') && (await tryConnect(port, target)) === 'connected') {
        health = (await fetch(`http://${target}:${port}/health`)).status;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(child.isRunning(), `server exited early: ${child.stderr()}`).toBe(true);
    expect(health).toBe(200);
    expect(existsSync(db)).toBe(true);
    if (host) expect(child.stdout()).toContain(`listening on http://${host}:${port}`);
    const publicUrl = args.includes('--base-url') ? 'https://example.com' : `http://localhost:${port}`;
    expect(child.stdout()).toContain(`Public URL: ${publicUrl}`);
    const workspaceUrl = concrete && !args.includes('--base-url') ? `http://${host}:${port}` : publicUrl;
    expect(child.stdout()).toContain(`curl -XPOST ${workspaceUrl}/v1/workspaces`);

    const exit = await stop(child);
    expect(exit.code !== null || exit.signal !== null).toBe(true);
    const local = await lookup('localhost', { all: true }).catch(() => []);
    const warn = host && !args.includes('--base-url') && (host === '0.0.0.0' || !local.some(({ address }) => address === host));
    expect(child.stderr().includes('Set --base-url')).toBe(Boolean(warn));
    expect(await tryConnect(port, target)).toBe('ECONNREFUSED');
  });
});
