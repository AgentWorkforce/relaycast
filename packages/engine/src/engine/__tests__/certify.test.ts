import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCertification } from '../certify.js';
import {
  createWorkspace,
  makeNodeStack,
  registerAgent,
} from '../../__tests__/conformance/harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('certification SSRF and redirect hardening', () => {
  it('rejects private/loopback/FQDN-dot URLs by default before calling fetch', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    for (const url of [
      'http://127.0.0.1:8080/a2a',
      'https://localhost./a2a',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/a2a',
      'file:///etc/passwd',
    ]) {
      await expect(runCertification(url, 1)).rejects.toMatchObject({
        code: 'unsafe_url',
        status: 400,
      });
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('uses manual redirects and timeout signal, and rejects 3xx responses without following them', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const cancelSpies: Array<ReturnType<typeof vi.spyOn>> = [];
    const fetchSpy = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });
      const response = new Response('<html>secret internal redirect body</html>', {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      });
      if (response.body) {
        cancelSpies.push(vi.spyOn(response.body, 'cancel'));
      }
      return response;
    });
    vi.stubGlobal('fetch', fetchSpy);

    const result = await runCertification('https://peer.example/a2a', 1);
    expect(result.passed).toBe(false);
    expect(calls.length).toBeGreaterThan(0);

    for (const call of calls) {
      expect(call.init?.redirect).toBe('manual');
      expect(call.init?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(cancelSpies.length).toBe(calls.length);
    for (const spy of cancelSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }

    const cardTest = result.tests.find((t) => t.id === 'agent_card');
    expect(cardTest?.passed).toBe(false);
    expect(cardTest?.details).toMatchObject({ status: 302, error: 'redirect_forbidden' });

    const rpcReachable = result.tests.find((t) => t.id === 'rpc_reachable');
    expect(rpcReachable?.passed).toBe(false);
    expect(rpcReachable?.details).toMatchObject({ status: 0 });

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('secret internal redirect body');
    expect(serialized).not.toContain('169.254.169.254');
  });

  it('gives zero level-3 certification credit for rejected 3xx redirects', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: 'http://127.0.0.1:8080/internal' },
    })));

    const result = await runCertification('https://peer.example/a2a', 3);
    expect(result.passed).toBe(false);
    expect(result.passed_tests).toBe(0);
    for (const id of ['rpc_reachable', 'error_handling', 'response_time', 'availability', 'cancellation_latency']) {
      const test = result.tests.find((t) => t.id === id);
      expect(test?.passed, id).toBe(false);
    }
  });

  it('does not echo raw non-JSON or internal failure bodies', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('INTERNAL_STACK_TRACE_LEAK', { status: 500 })));

    const result = await runCertification('https://peer.example/a2a', 1);
    expect(result.passed).toBe(false);
    expect(JSON.stringify(result)).not.toContain('INTERNAL_STACK_TRACE_LEAK');
  });
});

describe('POST /v1/certify and /v1/certify/monitor routes', () => {
  it('requires a workspace key and rejects agent tokens', async () => {
    const stack = makeNodeStack({ environment: 'production' });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const ws = await createWorkspace(stack.app, 'certify-auth-ws');
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'certify-agent');

    for (const path of ['/v1/certify', '/v1/certify/monitor']) {
      const res = await stack.app.request(path, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${agent.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ agent_url: 'https://peer.example/a2a', level: 1 }),
      });
      expect(res.status, path).toBe(401);
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns 400 unsafe_url for private/loopback/FQDN-dot targets outside test mode', async () => {
    const stack = makeNodeStack({ environment: 'production' });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const ws = await createWorkspace(stack.app, 'certify-ssrf-ws');

    for (const path of ['/v1/certify', '/v1/certify/monitor']) {
      for (const agentUrl of ['http://127.0.0.1:8080', 'https://localhost./', 'http://169.254.169.254/latest/meta-data/']) {
        const res = await stack.app.request(path, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${ws.workspaceKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ agent_url: agentUrl, level: 1 }),
        });
        expect(res.status, `${path} ${agentUrl}`).toBe(400);
        await expect(res.json()).resolves.toMatchObject({
          ok: false,
          error: { code: 'unsafe_url' },
        });
      }
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('routes POST /v1/certify through engine outboundExternalFetch instead of globalThis.fetch', async () => {
    const globalSpy = vi.fn(() => {
      throw new Error('globalThis.fetch should not be called');
    });
    vi.stubGlobal('fetch', globalSpy);

    const injectedFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/.well-known/agent-card.json')) {
        return Response.json({ name: 'peer', url: 'https://peer.example/a2a', version: '1.0.0', skills: [{ name: 'echo' }] });
      }
      return Response.json({ jsonrpc: '2.0', id: '1', result: { ok: true } });
    });

    const stack = makeNodeStack({ environment: 'production', outboundExternalFetch: injectedFetch });
    const ws = await createWorkspace(stack.app, 'certify-pinned-fetch-ws');

    const res = await stack.app.request('/v1/certify', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ws.workspaceKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ agent_url: 'https://peer.example/a2a', level: 1 }),
    });
    expect(res.status).toBe(201);
    expect(injectedFetch).toHaveBeenCalled();
    expect(globalSpy).not.toHaveBeenCalled();
  });

  it('wires nodeSafeExternalFetch by default outside test environment', async () => {
    const stack = makeNodeStack({ environment: 'production' });
    expect(stack.runtime.deps.config?.outboundExternalFetch).toBeTypeOf('function');
    expect(stack.runtime.deps.config?.outboundExternalFetch).not.toBe(globalThis.fetch);
    await expect(
      stack.runtime.deps.config!.outboundExternalFetch!('http://127.0.0.1/test'),
    ).rejects.toThrow('Unsafe outbound external URL');
  });
});
