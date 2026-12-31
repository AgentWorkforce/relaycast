import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  makeNodeStack,
  createWorkspace,
  registerAgent,
  attachDirectNodeSocket,
  deliverFramesOfType,
  FakeSocket,
  type TestStack,
} from './harness.js';
import { messages } from '../../db/tables.js';


describe('private evidence', () => {
  const secret = 'internal-private-evidence-test-secret';
  const evidence = {
    kind: 'org.example.receipt', version: 42, payload: { Caller_Key: 'private-value' }, excerpt: 'private-excerpt',
  };
  const dm = '/v1/dm/with-evidence';
  const channel = '/v1/channels/ops/messages/with-evidence';
  let stack: TestStack;

  beforeEach(() => { stack = makeNodeStack({ ttlMs: 60_000, internalSecret: secret }); });
  afterEach(async () => { await stack.close(); });

  async function seed() {
    const ws = await createWorkspace(stack.app, 'private-evidence');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    const carol = await registerAgent(stack.app, ws.workspaceKey, 'carol');
    const created = await stack.app.request('/v1/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ name: 'ops' }),
    });
    expect(created.status).toBeLessThan(300);
    for (const agent of [alice, bob]) {
      const joined = await stack.app.request('/v1/channels/ops/join', {
        method: 'POST', headers: { authorization: `Bearer ${agent.token}` },
      });
      expect(joined.status).toBeLessThan(300);
    }
    return { ws, alice, bob, carol };
  }

  function byMessage(token: string, messageId: string) {
    return stack.app.request(`/v1/deliveries/by-message/${encodeURIComponent(messageId)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
  }

  async function deliveries(token: string) {
    const res = await stack.app.request('/v1/deliveries', { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: Array<Record<string, unknown>> }).data;
  }

  function send(token: string, path = dm, extra: Record<string, unknown> = {}, key?: string) {
    return stack.app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(key ? { 'idempotency-key': key } : {}) },
      body: JSON.stringify({
        ...(path.startsWith('/v1/dm') ? { to: 'bob' } : {}),
        text: 'hello', private_evidence: evidence, ...extra,
      }),
    });
  }

  it('omits the evidence indicator on ordinary message detail and thread parents', async () => {
    const { alice, bob } = await seed();
    const sent = await send(alice.token, '/v1/dm', { private_evidence: undefined });
    expect(sent.status).toBe(201);
    const { data: { id } } = await sent.json() as { data: { id: string } };
    for (const suffix of ['', '/replies']) {
      const res = await stack.app.request('/v1/messages/' + id + suffix, { headers: { authorization: 'Bearer ' + bob.token } });
      expect(res.status).toBe(200);
      const { data } = await res.json() as { data: Record<string, unknown> };
      const message = suffix ? data.parent : data;
      expect(message).toMatchObject({ id });
      expect(message).not.toHaveProperty('has_private_evidence');
      expect(message).not.toHaveProperty('private_evidence');
    }
  });

  it.each([dm, channel])('exposes only a flag outside pending proof for %s', async (path) => {
    const { ws, alice, bob, carol } = await seed();
    const stream = new FakeSocket();
    stack.runtime.realtime.attachWorkspaceSocket(ws.workspaceId, stream);
    const sent = await send(alice.token, path, {}, 'first-send');
    expect(sent.status).toBe(201);
    const response = await sent.json() as { data: { id: string } };
    const id = response.data.id;
    expect(response.data).toMatchObject({ has_private_evidence: true });
    const replay = await send(alice.token, path, {}, 'first-send');
    expect((await replay.json() as typeof response).data.id).toBe(id);
    expect((await send(alice.token, path, { private_evidence: { ...evidence, excerpt: 'other' } }, 'first-send')).status).toBe(409);
    const proof = await byMessage(bob.token, id);
    expect(await proof.json()).toMatchObject({ data: {
      message_id: id, workspace_id: ws.workspaceId, sender_agent_id: alice.agentId, created_at: expect.any(String),
      updated_at: null, private_evidence: evidence, owner_approval: null,
    } });
    for (const agent of [alice, carol]) expect((await byMessage(agent.token, id)).status).toBe(404);

    await stack.settle();
    const { sock } = await attachDirectNodeSocket(stack, ws.workspaceId, bob);
    await stack.settle();
    const frames = deliverFramesOfType(sock, path === dm ? 'dm.received' : 'message.created');
    const frame = frames.find((f) => f.msg_id === id)!;
    const items = await deliveries(bob.token);
    const history = await stack.app.request(`/v1/messages/${id}`, { headers: { authorization: `Bearer ${bob.token}` } });
    const thread = await stack.app.request('/v1/messages/' + id + '/replies', {
      headers: { authorization: 'Bearer ' + bob.token },
    });
    expect(thread.status).toBe(200);
    const { data: { parent } } = await thread.json() as { data: { parent: Record<string, unknown> } };
    expect(parent).toMatchObject({ id, has_private_evidence: true });
    expect(parent).not.toHaveProperty('private_evidence');
    for (const result of [response, items, await history.json(), parent, frame, stream.received]) {
      const json = JSON.stringify(result);
      expect(json).toContain('"has_private_evidence":true');
      expect(json).not.toContain(evidence.excerpt);
      expect(json).not.toContain(evidence.payload.Caller_Key);
    }
    const ack = await stack.app.request(`/v1/deliveries/${frame.delivery_id}/ack`, {
      method: 'POST', headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(ack.status).toBe(200);
    expect((await byMessage(bob.token, id)).status).toBe(404);
  });

  it('fails closed on older paths, invalid envelopes and mixed versions', async () => {
    const { alice } = await seed();
    for (const path of ['/v1/dm', '/v1/channels/ops/messages']) {
      expect((await send(alice.token, path)).status).toBe(400);
    }
    for (const private_evidence of [
      undefined, null, { ...evidence, kind: 'plain' }, { ...evidence, version: 1.5 }, { ...evidence, payload: [] },
      { ...evidence, excerpt_redacted_at: 'forged' }, { ...evidence, payload: { s: '界'.repeat(12_000) } },
      { ...evidence, payload: { s: 'bad\0' } }, { ...evidence, excerpt: 'e'.repeat(4097) },
    ]) {
      expect((await send(alice.token, dm, { private_evidence })).status).toBe(400);
    }
    expect((await send(alice.token, channel, { owner_approval: null })).status).toBe(400);
    expect((await send(alice.token, dm, { owner_approval: {} })).status).toBe(400);
    expect(await stack.runtime.deps.db.select().from(messages)).toHaveLength(0);
  });

  it('honors guarded recipient checks', async () => {
    const { alice, bob, carol } = await seed();
    expect((await send(alice.token, dm, { expected_recipient_id: bob.agentId })).status).toBe(400);
    expect((await send(alice.token, dm, { expected_recipient_id: carol.agentId }, 'wrong')).status).toBe(409);
    expect((await send(alice.token, dm, { expected_recipient_id: bob.agentId }, 'correct')).status).toBe(201);
  });

  it('permits only one internal excerpt erasure without changing the original replay identity', async () => {
    const { alice, ws, bob } = await seed();
    const sent = await send(alice.token, dm, {}, 'erase');
    const { data: { id } } = await sent.json() as { data: { id: string } };
    const redact = (token: string) => stack.app.request(
      `/internal/workspaces/${ws.workspaceId}/messages/${id}/private-evidence/redact-excerpt`,
      { method: 'POST', headers: { authorization: `Bearer ${token}` } },
    );
    const change = (value: Record<string, unknown> | null) => stack.runtime.deps.db.update(messages)
      .set({ privateEvidence: value }).where(eq(messages.id, id)).execute();
    await expect(change(null)).rejects.toThrow();
    await expect(change({ ...evidence, payload: {}, excerpt: null, excerpt_redacted_at: 'now' })).rejects.toThrow();
    expect((await redact(alice.token)).status).toBe(401);
    const first = await redact(secret);
    expect(first.status).toBe(200);
    const { data } = await first.json() as { data: { excerpt_redacted_at: string } };
    expect(data).toMatchObject({ already_redacted: false, excerpt_redacted_at: expect.any(String) });
    expect(await (await redact(secret)).json()).toMatchObject({ data: { ...data, already_redacted: true } });
    await expect(change(evidence)).rejects.toThrow();
    expect((await send(alice.token, dm, {}, 'erase')).status).toBe(201);
    expect(await (await byMessage(bob.token, id)).json()).toMatchObject({ data: {
      private_evidence: { ...evidence, excerpt: null, excerpt_redacted_at: data.excerpt_redacted_at },
    } });
  });
});
