import type { NextRequest } from 'next/server';
import { parseRetryAfterMs } from './connect-observer';

const HOSTED_ENGINE_URL = 'https://cast.agentrelay.com';
const LOCAL_ENGINE_URL = 'http://localhost:3890';

export interface RelayHostResolutionOptions {
  /** Explicit hostnames permitted to resolve to the local loopback engine outside development mode. */
  allowedHosts?: readonly string[];
}

function normalizeHost(host: string | null | undefined): string {
  if (!host) return '';
  const first = host.split(',')[0] ?? '';
  const trimmed = first.trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const closing = trimmed.indexOf(']');
    return closing === -1 ? trimmed : trimmed.slice(1, closing);
  }
  // Bare IPv6 literal (e.g. `::1`) contains multiple colons without brackets.
  const colonIndex = trimmed.indexOf(':');
  if (colonIndex !== -1 && trimmed.indexOf(':', colonIndex + 1) !== -1) {
    return trimmed;
  }
  return colonIndex === -1 ? trimmed : trimmed.slice(0, colonIndex);
}

function isLocalHost(host: string): boolean {
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.localhost')
  );
}

function isLoopbackHostAllowed(
  normalizedHost: string,
  allowedHosts: readonly string[] = []
): boolean {
  if (process.env.NODE_ENV === 'development') return true;
  if (!normalizedHost) return false;
  return allowedHosts.some((entry) => normalizeHost(entry) === normalizedHost);
}

/**
 * Resolve the ordered list of Relay engine base URLs to try for an observer host.
 *
 * Every hosted observer host resolves to the single hosted engine
 * (`cast.agentrelay.com`). A self-hosted or local engine is pinned with the
 * `RELAY_SERVER_URL` override. Callers probe the candidates in order and keep
 * the first one that accepts the workspace key.
 *
 * Loopback hosts (`localhost`, `127.0.0.1`, `::1`, `0.0.0.0`, `*.localhost`)
 * only resolve to the local engine when `NODE_ENV === 'development'` or the
 * host is explicitly listed in `options.allowedHosts`.
 *
 * Examples:
 * - observer.relaycast.dev -> [cast.agentrelay.com]
 * - RELAY_SERVER_URL=http://localhost:8787 -> [http://localhost:8787]
 */
export function resolveRelayServerCandidatesFromHost(
  host: string | null | undefined,
  options?: RelayHostResolutionOptions
): string[] {
  const normalized = normalizeHost(host);

  // An explicit override pins a single engine (self-hosted / local dev).
  const override = process.env.RELAY_SERVER_URL;
  if (override) {
    return [override];
  }

  if (!normalized || isLocalHost(normalized)) {
    return isLoopbackHostAllowed(normalized, options?.allowedHosts)
      ? [LOCAL_ENGINE_URL]
      : [];
  }

  return [HOSTED_ENGINE_URL];
}

export function resolveRelayServerCandidatesFromRequest(
  request: NextRequest | Request,
  options?: RelayHostResolutionOptions
): string[] {
  const override = process.env.RELAY_SERVER_URL;
  if (override) {
    return [override];
  }

  const observerHost = request.headers.get('x-relaycast-observer-host');
  const forwardedHost = request.headers.get('x-forwarded-host');
  const host = request.headers.get('host');

  for (const candidate of [observerHost, forwardedHost, host]) {
    const normalized = normalizeHost(candidate);
    if (!normalized) continue;
    if (isLocalHost(normalized) && !isLoopbackHostAllowed(normalized, options?.allowedHosts)) {
      continue;
    }
    return resolveRelayServerCandidatesFromHost(candidate, options);
  }

  return resolveRelayServerCandidatesFromHost(undefined, options);
}

/**
 * Resolve the single happy-path engine URL for an observer host (first
 * candidate). Prefer {@link resolveRelayServerCandidatesFromRequest} when a key
 * is available so per-environment hosts can fall back to their `-api` engine.
 */
