'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { RelayProvider } from '@relaycast/react';
import { login } from '../lib/auth';
import { resetActivityIfWorkspaceChanged } from '../lib/activity-store';
import {
  classifyConnectObserverStatus,
  connectObserverCapability,
  connectObserverExpiryDelay,
  connectObserverIdentity,
  connectObserverRetryDelay,
  connectObserverUrlWithoutCapability,
  parseRetryAfterMs,
  shouldScrubConnectObserverCapability,
  shouldInitializeConnectObserver,
} from '../lib/connect-observer';
import { ConnectObserverTemporaryState } from './ConnectObserverTemporaryState';
import { isObserverToken, isWorkspaceKey } from '@relaycast/types';

interface Session {
  apiKey: string;
  agentToken: string;
  wsToken: string | null;
  baseUrl: string;
}

export function RelaySessionProvider({
  children,
  mode = 'workspace',
}: {
  children: React.ReactNode;
  mode?: 'workspace' | 'connect';
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [session, setSession] = useState<Session | null>(null);
  const [checking, setChecking] = useState(true);
  const [accessFailure, setAccessFailure] = useState<'expired' | 'unavailable' | null>(null);
  // A Connect open that failed for a temporary reason (rate limit, outage,
  // network): retried in this tab with bounded backoff, never shown as revoked.
  const [temporaryFailure, setTemporaryFailure] = useState<{ retrying: boolean } | null>(null);
  const retryNow = useRef<() => void>(() => undefined);
  // Not cleared by the effect's cleanup: stripping the capability re-runs the
  // effect for the same identity, which must not cancel a pending retry.
  const retryTimer = useRef<number | undefined>(undefined);
  // An open that fails after unmount must not schedule a retry: it would later
  // re-send the captured capability and could overwrite a newer session's cookies.
  const mounted = useRef(true);
  // Aborts the login/session request in flight, so a response that lands after
  // unmount (or after another identity started) cannot apply its cookies.
  const inFlight = useRef<AbortController | null>(null);
  // The capability captured from the link, kept until the open settles: a
  // Strict Mode effect replay (or remount) that aborted an unfinished open
  // must be able to restart it after the URL was scrubbed.
  const capturedCapability = useRef<string | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.clearTimeout(retryTimer.current);
      inFlight.current?.abort();
    };
  }, []);
  const requestSeq = useRef(0);
  const connectIdentity = useRef<string | null>(null);
  const previousMode = useRef<'workspace' | 'connect' | null>(null);

  useEffect(() => {
    const observerIdParam = searchParams.get('observer_id');
    // Read both Connect keys from the live URL. During Strict Mode replay
    // useSearchParams can still hold the query we just removed.
    const queryKey = mode === 'connect' ? new URLSearchParams(window.location.search).get('key') : searchParams.get('key');
    const fragmentKey = mode === 'connect' ? new URLSearchParams(window.location.hash.slice(1)).get('key') : null;
    const acceptedKey = connectObserverCapability(mode, queryKey, fragmentKey);
    const expiresAt = searchParams.get('expires_at');
    const urlHasCredential = queryKey !== null || fragmentKey !== null;
    const resumesAbortedOpen = mode === 'connect' && !urlHasCredential && Boolean(inFlight.current?.signal.aborted)
      && connectIdentity.current === connectObserverIdentity(observerIdParam, expiresAt);
    const keyParam = acceptedKey ?? (resumesAbortedOpen ? capturedCapability.current : null);
    const priorMode = previousMode.current;
    previousMode.current = mode;
    if (shouldScrubConnectObserverCapability(mode, queryKey, fragmentKey)) {
      // Scrub even when this is a same-room rerender that does not need to
      // restart authentication. Rejected query credentials must never linger
      // in browser history or a later referrer.
      window.history.replaceState({}, '', connectObserverUrlWithoutCapability(window.location.href));
    }
    if (
      mode === 'connect'
      // Strict Mode also aborts a cookie-only check, which has no captured key.
      && !resumesAbortedOpen
      && !shouldInitializeConnectObserver(priorMode, connectIdentity.current, observerIdParam, expiresAt, keyParam)
    ) {
      return;
    }
    if (mode === 'connect') {
      connectIdentity.current = connectObserverIdentity(observerIdParam, expiresAt);
    }
    const seq = ++requestSeq.current;
    if (mode === 'connect') capturedCapability.current = keyParam;
    // An identity change is an authorization boundary. Unmount the room view
    // immediately so its message cache cannot survive into another session.
    setChecking(true);
    setSession(null);
    setAccessFailure(null);
    setTemporaryFailure(null);

    // The capability lives only in this closure once stripped from the URL, so
    // retries re-run the login here instead of asking for a reload.
    window.clearTimeout(retryTimer.current);
    inFlight.current?.abort();
    let attempt = 0;
    const failTemporarily = (retryAfterMs?: number | null) => {
      if (seq !== requestSeq.current || !mounted.current) return;
      const delay = connectObserverRetryDelay(attempt, retryAfterMs);
      attempt += 1;
      setTemporaryFailure({ retrying: delay !== null });
      if (delay !== null) {
        retryTimer.current = window.setTimeout(() => {
          if (mounted.current) void initSession();
        }, delay);
      }
    };
    retryNow.current = () => {
      window.clearTimeout(retryTimer.current);
      attempt = 0;
      setTemporaryFailure(null);
      setChecking(true);
      void initSession();
    };

    async function initSession() {
      const controller = new AbortController();
      inFlight.current = controller;
      try {
        if (
          mode === 'connect' &&
          expiresAt &&
          Number.isFinite(Date.parse(expiresAt)) &&
          Date.parse(expiresAt) <= Date.now()
        ) {
          setAccessFailure('expired');
          return;
        }
        if (
          mode === 'connect' &&
          (!observerIdParam ||
            !/^ot_(?!live_)[A-Za-z0-9_-]+$/.test(observerIdParam) ||
            (keyParam !== null && !isObserverToken(keyParam)))
        ) {
          setAccessFailure('unavailable');
          return;
        }
        if (keyParam !== null && (isWorkspaceKey(keyParam) || isObserverToken(keyParam))) {
          const result = await login(
            keyParam,
            mode === 'connect' ? { connectObserverId: observerIdParam!, signal: controller.signal } : undefined,
          );
          if (controller.signal.aborted) return;
          if (seq !== requestSeq.current) return;
          if (!result.ok) {
            if (mode === 'connect') {
              if (result.failure === 'temporary') failTemporarily(result.retryAfterMs);
              else setAccessFailure('unavailable');
              return;
            }
            router.replace('/login');
            return;
          }
        }

        const res = await fetch('/observer/api/auth/session', { signal: controller.signal });
        if (seq !== requestSeq.current || controller.signal.aborted) return;

        if (!res.ok) {
          if (mode === 'connect') {
            if (classifyConnectObserverStatus(res.status) === 'temporary') failTemporarily(parseRetryAfterMs(res.headers.get('retry-after')));
            else setAccessFailure('unavailable');
            return;
          }
          router.replace('/login');
          return;
        }

        const data = await res.json();
        if (seq !== requestSeq.current) return;

        if (
          data?.authenticated &&
          (mode !== 'connect' || (typeof data.apiKey === 'string' && isObserverToken(data.apiKey) && data.connectObserverId === observerIdParam))
        ) {
          // Drop another workspace's cached activity before this dashboard
          // mounts, so switching keys never hydrates stale cross-workspace events.
          resetActivityIfWorkspaceChanged(data.apiKey);
          setTemporaryFailure(null);
          capturedCapability.current = null;
          setSession({
            apiKey: data.apiKey,
            agentToken: data.agentToken,
            // Never fall back to the REST/admin credential for the socket; a
            // missing stream token means the realtime stream stays offline.
            wsToken: data.wsToken ?? null,
            baseUrl: data.baseUrl,
          });
          if (keyParam && mode !== 'connect') router.replace('/');
        } else {
          if (mode === 'connect') {
            setAccessFailure('unavailable');
            return;
          }
          router.replace('/login');
        }
      } catch {
        if (seq !== requestSeq.current || controller.signal.aborted) return;
        if (mode === 'connect') {
          failTemporarily();
          return;
        }
        router.replace('/login');
      } finally {
        if (seq !== requestSeq.current) return;
        setChecking(false);
      }
    }

    initSession();
  }, [mode, router, searchParams]);

  // A hash-only navigation can bypass useSearchParams. Strip a new key
  // without authenticating again or consuming a different room's link.
  useEffect(() => {
    if (mode !== 'connect') return;
    const { history, location } = window;
    const page = location.href.split('#')[0];
    const hasRoomKey = (url: URL | Location) =>
      url.href.split('#')[0] === page && new URLSearchParams(url.hash.slice(1)).has('key');
    const onHashChange = () => {
      if (hasRoomKey(location)) history.replaceState(history.state, '', page);
    };
    window.addEventListener('hashchange', onHashChange);

    // History writes emit no hashchange. Install after Next's router effects
    // so it receives the scrubbed URL and retains its own state handling.
    let active = true;
    const restore: Array<() => void> = [];
    queueMicrotask(() => {
      if (!active) return;
      for (const name of ['pushState', 'replaceState'] as const) {
        const original = history[name];
        function write(this: History, ...args: Parameters<History['pushState']>) {
          const url = args[2];
          const hasHash = typeof url === 'string' ? url.includes('#') : url instanceof URL && url.hash;
          if (active && this === history && url && hasHash && location.href.split('#')[0] === page) {
            try {
              if (hasRoomKey(new URL(url, document.baseURI))) args[2] = page;
            } catch {
              // Leave invalid URLs to the native method, including its exception.
            }
          }
          return original.apply(this, args);
        }
        history[name] = write;
        restore.push(() => {
          if (history[name] === write) history[name] = original;
        });
      }
    });
    return () => {
      active = false;
      window.removeEventListener('hashchange', onHashChange);
      for (const undo of restore) undo();
    };
  }, [mode, searchParams]);

  // A link that expires while temporary retries are paused must say so; the
  // expiry check inside the open only runs when a retry does.
  useEffect(() => {
    const expiresAt = searchParams.get('expires_at');
    if (!temporaryFailure || mode !== 'connect' || !expiresAt) return;
    let timer: number | undefined;
    const checkExpiry = () => {
      const delay = connectObserverExpiryDelay(expiresAt);
      if (delay === null) return;
      if (delay <= 0) {
        window.clearTimeout(retryTimer.current);
        inFlight.current?.abort();
        setTemporaryFailure(null);
        setAccessFailure('expired');
        return;
      }
      timer = window.setTimeout(checkExpiry, delay);
    };
    checkExpiry();
    return () => window.clearTimeout(timer);
  }, [mode, searchParams, temporaryFailure]);

  if (accessFailure) {
    return <ConnectObserverAccessState state={accessFailure} />;
  }


  if (temporaryFailure) {
    return <ConnectObserverTemporaryState retrying={temporaryFailure.retrying} onRetry={() => retryNow.current()} />;
  }

  if (checking || !session) {
    return (
      <div className="brand-grid min-h-screen flex items-center justify-center px-4">
        <div className="brand-glass flex items-center gap-3 px-5 py-4 text-sm text-[var(--text-secondary)]">
          <div className="h-7 w-7 animate-spin rounded-full border-2 border-[var(--brand-primary)] border-t-transparent" />
          Syncing your workspace session…
        </div>
      </div>
    );
  }

  return (
    <RelayProvider
      apiKey={session.apiKey}
      // The socket credential is resolved as `wsToken ?? agentToken`, so keep
      // the admin key out of both: the realtime socket must only ever use the
      // observer stream token (empty when there is none, so it never falls back
      // to the REST/admin key). REST reads still use `apiKey`. The dashboard is
      // observer-only and never uses the agent (REST-as-agent) client.
      agentToken={session.wsToken ?? ''}
      wsToken={session.wsToken ?? undefined}
      baseUrl={session.baseUrl}
      debug
    >
      {children}
    </RelayProvider>
  );
}

function ConnectObserverAccessState({ state }: { state: 'expired' | 'unavailable' }) {
  const expired = state === 'expired';
  return (
    <main className="brand-grid flex min-h-screen items-center justify-center px-4">
      <section className="brand-glass w-full max-w-xl rounded-[2rem] p-8 text-center sm:p-10">
        <img src="/observer/brand/agent-relay-mark.svg" alt="Agent Relay" className="mx-auto h-10 w-auto" />
        <h1 className="brand-title mt-6 text-2xl font-semibold text-[var(--foreground)]">
          {expired ? 'This Relay Connect has expired' : 'Observer link unavailable'}
        </h1>
        <p className="mt-3 text-sm leading-6 text-[var(--text-secondary)]">
          {expired
            ? 'The room and its read-only observer capability are no longer active.'
            : 'This link is invalid, revoked, or no longer has access to the Relay Connect room.'}
        </p>
      </section>
    </main>
  );
}
