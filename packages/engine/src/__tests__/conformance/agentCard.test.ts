import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { AgentCardSchema } from '@relaycast/types';
import { createWorkspace, makeNodeStack, registerAgent, type TestStack } from './harness.js';
import { agents, directoryAgents } from '../../db/tables.js';

const CARD = {
  description: 'Operates AWS infrastructure: cost reports, drift checks and safe rollouts.',
  documentation_url: 'https://docs.example/infra-ops',
  tags: ['infra', 'aws'],
  updated_at: '2026-11-13T09:00:00.000Z',
  version: '2',
};

const SKILLS = [
  {
    id: 'cost-report',
    name: 'Cost report',
    description: 'Summarise AWS spend by service.',
    tags: ['aws', 'cost'],
    examples: ['What did we spend on EC2 last week?'],
  },
  { name: 'Drift check', description: 'Compare live stacks with their templates.' },
];

describe('agent cards', () => {
  let stack: TestStack;

  beforeEach(() => {
    stack = makeNodeStack();
  });

  afterEach(() => stack.close());

  function send(method: string, path: string, key: string, body?: unknown) {
    return stack.app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function getCard(key: string, name: string) {
    const res = await send('GET', `/v1/agents/${encodeURIComponent(name)}/card`, key);
    return { status: res.status, body: await res.json() as { ok: boolean; data: Record<string, unknown> } };
  }

  async function storedMetadata(workspaceId: string, name: string) {
    const [row] = await stack.runtime.deps.db
      .select({ metadata: agents.metadata })
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.name, name)));
    return row?.metadata as Record<string, unknown>;
  }

  it('supports independent organizations without a product account or provider configuration', async () => {
    const ws = await createWorkspace(stack.app, 'museum');
    const curator = await registerAgent(stack.app, ws.workspaceKey, 'curator');
    await registerAgent(stack.app, ws.workspaceKey, 'registrar');
    const card = await getCard(ws.workspaceKey, 'curator');
    expect(card.body.data).toMatchObject({
      provider: { organization: 'museum', url: 'http://localhost' },
      description: 'curator in museum',
    });
    const response = await send('POST', '/v1/dm', curator.token, { to: 'registrar', text: 'Open the exhibition.' });
    expect(response.status).toBe(201);
  });

  it('returns the A2A card built from metadata.card and metadata.skills', async () => {
    const ws = await createWorkspace(stack.app, 'card-route');
    const created = await send('POST', '/v1/agents', ws.workspaceKey, {
      name: 'infra-ops',
      persona: 'Infra persona',
      metadata: { card: CARD, owner_name: 'Khaliq', source: 'hosted' },
      skills: SKILLS,
    });
    expect(created.status).toBe(201);

    const { status, body } = await getCard(ws.workspaceKey, 'infra-ops');
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    const card = body.data;
    expect(AgentCardSchema.parse(card)).toEqual(card);
    expect(card).toEqual({
      protocolVersion: '0.3.0',
      name: 'infra-ops',
      description: CARD.description,
      url: 'http://localhost/a2a/rpc',
      preferredTransport: 'JSONRPC',
      version: '2',
      provider: { organization: 'card-route', url: 'http://localhost' },
      documentationUrl: 'https://docs.example/infra-ops',
      capabilities: { streaming: false, pushNotifications: false },
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [
        {
          id: 'cost-report',
          name: 'Cost report',
          description: 'Summarise AWS spend by service.',
          tags: ['aws', 'cost'],
          examples: ['What did we spend on EC2 last week?'],
        },
        {
          id: 'drift-check',
          name: 'Drift check',
          description: 'Compare live stacks with their templates.',
          tags: [],
        },
      ],
      'x-agent-relay': {
        address: 'infra-ops@direct',
        kind: 'agent',
        owner: 'Khaliq',
        where: 'direct',
        status: 'live',
        tags: ['infra', 'aws'],
        cardUpdatedAt: '2026-11-13T09:00:00.000Z',
        hasCard: true,
      },
    });
  });

  it('filters presence by exact card skill name or derived id without exposing other metadata', async () => {
    const ws = await createWorkspace(stack.app, 'skill-presence');
    const reader = await registerAgent(stack.app, ws.workspaceKey, 'reader');
    const created = await send('POST', '/v1/agents', ws.workspaceKey, {
      name: 'infra-ops', skills: SKILLS, metadata: { card: CARD, source: 'hosted' },
    });
    expect(created.status).toBe(201);
    const { data: { id } } = await created.json() as { data: { id: string } };
    const presence = (query: string) => send('GET', `/v1/agents/presence${query}`, reader.token);
    const unfiltered = await (await presence('')).json() as { data: Array<{ agent_id: string }> };
    const original = unfiltered.data.find(row => row.agent_id === id);
    expect(original).toEqual({ agent_id: id, agent_name: 'infra-ops', status: expect.any(String) });

    for (const query of ['?skill=%20Drift%20Check%20', '?skill=DRIFT-CHECK']) {
      expect(await (await presence(query)).json()).toEqual({
        ok: true, data: [{ ...original, matched_skill: { id: 'drift-check', name: 'Drift check' } }],
      });
    }
    for (const query of ['?skill=drift', '?skill=aws']) {
      expect(await (await presence(query)).json()).toEqual({ ok: true, data: [] });
    }
    for (const query of ['?skill=', '?skill=%20']) {
      expect((await presence(query)).status).toBe(400);
    }
  });

  it('skips non-agents, released agents and malformed legacy skills in presence discovery', async () => {
    const ws = await createWorkspace(stack.app, 'legacy-skill-presence');
    const reader = await registerAgent(stack.app, ws.workspaceKey, 'reader');
    for (const [name, values] of [
      ['human', { type: 'human', metadata: { skills: SKILLS } }],
      ['proxy', { type: 'external', metadata: { skills: SKILLS } }],
      ['gone', { status: 'released', metadata: { skills: SKILLS } }],
      ['malformed', { metadata: { skills: 'invalid' } }],
      ['legacy', { metadata: { skills: [null, { id: 'drift-check' }, 5] } }],
    ] as const) {
      const agent = await registerAgent(stack.app, ws.workspaceKey, name);
      await stack.runtime.deps.db.update(agents).set(values).where(eq(agents.id, agent.agentId));
    }
    const result = await send('GET', '/v1/agents/presence?skill=drift-check', reader.token);
    expect(await result.json()).toEqual({ ok: true, data: [] });
  });

  it('returns a minimal card for an agent with no card and no skills', async () => {
    const ws = await createWorkspace(stack.app, 'card-minimal');
    await send('POST', '/v1/agents', ws.workspaceKey, { name: 'plain', persona: 'Writes release notes.' });

    const { status, body } = await getCard(ws.workspaceKey, 'plain');
    expect(status).toBe(200);
    expect(body.data).toMatchObject({
      name: 'plain',
      description: 'Writes release notes.',
      version: '1',
      skills: [],
      'x-agent-relay': { kind: 'agent', status: 'live', tags: [], hasCard: false },
    });
    expect(body.data).not.toHaveProperty('documentationUrl');
    expect(body.data['x-agent-relay']).not.toHaveProperty('cardUpdatedAt');
  });

  it('404s for an unknown agent and for a released one', async () => {
    const ws = await createWorkspace(stack.app, 'card-missing');
    expect((await getCard(ws.workspaceKey, 'nobody')).status).toBe(404);

    const released = await registerAgent(stack.app, ws.workspaceKey, 'gone');
    const tombstone = `gone#released-${released.agentId}`;
    await stack.runtime.deps.db
      .update(agents)
      .set({ status: 'released', name: tombstone })
      .where(eq(agents.id, released.agentId));
    expect((await getCard(ws.workspaceKey, 'gone')).status).toBe(404);
    expect((await getCard(ws.workspaceKey, tombstone)).status).toBe(404);
  });

  it('rejects agent tokens, like the other agent detail reads', async () => {
    const ws = await createWorkspace(stack.app, 'card-auth');
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'reader');
    const res = await send('GET', '/v1/agents/reader/card', agent.token);
    expect(res.status).toBeGreaterThanOrEqual(401);
    expect(res.status).toBeLessThan(404);
  });

  it('PATCH merges metadata keys, replaces skills, and keeps ownership fields', async () => {
    const ws = await createWorkspace(stack.app, 'card-patch');
    await send('POST', '/v1/agents', ws.workspaceKey, {
      name: 'bot',
      metadata: { source: 'hosted', owner_hash: 'abc', cloud_workspace_id: 'cw_1' },
      skills: [{ name: 'Old skill' }],
    });

    const patched = await send('PATCH', '/v1/agents/bot', ws.workspaceKey, {
      metadata: { card: CARD },
      skills: SKILLS,
    });
    expect(patched.status).toBe(200);

    expect(await storedMetadata(ws.workspaceId, 'bot')).toEqual({
      source: 'hosted',
      owner_hash: 'abc',
      cloud_workspace_id: 'cw_1',
      card: CARD,
      skills: SKILLS,
    });

    // A later PATCH of only `metadata.card` keeps the skills and other keys.
    const nextCard = { ...CARD, version: '3', updated_at: '2026-11-14T00:00:00Z' };
    expect((await send('PATCH', '/v1/agents/bot', ws.workspaceKey, { metadata: { card: nextCard } })).status).toBe(200);
    const after = await storedMetadata(ws.workspaceId, 'bot');
    expect(after).toMatchObject({ source: 'hosted', owner_hash: 'abc', cloud_workspace_id: 'cw_1', skills: SKILLS });
    expect(after.card).toEqual(nextCard);
  });

  it('PATCH with expected_agent_id writes only the agent that still holds the name', async () => {
    const ws = await createWorkspace(stack.app, 'card-expected-id');
    const first = await registerAgent(stack.app, ws.workspaceKey, 'reused');
    const ok = await send('PATCH', '/v1/agents/reused', ws.workspaceKey, {
      metadata: { card: CARD }, expected_agent_id: first.agentId,
    });
    expect(ok.status).toBe(200);

    // The name is released and taken by a different agent.
    await stack.runtime.deps.db.update(agents)
      .set({ status: 'released', name: `reused#released-${first.agentId}` })
      .where(eq(agents.id, first.agentId));
    await registerAgent(stack.app, ws.workspaceKey, 'reused');

    const stale = await send('PATCH', '/v1/agents/reused', ws.workspaceKey, {
      metadata: { card: { ...CARD, description: 'Not yours.' } }, expected_agent_id: first.agentId,
    });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: { code: string } }).error.code).toBe('agent_identity_changed');
    expect((await storedMetadata(ws.workspaceId, 'reused'))?.card).toBeUndefined();
  });

  it('a re-registered name publishes skills over the directory entry its released predecessor left', async () => {
    const ws = await createWorkspace(stack.app, 'card-reregister');
    const first = await registerAgent(stack.app, ws.workspaceKey, 'lead');
    expect((await send('PATCH', '/v1/agents/lead', ws.workspaceKey, { metadata: { card: CARD }, skills: SKILLS })).status).toBe(200);

    // A reboot: the name is released and registered again under a new id.
    await stack.runtime.deps.db.update(agents)
      .set({ status: 'released', name: `lead#released-${first.agentId}` })
      .where(eq(agents.id, first.agentId));
    const second = await registerAgent(stack.app, ws.workspaceKey, 'lead');

    const republished = await send('PATCH', '/v1/agents/lead', ws.workspaceKey, {
      metadata: { card: { ...CARD, version: '3' } }, skills: SKILLS, expected_agent_id: second.agentId,
    });
    expect(republished.status).toBe(200);
    const rows = await stack.runtime.deps.db.select({ source: directoryAgents.sourceAgentId })
      .from(directoryAgents).where(eq(directoryAgents.workspaceId, ws.workspaceId));
    expect(rows).toEqual([{ source: second.agentId }]);
  });

  it('a live agent whose name has the same directory slug gets a clean conflict, not a 500', async () => {
    const ws = await createWorkspace(stack.app, 'card-slug-taken');
    await registerAgent(stack.app, ws.workspaceKey, 'ops.lead');
    await registerAgent(stack.app, ws.workspaceKey, 'ops-lead');
    expect((await send('PATCH', '/v1/agents/ops.lead', ws.workspaceKey, { skills: SKILLS })).status).toBe(200);
    const taken = await send('PATCH', '/v1/agents/ops-lead', ws.workspaceKey, { skills: SKILLS });
    expect(taken.status).toBe(409);
    expect(((await taken.json()) as { error: { code: string } }).error.code).toBe('directory_slug_taken');
  });

  it('publishes declared skill ids unchanged, even after a derived id that matches', async () => {
    const ws = await createWorkspace(stack.app, 'card-ids');
    await send('POST', '/v1/agents', ws.workspaceKey, {
      name: 'ids', skills: [{ name: 'Deploy' }, { id: 'deploy', name: 'Release' }],
    });
    const { body } = await getCard(ws.workspaceKey, 'ids');
    expect((body.data.skills as { id: string }[]).map((skill) => skill.id)).toEqual(['deploy-2', 'deploy']);
  });

  it('applies the skill bounds to metadata.skills too', async () => {
    const ws = await createWorkspace(stack.app, 'card-meta-skills');
    const tooMany = Array.from({ length: 21 }, (_, i) => ({ id: `s-${i}`, name: `S${i}` }));
    expect((await send('POST', '/v1/agents', ws.workspaceKey, { name: 'm', metadata: { skills: tooMany } })).status).toBe(400);
    await registerAgent(stack.app, ws.workspaceKey, 'm2');
    expect((await send('PATCH', '/v1/agents/m2', ws.workspaceKey, {
      metadata: { skills: [{ name: 'X', examples: ['x'.repeat(201)] }] },
    })).status).toBe(400);
    expect((await send('PATCH', '/v1/agents/m2', ws.workspaceKey, { metadata: { skills: [{ name: 'X' }] } })).status).toBe(200);
  });

  it('enforces skill and card bounds on register and PATCH', async () => {
    const ws = await createWorkspace(stack.app, 'card-bounds');
    await registerAgent(stack.app, ws.workspaceKey, 'bounded');
    const patch = (body: unknown) => send('PATCH', '/v1/agents/bounded', ws.workspaceKey, body);

    expect((await patch({ skills: [{ name: 's', examples: ['a', 'b', 'c', 'd', 'e', 'f'] }] })).status).toBe(400);
    expect((await patch({ skills: [{ name: 's', examples: ['x'.repeat(201)] }] })).status).toBe(400);
    expect((await patch({ skills: [{ name: 'x'.repeat(81) }] })).status).toBe(400);
    expect((await patch({ skills: [{ name: 's', description: 'x'.repeat(501) }] })).status).toBe(400);
    expect((await patch({ skills: Array.from({ length: 21 }, (_, i) => ({ name: `s${i}` })) })).status).toBe(400);
    expect((await patch({ skills: [{ id: 'dup', name: 'a' }, { id: 'dup', name: 'b' }] })).status).toBe(400);
    expect((await patch({ metadata: { card: { ...CARD, description: 'x'.repeat(1001) } } })).status).toBe(400);
    expect((await patch({ metadata: { card: { ...CARD, documentation_url: 'http://docs.example' } } })).status).toBe(400);
    expect((await patch({ metadata: { card: { ...CARD, tags: Array.from({ length: 11 }, (_, i) => `t${i}`) } } })).status).toBe(400);
    expect((await patch({ metadata: { card: { description: 'no version or timestamp' } } })).status).toBe(400);

    const registerTooMany = await send('POST', '/v1/agents', ws.workspaceKey, {
      name: 'too-many',
      skills: [{ name: 's', examples: ['a', 'b', 'c', 'd', 'e', 'f'] }],
    });
    expect(registerTooMany.status).toBe(400);

    const ok = await patch({
      skills: [{ name: 's', examples: ['a', 'b', 'c', 'd', 'x'.repeat(200)] }],
      metadata: { card: CARD },
    });
    expect(ok.status).toBe(200);
  });
});
