import { expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createWorkloadIntrospector } from '../../auth/workload.js';
import { putMessagingPolicy } from '../../engine/messagingPolicy.js';
import { messages } from '../../db/tables.js';
import { createWorkspace, makeNodeStack, registerAgent } from './harness.js';

const resource = 'https://relay.example.test/v1';
const token = 'relay_wat_' + 'a'.repeat(43);

it('attributes workload DMs to the bound agent and checks the authority on each send', async () => {
  let result: Record<string, unknown> = { active: false };
  const fetchAuthority = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(result));
  const admit = vi.fn(async () => null as { status: 429; code: string; message: string } | null);
  const app = makeNodeStack({ workloadWriteAdmission: admit, workloadIntrospector: createWorkloadIntrospector({
    controlOrigin: 'https://control.example.test', resource,
    introspectSecret: 'fixture-introspection-secret-0000', fetch: fetchAuthority,
  }) });
  const ws = await createWorkspace(app.app, 'workload');
  const outside = await createWorkspace(app.app, 'outside');
  const sender = await registerAgent(app.app, ws.workspaceKey, 'sender');
  const recipient = await registerAgent(app.app, ws.workspaceKey, 'recipient');
  const foreignSender = await registerAgent(app.app, outside.workspaceKey, 'sender');
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const send = (authorization = headers.authorization, idempotencyKey?: string) => app.app.request('/v1/dm', {
    method: 'POST',
    headers: { ...headers, authorization, ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}) },
    body: JSON.stringify({ to: recipient.name, text: 'verified sender', data: { workload_sender: { subject: 'caller supplied' } } }),
  });
  const active = {
    active: true, principal_type: 'relay_workload', iss: 'https://control.example.test/workload-issuers/fixture',
    sub: 'fixture-workload', relaycast_workspace: ws.workspaceId, relaycast_agent: sender.agentId,
    owner_id: 'fixture-owner', workspace: 'fixture-control-workspace', spawn_id: 'fixture-spawn',
    scopes: ['relay:message:send'], aud: resource, exp: Math.floor(Date.now() / 1000) + 60,
  };
  expect((await send()).status).toBe(401);
  result = { ...active, scopes: ['relay:agent:read'] };
  expect((await send()).status).toBe(403);
  result = { ...active, relaycast_agent: foreignSender.agentId };
  expect((await send()).status).toBe(401);
  result = { ...active, aud: 'https://other.example.test/v1' };
  expect((await send()).status).toBe(503);
  result = active;
  const guarded = await app.app.request('/v1/dm/guarded', {
    method: 'POST',
    headers: { ...headers, 'idempotency-key': 'guarded' },
    body: JSON.stringify({ to: recipient.name, expected_recipient_id: recipient.agentId, text: 'guarded' }),
  });
  expect(guarded.status).toBe(401);
  expect(admit).not.toHaveBeenCalled();
  admit.mockResolvedValueOnce({ status: 429, code: 'workspace_busy', message: 'Workspace write capacity is busy' });
  const denied = await send();
  expect(denied.status).toBe(429);
  expect(await denied.json()).toMatchObject({ error: { code: 'workspace_busy' } });
  expect(admit).toHaveBeenCalledWith(expect.objectContaining({ id: ws.workspaceId }), expect.objectContaining({ id: sender.agentId }));
  expect(await app.runtime.deps.db.select().from(messages)).toHaveLength(0);

  admit.mockRejectedValueOnce(new Error('admission provider unavailable'));
  const unavailable = await send();
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toMatchObject({ error: { code: 'auth_unavailable' } });
  expect(await app.runtime.deps.db.select().from(messages)).toHaveLength(0);

  const accepted = await send();
  expect(accepted.status).toBe(201);
  const { data } = await accepted.json() as { data: { id: string } };
  const [written] = await app.runtime.deps.db.select().from(messages).where(eq(messages.id, data.id));
  expect(written?.agentId).toBe(sender.agentId);
  expect(written?.workspaceId).toBe(ws.workspaceId);
  const evidence = { issuer: active.iss, subject: active.sub };
  expect(written?.workloadSender).toEqual(evidence);
  expect(data).not.toHaveProperty('workload_sender');
  const db = app.runtime.deps.db;
  await expect(db.update(messages).set({ workloadSender: null }).where(eq(messages.id, data.id))).rejects.toThrow();

  const channel = await app.app.request('/v1/channels/general/messages', {
    method: 'POST', headers, body: JSON.stringify({ text: 'verified channel sender' }),
  });
  expect(channel.status).toBe(201);
  const { data: channelData } = await channel.json() as { data: { id: string } };
  const [posted] = await db.select().from(messages).where(eq(messages.id, channelData.id));
  expect(posted?.workloadSender).toEqual(evidence);

  const legacy = await send(`Bearer ${sender.token}`, 'legacy-send');
  expect(legacy.status).toBe(201);
  const { data: legacyData } = await legacy.json() as { data: { id: string } };
  const replay = await send(headers.authorization, 'legacy-send');
  expect(replay.status).toBe(201);
  const { data: replayData } = await replay.json() as { data: { id: string } };
  expect(replayData.id).toBe(legacyData.id);
  const [legacyMessage] = await db.select().from(messages).where(eq(messages.id, legacyData.id));
  expect(legacyMessage?.workloadSender).toBeNull();
  await expect(db.update(messages).set({ workloadSender: evidence }).where(eq(messages.id, legacyData.id))).rejects.toThrow();
  expect(fetchAuthority.mock.calls.every(([url, init]) =>
    String(url) === 'https://control.example.test/internal/v1/auth/introspect' &&
    init?.redirect === 'error' && init?.body === JSON.stringify({ token, aud: resource }))).toBe(true);
  expect((await app.app.request('/v1/dm/conversations', { headers })).status).toBe(401);

  // A workload sends as its bound agent and cannot bypass that agent's messaging policy.
  await putMessagingPolicy(db, ws.workspaceId, {
    generation: 1, mode: 'enforce', defaultScope: 'everyone', guestGrants: [],
    people: [
      { personId: 'a', scope: 'everyone', allow: [], teams: [], admin: false, guest: false },
      { personId: 'b', scope: 'only', allow: [], teams: [], admin: false, guest: false },
    ],
    agents: [{ agentId: sender.agentId, personId: 'a' }, { agentId: recipient.agentId, personId: 'b' }],
  });
  expect((await send()).status).toBe(404);
  expect(await db.select().from(messages)).toHaveLength(3);

  const released = await app.app.request(`/v1/agents/${sender.name}`, {
    method: 'DELETE', headers: { authorization: `Bearer ${ws.workspaceKey}` },
  });
  expect(released.ok).toBe(true);
  const replacement = await registerAgent(app.app, ws.workspaceKey, sender.name);
  expect(replacement.agentId).not.toBe(sender.agentId);
  expect((await send()).status).toBe(401);
  expect(await db.select().from(messages).where(eq(messages.agentId, replacement.agentId))).toHaveLength(0);
  result = { active: false };
  expect((await send()).status).toBe(401);
});
