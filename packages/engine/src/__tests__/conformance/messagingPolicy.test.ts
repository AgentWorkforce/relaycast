import { afterEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import {
  attachDirectNodeSocket,
  createWorkspace,
  makeNodeStack,
  registerAgent,
  type TestStack,
} from './harness.js';
import {
  agents,
  messagingPolicies,
  messagingPolicyAgents,
  messagingPolicyPeople,
  messagingReplyGrants,
} from '../../db/tables.js';
import { loadMessagingPolicy, POLICY_RECHECK_MS } from '../../engine/messagingPolicy.js';
import { conformancePgDb } from './pgMode.js';

/**
 * Messaging policy (docs/messaging-policy.md): Control's internal snapshot
 * push, and enforcement at every admission path. Dark by default: no policy,
 * or mode `off`, is today's behaviour.
 *
 * People: alice (scope everyone, team t1), bob (scope only, nobody allowed),
 * carol (scope everyone). alice -> bob is denied; bob -> alice and anyone ->
 * carol are allowed.
 */
const SECRET = 'messaging-policy-test-secret-0123456789';

type Mode = 'off' | 'audit' | 'enforce';

interface World {
  stack: TestStack;
  workspaceId: string;
  workspaceKey: string;
  alice: Awaited<ReturnType<typeof registerAgent>>;
  bob: Awaited<ReturnType<typeof registerAgent>>;
  carol: Awaited<ReturnType<typeof registerAgent>>;
}

function internal(stack: TestStack, path: string, init: { method?: string; body?: unknown; secret?: string | null } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (init.secret !== null) headers.authorization = `Bearer ${init.secret ?? SECRET}`;
  return stack.app.request(`/internal${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) }),
  });
}

function policyBody(world: Pick<World, 'alice' | 'bob' | 'carol'>, mode: Mode, generation = 1) {
  return {
    generation,
    mode,
    defaultScope: 'everyone',
    people: [
      { personId: 'alice', scope: 'everyone', allow: [], teams: ['t1'], admin: false, guest: false },
      { personId: 'bob', scope: 'only', allow: [], teams: ['t1'], admin: false, guest: false },
      { personId: 'carol', scope: 'everyone', allow: [], teams: [], admin: false, guest: false },
    ],
    guestGrants: [],
    agents: [
      { agentId: world.alice.agentId, personId: 'alice' },
      { agentId: world.bob.agentId, personId: 'bob' },
      { agentId: world.carol.agentId, personId: 'carol' },
    ],
  };
}

async function world(mode: Mode | null): Promise<World> {
  const stack = makeNodeStack({ internalSecret: SECRET });
  const ws = await createWorkspace(stack.app, `policy-${mode ?? 'none'}`);
  const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice-agent');
  const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob-agent');
  const carol = await registerAgent(stack.app, ws.workspaceKey, 'carol-agent');
  const w = { stack, workspaceId: ws.workspaceId, workspaceKey: ws.workspaceKey, alice, bob, carol };
  if (mode) await push(w, policyBody(w, mode));
  return w;
}

async function push(w: Pick<World, 'stack' | 'workspaceId'>, body: unknown) {
  const res = await internal(w.stack, `/workspaces/${w.workspaceId}/messaging-policy`, { method: 'PUT', body });
  expect(res.status).toBe(200);
  return (await res.json() as { data: { generation: number; mode: string; replayed: boolean } }).data;
}

function call(stack: TestStack, token: string, path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
  return stack.app.request(`/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function dm(w: World, from: { token: string }, to: string, extra: Record<string, unknown> = {}) {
  return call(w.stack, from.token, '/dm', { to, text: 'secret body text', ...extra });
}

async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

/** Structured policy lines written while `fn` runs. */
async function policyLines(fn: () => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const warn = vi.spyOn(console, 'warn');
  try {
    await fn();
    return warn.mock.calls
      .map((args) => args[0])
      .filter((line): line is string => typeof line === 'string' && line.startsWith('{"event":"messaging_policy.'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } finally {
    warn.mockRestore();
  }
}

async function replyGrantCount(w: World): Promise<number> {
  return (await w.stack.runtime.deps.db.select().from(messagingReplyGrants)
    .where(eq(messagingReplyGrants.workspaceId, w.workspaceId))).length;
}

describe('messaging policy internal API', () => {
  let w: World;
  afterEach(() => w?.stack.close());

  it('answers the generic 404 when no internal secret is configured', async () => {
    const stack = makeNodeStack();
    try {
      expect((await internal(stack, '/workspaces/ws1/messaging-policy')).status).toBe(404);
      expect((await internal(stack, '/workspaces/ws1/messaging-policy', { method: 'PUT', body: {} })).status).toBe(404);
    } finally {
      await stack.close();
    }
  });

  it('requires the internal bearer; a workspace key is not one', async () => {
    w = await world(null);
    const path = `/workspaces/${w.workspaceId}/messaging-policy`;
    expect((await internal(w.stack, path, { secret: null })).status).toBe(401);
    expect((await internal(w.stack, path, { secret: `${SECRET}x` })).status).toBe(401);
    expect((await internal(w.stack, path, { secret: w.workspaceKey })).status).toBe(401);
    expect((await internal(w.stack, path, { method: 'PUT', secret: w.workspaceKey, body: policyBody(w, 'enforce') })).status).toBe(401);
  });

  it('reports generation 0, mode off for a workspace with no policy, and 404 for an unknown workspace', async () => {
    w = await world(null);
    const res = await internal(w.stack, `/workspaces/${w.workspaceId}/messaging-policy`);
    expect(res.status).toBe(200);
    expect((await json(res)).data).toEqual({ generation: 0, mode: 'off' });
    const unknown = await internal(w.stack, '/workspaces/ws_missing/messaging-policy');
    expect(unknown.status).toBe(404);
    const put = await internal(w.stack, '/workspaces/ws_missing/messaging-policy', { method: 'PUT', body: policyBody(w, 'enforce') });
    expect(put.status).toBe(404);
    expect((await json(put))).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it('validates the snapshot strictly', async () => {
    w = await world(null);
    const path = `/workspaces/${w.workspaceId}/messaging-policy`;
    const valid = policyBody(w, 'enforce');
    for (const body of [
      { ...valid, generation: 0 },
      { ...valid, generation: -1 },
      { ...valid, mode: 'strict' },
      { ...valid, extra: 1 },
      { ...valid, people: [...valid.people, valid.people[0]] },
      { ...valid, agents: [{ agentId: w.alice.agentId, personId: 'nobody' }] },
      { ...valid, guestGrants: [{ guestId: 'alice', personId: 'bob' }] },
    ]) {
      const res = await internal(w.stack, path, { method: 'PUT', body });
      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    }
    const malformed = await internal(w.stack, path, { method: 'PUT', body: '{not json' });
    expect(malformed.status).toBe(400);
    // Nothing was stored.
    expect((await json(await internal(w.stack, path))).data).toEqual({ generation: 0, mode: 'off' });
  });

  it('applies a newer generation, replays an identical one and refuses stale ones', async () => {
    w = await world(null);
    const path = `/workspaces/${w.workspaceId}/messaging-policy`;
    expect(await push(w, policyBody(w, 'audit', 5))).toEqual({ workspace_id: w.workspaceId, generation: 5, mode: 'audit', replayed: false });
    expect(await push(w, policyBody(w, 'audit', 5))).toEqual({ workspace_id: w.workspaceId, generation: 5, mode: 'audit', replayed: true });

    const sameGenerationChanged = await internal(w.stack, path, { method: 'PUT', body: policyBody(w, 'enforce', 5) });
    expect(sameGenerationChanged.status).toBe(409);
    expect(await json(sameGenerationChanged)).toMatchObject({ ok: false, error: { code: 'stale_generation', details: { generation: 5, mode: 'audit' } } });
    const older = await internal(w.stack, path, { method: 'PUT', body: policyBody(w, 'enforce', 4) });
    expect(older.status).toBe(409);
    expect(await json(older)).toMatchObject({ error: { code: 'stale_generation' } });

    expect((await json(await internal(w.stack, path))).data).toEqual({ generation: 5, mode: 'audit' });
    expect(await push(w, policyBody(w, 'enforce', 6))).toMatchObject({ generation: 6, mode: 'enforce', replayed: false });
    expect((await json(await internal(w.stack, path))).data).toEqual({ generation: 6, mode: 'enforce' });
  });

  it('replaces the whole snapshot, scoped to its workspace', async () => {
    w = await world(null);
    const other = await createWorkspace(w.stack.app, 'policy-other');
    const otherAlice = await registerAgent(w.stack.app, other.workspaceKey, 'alice-agent');
    const otherBob = await registerAgent(w.stack.app, other.workspaceKey, 'bob-agent');
    await push(w, policyBody(w, 'enforce', 1));
    const db = w.stack.runtime.deps.db;
    const count = async (table: typeof messagingPolicyPeople | typeof messagingPolicyAgents, workspaceId: string) =>
      (await db.select().from(table).where(eq(table.workspaceId, workspaceId))).length;
    expect(await count(messagingPolicyPeople, w.workspaceId)).toBe(3);
    expect(await count(messagingPolicyAgents, w.workspaceId)).toBe(3);

    const smaller = policyBody(w, 'enforce', 2);
    smaller.people = smaller.people.filter((person) => person.personId !== 'carol');
    smaller.agents = smaller.agents.filter((agent) => agent.personId !== 'carol');
    await push(w, smaller);
    expect(await count(messagingPolicyPeople, w.workspaceId)).toBe(2);
    expect(await count(messagingPolicyAgents, w.workspaceId)).toBe(2);

    // The other workspace has no policy: alice may still message bob there.
    expect((await json(await internal(w.stack, `/workspaces/${other.workspaceId}/messaging-policy`))).data).toEqual({ generation: 0, mode: 'off' });
    const res = await call(w.stack, otherAlice.token, '/dm', { to: 'bob-agent', text: 'hi' });
    expect(res.status).toBe(201);
    expect(otherBob.agentId).not.toBe(w.bob.agentId);
    expect(await count(messagingPolicyPeople, other.workspaceId)).toBe(0);
  });

  it('rechecks the stored generation at most every few seconds', async () => {
    w = await world('enforce');
    const db = w.stack.runtime.deps.db;
    const start = Date.now();
    const first = await loadMessagingPolicy(db, w.workspaceId, start);
    expect(first.mode).toBe('enforce');
    // A write that bypasses this process's push invalidation.
    await db.update(messagingPolicies).set({ mode: 'off', generation: 99 }).where(eq(messagingPolicies.workspaceId, w.workspaceId));
    expect((await loadMessagingPolicy(db, w.workspaceId, start + POLICY_RECHECK_MS - 1)).mode).toBe('enforce');
    expect((await loadMessagingPolicy(db, w.workspaceId, start + POLICY_RECHECK_MS)).mode).toBe('off');
  });
});

describe('messaging policy enforcement', () => {
  let w: World;
  afterEach(() => w?.stack.close());

  describe('direct messages', () => {
    it('enforce refuses with the 404 a missing agent gets', async () => {
      w = await world('enforce');
      const lines = await policyLines(async () => {
        const denied = await dm(w, w.alice, 'bob-agent');
        expect(denied.status).toBe(404);
        const missing = await dm(w, w.alice, 'nobody-agent');
        const deniedBody = await json<{ error: { code: string; message: string } }>(denied);
        const missingBody = await json<{ error: { code: string; message: string } }>(missing);
        expect(deniedBody.error.code).toBe('agent_not_found');
        expect(missingBody.error.code).toBe('agent_not_found');
        expect(deniedBody.error.message).toBe('Agent "bob-agent" not found');
        expect(missingBody.error.message).toBe('Agent "nobody-agent" not found');
      });
      expect(lines).toEqual([expect.objectContaining({
        event: 'messaging_policy.denied', workspace_id: w.workspaceId, from_agent_id: w.alice.agentId,
        to_agent_id: w.bob.agentId, reason: 'not_in_allow_list', surface: 'dm',
      })]);
      expect((await dm(w, w.bob, 'alice-agent')).status).toBe(201);
      expect((await dm(w, w.alice, 'carol-agent')).status).toBe(201);
    });

    it('enforce admits a reply in a conversation the recipient started, for 30 days', async () => {
      w = await world('enforce');
      expect((await dm(w, w.bob, 'alice-agent')).status).toBe(201);
      expect((await dm(w, w.alice, 'bob-agent')).status).toBe(201);
      const [grant] = await w.stack.runtime.deps.db.select().from(messagingReplyGrants)
        .where(and(eq(messagingReplyGrants.workspaceId, w.workspaceId), eq(messagingReplyGrants.fromAgentId, w.alice.agentId)));
      expect(grant).toMatchObject({ toAgentId: w.bob.agentId });
      // An expired grant no longer admits the reply.
      await w.stack.runtime.deps.db.update(messagingReplyGrants)
        .set({ grantedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) })
        .where(eq(messagingReplyGrants.workspaceId, w.workspaceId));
      expect((await dm(w, w.alice, 'bob-agent')).status).toBe(404);
    });

    it('enforce honours reply_to_message_id naming a message the recipient sent the sender', async () => {
      w = await world(null);
      const sent = await dm(w, w.bob, 'alice-agent');
      expect(sent.status).toBe(201);
      const bobMessageId = (await json<{ data: { id: string } }>(sent)).data.id;
      // Off mode records no grant.
      expect(await replyGrantCount(w)).toBe(0);
      await push(w, policyBody(w, 'enforce'));
      expect((await dm(w, w.alice, 'bob-agent')).status).toBe(404);
      expect((await dm(w, w.alice, 'bob-agent', { reply_to_message_id: bobMessageId })).status).toBe(201);
    });

    it('audit logs would_deny without message content and delivers', async () => {
      w = await world('audit');
      const lines = await policyLines(async () => {
        expect((await dm(w, w.alice, 'bob-agent')).status).toBe(201);
      });
      expect(lines).toEqual([{
        event: 'messaging_policy.would_deny', workspace_id: w.workspaceId, from_agent_id: w.alice.agentId,
        to_agent_id: w.bob.agentId, reason: 'not_in_allow_list', surface: 'dm',
      }]);
      expect(JSON.stringify(lines)).not.toContain('secret body text');
      const inbox = await call(w.stack, w.bob.token, '/inbox');
      expect(inbox.status).toBe(200);
    });

    it('audit logs a recipient with no known owner and delivers', async () => {
      w = await world(null);
      const stray = await registerAgent(w.stack.app, w.workspaceKey, 'stray-agent');
      await push(w, policyBody(w, 'audit'));
      const lines = await policyLines(async () => {
        expect((await dm(w, w.alice, 'stray-agent')).status).toBe(201);
      });
      expect(lines).toEqual([expect.objectContaining({ event: 'messaging_policy.unowned_recipient', to_agent_id: stray.agentId, reason: 'recipient_unowned' })]);
    });

    it('no policy and mode off are unchanged and write no reply grants', async () => {
      w = await world(null);
      expect((await dm(w, w.alice, 'bob-agent')).status).toBe(201);
      await push(w, policyBody(w, 'off'));
      expect((await dm(w, w.alice, 'bob-agent')).status).toBe(201);
      expect(await replyGrantCount(w)).toBe(0);
    });

    it.skipIf(Boolean(conformancePgDb()))('mode off reads nothing but the cached mode row', async () => {
      w = await world(null);
      const sqlite = w.stack.runtime.handle.sqlite;
      const prepare = vi.spyOn(sqlite, 'prepare');
      const policyStatements = () => prepare.mock.calls.filter(([source]) => String(source).includes('messaging_')).length;
      expect((await dm(w, w.alice, 'bob-agent')).status).toBe(201);
      expect(policyStatements()).toBeLessThanOrEqual(1);
      prepare.mockClear();
      for (let index = 0; index < 5; index += 1) expect((await dm(w, w.alice, 'bob-agent')).status).toBe(201);
      expect(policyStatements()).toBe(0);
      prepare.mockRestore();
    });
  });

  describe('group DMs', () => {
    async function group(w: World, creator: { token: string }, participants: string[]) {
      return call(w.stack, creator.token, '/dm/group', { participants });
    }

    it('enforce checks create, every recipient of a post and an added participant', async () => {
      w = await world('enforce');
      const denied = await group(w, w.alice, ['bob-agent']);
      expect(denied.status).toBe(404);
      expect(await json(denied)).toMatchObject({ error: { code: 'agent_not_found', message: 'Agent "bob-agent" not found' } });

      const created = await group(w, w.bob, ['alice-agent', 'carol-agent']);
      expect(created.status).toBe(201);
      const conversationId = (await json<{ data: { id: string } }>(created)).data.id;
      // alice may not message bob, and bob has not written in this group yet.
      const early = await call(w.stack, w.alice.token, `/dm/${conversationId}/messages`, { text: 'hi all' });
      expect(early.status).toBe(404);
      // Adding a participant is messaging them.
      const carolGroup = await group(w, w.carol, ['alice-agent']);
      const carolConversation = (await json<{ data: { id: string } }>(carolGroup)).data.id;
      const add = await call(w.stack, w.alice.token, `/dm/${carolConversation}/participants`, { agent_name: 'bob-agent' });
      expect(add.status).toBe(404);
      expect(await json(add)).toMatchObject({ error: { code: 'agent_not_found' } });
      expect((await call(w.stack, w.alice.token, `/dm/${carolConversation}/participants`, { agent_name: 'nobody-agent' })).status).toBe(404);

      expect((await call(w.stack, w.bob.token, `/dm/${conversationId}/messages`, { text: 'welcome' })).status).toBe(201);
      // bob's post is a conversation he started with alice: she may answer.
      expect((await call(w.stack, w.alice.token, `/dm/${conversationId}/messages`, { text: 'thanks' })).status).toBe(201);

    });

    it('audit logs and admits; off is unchanged', async () => {
      w = await world('audit');
      const lines = await policyLines(async () => {
        const created = await group(w, w.alice, ['bob-agent']);
        expect(created.status).toBe(201);
        const conversationId = (await json<{ data: { id: string } }>(created)).data.id;
        expect((await call(w.stack, w.alice.token, `/dm/${conversationId}/messages`, { text: 'hi' })).status).toBe(201);
      });
      expect(lines.map((line) => [line.event, line.surface])).toEqual([
        ['messaging_policy.would_deny', 'group_dm.create'],
        ['messaging_policy.would_deny', 'group_dm.post'],
      ]);
      await w.stack.close();

      w = await world(null);
      const created = await group(w, w.alice, ['bob-agent']);
      expect(created.status).toBe(201);
      const conversationId = (await json<{ data: { id: string } }>(created)).data.id;
      expect((await call(w.stack, w.alice.token, `/dm/${conversationId}/messages`, { text: 'hi' })).status).toBe(201);
    });
  });

  describe('DM thread replies', () => {
    it('enforce checks every other participant; answering the recipient is a reply', async () => {
      w = await world(null);
      const sent = await dm(w, w.alice, 'bob-agent');
      const parentId = (await json<{ data: { id: string } }>(sent)).data.id;
      await push(w, policyBody(w, 'enforce'));

      const denied = await call(w.stack, w.alice.token, `/messages/${parentId}/replies`, { text: 'following up' });
      expect(denied.status).toBe(404);
      expect(await json(denied)).toMatchObject({ error: { code: 'agent_not_found' } });
      // bob may message alice, and his reply opens the way back.
      const bobReply = await call(w.stack, w.bob.token, `/messages/${parentId}/replies`, { text: 'ok' });
      expect(bobReply.status).toBe(201);
      expect((await call(w.stack, w.alice.token, `/messages/${parentId}/replies`, { text: 'thanks' })).status).toBe(201);
    });

    it('audit logs and admits', async () => {
      w = await world(null);
      const parentId = (await json<{ data: { id: string } }>(await dm(w, w.alice, 'bob-agent'))).data.id;
      await push(w, policyBody(w, 'audit'));
      const lines = await policyLines(async () => {
        expect((await call(w.stack, w.alice.token, `/messages/${parentId}/replies`, { text: 'again' })).status).toBe(201);
      });
      expect(lines).toEqual([expect.objectContaining({ event: 'messaging_policy.would_deny', surface: 'thread.reply' })]);
    });
  });

  describe('action invoke', () => {
    async function registerBobAction(w: World) {
      const register = await call(w.stack, w.bob.token, '/actions', { name: 'bob.lookup', description: 'Look up', handler_agent: 'bob-agent' });
      expect(register.status).toBe(201);
      // The handler's connection is gone, so an admitted invoke fails fast
      // with 503 handler_unavailable: the policy check runs before that.
      const node = await attachDirectNodeSocket(w.stack, w.workspaceId, w.bob);
      await node.handle.handleClose();
      await w.stack.runtime.deps.db.update(agents)
        .set({ locationType: 'via_node', locationNodeId: node.nodeId })
        .where(eq(agents.id, w.bob.agentId));
    }

    it('enforce answers the 404 an unknown action gets', async () => {
      w = await world('enforce');
      await registerBobAction(w);
      const denied = await call(w.stack, w.alice.token, '/actions/bob.lookup/invoke', { input: {} });
      expect(denied.status).toBe(404);
      expect(await json(denied)).toMatchObject({ error: { code: 'action_not_found', message: 'Action "bob.lookup" not found' } });
      expect((await call(w.stack, w.carol.token, '/actions/bob.lookup/invoke', { input: {} })).status).toBe(404);
      // An admitted invoke reaches the handler liveness check.
      expect((await call(w.stack, w.bob.token, '/actions/bob.lookup/invoke', { input: {} })).status).toBe(503);
    });

    it('audit logs and admits; off is unchanged', async () => {
      w = await world('audit');
      await registerBobAction(w);
      const lines = await policyLines(async () => {
        expect((await call(w.stack, w.alice.token, '/actions/bob.lookup/invoke', { input: {} })).status).toBe(503);
      });
      expect(lines).toEqual([expect.objectContaining({ event: 'messaging_policy.would_deny', surface: 'action.invoke' })]);
      await w.stack.close();
      w = await world(null);
      await registerBobAction(w);
      expect((await call(w.stack, w.alice.token, '/actions/bob.lookup/invoke', { input: {} })).status).toBe(503);
    });
  });

  describe('agent release', () => {
    it('enforce refuses releasing an agent the caller may not message, as a missing agent', async () => {
      w = await world('enforce');
      const denied = await call(w.stack, w.alice.token, '/agents/release', { name: 'bob-agent' });
      expect(denied.status).toBe(404);
      expect(await json(denied)).toMatchObject({ error: { code: 'agent_not_found', message: 'Agent "bob-agent" not found' } });
      const [bob] = await w.stack.runtime.deps.db.select({ status: agents.status }).from(agents).where(eq(agents.id, w.bob.agentId));
      expect(bob.status).not.toBe('released');
    });

    it('audit logs and admits; the workspace key is not gated', async () => {
      // An admitted release of an agent with no live host is 503
      // agent_host_unavailable: past the policy check.
      const admitted = async (res: Response) => {
        expect(res.status).toBe(503);
        expect(await json(res)).toMatchObject({ error: { code: 'agent_host_unavailable' } });
      };
      w = await world('audit');
      const lines = await policyLines(async () => {
        await admitted(await call(w.stack, w.alice.token, '/agents/release', { name: 'bob-agent' }));
      });
      expect(lines).toEqual([expect.objectContaining({ event: 'messaging_policy.would_deny', surface: 'action.release' })]);
      await push(w, policyBody(w, 'enforce', 2));
      await admitted(await call(w.stack, w.workspaceKey, '/agents/release', { name: 'bob-agent' }));
      await admitted(await call(w.stack, w.bob.token, '/agents/release', { name: 'alice-agent' }));
    });
  });
});

describe('messaging policy discovery', () => {
  let w: World;
  afterEach(() => w?.stack.close());

  const names = (rows: Array<{ agent_name?: string; name?: string }>) => rows.map((row) => row.agent_name ?? row.name).sort();

  async function seedDirectory(w: World) {
    for (const [slug, source] of [['bob-dir', 'bob-agent'], ['carol-dir', 'carol-agent'], ['external-dir', undefined]] as const) {
      const res = await call(w.stack, w.workspaceKey, '/directory/agents', { slug, name: slug, tags: ['helper'], ...(source ? { source_agent_name: source } : {}) });
      expect(res.status).toBe(201);
    }
  }

  async function seedConsoleStats(w: World) {
    for (const agent of [w.alice, w.bob, w.carol]) {
      expect((await call(w.stack, agent.token, '/channels/general/messages', { text: 'hello' })).status).toBe(201);
    }
  }

  it('enforce hides agents the caller may not message', async () => {
    w = await world(null);
    await seedDirectory(w);
    await seedConsoleStats(w);
    await push(w, policyBody(w, 'enforce'));

    const presence = await json<{ data: Array<{ agent_name: string }> }>(await call(w.stack, w.alice.token, '/agents/presence'));
    expect(names(presence.data)).toEqual(['alice-agent', 'carol-agent']);
    const consoleAgents = await json<{ data: Array<{ agent_name: string }> }>(await call(w.stack, w.alice.token, '/console/agents'));
    expect(names(consoleAgents.data)).toEqual(['alice-agent', 'carol-agent']);
    const directory = await json<{ data: Array<{ slug: string }> }>(await call(w.stack, w.alice.token, '/directory/agents'));
    expect(directory.data.map((entry) => entry.slug).sort()).toEqual(['carol-dir', 'external-dir']);
    const search = await json<{ data: Array<{ slug: string }> }>(await call(w.stack, w.alice.token, '/directory/search?tags=helper'));
    expect(search.data.map((entry) => entry.slug).sort()).toEqual(['carol-dir', 'external-dir']);

    // bob may message everyone.
    const bobPresence = await json<{ data: Array<{ agent_name: string }> }>(await call(w.stack, w.bob.token, '/agents/presence'));
    expect(names(bobPresence.data)).toEqual(['alice-agent', 'bob-agent', 'carol-agent']);

    // The workspace key sees everything without visible_to, and filters with it.
    const all = await json<{ data: Array<{ name: string }> }>(await call(w.stack, w.workspaceKey, '/agents'));
    expect(names(all.data)).toEqual(['alice-agent', 'bob-agent', 'carol-agent']);
    const visible = await json<{ data: Array<{ name: string }> }>(await call(w.stack, w.workspaceKey, '/agents?visible_to=alice-agent'));
    expect(names(visible.data)).toEqual(['alice-agent', 'carol-agent']);
    expect((await call(w.stack, w.workspaceKey, '/agents?visible_to=nobody')).status).toBe(404);
    expect((await call(w.stack, w.workspaceKey, '/agents/presence')).status).toBe(200);
    expect(names((await json<{ data: Array<{ agent_name: string }> }>(await call(w.stack, w.workspaceKey, '/agents/presence'))).data))
      .toEqual(['alice-agent', 'bob-agent', 'carol-agent']);

    const viaInternal = await internal(w.stack, `/workspaces/${w.workspaceId}/agents?visible_to=alice-agent`);
    expect(viaInternal.status).toBe(200);
    expect(names((await json<{ data: Array<{ name: string }> }>(viaInternal)).data)).toEqual(['alice-agent', 'carol-agent']);
    expect((await internal(w.stack, `/workspaces/${w.workspaceId}/agents?visible_to=nobody`)).status).toBe(404);
    expect((await internal(w.stack, `/workspaces/${w.workspaceId}/agents`, { secret: w.workspaceKey })).status).toBe(401);

    // A reply grant makes bob visible to alice again.
    expect((await dm(w, w.bob, 'alice-agent')).status).toBe(201);
    const after = await json<{ data: Array<{ agent_name: string }> }>(await call(w.stack, w.alice.token, '/agents/presence'));
    expect(names(after.data)).toEqual(['alice-agent', 'bob-agent', 'carol-agent']);
  });

  it('audit logs would_hide and hides nothing; off is unchanged', async () => {
    w = await world('audit');
    const lines = await policyLines(async () => {
      const presence = await json<{ data: Array<{ agent_name: string }> }>(await call(w.stack, w.alice.token, '/agents/presence'));
      expect(names(presence.data)).toEqual(['alice-agent', 'bob-agent', 'carol-agent']);
    });
    expect(lines).toEqual([{ event: 'messaging_policy.would_hide', workspace_id: w.workspaceId, viewer_agent_id: w.alice.agentId, hidden_count: 1, surface: 'agents.presence' }]);
    await w.stack.close();

    w = await world(null);
    const presence = await json<{ data: Array<{ agent_name: string }> }>(await call(w.stack, w.alice.token, '/agents/presence'));
    expect(names(presence.data)).toEqual(['alice-agent', 'bob-agent', 'carol-agent']);
    const visible = await json<{ data: Array<{ name: string }> }>(await call(w.stack, w.workspaceKey, '/agents?visible_to=alice-agent'));
    expect(names(visible.data)).toEqual(['alice-agent', 'bob-agent', 'carol-agent']);
  });
});
