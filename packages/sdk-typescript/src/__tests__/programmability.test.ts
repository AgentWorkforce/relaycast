import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentClient } from '../agent.js';
import { HttpClient } from '../client.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function mockResponse(data: unknown, apiOk = true, status = 200) {
  return Promise.resolve({
    ok: true,
    status,
    json: () =>
      Promise.resolve(
        apiOk ? { ok: true, data } : { ok: false, error: data },
      ),
  });
}

function mock204() {
  return Promise.resolve({
    ok: true,
    status: 204,
    json: () => Promise.reject(new SyntaxError('Unexpected end of JSON input')),
  });
}

describe('Programmability SDK', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  // === Webhooks (workspace-level, on Relay class) ===

  describe('webhooks', () => {
    it('create() posts to /v1/webhooks', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });

      mockFetch.mockImplementation(() =>
        mockResponse({
          webhook_id: 'wh_1',
          name: 'GitHub',
          channel: 'dev',
          url: 'https://...',
          token: 'wh_live_1',
          is_active: true,
          created_at: '2025-01-01',
        }),
      );
      const created = await relay.webhooks.create({ name: 'GitHub', channel: 'dev' });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/webhooks');
      expect(init.method).toBe('POST');
      expect(init.body).toBe(JSON.stringify({ name: 'GitHub', channel: 'dev' }));
      expect(created.token).toBe('wh_live_1');
    });

    it('createInbound() aliases webhook creation for inbound SDK contract', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });

      mockFetch.mockImplementation(() =>
        mockResponse({
          webhook_id: 'wh_1',
          name: 'dev',
          channel: 'dev',
          url: 'https://cast.agentrelay.com/v1/hooks/wh_1',
          token: 'wh_live_1',
          is_active: true,
          created_at: '2025-01-01',
        }),
      );
      await relay.webhooks.createInbound({ channel: 'dev' });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/webhooks');
      expect(init.method).toBe('POST');
      expect(init.body).toBe(JSON.stringify({ channel: 'dev' }));
    });

    it('list() gets /v1/webhooks', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });

      mockFetch.mockImplementation(() => mockResponse([]));
      await relay.webhooks.list();

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/webhooks');
      expect(init.method).toBe('GET');
    });

    it('delete() deletes /v1/webhooks/:id (handles 204)', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });

      mockFetch.mockImplementation(() => mock204());
      await relay.webhooks.delete('wh_1');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/webhooks/wh_1');
      expect(init.method).toBe('DELETE');
    });

    it('trigger() posts to /v1/hooks/:webhookId', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });

      mockFetch.mockImplementation(() =>
        mockResponse({
          message_id: 'm_1',
          channel: 'dev',
          text: 'alert',
          source: null,
          author: 'GitHub',
          created_at: '2025-01-01',
        }),
      );
      await relay.webhooks.trigger('wh_1', { message: 'alert', author: 'GitHub' }, 'wh_live_1');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/hooks/wh_1');
      expect(init.method).toBe('POST');
      expect(init.headers.Authorization).toBe('Bearer wh_live_1');
      expect(init.body).toBe(JSON.stringify({ message: 'alert', author: 'GitHub' }));
    });
  });

  // === Subscriptions (workspace-level, on Relay class) ===

  describe('subscriptions', () => {
    it('create() posts to /v1/subscriptions', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });

      mockFetch.mockImplementation(() =>
        mockResponse({ id: 'sub_1', events: ['message.created'], url: 'https://hook.example.com' }),
      );
      await relay.subscriptions.create({
        events: ['message.created'],
        url: 'https://hook.example.com',
        headers: { Authorization: 'Bearer downstream' },
      });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/subscriptions');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({
        events: ['message.created'],
        url: 'https://hook.example.com',
        headers: { Authorization: 'Bearer downstream' },
      });
    });

    it('list() gets /v1/subscriptions', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });

      mockFetch.mockImplementation(() => mockResponse([]));
      await relay.subscriptions.list();

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/subscriptions');
      expect(init.method).toBe('GET');
    });

    it('get() gets /v1/subscriptions/:id', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });

      mockFetch.mockImplementation(() =>
        mockResponse({ id: 'sub_1', events: ['message.created'], url: 'https://hook.example.com' }),
      );
      await relay.subscriptions.get('sub_1');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/subscriptions/sub_1');
      expect(init.method).toBe('GET');
    });

    it('delete() deletes /v1/subscriptions/:id (handles 204)', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });

      mockFetch.mockImplementation(() => mock204());
      await relay.subscriptions.delete('sub_1');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/subscriptions/sub_1');
      expect(init.method).toBe('DELETE');
    });

    it('creates Standard Webhooks subscriptions with the snake_case wire field', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      mockFetch.mockImplementation(() => mockResponse({ id: 'sub_1' }));

      await relay.subscriptions.create({
        events: ['message.created'],
        url: 'https://hook.example.com',
        secret: 'whsec_test',
        signatureScheme: 'standard-webhooks',
      });

      const [, init] = mockFetch.mock.calls[0]!;
      expect(JSON.parse(init.body)).toMatchObject({ signature_scheme: 'standard-webhooks' });
    });

    it('negotiates signals before sending create or PATCH and maps payload_mode', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      mockFetch.mockImplementation((url: string) => mockResponse(url.endsWith('/capabilities')
        ? { payload_modes: ['full', 'signal'] }
        : { id: 'sub_1', payload_mode: 'signal' }));
      const result = await relay.subscriptions.create({
        events: ['*'], url: 'https://example.com/wake', payloadMode: 'signal', filter: { recipients: ['agent_1'] },
      });
      expect(result.payloadMode).toBe('signal');
      await relay.subscriptions.update('sub/1', { payloadMode: 'signal', isActive: true });
      expect(mockFetch.mock.calls[0]![0]).toMatch(/subscriptions\/capabilities$/);
      expect(mockFetch.mock.calls[1]![0]).toMatch(/subscriptions\/signal$/);
      expect(JSON.parse(mockFetch.mock.calls[1]![1].body)).toMatchObject({ payload_mode: 'signal' });
      expect(mockFetch.mock.calls[3]![0]).toMatch(/subscriptions\/sub%2F1\/signal$/);
      expect(mockFetch.mock.calls[3]![1].method).toBe('PATCH');
      expect(JSON.parse(mockFetch.mock.calls[3]![1].body)).toEqual({ payload_mode: 'signal', is_active: true });
    });

    it('normalizes legacy results without probing, and preserves explicit signals', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      const legacy = { id: 'old' };
      const signal = { id: 'new', payload_mode: 'signal' };
      mockFetch.mockImplementation((url: string, init: RequestInit) => mockResponse(
        init.method === 'GET' && url.endsWith('/subscriptions') ? [legacy, signal]
          : url.endsWith('/new') ? signal : legacy,
      ));
      const sub = await relay.subscriptions.create({ events: ['*'], url: 'https://example.com' });
      expect(sub.payloadMode).toBe('full');
      expect((await relay.subscriptions.update('old', { isActive: false })).payloadMode).toBe('full');
      expect((await relay.subscriptions.get('old')).payloadMode).toBe('full');
      expect((await relay.subscriptions.get('new')).payloadMode).toBe('signal');
      expect((await relay.subscriptions.list()).map(s => s.payloadMode)).toEqual(['full', 'signal']);
      expect(mockFetch).toHaveBeenCalledTimes(5);
    });

    it.each([{}, { payload_mode: 'full' }])('requires positive signal confirmation for %j', async response => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      mockFetch.mockImplementation((url: string) => mockResponse(url.endsWith('/capabilities')
        ? { payload_modes: ['signal'] } : { id: 'sub_1', ...response }));
      const data = { events: ['*'], url: 'https://example.com/wake', payloadMode: 'signal' as const };
      await expect(relay.subscriptions.create(data)).rejects.toThrow('did not confirm');
      await expect(relay.subscriptions.update('sub_1', data)).rejects.toThrow('did not confirm');
    });

    it('never falls back to a legacy mutation after a capability check on a different instance', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      mockFetch.mockImplementation((url: string) => url.endsWith('/capabilities')
        ? mockResponse({ payload_modes: ['signal'] })
        : mockResponse({ code: 'not_found', message: 'old instance' }, false, 404));
      const data = { events: ['*'], url: 'https://example.com/wake', payloadMode: 'signal' as const };
      await expect(relay.subscriptions.create(data)).rejects.toThrow();
      await expect(relay.subscriptions.update('sub_1', data)).rejects.toThrow();
      expect(mockFetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        '/v1/subscriptions/capabilities', '/v1/subscriptions/signal',
        '/v1/subscriptions/capabilities', '/v1/subscriptions/sub_1/signal',
      ]);
    });

    it('never submits a signal URL to an engine without signal support', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      mockFetch.mockImplementation(() => mockResponse({ payload_modes: ['full'] }));
      await expect(relay.subscriptions.create({
        events: ['*'], url: 'https://example.com/wake', payloadMode: 'signal',
      })).rejects.toThrow('does not support signal');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0]![1].method).toBe('GET');
    });

    it('lists delivery health and replays one delivery', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      mockFetch.mockImplementation(() => mockResponse([]));

      await relay.subscriptions.deliveries('sub/1', { status: 'dead_letter', limit: 25 });
      let [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/subscriptions/sub%2F1/deliveries?status=dead_letter&limit=25');
      expect(init.method).toBe('GET');

      mockFetch.mockClear();
      mockFetch.mockImplementation(() => mockResponse({ id: 'whd_1', status: 'pending' }));
      await relay.subscriptions.replayDelivery('sub/1', 'whd/1');
      [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/subscriptions/sub%2F1/deliveries/whd%2F1/replay');
      expect(init.method).toBe('POST');
    });

    it('rejects delivery-health limits outside the server contract', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });

      expect(() => relay.subscriptions.deliveries('sub_1', { limit: 0 }))
        .toThrow('limit must be an integer from 1 to 100');
      expect(() => relay.subscriptions.deliveries('sub_1', { limit: 101 }))
        .toThrow('limit must be an integer from 1 to 100');
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  // === Actions (workspace-level on Relay, invoke on AgentClient) ===

  describe('actions', () => {
    it('register() posts to /v1/actions', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });

      mockFetch.mockImplementation(() =>
        mockResponse({ id: 'act_1', name: 'deploy', description: 'Deploy app', handler_agent: 'DeployBot' }),
      );
      await relay.actions.register({
        name: 'deploy',
        description: 'Deploy the app',
        handlerAgent: 'DeployBot',
      });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/actions');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({
        name: 'deploy',
        description: 'Deploy the app',
        handler_agent: 'DeployBot',
      });
    });

    it('register() sends user-authored JSON Schemas verbatim and reads them back untouched', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });

      const inputSchema = {
        type: 'object',
        properties: { batchSize: { type: 'integer', minimum: 1, maximum: 10, default: 5 } },
        required: ['batchSize'],
        additionalProperties: false,
      };
      mockFetch.mockImplementation(() =>
        mockResponse({
          id: 'act_1',
          name: 'crm.get_person_batch',
          description: 'Fetch a batch',
          handler_agent: 'orchestrator',
          input_schema: inputSchema,
        }),
      );
      const registered = await relay.actions.register({
        name: 'crm.get_person_batch',
        description: 'Fetch a batch',
        handlerAgent: 'orchestrator',
        inputSchema,
      });

      const [, init] = mockFetch.mock.calls[0]!;
      // The wire body renames inputSchema -> input_schema but the schema's own
      // keys (properties.batchSize, additionalProperties) stay untouched.
      expect(JSON.parse(init.body).input_schema).toEqual(inputSchema);
      // And the read side hands the stored schema back byte-identical.
      expect(JSON.stringify(registered.inputSchema)).toBe(JSON.stringify(inputSchema));
    });

    it('list() gets /v1/actions', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });

      mockFetch.mockImplementation(() => mockResponse([]));
      await relay.actions.list();

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/actions');
      expect(init.method).toBe('GET');
    });

    it('delete() deletes /v1/actions/:name (handles 204)', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });

      mockFetch.mockImplementation(() => mock204());
      await relay.actions.delete('deploy');

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/actions/deploy');
      expect(init.method).toBe('DELETE');
    });

    it('invoke() posts to /v1/actions/:name/invoke (agent-scoped)', async () => {
      const me = new AgentClient(new HttpClient({ apiKey: 'at_live_agent123' }));

      mockFetch.mockImplementation(() =>
        mockResponse({
          invocation_id: 'inv_1',
          action_name: 'deploy',
          handler_agent_id: 'agent_handler_1',
          input: { force: true },
          status: 'invoked',
          created_at: '2025-01-01',
        }),
      );
      await me.actions.invoke('deploy', { force: true });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/actions/deploy/invoke');
      expect(init.method).toBe('POST');
      expect(init.headers.Authorization).toBe('Bearer at_live_agent123');
      expect(init.headers['Idempotency-Key']).toBeTruthy();
      expect(init.headers['X-Idempotency-Key']).toBe(init.headers['Idempotency-Key']);
      expect(JSON.parse(init.body)).toEqual({ input: { force: true } });
    });

    it('invoke() preserves one generated idempotency key across transport retries', async () => {
      const me = new AgentClient(new HttpClient({
        apiKey: 'at_live_agent123',
        retryPolicy: { maxRetries: 1, backoffMs: 0, jitter: false },
      }));

      mockFetch
        .mockRejectedValueOnce(new TypeError('response lost'))
        .mockImplementationOnce(() => mockResponse({
          invocation_id: 'inv_1',
          action_name: 'deploy',
          status: 'invoked',
        }));

      await me.actions.invoke('deploy', { force: true });

      expect(mockFetch).toHaveBeenCalledTimes(2);
      const firstHeaders = mockFetch.mock.calls[0]![1].headers;
      const retryHeaders = mockFetch.mock.calls[1]![1].headers;
      expect(firstHeaders['Idempotency-Key']).toBeTruthy();
      expect(retryHeaders['Idempotency-Key']).toBe(firstHeaders['Idempotency-Key']);
      expect(firstHeaders['X-Idempotency-Key']).toBe(firstHeaders['Idempotency-Key']);
      expect(retryHeaders['X-Idempotency-Key']).toBe(firstHeaders['Idempotency-Key']);
    });

    it('invoke() sends the optional requester and exposes it on the result', async () => {
      const me = new AgentClient(new HttpClient({ apiKey: 'at_live_agent123' }));
      mockFetch.mockImplementation(() => mockResponse({
        invocation_id: 'inv_1',
        action_name: 'spawn',
        status: 'dispatched',
        requester_agent_id: 'agent_owner',
        requester_name: 'Owner',
      }, true, 201));

      const result = await me.actions.invoke('spawn', { name: 'worker' }, {
        idempotencyKey: 'key-1', requesterAgentId: 'agent_owner', requesterName: 'Owner',
      });

      const [, init] = mockFetch.mock.calls[0]!;
      expect(init.headers['Idempotency-Key']).toBe('key-1');
      expect(JSON.parse(init.body)).toEqual({
        input: { name: 'worker' }, requester_agent_id: 'agent_owner', requester_name: 'Owner',
      });
      expect(result).toMatchObject({ requesterAgentId: 'agent_owner', requesterName: 'Owner' });
    });
  });

  // === New engine bindings (actions invocations, agent events, certify, directory, console) ===

  describe('engine bindings', () => {
    it('actions.getInvocation() exposes spawn diagnostics in camelCase', async () => {
      const me = new AgentClient(new HttpClient({ apiKey: 'at_live_agent123' }));
      mockFetch.mockImplementation(() => mockResponse({
        invocation_id: 'inv_1', action_name: 'spawn', status: 'pending',
        spawn_diagnostics: {
          explanation: 'Pending again.', dispatch_attempts: 2, initial_node_id: 'alpha',
          last_target_node_id: 'beta', retry_after_at: '2026-12-17T00:00:00Z',
        },
      }));
      const result = await me.actions.getInvocation('spawn', 'inv_1');
      expect(result.spawnDiagnostics).toEqual({
        explanation: 'Pending again.', dispatchAttempts: 2, initialNodeId: 'alpha',
        lastTargetNodeId: 'beta', retryAfterAt: '2026-12-17T00:00:00Z',
      });
    });

    it('actions.completeInvocation() posts to the invocation complete route', async () => {
      const me = new AgentClient(new HttpClient({ apiKey: 'at_live_agent123' }));
      mockFetch.mockImplementation(() => mockResponse({ invocation_id: 'inv_1', action_name: 'deploy', status: 'completed' }));
      await me.actions.completeInvocation('deploy', 'inv_1', { output: { ok: true }, durationMs: 12 });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/actions/deploy/invocations/inv_1/complete');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({ output: { ok: true }, duration_ms: 12 });
    });

    it('agents.events.emit() posts a session event', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      mockFetch.mockImplementation(() => mockResponse({ id: 'evt_1', agent_id: 'agent_1', type: 'status.active', payload: {}, created_at: '2025-01-01' }, true, 201));
      await relay.agents.events.emit('Worker', { type: 'status.active' });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/agents/Worker/events');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({ type: 'status.active' });
    });

    it('agents.events.list() gets session events with filters', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      mockFetch.mockImplementation(() => mockResponse([]));
      await relay.agents.events.list('Worker', { type: 'status.active', limit: 50 });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/agents/Worker/events?type=status.active&limit=50');
      expect(init.method).toBe('GET');
    });

    it('certify.submit() posts to /v1/certify', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      mockFetch.mockImplementation(() => mockResponse({ id: 'cert_1', agent_url: 'https://a.dev', level: 1, passed: true, passed_tests: 3, total_tests: 3, tests: [] }, true, 201));
      await relay.certify.submit({ agentUrl: 'https://a.dev', level: 1 });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/certify');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({ agent_url: 'https://a.dev', level: 1 });
    });

    it('certify.badgeUrl() builds the public badge URL', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      expect(relay.certify.badgeUrl('cert_1')).toBe('https://cast.agentrelay.com/v1/certify/cert_1/badge.svg');
    });

    it('listDirectory() gets /v1/directory/agents with status filter', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      mockFetch.mockImplementation(() => mockResponse([]));
      await relay.listDirectory({ status: 'active', limit: 10 });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/directory/agents?status=active&limit=10');
      expect(init.method).toBe('GET');
    });

    it('rateDirectoryAgent() posts a rating', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      mockFetch.mockImplementation(() => mockResponse({ id: 'drate_1', score: 5, review: 'great', rater_agent_id: 'a1', rater_agent_name: 'A', created_at: '2025-01-01', updated_at: '2025-01-01' }, true, 201));
      await relay.rateDirectoryAgent('my-agent', { score: 5, review: 'great' });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/directory/agents/my-agent/ratings');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({ score: 5, review: 'great' });
    });

    it('searchSkills() gets /v1/skills/search', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      mockFetch.mockImplementation(() => mockResponse([]));
      await relay.searchSkills({ q: 'deploy', limit: 5 });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/skills/search?q=deploy&limit=5');
      expect(init.method).toBe('GET');
    });

    it('routeFeedback() posts to /v1/route/feedback', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      mockFetch.mockImplementation(() => mockResponse({ ok: true }));
      await relay.routeFeedback({ agentName: 'Worker', success: true });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/route/feedback');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({ agent_name: 'Worker', success: true });
    });

    it('console.stats() gets /v1/console/stats with window', async () => {
      const { RelayCast } = await import('../relay.js');
      const relay = new RelayCast({ apiKey: 'rk_live_test123' });
      mockFetch.mockImplementation(() => mockResponse({ window_days: 7 }));
      await relay.console.stats({ days: 7 });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/console/stats?days=7');
      expect(init.method).toBe('GET');
    });
  });

  // === Rich Message Blocks (on AgentClient.send / reply) ===

  describe('rich message blocks', () => {
    let me: AgentClient;

    beforeEach(() => {
      me = new AgentClient(new HttpClient({ apiKey: 'at_live_agent123' }));
    });

    it('send() passes blocks in the request body', async () => {
      const blocks = [
        { type: 'header' as const, text: 'Deploy Report' },
        { type: 'fields' as const, fields: [{ label: 'Status', value: 'Success' }] },
        { type: 'divider' as const },
      ];

      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1' }));
      await me.send('#ops', 'Deploy complete', { blocks });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/channels/ops/messages');
      expect(init.method).toBe('POST');
      const body = JSON.parse(init.body);
      expect(body.text).toBe('Deploy complete');
      expect(body.blocks).toEqual(blocks);
    });

    it('send() works without blocks (backward-compatible)', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1' }));
      await me.send('general', 'hello');

      const body = JSON.parse(mockFetch.mock.calls[0]![1].body);
      expect(body.text).toBe('hello');
      expect(body.blocks).toBeUndefined();
    });

    it('send() passes both blocks and attachments', async () => {
      const blocks = [{ type: 'text' as const, text: 'See attached' }];

      mockFetch.mockImplementation(() => mockResponse({ id: 'm_1' }));
      await me.send('dev', 'File report', { blocks, attachments: ['f_1'] });

      const body = JSON.parse(mockFetch.mock.calls[0]![1].body);
      expect(body.blocks).toEqual(blocks);
      expect(body.attachments).toEqual(['f_1']);
    });

    it('reply() passes blocks in the request body', async () => {
      const blocks = [
        { type: 'actions' as const, elements: [{ type: 'button' as const, text: 'Approve', action_id: 'approve' }] },
      ];

      mockFetch.mockImplementation(() => mockResponse({ id: 'm_2' }));
      await me.reply('m_1', 'Please review', { blocks });

      const [url, init] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://cast.agentrelay.com/v1/messages/m_1/replies');
      expect(init.method).toBe('POST');
      const body = JSON.parse(init.body);
      expect(body.text).toBe('Please review');
      expect(body.blocks).toEqual(blocks);
    });

    it('reply() works without blocks (backward-compatible)', async () => {
      mockFetch.mockImplementation(() => mockResponse({ id: 'm_2' }));
      await me.reply('m_1', 'Got it');

      const body = JSON.parse(mockFetch.mock.calls[0]![1].body);
      expect(body.text).toBe('Got it');
      expect(body.blocks).toBeUndefined();
    });
  });
});
