import { afterEach, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { a2aAgents, agents } from '../../db/tables.js';
import { fetchAgentCard, healthCheckAgent, registerA2aAgent, sendToExternalAgent } from '../a2a.js';
import { createWorkspace, makeNodeStack } from '../../__tests__/conformance/harness.js';

const payload = { jsonrpc: '2.0' as const, id: 'retry', method: 'message/send', params: { message: { message_id: 'retry', role: 'user' as const, parts: [{ kind: 'text' as const, text: 'hello' }] } } };
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('retries a lost transport response', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockRejectedValueOnce(new Error('transport failed'))
    .mockResolvedValue(Response.json({ jsonrpc: '2.0', id: 'retry', result: {} }));
  vi.stubGlobal('fetch', fetch);
  const result = sendToExternalAgent('https://example.com', payload);
  const checked = expect(result).resolves.toMatchObject({ response: { id: 'retry' } });
  await vi.runAllTimersAsync(); await checked;
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('honors bounded Retry-After while staying within the 120-second claim', async () => {
  vi.useFakeTimers();
  const times: number[] = []; const start = Date.now();
  vi.stubGlobal('fetch', vi.fn(async () => { times.push(Date.now() - start); return new Response('', { status: 429, headers: { 'Retry-After': '3600' } }); }));
  const checked = expect(sendToExternalAgent('https://example.com', payload)).rejects.toMatchObject({ status: 429 });
  await vi.runAllTimersAsync(); await checked;
  expect(times).toEqual([0, 30_000, 60_000]);
  expect(Date.now() - start).toBeLessThan(120_000);
});

it('refuses credentialed HTTP before fetch and preserves unauthenticated HTTP', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ jsonrpc: '2.0', id: 'retry', result: {} }));
  vi.stubGlobal('fetch', fetch);
  await expect(sendToExternalAgent('http://example.com', payload, { scheme: 'bearer', credential: 'fixture-secret' })).rejects.toMatchObject({ code: 'a2a_agent_url_forbidden' });
  expect(fetch).not.toHaveBeenCalled();
  await sendToExternalAgent('http://example.com', payload);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('keeps the egress header and body identity on retries after current-tuple validation', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockRejectedValueOnce(new Error('remote accepted but response was lost'))
    .mockResolvedValue(Response.json({ jsonrpc: '2.0', id: 'retry', result: {} }));
  const validate = vi.fn().mockResolvedValue({ scheme: 'bearer', credential: 'current-token' });
  vi.stubGlobal('fetch', fetch);
  const result = sendToExternalAgent('https://example.com', payload, undefined, validate, 'a2ae_stable');
  const checked = expect(result).resolves.toMatchObject({ response: { id: 'retry' } });
  await vi.runAllTimersAsync(); await checked;
  expect(validate).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [, init] of fetch.mock.calls) {
    expect(init.headers).toMatchObject({ 'Idempotency-Key': 'a2ae_stable', authorization: 'Bearer current-token' });
    expect(JSON.parse(init.body)).toEqual(payload);
  }
});

it('does not fetch with the egress header when current tuple or credentialed URL validation fails', async () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  const gone = Object.assign(new Error('registration removed'), { status: 410, code: 'a2a_target_gone' });
  await expect(sendToExternalAgent('https://example.com', payload, undefined,
    async () => { throw gone; }, 'a2ae_stable')).rejects.toBe(gone);
  await expect(sendToExternalAgent('http://example.com', payload, undefined,
    async () => ({ scheme: 'bearer', credential: 'rotated-token' }), 'a2ae_stable'))
    .rejects.toMatchObject({ code: 'a2a_agent_url_forbidden' });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['TimeoutError', 'AbortError', 'TypeError'])('retries %s thrown while reading the response body', async name => {
  vi.useFakeTimers();
  const response = Response.json({});
  const readBody = vi.spyOn(response, 'json').mockRejectedValue(Object.assign(new Error('body interrupted'), { name }));
  const fetch = vi.fn().mockResolvedValueOnce(response).mockResolvedValue(Response.json({ jsonrpc: '2.0', id: 'retry', result: {} }));
  vi.stubGlobal('fetch', fetch);
  const checked = expect(sendToExternalAgent('https://example.com', payload)).resolves.toMatchObject({ response: { id: 'retry' } });
  await vi.runAllTimersAsync(); await checked;
  expect(readBody).toHaveBeenCalledOnce(); expect(fetch).toHaveBeenCalledTimes(2);
});

it('rejects private/loopback/FQDN-dot URLs in fetchAgentCard, healthCheckAgent, and sendToExternalAgent', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);

  for (const url of ['https://localhost./', 'http://127.0.0.1:9000', 'http://10.0.0.1']) {
    await expect(fetchAgentCard(url)).rejects.toMatchObject({ code: 'a2a_agent_url_forbidden', status: 400 });
    await expect(sendToExternalAgent(url, payload)).rejects.toMatchObject({ code: 'a2a_agent_url_forbidden', status: 400 });
    await expect(healthCheckAgent(url)).resolves.toBe(false);
  }

  expect(fetch).not.toHaveBeenCalled();
});

it('uses manual redirects and rejects 3xx responses in fetchAgentCard and healthCheckAgent', async () => {
  const fetch = vi.fn(async () => new Response(null, {
    status: 302,
    headers: { location: 'http://169.254.169.254/latest/meta-data/' },
  }));
  vi.stubGlobal('fetch', fetch);

  await expect(fetchAgentCard('https://peer.example/.well-known/agent-card.json'))
    .rejects.toMatchObject({ code: 'a2a_redirect_forbidden', status: 502 });
  await expect(healthCheckAgent('https://peer.example')).resolves.toBe(false);

  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [, init] of fetch.mock.calls) {
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  }
});

it('rejects private/loopback/FQDN-dot card endpoints in registerA2aAgent without creating proxy rows', async () => {
  const stack = makeNodeStack();
  const ws = await createWorkspace(stack.app, 'a2a-register-ssrf-ws');
  const fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);

  for (const url of ['http://127.0.0.1:8080/a2a', 'https://localhost./a2a', 'http://10.0.0.5/a2a']) {
    await expect(registerA2aAgent(stack.runtime.deps.db, ws.workspaceId, {
      agentCard: { name: 'priv', url, version: '1.0.0', skills: [{ name: 's' }] },
    })).rejects.toMatchObject({ code: 'a2a_agent_url_forbidden', status: 400 });
  }

  expect(fetchSpy).not.toHaveBeenCalled();
  expect(await stack.runtime.deps.db.select().from(a2aAgents).where(eq(a2aAgents.workspaceId, ws.workspaceId))).toEqual([]);
  expect(await stack.runtime.deps.db.select().from(agents).where(eq(agents.workspaceId, ws.workspaceId))).toEqual([]);
});

it('uses injected fetchImpl for fetchAgentCard and healthCheckAgent', async () => {
  const globalSpy = vi.fn(() => {
    throw new Error('globalThis.fetch should not be called');
  });
  vi.stubGlobal('fetch', globalSpy);

  const injected = vi.fn(async () => Response.json({
    name: 'peer',
    url: 'https://peer.example/a2a',
    version: '1.0.0',
    skills: [{ name: 'echo' }],
  }));

  await expect(fetchAgentCard('https://peer.example/.well-known/agent-card.json', injected))
    .resolves.toMatchObject({ name: 'peer' });
  await expect(healthCheckAgent('https://peer.example', injected)).resolves.toBe(true);
  expect(injected).toHaveBeenCalledTimes(2);
  expect(globalSpy).not.toHaveBeenCalled();
});
