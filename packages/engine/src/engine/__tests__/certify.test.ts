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
    const fetchSpy = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });
      return new Response('<html>secret internal redirect body</html>', {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const result = await runCertification('https://peer.example/a2a', 1);
    expect(result.passed).toBe(false);
    expect(calls.length).toBeGreaterThan(0);

    for (const call of calls) {
      expect(call.init?.redirect).toBe('manual');
      expect(call.init?.signal).toBeInstanceOf(AbortSignal);
    }

    const cardTest = result.tests.find((t) => t.id === 'agent_card');
    expect(cardTest?.passed).toBe(false);
    expect(cardTest?.details).toMatchObject({ status: 302, error: 'redirect_forbidden' });

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('secret internal redirect body');
    expect(serialized).not.toContain('169.254.169.254');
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
});
