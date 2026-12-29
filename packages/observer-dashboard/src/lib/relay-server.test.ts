import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  orderByRemembered,
  observerBindingMatches,
  pickRememberedEngine,
  resolveRelayServerCandidatesFromHost,
  resolveRelayServerCandidatesFromRequest,
  selectEngineForKey,
} from './relay-server';

const originalRelayServerUrl = process.env.RELAY_SERVER_URL;

function mockFetch(...responses: Array<Response | Error>) {
  const fetchMock = vi.fn();
  for (const response of responses) {
    if (response instanceof Error) {
      fetchMock.mockRejectedValueOnce(response);
    } else {
      fetchMock.mockResolvedValueOnce(response);
    }
  }
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('relay server resolution', () => {
  beforeEach(() => {
    delete process.env.RELAY_SERVER_URL;
  });

  afterEach(() => {
    if (originalRelayServerUrl === undefined) {
      delete process.env.RELAY_SERVER_URL;
    } else {
      process.env.RELAY_SERVER_URL = originalRelayServerUrl;
    }
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('resolves the hosted engine for the production observer', () => {
    expect(resolveRelayServerCandidatesFromHost('observer.relaycast.dev')).toEqual([
      'https://cast.agentrelay.com',
    ]);
  });

  it('resolves the hosted engine for preview observers', () => {
    expect(resolveRelayServerCandidatesFromHost('pr23-observer.relaycast.dev')).toEqual([
      'https://cast.agentrelay.com',
    ]);
  });

  it('resolves the hosted engine for the staging observer', () => {
    expect(resolveRelayServerCandidatesFromHost('staging-observer.relaycast.dev')).toEqual([
      'https://cast.agentrelay.com',
    ]);
  });

  it('pins explicit server override to a single candidate', () => {
    process.env.RELAY_SERVER_URL = 'https://self-hosted.example.com/';

    expect(resolveRelayServerCandidatesFromHost('observer.relaycast.dev')).toEqual([
      'https://self-hosted.example.com/',
    ]);
  });

  it('fails closed outside development mode for loopback or missing host headers', () => {
    vi.stubEnv('NODE_ENV', 'production');

    for (const host of [
      undefined,
      '',
      'localhost',
      'localhost:3100',
      'sub.localhost:3000',
      '127.0.0.1',
      '127.0.0.1:3890',
      '::1',
      '[::1]:3100',
      '0.0.0.0:3000',
    ]) {
      expect(resolveRelayServerCandidatesFromHost(host)).toEqual([]);
    }

    // Untrusted loopback proxy headers are ignored when a valid hosted `host` is present.
    for (const headerName of ['x-relaycast-observer-host', 'x-forwarded-host']) {
      for (const value of ['localhost:3100', '127.0.0.1:3890', '::1', '[::1]:3100']) {
        const req = new Request('https://observer.relaycast.dev/observer/api/auth/login', {
          headers: {
            host: 'observer.relaycast.dev',
            [headerName]: value,
          },
        });
        expect(resolveRelayServerCandidatesFromRequest(req)).toEqual([
          'https://cast.agentrelay.com',
        ]);
      }
    }

    // Requests arriving directly from a loopback host without RELAY_SERVER_URL fail closed.
    for (const value of ['localhost:3100', '127.0.0.1:3890', '::1', '[::1]:3100']) {
      const req = new Request('http://localhost:3100/observer/api/auth/login', {
        headers: { host: value },
      });
      expect(resolveRelayServerCandidatesFromRequest(req)).toEqual([]);
    }
  });

  it('allows loopback resolution in development mode including IPv6', () => {
    vi.stubEnv('NODE_ENV', 'development');

    for (const host of [undefined, 'localhost:3100', '127.0.0.1:3890', '::1', '[::1]:3100']) {
      expect(resolveRelayServerCandidatesFromHost(host)).toEqual([
        'http://localhost:3890',
      ]);
    }
  });

  it('allows loopback resolution outside development only for explicitly allowed hosts', () => {
    vi.stubEnv('NODE_ENV', 'production');

    expect(
      resolveRelayServerCandidatesFromHost('[::1]:3100', { allowedHosts: ['::1'] })
    ).toEqual(['http://localhost:3890']);
    expect(
      resolveRelayServerCandidatesFromHost('127.0.0.1:3890', { allowedHosts: ['::1'] })
    ).toEqual([]);

    const req = new Request('http://localhost:3100/observer/api/auth/session', {
      headers: {
        'x-forwarded-host': '127.0.0.1:3890',
        host: 'localhost:3100',
      },
    });
    expect(
      resolveRelayServerCandidatesFromRequest(req, { allowedHosts: ['localhost'] })
    ).toEqual(['http://localhost:3890']);
    expect(
      resolveRelayServerCandidatesFromRequest(req, { allowedHosts: ['::1'] })
    ).toEqual([]);
  });

  it('only accepts remembered engines from the current host candidates', () => {
    const candidates = [
      'https://cast.agentrelay.com',
      'https://relay.example.com',
    ];

    expect(pickRememberedEngine('https://relay.example.com', candidates)).toBe(
      'https://relay.example.com'
    );
    expect(
      pickRememberedEngine('https://attacker.example.com', candidates)
    ).toBeNull();
  });

  it('orders remembered engine first without duplicating candidates', () => {
    expect(
      orderByRemembered(
        ['https://cast.agentrelay.com', 'https://relay.example.com'],
        'https://relay.example.com'
      )
    ).toEqual(['https://relay.example.com', 'https://cast.agentrelay.com']);
  });
});

describe('selectEngineForKey', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('falls back to the next engine when the first rejects the key', async () => {
    const fetchMock = mockFetch(
      new Response(null, { status: 401 }),
      new Response(null, { status: 200 })
    );

    await expect(
      selectEngineForKey(
        ['https://cast.agentrelay.com', 'https://relay.example.com'],
        'rk_live_test'
      )
    ).resolves.toEqual({
      baseUrl: 'https://relay.example.com',
      reachedAny: true,
      rejectedAny: true,
      inconclusiveAny: false,
      observerTokenId: null,
      retryAfterMs: null,
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://cast.agentrelay.com/v1/workspace',
      expect.objectContaining({ cache: 'no-store' })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://relay.example.com/v1/workspace',
      expect.objectContaining({ cache: 'no-store' })
    );
  });

  it('marks all-auth-rejection failures as conclusive invalid credentials', async () => {
    mockFetch(
      new Response(null, { status: 401 }),
      new Response(null, { status: 403 })
    );

    await expect(
      selectEngineForKey(
        ['https://cast.agentrelay.com', 'https://relay.example.com'],
        'rk_live_test'
      )
    ).resolves.toEqual({
      baseUrl: null,
      reachedAny: true,
      rejectedAny: true,
      inconclusiveAny: false,
      observerTokenId: null,
      retryAfterMs: null,
    });
  });

  it('keeps transient failures inconclusive even when fallback rejects the key', async () => {
    mockFetch(
      new Response(null, { status: 503 }),
      new Response(null, { status: 401 })
    );

    await expect(
      selectEngineForKey(
        ['https://cast.agentrelay.com', 'https://relay.example.com'],
        'rk_live_test'
      )
    ).resolves.toEqual({
      baseUrl: null,
      reachedAny: true,
      rejectedAny: true,
      inconclusiveAny: true,
      observerTokenId: null,
      retryAfterMs: null,
    });
  });

  it('keeps the longest Retry-After an inconclusive engine asked for', async () => {
    mockFetch(
      new Response(null, { status: 429, headers: { 'Retry-After': '45' } }),
      new Response(null, { status: 503, headers: { 'Retry-After': '10' } }),
    );

    await expect(
      selectEngineForKey(['https://cast.agentrelay.com', 'https://relay.example.com'], 'ot_live_secret'),
    ).resolves.toMatchObject({ baseUrl: null, inconclusiveAny: true, retryAfterMs: 45_000 });
  });

  it('keeps network failures inconclusive when no engine accepts the key', async () => {
    mockFetch(new Error('dns failed'), new Response(null, { status: 401 }));

    await expect(
      selectEngineForKey(
        ['https://cast.agentrelay.com', 'https://relay.example.com'],
        'rk_live_test'
      )
    ).resolves.toEqual({
      baseUrl: null,
      reachedAny: true,
      rejectedAny: true,
      inconclusiveAny: true,
      observerTokenId: null,
      retryAfterMs: null,
    });
  });

  it('constructs probe URLs correctly for trailing-slash base URLs', async () => {
    const fetchMock = mockFetch(new Response(null, { status: 200 }));

    await selectEngineForKey(['https://self-hosted.example.com/'], 'rk_live_test');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://self-hosted.example.com/v1/workspace',
      expect.any(Object)
    );
  });

  it('returns the authoritative observer id from an accepted observer credential', async () => {
    mockFetch(
      Response.json({ data: { id: 'workspace-a', observer_token_id: 'ot_room_a' } }),
    );

    await expect(
      selectEngineForKey(['https://cast.agentrelay.com'], 'ot_live_secret'),
    ).resolves.toMatchObject({
      baseUrl: 'https://cast.agentrelay.com',
      observerTokenId: 'ot_room_a',
    });
  });
});

describe('observerBindingMatches', () => {
  it('requires the authenticated observer record to match the room link', () => {
    expect(observerBindingMatches('ot_room_a', 'ot_room_a')).toBe(true);
    expect(observerBindingMatches('ot_room_a', 'ot_room_b')).toBe(false);
    expect(observerBindingMatches('ot_room_a', null)).toBe(false);
  });
});
