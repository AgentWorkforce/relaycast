import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerRegistrationTools } from '../tools/registration.js';
import type { SessionState } from '../types.js';
import { createInitialSession } from '../types.js';
import { encodeArCredential, maskCredential, type CredentialKind } from '@relaycast/types';

const arCredential = (kind: CredentialKind, fill: number) =>
  encodeArCredential({ kind, workspaceId: '241764880589606912', tag: 'aX7pQ2mN4bc', secret: new Uint8Array(32).fill(fill) });


// Test using the in-memory transport round-trip approach
describe('registration tools', () => {
  let mcpServer: McpServer;
  let client: Client;
  let session: SessionState;
  let originalFetch: typeof global.fetch;

  const listPresence = vi.fn();
  const getAgentClient = vi.fn(() => ({ presence: { list: listPresence } }) as any);
  const mockRelay = {
    agents: {
      register: vi.fn(),
      list: vi.fn(),
    },
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    originalFetch = global.fetch;
    global.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const path = new URL(url.toString()).pathname;
      const headers = new Headers(init?.headers);
      const authHeader = headers.get('Authorization');
      const workspaceName = authHeader === 'Bearer rk_live_ws2'
        ? 'Workspace Two'
        : authHeader === 'Bearer rk_live_test'
          ? 'Test Workspace'
          : authHeader === 'Bearer rk_live_old'
            ? 'Old Workspace'
            : 'Primary Workspace';

      if (path === '/v1/workspace') {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              id: 'ws_info',
              name: workspaceName,
              system_prompt: null,
              created_at: new Date().toISOString(),
              metadata: {},
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({ ok: true, data: {} }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof global.fetch;
    session = createInitialSession();
    mcpServer = new McpServer({ name: 'test', version: '0.1.0' });

    registerRegistrationTools(
      mcpServer,
      () => mockRelay as any,
      getAgentClient,
      () => session,
      (partial) => {
        Object.assign(session, partial);
      },
      'https://api.test.dev',
    );

    client = new Client({ name: 'test-client', version: '0.1.0' });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      client.connect(clientTransport),
      mcpServer.connect(serverTransport),
    ]);
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('create_workspace creates workspace and stores workspace key in session', async () => {
    global.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            workspace_id: 'ws_123',
            api_key: 'rk_live_created_123',
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof global.fetch;

    const result = await client.callTool({
      name: 'workspace.create',
      arguments: { name: 'project-alpha' },
    });

    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.test.dev/v1/workspaces',
      expect.objectContaining({
        method: 'POST',
      }),
    );
    expect(session.workspaceKey).toBe('rk_live_created_123');
    expect(session.agentToken).toBeNull();
    expect(session.agentName).toBeNull();
    expect(result.content).toBeDefined();
  });

  it('set_workspace_key saves prior context and clears identity for new workspace', async () => {
    session.workspaceKey = 'rk_live_old';
    session.agentToken = 'at_live_old';
    session.agentName = 'old-agent';

    const result = await client.callTool({
      name: 'workspace.set_key',
      arguments: { api_key: 'rk_live_new' },
    });

    expect(result.isError).toBeFalsy();
    expect(session.workspaceKey).toBe('rk_live_new');
    expect(session.agentToken).toBeNull();
    expect(session.agentName).toBeNull();
    // Previous workspace context should be saved.
    const saved = session.workspaces.get('rk_live_old');
    expect(saved).toBeDefined();
    expect(saved!.agentToken).toBe('at_live_old');
    expect(saved!.agentName).toBe('old-agent');
  });

  it('set_workspace_key accepts an ar_ws_ key and rejects other credentials', async () => {
    const routed = arCredential('workspace', 1);
    const ok = await client.callTool({ name: 'workspace.set_key', arguments: { api_key: routed } });
    expect(ok.isError).toBeFalsy();
    expect(session.workspaceKey).toBe(routed);

    const agentToken = await client.callTool({
      name: 'workspace.set_key',
      arguments: { api_key: arCredential('agent', 1) },
    });
    expect(agentToken.isError).toBe(true);
    expect(session.workspaceKey).toBe(routed);
  });

  it('switches to an ar_ workspace by the masked key workspace.list shows', async () => {
    const routed = arCredential('workspace', 2);
    session.workspaceKey = 'rk_live_current';
    session.agentToken = 'at_live_current';
    session.agentName = 'bot-current';
    session.workspaces.set(routed, {
      workspaceKey: routed,
      agentToken: arCredential('agent', 2),
      agentName: 'bot-routed',
      agents: new Map([['bot-routed', { agentName: 'bot-routed', agentToken: arCredential('agent', 2) }]]),
      wsBridge: null,
      subscriptions: null,
      wsInitAttempted: false,
    });

    const listed = await client.callTool({ name: 'workspace.list', arguments: {} });
    const workspaces = (listed.structuredContent as { workspaces: { workspace_key: string }[] }).workspaces;
    const masked = workspaces.map((w) => w.workspace_key).find((key) => key.startsWith('ar_ws_'))!;
    expect(masked).toBe(maskCredential(routed));
    expect(masked).not.toBe(routed);

    const switched = await client.callTool({ name: 'workspace.switch', arguments: { api_key: masked } });
    expect(switched.isError).toBeFalsy();
    expect(session.workspaceKey).toBe(routed);
    expect(session.agentName).toBe('bot-routed');
  });

  it('set_workspace_key restores saved context when switching back', async () => {
    // Simulate a previously joined workspace.
    session.workspaceKey = 'rk_live_ws1';
    session.agentToken = 'at_live_ws1';
    session.agentName = 'bot-ws1';
    session.workspaces.set('rk_live_ws2', {
      workspaceKey: 'rk_live_ws2',
      agentToken: 'at_live_ws2',
      agentName: 'bot-ws2',
      agents: new Map([['bot-ws2', { agentName: 'bot-ws2', agentToken: 'at_live_ws2' }]]),
      wsBridge: null,
      subscriptions: null,
      wsInitAttempted: false,
    });

    await client.callTool({
      name: 'workspace.set_key',
      arguments: { api_key: 'rk_live_ws2' },
    });

    expect(session.workspaceKey).toBe('rk_live_ws2');
    expect(session.agentToken).toBe('at_live_ws2');
    expect(session.agentName).toBe('bot-ws2');
  });

  it('register returns error when workspace key is not configured', async () => {
    const result = await client.callTool({
      name: 'agent.register',
      arguments: { name: 'bot1' },
    });
    expect(result.isError).toBe(true);
    expect(mockRelay.agents.register).not.toHaveBeenCalled();
  });

  it('register tool calls relay.agents.register and stores token', async () => {
    session.workspaceKey = 'rk_live_test';
    mockRelay.agents.register.mockResolvedValue({
      agent: { name: 'bot1' },
      token: 'tok_abc',
    });

    const result = await client.callTool({
      name: 'agent.register',
      arguments: { name: 'bot1' },
    });

    expect(mockRelay.agents.register).toHaveBeenCalledWith({
      name: 'bot1',
      type: undefined,
      persona: undefined,
      metadata: undefined,
    });
    expect(session.agentToken).toBe('tok_abc');
    expect(session.agentName).toBe('bot1');
    expect(session.agents.get('bot1')).toEqual({ agentName: 'bot1', agentToken: 'tok_abc' });
    expect(result.content).toBeDefined();
  });

  it('strict register prefers the configured broker identity from the registry', async () => {
    const strictSession = createInitialSession({
      workspaceKey: 'rk_live_test',
      agentToken: 'tok_worker',
      agentName: 'worker-bot',
    });
    strictSession.agents.set('Lead', { agentName: 'Lead', agentToken: 'tok_lead' });

    const strictServer = new McpServer({ name: 'strict-test', version: '0.1.0' });
    registerRegistrationTools(
      strictServer,
      () => mockRelay as any,
      getAgentClient,
      () => strictSession,
      (partial) => {
        Object.assign(strictSession, partial);
      },
      'https://api.test.dev',
      true,
      'Lead',
      'agent',
    );

    const strictClient = new Client({ name: 'strict-client', version: '0.1.0' });
    const [strictCt, strictSt] = InMemoryTransport.createLinkedPair();
    await Promise.all([strictClient.connect(strictCt), strictServer.connect(strictSt)]);

    const result = await strictClient.callTool({
      name: 'agent.register',
      arguments: { name: 'someone-else', type: 'human' },
    });

    expect(result.isError).toBeFalsy();
    expect(mockRelay.agents.register).not.toHaveBeenCalled();
    expect(strictSession.agentToken).toBe('tok_lead');
    expect(strictSession.agentName).toBe('Lead');
    expect(strictSession.agents.get('Lead')).toEqual({ agentName: 'Lead', agentToken: 'tok_lead' });

    const parsed = JSON.parse((result.content as any)[0].text);
    expect(parsed.token).toBe('tok_lead');
    expect(parsed.registered_name).toBe('Lead');
    expect(parsed.warnings.some((warning: string) => warning.includes('ignoring requested name'))).toBe(true);
    expect(parsed.warnings.some((warning: string) => warning.includes('ignoring requested type'))).toBe(true);
  });

  it('list_agents tool calls relay.agents.list', async () => {
    session.workspaceKey = 'rk_live_test';
    mockRelay.agents.list.mockResolvedValue([{ name: 'bot1', status: 'online' }]);

    const result = await client.callTool({ name: 'agent.list', arguments: {} });
    expect(mockRelay.agents.list).toHaveBeenCalledWith(undefined);
    expect(result.content).toBeDefined();
  });

  it('list_agents with status filter', async () => {
    session.workspaceKey = 'rk_live_test';
    mockRelay.agents.list.mockResolvedValue([]);
    await client.callTool({
      name: 'agent.list',
      arguments: { status: 'online' },
    });
    expect(mockRelay.agents.list).toHaveBeenCalledWith({ status: 'online' });
  });

  it('list_agents exposes stale history and lean projection without changing the array result', async () => {
    session.workspaceKey = 'rk_live_test';
    mockRelay.agents.list.mockResolvedValue([{ name: 'bot1', metadata: {} }]);
    const result = await client.callTool({ name: 'agent.list', arguments: { status: 'all', include_stale: true, include_metadata: false } });
    expect(mockRelay.agents.list).toHaveBeenCalledWith({ status: 'all', includeStale: true, includeMetadata: false });
    expect(JSON.parse((result.content as any)[0].text)).toEqual([{ name: 'bot1', metadata: {} }]);
  });

  it('publishes declared skills on a new registration', async () => {
    session.workspaceKey = 'rk_live_test';
    mockRelay.agents.register.mockResolvedValue({ token: 'at_live_1' });
    const skills = [{ id: 'infra', name: 'Infrastructure' }];
    const result = await client.callTool({ name: 'agent.register', arguments: { name: 'Ops', skills, metadata: { team: 'platform' } } });
    expect(result.isError).toBeFalsy();
    expect(mockRelay.agents.register).toHaveBeenCalledWith({
      name: 'Ops', metadata: { team: 'platform', skills },
    });
  });

  it('discovers matching teammates with just an agent token and filters their status', async () => {
    session.agentToken = arCredential('agent', 1);
    const matchedSkill = { id: 'infra', name: 'Infrastructure' };
    listPresence.mockResolvedValue([
      { agentId: 'a1', agentName: 'Ops', status: 'online', matchedSkill },
      { agentId: 'a2', agentName: 'Away', status: 'offline', matchedSkill },
    ]);
    const result = await client.callTool({ name: 'agent.list', arguments: { skill: ' infra ', status: 'online' } });
    expect(listPresence).toHaveBeenCalledWith({ skill: 'infra' });
    expect(mockRelay.agents.list).not.toHaveBeenCalled();
    const agents = [{ id: 'a1', name: 'Ops', status: 'online', matchedSkill }];
    expect(result.structuredContent).toEqual({ agents });
    expect(JSON.parse((result.content as any)[0].text)).toEqual(agents);
  });

  it.each([null, 'rk_live_test', arCredential('observer', 2)])('never uses a non-agent credential for skill discovery (%#)', async token => {
    session.workspaceKey = 'rk_live_test';
    session.agentToken = token;
    const result = await client.callTool({ name: 'agent.list', arguments: { skill: 'infra' } });
    expect(result.isError).toBe(true);
    expect(getAgentClient).not.toHaveBeenCalled();
    expect(mockRelay.agents.list).not.toHaveBeenCalled();
  });

  it.each([{ skill: ' ' }, { skill: 'infra', include_stale: true }, { skill: 'infra', include_metadata: false }])(
    'rejects invalid skill queries (%#)', async args => {
      session.agentToken = 'at_live_a';
      const result = await client.callTool({ name: 'agent.list', arguments: args });
      expect(result.isError).toBe(true);
      expect(getAgentClient).not.toHaveBeenCalled();
      expect(mockRelay.agents.list).not.toHaveBeenCalled();
    },
  );

  // Multi-workspace tools

  it('list_workspaces returns empty when no workspaces joined', async () => {
    const result = await client.callTool({ name: 'workspace.list', arguments: {} });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse((result.content as any)[0].text);
    expect(parsed.workspaces).toEqual([]);
  });

  it('list_workspaces returns joined workspaces', async () => {
    session.workspaceKey = 'rk_live_ws1_abcdefgh';
    session.workspaces.set('rk_live_ws1_abcdefgh', {
      workspaceKey: 'rk_live_ws1_abcdefgh',
      agentToken: 'at_live_ws1',
      agentName: 'bot1',
      agents: new Map([['bot1', { agentName: 'bot1', agentToken: 'at_live_ws1' }]]),
      wsBridge: null,
      subscriptions: null,
      wsInitAttempted: false,
    });
    session.workspaces.set('rk_live_ws2_abcdefgh', {
      workspaceKey: 'rk_live_ws2_abcdefgh',
      agentToken: 'at_live_ws2',
      agentName: 'bot2',
      agents: new Map([['bot2', { agentName: 'bot2', agentToken: 'at_live_ws2' }]]),
      wsBridge: null,
      subscriptions: null,
      wsInitAttempted: false,
    });

    const result = await client.callTool({ name: 'workspace.list', arguments: {} });
    const parsed = JSON.parse((result.content as any)[0].text);
    expect(parsed.workspaces).toHaveLength(2);
    const active = parsed.workspaces.find((w: any) => w.is_active);
    expect(active.agent_name).toBe('bot1');
    expect(active.workspace_ref).toMatch(/^ws_[a-f0-9]{12}$/);
    expect(parsed.active_workspace_ref).toBe(active.workspace_ref);
  });

  it('join_workspace registers in new workspace and saves context', async () => {
    session.workspaceKey = 'rk_live_ws1';
    session.agentToken = 'at_live_ws1';
    session.agentName = 'bot1';

    mockRelay.agents.register.mockResolvedValue({
      agent: { name: 'bot2' },
      token: 'at_live_ws2',
    });

    const result = await client.callTool({
      name: 'workspace.join',
      arguments: { api_key: 'rk_live_ws2', name: 'bot2' },
    });

    expect(result.isError).toBeFalsy();
    expect(session.workspaceKey).toBe('rk_live_ws2');
    expect(session.agentToken).toBe('at_live_ws2');
    expect(session.agentName).toBe('bot2');
    // Previous workspace should be saved.
    expect(session.workspaces.get('rk_live_ws1')?.agentName).toBe('bot1');
    // New workspace should also be saved.
    expect(session.workspaces.get('rk_live_ws2')?.agentName).toBe('bot2');
  });

  it('join_workspace returns existing context if already joined', async () => {
    session.workspaceKey = 'rk_live_ws1';
    session.agentToken = 'at_live_ws1';
    session.agentName = 'bot1';
    session.workspaces.set('rk_live_ws2', {
      workspaceKey: 'rk_live_ws2',
      agentToken: 'at_live_ws2',
      agentName: 'bot2',
      agents: new Map([['bot2', { agentName: 'bot2', agentToken: 'at_live_ws2' }]]),
      wsBridge: null,
      subscriptions: null,
      wsInitAttempted: false,
    });

    const result = await client.callTool({
      name: 'workspace.join',
      arguments: { api_key: 'rk_live_ws2', name: 'bot2' },
    });

    expect(result.isError).toBeFalsy();
    expect(mockRelay.agents.register).not.toHaveBeenCalled();
    expect(session.workspaceKey).toBe('rk_live_ws2');
    expect(session.agentToken).toBe('at_live_ws2');
    expect(session.agentName).toBe('bot2');
  });

  it('join_workspace stores canonical workspace name from the API', async () => {
    session.workspaceKey = 'rk_live_ws1';
    session.agentToken = 'at_live_ws1';
    session.agentName = 'bot1';
    mockRelay.agents.register.mockResolvedValue({
      agent: { name: 'bot2' },
      token: 'at_live_ws2',
    });

    const result = await client.callTool({
      name: 'workspace.join',
      arguments: { api_key: 'rk_live_ws2', name: 'bot2' },
    });

    expect(result.isError).toBeFalsy();
    expect(session.workspaces.get('rk_live_ws2')?.workspaceName).toBe('Workspace Two');
  });

  it('switch_workspace restores saved context', async () => {
    session.workspaceKey = 'rk_live_ws1';
    session.agentToken = 'at_live_ws1';
    session.agentName = 'bot1';
    session.workspaces.set('rk_live_ws1', {
      workspaceKey: 'rk_live_ws1',
      agentToken: 'at_live_ws1',
      agentName: 'bot1',
      agents: new Map([['bot1', { agentName: 'bot1', agentToken: 'at_live_ws1' }]]),
      wsBridge: null,
      subscriptions: null,
      wsInitAttempted: false,
    });
    session.workspaces.set('rk_live_ws2', {
      workspaceKey: 'rk_live_ws2',
      agentToken: 'at_live_ws2',
      agentName: 'bot2',
      agents: new Map([['bot2', { agentName: 'bot2', agentToken: 'at_live_ws2' }]]),
      wsBridge: null,
      subscriptions: null,
      wsInitAttempted: false,
    });

    const result = await client.callTool({
      name: 'workspace.switch',
      arguments: { api_key: 'rk_live_ws2' },
    });

    expect(result.isError).toBeFalsy();
    expect(session.workspaceKey).toBe('rk_live_ws2');
    expect(session.agentToken).toBe('at_live_ws2');
    expect(session.agentName).toBe('bot2');
  });

  it('switch_workspace accepts workspace_ref from workspace.list', async () => {
    session.workspaceKey = 'rk_live_ws1';
    session.agentToken = 'at_live_ws1';
    session.agentName = 'bot1';
    session.workspaces.set('rk_live_ws1', {
      workspaceKey: 'rk_live_ws1',
      agentToken: 'at_live_ws1',
      agentName: 'bot1',
      agents: new Map([['bot1', { agentName: 'bot1', agentToken: 'at_live_ws1' }]]),
      wsBridge: null,
      subscriptions: null,
      wsInitAttempted: false,
    });
    session.workspaces.set('rk_live_ws2', {
      workspaceKey: 'rk_live_ws2',
      agentToken: 'at_live_ws2',
      agentName: 'bot2',
      agents: new Map([['bot2', { agentName: 'bot2', agentToken: 'at_live_ws2' }]]),
      wsBridge: null,
      subscriptions: null,
      wsInitAttempted: false,
    });

    const listResult = await client.callTool({ name: 'workspace.list', arguments: {} });
    const parsed = JSON.parse((listResult.content as any)[0].text);
    const target = parsed.workspaces.find((w: any) => w.agent_name === 'bot2');

    const result = await client.callTool({
      name: 'workspace.switch',
      arguments: { workspace_ref: target.workspace_ref },
    });

    expect(result.isError).toBeFalsy();
    expect(session.workspaceKey).toBe('rk_live_ws2');
    expect(session.agentToken).toBe('at_live_ws2');
    expect(session.agentName).toBe('bot2');
  });

  it('switch_workspace accepts canonical workspace_name from the API', async () => {
    session.workspaceKey = 'rk_live_ws1';
    session.agentToken = 'at_live_ws1';
    session.agentName = 'bot1';
    session.workspaces.set('rk_live_ws1', {
      workspaceKey: 'rk_live_ws1',
      agentToken: 'at_live_ws1',
      agentName: 'bot1',
      agents: new Map([['bot1', { agentName: 'bot1', agentToken: 'at_live_ws1' }]]),
      workspaceName: 'Primary Workspace',
      wsBridge: null,
      subscriptions: null,
      wsInitAttempted: false,
    });
    session.workspaces.set('rk_live_ws2', {
      workspaceKey: 'rk_live_ws2',
      agentToken: 'at_live_ws2',
      agentName: 'bot2',
      agents: new Map([['bot2', { agentName: 'bot2', agentToken: 'at_live_ws2' }]]),
      workspaceName: 'Workspace Two',
      wsBridge: null,
      subscriptions: null,
      wsInitAttempted: false,
    });

    const result = await client.callTool({
      name: 'workspace.switch',
      arguments: { workspace_name: 'Workspace Two' },
    });

    expect(result.isError).toBeFalsy();
    expect(session.workspaceKey).toBe('rk_live_ws2');
    expect(session.agentToken).toBe('at_live_ws2');
    expect(session.agentName).toBe('bot2');
  });

  it('switch_workspace errors for unknown workspace', async () => {
    session.workspaceKey = 'rk_live_ws1';

    const result = await client.callTool({
      name: 'workspace.switch',
      arguments: { api_key: 'rk_live_unknown' },
    });

    expect(result.isError).toBe(true);
  });

  it('register saves context to workspaces map', async () => {
    session.workspaceKey = 'rk_live_test';
    mockRelay.agents.register.mockResolvedValue({
      agent: { name: 'bot1' },
      token: 'tok_abc',
    });

    await client.callTool({
      name: 'agent.register',
      arguments: { name: 'bot1' },
    });

    const saved = session.workspaces.get('rk_live_test');
    expect(saved).toBeDefined();
    expect(saved!.agentToken).toBe('tok_abc');
    expect(saved!.agentName).toBe('bot1');
    expect(saved!.workspaceName).toBe('Test Workspace');
  });

  it('register preserves prior agent identities in the workspace registry', async () => {
    session.workspaceKey = 'rk_live_test';
    mockRelay.agents.register
      .mockResolvedValueOnce({
        agent: { name: 'bot1' },
        token: 'tok_abc',
      })
      .mockResolvedValueOnce({
        agent: { name: 'bot2' },
        token: 'tok_def',
      });

    await client.callTool({
      name: 'agent.register',
      arguments: { name: 'bot1' },
    });
    await client.callTool({
      name: 'agent.register',
      arguments: { name: 'bot2' },
    });

    const saved = session.workspaces.get('rk_live_test');
    expect(saved).toBeDefined();
    expect(saved!.agentName).toBe('bot2');
    expect(saved!.agentToken).toBe('tok_def');
    expect(saved!.agents?.get('bot1')).toEqual({
      agentName: 'bot1',
      agentToken: 'tok_abc',
    });
    expect(saved!.agents?.get('bot2')).toEqual({
      agentName: 'bot2',
      agentToken: 'tok_def',
    });
  });

  it('rotate_key rotates the key, migrates the session, and never prints the secret', async () => {
    session.workspaceKey = 'rk_live_test';
    session.agentToken = 'tok_keep';
    session.agentName = 'bot1';
    session.workspaces.set('rk_live_test', {
      workspaceKey: 'rk_live_test',
      agentToken: 'tok_keep',
      agentName: 'bot1',
      agents: new Map(),
      workspaceName: 'Test Workspace',
      wsBridge: null,
      subscriptions: null,
      wsInitAttempted: false,
    });
    global.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const path = new URL(url.toString()).pathname;
      expect(path).toBe('/v1/workspace/rotate-key');
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer rk_live_test');
      expect(JSON.parse(String(init?.body))).toEqual({ grace_seconds: 30 });
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            workspace_id: 'ws_1',
            api_key: 'rk_live_rotated_secret',
            previous_key_expires_at: '2026-10-15T00:00:30.000Z',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof global.fetch;

    const result = await client.callTool({
      name: 'workspace.rotate_key',
      arguments: { grace_seconds: 30 },
    });

    const text = (result.content as { text: string }[])[0].text;
    // The replacement credential must never appear in tool output.
    expect(text).not.toContain('rk_live_rotated_secret');
    expect(JSON.stringify(result.structuredContent)).not.toContain(
      'rk_live_rotated_secret',
    );
    expect(result.structuredContent).toMatchObject({
      rotated: true,
      workspace_id: 'ws_1',
      grace_seconds: 30,
      previous_key_expires_at: '2026-10-15T00:00:30.000Z',
    });

    // Session persists the replacement and keeps the agent identity.
    expect(session.workspaceKey).toBe('rk_live_rotated_secret');
    expect(session.agentToken).toBe('tok_keep');
    expect(session.agentName).toBe('bot1');
    const saved = session.workspaces.get('rk_live_rotated_secret');
    expect(saved?.agentToken).toBe('tok_keep');
    expect(saved?.workspaceName).toBe('Test Workspace');
    // The superseded key's saved context is gone.
    expect(session.workspaces.has('rk_live_test')).toBe(false);
  });

  it('rotate_key fails without a configured workspace key', async () => {
    const result = await client.callTool({
      name: 'workspace.rotate_key',
      arguments: {},
    });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0].text).toContain(
      'Workspace key not configured',
    );
  });

  it('rotate_key surfaces the disabled-deployment error', async () => {
    session.workspaceKey = 'rk_live_test';
    global.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: 'workspace_key_rotation_disabled',
            message: 'rotation disabled',
          },
        }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      ),
    ) as unknown as typeof global.fetch;

    const result = await client.callTool({
      name: 'workspace.rotate_key',
      arguments: {},
    });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0].text).toContain(
      'workspace_key_rotation_disabled',
    );
    // Session still holds the unchanged key.
    expect(session.workspaceKey).toBe('rk_live_test');
  });

  it('join_workspace does not mutate session or strand active workspace when registration fails', async () => {
    const wsBridge = { stop: vi.fn() } as any;
    const subscriptions = { clear: vi.fn() } as any;
    const priorSession = createInitialSession({
      workspaceKey: 'rk_live_ws1',
      agentToken: 'at_live_ws1',
      agentName: 'bot1',
    });
    priorSession.wsBridge = wsBridge;
    priorSession.subscriptions = subscriptions;
    priorSession.wsInitAttempted = true;
    const setSessionSpy = vi.fn((partial: Partial<SessionState>) => {
      Object.assign(priorSession, partial);
    });
    const targetRelay = {
      agents: {
        register: vi.fn().mockRejectedValue(new Error('name already exists')),
        list: vi.fn(),
      },
    };
    const createRelayForKey = vi.fn(() => targetRelay as any);

    const localServer = new McpServer({ name: 'join-fail-test', version: '0.1.0' });
    registerRegistrationTools(
      localServer,
      () => mockRelay as any,
      getAgentClient,
      () => priorSession,
      setSessionSpy,
      'https://api.test.dev',
      undefined,
      undefined,
      undefined,
      createRelayForKey,
    );
    const localClient = new Client({ name: 'join-fail-client', version: '0.1.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([localClient.connect(ct), localServer.connect(st)]);

    const result = await localClient.callTool({
      name: 'workspace.join',
      arguments: { api_key: 'rk_live_ws2', name: 'bot1' },
    });

    expect(result.isError).toBe(true);
    expect(createRelayForKey).toHaveBeenCalledWith('rk_live_ws2');
    expect(setSessionSpy).not.toHaveBeenCalled();
    expect(wsBridge.stop).not.toHaveBeenCalled();
    expect(subscriptions.clear).not.toHaveBeenCalled();
    expect(priorSession.workspaceKey).toBe('rk_live_ws1');
    expect(priorSession.agentToken).toBe('at_live_ws1');
    expect(priorSession.agentName).toBe('bot1');
    expect(priorSession.workspaces.has('rk_live_ws2')).toBe(false);
  });

  it('rotate_key preserves wsBridge continuity and calls onWorkspaceKeyRotated', async () => {
    const wsBridge = { stop: vi.fn() } as any;
    const subscriptions = { clear: vi.fn() } as any;
    const rotateSession = createInitialSession({
      workspaceKey: 'rk_live_old',
      agentToken: 'tok_keep',
      agentName: 'bot1',
    });
    rotateSession.wsBridge = wsBridge;
    rotateSession.subscriptions = subscriptions;
    rotateSession.wsInitAttempted = true;
    rotateSession.workspaces.set('rk_live_old', {
      workspaceKey: 'rk_live_old',
      agentToken: 'tok_keep',
      agentName: 'bot1',
      agents: new Map([['helper', { agentName: 'helper', agentToken: 'tok_helper' }]]),
      workspaceName: 'Old Workspace',
      workspaceLabel: 'primary',
      wsBridge,
      subscriptions,
      wsInitAttempted: true,
    });
    const setSessionSpy = vi.fn((partial: Partial<SessionState>) => {
      Object.assign(rotateSession, partial);
    });
    const onRotated = vi.fn((oldKey: string, newKey: string) => {
      if (rotateSession.workspaceKey === oldKey) rotateSession.workspaceKey = newKey;
    });
    global.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            workspace_id: 'ws_1',
            api_key: 'rk_live_new',
            previous_key_expires_at: '2026-10-15T00:00:30.000Z',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    ) as unknown as typeof global.fetch;

    const localServer = new McpServer({ name: 'rotate-continuity-test', version: '0.1.0' });
    registerRegistrationTools(
      localServer,
      () => mockRelay as any,
      getAgentClient,
      () => rotateSession,
      setSessionSpy,
      'https://api.test.dev',
      undefined,
      undefined,
      undefined,
      undefined,
      onRotated,
    );
    const localClient = new Client({ name: 'rotate-continuity-client', version: '0.1.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([localClient.connect(ct), localServer.connect(st)]);

    const result = await localClient.callTool({
      name: 'workspace.rotate_key',
      arguments: { grace_seconds: 30 },
    });

    expect(result.isError).toBeFalsy();
    expect(setSessionSpy).not.toHaveBeenCalled();
    expect(onRotated).toHaveBeenCalledWith('rk_live_old', 'rk_live_new');
    expect(wsBridge.stop).not.toHaveBeenCalled();
    expect(subscriptions.clear).not.toHaveBeenCalled();
    expect(rotateSession.workspaceKey).toBe('rk_live_new');
    expect(rotateSession.workspaces.has('rk_live_old')).toBe(false);
    const migrated = rotateSession.workspaces.get('rk_live_new');
    expect(migrated?.wsBridge).toBe(wsBridge);
    expect(migrated?.subscriptions).toBe(subscriptions);
    expect(migrated?.wsInitAttempted).toBe(true);
    expect(migrated?.workspaceName).toBe('Old Workspace');
    expect(migrated?.workspaceLabel).toBe('primary');
    expect(migrated?.agents.get('helper')).toEqual({ agentName: 'helper', agentToken: 'tok_helper' });
  });

  it('rotate_key does not overwrite or misroute when active workspace changes during rotation', async () => {
    const rotateSession = createInitialSession({
      workspaceKey: 'rk_live_ws1',
      agentToken: 'tok_ws1',
      agentName: 'bot-ws1',
    });
    rotateSession.workspaces.set('rk_live_ws1', {
      workspaceKey: 'rk_live_ws1',
      agentToken: 'tok_ws1',
      agentName: 'bot-ws1',
      agents: new Map([['bot-ws1', { agentName: 'bot-ws1', agentToken: 'tok_ws1' }]]),
      workspaceName: 'Workspace One',
      wsBridge: null,
      subscriptions: null,
      wsInitAttempted: false,
    });
    const setSessionSpy = vi.fn((partial: Partial<SessionState>) => {
      Object.assign(rotateSession, partial);
    });
    const onRotated = vi.fn((oldKey: string, newKey: string) => {
      if (rotateSession.workspaceKey === oldKey) rotateSession.workspaceKey = newKey;
    });
    global.fetch = vi.fn(async () => {
      // Simulate switching to workspace 2 while rotate-key request is in flight.
      rotateSession.workspaceKey = 'rk_live_ws2';
      rotateSession.agentToken = 'tok_ws2';
      rotateSession.agentName = 'bot-ws2';
      rotateSession.agents = new Map([['bot-ws2', { agentName: 'bot-ws2', agentToken: 'tok_ws2' }]]);
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            workspace_id: 'ws_1',
            api_key: 'rk_live_ws1_rotated',
            previous_key_expires_at: '2026-10-15T00:00:30.000Z',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof global.fetch;

    const localServer = new McpServer({ name: 'rotate-race-test', version: '0.1.0' });
    registerRegistrationTools(
      localServer,
      () => mockRelay as any,
      getAgentClient,
      () => rotateSession,
      setSessionSpy,
      'https://api.test.dev',
      undefined,
      undefined,
      undefined,
      undefined,
      onRotated,
    );
    const localClient = new Client({ name: 'rotate-race-client', version: '0.1.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([localClient.connect(ct), localServer.connect(st)]);

    const result = await localClient.callTool({
      name: 'workspace.rotate_key',
      arguments: { grace_seconds: 30 },
    });

    expect(result.isError).toBeFalsy();
    // Active session must still point to workspace 2 with workspace 2's identity.
    expect(rotateSession.workspaceKey).toBe('rk_live_ws2');
    expect(rotateSession.agentToken).toBe('tok_ws2');
    expect(rotateSession.agentName).toBe('bot-ws2');
    expect(setSessionSpy).not.toHaveBeenCalled();
    // Rotated workspace 1 record keeps workspace 1's identity, never workspace 2's.
    expect(rotateSession.workspaces.has('rk_live_ws1')).toBe(false);
    const migrated = rotateSession.workspaces.get('rk_live_ws1_rotated');
    expect(migrated?.agentToken).toBe('tok_ws1');
    expect(migrated?.agentName).toBe('bot-ws1');
    expect(migrated?.workspaceName).toBe('Workspace One');
  });
});
