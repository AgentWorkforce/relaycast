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

  it('completes the first open under Strict Mode effect replay', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === '/observer/api/auth/login' ? json(200, { success: true }) : json(200, session));
    search = new URLSearchParams('observer_id=ot_1&expires_at=2999-01-01T00:00:00Z');
    window.history.replaceState({}, '', `/observer/connect?${search}#key=${CAPABILITY}`);
    render(<StrictMode><RelaySessionProvider mode="connect"><p>room</p></RelaySessionProvider></StrictMode>);
    await flush();
    expect(screen.getByText('room')).toBeTruthy();
    expect(window.location.hash).toBe('');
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

describe('RelaySessionProvider (workspace)', () => {
  const WORKSPACE_KEY = 'rk_live_workspace_secret';
  let fetchMock: ReturnType<typeof vi.fn>;
  const logins = () => fetchMock.mock.calls.filter(([url]) => url === '/observer/api/auth/login');
  const workspaceSession = {
    authenticated: true,
    apiKey: WORKSPACE_KEY,
    agentToken: WORKSPACE_KEY,
    wsToken: 'ot_live_stream',
    baseUrl: 'https://cast.test',
  };

  beforeEach(() => {
    vi.useFakeTimers();
    router.replace.mockReset();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('strips ?key= immediately on mount before login completes while keeping the in-memory key', async () => {
    let resolveLogin!: (response: Response) => void;
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveLogin = resolve; }))
      .mockImplementationOnce(async () => json(200, workspaceSession));

    search = new URLSearchParams(`key=${WORKSPACE_KEY}&view=activity`);
    window.history.replaceState({}, '', `/observer/?${search}#top`);
    render(<RelaySessionProvider mode="workspace"><p>dashboard</p></RelaySessionProvider>);

    // Immediately after mount (before login promise resolves), ?key= is gone while other params/hash remain.
    expect(window.location.search).toBe('?view=activity');
    expect(window.location.hash).toBe('#top');
    expect(logins()).toHaveLength(1);
    expect(JSON.parse(String(logins()[0]![1]!.body))).toEqual({ apiKey: WORKSPACE_KEY });

    resolveLogin(json(200, { success: true }));
    await flush();
    expect(screen.getByText('dashboard')).toBeTruthy();
  });

  it('strips ?key= even when login fails and redirects to /login', async () => {
    fetchMock.mockResolvedValueOnce(json(401, { success: false, error: 'Invalid API key' }));

    search = new URLSearchParams(`key=${WORKSPACE_KEY}`);
    window.history.replaceState({}, '', `/observer/?${search}`);
    render(<RelaySessionProvider mode="workspace"><p>dashboard</p></RelaySessionProvider>);

    expect(window.location.search).toBe('');
    await flush();
    expect(router.replace).toHaveBeenCalledWith('/login');
  });

  it('does not abort an in-flight login when searchParams clears after replaceState', async () => {
    let resolveLogin!: (response: Response) => void;
    let loginSignal: AbortSignal | undefined;
    fetchMock
      .mockImplementationOnce((_url: string, init: RequestInit) => {
        loginSignal = init.signal ?? undefined;
        return new Promise<Response>((resolve) => { resolveLogin = resolve; });
      })
      .mockImplementationOnce(async () => json(200, workspaceSession));

    search = new URLSearchParams(`key=${WORKSPACE_KEY}`);
    window.history.replaceState({}, '', `/observer/?${search}`);
    const { rerender } = render(<RelaySessionProvider mode="workspace"><p>dashboard</p></RelaySessionProvider>);
    expect(window.location.search).toBe('');

    // Simulate Next.js syncing useSearchParams() after history.replaceState.
    search = new URLSearchParams();
    rerender(<RelaySessionProvider mode="workspace"><p>dashboard</p></RelaySessionProvider>);
    expect(loginSignal?.aborted).toBe(false);
    expect(logins()).toHaveLength(1);

    resolveLogin(json(200, { success: true }));
    await flush();
    expect(screen.getByText('dashboard')).toBeTruthy();
  });

  it('completes login under Strict Mode replay after ?key= is stripped', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === '/observer/api/auth/login' ? json(200, { success: true }) : json(200, workspaceSession));

    search = new URLSearchParams(`key=${WORKSPACE_KEY}`);
    window.history.replaceState({}, '', `/observer/?${search}`);
    render(<StrictMode><RelaySessionProvider mode="workspace"><p>dashboard</p></RelaySessionProvider></StrictMode>);
    await flush();
    expect(window.location.search).toBe('');
    expect(screen.getByText('dashboard')).toBeTruthy();
  });

  it('strips an empty ?key= parameter immediately', async () => {
    fetchMock.mockResolvedValueOnce(json(401, { authenticated: false }));

    search = new URLSearchParams('key=&tab=channels');
    window.history.replaceState({}, '', `/observer/?${search}`);
    render(<RelaySessionProvider mode="workspace"><p>dashboard</p></RelaySessionProvider>);
    expect(window.location.search).toBe('?tab=channels');
    await flush();
    expect(logins()).toHaveLength(0);
    expect(router.replace).toHaveBeenCalledWith('/login');
  });
});
