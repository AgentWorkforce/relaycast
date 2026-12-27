import { afterEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import {
  attachDirectNodeSocket,
  createWorkspace,
  makeNodeStack,
  registerAgent,
  type TestStack,
} from './harness.js';
import {
  actionInvocations,
  agents,
  channelMembers,
  channels,
  dmConversations,
  dmParticipants,
  messageAttachments,
  messages,
  messagingPolicies,
  messagingPolicyAgents,
  messagingPolicyPeople,
  messagingReplyGrants,
} from '../../db/tables.js';
import {
  assertMayMessage,
  evaluateMessaging,
  evictionVictim,
  invalidateMessagingPolicyCache,
  MAX_CACHED_WORKSPACES,
  peekMessagingPolicyCache,
  getMessagingPolicyStatus,
  loadMessagingPolicy,
  POLICY_RECHECK_MS,
  putMessagingPolicy,
  resetMessagingPolicyCache,
} from '../../engine/messagingPolicy.js';
import { triggerIntegrationMessage } from '../../engine/inboundWebhook.js';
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

  describe('compare-and-set (expectedGeneration)', () => {
    const path = (w: World) => `/workspaces/${w.workspaceId}/messaging-policy`;
    const put = (w: World, body: unknown) => internal(w.stack, path(w), { method: 'PUT', body });
    const stored = async (w: World) => (await json(await internal(w.stack, path(w)))).data;
    const bobScope = async (w: World) => {
      const [row] = await w.stack.runtime.deps.db.select({ scope: messagingPolicyPeople.scope }).from(messagingPolicyPeople)
        .where(and(eq(messagingPolicyPeople.workspaceId, w.workspaceId), eq(messagingPolicyPeople.personId, 'bob')));
      return row?.scope;
    };
    const withBob = (w: World, mode: Mode, generation: number, scope: 'everyone' | 'teams' | 'only', expectedGeneration?: number) => {
      const body = policyBody(w, mode, generation);
      body.people = body.people.map((person) => person.personId === 'bob' ? { ...person, scope } : person);
      return expectedGeneration === undefined ? body : { ...body, expectedGeneration };
    };
    async function expectMismatch(res: Response, generation: number, mode: Mode) {
      expect(res.status).toBe(409);
      expect(await json(res)).toEqual({
        ok: false,
        error: { code: 'generation_mismatch', message: expect.stringContaining(`stored generation is ${generation}`), details: { generation, mode } },
      });
    }

    it('applies when the stored generation matches; 0 means nothing stored yet', async () => {
      w = await world(null);
      expect(await push(w, withBob(w, 'audit', 1, 'only', 0))).toEqual({ workspace_id: w.workspaceId, generation: 1, mode: 'audit', replayed: false });
      expect(await push(w, withBob(w, 'enforce', 4, 'teams', 1))).toEqual({ workspace_id: w.workspaceId, generation: 4, mode: 'enforce', replayed: false });
      expect(await stored(w)).toEqual({ generation: 4, mode: 'enforce' });
      expect(await bobScope(w)).toBe('teams');
    });

    it('a mismatch is 409 generation_mismatch with the stored generation and mode, and changes nothing', async () => {
      w = await world(null);
      // Nothing stored: only 0 matches.
      await expectMismatch(await put(w, withBob(w, 'enforce', 2, 'everyone', 1)), 0, 'off');
      expect(await stored(w)).toEqual({ generation: 0, mode: 'off' });
      expect(await bobScope(w)).toBeUndefined();

      await push(w, withBob(w, 'audit', 1, 'only'));
      // Another writer lands between Control's read (generation 1) and its push.
      await push(w, withBob(w, 'audit', 2, 'teams'));
      await expectMismatch(await put(w, withBob(w, 'enforce', 3, 'everyone', 1)), 2, 'audit');
      await expectMismatch(await put(w, withBob(w, 'enforce', 3, 'everyone', 0)), 2, 'audit');
      // A mismatch wins over a generation that is not newer either.
      await expectMismatch(await put(w, withBob(w, 'enforce', 2, 'everyone', 1)), 2, 'audit');
      expect(await stored(w)).toEqual({ generation: 2, mode: 'audit' });
      expect(await bobScope(w)).toBe('teams');
      // The other writer's body is intact, and a push expecting it applies.
      expect(await push(w, withBob(w, 'enforce', 3, 'everyone', 2))).toMatchObject({ generation: 3, mode: 'enforce', replayed: false });
      expect(await bobScope(w)).toBe('everyone');
    });

    it('an identical replay answers 200 replayed whatever expectedGeneration says, and writes nothing', async () => {
      w = await world(null);
      await push(w, withBob(w, 'audit', 1, 'only'));
      const body = withBob(w, 'enforce', 2, 'teams', 1);
      expect(await push(w, body)).toMatchObject({ generation: 2, replayed: false });
      const db = w.stack.runtime.deps.db;
      const [before] = await db.select({ updatedAt: messagingPolicies.updatedAt }).from(messagingPolicies).where(eq(messagingPolicies.workspaceId, w.workspaceId));
      // A retry after a timeout carries the same expectedGeneration; the
      // stored state is exactly what it asks for, so nothing is overwritten.
      expect(await push(w, body)).toEqual({ workspace_id: w.workspaceId, generation: 2, mode: 'enforce', replayed: true });
      expect(await push(w, { ...body, expectedGeneration: 0 })).toMatchObject({ replayed: true });
      const { expectedGeneration: _expected, ...bare } = body;
      expect(await push(w, bare)).toMatchObject({ replayed: true });
      const [after] = await db.select({ updatedAt: messagingPolicies.updatedAt }).from(messagingPolicies).where(eq(messagingPolicies.workspaceId, w.workspaceId));
      expect(after).toEqual(before);
      // The same generation with another body is no replay: the mismatch answers.
      await expectMismatch(await put(w, withBob(w, 'enforce', 2, 'everyone', 1)), 2, 'enforce');
      expect(await bobScope(w)).toBe('teams');
    });

    it('without expectedGeneration a newer generation still overwrites, as before', async () => {
      w = await world(null);
      await push(w, withBob(w, 'audit', 1, 'only'));
      await push(w, withBob(w, 'audit', 2, 'teams'));
      expect(await push(w, withBob(w, 'enforce', 3, 'everyone'))).toMatchObject({ generation: 3, replayed: false });
      const older = await put(w, withBob(w, 'enforce', 2, 'only'));
      expect(older.status).toBe(409);
      expect(await json(older)).toMatchObject({ error: { code: 'stale_generation', details: { generation: 3, mode: 'enforce' } } });
    });

    it('refuses an invalid expectedGeneration with 400 and stores nothing', async () => {
      w = await world(null);
      const max = Number.MAX_SAFE_INTEGER;
      for (const [body, message] of [
        [withBob(w, 'enforce', 2, 'only', -1), /expectedGeneration/],
        [{ ...withBob(w, 'enforce', 2, 'only'), expectedGeneration: 0.5 }, /expectedGeneration/],
        [{ ...withBob(w, 'enforce', 2, 'only'), expectedGeneration: '1' }, /expectedGeneration/],
        [{ ...withBob(w, 'enforce', 2, 'only'), expectedGeneration: null }, /expectedGeneration/],
        [{ ...withBob(w, 'enforce', max, 'only'), expectedGeneration: max + 1 }, /expectedGeneration/],
        [withBob(w, 'enforce', 2, 'only', 2), /expectedGeneration must be less than generation/],
        [withBob(w, 'enforce', 2, 'only', 3), /expectedGeneration must be less than generation/],
      ] as const) {
        const res = await put(w, body);
        expect(res.status).toBe(400);
        expect(await json(res)).toMatchObject({ ok: false, error: { code: 'invalid_request', message: expect.stringMatching(message) } });
      }
      expect(await stored(w)).toEqual({ generation: 0, mode: 'off' });
      // The upper bound itself is a valid precondition (it just does not match).
      await expectMismatch(await put(w, withBob(w, 'enforce', max, 'only', max - 1)), 0, 'off');
    });
  });

  it('rechecks the stored generation at most every few seconds', async () => {
    w = await world('enforce');
    const db = w.stack.runtime.deps.db;
    // The push wrote its policy through at push time; read it afresh at `start`.
    resetMessagingPolicyCache(db);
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

  describe('posts into DM-backed channels', () => {
    const TEXT_BYTES = new TextEncoder().encode('attached bytes\n');

    /** The channel behind a DM or group DM, by its conversation id. */
    async function backingChannel(w: World, conversationId: string): Promise<{ id: string; name: string }> {
      const [row] = await w.stack.runtime.deps.db.select({ id: channels.id, name: channels.name })
        .from(dmConversations).innerJoin(channels, eq(channels.id, dmConversations.channelId))
        .where(eq(dmConversations.id, conversationId));
      expect(row).toBeDefined();
      return row;
    }

    /** A DM between alice and bob, opened before any policy, and its channel. */
    async function aliceBobChannel(w: World) {
      const sent = await dm(w, w.alice, 'bob-agent');
      expect(sent.status).toBe(201);
      return backingChannel(w, (await json<{ data: { conversation_id: string } }>(sent)).data.conversation_id);
    }

    function post(w: World, token: string, channelName: string, body: Record<string, unknown> = {}) {
      return call(w.stack, token, `/channels/${encodeURIComponent(channelName)}/messages`, { text: 'secret body text', ...body });
    }

    async function messageCount(w: World, channelId: string): Promise<number> {
      return (await w.stack.runtime.deps.db.select({ id: messages.id }).from(messages).where(eq(messages.channelId, channelId))).length;
    }

    async function storeFile(w: World, token: string): Promise<string> {
      const upload = await call(w.stack, token, '/files/upload', { filename: 'note.txt', content_type: 'text/plain', size_bytes: TEXT_BYTES.byteLength });
      expect(upload.status).toBe(201);
      const { id, upload_url: uploadUrl } = (await json<{ data: { id: string; upload_url: string } }>(upload)).data;
      const put = await w.stack.runtime.fileHandler(new Request(uploadUrl, { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: TEXT_BYTES }));
      expect(put.status).toBe(200);
      expect((await w.stack.app.request(`/v1/files/${id}/complete`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
      return id;
    }

    async function webhookInto(w: World, channelName: string) {
      const created = await call(w.stack, w.workspaceKey, '/webhooks', { name: 'dm-hook', channel: channelName });
      expect(created.status).toBe(201);
      const hook = (await json<{ data: { webhook_id: string; token: string } }>(created)).data;
      return () => w.stack.app.request(`/v1/hooks/${hook.webhook_id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${hook.token}` },
        body: JSON.stringify({ text: 'secret body text', source: 'ci' }),
      });
    }

    it('enforce refuses a channel-route post into a DM with the 404 an outsider gets', async () => {
      w = await world(null);
      const channel = await aliceBobChannel(w);
      await push(w, policyBody(w, 'enforce'));
      const before = await messageCount(w, channel.id);

      const lines = await policyLines(async () => {
        const denied = await post(w, w.alice.token, channel.name);
        expect(denied.status).toBe(404);
        const outsider = await post(w, w.carol.token, channel.name);
        expect(outsider.status).toBe(404);
        const deniedBody = await json(denied);
        expect(deniedBody).toEqual(await json(outsider));
        expect(deniedBody).toMatchObject({ error: { code: 'channel_not_found', message: `Channel "${channel.name}" not found` } });
      });
      expect(lines).toEqual([expect.objectContaining({
        event: 'messaging_policy.denied', from_agent_id: w.alice.agentId, to_agent_id: w.bob.agentId, surface: 'channel.dm_post',
      })]);
      expect(await messageCount(w, channel.id)).toBe(before);

      // bob may message alice; his post is a conversation he started, so she may answer.
      expect((await post(w, w.bob.token, channel.name)).status).toBe(201);
      expect((await post(w, w.alice.token, channel.name)).status).toBe(201);
    });

    it('enforce refuses a group DM channel post when any recipient denies, and leaves ordinary channels alone', async () => {
      w = await world(null);
      const created = await call(w.stack, w.alice.token, '/dm/group', { participants: ['bob-agent', 'carol-agent'] });
      expect(created.status).toBe(201);
      const channel = await backingChannel(w, (await json<{ data: { id: string } }>(created)).data.id);
      const general = await call(w.stack, w.alice.token, '/channels', { name: 'policy-open' });
      expect(general.status).toBeLessThan(300);
      expect((await call(w.stack, w.bob.token, '/channels/policy-open/join', {})).status).toBe(200);
      await push(w, policyBody(w, 'enforce'));

      // carol may message alice but not bob: the whole post is refused.
      const denied = await post(w, w.carol.token, channel.name);
      expect(denied.status).toBe(404);
      expect(await json(denied)).toMatchObject({ error: { code: 'channel_not_found' } });
      // bob may message both.
      expect((await post(w, w.bob.token, channel.name)).status).toBe(201);
      // An ordinary channel is out of scope.
      expect((await post(w, w.alice.token, 'policy-open')).status).toBe(201);
    });

    it('enforce refuses a post carrying attachments and attaches nothing', async () => {
      w = await world(null);
      const channel = await aliceBobChannel(w);
      const fileId = await storeFile(w, w.alice.token);
      await push(w, policyBody(w, 'enforce'));
      const denied = await post(w, w.alice.token, channel.name, { attachments: [fileId] });
      expect(denied.status).toBe(404);
      const attached = await w.stack.runtime.deps.db.select().from(messageAttachments).where(eq(messageAttachments.fileId, fileId));
      expect(attached).toEqual([]);
    });

    it('enforce checks a thread reply on a channel-route message in a DM', async () => {
      w = await world(null);
      const channel = await aliceBobChannel(w);
      const parent = await post(w, w.alice.token, channel.name);
      expect(parent.status).toBe(201);
      const parentId = (await json<{ data: { id: string } }>(parent)).data.id;
      await push(w, policyBody(w, 'enforce'));
      const denied = await call(w.stack, w.alice.token, `/messages/${parentId}/replies`, { text: 'more' });
      expect(denied.status).toBe(404);
      expect(await json(denied)).toMatchObject({ error: { code: 'agent_not_found' } });
      expect((await call(w.stack, w.bob.token, `/messages/${parentId}/replies`, { text: 'ok' })).status).toBe(201);
    });

    it('enforce refuses a webhook bound to a DM channel as a missing webhook', async () => {
      w = await world(null);
      const channel = await aliceBobChannel(w);
      const fire = await webhookInto(w, channel.name);
      await push(w, policyBody(w, 'enforce'));
      const before = await messageCount(w, channel.id);
      // The hook's agent has no owner: only bob's scope (only) refuses it.
      const denied = await fire();
      expect(denied.status).toBe(404);
      expect(await json(denied)).toMatchObject({ error: { code: 'webhook_not_found' } });
      expect(await messageCount(w, channel.id)).toBe(before);
    });

    it('enforce refuses an integration message into a DM channel as a missing channel', async () => {
      w = await world(null);
      const channel = await aliceBobChannel(w);
      await push(w, policyBody(w, 'enforce'));
      await expect(triggerIntegrationMessage(w.stack.runtime.deps.db, w.workspaceId, channel.id, {
        text: 'secret body text', source: 'relayfile:github', author: 'relayfile',
      })).rejects.toMatchObject({ code: 'channel_not_found' });
    });

    it('audit logs would_deny without content and delivers every path', async () => {
      w = await world(null);
      const channel = await aliceBobChannel(w);
      const fileId = await storeFile(w, w.alice.token);
      const fire = await webhookInto(w, channel.name);
      await push(w, policyBody(w, 'audit'));
      const lines = await policyLines(async () => {
        const posted = await post(w, w.alice.token, channel.name, { attachments: [fileId] });
        expect(posted.status).toBe(201);
        const parentId = (await json<{ data: { id: string } }>(posted)).data.id;
        expect((await call(w.stack, w.alice.token, `/messages/${parentId}/replies`, { text: 'more' })).status).toBe(201);
        expect((await fire()).status).toBe(201);
        await triggerIntegrationMessage(w.stack.runtime.deps.db, w.workspaceId, channel.id, {
          text: 'secret body text', source: 'relayfile:github', author: 'relayfile',
        });
      });
      expect(lines.map((line) => [line.event, line.surface])).toEqual([
        ['messaging_policy.would_deny', 'channel.dm_post'],
        ['messaging_policy.would_deny', 'thread.reply'],
        ['messaging_policy.would_deny', 'webhook.dm_post'],
        ['messaging_policy.would_deny', 'integration.dm_post'],
      ]);
      expect(JSON.stringify(lines)).not.toContain('secret body text');
      const attached = await w.stack.runtime.deps.db.select().from(messageAttachments).where(eq(messageAttachments.fileId, fileId));
      expect(attached).toHaveLength(1);
    });

    it('no policy and mode off are unchanged on every path and write no reply grants', async () => {
      for (const mode of [null, 'off'] as const) {
        w = await world(null);
        const channel = await aliceBobChannel(w);
        const fileId = await storeFile(w, w.alice.token);
        const fire = await webhookInto(w, channel.name);
        if (mode) await push(w, policyBody(w, mode));
        const lines = await policyLines(async () => {
          const posted = await post(w, w.alice.token, channel.name, { attachments: [fileId] });
          expect(posted.status).toBe(201);
          const parentId = (await json<{ data: { id: string } }>(posted)).data.id;
          expect((await call(w.stack, w.alice.token, `/messages/${parentId}/replies`, { text: 'more' })).status).toBe(201);
          expect((await fire()).status).toBe(201);
          await triggerIntegrationMessage(w.stack.runtime.deps.db, w.workspaceId, channel.id, {
            text: 'secret body text', source: 'relayfile:github', author: 'relayfile',
          });
        });
        expect(lines).toEqual([]);
        expect(await replyGrantCount(w)).toBe(0);
        await w.stack.close();
      }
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

  it('discovers only messageable agents by skill and addresses a guarded DM from the result', async () => {
    w = await world('enforce');
    for (const agent of [w.bob, w.carol]) {
      const updated = await call(w.stack, w.workspaceKey, `/agents/${agent.name}`, {
        skills: [{ id: 'infra', name: 'Infrastructure' }],
      }, 'PATCH');
      expect(updated.status).toBe(200);
    }

    const path = '/agents/presence?skill=INFRA';
    const all = await json<{ data: Array<{ agent_name: string }> }>(await call(w.stack, w.workspaceKey, path));
    expect(names(all.data)).toEqual(['bob-agent', 'carol-agent']);
    const observer = await json<{ data: { token: string } }>(await call(w.stack, w.workspaceKey, '/observer-tokens', {
      name: 'bob-only', scopes: ['agents:read'], filters: { agent_ids: [w.bob.agentId] },
    }));
    const scoped = await json<{ data: Array<{ agent_name: string }> }>(await call(w.stack, observer.data.token, path));
    expect(names(scoped.data)).toEqual(['bob-agent']);

    const visible = await json<{ data: Array<{ agent_id: string; agent_name: string }> }>(await call(w.stack, w.alice.token, path));
    expect(visible.data).toEqual([{
      agent_id: w.carol.agentId,
      agent_name: 'carol-agent',
      status: expect.stringMatching(/^(online|offline)$/),
      matched_skill: { id: 'infra', name: 'Infrastructure' },
    }]);
    const [recipient] = visible.data;
    const sent = await w.stack.app.request('/v1/dm/guarded', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${w.alice.token}`, 'idempotency-key': 'infra-question' },
      body: JSON.stringify({ to: recipient.agent_name, expected_recipient_id: recipient.agent_id, text: 'Can you check the deployment?' }),
    });
    expect(sent.status).toBe(201);
  });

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

describe('messaging policy push races', () => {
  let w: World;
  afterEach(() => {
    vi.restoreAllMocks();
    return w?.stack.close();
  });

  /**
   * Holds every push's pre-read of the stored policy row until `count` pushes
   * have made it, so they all go on to write: the race is decided inside the
   * transaction (upsert guard and fence), never by the pre-read. Real
   * concurrency on PostgreSQL; a forced interleaving on SQLite.
   */
  function holdPreReads(db: TestStack['runtime']['deps']['db'], count: number) {
    const select = db.select.bind(db);
    let arrived = 0;
    let release!: () => void;
    const allArrived = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(db, 'select').mockImplementation(((...args: Parameters<typeof db.select>) => {
      const builder = select(...args) as unknown as { from: (table: unknown, ...rest: unknown[]) => { then: PromiseLike<unknown>['then'] } };
      const from = builder.from.bind(builder);
      builder.from = (table: unknown, ...rest: unknown[]) => {
        const query = from(table, ...rest);
        if (table !== messagingPolicies || arrived >= count) return query;
        arrived += 1;
        if (arrived === count) release();
        const then = query.then.bind(query);
        query.then = ((resolve, reject) => allArrived.then(() => then(resolve, reject))) as typeof query.then;
        return query;
      };
      return builder;
    }) as unknown as typeof db.select);
  }

  async function bobScope(w: World): Promise<string | undefined> {
    const [row] = await w.stack.runtime.deps.db.select({ scope: messagingPolicyPeople.scope }).from(messagingPolicyPeople)
      .where(and(eq(messagingPolicyPeople.workspaceId, w.workspaceId), eq(messagingPolicyPeople.personId, 'bob')));
    return row?.scope;
  }

  function withBob(w: World, generation: number, scope: 'everyone' | 'teams' | 'only') {
    const body = policyBody(w, 'enforce', generation);
    body.people = body.people.map((person) => person.personId === 'bob' ? { ...person, scope } : person);
    return body;
  }

  it('one of several same-generation pushes with different bodies wins whole; the rest are stale', async () => {
    w = await world(null);
    const db = w.stack.runtime.deps.db;
    const bodies = (['only', 'everyone', 'teams'] as const).map((scope) => withBob(w, 2, scope));
    holdPreReads(db, bodies.length);
    const results = await Promise.all(bodies.map((body) => putMessagingPolicy(db, w.workspaceId, body)));
    vi.restoreAllMocks();
    expect(results.map((result) => result.status).sort()).toEqual(['applied', 'stale', 'stale']);
    const winner = bodies[results.findIndex((result) => result.status === 'applied')];
    // The stored rows are the winner's, never a mix.
    expect(await bobScope(w)).toBe(winner.people.find((person) => person.personId === 'bob')!.scope);
    for (const [index, body] of bodies.entries()) {
      expect((await putMessagingPolicy(db, w.workspaceId, body)).status).toBe(body === winner ? 'replayed' : 'stale');
      expect(results[index].status === 'applied').toBe(body === winner);
    }
  });

  it('of several pushes expecting the same generation, exactly one applies; the rest are mismatches', async () => {
    w = await world(null);
    const db = w.stack.runtime.deps.db;
    expect((await putMessagingPolicy(db, w.workspaceId, withBob(w, 1, 'only'))).status).toBe('applied');
    // Without the compare-and-set the highest generation would always win.
    const bodies = ([[2, 'teams'], [3, 'everyone'], [4, 'teams']] as const)
      .map(([generation, scope]) => ({ ...withBob(w, generation, scope), expectedGeneration: 1 }));
    holdPreReads(db, bodies.length);
    const results = await Promise.all(bodies.map((body) => putMessagingPolicy(db, w.workspaceId, body)));
    vi.restoreAllMocks();
    expect(results.map((result) => result.status).sort()).toEqual(['applied', 'generation_mismatch', 'generation_mismatch']);
    const winner = bodies[results.findIndex((result) => result.status === 'applied')];
    for (const result of results) {
      if (result.status === 'generation_mismatch') expect(result).toEqual({ status: 'generation_mismatch', generation: winner.generation, mode: 'enforce' });
    }
    expect(await getMessagingPolicyStatus(db, w.workspaceId)).toEqual({ generation: winner.generation, mode: 'enforce' });
    expect(await bobScope(w)).toBe(winner.people.find((person) => person.personId === 'bob')!.scope);
    // Only the winner was written through to this process's cache.
    expect(peekMessagingPolicyCache(db, w.workspaceId)).toMatchObject({ generation: winner.generation, mode: 'enforce' });
  });

  it('of two first pushes expecting nothing stored (0), exactly one applies', async () => {
    w = await world(null);
    const db = w.stack.runtime.deps.db;
    const bodies = [{ ...withBob(w, 1, 'only'), expectedGeneration: 0 }, { ...withBob(w, 2, 'everyone'), expectedGeneration: 0 }];
    holdPreReads(db, bodies.length);
    const results = await Promise.all(bodies.map((body) => putMessagingPolicy(db, w.workspaceId, body)));
    vi.restoreAllMocks();
    expect(results.map((result) => result.status).sort()).toEqual(['applied', 'generation_mismatch']);
    const winner = bodies[results.findIndex((result) => result.status === 'applied')];
    expect(results.find((result) => result.status === 'generation_mismatch')).toMatchObject({ generation: winner.generation });
    expect(await getMessagingPolicyStatus(db, w.workspaceId)).toEqual({ generation: winner.generation, mode: 'enforce' });
    expect(await bobScope(w)).toBe(winner.people.find((person) => person.personId === 'bob')!.scope);
  });

  it('of identical concurrent pushes one applies and the others are replays that write nothing', async () => {
    w = await world(null);
    const db = w.stack.runtime.deps.db;
    const count = async () => (await db.select().from(messagingPolicyPeople).where(eq(messagingPolicyPeople.workspaceId, w.workspaceId))).length;
    // Nothing stored, expecting 0; then a stored policy, expecting it; then no precondition.
    for (const body of [
      { ...withBob(w, 1, 'only'), expectedGeneration: 0 },
      { ...withBob(w, 2, 'teams'), expectedGeneration: 1 },
      withBob(w, 3, 'everyone'),
    ]) {
      holdPreReads(db, 2);
      const results = await Promise.all([putMessagingPolicy(db, w.workspaceId, body), putMessagingPolicy(db, w.workspaceId, body)]);
      vi.restoreAllMocks();
      expect(results.map((result) => result.status).sort()).toEqual(['applied', 'replayed']);
      expect(await getMessagingPolicyStatus(db, w.workspaceId)).toEqual({ generation: body.generation, mode: 'enforce' });
      expect(await bobScope(w)).toBe(body.people.find((person) => person.personId === 'bob')!.scope);
      expect(await count()).toBe(3);
      // The stored fingerprint is the body's own (no per-push mark left), so a later replay still matches.
      expect((await putMessagingPolicy(db, w.workspaceId, body)).status).toBe('replayed');
    }
  });

  it('a compare-and-set never recreates a policy row removed after its pre-read', async () => {
    w = await world(null);
    const db = w.stack.runtime.deps.db;
    expect((await putMessagingPolicy(db, w.workspaceId, withBob(w, 5, 'only'))).status).toBe('applied');
    // The pre-read sees generation 5; then the row goes (as a workspace drain removes it).
    const select = db.select.bind(db);
    let held = false;
    vi.spyOn(db, 'select').mockImplementation(((...args: Parameters<typeof db.select>) => {
      const builder = select(...args) as unknown as { from: (table: unknown, ...rest: unknown[]) => { then: PromiseLike<unknown>['then'] } };
      const from = builder.from.bind(builder);
      builder.from = (table: unknown, ...rest: unknown[]) => {
        const query = from(table, ...rest);
        if (table !== messagingPolicies || held) return query;
        held = true;
        const then = query.then.bind(query);
        query.then = ((resolve, reject) => then(async (rows: unknown) => {
          await db.delete(messagingPolicies).where(eq(messagingPolicies.workspaceId, w.workspaceId));
          return rows;
        }).then(resolve, reject)) as typeof query.then;
        return query;
      };
      return builder;
    }) as unknown as typeof db.select);
    const result = await putMessagingPolicy(db, w.workspaceId, { ...withBob(w, 6, 'everyone'), expectedGeneration: 5 });
    vi.restoreAllMocks();
    expect(held).toBe(true);
    expect(result).toEqual({ status: 'generation_mismatch', generation: 0, mode: 'off' });
    expect(await getMessagingPolicyStatus(db, w.workspaceId)).toEqual({ generation: 0, mode: 'off' });
  });

  it('a newer generation is never overwritten by an older one in flight', async () => {
    w = await world(null);
    const db = w.stack.runtime.deps.db;
    holdPreReads(db, 2);
    const [newer, older] = await Promise.all([
      putMessagingPolicy(db, w.workspaceId, withBob(w, 3, 'everyone')),
      putMessagingPolicy(db, w.workspaceId, withBob(w, 2, 'teams')),
    ]);
    vi.restoreAllMocks();
    expect(newer.status).toBe('applied');
    expect(['applied', 'stale']).toContain(older.status);
    expect(await getMessagingPolicyStatus(db, w.workspaceId)).toEqual({ generation: 3, mode: 'enforce' });
    expect(await bobScope(w)).toBe('everyone');
  });
});

describe('messaging policy body contract', () => {
  let w: World;
  afterEach(() => w?.stack.close());

  it('accepts Control\'s ids, refuses a snapshot for another workspace, and checks ids and totals', async () => {
    w = await world(null);
    const path = `/workspaces/${w.workspaceId}/messaging-policy`;
    const mismatch = await internal(w.stack, path, { method: 'PUT', body: { ...policyBody(w, 'enforce'), relaycastWorkspaceId: 'ws_other' } });
    expect(mismatch.status).toBe(400);
    expect(await json(mismatch)).toMatchObject({ ok: false, error: { code: 'workspace_mismatch' } });
    expect((await json(await internal(w.stack, path))).data).toEqual({ generation: 0, mode: 'off' });

    const labelled = { ...policyBody(w, 'enforce'), relaycastWorkspaceId: w.workspaceId, workspaceId: '0f8fad5b-d9cb-469f-a165-70867728950e' };
    expect(await push(w, labelled)).toMatchObject({ generation: 1, replayed: false });
    // Control's labels are not part of the policy: the bare body is a replay.
    expect(await push(w, policyBody(w, 'enforce'))).toMatchObject({ generation: 1, replayed: true });

    const valid = policyBody(w, 'enforce', 2);
    const person = (personId: string, extra: Partial<(typeof valid.people)[number]> = {}) =>
      ({ personId, scope: 'only' as const, allow: [] as string[], teams: [] as string[], admin: false, guest: false, ...extra });
    for (const body of [
      { ...valid, people: [...valid.people, person('quote"d')] },
      { ...valid, people: [...valid.people, person('back\\slash')] },
      { ...valid, people: [...valid.people, person('x'.repeat(65))] },
      { ...valid, relaycastWorkspaceId: '' },
    ]) {
      const res = await internal(w.stack, path, { method: 'PUT', body });
      expect(res.status).toBe(400);
    }
  });
});

describe('messaging policy release and guarded DM oracles', () => {
  let w: World;
  afterEach(() => w?.stack.close());

  function release(w: World, token: string, path: string, body: unknown, key?: string) {
    return w.stack.app.request(`/v1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(key ? { 'idempotency-key': key } : {}) },
      body: JSON.stringify(body),
    });
  }

  async function outcome(res: Response) {
    return { status: res.status, error: (await json<{ error?: unknown }>(res)).error };
  }

  it('enforce: a denied exact release is the absent 409 whatever id it expected, and fails its invocation', async () => {
    w = await world('enforce');
    const missing = await outcome(await release(w, w.alice.token, '/agents/release-exact', { name: 'nobody-agent', expected_agent_id: 'bogus' }, 'k-missing'));
    expect(missing).toEqual({ status: 409, error: { code: 'agent_identity_mismatch', message: 'Agent "nobody-agent" with expected identity is absent' } });
    const absent = { status: 409, error: { code: 'agent_identity_mismatch', message: 'Agent "bob-agent" with expected identity is absent' } };
    expect(await outcome(await release(w, w.alice.token, '/agents/release-exact', { name: 'bob-agent', expected_agent_id: w.bob.agentId }, 'k-right'))).toEqual(absent);
    expect(await outcome(await release(w, w.alice.token, '/agents/release-exact', { name: 'bob-agent', expected_agent_id: 'bogus' }, 'k-wrong'))).toEqual(absent);

    const invocations = await w.stack.runtime.deps.db.select({ status: actionInvocations.status, error: actionInvocations.error })
      .from(actionInvocations)
      .where(and(eq(actionInvocations.workspaceId, w.workspaceId), eq(actionInvocations.actionName, 'release')));
    expect(invocations).toHaveLength(3);
    expect(invocations.every((row) => row.status === 'failed' && row.error === 'agent_identity_mismatch')).toBe(true);
    // A replay answers the settled failure.
    expect((await release(w, w.alice.token, '/agents/release-exact', { name: 'bob-agent', expected_agent_id: w.bob.agentId }, 'k-right')).status).not.toBe(201);
    const [bob] = await w.stack.runtime.deps.db.select({ status: agents.status }).from(agents).where(eq(agents.id, w.bob.agentId));
    expect(bob.status).not.toBe('released');
  });

  it('enforce: a denied legacy release is the 404 a missing agent gets, with any token hash', async () => {
    w = await world('enforce');
    const hash = 'a'.repeat(64);
    const missing = await outcome(await release(w, w.alice.token, '/agents/release', { name: 'nobody-agent', expected_token_hash: hash }));
    expect(missing).toEqual({ status: 404, error: { code: 'agent_not_found', message: 'Agent "nobody-agent" not found' } });
    const denied = { status: 404, error: { code: 'agent_not_found', message: 'Agent "bob-agent" not found' } };
    expect(await outcome(await release(w, w.alice.token, '/agents/release', { name: 'bob-agent', expected_token_hash: hash }))).toEqual(denied);
    expect(await outcome(await release(w, w.alice.token, '/agents/release', { name: 'bob-agent' }))).toEqual(denied);
    // An admitted caller still meets the generation guard.
    expect((await outcome(await release(w, w.bob.token, '/agents/release', { name: 'alice-agent', expected_token_hash: hash }))).status).toBe(409);
  });

  it('enforce: a guarded DM with the wrong id is the 409 a missing agent gets; with the right id, a 404', async () => {
    w = await world('enforce');
    const guarded = (to: string, expected: string, key: string) => w.stack.app.request('/v1/dm/guarded', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${w.alice.token}`, 'idempotency-key': key },
      body: JSON.stringify({ to, text: 'x', expected_recipient_id: expected }),
    });
    const missing = await outcome(await guarded('nobody-agent', 'bogus', 'g-missing'));
    expect(missing.status).toBe(409);
    expect(await outcome(await guarded('bob-agent', 'bogus', 'g-wrong'))).toEqual(missing);
    expect(await outcome(await guarded('bob-agent', w.bob.agentId, 'g-right')))
      .toEqual({ status: 404, error: { code: 'agent_not_found', message: 'Agent "bob-agent" not found' } });
  });
});

describe('messaging policy reply grants are per conversation', () => {
  let w: World;
  afterEach(() => w?.stack.close());

  async function groupOf(w: World, creator: { token: string }, participants: string[]): Promise<string> {
    const created = await call(w.stack, creator.token, '/dm/group', { participants });
    expect(created.status).toBe(201);
    return (await json<{ data: { id: string } }>(created)).data.id;
  }

  it('a post in a group lets the others answer in that group, not open a DM', async () => {
    w = await world(null);
    const body = policyBody(w, 'enforce');
    body.people = body.people.map((person) => person.personId === 'bob' ? { ...person, allow: ['carol'] } : person);
    await push(w, body);
    const group = await groupOf(w, w.carol, ['alice-agent', 'bob-agent']);
    expect((await dm(w, w.alice, 'bob-agent')).status).toBe(404);
    expect((await call(w.stack, w.bob.token, `/dm/${group}/messages`, { text: 'hello group' })).status).toBe(201);
    const [grant] = await w.stack.runtime.deps.db.select().from(messagingReplyGrants)
      .where(and(eq(messagingReplyGrants.workspaceId, w.workspaceId), eq(messagingReplyGrants.fromAgentId, w.alice.agentId)));
    expect(grant).toMatchObject({ toAgentId: w.bob.agentId, conversationId: group });
    // Still no DM, but alice may answer in the group.
    expect((await dm(w, w.alice, 'bob-agent')).status).toBe(404);
    expect((await call(w.stack, w.alice.token, `/dm/${group}/messages`, { text: 'hi bob' })).status).toBe(201);
  });

  it('a DM lets the other side answer in that DM only', async () => {
    w = await world(null);
    const body = policyBody(w, 'enforce');
    body.people = body.people.map((person) => person.personId === 'bob' ? { ...person, allow: ['carol'] } : person);
    await push(w, body);
    expect((await dm(w, w.bob, 'alice-agent')).status).toBe(201);
    expect((await dm(w, w.alice, 'bob-agent')).status).toBe(201);
    // A group carol opens with both is a conversation bob has not written in.
    const group = await groupOf(w, w.carol, ['alice-agent', 'bob-agent']);
    expect((await call(w.stack, w.alice.token, `/dm/${group}/messages`, { text: 'hi' })).status).toBe(404);
  });

  it('reply_to must name a message in this conversation, sent within the grant TTL', async () => {
    w = await world(null);
    const group = await groupOf(w, w.carol, ['alice-agent', 'bob-agent']);
    const groupPost = await call(w.stack, w.bob.token, `/dm/${group}/messages`, { text: 'in the group' });
    const groupMessageId = (await json<{ data: { id: string } }>(groupPost)).data.id;
    const direct = await dm(w, w.bob, 'alice-agent');
    const directMessageId = (await json<{ data: { id: string } }>(direct)).data.id;
    await push(w, policyBody(w, 'enforce'));
    // Off mode wrote no grants; only reply_to can admit alice.
    expect(await replyGrantCount(w)).toBe(0);
    // The policy runs before the reply_to validation: a message elsewhere is no reply.
    expect((await dm(w, w.alice, 'bob-agent', { reply_to_message_id: groupMessageId })).status).toBe(404);
    expect((await call(w.stack, w.alice.token, `/dm/${group}/messages`, { text: 'x' })).status).toBe(404);
    // Expired: older than the grant TTL.
    await w.stack.runtime.deps.db.update(messages)
      .set({ createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) })
      .where(eq(messages.id, directMessageId));
    expect((await dm(w, w.alice, 'bob-agent', { reply_to_message_id: directMessageId })).status).toBe(404);
    await w.stack.runtime.deps.db.update(messages).set({ createdAt: new Date() }).where(eq(messages.id, directMessageId));
    expect((await dm(w, w.alice, 'bob-agent', { reply_to_message_id: directMessageId })).status).toBe(201);
  });

  it('the reply_to check needs the sender still in the conversation', async () => {
    w = await world(null);
    const group = await groupOf(w, w.carol, ['alice-agent', 'bob-agent']);
    const posted = await call(w.stack, w.bob.token, `/dm/${group}/messages`, { text: 'in the group' });
    const bobMessageId = (await json<{ data: { id: string } }>(posted)).data.id;
    await push(w, policyBody(w, 'enforce'));
    const db = w.stack.runtime.deps.db;
    const check = () => evaluateMessaging(db, w.workspaceId, w.alice.agentId, w.bob.agentId, { conversationId: group, replyToMessageId: bobMessageId });
    expect((await check()).decision).toEqual({ allow: true, reason: 'reply' });
    expect((await call(w.stack, w.alice.token, `/dm/${group}/participants/alice-agent`, undefined, 'DELETE')).status).toBeLessThan(300);
    expect((await check()).decision).toEqual({ allow: false, reason: 'not_in_allow_list' });
    // Another conversation, or none, never counts.
    expect((await evaluateMessaging(db, w.workspaceId, w.alice.agentId, w.bob.agentId, { replyToMessageId: bobMessageId })).decision.allow).toBe(false);
  });

  it('a DM thread reply answering the recipient\'s message is a reply; answering one\'s own is not', async () => {
    w = await world(null);
    const bobParent = (await json<{ data: { id: string } }>(await dm(w, w.bob, 'alice-agent'))).data.id;
    const aliceParent = (await json<{ data: { id: string } }>(await dm(w, w.alice, 'bob-agent'))).data.id;
    await push(w, policyBody(w, 'enforce'));
    expect(await replyGrantCount(w)).toBe(0);
    expect((await call(w.stack, w.alice.token, `/messages/${aliceParent}/replies`, { text: 'more' })).status).toBe(404);
    expect((await call(w.stack, w.alice.token, `/messages/${bobParent}/replies`, { text: 'answer' })).status).toBe(201);
  });
});

describe('messaging policy and participants who left', () => {
  let w: World;
  afterEach(() => w?.stack.close());

  it('a participant who left is no longer a recipient of group or channel posts', async () => {
    w = await world(null);
    const created = await call(w.stack, w.alice.token, '/dm/group', { participants: ['bob-agent', 'carol-agent'] });
    const group = (await json<{ data: { id: string } }>(created)).data.id;
    const [channel] = await w.stack.runtime.deps.db.select({ name: channels.name }).from(dmConversations)
      .innerJoin(channels, eq(channels.id, dmConversations.channelId)).where(eq(dmConversations.id, group));
    await push(w, policyBody(w, 'enforce'));
    // carol may message alice but not bob.
    expect((await call(w.stack, w.carol.token, `/dm/${group}/messages`, { text: 'x' })).status).toBe(404);
    expect((await call(w.stack, w.carol.token, `/channels/${channel.name}/messages`, { text: 'x' })).status).toBe(404);
    expect((await call(w.stack, w.bob.token, `/dm/${group}/participants/bob-agent`, undefined, 'DELETE')).status).toBeLessThan(300);
    expect((await call(w.stack, w.carol.token, `/dm/${group}/messages`, { text: 'x' })).status).toBe(201);
    expect((await call(w.stack, w.carol.token, `/channels/${channel.name}/messages`, { text: 'x' })).status).toBe(201);
  });
});

describe('messaging policy across two workspaces', () => {
  let stack: TestStack;
  afterEach(() => stack?.close());

  it('keeps each workspace\'s policy, grants and viewers to itself', async () => {
    stack = makeNodeStack({ internalSecret: SECRET });
    // The other workspace is created first, so an unscoped lookup by name finds its agents first.
    const otherWs = await createWorkspace(stack.app, 'policy-two-b');
    const otherBob = await registerAgent(stack.app, otherWs.workspaceKey, 'bob-agent');
    const otherAlice = await registerAgent(stack.app, otherWs.workspaceKey, 'alice-agent');
    const ws = await createWorkspace(stack.app, 'policy-two-a');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice-agent');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob-agent');
    const carol = await registerAgent(stack.app, ws.workspaceKey, 'carol-agent');
    const w = { stack, workspaceId: ws.workspaceId, workspaceKey: ws.workspaceKey, alice, bob, carol };
    await push(w, policyBody(w, 'enforce'));
    // The other workspace: bob is open to everyone, and names this workspace's agents.
    const other = { stack, workspaceId: otherWs.workspaceId };
    const otherBody = policyBody({ alice: otherAlice, bob: otherBob, carol: otherAlice }, 'enforce');
    otherBody.people = otherBody.people.map((person) => person.personId === 'bob' ? { ...person, scope: 'everyone' as const } : person);
    otherBody.agents = [
      { agentId: otherAlice.agentId, personId: 'alice' },
      { agentId: otherBob.agentId, personId: 'bob' },
      { agentId: alice.agentId, personId: 'bob' },
    ];
    await push(other, otherBody);
    const db = stack.runtime.deps.db;
    resetMessagingPolicyCache(db);

    // Load and push-delete stay in their workspace.
    expect((await dm(w as World, alice, 'bob-agent')).status).toBe(404);
    expect((await db.select().from(messagingPolicyPeople).where(eq(messagingPolicyPeople.workspaceId, ws.workspaceId))).length).toBe(3);
    expect((await db.select().from(messagingPolicyAgents).where(eq(messagingPolicyAgents.workspaceId, ws.workspaceId))).length).toBe(3);

    // A reply grant stored for the other workspace admits nothing here.
    const fakeConversation = 'dm_cross_workspace_grant';
    await db.insert(messagingReplyGrants).values({
      workspaceId: otherWs.workspaceId, fromAgentId: alice.agentId, toAgentId: bob.agentId, conversationId: fakeConversation, grantedAt: new Date(),
    });
    expect((await evaluateMessaging(db, ws.workspaceId, alice.agentId, bob.agentId, { conversationId: fakeConversation })).decision.allow).toBe(false);
    const presence = await json<{ data: Array<{ agent_name: string }> }>(await call(stack, alice.token, '/agents/presence'));
    expect(presence.data.map((row) => row.agent_name).sort()).toEqual(['alice-agent', 'carol-agent']);

    // visible_to names an agent of this workspace.
    const visible = await json<{ data: Array<{ name: string }> }>(await call(stack, ws.workspaceKey, '/agents?visible_to=bob-agent'));
    expect(visible.data.map((row) => row.name).sort()).toEqual(['alice-agent', 'bob-agent', 'carol-agent']);

    // A conversation row of the other workspace never makes an ordinary channel here a DM.
    const [general] = await db.select({ id: channels.id }).from(channels)
      .where(and(eq(channels.workspaceId, ws.workspaceId), eq(channels.name, 'general')));
    await db.insert(dmConversations).values({ id: 'dm_cross_workspace_probe', workspaceId: otherWs.workspaceId, channelId: general.id, dmType: 'group' });
    await db.insert(dmParticipants).values({ conversationId: 'dm_cross_workspace_probe', agentId: bob.agentId });
    expect((await call(stack, alice.token, '/channels/general/messages', { text: 'hello' })).status).toBe(201);
  });
});

describe('messaging policy cache', () => {
  let w: World;
  afterEach(() => {
    vi.restoreAllMocks();
    return w?.stack.close();
  });

  it('rechecks the stored generation after exactly 5 seconds', async () => {
    w = await world('enforce');
    const db = w.stack.runtime.deps.db;
    // The push wrote its policy through at push time; read it afresh at `start`.
    resetMessagingPolicyCache(db);
    const start = Date.now();
    expect((await loadMessagingPolicy(db, w.workspaceId, start)).mode).toBe('enforce');
    await db.update(messagingPolicies).set({ mode: 'off', generation: 99 }).where(eq(messagingPolicies.workspaceId, w.workspaceId));
    expect((await loadMessagingPolicy(db, w.workspaceId, start + 4_999)).mode).toBe('enforce');
    expect((await loadMessagingPolicy(db, w.workspaceId, start + 5_000)).mode).toBe('off');
  });

  /** Runs `after` once the `index`-th select built on `db` has executed. */
  function afterSelect(db: TestStack['runtime']['deps']['db'], index: number, after: () => Promise<void>) {
    const select = db.select.bind(db);
    let calls = 0;
    vi.spyOn(db, 'select').mockImplementation(((...args: Parameters<typeof db.select>) => {
      calls += 1;
      const builder = select(...args) as unknown as { from: (...from: unknown[]) => { then: PromiseLike<unknown>['then'] } };
      if (calls !== index) return builder;
      const from = builder.from.bind(builder);
      // `.where()` returns the same query object, so its `then` is the one awaited.
      builder.from = (...fromArgs: unknown[]) => {
        const query = from(...fromArgs);
        const then = query.then.bind(query);
        query.then = ((resolve, reject) => then(async (value) => {
          await after();
          return value;
        }).then(resolve, reject)) as typeof query.then;
        return query;
      };
      return builder;
    }) as unknown as typeof db.select);
  }

  it('never caches a snapshot read across a push (the generation is read again after it)', async () => {
    w = await world('enforce');
    const db = w.stack.runtime.deps.db;
    resetMessagingPolicyCache(db);
    // A push from another process lands after the snapshot tables are read.
    afterSelect(db, 4, async () => {
      vi.restoreAllMocks();
      await db.update(messagingPolicies).set({ generation: 7 }).where(eq(messagingPolicies.workspaceId, w.workspaceId));
    });
    const now = Date.now();
    expect((await loadMessagingPolicy(db, w.workspaceId, now)).generation).toBe(7);
    expect((await loadMessagingPolicy(db, w.workspaceId, now + 1)).generation).toBe(7);
  });

  it('a push in this process during a read leaves the cache to a fresh read', async () => {
    w = await world('enforce');
    const db = w.stack.runtime.deps.db;
    resetMessagingPolicyCache(db);
    // The push lands after the read's last statement, before it would cache.
    afterSelect(db, 5, async () => {
      vi.restoreAllMocks();
      await putMessagingPolicy(db, w.workspaceId, policyBody(w, 'off', 2));
    });
    const now = Date.now();
    expect((await loadMessagingPolicy(db, w.workspaceId, now)).mode).toBe('enforce');
    expect((await loadMessagingPolicy(db, w.workspaceId, now + 1)).mode).toBe('off');
  });

  it('a failed policy read admits the send with no cached policy, and keeps a cached enforce', async () => {
    w = await world('enforce');
    const db = w.stack.runtime.deps.db;
    resetMessagingPolicyCache(db);
    const failNextSelect = () => vi.spyOn(db, 'select').mockImplementationOnce(() => {
      throw Object.assign(new Error('database unavailable'), { code: 'db_unavailable' });
    });
    failNextSelect();
    const lines = await policyLines(async () => {
      expect(await assertMayMessage(db, w.workspaceId, w.alice.agentId, w.bob.agentId, { surface: 'dm' })).toEqual({ mode: 'off', recordReplies: false });
    });
    expect(lines).toEqual([{ event: 'messaging_policy.read_failed', workspace_id: w.workspaceId, using: 'off', error: 'db_unavailable' }]);

    const now = Date.now();
    expect((await loadMessagingPolicy(db, w.workspaceId, now)).mode).toBe('enforce');
    failNextSelect();
    const cached = await loadMessagingPolicy(db, w.workspaceId, now + 5_000);
    expect(cached.mode).toBe('enforce');
    // Retried a second later, not on every send.
    expect(await loadMessagingPolicy(db, w.workspaceId, now + 5_500)).toBe(cached);
    expect((await dm(w, w.alice, 'bob-agent')).status).toBe(404);
    await db.update(messagingPolicies).set({ mode: 'off', generation: 9 }).where(eq(messagingPolicies.workspaceId, w.workspaceId));
    expect((await loadMessagingPolicy(db, w.workspaceId, now + 5_999)).mode).toBe('enforce');
    expect((await loadMessagingPolicy(db, w.workspaceId, now + 6_000)).mode).toBe('off');
  });

  it('a read that never settles answers but is not cached', async () => {
    w = await world('enforce');
    const db = w.stack.runtime.deps.db;
    resetMessagingPolicyCache(db);
    // Every read of the policy row is followed by another push.
    const select = db.select.bind(db);
    vi.spyOn(db, 'select').mockImplementation(((...args: Parameters<typeof db.select>) => {
      const builder = select(...args) as unknown as { from: (table: unknown, ...rest: unknown[]) => { then: PromiseLike<unknown>['then'] } };
      const from = builder.from.bind(builder);
      builder.from = (table: unknown, ...rest: unknown[]) => {
        const query = from(table, ...rest);
        if (table !== messagingPolicies) return query;
        const then = query.then.bind(query);
        query.then = ((resolve, reject) => then(async (value) => {
          await w.stack.runtime.deps.db.update(messagingPolicies)
            .set({ generation: sql`${messagingPolicies.generation} + 1` })
            .where(eq(messagingPolicies.workspaceId, w.workspaceId));
          return value;
        }).then(resolve, reject)) as typeof query.then;
        return query;
      };
      return builder;
    }) as unknown as typeof db.select);
    const now = Date.now();
    const unsettled = await loadMessagingPolicy(db, w.workspaceId, now);
    vi.restoreAllMocks();
    const [stored] = await db.select({ generation: messagingPolicies.generation }).from(messagingPolicies)
      .where(eq(messagingPolicies.workspaceId, w.workspaceId));
    expect(stored.generation).toBeGreaterThan(unsettled.generation);
    expect((await loadMessagingPolicy(db, w.workspaceId, now + 1)).generation).toBe(stored.generation);
  });

  it('audit admits and logs when its own reads fail', async () => {
    w = await world('audit');
    const db = w.stack.runtime.deps.db;
    await loadMessagingPolicy(db, w.workspaceId);
    vi.spyOn(db, 'select').mockImplementationOnce(() => {
      throw new Error('database unavailable');
    });
    const lines = await policyLines(async () => {
      expect(await assertMayMessage(db, w.workspaceId, w.alice.agentId, w.bob.agentId, { surface: 'dm', conversationId: 'dm_x' }))
        .toEqual({ mode: 'audit', recordReplies: false });
    });
    expect(lines).toEqual([expect.objectContaining({ event: 'messaging_policy.check_failed', surface: 'dm', error: 'Error' })]);
  });
});

describe('messaging policy cache write-through and eviction', () => {
  let w: World;
  afterEach(() => {
    vi.restoreAllMocks();
    return w?.stack.close();
  });

  function failEverySelect(db: TestStack['runtime']['deps']['db']) {
    vi.spyOn(db, 'select').mockImplementation((() => {
      throw Object.assign(new Error('database unavailable'), { code: 'db_unavailable' });
    }) as unknown as typeof db.select);
  }

  it('after a push, a failed read still enforces the pushed policy', async () => {
    w = await world(null);
    const db = w.stack.runtime.deps.db;
    // Cold: this process has never read the policy.
    resetMessagingPolicyCache(db);
    await push(w, policyBody(w, 'enforce'));
    expect(peekMessagingPolicyCache(db, w.workspaceId)).toMatchObject({ generation: 1, mode: 'enforce' });
    failEverySelect(db);
    const now = Date.now();
    await expect(assertMayMessage(db, w.workspaceId, w.alice.agentId, w.bob.agentId, { surface: 'dm', recipientName: 'bob-agent' }))
      .rejects.toMatchObject({ code: 'agent_not_found' });
    // Past the recheck, the reread fails and the pushed policy is used.
    const lines = await policyLines(async () => {
      expect((await loadMessagingPolicy(db, w.workspaceId, now + POLICY_RECHECK_MS + 1)).mode).toBe('enforce');
    });
    expect(lines).toEqual([expect.objectContaining({ event: 'messaging_policy.read_failed', using: 'cached_enforce' })]);
    await expect(assertMayMessage(db, w.workspaceId, w.alice.agentId, w.bob.agentId, { surface: 'dm' }))
      .rejects.toMatchObject({ code: 'agent_not_found' });
    vi.restoreAllMocks();
    // Through the routes, with the policy tables unreadable to this process.
    failEverySelectFrom(db, [messagingPolicies, messagingPolicyPeople, messagingPolicyAgents]);
    expect((await dm(w, w.alice, 'bob-agent')).status).toBe(404);
    expect((await call(w.stack, w.alice.token, '/dm/group', { participants: ['bob-agent'] })).status).toBe(404);
    expect((await dm(w, w.bob, 'alice-agent')).status).toBe(201);
  });

  it('a refused compare-and-set writes nothing through and leaves the cached policy as it was', async () => {
    w = await world('enforce');
    const db = w.stack.runtime.deps.db;
    const held = peekMessagingPolicyCache(db, w.workspaceId);
    expect(held).toMatchObject({ generation: 1, mode: 'enforce' });
    expect(await putMessagingPolicy(db, w.workspaceId, { ...policyBody(w, 'off', 2), expectedGeneration: 0 }))
      .toEqual({ status: 'generation_mismatch', generation: 1, mode: 'enforce' });
    expect(peekMessagingPolicyCache(db, w.workspaceId)).toBe(held);
    // One that matches is written through.
    expect((await putMessagingPolicy(db, w.workspaceId, { ...policyBody(w, 'audit', 2), expectedGeneration: 1 })).status).toBe('applied');
    expect(peekMessagingPolicyCache(db, w.workspaceId)).toMatchObject({ generation: 2, mode: 'audit' });
  });

  it('a push that is not applied here (a lost race) keeps the cached policy for a failed reread', async () => {
    w = await world('enforce');
    const db = w.stack.runtime.deps.db;
    expect((await putMessagingPolicy(db, w.workspaceId, policyBody(w, 'off', 1))).status).toBe('stale');
    // What a push that lost its race in the transaction does to this process's cache.
    invalidateMessagingPolicyCache(db, w.workspaceId);
    expect(peekMessagingPolicyCache(db, w.workspaceId)).toMatchObject({ mode: 'enforce', checkedAt: Number.NEGATIVE_INFINITY });
    failEverySelect(db);
    expect((await loadMessagingPolicy(db, w.workspaceId)).mode).toBe('enforce');
  });

  it('a read in flight across a push that then fails keeps the pushed policy', async () => {
    w = await world(null);
    const db = w.stack.runtime.deps.db;
    expect((await putMessagingPolicy(db, w.workspaceId, policyBody(w, 'off', 1))).status).toBe('applied');
    resetMessagingPolicyCache(db);
    const start = Date.now();
    expect(await loadMessagingPolicy(db, w.workspaceId, start)).toMatchObject({ generation: 1, mode: 'off' });
    // Hold the recheck's policy row read open, then fail it.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const select = db.select.bind(db);
    let armed = true;
    vi.spyOn(db, 'select').mockImplementation(((...args: Parameters<typeof db.select>) => {
      const builder = select(...args) as unknown as { from: (table: unknown, ...rest: unknown[]) => unknown };
      const from = builder.from.bind(builder);
      builder.from = (table: unknown, ...rest: unknown[]) => {
        if (!armed || table !== messagingPolicies) return from(table, ...rest);
        armed = false;
        const held = {
          where: () => held,
          then: (_ok: unknown, fail: (error: unknown) => void) => gate.then(() => fail(new Error('statement timeout'))),
        };
        return held;
      };
      return builder;
    }) as unknown as typeof db.select);
    const inflight = loadMessagingPolicy(db, w.workspaceId, start + POLICY_RECHECK_MS + 1);
    expect((await putMessagingPolicy(db, w.workspaceId, policyBody(w, 'enforce', 2))).status).toBe('applied');
    release();
    const lines = await policyLines(async () => {
      expect(await inflight).toMatchObject({ generation: 2, mode: 'enforce' });
    });
    expect(lines).toEqual([expect.objectContaining({ event: 'messaging_policy.read_failed', using: 'cached_enforce' })]);
    expect(peekMessagingPolicyCache(db, w.workspaceId)).toMatchObject({ generation: 2, mode: 'enforce' });
    vi.restoreAllMocks();
    failEverySelectFrom(db, [messagingPolicies, messagingPolicyPeople, messagingPolicyAgents]);
    expect((await dm(w, w.alice, 'bob-agent')).status).toBe(404);
  });

  it('an older push finishing after a newer one does not overwrite it in the cache', async () => {
    w = await world(null);
    const db = w.stack.runtime.deps.db as typeof w.stack.runtime.deps.db & { withTransaction: <T>(fn: (tx: unknown) => Promise<T>) => Promise<T> };
    resetMessagingPolicyCache(db);
    // The first push commits, then is held before it writes through.
    const withTransaction = db.withTransaction.bind(db);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let committed!: () => void;
    const firstCommitted = new Promise<void>((resolve) => { committed = resolve; });
    let calls = 0;
    vi.spyOn(db, 'withTransaction').mockImplementation(async (fn) => {
      const result = await withTransaction(fn);
      calls += 1;
      if (calls === 1) {
        committed();
        await gate;
      }
      return result;
    });
    const older = putMessagingPolicy(db, w.workspaceId, policyBody(w, 'off', 2));
    await firstCommitted;
    expect((await putMessagingPolicy(db, w.workspaceId, policyBody(w, 'enforce', 3))).status).toBe('applied');
    expect(peekMessagingPolicyCache(db, w.workspaceId)).toMatchObject({ generation: 3, mode: 'enforce' });
    release();
    expect((await older).status).toBe('applied');
    vi.restoreAllMocks();
    expect(peekMessagingPolicyCache(db, w.workspaceId)).toMatchObject({ generation: 3, mode: 'enforce' });
    failEverySelect(db);
    expect((await loadMessagingPolicy(db, w.workspaceId)).mode).toBe('enforce');
  });

  it('marks the written-through entry fresh, so no read follows within the recheck', async () => {
    w = await world(null);
    const db = w.stack.runtime.deps.db;
    resetMessagingPolicyCache(db);
    const before = Date.now();
    await push(w, policyBody(w, 'enforce'));
    expect(peekMessagingPolicyCache(db, w.workspaceId)?.checkedAt).toBeGreaterThanOrEqual(before);
    const reads = vi.spyOn(db, 'select');
    expect((await loadMessagingPolicy(db, w.workspaceId)).mode).toBe('enforce');
    expect(reads).not.toHaveBeenCalled();
  });

  it('a cache hit counts as use, so eviction takes the least recently used', async () => {
    w = await world(null);
    const db = w.stack.runtime.deps.db;
    resetMessagingPolicyCache(db);
    const now = Date.now();
    for (let index = 0; index < MAX_CACHED_WORKSPACES; index += 1) {
      await loadMessagingPolicy(db, `ws_cold_${index}`, now);
    }
    // ws_cold_0 was stored first, but is read again (a hit) before the cache overflows.
    await loadMessagingPolicy(db, 'ws_cold_0', now);
    await loadMessagingPolicy(db, 'ws_cold_new', now);
    expect(peekMessagingPolicyCache(db, 'ws_cold_0')).toBeDefined();
    expect(peekMessagingPolicyCache(db, 'ws_cold_1')).toBeUndefined();
    expect(peekMessagingPolicyCache(db, 'ws_cold_new')).toBeDefined();
  });

  /** Fails every read of the given tables, leaving the rest of the database usable. */
  function failEverySelectFrom(db: TestStack['runtime']['deps']['db'], tables: unknown[]) {
    const select = db.select.bind(db);
    vi.spyOn(db, 'select').mockImplementation(((...args: Parameters<typeof db.select>) => {
      const builder = select(...args) as unknown as { from: (table: unknown, ...rest: unknown[]) => unknown };
      const from = builder.from.bind(builder);
      builder.from = (table: unknown, ...rest: unknown[]) => {
        if (tables.includes(table)) throw new Error('policy table unreadable');
        return from(table, ...rest);
      };
      return builder;
    }) as unknown as typeof db.select);
  }

  it('evicts mode-off workspaces first, then the least recently used', () => {
    const entry = (mode: 'off' | 'audit' | 'enforce') => ({ mode });
    expect(evictionVictim(new Map([['a', entry('enforce')], ['b', entry('audit')], ['c', entry('off')], ['d', entry('off')]]))).toBe('c');
    expect(evictionVictim(new Map([['a', entry('enforce')], ['b', entry('audit')]]))).toBe('a');
    expect(evictionVictim(new Map())).toBeUndefined();
  });

  it('a full cache keeps an enforcing workspace over mode-off ones, however old', async () => {
    w = await world('enforce');
    const db = w.stack.runtime.deps.db;
    resetMessagingPolicyCache(db);
    const now = Date.now();
    // The enforcing workspace is the least recently used entry.
    expect((await loadMessagingPolicy(db, w.workspaceId, now)).mode).toBe('enforce');
    for (let index = 1; index < MAX_CACHED_WORKSPACES; index += 1) {
      await loadMessagingPolicy(db, `ws_cold_${index}`, now);
    }
    expect(peekMessagingPolicyCache(db, 'ws_cold_1')).toBeDefined();
    await loadMessagingPolicy(db, 'ws_cold_new', now);
    expect(peekMessagingPolicyCache(db, w.workspaceId)).toMatchObject({ mode: 'enforce' });
    expect(peekMessagingPolicyCache(db, 'ws_cold_1')).toBeUndefined();
    expect(peekMessagingPolicyCache(db, 'ws_cold_new')).toBeDefined();
    failEverySelect(db);
    expect((await loadMessagingPolicy(db, w.workspaceId, now + POLICY_RECHECK_MS + 1)).mode).toBe('enforce');
  });

  it('a process that never read the policy still admits on a failed read (the documented cold start)', async () => {
    w = await world('enforce');
    const db = w.stack.runtime.deps.db;
    resetMessagingPolicyCache(db);
    failEverySelect(db);
    const lines = await policyLines(async () => {
      expect(await assertMayMessage(db, w.workspaceId, w.alice.agentId, w.bob.agentId, { surface: 'dm' })).toEqual({ mode: 'off', recordReplies: false });
    });
    expect(lines).toEqual([expect.objectContaining({ event: 'messaging_policy.read_failed', using: 'off' })]);
  });
});

describe('messaging policy hiding, beyond rosters', () => {
  let w: World;
  afterEach(() => w?.stack.close());

  it('enforce hides DM-channel members, directory entries, stats and route candidates the caller may not message', async () => {
    w = await world(null);
    const created = await call(w.stack, w.alice.token, '/dm/group', { participants: ['bob-agent', 'carol-agent'] });
    const group = (await json<{ data: { id: string } }>(created)).data.id;
    const [channel] = await w.stack.runtime.deps.db.select({ name: channels.name }).from(dmConversations)
      .innerJoin(channels, eq(channels.id, dmConversations.channelId)).where(eq(dmConversations.id, group));
    for (const [slug, source] of [['bob-dir', 'bob-agent'], ['carol-dir', 'carol-agent']] as const) {
      expect((await call(w.stack, w.workspaceKey, '/directory/agents', { slug, name: slug, source_agent_name: source })).status).toBe(201);
    }
    for (const agent of [w.alice, w.bob, w.carol]) {
      expect((await call(w.stack, agent.token, '/channels/general/messages', { text: 'hello' })).status).toBe(201);
    }
    expect((await call(w.stack, w.workspaceKey, '/skills/sync', { agent_name: 'bob-agent', skills: [{ name: 'translate' }] })).status).toBe(200);
    // A DM-backed channel has no channel_members rows of its own; seed some so
    // the members filter has something to filter.
    const [groupChannel] = await w.stack.runtime.deps.db.select({ id: channels.id }).from(channels).where(eq(channels.name, channel.name));
    await w.stack.runtime.deps.db.insert(channelMembers).values([w.alice, w.bob, w.carol].map((agent) => ({ channelId: groupChannel.id, agentId: agent.agentId })))
      .onConflictDoNothing();

    const members = async (token: string) => (await json<{ data: Array<{ agent_name: string }> }>(await call(w.stack, token, `/channels/${channel.name}/members`)))
      .data.map((row) => row.agent_name).sort();
    const stats = async (token: string) => (await json<{ data: { unique_agents: number } }>(await call(w.stack, token, '/console/stats'))).data.unique_agents;
    const route = (token: string) => call(w.stack, token, '/route', { skill: 'translate' });
    // Skill sync may re-slug bob's entry: find it by its source agent.
    const listed = await json<{ data: Array<{ slug: string; source_agent_id: string | null }> }>(await call(w.stack, w.workspaceKey, '/directory/agents'));
    const bobSlug = listed.data.find((entry) => entry.source_agent_id === w.bob.agentId)!.slug;

    // Off: everything is visible.
    expect(await members(w.alice.token)).toEqual(['alice-agent', 'bob-agent', 'carol-agent']);
    expect((await call(w.stack, w.alice.token, `/directory/agents/${bobSlug}`)).status).toBe(200);
    expect(await stats(w.alice.token)).toBe(3);
    expect(await json(await route(w.alice.token))).toMatchObject({ data: { agent_name: 'bob-agent' } });

    await push(w, policyBody(w, 'enforce'));
    expect(await members(w.alice.token)).toEqual(['alice-agent', 'carol-agent']);
    expect(await members(w.bob.token)).toEqual(['alice-agent', 'bob-agent', 'carol-agent']);
    const hidden = await call(w.stack, w.alice.token, `/directory/agents/${bobSlug}`);
    expect(hidden.status).toBe(404);
    expect(await json(hidden)).toEqual(await json(await call(w.stack, w.alice.token, '/directory/agents/nobody-dir')));
    expect((await call(w.stack, w.alice.token, '/directory/agents/carol-dir')).status).toBe(200);
    expect(await stats(w.alice.token)).toBe(2);
    expect(await stats(w.workspaceKey)).toBe(3);
    expect(await stats(w.bob.token)).toBe(3);
    const denied = await route(w.alice.token);
    expect(denied.status).toBe(404);
    expect(await json(denied)).toMatchObject({ error: { code: 'route_not_found' } });
    expect(await json(await route(w.bob.token))).toMatchObject({ data: { agent_name: 'bob-agent' } });
    expect(await json(await route(w.workspaceKey))).toMatchObject({ data: { agent_name: 'bob-agent' } });
    // An ordinary channel's members are out of scope.
    expect((await json<{ data: unknown[] }>(await call(w.stack, w.alice.token, '/channels/general/members'))).data.length).toBeGreaterThanOrEqual(3);
  });
});
