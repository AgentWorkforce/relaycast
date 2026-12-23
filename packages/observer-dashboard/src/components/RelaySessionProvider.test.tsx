// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONNECT_OBSERVER_MAX_RETRIES } from '../lib/connect-observer';

const router = { replace: vi.fn() };
let search = new URLSearchParams();

vi.mock('next/navigation', () => ({ useRouter: () => router, useSearchParams: () => search }));
vi.mock('@relaycast/react', () => ({ RelayProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('../lib/activity-store', () => ({ resetActivityIfWorkspaceChanged: () => undefined }));

const { RelaySessionProvider } = await import('./RelaySessionProvider');

const CAPABILITY = 'ot_live_capability';
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const session = { authenticated: true, apiKey: CAPABILITY, connectObserverId: 'ot_1', baseUrl: 'https://cast.test' };

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function open() {
  search = new URLSearchParams('observer_id=ot_1&expires_at=2999-01-01T00:00:00Z');
  window.history.replaceState({}, '', `/observer/connect?${search}#key=${CAPABILITY}`);
  render(<RelaySessionProvider mode="connect"><p>room</p></RelaySessionProvider>);
}

describe('RelaySessionProvider (Connect)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const logins = () => fetchMock.mock.calls.filter(([url]) => url === '/observer/api/auth/login');

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('scrubs rejected query keys before checking the session, even on failure', async () => {
    search = new URLSearchParams('observer_id=ot_1&key=ot_live_query&key=ot_live_duplicate');
    window.history.replaceState({}, '', `/observer/connect?${search}`);
    let urlAtFetch: string | undefined;
    fetchMock.mockImplementation(async () => {
      urlAtFetch = window.location.search;
      return json(401, { authenticated: false });
    });

    render(<RelaySessionProvider mode="connect"><p>room</p></RelaySessionProvider>);
    await flush();
    expect(urlAtFetch).toBe('?observer_id=ot_1');
    expect(logins()).toHaveLength(0);
    expect(screen.getByText('Observer link unavailable')).toBeTruthy();
  });

  it.each([
    { query: '&key=ot_live_query', status: 401, expected: 'Observer link unavailable' },
    { query: '', status: 200, expected: 'room' },
  ])('restarts a cookie session check after Strict Mode cleanup ($status)', async ({ query, status, expected }) => {
    search = new URLSearchParams(`observer_id=ot_1${query}`);
    window.history.replaceState({}, '', `/observer/connect?${search}`);
    fetchMock.mockImplementation(async () => json(status, status === 200 ? session : { authenticated: false }));

    render(<StrictMode><RelaySessionProvider mode="connect"><p>room</p></RelaySessionProvider></StrictMode>);
    await flush();
    expect(window.location.search).toBe('?observer_id=ot_1');
    expect(logins()).toHaveLength(0);
    expect(screen.getByText(expected)).toBeTruthy();
  });

  it('scrubs query keys on same-room navigation without restarting authentication', async () => {
    search = new URLSearchParams('observer_id=ot_1');
    window.history.replaceState({}, '', `/observer/connect?${search}`);
    fetchMock.mockResolvedValueOnce(json(200, session));
    const view = render(<RelaySessionProvider mode="connect"><p>room</p></RelaySessionProvider>);
    await flush();

    search = new URLSearchParams('observer_id=ot_1&key=ot_live_query');
    window.history.replaceState({}, '', `/observer/connect?${search}`);
    view.rerender(<RelaySessionProvider mode="connect"><p>room</p></RelaySessionProvider>);
    await flush();
    expect(window.location.search).toBe('?observer_id=ot_1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText('room')).toBeTruthy();
  });

  it('scrubs hash-only credentials in a mounted Strict Mode room without restarting it', async () => {
    search = new URLSearchParams('observer_id=ot_1');
    const state = { route: 'preserve-me' };
    const { pushState, replaceState } = window.history;
    window.history.replaceState(state, '', `/observer/connect?${search}`);
    fetchMock.mockImplementation(async () => json(200, session));
    const view = render(<StrictMode><RelaySessionProvider mode="connect"><p>room</p></RelaySessionProvider></StrictMode>);
    await flush();
    const room = screen.getByText('room');
    fetchMock.mockClear();

    window.location.hash = 'key=ot_live_hash';
    await flush();
    expect(window.location.hash).toBe('');
    expect(window.location.search).toBe('?observer_id=ot_1');
    window.history.pushState(state, '', '#key=ot_live_push');
    expect(window.location.hash).toBe('');
    window.history.replaceState(state, '', new URL('#key=ot_live_replace', window.location.href));
    expect(window.location.hash).toBe('');
    expect(window.history.state).toEqual(state);
    window.location.hash = 'messages';
    await flush();
    expect(window.location.hash).toBe('#messages');
    expect(screen.getByText('room')).toBe(room);
    expect(fetchMock).not.toHaveBeenCalled();

    window.history.pushState(state, '', '?observer_id=ot_2#key=ot_live_other');
    expect(window.location.hash).toBe('#key=ot_live_other');
    view.unmount();
    expect(window.history.pushState).toBe(pushState);
    expect(window.history.replaceState).toBe(replaceState);
    window.history.replaceState(state, '', `/observer/connect?${search}`);
    window.location.hash = 'key=ot_live_after';
    await flush();
    expect(window.location.hash).toBe('#key=ot_live_after');
  });

  it('shows the revoked state when the engine rejects the capability, without retrying', async () => {
    fetchMock.mockResolvedValue(json(401, { success: false, error: 'Invalid API key' }));
    open();
    await flush();
    expect(screen.getByText('Observer link unavailable')).toBeTruthy();
    await flush(120_000);
    expect(logins()).toHaveLength(1);
  });

  it('retries a first open the engine could not validate (rate limit or outage) with the in-memory capability', async () => {
    fetchMock
      .mockResolvedValueOnce(json(503, { success: false, error: 'Unable to validate API key' }))
      .mockImplementation(async (url: string) =>
        url === '/observer/api/auth/login' ? json(200, { success: true }) : json(200, session));
    open();
    await flush();
    expect(screen.getByText('Observer temporarily unavailable')).toBeTruthy();
    expect(screen.queryByText('Observer link unavailable')).toBeNull();
    // The capability left the address bar before validation, so a reload could not recover.
    expect(window.location.hash).toBe('');
    await flush(2_000);
    expect(logins()).toHaveLength(2);
    expect(JSON.parse(String(logins()[1]![1]!.body))).toMatchObject({ apiKey: CAPABILITY, connectObserverId: 'ot_1' });
    expect(screen.getByText('room')).toBeTruthy();
  });

  it('waits for the Retry-After the login route passes on before retrying', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: false }), { status: 503, headers: { 'Retry-After': '45' } }))
      .mockImplementation(async (url: string) =>
        url === '/observer/api/auth/login' ? json(200, { success: true }) : json(200, session));
    open();
    await flush();
    await flush(44_000);
    expect(logins()).toHaveLength(1);
    await flush(1_000);
    expect(logins()).toHaveLength(2);
    expect(screen.getByText('room')).toBeTruthy();
  });

  it('aborts a retry login that is in flight when the provider unmounts', async () => {
    let retrySignal: AbortSignal | undefined;
    fetchMock
      .mockResolvedValueOnce(json(503, { success: false, error: 'Unable to validate API key' }))
      .mockImplementationOnce((_url: string, init: RequestInit) => {
        retrySignal = init.signal ?? undefined;
        return new Promise<Response>(() => undefined);
      });
    open();
    await flush();
    await flush(2_000);
    expect(logins()).toHaveLength(2);
    expect(retrySignal?.aborted).toBe(false);
    cleanup();
    // The stale POST is cancelled, so its Set-Cookie cannot replace a newer session.
    expect(retrySignal?.aborted).toBe(true);
  });

  it.each(['', '&key=ot_live_query'])('uses only the fragment on Strict Mode effect replay (%s)', async (query) => {
    fetchMock.mockImplementation(async (url: string) =>
      url === '/observer/api/auth/login' ? json(200, { success: true }) : json(200, session));
    search = new URLSearchParams(`observer_id=ot_1&expires_at=2999-01-01T00:00:00Z${query}`);
    window.history.replaceState({}, '', `/observer/connect?${search}#key=${CAPABILITY}`);
    render(<StrictMode><RelaySessionProvider mode="connect"><p>room</p></RelaySessionProvider></StrictMode>);
    await flush();
    expect(screen.getByText('room')).toBeTruthy();
    expect(window.location.hash).toBe('');
    expect(window.location.search).not.toContain('key=');
    expect(logins().length).toBeGreaterThan(0);
    for (const [, init] of logins()) {
      expect(JSON.parse(init.body).apiKey).toBe(CAPABILITY);
    }
  });

  it('shows the expired state when the link expires while retries are paused', async () => {
    fetchMock.mockResolvedValue(json(503, { success: false, error: 'Unable to validate API key' }));
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    search = new URLSearchParams(`observer_id=ot_1&expires_at=${expiresAt}`);
    window.history.replaceState({}, '', `/observer/connect?${search}#key=${CAPABILITY}`);
    render(<RelaySessionProvider mode="connect"><p>room</p></RelaySessionProvider>);
    await flush();
    await flush(2 * 60_000);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    await flush(14 * 60_000);
    expect(screen.getByText('This Relay Connect has expired')).toBeTruthy();
  });

  it('does not schedule a retry for an open that fails after unmount', async () => {
    let failLogin!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { failLogin = resolve; }));
    open();
    await flush();
    cleanup();
    failLogin(json(503, { success: false, error: 'Unable to validate API key' }));
    await flush(10 * 60_000);
    expect(logins()).toHaveLength(1);
  });

  it('stops retrying after the budget and retries again only on request', async () => {
    fetchMock.mockResolvedValue(json(503, { success: false, error: 'Unable to validate API key' }));
    open();
    await flush();
    await flush(10 * 60_000);
    expect(logins()).toHaveLength(1 + CONNECT_OBSERVER_MAX_RETRIES);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();

    fetchMock.mockImplementation(async (url: string) =>
      url === '/observer/api/auth/login' ? json(200, { success: true }) : json(200, session));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await flush();
    expect(logins()).toHaveLength(2 + CONNECT_OBSERVER_MAX_RETRIES);
    expect(screen.getByText('room')).toBeTruthy();
  });
});
