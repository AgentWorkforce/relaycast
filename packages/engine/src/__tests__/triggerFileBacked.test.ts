import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine } from '../engine.js';
import { createNodeRuntime, type NodeRuntime } from '../adapters/node/index.js';
import { triggerBufferEvents } from '../db/tables.js';
import {
  createTrigger, fireMessageTriggers, sweepDueTriggerBuffers, TRIGGER_BATCH_MAX_AGE_MS,
  type TriggerActionInput, type TriggerMessageInput,
} from '../engine/trigger.js';
import { FakeSocket, createWorkspace, registerAgent } from './conformance/harness.js';

// File-backed, so a transaction runs on its own connection as it does on a
// self-hosted server. The shared in-memory connection of the conformance
// suite cannot tell a write built from the outer handle from one built from
// the transaction handle; the file-backed write gate rejects the former.
describe('message triggers on a file-backed database', () => {
  let dir: string;
  let runtime: NodeRuntime;
  let workspaceId: string;
  let caller: { agentId: string; name: string };
  let sock: FakeSocket;
  const T0 = 1_800_000_000_000;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'relaycast-trigger-file-'));
    runtime = createNodeRuntime({
      dbPath: join(dir, 'test.db'),
      baseUrl: 'http://localhost:0',
      migrate: true,
      config: { environment: 'test' },
      presence: { ttlMs: 60_000, sweepIntervalMs: 0 },
    });
    const app = createEngine(runtime.deps);
    const ws = await createWorkspace(app, 'trg-file');
    workspaceId = ws.workspaceId;
    caller = await registerAgent(app, ws.workspaceKey, 'caller');
    const res = await app.request('/v1/nodes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ node_id: 'node_a', name: 'alpha', role: 'broker', capabilities: [], max_agents: 4, tags: ['test'], version: 'v0' }),
    });
    expect(res.status).toBe(201);
    sock = new FakeSocket();
  });
  afterEach(() => {
    runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const db = () => runtime.deps.db;
  const deps = () => ({ nodeConnections: runtime.realtime });
  const message = (id: string): TriggerMessageInput => ({
    id,
    channel_id: 'chan_general',
    channel_name: 'general',
    agent_id: caller.agentId,
    agent_name: caller.name,
    text: `burst ${id}`,
    created_at: new Date(T0).toISOString(),
    thread_id: null,
  });
  const fire = (msg: TriggerMessageInput, now: number) =>
    fireMessageTriggers({ db: db(), nodeConnections: runtime.realtime, workspaceId, message: msg, now });
  const batches = (action: string) => sock
    .ofType('action.invoke')
    .filter((frame) => frame.action === action)
    .map((frame) => (frame.input as unknown as TriggerActionInput).messages.map((entry) => entry.id));

  it('fires at once, then delivers the trailing batch', async () => {
    const handle = runtime.realtime.attachNodeSocket(workspaceId, 'node_a', sock);
    await handle.handleMessage(JSON.stringify({
      v: 1, id: 'reg', type: 'node.register', name: 'alpha', node_id: 'node_a',
      provider: { name: 'py', instance_id: 'py-i1' },
      capabilities: [{ name: 'on-file', kind: 'action' }],
      max_agents: 4, tags: ['test'], version: 'v1', resume_cursor: null,
    }));
    await createTrigger(db(), workspaceId, { action_name: 'on-file' });

    expect(await fire(message('m0'), T0)).toHaveLength(1);
    await fire(message('m1'), T0 + 100);
    await fire(message('m2'), T0 + 200);
    expect((await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 5_001 })).fired).toBe(1);

    expect(batches('on-file')).toEqual([['m0'], ['m1', 'm2']]);
    expect(await db().select().from(triggerBufferEvents)).toHaveLength(0);
  });

  it('keeps, retries and finally expires a batch whose action is missing', async () => {
    await createTrigger(db(), workspaceId, { action_name: 'never-there' });
    await fire(message('m0'), T0);
    expect(await db().select().from(triggerBufferEvents)).toHaveLength(1);

    expect((await sweepDueTriggerBuffers(db(), deps(), { now: T0 + 5_001 })).failed).toBe(1);
    expect(await db().select().from(triggerBufferEvents)).toHaveLength(1);

    await sweepDueTriggerBuffers(db(), deps(), { now: T0 + TRIGGER_BATCH_MAX_AGE_MS });
    expect(await db().select().from(triggerBufferEvents)).toHaveLength(0);
  });
});
