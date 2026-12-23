import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireTransactionCapability } from '../../ports/database.js';
import { eventSubscriptions, pendingEvents, webhookDeliveries } from '../../db/tables.js';
import { deliverEvent, replayWebhookDelivery, signPayload } from '../../engine/eventDelivery.js';
import { listActiveSubscriptionMatchers } from '../../engine/eventSubscription.js';
import { enqueueEvent } from '../../engine/eventQueue.js';
import { verifyStandardWebhook } from '../../lib/standardWebhook.js';
import { createWorkspace, makeNodeStack, registerAgent, type TestStack } from './harness.js';

describe('subscription payload modes', () => {
  let stack: TestStack;
  let key: string;
  let workspaceId: string;
  beforeEach(async () => {
    stack = makeNodeStack({ subscriptionSignalsEnabled: true });
    ({ workspaceKey: key, workspaceId } = await createWorkspace(stack.app, 'signals'));
  });
  afterEach(() => stack.close());

  const request = (method: string, path = '', body?: unknown, token = key) =>
    stack.app.request('/v1/subscriptions' + path, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const base = { events: ['*'], url: 'https://example.com/wake' };
  async function create(fields: Record<string, unknown>, token = key) {
    const res = await request('POST', fields.payload_mode === 'signal' ? '/signal' : '', { ...base, ...fields }, token);
    expect(res.status).toBe(201);
    return (await res.json() as { data: { id: string; payload_mode: string } }).data;
  }
  const payload = {
    text: 'sensitive', channel_name: 'private', sender: 'alice', metadata: { sensitive: true },
    recipients: [
      { agent_id: 'agent-1', agent_name: 'one', seq: 9 },
      { agent_id: 'agent-2', agent_name: 'two', seq: 42 },
    ],
  };
  const record = (statuses: number[] = []) => {
    const posts: { url: string; headers: Headers; body: string }[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      posts.push({ url: String(input), body: String(init?.body), headers: new Headers(init?.headers) });
      return new Response(null, { status: statuses.shift() ?? 202 });
    };
    return { posts, fetch };
  };

  async function expectDisabled(response: Response) {
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'subscription_signals_disabled' } });
  }

  it('defaults to full only and refuses signal writes even when a different server advertised support', async () => {
    delete stack.runtime.deps.config!.subscriptionSignalsEnabled;
    expect(await (await request('GET', '/capabilities')).json()).toEqual({
      ok: true, data: { payload_modes: ['full'] },
    });
    const signal = { payload_mode: 'signal' };
    await expectDisabled(await request('POST', '/signal', { ...base, ...signal }));
    const full = await create({ url: 'https://example.com/full' });
    const path = '/' + full.id;
    await expectDisabled(await request('PATCH', path + '/signal', { ...signal, url: base.url }));
    expect((await request('PATCH', path, { is_active: false })).status).toBe(200);
    expect((await request('PATCH', path, { is_active: true })).status).toBe(200);
    expect(await (await request('GET')).json()).toMatchObject({ data: [
      { id: full.id, payload_mode: 'full', url: 'https://example.com/full', is_active: true },
    ] });
    const { fetch, posts } = record();
    await deliverEvent(stack.runtime.deps.db, workspaceId, 'dm.received', payload, { fetch });
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0]!.body).data).toEqual(payload);
  });

  it('keeps new and converted signals out of legacy worker queries, including after reactivation', async () => {
    const db = stack.runtime.deps.db;
    const fresh = await create({ payload_mode: 'signal' });
    const full = await create({});
    const legacyActive = () => db.select({ id: eventSubscriptions.id }).from(eventSubscriptions)
      .where(and(eq(eventSubscriptions.workspaceId, workspaceId), eq(eventSubscriptions.isActive, true)));
    expect(await legacyActive()).toEqual([{ id: full.id }]);
    const path = '/' + full.id;
    await request('PATCH', path, { is_active: false });
    const converted = await request('PATCH', path + '/signal', { payload_mode: 'signal' });
    expect(await converted.json()).toMatchObject({ data: { is_active: false, payload_mode: 'signal' } });
    expect((await request('PATCH', path, { is_active: true })).status).toBe(200);
    expect(await listActiveSubscriptionMatchers(db, workspaceId, true)).toHaveLength(2);
    expect(await legacyActive()).toEqual([]);
    // A legacy API's PATCH only writes is_active. The DB must reject that write.
    await expect(async () => {
      await db.update(eventSubscriptions).set({ isActive: true }).where(eq(eventSubscriptions.id, fresh.id));
    }).rejects.toThrow();
    expect(await legacyActive()).toEqual([]);
  });

  it('blocks dispatch, reactivation, retargeting and replay during rollback while allowing pause and removal', async () => {
    const db = stack.runtime.deps.db;
    const signal = await create({ payload_mode: 'signal' });
    const path = '/' + signal.id;
    const eventId = 'evt_rollback';
    await db.insert(pendingEvents).values({ id: eventId, workspaceId, eventType: 'dm.received', payload });
    const { fetch, posts } = record([503]);
    const now = new Date();
    await expect(deliverEvent(db, workspaceId, 'dm.received', payload, {
      fetch, eventId, now, subscriptionSignalsEnabled: true,
    })).rejects.toMatchObject({ code: 'event_delivery_retryable_failure' });
    stack.runtime.deps.config!.subscriptionSignalsEnabled = false;
    expect(await listActiveSubscriptionMatchers(db, workspaceId)).toEqual([]);
    await deliverEvent(db, workspaceId, 'dm.received', payload, { fetch });
    const retry = await deliverEvent(db, workspaceId, 'dm.received', payload, {
      fetch, eventId, now: new Date(now.getTime() + 31_000),
    });
    expect(retry.failed).toBe(1);
    expect(posts).toHaveLength(1);
    const id = posts[0]!.headers.get('webhook-id')!;
    await expectDisabled(await request('POST', path + '/deliveries/' + id + '/replay'));
    const [delivery] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id));
    expect(delivery).toMatchObject({ status: 'failed', attempts: 1 });
    expect((await request('PATCH', path, { is_active: false })).status).toBe(200);
    for (const body of [{ is_active: true }, { url: 'https://example.com/other' }, { payload_mode: 'full' }]) {
      await expectDisabled(await request('PATCH', path, body));
    }
    await expectDisabled(await request('PATCH', path + '/signal', { payload_mode: 'signal', is_active: true }));
    expect(await (await request('GET', path)).json()).toMatchObject({
      data: { is_active: false, payload_mode: 'signal', url: base.url },
    });
    expect((await request('DELETE', path)).status).toBe(204);
  });

  it('checks the live Node gate when polling pending events after rollback and re-enablement', async () => {
    const { fetch, posts } = record();
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(fetch);
    try {
      await create({ payload_mode: 'signal' });
      await create({ url: 'https://example.com/full' });
      await stack.settle();
      const { deps, webhookQueue } = stack.runtime;
      for (const enabled of [false, true]) {
        posts.length = 0;
        await enqueueEvent(deps.db, workspaceId, 'dm.received', payload);
        deps.config!.subscriptionSignalsEnabled = enabled;
        await webhookQueue.poll();
        expect(posts.filter(post => post.url === base.url).map(post => JSON.parse(post.body)))
          .toEqual(enabled ? [{ type: 'event.available' }] : []);
        expect(posts.filter(post => post.url.endsWith('/full'))).toHaveLength(1);
      }
    } finally { spy.mockRestore(); }
  });

  it('advertises support, preserves full by default, and never promotes queued signals to full', async () => {
    expect(await (await request('GET', '/capabilities')).json()).toEqual({
      ok: true, data: { payload_modes: ['full', 'signal'] },
    });
    const sub = await create({});
    expect(sub.payload_mode).toBe('full');
    const path = '/' + sub.id;
    for (const bad of [{ payload_mode: null }, { payload_mode: 'summary' }, { payloadMode: 'signal' }, { paylod_mode: 'signal' }]) {
      expect((await request('POST', '', { ...base, ...bad })).status).toBe(400);
      expect((await request('PATCH', path, bad)).status).toBe(400);
    }
    const signal = { payload_mode: 'signal' };
    expect((await request('POST', '', { ...base, ...signal })).status).toBe(400);
    expect((await request('POST', '/signal', base)).status).toBe(400);
    expect((await request('PATCH', path, { ...signal, is_active: false })).status).toBe(400);
    expect((await request('PATCH', path + '/signal', { payload_mode: 'full' })).status).toBe(400);
    expect(await (await request('GET', path)).json()).toMatchObject({ data: { payload_mode: 'full', is_active: true } });
    expect((await request('PATCH', path + '/signal', signal)).status).toBe(200);
    expect((await request('PATCH', path, { payload_mode: 'full' })).status).toBe(409);
    await request('PATCH', path, { is_active: false });
    expect(await (await request('GET', path)).json()).toMatchObject({ data: { payload_mode: 'signal', is_active: false } });
    expect(await (await request('GET')).json()).toMatchObject({ data: [{ payload_mode: 'signal' }] });
  });

  it('filters before projection, signs the exact wire bytes and keeps independent full and signal targets', async () => {
    await create({ url: 'https://example.com/full' });
    await create({ payload_mode: 'signal', filter: { recipients: ['agent-2'], channel: 'private' },
      secret: 'sign-me', headers: { 'x-relay-event': 'spoofed', 'x-custom': 'kept' } });
    await create({ payload_mode: 'signal', filter: { recipients: ['agent-1'], channel: 'other' } });
    await create({ payload_mode: 'signal', url: 'https://example.com/generic' });
    const { fetch, posts } = record();
    await deliverEvent(stack.runtime.deps.db, workspaceId, 'dm.received', payload, { fetch, subscriptionSignalsEnabled: true });
    expect(posts).toHaveLength(3);
    const post = (path: string) => posts.find(p => p.url.endsWith(path))!;
    expect(JSON.parse(post('/full').body)).toMatchObject({ type: 'dm.received', workspace_id: workspaceId, data: payload });
    const wake = post('/wake');
    expect(JSON.parse(wake.body)).toEqual({ type: 'inbox.changed', sequence: 42 });
    expect(wake.headers.get('x-relay-event')).toBe('inbox.changed');
    expect(wake.headers.get('x-custom')).toBe('kept');
    expect(wake.headers.get('x-relay-signature')).toBe('sha256=' + await signPayload(wake.body, 'sign-me'));
    expect(JSON.parse(post('/generic').body)).toEqual({ type: 'event.available' });
    expect(post('/generic').headers.get('x-relay-event')).toBe('event.available');
  });

  it('does not invent a cursor for names, multiple inboxes, missing sequences or truncated matches', async () => {
    for (const recipients of [['one'], ['agent-1', 'agent-2'], ['absent'], ['no-seq']]) {
      await create({ payload_mode: 'signal', filter: { recipients } });
    }
    const { fetch, posts } = record();
    await deliverEvent(stack.runtime.deps.db, workspaceId, 'message.created', {
      recipients: [...payload.recipients, { agent_id: 'no-seq' }], recipients_truncated: true,
    }, { fetch, subscriptionSignalsEnabled: true });
    expect(posts).toHaveLength(3);
    for (const post of posts) expect(JSON.parse(post.body)).toEqual({ type: 'inbox.changed' });
  });

  it('pins agent-created signals to the authenticated ID for management, matching and replay', async () => {
    const a = await registerAgent(stack.app, key, 'one');
    const b = await registerAgent(stack.app, key, 'two');
    const signal = { ...base, payload_mode: 'signal' };
    for (const recipients of [undefined, ['one'], [b.agentId], [a.agentId, b.agentId]]) {
      expect((await request('POST', '/signal', { ...signal, filter: { recipients } }, a.token)).status).toBe(403);
    }
    const own = await create({ ...signal, filter: { recipients: [a.agentId] } }, a.token);
    const path = '/' + own.id;
    expect((await request('PATCH', path, { filter: null }, a.token)).status).toBe(403);
    expect((await request('PATCH', path, { filter: { recipients: [b.agentId] } }, key)).status).toBe(403);
    expect((await request('GET', path, undefined, a.token)).status).toBe(200);
    expect((await request('GET', path, undefined, b.token)).status).toBe(404);
    expect(await (await request('GET', '', undefined, b.token)).json()).toEqual({ ok: true, data: [] });
    expect((await request('PATCH', path, { url: base.url }, b.token)).status).toBe(404);
    expect((await request('DELETE', path, undefined, b.token)).status).toBe(404);
    const { fetch, posts } = record();
    for (const recipient of [
      { agent_id: b.agentId, agent_name: a.agentId, seq: 99 },
      { agent_id: a.agentId, agent_name: 'renamed', seq: 4 },
    ]) {
      await deliverEvent(stack.runtime.deps.db, workspaceId, 'dm.received', { recipients: [recipient] }, { fetch, subscriptionSignalsEnabled: true });
    }
    expect(posts.map(p => JSON.parse(p.body))).toEqual([{ type: 'inbox.changed', sequence: 4 }]);
  });

  it('wakes two listeners for a real DM without consuming or acknowledging the delivery', async () => {
    const alice = await registerAgent(stack.app, key, 'alice');
    const bob = await registerAgent(stack.app, key, 'bob');
    const db = stack.runtime.deps.db;
    // Drive the persisted event explicitly, without reaching a real callback.
    vi.spyOn(stack.runtime.webhookQueue, 'send').mockResolvedValue();
    for (const path of ['desktop', 'worker']) {
      await create({
        events: ['dm.received'], payload_mode: 'signal', filter: { recipients: [bob.agentId] },
        url: 'https://example.com/' + path,
      }, bob.token);
    }
    const dm = await stack.app.request('/v1/dm', {
      method: 'POST', headers: {
        authorization: 'Bearer ' + alice.token, 'content-type': 'application/json', 'Idempotency-Key': 'signal-dm',
      },
      body: JSON.stringify({ to: 'bob', text: 'private message' }),
    });
    expect(dm.status).toBe(201);
    await stack.settle();
    const { data: message } = await dm.json() as { data: { id: string } };
    const [event] = await db.select().from(pendingEvents).where(eq(pendingEvents.id, message.id));
    const { fetch, posts } = record();
    await deliverEvent(db, workspaceId, event!.eventType, event!.payload as Record<string, unknown>, {
      eventId: event!.id, fetch, subscriptionSignalsEnabled: true,
    });
    const inbox = await stack.app.request('/v1/deliveries', { headers: { authorization: 'Bearer ' + bob.token } });
    const { data } = await inbox.json() as { data: { message_id: string; seq: number }[] };
    expect(data).toHaveLength(1);
    expect(data[0]!.message_id).toBe(message.id);
    expect(posts.map(p => p.url).sort()).toEqual(['https://example.com/desktop', 'https://example.com/worker']);
    for (const post of posts) expect(JSON.parse(post.body)).toEqual({ type: 'inbox.changed', sequence: data[0]!.seq });
    expect(posts[0]!.headers.get('webhook-id')).not.toBe(posts[1]!.headers.get('webhook-id'));
  });

  it('does not reset either row if conversion revokes replay access after preflight', async () => {
    const agent = await registerAgent(stack.app, key, 'former-manager');
    const sub = await create({});
    const db = requireTransactionCapability(stack.runtime.deps.db);
    await db.insert(pendingEvents).values({
      id: 'evt', workspaceId, eventType: 'custom.event', payload: {}, status: 'completed', attempts: 3,
    });
    await db.insert(webhookDeliveries).values({
      id: 'whd', eventId: 'evt', subscriptionId: sub.id, status: 'failed', attempts: 3, lastStatus: 400,
    });
    const original = db.withTransaction.bind(db);
    const hook = vi.spyOn(db, 'withTransaction').mockImplementationOnce(async fn => {
      const converted = await request('PATCH', '/' + sub.id + '/signal', { payload_mode: 'signal' });
      expect(converted.status).toBe(200);
      return original(fn);
    });
    try {
      const result = await replayWebhookDelivery(db, workspaceId, sub.id, 'whd', agent.agentId, true);
      expect(result.kind).toBe('not_found');
      expect(hook).toHaveBeenCalled();
    } finally { hook.mockRestore(); }
    const [parent] = await db.select().from(pendingEvents).where(eq(pendingEvents.id, 'evt'));
    const [delivery] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, 'whd'));
    expect(parent).toMatchObject({ status: 'completed', attempts: 3 });
    expect(delivery).toMatchObject({ status: 'failed', attempts: 3, lastStatus: 400 });
    expect((await replayWebhookDelivery(db, workspaceId, sub.id, 'whd', undefined, true)).kind).toBe('replayed');
  });

  it('keeps the stable webhook ID and signed signal on retry and manual replay', async () => {
    const secret = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
    const sub = await create({ payload_mode: 'signal', signature_scheme: 'standard-webhooks', secret });
    const db = stack.runtime.deps.db;
    const eventId = 'evt_signal';
    const data = { text: 'x'.repeat(300_000) };
    await db.insert(pendingEvents).values({ id: eventId, workspaceId, eventType: 'custom.event', payload: data });
    const { fetch, posts } = record([503, 400, 202]);
    const deliver = (now: Date) => deliverEvent(db, workspaceId, 'custom.event', data, { fetch, eventId, now, subscriptionSignalsEnabled: true });
    const now = Date.now();
    await expect(deliver(new Date(now))).rejects.toMatchObject({ code: 'event_delivery_retryable_failure' });
    await deliver(new Date(now + 31_000));
    const id = posts[0]!.headers.get('webhook-id')!;
    expect((await replayWebhookDelivery(db, workspaceId, sub.id, id, 'other')).kind).toBe('not_found');
    expect((await replayWebhookDelivery(db, workspaceId, sub.id, id, undefined, true)).kind).toBe('replayed');
    await deliver(new Date(now + 32_000));
    expect(posts).toHaveLength(3);
    for (const { headers, body } of posts) {
      expect(headers.get('webhook-id')).toBe(id);
      expect(headers.get('x-relay-event')).toBe('event.available');
      expect(JSON.parse(body)).toEqual({ type: 'event.available' });
      expect(await verifyStandardWebhook(secret, id, headers.get('webhook-timestamp')!, body,
        headers.get('webhook-signature')!)).toBe(true);
    }
  });
});
