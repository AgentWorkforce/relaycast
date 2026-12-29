import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildContentSecurityPolicy } from './csp';
import { middleware } from '../middleware';

describe('observer-dashboard runtime CSP', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.RELAY_SERVER_URL;
  });

  it('builds a production CSP without unsafe-eval', () => {
    vi.stubEnv('NODE_ENV', 'production');
    delete process.env.RELAY_SERVER_URL;

    const csp = buildContentSecurityPolicy();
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

  it('includes RELAY_SERVER_URL and its WebSocket origin dynamically at request time', () => {
    vi.stubEnv('NODE_ENV', 'production');
    process.env.RELAY_SERVER_URL = 'http://localhost:8787';

    const first = middleware().headers.get('Content-Security-Policy')!;
    expect(first).toContain('http://localhost:8787');
    expect(first).toContain('ws://localhost:8787');
    expect(first).not.toContain("'unsafe-eval'");

    // Changing env between requests updates the emitted CSP immediately.
    process.env.RELAY_SERVER_URL = 'https://relay.internal:9443';
    const second = middleware().headers.get('Content-Security-Policy')!;
    expect(second).toContain('https://relay.internal:9443');
    expect(second).toContain('wss://relay.internal:9443');
    expect(second).not.toContain('http://localhost:8787');
  });

  it('ignores malformed RELAY_SERVER_URL values without throwing', () => {
    vi.stubEnv('NODE_ENV', 'production');
    process.env.RELAY_SERVER_URL = 'not-a-valid-url';

    const csp = middleware().headers.get('Content-Security-Policy')!;
    expect(csp).toContain("connect-src 'self' https: wss:");
  });

  it('includes development script eval and localhost origins only in development', () => {
    vi.stubEnv('NODE_ENV', 'development');
    delete process.env.RELAY_SERVER_URL;

    const csp = middleware().headers.get('Content-Security-Policy')!;
    expect(csp).toContain("'unsafe-eval'");
    expect(csp).toContain('http://localhost:*');
    expect(csp).toContain('ws://localhost:*');
  });
});
