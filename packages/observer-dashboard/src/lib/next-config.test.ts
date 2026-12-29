import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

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
  it('sets static baseline security headers on / and /(.*) without baking CSP at build time', async () => {
    const headers = await loadHeaders();
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
    expect(headers['Content-Security-Policy']).toBeUndefined();
  });
});
