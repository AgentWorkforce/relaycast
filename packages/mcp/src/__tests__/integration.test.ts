/**
 * Integration tests — verify complete MCP tool → SDK → HTTP chain.
 * Uses createRelayMcpServer (real wiring) with fetch intercepted.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRelayMcpServer } from '../server.js';

interface CapturedRequest {
  url: string;
  method: string;
  body: unknown;
  headers: Record<string, string>;
}

describe('MCP → SDK → HTTP integration', () => {
  let client: Client;
  let captured: CapturedRequest[];
  let invalidAgentTokens: Set<string>;
  let dmMessages: Array<{ id: string; text: string }>;
  let originalFetch: typeof global.fetch;

  function lastReq(): CapturedRequest {
    return captured[captured.length - 1];
  }

  function findReq(pred: (r: CapturedRequest) => boolean): CapturedRequest | undefined {
    return captured.find(pred);
  }

  beforeEach(async () => {
    captured = [];
    invalidAgentTokens = new Set();
    dmMessages = [];
    originalFetch = global.fetch;

    global.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const req: CapturedRequest = {
        url: url.toString(),
        method: (init?.method || 'GET').toUpperCase(),
        body: init?.body ? JSON.parse(init.body as string) : undefined,
        headers: Object.fromEntries(
          Object.entries(init?.headers || {}).map(([k, v]) => [k.toLowerCase(), v]),
        ),
      };
      captured.push(req);

      const path = new URL(url.toString()).pathname;
      const bearer = req.headers.authorization?.replace(/^Bearer /, '');
      if (bearer && invalidAgentTokens.has(bearer)) {
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'agent_token_invalid', message: 'Invalid agent token' },
        }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }

      let data: unknown = {};

      // Registration → return token so getAgentClient works
      if (path === '/v1/workspaces' && req.method === 'POST') {
        data = {
          workspace_id: 'ws_created',
          api_key: 'rk_live_created_123',
          created_at: new Date().toISOString(),
        };
      } else if (path === '/v1/workspace' && req.method === 'GET') {
        const authHeader = req.headers.authorization;
        const name = authHeader === 'Bearer rk_live_ws2'
          ? 'Workspace Two'
          : authHeader === 'Bearer rk_live_ws3'
            ? 'Workspace Three'
            : 'Integration Workspace';
        data = {
          id: 'ws_info',
          name,
          system_prompt: null,
          created_at: new Date().toISOString(),
          metadata: {},
        };
      } else if (path === '/v1/agents' && req.method === 'POST') {
        const authHeader = req.headers.authorization;
        const token = authHeader === 'Bearer rk_live_ws2'
          ? 'at_live_ws2'
          : authHeader === 'Bearer rk_live_ws3'
            ? 'at_live_ws3'
            : 'at_test_integration';
        data = {
          id: '1',
          name: req.body && (req.body as Record<string, unknown>).name,
          token,
          status: 'online',
        };
      } else if (path === '/v1/agents' && req.method === 'GET') {
        data = [{ id: '1', name: 'TestAgent', status: 'online' }];
      } else if (path.match(/\/v1\/channels\/[^/]+\/messages$/) && req.method === 'POST') {
        data = { id: 'msg1', body: (req.body as Record<string, unknown>)?.text, created_at: new Date().toISOString() };
      } else if (path.match(/\/v1\/channels\/[^/]+\/messages$/) && req.method === 'GET') {
        data = [{ id: 'msg1', body: 'Hello' }];
      } else if (path.match(/\/v1\/channels$/) && req.method === 'POST') {
        data = { id: '1', name: (req.body as Record<string, unknown>)?.name };
      } else if (path.match(/\/v1\/channels$/) && req.method === 'GET') {
        data = [{ id: '1', name: 'general' }];
      } else if (path.includes('/topic')) {
        data = { id: '1', name: 'general', topic: (req.body as Record<string, unknown>)?.topic };
      } else if (path.includes('/replies') && req.method === 'POST') {
        data = { id: 'r1', body: (req.body as Record<string, unknown>)?.text };
      } else if (path.includes('/replies')) {
        data = [{ id: 'r1', body: 'reply' }];
      } else if (path === '/v1/dm' && req.method === 'POST') {
        data = { id: 'dm1', text: (req.body as Record<string, unknown>)?.text };
      } else if (path.includes('/dm/conversations')) {
        data = [{ id: 'conv1' }];
      } else if (path.includes('/dm/group')) {
        data = {
          id: 'conv1',
          channel_id: 'ch1',
          dm_type: 'group',
          name: null,
          participants: [{ agent_id: 'a1' }, { agent_id: 'a2' }],
          created_at: new Date().toISOString(),
        };
      } else if (path === '/v1/dm/forbidden/messages' && req.method === 'GET') {
        return Response.json({
          ok: false,
          error: { code: 'forbidden', message: 'Not a participant in this conversation' },
        }, { status: 403 });
      } else if (path === '/v1/dm/conv1/messages' && req.method === 'GET') {
        const { searchParams } = new URL(req.url);
        const before = searchParams.get('before');
        const after = searchParams.get('after');
        const limit = Number(searchParams.get('limit') ?? 50);
        data = dmMessages.filter(({ id }) => (before === null || id < before) && (after === null || id > after))
          .slice(0, limit);
      } else if (path.includes('/dm/conv1/messages')) {
        data = { id: 'dm_msg_1', conversation_id: 'conv1', text: (req.body as Record<string, unknown>)?.text };
      } else if (path.includes('/reactions') && req.method === 'POST') {
        data = {};
      } else if (path.includes('/search')) {
        data = [{ id: 'msg1', body: 'found' }];
      } else if (path.includes('/inbox')) {
        data = { unread: [], mentions: [] };
      } else if (path.includes('/read') && req.method === 'POST') {
        data = {};
      } else if (path.includes('/readers')) {
        data = [{ agent_name: 'Test' }];
      } else if (path.includes('/files/upload')) {
        data = { id: 'f1', upload_url: 'https://example.com/upload' };
      } else if (path.includes('/webhooks') && req.method === 'POST' && !path.includes('/hooks/')) {
        data = { webhook_id: 'wh_1', name: 'test', url: '/v1/hooks/wh_1' };
      } else if (path.includes('/webhooks') && req.method === 'GET') {
        data = [{ id: 'wh_1' }];
      } else if (path.includes('/hooks/') && req.method === 'POST') {
        data = { message_id: 'msg1' };
      } else if (path.includes('/subscriptions') && req.method === 'POST') {
        data = { id: 'sub_1' };
      } else if (path.includes('/subscriptions') && req.method === 'GET') {
        data = [{ id: 'sub_1' }];
      } else if (path.includes('/commands') && req.method === 'POST' && path.includes('/invoke')) {
        data = { result: 'ok' };
      } else if (path.includes('/commands') && req.method === 'POST') {
        data = { command: 'test' };
      } else if (path.includes('/commands') && req.method === 'GET') {
        data = [{ command: 'test' }];
      }

      // DELETE endpoints return 204 No Content (matches real server)
      if (req.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }

      return new Response(JSON.stringify({ ok: true, data }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof global.fetch;

    const mcpServer = createRelayMcpServer({
      apiKey: 'rk_live_int1',
      baseUrl: 'https://api.test.dev',
    });

    client = new Client({ name: 'integration-client', version: '0.1.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), mcpServer.connect(st)]);

    // Register first to enable agent-token-dependent tools
    await client.callTool({
      name: 'agent.register',
      arguments: { name: 'IntegrationBot', persona: 'test bot' },
    });
    captured = []; // Reset captures after registration
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  // ─── Auth ──────────────────────────────────────────────

  it('uses agent token for authenticated requests after register', async () => {
    await client.callTool({ name: 'channel.list', arguments: {} });
    expect(captured[0].headers['authorization']).toBe('Bearer at_test_integration');
  });

  it('clears an invalid pre-registered token so strict registration can recover', async () => {
    invalidAgentTokens.add('at_live_stale');

    const mcpServer = createRelayMcpServer({
      apiKey: 'rk_live_int1',
      agentToken: 'at_live_stale',
      agentName: 'IntegrationBot',
      strictAgentName: true,
      baseUrl: 'https://api.test.dev',
    });
    const staleClient = new Client({ name: 'stale-token-client', version: '0.1.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([staleClient.connect(ct), mcpServer.connect(st)]);

    captured = [];
    const failedPost = await staleClient.callTool({
      name: 'message.post',
      arguments: { channel: 'general', text: 'Hello' },
    });
    expect(failedPost.isError).toBe(true);
    const errorText = ((failedPost.content ?? []) as Array<{ text?: string }>)
      .map((entry) => entry.text ?? '')
      .join('\n');
    expect(errorText).toContain('Invalid agent token');
    expect(errorText).toContain('agent_token_invalid');
    expect(errorText).toContain('agent.register');

    captured = [];
    const registerResult = await staleClient.callTool({
      name: 'agent.register',
      arguments: { name: 'OtherBot' },
    });
    expect(registerResult.isError).toBeFalsy();

    const registerReq = findReq((r) => r.url.endsWith('/v1/agents') && r.method === 'POST');
    expect(registerReq).toBeDefined();
    expect(registerReq!.headers.authorization).toBe('Bearer rk_live_int1');
    expect(registerReq!.body).toMatchObject({ name: 'IntegrationBot' });
  });

  it('clears a routed invalid token without clearing the active workspace token', async () => {
    invalidAgentTokens.add('at_live_stale_routed');

    const mcpServer = createRelayMcpServer({
      apiKey: 'rk_live_int1',
      agentToken: 'at_live_active',
      agentName: 'ActiveBot',
      baseUrl: 'https://api.test.dev',
      workspaces: [
        {
          workspace_id: 'ws_beta',
          workspace_alias: 'beta',
          api_key: 'rk_live_ws2',
          agent_token: 'at_live_stale_routed',
          agent_name: 'BetaBot',
        },
      ],
    });
    const routedClient = new Client({ name: 'routed-token-client', version: '0.1.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([routedClient.connect(ct), mcpServer.connect(st)]);

    captured = [];
    const failedPost = await routedClient.callTool({
      name: 'message.post',
      arguments: {
        channel: 'general',
        text: 'Hello beta',
        workspace_id: 'ws_beta',
      },
    });
    expect(failedPost.isError).toBe(true);
    const failedReq = findReq((r) => r.url.includes('/channels/general/messages') && r.method === 'POST');
    expect(failedReq?.headers.authorization).toBe('Bearer at_live_stale_routed');

    captured = [];
    const activePost = await routedClient.callTool({
      name: 'message.post',
      arguments: { channel: 'general', text: 'Hello active' },
    });
    expect(activePost.isError).toBeFalsy();
    const activeReq = findReq((r) => r.url.includes('/channels/general/messages') && r.method === 'POST');
    expect(activeReq?.headers.authorization).toBe('Bearer at_live_active');

    captured = [];
    const registerResult = await routedClient.callTool({
      name: 'agent.register',
      arguments: { name: 'RecoveryBot' },
    });
    expect(registerResult.isError).toBeFalsy();
    const registerReq = findReq((r) => r.url.endsWith('/v1/agents') && r.method === 'POST');
    expect(registerReq).toBeDefined();
    expect(registerReq!.headers.authorization).toBe('Bearer rk_live_int1');
  });

  it('sends mcp origin headers on relay API requests', async () => {
    await client.callTool({ name: 'channel.list', arguments: {} });
    const req = lastReq();
    expect(req.headers['x-relaycast-origin-client']).toBe('@relaycast/mcp');
    expect(req.headers['x-relaycast-origin-version']).toBeDefined();
  });

  // ─── Workspaces ────────────────────────────────────────

  it('workspace.create → POST /v1/workspaces', async () => {
    captured = [];
    await client.callTool({ name: 'workspace.create', arguments: { name: 'project-alpha' } });
    const req = findReq((r) => r.url.endsWith('/v1/workspaces') && r.method === 'POST');
    expect(req).toBeDefined();
    expect(req!.body).toEqual({ name: 'project-alpha', provenance: { source: 'mcp' } });
  });

  it('workspace.set_key switches workspace-level auth for agent.list', async () => {
    captured = [];
    await client.callTool({ name: 'workspace.set_key', arguments: { api_key: 'rk_live_ws2' } });
    await client.callTool({ name: 'agent.list', arguments: {} });
    const req = findReq((r) => r.url.endsWith('/v1/agents') && r.method === 'GET');
    expect(req).toBeDefined();
    expect(req!.headers.authorization).toBe('Bearer rk_live_ws2');
  });

  it('workspace.join registers in the new workspace and uses the restored agent token', async () => {
    captured = [];
    await client.callTool({ name: 'workspace.join', arguments: { api_key: 'rk_live_ws2', name: 'Ws2Bot' } });
    await client.callTool({ name: 'channel.list', arguments: {} });

    const registerReq = findReq((r) => r.url.endsWith('/v1/agents') && r.method === 'POST');
    const listReq = findReq((r) => r.url.endsWith('/v1/channels') && r.method === 'GET');

    expect(registerReq).toBeDefined();
    expect(registerReq!.headers.authorization).toBe('Bearer rk_live_ws2');
    expect(registerReq!.body).toMatchObject({ name: 'Ws2Bot' });
    expect(listReq).toBeDefined();
    expect(listReq!.headers.authorization).toBe('Bearer at_live_ws2');
  });

  it('workspace.list returns joined workspaces after joining another workspace', async () => {
    await client.callTool({ name: 'workspace.join', arguments: { api_key: 'rk_live_ws2', name: 'Ws2Bot' } });
    const result = await client.callTool({ name: 'workspace.list', arguments: {} });
    const payload = JSON.parse(((result.content ?? []) as Array<{ text: string }>)[0]!.text) as {
      workspaces: Array<{ agent_name: string; is_active: boolean; workspace_ref: string }>;
      active_workspace_ref: string | null;
    };

    expect(payload.workspaces).toHaveLength(2);
    expect(payload.workspaces.some((workspace) => workspace.agent_name === 'IntegrationBot')).toBe(true);
    expect(payload.workspaces.some((workspace) => workspace.agent_name === 'Ws2Bot' && workspace.is_active)).toBe(true);
    expect(payload.active_workspace_ref).toMatch(/^ws_[a-f0-9]{12}$/);
  });

  it('workspace.switch restores the previous workspace agent token from workspace_ref', async () => {
    await client.callTool({ name: 'workspace.join', arguments: { api_key: 'rk_live_ws2', name: 'Ws2Bot' } });
    const listResult = await client.callTool({ name: 'workspace.list', arguments: {} });
    const payload = JSON.parse(((listResult.content ?? []) as Array<{ text: string }>)[0]!.text) as {
      workspaces: Array<{ workspace_ref: string; agent_name: string }>;
    };
    const target = payload.workspaces.find((workspace) => workspace.agent_name === 'IntegrationBot');

    captured = [];
    await client.callTool({
      name: 'workspace.switch',
      arguments: { workspace_ref: target!.workspace_ref },
    });
    await client.callTool({ name: 'channel.list', arguments: {} });
    const req = findReq((r) => r.url.endsWith('/v1/channels') && r.method === 'GET');
    expect(req).toBeDefined();
    expect(req!.headers.authorization).toBe('Bearer at_test_integration');
  });

  it('workspace.switch accepts the canonical workspace_name from the API', async () => {
    await client.callTool({ name: 'workspace.join', arguments: { api_key: 'rk_live_ws2', name: 'Ws2Bot' } });

    captured = [];
    await client.callTool({
      name: 'workspace.switch',
      arguments: { workspace_name: 'Integration Workspace' },
    });
    await client.callTool({ name: 'channel.list', arguments: {} });

    const req = findReq((r) => r.url.endsWith('/v1/channels') && r.method === 'GET');
    expect(req).toBeDefined();
    expect(req!.headers.authorization).toBe('Bearer at_test_integration');
  });

  // ─── Channels ──────────────────────────────────────────

  it('channel.create → POST /v1/channels', async () => {
    await client.callTool({ name: 'channel.create', arguments: { name: 'eng', topic: 'Engineering' } });
    const req = findReq((r) => r.url.includes('/v1/channels') && r.method === 'POST');
    expect(req).toBeDefined();
    expect(req!.body).toEqual({ name: 'eng', topic: 'Engineering' });
  });

  it('channel.list → GET /v1/channels', async () => {
    await client.callTool({ name: 'channel.list', arguments: {} });
    const req = findReq((r) => r.url.includes('/v1/channels') && r.method === 'GET');
    expect(req).toBeDefined();
  });

  it('channel.join → POST /v1/channels/:name/join', async () => {
    await client.callTool({ name: 'channel.join', arguments: { channel: 'general' } });
    const req = findReq((r) => r.url.includes('/channels/general/join'));
    expect(req).toBeDefined();
    expect(req!.method).toBe('POST');
  });

  it('channel.leave → POST /v1/channels/:name/leave', async () => {
    await client.callTool({ name: 'channel.leave', arguments: { channel: 'dev' } });
    const req = findReq((r) => r.url.includes('/channels/dev/leave'));
    expect(req).toBeDefined();
  });

  it('channel.invite → POST /channels/:name/invite {agent_name}', async () => {
    await client.callTool({ name: 'channel.invite', arguments: { channel: 'general', agent: 'bot1' } });
    const req = findReq((r) => r.url.includes('/channels/general/invite'));
    expect(req).toBeDefined();
    expect(req!.body).toEqual({ agent_name: 'bot1' });
  });

  it('channel.set_topic → PATCH /v1/channels/:name/topic', async () => {
    await client.callTool({ name: 'channel.set_topic', arguments: { channel: 'general', topic: 'New' } });
    const req = findReq((r) => r.url.includes('/channels/general/topic') && r.method === 'PATCH');
    expect(req).toBeDefined();
    expect(req!.body).toEqual({ topic: 'New' });
  });

  it('channel.archive → DELETE /v1/channels/:name', async () => {
    await client.callTool({ name: 'channel.archive', arguments: { channel: 'old' } });
    const req = findReq((r) => r.url.includes('/channels/old') && r.method === 'DELETE');
    expect(req).toBeDefined();
  });

  // ─── Messaging ─────────────────────────────────────────

  it('message.post → POST /v1/channels/:name/messages', async () => {
    await client.callTool({ name: 'message.post', arguments: { channel: 'general', text: 'Hello' } });
    const req = findReq((r) => r.url.includes('/channels/general/messages') && r.method === 'POST');
    expect(req).toBeDefined();
    expect(req!.body).toMatchObject({ text: 'Hello' });
  });

  it('message.list → GET /v1/channels/:name/messages', async () => {
    await client.callTool({ name: 'message.list', arguments: { channel: 'general' } });
    const req = findReq((r) => r.url.includes('/channels/general/messages') && r.method === 'GET');
    expect(req).toBeDefined();
  });

  it('message.reply → POST /v1/messages/:id/replies', async () => {
    await client.callTool({ name: 'message.reply', arguments: { message_id: 'msg1', text: 'Reply' } });
    const req = findReq((r) => r.url.includes('/messages/msg1/replies') && r.method === 'POST');
    expect(req).toBeDefined();
    expect(req!.body).toMatchObject({ text: 'Reply' });
  });

  it('message.get_thread → GET /v1/messages/:id/replies', async () => {
    await client.callTool({ name: 'message.get_thread', arguments: { message_id: 'msg1' } });
    const req = findReq((r) => r.url.includes('/messages/msg1/replies') && r.method === 'GET');
    expect(req).toBeDefined();
  });

  it('message.dm.send → POST /v1/dm', async () => {
    await client.callTool({ name: 'message.dm.send', arguments: { to: 'Alice', text: 'Hi' } });
    const req = findReq((r) => r.url.endsWith('/v1/dm') && r.method === 'POST');
    expect(req).toBeDefined();
    expect(req!.body).toMatchObject({ to: 'Alice', text: 'Hi' });
  });

  it('message.dm.list → GET /v1/dm/conversations without limit', async () => {
    await client.callTool({ name: 'message.dm.list', arguments: {} });
    const req = findReq((r) => r.url.includes('/dm/conversations'));
    expect(req).toBeDefined();
    expect(new URL(req!.url).searchParams.has('limit')).toBe(false);
  });

  it('message.dm.list → GET /v1/dm/conversations with limit', async () => {
    await client.callTool({ name: 'message.dm.list', arguments: { limit: 25 } });
    const req = findReq((r) => r.url.includes('/dm/conversations'));
    expect(req).toBeDefined();
    expect(req!.url).toContain('limit=25');
  });

  it('message.dm.history forwards the cursor and limit and returns the oldest ID when more messages exist', async () => {
    dmMessages = Array.from({ length: 102 }, (_, index) => ({
      id: String(102 - index).padStart(3, '0'),
      text: 'Direct message',
    }));
    const result = await client.callTool({
      name: 'message.dm.history',
      arguments: { conversation_id: 'conv1', before: '102', limit: 100 },
    });

    const expected = { messages: dmMessages.slice(1, 101), next_before: '002' };
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(expected);
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(expected, null, 2) }]);
    // Only history GETs use the current agent token; there is no mark-read call.
    expect(captured.map(({ url, method, headers }) => [new URL(url).pathname, method, headers.authorization]))
      .toEqual([
        ['/v1/dm/conv1/messages', 'GET', 'Bearer at_test_integration'],
        ['/v1/dm/conv1/messages', 'GET', 'Bearer at_test_integration'],
      ]);
    expect(Object.fromEntries(new URL(captured[0].url).searchParams)).toEqual({ before: '102', limit: '100' });
    expect(Object.fromEntries(new URL(captured[1].url).searchParams)).toEqual({ before: '002', limit: '1' });

    const nextPage = await client.callTool({
      name: 'message.dm.history',
      arguments: { conversation_id: 'conv1', before: expected.next_before, limit: 100 },
    });
    expect(nextPage.structuredContent).toEqual({ messages: dmMessages.slice(101), next_before: null });
  });

  it('message.dm.history keeps after in the 100-message lookahead', async () => {
    dmMessages = Array.from({ length: 101 }, (_, index) => ({
      id: String(101 - index).padStart(3, '0'),
      text: 'Direct message',
    }));
    const result = await client.callTool({
      name: 'message.dm.history',
      arguments: { conversation_id: 'conv1', after: '001', limit: 100 },
    });

    expect(result.structuredContent).toEqual({ messages: dmMessages.slice(0, 100), next_before: null });
    expect(captured).toHaveLength(2);
    expect(Object.fromEntries(new URL(lastReq().url).searchParams))
      .toEqual({ before: '002', after: '001', limit: '1' });
  });

  it('message.dm.history defaults to 20 and returns a null cursor for an empty page', async () => {
    const result = await client.callTool({
      name: 'message.dm.history',
      arguments: { conversation_id: 'conv1' },
    });

    expect(result.structuredContent).toEqual({ messages: [], next_before: null });
    expect(captured).toHaveLength(1);
    expect(Object.fromEntries(new URL(lastReq().url).searchParams)).toEqual({ limit: '21' });
  });

  it('message.dm.history uses the extra fetched message as the cursor signal without a second request', async () => {
    dmMessages = [{ id: '003', text: 'Newest' }, { id: '002', text: 'Middle' }, { id: '001', text: 'Oldest' }];
    const result = await client.callTool({
      name: 'message.dm.history',
      arguments: { conversation_id: 'conv1', limit: 2 },
    });

    expect(result.structuredContent).toEqual({ messages: dmMessages.slice(0, 2), next_before: '002' });
    expect(captured).toHaveLength(1);
    expect(Object.fromEntries(new URL(lastReq().url).searchParams)).toEqual({ limit: '3' });
  });

  it('message.dm.history returns a null cursor when the final page is full', async () => {
    dmMessages = [{ id: '002', text: 'Newer' }, { id: '001', text: 'Older' }];
    const result = await client.callTool({
      name: 'message.dm.history',
      arguments: { conversation_id: 'conv1', limit: 2 },
    });

    expect(result.structuredContent).toEqual({ messages: dmMessages, next_before: null });
    expect(captured).toHaveLength(1);
    expect(Object.fromEntries(new URL(lastReq().url).searchParams)).toEqual({ limit: '3' });
  });

  it.each([
    { limit: 101 },
    { token: 'other-token' },
  ])('message.dm.history rejects unsupported arguments %j without calling the API', async (args) => {
    const result = await client.callTool({
      name: 'message.dm.history',
      arguments: { conversation_id: 'conv1', ...args },
    });

    expect(result.isError).toBe(true);
    expect(captured).toHaveLength(0);
  });

  it('message.dm.history reports a 403 without returning message content', async () => {
    const result = await client.callTool({
      name: 'message.dm.history',
      arguments: { conversation_id: 'forbidden' },
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([{ type: 'text', text: 'Not a participant in this conversation' }]);
    expect(captured).toHaveLength(1);
    expect(lastReq().method).toBe('GET');
  });

  it('message.dm.send_group → POST /v1/dm/group then POST /v1/dm/:id/messages', async () => {
    await client.callTool({ name: 'message.dm.send_group', arguments: { participants: ['A', 'B'], text: 'Hello' } });
    const createReq = findReq((r) => r.url.includes('/dm/group'));
    const sendReq = findReq((r) => r.url.includes('/dm/conv1/messages'));
    expect(createReq).toBeDefined();
    expect(createReq!.body).toMatchObject({ participants: ['A', 'B'] });
    expect(sendReq).toBeDefined();
    expect(sendReq!.body).toMatchObject({ text: 'Hello' });
  });

  // ─── Features ──────────────────────────────────────────

  it('message.reaction.add → POST /v1/messages/:id/reactions', async () => {
    await client.callTool({ name: 'message.reaction.add', arguments: { message_id: 'msg1', emoji: 'rocket' } });
    const req = findReq((r) => r.url.includes('/messages/msg1/reactions') && r.method === 'POST');
    expect(req).toBeDefined();
    expect(req!.body).toEqual({ emoji: '🚀' });
  });

  it('message.reaction.remove → DELETE /v1/messages/:id/reactions/:emoji', async () => {
    await client.callTool({ name: 'message.reaction.remove', arguments: { message_id: 'msg1', emoji: 'rocket' } });
    const req = findReq((r) => r.url.includes('/messages/msg1/reactions/') && r.method === 'DELETE');
    expect(req).toBeDefined();
  });

  it('message.search → GET /v1/search?q=...', async () => {
    await client.callTool({ name: 'message.search', arguments: { query: 'hello' } });
    const req = findReq((r) => r.url.includes('/search'));
    expect(req).toBeDefined();
    expect(req!.url).toContain('q=hello');
  });

  it('message.inbox.check → GET /v1/inbox', async () => {
    await client.callTool({ name: 'message.inbox.check', arguments: {} });
    const req = findReq((r) => r.url.includes('/inbox'));
    expect(req).toBeDefined();
  });

  it('message.inbox.mark_read → POST /v1/messages/:id/read', async () => {
    await client.callTool({ name: 'message.inbox.mark_read', arguments: { message_id: 'msg1' } });
    const req = findReq((r) => r.url.includes('/messages/msg1/read'));
    expect(req).toBeDefined();
  });

  it('message.file.upload → POST /v1/files/upload', async () => {
    await client.callTool({
      name: 'message.file.upload',
      arguments: { filename: 'test.txt', content_type: 'text/plain', size_bytes: 100 },
    });
    const req = findReq((r) => r.url.includes('/files/upload'));
    expect(req).toBeDefined();
  });

  // ─── Registration ──────────────────────────────────────

  it('agent.register → POST /v1/agents', async () => {
    // We already registered in beforeEach, test with a new registration
    captured = [];
    await client.callTool({ name: 'agent.register', arguments: { name: 'NewBot', persona: 'new' } });
    const req = findReq((r) => r.url.includes('/agents') && r.method === 'POST');
    expect(req).toBeDefined();
    expect(req!.body).toMatchObject({ name: 'NewBot', persona: 'new' });
  });

  it('agent.list → GET /v1/agents', async () => {
    await client.callTool({ name: 'agent.list', arguments: {} });
    const req = findReq((r) => r.url.includes('/agents') && r.method === 'GET');
    expect(req).toBeDefined();
  });

  // ─── Programmability ───────────────────────────────────

  it('integration.webhook.create → POST /v1/webhooks', async () => {
    await client.callTool({ name: 'integration.webhook.create', arguments: { name: 'gh', channel: 'eng' } });
    const req = findReq((r) => r.url.includes('/webhooks') && r.method === 'POST');
    expect(req).toBeDefined();
    expect(req!.body).toMatchObject({ name: 'gh', channel: 'eng' });
  });

  it('integration.webhook.list → GET /v1/webhooks', async () => {
    await client.callTool({ name: 'integration.webhook.list', arguments: {} });
    const req = findReq((r) => r.url.includes('/webhooks') && r.method === 'GET');
    expect(req).toBeDefined();
  });

  it('integration.webhook.delete → DELETE /v1/webhooks/:id', async () => {
    await client.callTool({ name: 'integration.webhook.delete', arguments: { webhook_id: 'wh_1' } });
    const req = findReq((r) => r.url.includes('/webhooks/wh_1') && r.method === 'DELETE');
    expect(req).toBeDefined();
  });

  it('integration.webhook.trigger → POST /v1/hooks/:id', async () => {
    await client.callTool({ name: 'integration.webhook.trigger', arguments: { webhook_id: 'wh_1', token: 'wh_live_1', text: 'test' } });
    const req = findReq((r) => r.url.includes('/hooks/wh_1') && r.method === 'POST');
    expect(req).toBeDefined();
    expect(req?.headers.authorization).toBe('Bearer wh_live_1');
  });

  it('integration.subscription.create → POST /v1/subscriptions', async () => {
    await client.callTool({ name: 'integration.subscription.create', arguments: { events: ['message.created'], url: 'https://example.com/hook' } });
    const req = findReq((r) => r.url.includes('/subscriptions') && r.method === 'POST');
    expect(req).toBeDefined();
    expect(req!.body).toMatchObject({ events: ['message.created'], url: 'https://example.com/hook' });
  });

  it('integration.subscription.list → GET /v1/subscriptions', async () => {
    await client.callTool({ name: 'integration.subscription.list', arguments: {} });
    const req = findReq((r) => r.url.includes('/subscriptions') && r.method === 'GET');
    expect(req).toBeDefined();
  });

  it('integration.subscription.delete → DELETE /v1/subscriptions/:id', async () => {
    await client.callTool({ name: 'integration.subscription.delete', arguments: { subscription_id: 'sub_1' } });
    const req = findReq((r) => r.url.includes('/subscriptions/sub_1') && r.method === 'DELETE');
    expect(req).toBeDefined();
  });
});