export function resolveRelayServerUrlFromHost(
  host: string | null | undefined,
  options?: RelayHostResolutionOptions
): string | undefined {
  return resolveRelayServerCandidatesFromHost(host, options)[0];
}

export function resolveRelayServerUrlFromRequest(
  request: NextRequest | Request,
  options?: RelayHostResolutionOptions
): string | undefined {
  return resolveRelayServerCandidatesFromRequest(request, options)[0];
}

/**
 * Restrict a remembered engine cookie to the candidates valid for the current
 * host before trusting it, so a stale or forged cookie cannot redirect probes
 * to an arbitrary origin (SSRF).
 */
export function pickRememberedEngine(
  value: string | null | undefined,
  candidates: string[]
): string | null {
  if (value && candidates.includes(value)) {
    return value;
  }
  return null;
}

export interface EngineSelection {
  /** The engine that accepted the key, or null if none did. */
  baseUrl: string | null;
  /** True if at least one candidate responded (even to reject the key). */
  reachedAny: boolean;
  /** True if at least one candidate definitively rejected the key. */
  rejectedAny: boolean;
  /** True if at least one candidate could not definitively validate the key. */
  inconclusiveAny: boolean;
  /** Authoritative observer record id when the accepted key is an observer token. */
  observerTokenId: string | null;
  /** Longest `Retry-After` an inconclusive engine asked for (e.g. a 429), in ms. */
  retryAfterMs: number | null;
}

/** A `Retry-After` header value (whole seconds) for an inconclusive validation. */
export function retryAfterHeader(retryAfterMs: number | null): Record<string, string> {
  return retryAfterMs ? { 'Retry-After': String(Math.ceil(retryAfterMs / 1000)) } : {};
}

export function observerBindingMatches(
  expectedObserverId: string | null | undefined,
  authenticatedObserverId: string | null,
): boolean {
  return !expectedObserverId || expectedObserverId === authenticatedObserverId;
}

/**
 * Probe the candidate engines in order and return the first whose
 * `/v1/workspace` accepts the workspace key. Auth failures (401/403) are
 * conclusive rejections; network failures and other statuses are inconclusive.
 */
export async function selectEngineForKey(
  candidates: string[],
  apiKey: string
): Promise<EngineSelection> {
  let reachedAny = false;
  let rejectedAny = false;
  let inconclusiveAny = false;
  let retryAfterMs: number | null = null;
  for (const baseUrl of candidates) {
    try {
      const url = new URL('/v1/workspace', baseUrl);
      const res = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${apiKey}` },
        cache: 'no-store',
      });
      reachedAny = true;
      if (res.ok) {
        let observerTokenId: string | null = null;
        try {
          const body = (await res.json()) as { data?: { observer_token_id?: unknown } };
          if (typeof body?.data?.observer_token_id === 'string') {
            observerTokenId = body.data.observer_token_id;
          }
        } catch {
          // A successful legacy engine may not return a JSON body. It remains
          // usable for workspace sessions, but cannot establish Connect binding.
        }
        return { baseUrl, reachedAny, rejectedAny, inconclusiveAny, observerTokenId, retryAfterMs: null };
      }
      if (res.status === 401 || res.status === 403) {
        rejectedAny = true;
      } else {
        inconclusiveAny = true;
        const delay = parseRetryAfterMs(res.headers.get('retry-after'));
        if (delay !== null && delay > (retryAfterMs ?? 0)) retryAfterMs = delay;
      }
    } catch {
      inconclusiveAny = true;
      // Unreachable engine — fall through to the next candidate.
    }
  }
  return { baseUrl: null, reachedAny, rejectedAny, inconclusiveAny, observerTokenId: null, retryAfterMs };
}

/**
 * Order candidates so a previously resolved engine is tried first, avoiding a
 * redundant probe of the other engine on every session/check call.
 */
export function orderByRemembered(
  candidates: string[],
  remembered: string | null
): string[] {
  if (!remembered) return candidates;
  return [remembered, ...candidates.filter((c) => c !== remembered)];
}
