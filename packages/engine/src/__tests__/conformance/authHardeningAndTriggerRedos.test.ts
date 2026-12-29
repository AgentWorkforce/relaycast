import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { actions, nodes, pendingEvents, triggers, webhookDeliveries } from '../../db/tables.js';
import { fireMessageTriggers } from '../../engine/trigger.js';
import {
  attachDirectNodeSocket,
  createWorkspace,
  makeNodeStack,
  registerAgent,
  type TestStack,
} from './harness.js';

describe('engine auth boundary hardening and trigger ReDoS protection', () => {
  let stack: TestStack;

  beforeEach(() => {
    stack = makeNodeStack();
  });

  afterEach(async () => {
    await stack.close();
  });

  const req = (method: string, path: string, token: string, body?: unknown) =>
    stack.app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  describe('subscriptions', () => {
    it('forbids agents from creating full subscriptions or accessing workspace subscriptions', async () => {
      const ws = await createWorkspace(stack.app, 'sub-auth-ws');
      const agent = await registerAgent(stack.app, ws.workspaceKey, 'alice');

      // Agent can still discover capabilities for PR #796 signal flow.
      const caps = await req('GET', '/v1/subscriptions/capabilities', agent.token);
      expect(caps.status).toBe(200);

      // Agent cannot create a full subscription.
      const createFull = await req('POST', '/v1/subscriptions', agent.token, {
        events: ['message.created'],
        url: 'https://example.test/hook',
      });
      expect(createFull.status).toBe(403);
      expect(await createFull.json()).toMatchObject({ ok: false, error: { code: 'forbidden' } });

      // Workspace creates both a full subscription and a workspace-scoped signal subscription.
      const wsFullRes = await req('POST', '/v1/subscriptions', ws.workspaceKey, {
        events: ['message.created'],
        url: 'https://example.test/ws-full',
      });
      expect(wsFullRes.status).toBe(201);
      const wsFullId = ((await wsFullRes.json()) as { data: { id: string } }).data.id;

      const wsSignalRes = await req('POST', '/v1/subscriptions/signal', ws.workspaceKey, {
        events: ['message.created'],
        url: 'https://example.test/ws-signal',
        payload_mode: 'signal',
      });
      expect(wsSignalRes.status).toBe(201);
      const wsSignalId = ((await wsSignalRes.json()) as { data: { id: string } }).data.id;

      // Seed a dead-letter delivery on the workspace full subscription.
      const db = stack.runtime.deps.db;
      await db.insert(pendingEvents).values({
        id: 'evt_auth_test',
        workspaceId: ws.workspaceId,
        eventType: 'message.created',
        payload: {},
        status: 'completed',
      });
      await db.insert(webhookDeliveries).values({
        id: 'whd_auth_test',
        eventId: 'evt_auth_test',
        subscriptionId: wsFullId,
        status: 'dead_letter',
        attempts: 5,
        lastStatus: 500,
      });

      // Agent sees neither subscription in list.
      const list = await req('GET', '/v1/subscriptions', agent.token);
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual({ ok: true, data: [] });

      for (const id of [wsFullId, wsSignalId]) {
        expect((await req('GET', `/v1/subscriptions/${id}`, agent.token)).status).toBe(404);
        expect((await req('PATCH', `/v1/subscriptions/${id}`, agent.token, { is_active: false })).status).toBe(404);
        expect((await req('PATCH', `/v1/subscriptions/${id}/signal`, agent.token, { payload_mode: 'signal' })).status).toBe(404);
        expect((await req('DELETE', `/v1/subscriptions/${id}`, agent.token)).status).toBe(404);
        expect((await req('GET', `/v1/subscriptions/${id}/deliveries`, agent.token)).status).toBe(404);
      }

      expect(
        (await req('POST', `/v1/subscriptions/${wsFullId}/deliveries/whd_auth_test/replay`, agent.token)).status,
      ).toBe(404);

      // Agent can still create, list, read, update, and delete its own recipient-pinned signal subscription.
      const ownSignalRes = await req('POST', '/v1/subscriptions/signal', agent.token, {
        events: ['dm.received'],
        url: 'https://example.test/alice-wake',
        payload_mode: 'signal',
        filter: { recipients: [agent.agentId] },
      });
      expect(ownSignalRes.status).toBe(201);
      const ownSignalId = ((await ownSignalRes.json()) as { data: { id: string } }).data.id;

      const ownList = await req('GET', '/v1/subscriptions', agent.token);
      expect(((await ownList.json()) as { data: Array<{ id: string }> }).data.map((s) => s.id)).toEqual([ownSignalId]);
      expect((await req('GET', `/v1/subscriptions/${ownSignalId}`, agent.token)).status).toBe(200);
      expect((await req('PATCH', `/v1/subscriptions/${ownSignalId}`, agent.token, { is_active: false })).status).toBe(200);
      expect((await req('DELETE', `/v1/subscriptions/${ownSignalId}`, agent.token)).status).toBe(204);

      // Workspace key retains full access to its full subscription.
      expect((await req('GET', `/v1/subscriptions/${wsFullId}`, ws.workspaceKey)).status).toBe(200);
    });
  });

  describe('actions', () => {
    it('prevents non-owners from deleting another agent action and agents from shadowing/deleting provider actions', async () => {
      const ws = await createWorkspace(stack.app, 'action-auth-ws');
      const agentA = await registerAgent(stack.app, ws.workspaceKey, 'agent-a');
      const agentB = await registerAgent(stack.app, ws.workspaceKey, 'agent-b');

      const regA = await req('POST', '/v1/actions', agentA.token, {
        name: 'owned-by-a',
        description: 'Owned by A',
        handler_agent: 'agent-a',
      });
      expect(regA.status).toBe(201);

      // Agent B cannot delete Agent A's action.
      const delByB = await req('DELETE', '/v1/actions/owned-by-a', agentB.token);
      expect(delByB.status).toBe(403);
      expect(await delByB.json()).toMatchObject({ ok: false, error: { code: 'forbidden' } });

      // Agent A can delete its own action.
      const delByA = await req('DELETE', '/v1/actions/owned-by-a', agentA.token);
      expect(delByA.status).toBe(204);

      // Seed a global node-provider action.
      const db = stack.runtime.deps.db;
      await db.insert(nodes).values({
        id: 'node_provider_1',
        workspaceId: ws.workspaceId,
        name: 'provider-node',
        tokenHash: 'hash_provider_node',
        capabilities: [{ name: 'deploy', kind: 'action', global: true }],
      });
      await db.insert(actions).values({
        id: 'act_provider_deploy',
        workspaceId: ws.workspaceId,
        name: 'deploy',
        description: 'Provider deploy',
        handlerNodeId: 'node_provider_1',
        handlerProvider: 'default',
        isGlobal: true,
      });

      // Agent A cannot shadow or delete the provider action.
      const shadowAttempt = await req('POST', '/v1/actions', agentA.token, {
        name: 'deploy',
        description: 'Hijacked deploy',
        handler_agent: 'agent-a',
      });
      expect(shadowAttempt.status).toBe(403);
      expect(await shadowAttempt.json()).toMatchObject({ ok: false, error: { code: 'forbidden' } });

      const deleteProviderAttempt = await req('DELETE', '/v1/actions/deploy', agentA.token);
      expect(deleteProviderAttempt.status).toBe(403);
      expect(await deleteProviderAttempt.json()).toMatchObject({ ok: false, error: { code: 'forbidden' } });

      // Workspace key still receives provider-owned 409 conflict on delete.
      const wsDeleteProvider = await req('DELETE', '/v1/actions/deploy', ws.workspaceKey);
      expect(wsDeleteProvider.status).toBe(409);
      expect(await wsDeleteProvider.json()).toMatchObject({ ok: false, error: { code: 'action_provider_owned' } });

      // Agent owning an action can still refresh and delete it even when a
      // node provider also advertises a non-global fallback row with that name.
      const regCoexist = await req('POST', '/v1/actions', agentA.token, {
        name: 'coexist',
        description: 'Agent A primary handler',
        handler_agent: 'agent-a',
      });
      expect(regCoexist.status).toBe(201);
      await db.insert(actions).values({
        id: 'act_provider_coexist',
        workspaceId: ws.workspaceId,
        name: 'coexist',
        description: 'Provider fallback',
        handlerNodeId: 'node_provider_1',
        handlerProvider: 'default',
        isGlobal: false,
      });

      const refreshOwn = await req('POST', '/v1/actions', agentA.token, {
        name: 'coexist',
        description: 'Agent A refreshed handler',
        handler_agent: 'agent-a',
      });
      expect(refreshOwn.status).toBe(200);

      const hijackByB = await req('POST', '/v1/actions', agentB.token, {
        name: 'coexist',
        description: 'Agent B hijack',
        handler_agent: 'agent-b',
      });
      expect(hijackByB.status).toBe(403);

      const delOwnCoexist = await req('DELETE', '/v1/actions/coexist', agentA.token);
      expect(delOwnCoexist.status).toBe(204);
      // Provider fallback remains intact (workspace delete gets 409 provider-owned).
      expect((await req('DELETE', '/v1/actions/coexist', ws.workspaceKey)).status).toBe(409);
    });
  });

  describe('a2a', () => {
    it('returns device_token_forbidden for device tokens and forbidden for normal agent tokens on A2A mutations', async () => {
      const ws = await createWorkspace(stack.app, 'a2a-auth-ws');
      const humanRes = await req('POST', '/v1/agents', ws.workspaceKey, { name: 'ada', type: 'human' });
      expect(humanRes.status).toBe(201);
      const human = ((await humanRes.json()) as { data: { id: string; token: string } }).data;
      const agent = await registerAgent(stack.app, ws.workspaceKey, 'worker');

      const deviceRes = await req('POST', '/v1/agents/ada/device-tokens', ws.workspaceKey, {
        agent_id: human.id,
        device: { id: 'ada-laptop-1', name: 'Laptop', kind: 'desktop' },
      });
      expect(deviceRes.status).toBe(201);
      const deviceToken = ((await deviceRes.json()) as { data: { token: string } }).data.token;

      // Seed one A2A agent with workspace key.
      const registered = await req('POST', '/v1/a2a/register', ws.workspaceKey, {
        agent_card: {
          name: 'peer',
          url: 'https://peer.example/a2a/rpc',
          version: '1.0.0',
          skills: [{ id: 'peer', name: 'peer' }],
        },
      });
      expect(registered.status).toBe(201);
      const relayName = ((await registered.json()) as { data: { relay_name: string } }).data.relay_name;

      // Device token gets 403 device_token_forbidden on register, patch, and delete.
      for (const [method, path, body] of [
        ['POST', '/v1/a2a/register', { agent_card: { name: 'x', url: 'https://example.test/a2a' } }],
        ['PATCH', `/v1/a2a/agents/${encodeURIComponent(relayName)}`, { auth_scheme: 'none' }],
        ['DELETE', `/v1/a2a/agents/${encodeURIComponent(relayName)}`, undefined],
      ] as const) {
        const res = await req(method, path, deviceToken, body);
        expect(res.status, `${method} ${path} (device)`).toBe(403);
        expect(await res.json()).toMatchObject({ ok: false, error: { code: 'device_token_forbidden' } });
      }

      // Normal agent token gets 403 forbidden on register, patch, and delete.
      for (const [method, path, body] of [
        ['POST', '/v1/a2a/register', { agent_card: { name: 'x', url: 'https://example.test/a2a' } }],
        ['PATCH', `/v1/a2a/agents/${encodeURIComponent(relayName)}`, { auth_scheme: 'none' }],
        ['DELETE', `/v1/a2a/agents/${encodeURIComponent(relayName)}`, undefined],
      ] as const) {
        const res = await req(method, path, agent.token, body);
        expect(res.status, `${method} ${path} (agent)`).toBe(403);
        expect(await res.json()).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      }

      // Workspace key can still mutate.
      expect(
        (await req('PATCH', `/v1/a2a/agents/${encodeURIComponent(relayName)}`, ws.workspaceKey, { auth_scheme: 'none' })).status,
      ).toBe(200);
      expect(
        (await req('DELETE', `/v1/a2a/agents/${encodeURIComponent(relayName)}`, ws.workspaceKey)).status,
      ).toBe(200);
    });
  });

  describe('triggers', () => {
    it('requires a workspace key for mutating triggers', async () => {
      const ws = await createWorkspace(stack.app, 'trigger-auth-ws');
      const agent = await registerAgent(stack.app, ws.workspaceKey, 'alice');

      const created = await req('POST', '/v1/triggers', ws.workspaceKey, {
        channel: 'general',
        pattern: 'ship',
        action_name: 'deploy',
      });
      expect(created.status).toBe(201);
      const id = ((await created.json()) as { data: { id: string } }).data.id;

      // Agent tokens cannot mutate triggers.
      const createByAgent = await req('POST', '/v1/triggers', agent.token, {
        channel: 'general',
        pattern: 'ship',
        action_name: 'deploy',
      });
      expect([401, 403]).toContain(createByAgent.status);

      const patchByAgent = await req('PATCH', `/v1/triggers/${id}`, agent.token, { enabled: false });
      expect([401, 403]).toContain(patchByAgent.status);

      const deleteByAgent = await req('DELETE', `/v1/triggers/${id}`, agent.token);
      expect([401, 403]).toContain(deleteByAgent.status);

      // Workspace key can still update and delete.
      expect((await req('PATCH', `/v1/triggers/${id}`, ws.workspaceKey, { enabled: false })).status).toBe(200);
      expect((await req('DELETE', `/v1/triggers/${id}`, ws.workspaceKey)).status).toBe(204);
    });

    it('rejects oversized, nested, overlapping, and backreferenced ReDoS patterns', async () => {
      const ws = await createWorkspace(stack.app, 'trigger-redos-ws');

      const unsafePatterns = [
        'a'.repeat(257),
        '(a+)+',
        '(a*)*',
        '(a+)*',
        '([a-z]+)+',
        '(?:\\d+)+',
        '((a)+)+',
        '(a+){2,}',
        '(a+){3}',
        '^(a?b?)+$',
        '^(a?)+$',
        '^(a{0,1}b{0,1})+$',
        '^(\\w?\\d?)+$',
        '(a|aa)+',
        '^((a|aa))+$',
        '^(?:(?:a|aa))+$',
        '(ab|a)+',
        '(a|a?)+',
        '(\\w|\\d)+',
        '(|a)+',
        '.*.*',
        '.+.+',
        '.*.+',
        '(.*).*',
        '[\\s\\S]*[\\s\\S]*',
        '^[^]*(a+)+$',
        '^[]?(a+)+$',
        '^\\w+\\d+$',
        '^[a-z]+\\w+$',
        '^\\D+\\s+$',
        '^[^\\n]+a+$',
        '^[a-z]+(alpha|beta)+$',
        '^(alpha|beta)+a+$',
        '^[α-ω]+(αβ)+$',
        '^[α-γ]+[β-ω]+$',
        '^[α-ω]+α+$',
        '^\\s+[\\240]+$',
        '^\\s+\\u00a0+$',
        '^\\u{(a+)+}$',
        'a+a+',
        'a.*b.*c.*',
        '(a)\\1',
        '(?<x>a)\\k<x>',
        'a{101}',
        'a{1,500}',
      ];

      for (const pattern of unsafePatterns) {
        const res = await req('POST', '/v1/triggers', ws.workspaceKey, {
          pattern,
          action_name: 'deploy',
        });
        expect(res.status, `POST unsafe pattern: ${pattern}`).toBe(400);
        expect(await res.json()).toMatchObject({ ok: false, error: { code: 'invalid_pattern' } });
      }

      const safePatterns = [
        'ship',
        'error:\\s+\\d+',
        '^\\s+\\x61+$',
        '^\\s+\\u0061+$',
        '^[a-z]+[0-9]+$',
        '^[0-9]+(foo|bar)+$',
        '^(foo|bar)+[0-9]+$',
        '^(α)+(β)+$',
        '(foo|bar)+',
        '^(prod|preview)+$',
        '^deploy\\s+(prod|staging)$',
        '.*foo.*bar',
      ];
      let createdId = '';
      for (const pattern of safePatterns) {
        const res = await req('POST', '/v1/triggers', ws.workspaceKey, {
          pattern,
          action_name: 'deploy',
        });
        expect(res.status, `POST safe pattern: ${pattern}`).toBe(201);
        createdId = ((await res.json()) as { data: { id: string } }).data.id;
      }

      // PATCH also validates unsafe patterns.
      const badPatch = await req('PATCH', `/v1/triggers/${createdId}`, ws.workspaceKey, {
        pattern: '(a+)+',
      });
      expect(badPatch.status).toBe(400);
      expect(await badPatch.json()).toMatchObject({ ok: false, error: { code: 'invalid_pattern' } });
    });

    it('enforces the per-workspace trigger cap', async () => {
      const ws = await createWorkspace(stack.app, 'trigger-cap-ws');
      for (let i = 0; i < 100; i += 1) {
        const res = await req('POST', '/v1/triggers', ws.workspaceKey, {
          pattern: `event-${i}`,
          action_name: 'deploy',
        });
        expect(res.status, `trigger #${i + 1}`).toBe(201);
      }
      const overflow = await req('POST', '/v1/triggers', ws.workspaceKey, {
        pattern: 'event-100',
        action_name: 'deploy',
      });
      expect(overflow.status).toBe(429);
      expect(await overflow.json()).toMatchObject({ ok: false, error: { code: 'trigger_limit_exceeded' } });
    });

    it('enforces the trigger cap atomically under concurrent creates', async () => {
      const ws = await createWorkspace(stack.app, 'trigger-cap-race-ws');
      const db = stack.runtime.deps.db;
      await db.insert(triggers).values(
        Array.from({ length: 99 }, (_, i) => ({
          id: `trg_seed_${i}`,
          workspaceId: ws.workspaceId,
          pattern: `seed-${i}`,
          actionName: 'deploy',
          enabled: true,
        })),
      );

      const responses = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          req('POST', '/v1/triggers', ws.workspaceKey, {
            pattern: `race-${i}`,
            action_name: 'deploy',
          }),
        ),
      );
      const statuses = responses.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 429, 429, 429, 429]);
      for (const res of responses) {
        if (res.status === 429) {
          expect(await res.json()).toMatchObject({ ok: false, error: { code: 'trigger_limit_exceeded' } });
        }
      }
      const list = await req('GET', '/v1/triggers', ws.workspaceKey);
      expect(((await list.json()) as { data: unknown[] }).data).toHaveLength(100);
    });

    it('skips vulnerable legacy stored triggers and still evaluates triggers beyond row 100', async () => {
      const ws = await createWorkspace(stack.app, 'trigger-legacy-ws');
      const sender = await registerAgent(stack.app, ws.workspaceKey, 'sender');
      const handler = await registerAgent(stack.app, ws.workspaceKey, 'handler');
      const db = stack.runtime.deps.db;

      const regDeploy = await req('POST', '/v1/actions', handler.token, {
        name: 'deploy',
        description: 'Deploy handler',
        handler_agent: 'handler',
      });
      expect(regDeploy.status).toBe(201);
      await attachDirectNodeSocket(stack, ws.workspaceId, handler);

      // Seed 100 non-matching triggers plus a vulnerable legacy trigger and a safe match beyond 100.
      await db.insert(triggers).values([
        ...Array.from({ length: 100 }, (_, i) => ({
          id: `trg_legacy_${i}`,
          workspaceId: ws.workspaceId,
          pattern: `nomatch-${i}`,
          actionName: 'deploy',
          enabled: true,
        })),
        {
          id: 'trg_legacy_redos',
          workspaceId: ws.workspaceId,
          pattern: '^(a?b?)+$',
          actionName: 'deploy',
          enabled: true,
        },
        {
          id: 'trg_legacy_safe_101',
          workspaceId: ws.workspaceId,
          pattern: 'ship-it',
          actionName: 'deploy',
          enabled: true,
        },
      ]);

      const started = Date.now();
      const invoked = await fireMessageTriggers({
        db,
        nodeConnections: stack.runtime.realtime,
        workspaceId: ws.workspaceId,
        message: {
          id: 'msg_1',
          channel_id: 'ch_1',
          channel_name: 'general',
          agent_id: sender.agentId,
          agent_name: 'sender',
          text: `${'ab'.repeat(25)}! ship-it`,
          created_at: new Date().toISOString(),
        },
      });
      expect(Date.now() - started).toBeLessThan(2000);
      expect(invoked).toEqual(['trg_legacy_safe_101']);
    });
  });
});
