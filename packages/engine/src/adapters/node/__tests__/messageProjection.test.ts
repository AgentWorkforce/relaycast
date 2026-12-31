import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { createEngine } from '../../../engine.js';
import type { MessageProjection, MessageProjectionFacts } from '../../../ports/index.js';
import { attachFakeBatch, createWorkspace, makeNodeStack, registerAgent, stripTransactionCapability, type TestStack } from '../../../__tests__/conformance/harness.js';

const probe = sqliteTable('projection_probe', {
  id: text('id').primaryKey(), facts: text('facts', { mode: 'json' }).$type<MessageProjectionFacts>().notNull(),
});
const admin = 'test-control-secret-message-projection';
const producer = 'pns_live_' + 'k'.repeat(43);

describe('host-owned message projection', () => {
  let stack: TestStack;
  let app: TestStack['app'];
  let workspaceId: string;
  let workspaceKey: string;
  let sender: Awaited<ReturnType<typeof registerAgent>>;
  let bob: Awaited<ReturnType<typeof registerAgent>>;
  let fail: boolean;
  const projection: MessageProjection = {
    buildWrites(db, facts) {
      const record = () => db.insert(probe).values({ id: facts.messageId, facts });
      return fail ? [record(), record()] : [record()];
    },
  };
  beforeEach(async () => {
    fail = false;
    stack = makeNodeStack({ internalSecret: admin });
    ({ workspaceId, workspaceKey } = await createWorkspace(stack.app, 'projection'));
    sender = await registerAgent(stack.app, workspaceKey, 'sender');
    bob = await registerAgent(stack.app, workspaceKey, 'bob');
    stack.runtime.handle.sqlite.exec('CREATE TABLE projection_probe(id TEXT PRIMARY KEY, facts TEXT NOT NULL)');
    app = createEngine({ ...stack.runtime.deps, messageProjection: projection, config: {
      ...stack.runtime.deps.config, noticeSenders: [{ workspaceId, producerId: 'reports', secret: producer }],
    } });
    await stack.settle();
  });
  afterEach(() => stack.close());

  function post(path: string, body: unknown, token = sender.token, key?: string) {
    return app.request(path, { method: 'POST', headers: {
      authorization: 'Bearer ' + token, 'content-type': 'application/json', ...(key && { 'idempotency-key': key }),
    }, body: JSON.stringify(body) });
  }

  async function create(path: string, body: unknown, token = sender.token, key?: string) {
    const response = await post(path, body, token, key);
    expect(response.status).toBe(201);
    return (await response.json() as { data: Record<string, string> }).data;
  }

  const recorded = async () => (await stack.runtime.deps.db.select().from(probe)).map(row => row.facts);

  it('records content-free server facts for every conversation and thread, once on an idempotent DM replay', async () => {
    const text = 'omitted text @bob email@other @bob';
    const channel = await create('/v1/channels/general/messages', { text, data: { private: 'omit' } });
    const group = await create('/v1/dm/group', { participants: ['bob'] });
    const groupRoot = await create(`/v1/dm/${group.id}/messages`, { text });
    const direct = await create('/v1/dm', { to: 'bob', text }, sender.token, 'direct-1');
    await create('/v1/dm', { to: 'bob', text }, sender.token, 'direct-1');
    for (const root of [channel, groupRoot, direct]) await create(`/v1/messages/${root.id}/replies`, { text });
    const facts = await recorded();
    expect(facts).toHaveLength(6);
    expect(facts[0]).toEqual({ workspaceId, senderAgentId: sender.agentId, messageId: channel.id,
      channelId: channel.channel_id, kind: 'channel', mentionHandles: ['bob'] });
    expect(facts[1]).toMatchObject({ conversationId: group.id, kind: 'group', mentionHandles: [] });
    expect(facts[2]).toMatchObject({ conversationId: direct.conversation_id, kind: 'direct', mentionHandles: [] });
    for (const [index, root] of [channel, groupRoot, direct].entries()) {
      expect(facts[index + 3]).toMatchObject({ threadId: root.id, replyToMessageId: root.id, kind: facts[index].kind });
    }
    expect(JSON.stringify(facts)).not.toMatch(/omitted|private|token|credential/);
  });

  it('projects backing-channel posts as direct and group DMs with policy off', async () => {
    const text = 'hello @bob';
    const direct = await create('/v1/dm', { to: 'bob', text });
    const group = await create('/v1/dm/group', { participants: ['bob'] });
    const pairName = 'dm-' + direct.conversation_id!.replace(/^dm_/, '');
    const pair = await create('/v1/channels/' + pairName + '/messages', { text });
    const many = await create('/v1/channels/group-dm-' + group.id + '/messages', { text });
    const regular = await create('/v1/channels/general/messages', { text });
    const facts = await recorded();
    const record = (id: string) => facts.find(row => row.messageId === id);
    expect(record(pair.id)).toMatchObject({ conversationId: direct.conversation_id, kind: 'direct', mentionHandles: [] });
    expect(record(many.id)).toMatchObject({ conversationId: group.id, kind: 'group', mentionHandles: [] });
    expect(record(regular.id)).toMatchObject({ kind: 'channel', mentionHandles: ['bob'] });
    expect(record(regular.id)).not.toHaveProperty('conversationId');
  });

  it('distinguishes inbound webhooks and never projects either private notice format', async () => {
    const hook = await create('/v1/webhooks', { channel: 'general' }, workspaceKey);
    await create('/v1/hooks/' + hook.webhook_id, { text: 'look @bob', payload: { ref: 'omit' } }, hook.token);
    const base = '/internal/workspaces/' + workspaceId;
    await create(base + '/notices', { recipient_agent_id: bob.agentId, text: 'private' }, producer, 'notice-1');
    await create(base + '/owner-approval-decisions', { recipient_agent_id: bob.agentId, request_id: 'apq_12345678',
      decision: 'denied' }, admin, 'owner-approval-decision:apq_12345678');
    expect(await recorded()).toEqual([expect.objectContaining({ kind: 'webhook', mentionHandles: ['bob'] })]);
  });

  it.each(['sqlite', 'd1', 'no-atomic-writes'])('cannot commit a message without its projection (%s)', async mode => {
    const db = stack.runtime.deps.db;
    if (mode === 'd1') attachFakeBatch(stack, db);
    if (mode === 'no-atomic-writes') stripTransactionCapability(db);
    fail = mode !== 'no-atomic-writes';
    const response = mode === 'no-atomic-writes'
      ? await post('/v1/channels/general/messages', { text: 'no sequential fallback' })
      : await post('/v1/dm', { to: 'bob', text: 'rollback' }, sender.token, 'retry');
    expect(response.ok).toBe(false);
    expect(await recorded()).toEqual([]);
    for (const table of ['messages', 'deliveries', 'direct_dm_idempotency']) {
      expect(stack.runtime.handle.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
    if (mode !== 'no-atomic-writes') {
      fail = false;
      const result = await create('/v1/dm', { to: 'bob', text: 'rollback' }, sender.token, 'retry');
      expect(await recorded()).toEqual([expect.objectContaining({ messageId: result.id })]);
    }
  });
});
