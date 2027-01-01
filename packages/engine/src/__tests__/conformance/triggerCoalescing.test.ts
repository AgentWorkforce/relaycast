import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  makeNodeStack, createWorkspace, registerAgent, FakeSocket, injectUpdateFailure, type TestStack,
} from './harness.js';
import {
  createTrigger,
  fireMessageTriggers,
  sweepDueTriggerBuffers,
  TRIGGER_BATCH_MAX_AGE_MS,
  TRIGGER_BUFFER_MAX_EVENTS,
  type TriggerActionInput,
  type TriggerMessageInput,
} from '../../engine/trigger.js';
import { triggerBufferEvents, triggerBuffers, triggers } from '../../db/tables.js';

// A trigger used to skip any message that matched within 5 s of its last
// firing. Matching messages now wait in a durable buffer and reach the action
// as one batch, so a burst loses nothing.
describe('message triggers coalesce a burst instead of dropping it', () => {
  let stack: TestStack;
  let wsKey: string;
  let workspaceId: string;
  let caller: { agentId: string; name: string };
  let sock: FakeSocket;
  let seq = 0;
  const T0 = 1_800_000_000_000;

  beforeEach(async () => {
    stack = makeNodeStack({ ttlMs: 60_000 });
    const ws = await createWorkspace(stack.app, `trg-coalesce-${seq++}`);
    wsKey = ws.workspaceKey;
    workspaceId = ws.workspaceId;
    caller = await registerAgent(stack.app, wsKey, 'caller');
    const res = await stack.app.request('/v1/nodes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wsKey}` },
      body: JSON.stringify({ node_id: 'node_a', name: 'alpha', role: 'broker', capabilities: [], max_agents: 4, tags: ['test'], version: 'v0' }),
    });
    expect(res.status).toBe(201);
    sock = new FakeSocket();
  });
  afterEach(() => stack.close());

  const db = () => stack.runtime.deps.db;
  const deps = () => ({ nodeConnections: stack.runtime.realtime });

  /** Connect node_a's provider and register `names` as node-scoped actions. */
  async function registerActions(...names: string[]) {
    const handle = stack.runtime.realtime.attachNodeSocket(workspaceId, 'node_a', sock);
    await handle.handleMessage(JSON.stringify({
      v: 1, id: `reg-${names.join('-')}`, type: 'node.register', name: 'alpha', node_id: 'node_a',
      provider: { name: 'py', instance_id: 'py-i1' },
      capabilities: names.map((name) => ({ name, kind: 'action' })),
      max_agents: 4, tags: ['test'], version: 'v1', resume_cursor: null,
    }));
  }

  function message(id: string, overrides: Partial<TriggerMessageInput> = {}): TriggerMessageInput {
    return {
      id,
      channel_id: 'chan_general',
      channel_name: 'general',
      agent_id: caller.agentId,
      agent_name: caller.name,
      text: `burst ${id}`,
      created_at: new Date(T0).toISOString(),
      thread_id: 'msg_root',
      ...overrides,
    };
  }

  const fire = (msg: TriggerMessageInput, now: number) =>
    fireMessageTriggers({ db: db(), nodeConnections: stack.runtime.realtime, workspaceId, message: msg, now });

  const invocations = (action: string) => sock
    .ofType('action.invoke')
    .filter((frame) => frame.action === action)
    .map((frame) => frame.input as unknown as TriggerActionInput);

  const ids = (input: TriggerActionInput) => input.messages.map((m) => m.id);

  it('delivers every message of a burst: one at once, the rest as one trailing batch', async () => {
    await registerActions('on-burst');
    await createTrigger(db(), workspaceId, { channel: 'general', action_name: 'on-burst' });

    const fired: string[][] = [];
    for (let i = 0; i < 5; i += 1) fired.push(await fire(message(`m${i}`), T0 + i * 200));

    // The idle trigger fires on the first message, exactly as before.
    expect(fired.map((f) => f.length)).toEqual([1, 0, 0, 0, 0]);
    expect(invocations('on-burst')).toHaveLength(1);

    // Still inside the window: nothing more yet.
    expect((await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 4_000 })).fired).toBe(0);
    // Window over: the four that used to be dropped arrive together.
    const report = await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 5_001 });
    expect(report).toMatchObject({ fired: 1, failed: 0, nextDueAt: null });

    const [first, trailing] = invocations('on-burst');
    expect(invocations('on-burst')).toHaveLength(2);
    expect(ids(first)).toEqual(['m0']);
    expect(ids(trailing)).toEqual(['m1', 'm2', 'm3', 'm4']);
    // `message` is the newest of the batch and keeps its single-message shape.
    expect(trailing.message).toEqual(trailing.messages[3]);
    expect(trailing.batch).toEqual({
      key: `chan_general:msg_root|agent:${caller.agentId}`,
      count: 4,
      first_message_id: 'm1',
      last_message_id: 'm4',
      first_at: message('m1').created_at,
      last_at: message('m4').created_at,
      overflow_count: 0,
    });
    expect(await db().select().from(triggerBufferEvents)).toHaveLength(0);
  });

  it('does not hold back one thread because another thread just fired', async () => {
    await registerActions('on-any');
    await createTrigger(db(), workspaceId, { action_name: 'on-any' });

    expect(await fire(message('a1', { channel_id: 'chan_a', channel_name: 'a', thread_id: null }), T0)).toHaveLength(1);
    expect(await fire(message('b1', { channel_id: 'chan_b', channel_name: 'b', thread_id: null }), T0 + 1_000)).toHaveLength(1);
    expect(invocations('on-any').map(ids)).toEqual([['a1'], ['b1']]);
  });

  it('key_by "trigger" keeps one window for the whole trigger', async () => {
    await registerActions('on-any');
    await createTrigger(db(), workspaceId, { action_name: 'on-any', coalesce: { key_by: 'trigger' } });

    expect(await fire(message('a1', { channel_id: 'chan_a', channel_name: 'a' }), T0)).toHaveLength(1);
    expect(await fire(message('b1', { channel_id: 'chan_b', channel_name: 'b' }), T0 + 1_000)).toHaveLength(0);
    await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 5_001 });
    expect(invocations('on-any').map(ids)).toEqual([['a1'], ['b1']]);
  });

  it('keeps a batch whose action cannot be dispatched and delivers it once it can', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await createTrigger(db(), workspaceId, { channel: 'general', action_name: 'late-action' });
      expect(await fire(message('m0'), T0)).toHaveLength(0);
      expect(await fire(message('m1'), T0 + 500)).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith('[trigger] action dispatch failed', expect.objectContaining({ code: 'action_not_found' }));

      await registerActions('late-action');
      // Retried after the backoff, with both messages.
      expect((await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 1_000 })).fired).toBe(0);
      expect((await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 5_001 })).fired).toBe(1);
      expect(invocations('late-action').map(ids)).toEqual([['m0', 'm1']]);
    } finally {
      warn.mockRestore();
    }
  });

  it('flushes as soon as max_count messages are waiting', async () => {
    await registerActions('on-count');
    await createTrigger(db(), workspaceId, { action_name: 'on-count', coalesce: { max_count: 3 } });

    expect(await fire(message('m0'), T0)).toHaveLength(1);
    expect(await fire(message('m1'), T0 + 100)).toHaveLength(0);
    expect(await fire(message('m2'), T0 + 200)).toHaveLength(0);
    expect(await fire(message('m3'), T0 + 300)).toHaveLength(1);
    expect(invocations('on-count').map(ids)).toEqual([['m0'], ['m1', 'm2', 'm3']]);
  });

  it('debounce waits for quiet, and max_wait bounds a stream that never goes quiet', async () => {
    await registerActions('on-quiet');
    await createTrigger(db(), workspaceId, {
      action_name: 'on-quiet',
      coalesce: { min_interval_ms: 1_000, debounce_ms: 2_000, max_wait_ms: 6_000 },
    });

    for (const at of [0, 1_500, 3_000, 4_500]) {
      expect(await fire(message(`m${at}`), T0 + at)).toHaveLength(0);
    }
    expect((await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 5_900 })).fired).toBe(0);
    // Six seconds after the first message the batch goes out regardless.
    expect(await fire(message('m6000'), T0 + 6_000)).toHaveLength(1);
    expect(invocations('on-quiet').map(ids)).toEqual([['m0', 'm1500', 'm3000', 'm4500', 'm6000']]);
  });

  it('two flushers of one due buffer produce one invocation', async () => {
    await registerActions('on-race');
    await createTrigger(db(), workspaceId, { action_name: 'on-race' });
    await fire(message('m0'), T0);
    await fire(message('m1'), T0 + 100);

    const reports = await Promise.all([
      sweepDueTriggerBuffers(db(), deps(), { now: T0 + 5_001 }),
      sweepDueTriggerBuffers(db(), deps(), { now: T0 + 5_001 }),
    ]);
    expect(reports[0].fired + reports[1].fired).toBe(1);
    expect(invocations('on-race').map(ids)).toEqual([['m0'], ['m1']]);
  });

  it('a flusher that dies after invoking is replayed, not repeated', async () => {
    await registerActions('on-crash');
    await createTrigger(db(), workspaceId, { action_name: 'on-crash' });

    // The action is invoked, then the bookkeeping write fails: the batch stays
    // stamped and leased, as if the process died there.
    const restore = injectUpdateFailure(db(), triggers, 'simulated crash', { times: 1 });
    await expect(fire(message('m0'), T0)).rejects.toThrow('simulated crash');
    restore();
    expect(invocations('on-crash')).toHaveLength(1);
    expect(await db().select().from(triggerBufferEvents)).toHaveLength(1);

    // Lease still held: nobody else flushes yet.
    expect((await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 30_000 })).fired).toBe(0);
    // Lease expired: the same batch is replayed under the same idempotency key.
    expect((await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 60_001 })).fired).toBe(1);
    expect(invocations('on-crash')).toHaveLength(1);
    expect(await db().select().from(triggerBufferEvents)).toHaveLength(0);
  });

  it('buffers the same message once', async () => {
    await registerActions('on-dup');
    await createTrigger(db(), workspaceId, { action_name: 'on-dup' });
    await fire(message('m0'), T0);
    await fire(message('m1'), T0 + 100);
    await fire(message('m1'), T0 + 200);
    await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 5_001 });
    expect(invocations('on-dup').map(ids)).toEqual([['m0'], ['m1']]);
  });

  it('reports messages past the buffer cap as overflow instead of losing them silently', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await createTrigger(db(), workspaceId, { action_name: 'on-flood' });
      for (let i = 0; i < TRIGGER_BUFFER_MAX_EVENTS + 3; i += 1) await fire(message(`m${i}`), T0);
      expect(await db().select().from(triggerBufferEvents)).toHaveLength(TRIGGER_BUFFER_MAX_EVENTS);
      expect(warn).toHaveBeenCalledWith('[trigger] buffer full, message counted as overflow', expect.anything());

      await registerActions('on-flood');
      let now = T0 + 5_001;
      for (let pass = 0; pass < 40 && (await db().select().from(triggerBufferEvents)).length > 0; pass += 1) {
        await sweepDueTriggerBuffers(db(), deps(), { now });
        now += 5_001;
      }
      const batches = invocations('on-flood');
      expect(batches.reduce((sum, batch) => sum + batch.batch.count, 0)).toBe(TRIGGER_BUFFER_MAX_EVENTS);
      expect(batches.reduce((sum, batch) => sum + batch.batch.overflow_count, 0)).toBe(3);
      expect(batches[0].batch.overflow_count).toBe(3);
    } finally {
      warn.mockRestore();
    }
  }, 60_000);

  it('drops a batch that could not be dispatched for an hour, and says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const trigger = await createTrigger(db(), workspaceId, { action_name: 'never-there' });
      await fire(message('m0'), T0);
      await fire(message('m1'), T0 + 100);

      await fire(message('m2'), T0 + 60_000);

      // m0 and m1 have waited the full hour; m2 has not and keeps waiting.
      const report = await sweepDueTriggerBuffers(db(), deps(), { now: T0 + TRIGGER_BATCH_MAX_AGE_MS + 100 });
      expect(report).toMatchObject({ fired: 0, failed: 1 });
      expect(report.nextDueAt).not.toBeNull();
      expect(warn).toHaveBeenCalledWith('[trigger] batch dropped', expect.objectContaining({
        triggerId: trigger.id,
        code: 'trigger_batch_expired',
        dropped: 2,
        first_message_id: 'm0',
        last_message_id: 'm1',
      }));
      expect((await db().select().from(triggerBufferEvents)).map((event) => event.messageId)).toEqual(['m2']);

      // Its own hour passes: it is dropped too and the buffer goes idle.
      const last = await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 60_000 + TRIGGER_BATCH_MAX_AGE_MS });
      expect(last).toMatchObject({ fired: 0, failed: 1, nextDueAt: null });
      expect(await db().select().from(triggerBufferEvents)).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('never puts two senders in one batch, so each is checked as its own caller', async () => {
    await registerActions('on-mixed');
    await createTrigger(db(), workspaceId, { action_name: 'on-mixed', coalesce: { key_by: 'channel' } });
    const other = await registerAgent(stack.app, wsKey, 'other');
    const fromOther = { agent_id: other.agentId, agent_name: other.name };

    await fire(message('a0'), T0);
    await fire(message('b0', fromOther), T0 + 10);
    await fire(message('a1'), T0 + 20);
    await fire(message('b1', fromOther), T0 + 30);
    await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 5_100 });

    expect(invocations('on-mixed').map(ids).sort()).toEqual([['a0'], ['a1'], ['b0'], ['b1']]);
    for (const input of invocations('on-mixed')) {
      expect(new Set(input.messages.map((entry) => entry.agent_id)).size).toBe(1);
    }
  });

  it('discards what a disabled trigger was holding', async () => {
    await registerActions('on-off');
    const trigger = await createTrigger(db(), workspaceId, { action_name: 'on-off' });
    await fire(message('m0'), T0);
    await fire(message('m1'), T0 + 100);
    await db().update(triggers).set({ enabled: false }).where(eq(triggers.id, trigger.id));

    await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 5_001 });
    expect(invocations('on-off').map(ids)).toEqual([['m0']]);
    expect(await db().select().from(triggerBufferEvents)).toHaveLength(0);
  });

  it('forgets idle buffers after an hour', async () => {
    await registerActions('on-idle');
    await createTrigger(db(), workspaceId, { action_name: 'on-idle' });
    await fire(message('m0'), T0);
    expect(await db().select().from(triggerBuffers)).toHaveLength(1);
    await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 60 * 60_000 + 1 });
    expect(await db().select().from(triggerBuffers)).toHaveLength(0);
  });

  it('asks the host to wake it when a batch is due later', async () => {
    await registerActions('on-wake');
    await createTrigger(db(), workspaceId, { action_name: 'on-wake' });
    const schedule = vi.fn();
    const withWake = (msg: TriggerMessageInput, now: number) => fireMessageTriggers({
      db: db(), nodeConnections: stack.runtime.realtime, workspaceId, message: msg, now, triggerWake: { schedule },
    });

    await withWake(message('m0'), T0);
    expect(schedule).not.toHaveBeenCalled();
    await withWake(message('m1'), T0 + 100);
    expect(schedule).toHaveBeenCalledWith(workspaceId, T0 + 5_000);
  });

  it('the node runtime delivers the trailing batch on its own timer', async () => {
    await registerActions('on-timer');
    await createTrigger(db(), workspaceId, { action_name: 'on-timer', coalesce: { min_interval_ms: 1_000 } });
    const { triggerWake } = stack.runtime.deps;
    expect(triggerWake).toBeDefined();
    for (const id of ['m0', 'm1', 'm2']) {
      await fireMessageTriggers({ db: db(), nodeConnections: stack.runtime.realtime, workspaceId, message: message(id), triggerWake });
    }
    expect(invocations('on-timer').map(ids)).toEqual([['m0']]);
    await vi.waitFor(() => expect(invocations('on-timer').map(ids)).toEqual([['m0'], ['m1', 'm2']]), { timeout: 4_000, interval: 50 });
  });

  it('validates and round-trips coalesce settings over HTTP', async () => {
    const post = (body: unknown) => stack.app.request('/v1/triggers', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wsKey}` },
      body: JSON.stringify(body),
    });

    const bad = await post({ action_name: 'x', coalesce: { max_count: 1_000 } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe('invalid_coalesce');

    const good = await post({ action_name: 'x', coalesce: { key_by: 'channel', debounce_ms: 2_000 } });
    expect(good.status).toBe(201);
    const created = (await good.json()) as { data: { id: string; coalesce: unknown } };
    expect(created.data.coalesce).toEqual({ key_by: 'channel', debounce_ms: 2_000 });

    const plain = await post({ action_name: 'y' });
    expect(((await plain.json()) as { data: { coalesce: unknown } }).data.coalesce).toBeNull();
  });
});
