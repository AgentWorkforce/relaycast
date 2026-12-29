import { lookup } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';
import { isGlobalIpAddress, isSafeExternalUrl } from '../../lib/ssrf.js';
import { createLookupPinnedFetch, createLookupPinnedHttpsFetch } from './pinned-https-fetch.js';

/**
 * The connection's DNS lookup, not a preflight lookup: the transport opens the
 * socket to the exact address classified here while preserving the URL
 * hostname for Host/SNI/TLS verification.
 */
const pinnedGlobalLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error) {
      callback(error, '', 0);
      return;
    }
    const unsafe = addresses.find((entry) => !isGlobalIpAddress(entry.address));
    if (unsafe || addresses.length === 0) {
      const rejection = Object.assign(
        new Error(`Outbound webhook DNS resolved to a non-global address for ${hostname}`),
        { code: 'ENOTFOUND' },
      );
      callback(rejection, '', 0);
      return;
    }
    if (options.all) {
      callback(null, addresses);
    } else {
      callback(null, addresses[0].address, addresses[0].family);
    }
  });
};

const dispatcher = new Agent({ connect: { lookup: pinnedGlobalLookup } });

/**
 * Under Bun (the standalone binary, or the package run with `bun`), `undici`
 * resolves to Bun's built-in shim, whose `fetch` ignores `dispatcher` — the
 * pinned lookup above would silently stop applying. Bun's `node:https`
 * honours `lookup`, so use it there; Node keeps undici.
 */
const pinnedTransport = (
  typeof process.versions.bun === 'string' ? createLookupPinnedHttpsFetch(pinnedGlobalLookup) : undiciFetch
) as typeof undiciFetch;

const pinnedExternalTransport = (
  typeof process.versions.bun === 'string'
    ? createLookupPinnedFetch(pinnedGlobalLookup, { allowHttp: true })
    : undiciFetch
) as typeof undiciFetch;

/** HTTPS-only fetch whose connector validates and pins DNS answers at connect time. */
export function createNodeSafeWebhookFetch(
  fetchImpl: typeof undiciFetch = pinnedTransport,
): typeof globalThis.fetch {
  return async (input, init) => {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    if (!isSafeExternalUrl(rawUrl, { strict: true, requireHttps: true })) {
      throw new Error('Unsafe outbound webhook URL');
    }
    const requestInput = input instanceof Request
      ? input as unknown as Parameters<typeof undiciFetch>[0]
      : rawUrl;
    return fetchImpl(requestInput, {
      ...(init as UndiciRequestInit),
      redirect: 'manual',
      dispatcher,
    }) as unknown as Response;
  };
}

export const nodeSafeWebhookFetch = createNodeSafeWebhookFetch();

/**
 * External-request fetch (allows public http and https) whose connector
 * validates and pins DNS answers at connect time to prevent DNS rebinding.
 */
export function createNodeSafeExternalFetch(
  fetchImpl: typeof undiciFetch = pinnedExternalTransport,
  options: { requireHttps?: boolean } = {},
): typeof globalThis.fetch {
  const requireHttps = options.requireHttps ?? false;
  return async (input, init) => {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    if (!isSafeExternalUrl(rawUrl, { strict: true, requireHttps })) {
      throw new Error('Unsafe outbound external URL');
    }
    if (input instanceof Request) {
      const mergedHeaders = new Headers(input.headers);
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => mergedHeaders.set(key, value));
      }
      const body = init?.body !== undefined ? init.body : input.body;
      const requestInit: UndiciRequestInit = {
        method: init?.method ?? input.method,
        headers: [...mergedHeaders.entries()],
        signal: (init?.signal ?? input.signal) as UndiciRequestInit['signal'],
        ...(body !== null && body !== undefined
          ? {
              body: body as UndiciRequestInit['body'],
              ...(body instanceof ReadableStream ? { duplex: 'half' as const } : {}),
            }
          : {}),
        redirect: 'manual',
        dispatcher,
      };
      return fetchImpl(rawUrl, requestInit) as unknown as Response;
    }
    return fetchImpl(rawUrl, {
      ...(init as UndiciRequestInit),
      redirect: 'manual',
      dispatcher,
    }) as unknown as Response;
  };
}

export const nodeSafeExternalFetch = createNodeSafeExternalFetch();

function normalizedUrl(input: string | URL | Request): string | null {
  try {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    return new URL(rawUrl).href;
  } catch {
    return null;
  }
}

/**
 * Keep direct webhook connections on the DNS-pinning transport while allowing
 * an exact operator-configured egress proxy URL to use the platform transport.
 * The proxy is a trusted deployment boundary and may intentionally be private
 * or plain HTTP; untrusted node destinations are validated before proxying.
 */
export function createNodeOutboundWebhookFetch(
  proxyUrl?: string,
  safeFetch: typeof globalThis.fetch = nodeSafeWebhookFetch,
  proxyFetch: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
  const trustedProxyUrl = proxyUrl ? normalizedUrl(proxyUrl) : null;
  return (input, init) => {
    if (trustedProxyUrl && normalizedUrl(input) === trustedProxyUrl) {
      return proxyFetch(input, { ...init, redirect: 'manual' });
    }
    return safeFetch(input, init);
  };
}
