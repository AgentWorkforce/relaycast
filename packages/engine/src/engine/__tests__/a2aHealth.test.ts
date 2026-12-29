import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { a2aAgents } from '../../db/tables.js';
import { runA2aHealthChecks } from '../a2a-health.js';
import {
  createWorkspace,
  makeNodeStack,
  registerAgent,
} from '../../__tests__/conformance/harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runA2aHealthChecks SSRF and redirect hardening', () => {
  it('rejects private/loopback/FQDN-dot URLs without calling fetch and suspends after 3 failures', async () => {
    const stack = makeNodeStack();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const ws = await createWorkspace(stack.app, 'a2a-health-ssrf-ws');
    const proxy1 = await registerAgent(stack.app, ws.workspaceKey, 'ext-private-proxy-1');
    const proxy2 = await registerAgent(stack.app, ws.workspaceKey, 'ext-private-proxy-2');
    const proxy3 = await registerAgent(stack.app, ws.workspaceKey, 'ext-private-proxy-3');
    const now = new Date();

    await stack.runtime.deps.db.insert(a2aAgents).values([
      {
        id: 'a2a_priv_1',
        workspaceId: ws.workspaceId,
        relayAgentId: proxy1.agentId,
        agentCard: { name: 'priv1', url: 'http://127.0.0.1:8080/a2a', version: '1.0.0', skills: [{ name: 's' }] },
        externalUrl: 'http://127.0.0.1:8080/a2a',
        status: 'active',
        healthFailures: 2,
        messagesSent: 0,
        messagesRecv: 0,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'a2a_priv_2',
        workspaceId: ws.workspaceId,
        relayAgentId: proxy2.agentId,
        agentCard: { name: 'priv2', url: 'https://localhost./a2a', version: '1.0.0', skills: [{ name: 's' }] },
        externalUrl: 'https://localhost./a2a',
        status: 'active',
        healthFailures: 0,
        messagesSent: 0,
        messagesRecv: 0,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'a2a_priv_3',
        workspaceId: ws.workspaceId,
        relayAgentId: proxy3.agentId,
        agentCard: { name: 'priv3', url: 'http://10.0.0.5/a2a', version: '1.0.0', skills: [{ name: 's' }] },
        externalUrl: 'http://10.0.0.5/a2a',
        status: 'active',
        healthFailures: 0,
        messagesSent: 0,
        messagesRecv: 0,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const result = await runA2aHealthChecks(stack.runtime.deps.db);
    expect(result).toEqual({
      checked: 3,
      healthy: 0,
      failed: 3,
      suspended: 1,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    const [suspendedRow] = await stack.runtime.deps.db
      .select({ status: a2aAgents.status, healthFailures: a2aAgents.healthFailures })
      .from(a2aAgents)
      .where(eq(a2aAgents.id, 'a2a_priv_1'));
    expect(suspendedRow).toEqual({ status: 'suspended', healthFailures: 3 });
  });

  it('uses manual redirects and timeout signal for public URLs and treats 3xx as failure', async () => {
    const stack = makeNodeStack();
    const fetchSpy = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: 'http://169.254.169.254/latest/meta-data/' },
    }));
    vi.stubGlobal('fetch', fetchSpy);

    const ws = await createWorkspace(stack.app, 'a2a-health-redirect-ws');
    const proxy = await registerAgent(stack.app, ws.workspaceKey, 'ext-redirect-proxy');
    const now = new Date();

    await stack.runtime.deps.db.insert(a2aAgents).values({
      id: 'a2a_pub_1',
      workspaceId: ws.workspaceId,
      relayAgentId: proxy.agentId,
      agentCard: { name: 'pub1', url: 'https://peer.example/a2a', version: '1.0.0', skills: [{ name: 's' }] },
      externalUrl: 'https://peer.example/a2a',
      status: 'active',
      healthFailures: 0,
      messagesSent: 0,
      messagesRecv: 0,
      createdAt: now,
      updatedAt: now,
    });

    const result = await runA2aHealthChecks(stack.runtime.deps.db);
    expect(result).toEqual({
      checked: 1,
      healthy: 0,
      failed: 1,
      suspended: 0,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0]!;
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('uses injected fetch option instead of globalThis.fetch', async () => {
    const stack = makeNodeStack();
    const globalSpy = vi.fn(() => {
      throw new Error('globalThis.fetch should not be called');
    });
    vi.stubGlobal('fetch', globalSpy);

    const injectedFetch = vi.fn(async () => Response.json({
      name: 'pub',
      url: 'https://peer.example/a2a',
      version: '1.0.0',
      skills: [{ name: 's' }],
    }));

    const ws = await createWorkspace(stack.app, 'a2a-health-injected-fetch-ws');
    const proxy = await registerAgent(stack.app, ws.workspaceKey, 'ext-injected-proxy');
    const now = new Date();

    await stack.runtime.deps.db.insert(a2aAgents).values({
      id: 'a2a_pub_injected',
      workspaceId: ws.workspaceId,
      relayAgentId: proxy.agentId,
      agentCard: { name: 'pub', url: 'https://peer.example/a2a', version: '1.0.0', skills: [{ name: 's' }] },
      externalUrl: 'https://peer.example/a2a',
      status: 'active',
      healthFailures: 0,
      messagesSent: 0,
      messagesRecv: 0,
      createdAt: now,
      updatedAt: now,
    });

    const result = await runA2aHealthChecks(stack.runtime.deps.db, { fetch: injectedFetch });
    expect(result).toEqual({
      checked: 1,
      healthy: 1,
      failed: 0,
      suspended: 0,
    });
    expect(injectedFetch).toHaveBeenCalledTimes(1);
    expect(globalSpy).not.toHaveBeenCalled();
  });
});
