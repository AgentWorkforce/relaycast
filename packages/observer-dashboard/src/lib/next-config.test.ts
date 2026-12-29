import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const nextConfigPath = path.resolve(__dirname, '../../next.config.js');

async function loadHeaders() {
  delete require.cache[nextConfigPath];
  const nextConfig = require(nextConfigPath) as {
    headers: () => Promise<Array<{ source: string; headers: Array<{ key: string; value: string }> }>>;
  };
  const entries = await nextConfig.headers();
  const root = entries.find((entry) => entry.source === '/');
  const wildcard = entries.find((entry) => entry.source === '/(.*)');
  expect(root).toBeDefined();
  expect(wildcard).toBeDefined();
  expect(root!.headers).toEqual(wildcard!.headers);
  return Object.fromEntries(wildcard!.headers.map((header) => [header.key, header.value]));
}

describe('observer-dashboard next.config.js security headers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.RELAY_SERVER_URL;
  });

  it('sets baseline security headers and a production CSP on /(.*)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    delete process.env.RELAY_SERVER_URL;

    const headers = await loadHeaders();
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['Referrer-Policy']).toBe('strict-origin-when-cross-origin');

    const csp = headers['Content-Security-Policy']!;
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline' https://fonts.googleapis.com");
    expect(csp).toContain("font-src 'self' data: https://fonts.gstatic.com");
    expect(csp).toContain("img-src 'self' data: https:");
    expect(csp).toContain("connect-src 'self' https: wss:");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
  });

  it('adds RELAY_SERVER_URL and its WebSocket origin to connect-src', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    process.env.RELAY_SERVER_URL = 'http://relay.internal:8787';

    const headers = await loadHeaders();
    const csp = headers['Content-Security-Policy']!;
    expect(csp).toContain('http://relay.internal:8787');
    expect(csp).toContain('ws://relay.internal:8787');
  });

  it('includes development script eval and localhost origins only in development', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    delete process.env.RELAY_SERVER_URL;

    const headers = await loadHeaders();
    const csp = headers['Content-Security-Policy']!;
    expect(csp).toContain("'unsafe-eval'");
    expect(csp).toContain('http://localhost:*');
    expect(csp).toContain('ws://localhost:*');
  });
});
