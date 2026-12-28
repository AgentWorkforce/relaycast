import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { noticeSendersFromEnv } from '../../config/noticeEnv.js';
import { agents, messageLogs, pendingEvents, workspaceEvents } from '../../db/tables.js';
import { createEngine } from '../../engine.js';
import { PRIVATE_NOTICE_AGENT_NAME } from '../../engine/messageMetadata.js';
import { createWorkspace, makeNodeStack, registerAgent, type TestStack } from './harness.js';

const secret = 'pns_live_' + 'x'.repeat(43);
const next = 'pns_live_' + 'y'.repeat(43);
const other = 'pns_live_' + 'z'.repeat(43);
const admin = 'test-admin-can-never-send-private-notices';

describe('private workspace notices', () => {
  let stack: TestStack;
  let app: TestStack['app'];
  let workspaceId: string;
  let workspaceKey: string;
  let target: Awaited<ReturnType<typeof registerAgent>>;
  let input: { recipient_agent_id: string; text: string };
  beforeEach(async () => {
    stack = makeNodeStack({ internalSecret: admin });
    ({ workspaceId, workspaceKey } = await createWorkspace(stack.app, 'private-notices'));
    target = await registerAgent(stack.app, workspaceKey, 'inbox');
    input = { recipient_agent_id: target.agentId, text: 'A document was shared.' };
    app = createEngine({ ...stack.runtime.deps, config: {
      ...stack.runtime.deps.config,
      noticeSenders: [
        { workspaceId, producerId: 'docs', secret },
        { workspaceId, producerId: 'docs', secret: next },
        { workspaceId, producerId: 'tasks', secret: other },
      ],
    } });
  });
  afterEach(() => stack.close());

  function send(body: unknown = input, token = secret, key = 'doc:42', id = workspaceId, host = app) {
    return host.request('/internal/workspaces/' + id + '/notices', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'idempotency-key': key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('offers no admin or workspace-key fallback and prevents cross-workspace targeting', async () => {
    const second = await createWorkspace(stack.app, 'second');
    const foreign = await registerAgent(stack.app, second.workspaceKey, 'inbox');
    expect((await send(input, secret, 'a', workspaceId, stack.app)).status).toBe(404);
    for (const token of [admin, workspaceKey, target.token, '']) {
      expect((await send(input, token)).status).toBe(401);
    }
    expect((await send(input, secret, 'a', second.workspaceId)).status).toBe(404);
    expect((await send({ ...input, recipient_agent_id: foreign.agentId })).status).toBe(404);
    const cap = (token: string) => app.request('/internal/capabilities', { headers: { authorization: 'Bearer ' + token } });
    expect((await cap(secret)).status).toBe(401);
    expect((await (await cap(admin)).json()).data.private_notices).toEqual({ version: 1 });
  });

  it('rejects unbounded, spoofed or malformed input and reserved registrations', async () => {
    for (const body of [{ text: ' ' }, { text: 'x'.repeat(2049) }, { text: 'a\0b' }, { action: 'read' },
      { recipient_agent_id: '@inbox' }, { sender: 'admin' }, { metadata: {} }, { reply_required: true }]) {
      expect((await send({ ...input, ...body })).status).toBe(400);
    }
    expect((await send({ text: 'x'.repeat(16_384) })).status).toBe(413);
    expect((await send(input, secret, '')).status).toBe(400);
    const register = await app.request('/v1/agents', {
      method: 'POST', headers: { authorization: 'Bearer ' + workspaceKey, 'content-type': 'application/json' },
      body: JSON.stringify({ name: PRIVATE_NOTICE_AGENT_NAME.toUpperCase() }),
    });
    expect(register.status).toBe(400);
    expect((await register.json()).error.code).toBe('invalid_agent_name');
  });

  it('never adopts a pre-reservation agent with matching system metadata', async () => {
    const historical = await registerAgent(app, workspaceKey, 'historical');
    const db = stack.runtime.deps.db;
    await db.update(agents).set({
      name: PRIVATE_NOTICE_AGENT_NAME, canonicalName: PRIVATE_NOTICE_AGENT_NAME,
      type: 'system', metadata: { system: true, purpose: 'private_notice' },
    }).where(eq(agents.id, historical.agentId));
    const [before] = await db.select().from(agents).where(eq(agents.id, historical.agentId));
    const result = await send();
    expect(result.status).toBe(503);
    expect((await result.json()).error.code).toBe('private_notice_unavailable');
    expect(await db.select().from(agents).where(eq(agents.id, historical.agentId))).toEqual([before]);
  });

  it('replays the same private receipt across rename, retries and key rotation only within a producer', async () => {
    const db = stack.runtime.deps.db;
    await db.update(agents).set({ name: 'moved', canonicalName: 'moved' }).where(eq(agents.id, target.agentId));
    const replacement = await registerAgent(app, workspaceKey, 'inbox');
    await stack.settle();
    const events = async () => (await db.select().from(workspaceEvents)
      .where(eq(workspaceEvents.workspaceId, workspaceId))).filter(event => event.type !== 'agent.status.active');
    const before = await events();
    const results = await Promise.all([send(), send()]);
    for (const result of results) expect(result.status).toBe(201);
    const receipt = await results[0].json();
    expect(await results[1].json()).toEqual(receipt);
    const replay = await send(input, next);
    expect(replay.headers.get('Idempotency-Replayed')).toBe('true');
    expect(await replay.json()).toEqual(receipt);
    expect((await send({ ...input, text: 'changed' })).status).toBe(409);
    expect((await send({ ...input, recipient_agent_id: replacement.agentId })).status).toBe(409);
    const deliveries = async (token: string) => (await (await app.request('/v1/deliveries', {
      headers: { authorization: 'Bearer ' + token },
    })).json()).data;
    const inbox = await deliveries(target.token);
    expect(inbox).toHaveLength(1);
    expect(JSON.stringify(inbox)).toContain(input.text);
    expect(await deliveries(replacement.token)).toEqual([]);
    expect((await app.request('/v1/deliveries/' + receipt.data.delivery_id + '/ack', {
      method: 'POST', headers: { authorization: 'Bearer ' + target.token },
    })).status).toBe(200);
    await stack.settle();
    expect(await events()).toEqual(before);
    expect(await db.select().from(messageLogs).where(eq(messageLogs.messageId, receipt.data.message_id))).toEqual([]);
    expect(JSON.stringify(await db.select().from(pendingEvents)
      .where(eq(pendingEvents.workspaceId, workspaceId)))).not.toContain(receipt.data.message_id);
    expect((await (await send(input, other)).json()).data.message_id).not.toBe(receipt.data.message_id);
  });

  it('throttles an authorized producer without requiring the admin API', async () => {
    const limited = createEngine({
      ...stack.runtime.deps,
      config: { noticeSenders: [{ workspaceId, producerId: 'docs', secret }] },
      rateLimiter: { check: async ({ bucketKey, limit }) => {
        expect(bucketKey).toContain('private-notice:' + workspaceId + ':docs:');
        expect(limit).toBe(600);
        return { allowed: false, count: limit, remaining: 0 };
      } },
    });
    const result = await send(input, secret, 'doc:42', workspaceId, limited);
    expect(result.status).toBe(429);
    expect(result.headers.get('Retry-After')).toBeTruthy();
  });

  it('rejects duplicate or reused credentials without printing them', () => {
    const row = { workspace_id: workspaceId, producer_id: 'docs', secret };
    expect(noticeSendersFromEnv({})).toBeUndefined();
    expect(noticeSendersFromEnv({ RELAYCAST_NOTICE_SENDERS: JSON.stringify([row]) }))
      .toEqual([{ workspaceId, producerId: 'docs', secret }]);
    for (const rows of [[row, { ...row, workspace_id: 'second' }], [{ ...row, secret: 'weak' }]]) {
      expect(() => noticeSendersFromEnv({ RELAYCAST_NOTICE_SENDERS: JSON.stringify(rows) }))
        .toThrow(/^Invalid RELAYCAST_NOTICE_SENDERS\. Check workspace_id, producer_id and dedicated secret\.$/);
    }
    expect(() => noticeSendersFromEnv({ RELAYCAST_INTERNAL_SECRET: secret, RELAYCAST_NOTICE_SENDERS: JSON.stringify([row]) }))
      .toThrow('Invalid RELAYCAST_NOTICE_SENDERS');
  });
});
