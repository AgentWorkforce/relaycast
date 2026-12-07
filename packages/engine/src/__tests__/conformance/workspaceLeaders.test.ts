import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { attachFakeBatch, injectInsertFailure, injectUpdateFailure, createWorkspace, makeNodeStack, registerAgent, type TestStack } from './harness.js';
import { agentIdentityAudit, agents, workspaces } from '../../db/tables.js';
import { conformancePgDb } from './pgMode.js';

describe('workspace leaders', () => {
  let stack: TestStack;

  beforeEach(() => {
    stack = makeNodeStack();
  });

  afterEach(() => stack.close());

  async function send(method: string, path: string, key: string, body?: unknown) {
    const res = await stack.app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() as { ok: boolean; data?: unknown; error?: { code: string } } };
  }

  const getLeaders = (key: string) => send('GET', '/v1/workspace/leaders', key);
  const putLeaders = (key: string, body: unknown) => send('PUT', '/v1/workspace/leaders', key, body);

  async function enrollNodeToken(workspaceKey: string) {
    const enrolled = await stack.app.request('/v1/nodes', {
      method: 'POST',
      headers: { authorization: `Bearer ${workspaceKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        node_id: 'leaders-node',
        name: 'leaders-node',
        role: 'broker',
        capabilities: [],
        max_agents: 4,
        tags: [],
        version: 'test',
      }),
    });
    expect(enrolled.status).toBe(201);
    const { data } = await enrolled.json() as { data: { token: string } };
    expect(data.token).toMatch(/^nt_live_/);
    return data.token;
  }

  const self = (method: string, token: string, body?: unknown) => send(method, '/v1/workspace/leaders/self', token, body);

  it('adds/removes only the token agent id, auditing changes and no-ops durably', async () => {
    const ws = await createWorkspace(stack.app, 'leaders-self');
    const a = await registerAgent(stack.app, ws.workspaceKey, 'self-a');
    const b = await registerAgent(stack.app, ws.workspaceKey, 'self-b');
    await putLeaders(ws.workspaceKey, { patterns: ['admin-*'] });
    for (const [method, noOp] of [['DELETE', true], ['POST', false], ['POST', true]] as const) {
      const res = await self(method, a.token);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ agent_id: a.agentId, agent_name: a.name,
        action: method === 'POST' ? 'add' : 'remove', no_op: noOp, timestamp: expect.any(String) });
    }
    await self('POST', b.token);
    expect((await getLeaders(ws.workspaceKey)).body.data).toEqual({ patterns: ['admin-*'],
      leaders: [{ name: a.name, agent_id: a.agentId }, { name: b.name, agent_id: b.agentId }] });
    for (const [method, noOp] of [['DELETE', false], ['DELETE', true]] as const) {
      expect((await self(method, a.token)).body.data).toMatchObject({ no_op: noOp });
    }
    expect((await getLeaders(ws.workspaceKey)).body.data).toEqual({ patterns: ['admin-*'], leaders: [{ name: b.name, agent_id: b.agentId }] });
    const audit = await stack.runtime.deps.db.select().from(agentIdentityAudit).where(eq(agentIdentityAudit.workspaceId, ws.workspaceId)).orderBy(agentIdentityAudit.id);
    expect(audit).toHaveLength(6);
    expect(audit.filter(e => e.agentId === a.agentId).map(e => [e.action, e.reason])).toEqual([
      ['workspace_leader.remove', 'no_op'], ['workspace_leader.add', 'changed'], ['workspace_leader.add', 'no_op'],
      ['workspace_leader.remove', 'changed'], ['workspace_leader.remove', 'no_op'],
    ]);
    expect(audit.every(e => e.actor === e.agentId && e.agentName && e.createdAt instanceof Date && e.authority === 'current_agent_token')).toBe(true);
  });

  it('refuses workspace/node credentials and any supplied identity fields before writing', async () => {
    const ws = await createWorkspace(stack.app, 'leaders-self-auth');
    const a = await registerAgent(stack.app, ws.workspaceKey, 'self-auth');
    const node = await enrollNodeToken(ws.workspaceKey);
    for (const method of ['POST', 'DELETE']) {
      for (const token of [ws.workspaceKey, node, 'invalid']) expect((await self(method, token)).status).toBe(401);
      for (const body of [{ agent_id: a.agentId }, { name: a.name }, { patterns: [] }, { agent_ids: [] }, { as: a.name }, [], null, '{']) {
        expect((await self(method, a.token, body)).status).toBe(400);
      }
    }
    expect(await stack.runtime.deps.db.select().from(agentIdentityAudit)).toHaveLength(0);
    expect((await getLeaders(ws.workspaceKey)).body.data).toEqual({ leaders: [], patterns: [] });
  });

  it('bounds empty-body parsing before buffering large or streamed bodies', async () => {
    const ws = await createWorkspace(stack.app, 'leaders-body-limit');
    const a = await registerAgent(stack.app, ws.workspaceKey, 'body-limit');
    for (const method of ['POST', 'DELETE']) {
      expect((await self(method, a.token, ' '.repeat(129))).status).toBe(413);
      const declared = await stack.app.request('/v1/workspace/leaders/self', { method,
        headers: { authorization: `Bearer ${a.token}`, 'content-length': '129' }, body: '{}' });
      expect(declared.status).toBe(413);
      const understated = await stack.app.request('/v1/workspace/leaders/self', { method,
        headers: { authorization: `Bearer ${a.token}`, 'content-length': '2' }, body: ' '.repeat(129) });
      expect(understated.status).toBe(413);
    }
    let chunks = 0;
    const body = new ReadableStream<Uint8Array>({ pull(controller) {
      chunks++;
      controller.enqueue(new TextEncoder().encode(' '.repeat(96)));
      if (chunks === 10) controller.close();
    } });
    const streamed = await stack.app.request(new Request('http://localhost/v1/workspace/leaders/self', {
      method: 'POST', headers: { authorization: `Bearer ${a.token}` }, body, duplex: 'half',
    } as RequestInit));
    expect(streamed.status).toBe(413);
    expect(chunks).toBeLessThan(10);
    expect(await stack.runtime.deps.db.select().from(agentIdentityAudit)).toHaveLength(0);
  });

  it('rejects identity parameters naming another agent before any membership or audit write', async () => {
    const ws = await createWorkspace(stack.app, 'leaders-self-params');
    const caller = await registerAgent(stack.app, ws.workspaceKey, 'caller');
    const other = await registerAgent(stack.app, ws.workspaceKey, 'other');
    await self('POST', other.token);
    for (const method of ['POST', 'DELETE']) {
      for (const [key, value] of [['agent_id', other.agentId], ['agent_ids', other.agentId],
        ['id', other.agentId], ['name', other.name], ['as', other.name], ['', other.agentId]]) {
        const query = new URLSearchParams({ [key]: value });
        const result = await send(method, `/v1/workspace/leaders/self?${query}`, caller.token);
        expect(result.status).toBe(400);
        expect(result.body.error?.code).toBe('invalid_request');
        expect((await self(method, caller.token, { [key]: value })).status).toBe(400);
      }
    }
    expect((await getLeaders(ws.workspaceKey)).body.data).toEqual({ patterns: [],
      leaders: [{ name: other.name, agent_id: other.agentId }] });
    const audit = await stack.runtime.deps.db.select().from(agentIdentityAudit)
      .where(eq(agentIdentityAudit.workspaceId, ws.workspaceId));
    expect(audit).toHaveLength(1);
    expect(audit[0].agentId).toBe(other.agentId);
  });

  it('serializes concurrent adds/removes and administrator pattern writes without clobbering', async () => {
    const ws = await createWorkspace(stack.app, 'leaders-self-concurrency');
    const roster = await Promise.all(Array.from({ length: 12 }, (_, i) => registerAgent(stack.app, ws.workspaceKey, `parallel-${i}`)));
    const added = await Promise.all(roster.map(a => self('POST', a.token)));
    expect(added.every(r => r.status === 200)).toBe(true);
    const racer = await registerAgent(stack.app, ws.workspaceKey, 'same-agent-race');
    const raced = await Promise.all(Array.from({ length: 8 }, () => self('POST', racer.token)));
    expect(raced.every(r => r.status === 200)).toBe(true);
    expect(raced.filter(r => !(r.body.data as { no_op: boolean }).no_op)).toHaveLength(1);
    await self('DELETE', racer.token);
    const duplicate = await Promise.all(Array.from({ length: 8 }, () => self('POST', roster[0].token)));
    expect(duplicate.every(r => (r.body.data as { no_op: boolean }).no_op)).toBe(true);
    await Promise.all([putLeaders(ws.workspaceKey, { patterns: ['admin-*'] }),
      ...roster.slice(0, 6).map(a => self('DELETE', a.token)), ...roster.slice(6).map(a => self('POST', a.token))]);
    const data = (await getLeaders(ws.workspaceKey)).body.data as { leaders: Array<{ agent_id: string }>; patterns: string[] };
    expect(data.patterns).toEqual(['admin-*']);
    expect(data.leaders.map(a => a.agent_id).sort()).toEqual(roster.slice(6).map(a => a.agentId).sort());
    await putLeaders(ws.workspaceKey, { reset: true });
    expect(((await getLeaders(ws.workspaceKey)).body.data as typeof data).leaders).toEqual(data.leaders);
  });

  it('binds membership to immutable id across renames and same-name replacements', async () => {
    const ws = await createWorkspace(stack.app, 'leaders-self-id');
    const a = await registerAgent(stack.app, ws.workspaceKey, 'self-original');
    const other = await createWorkspace(stack.app, 'leaders-self-other');
    const same = await registerAgent(stack.app, other.workspaceKey, a.name);
    await self('POST', a.token);
    expect((await getLeaders(same.token)).body.data).toEqual({ leaders: [], patterns: [] });
    await stack.runtime.deps.db.update(agents).set({ name: 'self-renamed' }).where(eq(agents.id, a.agentId));
    expect((await getLeaders(ws.workspaceKey)).body.data).toEqual({ patterns: [], leaders: [{ name: 'self-renamed', agent_id: a.agentId }] });
    await stack.runtime.deps.db.update(agents).set({ status: 'released' }).where(eq(agents.id, a.agentId));
    await stack.runtime.deps.db.delete(agents).where(eq(agents.id, a.agentId));
    await registerAgent(stack.app, ws.workspaceKey, 'self-renamed');
    expect((await getLeaders(ws.workspaceKey)).body.data).toEqual({ leaders: [], patterns: [] });
  });

  it.skipIf(Boolean(conformancePgDb()))('uses a D1-shaped atomic batch and rolls membership back if the durable audit fails', async () => {
    const ws = await createWorkspace(stack.app, 'leaders-self-batch');
    const a = await registerAgent(stack.app, ws.workspaceKey, 'self-batch');
    const batches = attachFakeBatch(stack, stack.runtime.deps.db);
    const fail = injectInsertFailure(stack.runtime.deps.db, agentIdentityAudit, 'audit unavailable');
    expect((await self('POST', a.token)).status).toBe(500);
    fail();
    expect((await getLeaders(ws.workspaceKey)).body.data).toEqual({ leaders: [], patterns: [] });
    expect(await stack.runtime.deps.db.select().from(agentIdentityAudit)).toHaveLength(0);
    const failMutation = injectUpdateFailure(stack.runtime.deps.db, workspaces, 'membership unavailable', { skip: 1, times: 1 });
    expect((await self('POST', a.token)).status).toBe(500);
    failMutation();
    expect(await stack.runtime.deps.db.select().from(agentIdentityAudit)).toHaveLength(0);
    expect((await getLeaders(ws.workspaceKey)).body.data).toEqual({ leaders: [], patterns: [] });
    expect((await self('POST', a.token, {})).status).toBe(200);
    expect((await self('POST', a.token)).body.data).toMatchObject({ no_op: true });
    expect(batches.length).toBeGreaterThanOrEqual(2);
    expect(batches.at(-1)).toHaveLength(3);
    expect(await stack.runtime.deps.db.select().from(agentIdentityAudit)).toHaveLength(2);
  });

  it('emits workspace.leaders.updated with only the pattern count', async () => {
    const { workspaceKey, workspaceId } = await createWorkspace(stack.app, 'leaders-telemetry');
    const capture = vi.spyOn(stack.runtime.deps.telemetry!, 'capture');
    const res = await putLeaders(workspaceKey, { patterns: ['lead-secret-*', 'boss'] });
    expect(res.status).toBe(200);
    const events = capture.mock.calls.map(([event]) => event).filter(event => event.kind === 'workspace.leaders.updated');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ workspaceId, facts: { pattern_count: 2 } });
    expect(JSON.stringify(events[0])).not.toContain('lead-secret');
    expect(JSON.stringify(events[0])).not.toContain('boss');
  });

  it('returns empty leaders and patterns when unset, to agents and the workspace key', async () => {
    const ws = await createWorkspace(stack.app, 'leaders-unset');
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'opsgrok');

    for (const key of [ws.workspaceKey, agent.token]) {
      const res = await getLeaders(key);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, data: { leaders: [], patterns: [] } });
    }
  });

  it('requires authentication to read and the workspace key to write', async () => {
    const ws = await createWorkspace(stack.app, 'leaders-auth');
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'opsgrok');

    const anonymous = await stack.app.request('/v1/workspace/leaders');
    expect(anonymous.status).toBe(401);

    const denied = await putLeaders(agent.token, { patterns: ['*grok'] });
    expect(denied.status).toBe(401);
    expect(denied.body.ok).toBe(false);
    // The agent's attempt did not change the stored list.
    expect((await getLeaders(ws.workspaceKey)).body.data).toEqual({ leaders: [], patterns: [] });
  });

  it('resolves exact names and globs against registered agents, sorted and deduped', async () => {
    const ws = await createWorkspace(stack.app, 'leaders-resolve');
    const other = await createWorkspace(stack.app, 'leaders-other');
    const zeta = await registerAgent(stack.app, ws.workspaceKey, 'zetagrok');
    const admin = await registerAgent(stack.app, ws.workspaceKey, 'admin');
    const ops = await registerAgent(stack.app, ws.workspaceKey, 'opsgrok');
    const leadA = await registerAgent(stack.app, ws.workspaceKey, 'lead-a');
    // Distinct name with uppercase `L` verifies pattern matching stays case-sensitive
    // without violating case-insensitive active agent name uniqueness.
    await registerAgent(stack.app, ws.workspaceKey, 'Lead-b');
    await registerAgent(stack.app, ws.workspaceKey, 'grokker');
    await registerAgent(stack.app, ws.workspaceKey, 'worker');
    // Same name in another workspace never leaks across.
    await registerAgent(stack.app, other.workspaceKey, 'admin');

    const put = await putLeaders(ws.workspaceKey, {
      // `opsgrok` matches both `*grok` and `ops*`; `ghost` is not registered.
      patterns: ['*grok', ' admin ', 'ops*', 'ghost', 'lead-?', '*grok'],
    });
    const expected = {
      leaders: [
        { name: admin.name, agent_id: admin.agentId },
        { name: leadA.name, agent_id: leadA.agentId },
        { name: ops.name, agent_id: ops.agentId },
        { name: zeta.name, agent_id: zeta.agentId },
      ],
      patterns: ['*grok', 'admin', 'ops*', 'ghost', 'lead-?'],
    };
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ ok: true, data: expected });

    const agent = await registerAgent(stack.app, ws.workspaceKey, 'reader');
    expect((await getLeaders(agent.token)).body).toEqual({ ok: true, data: expected });
    expect((await getLeaders(other.workspaceKey)).body.data).toEqual({ leaders: [], patterns: [] });

    // A newly registered matching agent becomes a leader without a re-PUT.
    const ghost = await registerAgent(stack.app, ws.workspaceKey, 'ghost');
    const after = (await getLeaders(ws.workspaceKey)).body.data as typeof expected;
    expect(after.leaders.map((leader) => leader.name)).toEqual(['admin', 'ghost', 'lead-a', 'opsgrok', 'zetagrok']);
    expect(after.leaders[1]).toEqual({ name: 'ghost', agent_id: ghost.agentId });

    // A removed agent stops being a leader.
    const removed = await stack.app.request('/v1/agents/zetagrok', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ws.workspaceKey}` },
    });
    expect(removed.status).toBe(204);
    const pruned = (await getLeaders(ws.workspaceKey)).body.data as typeof expected;
    expect(pruned.leaders.map((leader) => leader.name)).toEqual(['admin', 'ghost', 'lead-a', 'opsgrok']);
  });

  it('stores the list on the workspace row without exposing it on the workspace shape', async () => {
    const ws = await createWorkspace(stack.app, 'leaders-storage');
    await putLeaders(ws.workspaceKey, { patterns: ['lead-*'] });

    const [row] = await stack.runtime.deps.db
      .select({ leaders: workspaces.leaders })
      .from(workspaces)
      .where(eq(workspaces.id, ws.workspaceId));
    expect(row?.leaders).toEqual({ patterns: ['lead-*'] });

    const info = await send('GET', '/v1/workspace', ws.workspaceKey);
    expect(info.status).toBe(200);
    expect(info.body.data).not.toHaveProperty('leaders');
  });

  it.each([
    ['a missing patterns field', {}],
    ['a string', { patterns: 'admin' }],
    ['null patterns', { patterns: null }],
    ['a non-string entry', { patterns: ['admin', 7] }],
    ['an empty entry', { patterns: [''] }],
    ['a whitespace entry', { patterns: ['  '] }],
    ['an entry over 128 characters', { patterns: ['a'.repeat(129)] }],
    ['a control character', { patterns: ['ad\u0007min'] }],
    ['65 entries', { patterns: Array.from({ length: 65 }, (_, i) => `agent-${i}`) }],
    ['reset combined with patterns', { reset: true, patterns: ['admin'] }],
    ['a non-boolean reset', { reset: 'yes' }],
    ['a non-object body', ['admin']],
    ['malformed JSON', '{"patterns":'],
  ])('rejects %s with 400 invalid_request', async (_label, body) => {
    const ws = await createWorkspace(stack.app, 'leaders-invalid');
    await putLeaders(ws.workspaceKey, { patterns: ['admin'] });

    const res = await putLeaders(ws.workspaceKey, body);
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.error?.code).toBe('invalid_request');
    // A rejected write leaves the stored list unchanged.
    expect((await getLeaders(ws.workspaceKey)).body.data).toEqual({ leaders: [], patterns: ['admin'] });
  });

  it('accepts 64 patterns', async () => {
    const ws = await createWorkspace(stack.app, 'leaders-max');
    const patterns = Array.from({ length: 64 }, (_, i) => `agent-${i}`);
    const res = await putLeaders(ws.workspaceKey, { patterns });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ leaders: [], patterns });
  });

  it.each([
    ['an empty list', { patterns: [] }],
    ['reset: true', { reset: true }],
  ])('clears the list with %s', async (_label, body) => {
    const ws = await createWorkspace(stack.app, 'leaders-reset');
    await registerAgent(stack.app, ws.workspaceKey, 'admin');
    const set = await putLeaders(ws.workspaceKey, { patterns: ['admin'] });
    expect((set.body.data as { leaders: unknown[] }).leaders).toHaveLength(1);

    const cleared = await putLeaders(ws.workspaceKey, body);
    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({ ok: true, data: { leaders: [], patterns: [] } });
    expect((await getLeaders(ws.workspaceKey)).body.data).toEqual({ leaders: [], patterns: [] });

    const [row] = await stack.runtime.deps.db
      .select({ leaders: workspaces.leaders })
      .from(workspaces)
      .where(eq(workspaces.id, ws.workspaceId));
    expect(row?.leaders).toBeNull();
  });

  it('lets a node token read the leaders the workspace key reads', async () => {
    const ws = await createWorkspace(stack.app, 'leaders-node-read');
    await registerAgent(stack.app, ws.workspaceKey, 'opsgrok');
    await registerAgent(stack.app, ws.workspaceKey, 'worker');
    const put = await putLeaders(ws.workspaceKey, { patterns: ['*grok', 'ghost'] });
    expect(put.status).toBe(200);
    const nodeToken = await enrollNodeToken(ws.workspaceKey);

    const viaNode = await getLeaders(nodeToken);
    expect(viaNode.status).toBe(200);
    expect(viaNode.body).toEqual({
      ok: true,
      data: { leaders: [expect.objectContaining({ name: 'opsgrok' })], patterns: ['*grok', 'ghost'] },
    });
    expect(viaNode.body).toEqual((await getLeaders(ws.workspaceKey)).body);
  });

  it('refuses a node token on PUT and leaves the stored list unchanged', async () => {
    const ws = await createWorkspace(stack.app, 'leaders-node-write');
    await putLeaders(ws.workspaceKey, { patterns: ['admin'] });
    const nodeToken = await enrollNodeToken(ws.workspaceKey);

    const denied = await putLeaders(nodeToken, { patterns: ['*grok'] });
    expect(denied.status).toBe(401);
    expect(denied.body.ok).toBe(false);
    expect(denied.body.error?.code).toBe('node_token_forbidden');
    expect((await getLeaders(ws.workspaceKey)).body.data).toEqual({ leaders: [], patterns: ['admin'] });
  });
});
