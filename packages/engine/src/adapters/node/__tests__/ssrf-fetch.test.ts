import { describe, expect, it, vi } from 'vitest';
import type { fetch as undiciFetch } from 'undici';
import { createNodeOutboundWebhookFetch, createNodeSafeExternalFetch, createNodeSafeWebhookFetch } from '../ssrf-fetch.js';

describe('createNodeSafeWebhookFetch', () => {
  it('preserves Request method, headers, body, and signal', async () => {
    const transport = vi.fn(async () => new Response(null, { status: 204 }));
    const safeFetch = createNodeSafeWebhookFetch(transport as unknown as typeof undiciFetch);
    const controller = new AbortController();
    const request = new Request('https://8.8.8.8/webhook', {
      method: 'POST',
      headers: { 'x-test': 'preserved' },
      body: 'payload',
      signal: controller.signal,
    });

    await safeFetch(request);

    expect(transport).toHaveBeenCalledTimes(1);
    const [forwarded, init] = transport.mock.calls[0] as unknown as [Request, RequestInit];
    expect(forwarded).toBe(request);
    expect(forwarded.method).toBe('POST');
    expect(forwarded.headers.get('x-test')).toBe('preserved');
    expect(forwarded.signal.aborted).toBe(false);
    controller.abort();
    expect(forwarded.signal.aborted).toBe(true);
    await expect(forwarded.clone().text()).resolves.toBe('payload');
    expect(init.redirect).toBe('manual');
  });

  it('uses the platform transport only for the exact configured egress proxy', async () => {
    const safeFetch = vi.fn(async () => new Response(null, { status: 204 }));
    const proxyFetch = vi.fn(async () => new Response(null, { status: 202 }));
    const outboundFetch = createNodeOutboundWebhookFetch(
      'http://egress.internal:8080/forward',
      safeFetch,
      proxyFetch,
    );

    await expect(outboundFetch('http://egress.internal:8080/forward'))
      .resolves.toMatchObject({ status: 202 });
    await expect(outboundFetch('https://8.8.8.8/webhook'))
      .resolves.toMatchObject({ status: 204 });

    expect(proxyFetch).toHaveBeenCalledTimes(1);
    expect(proxyFetch.mock.calls[0]?.[1]?.redirect).toBe('manual');
    expect(safeFetch).toHaveBeenCalledTimes(1);
  });
});

describe('createNodeSafeExternalFetch', () => {
  it('allows public http and https with pinned dispatcher and manual redirects, rejects non-public URLs', async () => {
    const transport = vi.fn(async () => new Response('ok', { status: 200 }));
    const safeFetch = createNodeSafeExternalFetch(transport as unknown as typeof undiciFetch);

    await safeFetch('http://8.8.8.8/a2a');
    await safeFetch('https://8.8.8.8/a2a');
    expect(transport).toHaveBeenCalledTimes(2);
    for (const [, init] of transport.mock.calls as unknown as Array<[string, Record<string, unknown>]>) {
      expect(init.redirect).toBe('manual');
      expect(init.dispatcher).toBeDefined();
    }

    for (const blocked of ['http://127.0.0.1/a2a', 'https://localhost./', 'http://169.254.169.254/latest/meta-data/']) {
      await expect(safeFetch(blocked)).rejects.toThrow('Unsafe outbound external URL');
    }
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('extracts URL string and merges init when given a Request object', async () => {
    const transport = vi.fn(async () => new Response('ok', { status: 200 }));
    const safeFetch = createNodeSafeExternalFetch(transport as unknown as typeof undiciFetch);
    const controller = new AbortController();
    const request = new Request('https://8.8.8.8/a2a', {
      method: 'POST',
      headers: { 'x-from-request': '1', 'x-override': 'old' },
      body: '{"hello":"world"}',
      signal: controller.signal,
    });

    await safeFetch(request, { headers: { 'x-override': 'new', 'x-from-init': '2' } });

    expect(transport).toHaveBeenCalledTimes(1);
    const [urlArg, initArg] = transport.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(urlArg).toBe('https://8.8.8.8/a2a');
    expect(typeof urlArg).toBe('string');
    expect(initArg.method).toBe('POST');
    expect(initArg.redirect).toBe('manual');
    expect(initArg.dispatcher).toBeDefined();
    const forwardedSignal = initArg.signal as AbortSignal;
    expect(forwardedSignal).toBe(request.signal);
    expect(forwardedSignal.aborted).toBe(false);
    controller.abort();
    expect(forwardedSignal.aborted).toBe(true);
    expect(initArg.body).toBe(request.body);
    expect(initArg.duplex).toBe('half');
    const headers = new Headers(initArg.headers as HeadersInit);
    expect(headers.get('x-from-request')).toBe('1');
    expect(headers.get('x-from-init')).toBe('2');
    expect(headers.get('x-override')).toBe('new');
  });
});
