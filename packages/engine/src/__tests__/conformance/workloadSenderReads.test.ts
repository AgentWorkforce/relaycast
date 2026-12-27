import { expect, it } from 'vitest';
import { createWorkspace, makeNodeStack, registerAgent } from './harness.js';

const includeWorkload = '?include_workload_sender=true';
const workloadToken = 'relay_wat_' + 'a'.repeat(43);
const issuer = 'https://control.example.test/workload-issuers/fixture';

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

async function readData<T>(response: Response | Promise<Response>, status = 200): Promise<T> {
  const resolved = await response;
  expect(resolved.status).toBe(status);
  return (await resolved.json() as { data: T }).data;
}

it('reads the originally admitted workload on a retried DM and omits it for legacy sends', async () => {
  const original = { issuer, subject: 'first-workload' };
  let subject = original.subject;
  let workspaceId = '';
  let agentId = '';
  const { app } = makeNodeStack({
    workloadIntrospector: async () => ({
      workspaceId, agentId, scopes: ['relay:message:send'], expiresAt: Math.floor(Date.now() / 1000) + 60,
      sender: { issuer, subject, ownerId: 'owner', controlWorkspaceId: 'workspace', spawnId: 'spawn' },
    }),
  });
  const ws = await createWorkspace(app, 'workload');
  workspaceId = ws.workspaceId;
  const sender = await registerAgent(app, ws.workspaceKey, 'sender');
  agentId = sender.agentId;
  const recipient = await registerAgent(app, ws.workspaceKey, 'recipient');
  const outsider = await registerAgent(app, ws.workspaceKey, 'outsider');
  const send = (token: string, key: string) => app.request('/v1/dm', {
    method: 'POST',
    headers: { ...auth(token), 'idempotency-key': key },
    body: JSON.stringify({ to: recipient.name, text: 'hello', data: { workload_sender: { issuer, subject: 'caller-supplied' } } }),
  });
  type Message = { id: string; conversation_id: string; workload_sender?: unknown };
  const sent = await readData<Message>(send(workloadToken, 'workload'), 201);
  subject = 'successor-workload';
  const retried = await readData<Message>(send(workloadToken, 'workload'), 201);
  expect(retried.id).toBe(sent.id);
  expect(retried).not.toHaveProperty('workload_sender');
  const legacy = await readData<Message>(send(sender.token, 'legacy'), 201);
  const recipientHeaders = auth(recipient.token);
  const proof = `/v1/deliveries/by-message/${sent.id}`;
  const history = `/v1/dm/${sent.conversation_id}/messages`;
  const pending = await readData<{ sender_agent_id: string; workload_sender: unknown }>(
    app.request(proof + includeWorkload, { headers: recipientHeaders }),
  );
  expect(pending).toMatchObject({ sender_agent_id: sender.agentId });
  expect(pending.workload_sender).toEqual(original);
  expect(await readData(app.request(proof, { headers: recipientHeaders }))).not.toHaveProperty('workload_sender');
  expect((await app.request(proof + includeWorkload, { headers: auth(outsider.token) })).status).toBe(404);
  expect((await app.request(history + includeWorkload, { headers: auth(outsider.token) })).status).toBe(403);

  type Delivery = { id: string; message: Message };
  const queue = await readData<Delivery[]>(app.request('/v1/deliveries' + includeWorkload, { headers: recipientHeaders }));
  const item = queue.find(({ message }) => message.id === sent.id);
  expect(item?.message.workload_sender).toEqual(original);
  const legacyItem = queue.find(({ message }) => message.id === legacy.id);
  expect(legacyItem).toBeDefined();
  expect(legacyItem?.message).not.toHaveProperty('workload_sender');
  expect((await app.request(`/v1/deliveries/${item!.id}/ack`, { method: 'POST', headers: recipientHeaders })).status).toBe(200);
  expect((await app.request(proof + includeWorkload, { headers: recipientHeaders })).status).toBe(404);

  const rows = await readData<Message[]>(app.request(history + includeWorkload, { headers: recipientHeaders }));
  expect(rows.find(({ id }) => id === sent.id)?.workload_sender).toEqual(original);
  const legacyRow = rows.find(({ id }) => id === legacy.id);
  expect(legacyRow).toBeDefined();
  expect(legacyRow).not.toHaveProperty('workload_sender');
  const defaultRows = await readData<Message[]>(app.request(history, { headers: recipientHeaders }));
  expect(defaultRows.find(({ id }) => id === sent.id)).not.toHaveProperty('workload_sender');

  const channel = '/v1/channels/general/messages';
  const posted = await readData<Message>(app.request(channel, {
    method: 'POST', headers: auth(workloadToken), body: JSON.stringify({ text: 'channel hello' }),
  }), 201);
  const channelRows = await readData<Message[]>(app.request(channel + includeWorkload, { headers: recipientHeaders }));
  expect(channelRows.find(({ id }) => id === posted.id)?.workload_sender).toEqual({ issuer, subject });
  const observer = await readData<{ token: string }>(app.request('/v1/observer-tokens', {
    method: 'POST', headers: auth(ws.workspaceKey),
    body: JSON.stringify({ name: 'limited-reader', scopes: ['messages:read'], filters: { agent_ids: [recipient.agentId] } }),
  }), 201);
  const filtered = await readData<Message[]>(app.request(channel + includeWorkload, { headers: auth(observer.token) }));
  expect(filtered.map(row => row.id)).not.toContain(posted.id);
  const defaultChannelRows = await readData<Message[]>(app.request(channel, { headers: recipientHeaders }));
  expect(defaultChannelRows.find(({ id }) => id === posted.id)).not.toHaveProperty('workload_sender');
});
