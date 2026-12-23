import { describe, expect, it } from 'vitest';
import { serveUrls } from '../serveUrls.js';

describe('server startup URLs', () => {
  // Inject the addresses instead of requiring a loopback alias on the test machine.
  const alias = { address: '127.0.0.2', family: 'IPv4', port: 8787 };
  const options = { hostname: alias.address };

  it('uses the bound alias for curl and warns if localhost resolves elsewhere', async () => {
    const urls = await serveUrls(alias, options, async () => ['::1', '127.0.0.1']);
    expect(urls.workspace).toBe('http://127.0.0.2:8787');
    expect(urls.warning).toContain('Signed file URLs default to localhost');
  });

  it('does not warn if localhost includes the alias', async () => {
    const urls = await serveUrls(alias, options, async () => ['127.0.0.1', '127.0.0.2']);
    expect(urls.warning).toBeUndefined();
  });

  it('keeps a concrete IPv6 example usable if local resolution fails', async () => {
    const urls = await serveUrls({ address: '::1', family: 'IPv6', port: 8787 }, { hostname: '::1' }, async () => {
      throw new Error('lookup failed');
    });
    expect(urls.workspace).toBe('http://[::1]:8787');
    expect(urls.warning).toContain('localhost');
  });

  it('uses an explicit public origin for the example without a localhost warning', async () => {
    const urls = await serveUrls(alias, { ...options, baseUrl: 'https://relay.example.org' });
    expect(urls.workspace).toBe('https://relay.example.org');
    expect(urls.warning).toBeUndefined();
  });
});
