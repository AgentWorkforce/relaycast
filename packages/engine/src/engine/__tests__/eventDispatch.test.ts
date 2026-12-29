import { afterEach, describe, expect, it, vi } from 'vitest';
import { NODE_DELIVER_FRAME_EVENT_TYPES, type FleetRelaycastToBrokerMessage } from '@relaycast/types';
import { getSqliteDb, runMigrations, type SqliteDbHandle } from '../../adapters/node/database.js';
import {
  agentNodeBindings,
  agents,
  channelMembers,
  channels,
  nodes,
  workspaces,
} from '../../db/tables.js';
import { publishEvent, publishEventsToAgents, type EventDispatchEngine } from '../eventDispatch.js';
import {
  AGENT_CONTEXT_EVENT_QUERY_CHUNK_SIZE,
  NODE_CONTEXT_SEND_CONCURRENCY,
  agentContextBindingsQueries,
} from '../nodeContext.js';


// The workspace-log append swallows its own DB errors today, so the only way to
// exercise the dispatcher's handling of a rejected append task is to make the
// append itself reject.
const workspaceLog = vi.hoisted(() => ({ failure: null as Error | null }));

vi.mock('../workspaceEvents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspaceEvents.js')>();
  return {
    ...actual,
    appendAndPublishWorkspaceEvent: async (
      ...args: Parameters<typeof actual.appendAndPublishWorkspaceEvent>
    ) => {
      if (workspaceLog.failure) throw workspaceLog.failure;
      return actual.appendAndPublishWorkspaceEvent(...args);
    },
    appendAndPublishWorkspaceEventBatch: async (
      ...args: Parameters<typeof actual.appendAndPublishWorkspaceEventBatch>
    ) => {
      if (workspaceLog.failure) throw workspaceLog.failure;
      return actual.appendAndPublishWorkspaceEventBatch(...args);
    },
  };
});

// Records http_push context posts; `gate` lets a test hold them open.
const httpPush = vi.hoisted(() => ({
  starts: [] as string[],
  gate: null as Promise<void> | null,
}));

vi.mock('../httpPushDispatch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../httpPushDispatch.js')>();
  return {
    ...actual,
    postEphemeralEventToHttpPushNode: async (
      ...args: Parameters<typeof actual.postEphemeralEventToHttpPushNode>
    ) => {
      httpPush.starts.push('http');
      if (httpPush.gate) await httpPush.gate;
      return undefined as unknown as Awaited<ReturnType<typeof actual.postEphemeralEventToHttpPushNode>>;
    },
  };
});

const WORKSPACE_ID = 'ws_dispatch';
const CHANNEL_ID = 'ch_dispatch';
const AGENT_ID = 'ag_dispatch';
const NODE_ID = 'node_dispatch';
const SECOND_AGENT_ID = 'ag_dispatch_2';
const SECOND_NODE_ID = 'node_dispatch_2';

type ContextFrame = {
  workspaceId: string;
  nodeId: string;
  providerName: string;
  message: FleetRelaycastToBrokerMessage;
};

const handles: SqliteDbHandle[] = [];

afterEach(() => {
  workspaceLog.failure = null;
  vi.restoreAllMocks();
  for (const handle of handles.splice(0)) {
    try { handle.sqlite.close(); } catch { /* already closed */ }
  }
});

async function seedFixture() {
  const handle = getSqliteDb(':memory:');
  runMigrations(handle);
  handles.push(handle);
  const { db } = handle;

  await db.insert(workspaces).values({ id: WORKSPACE_ID, name: 'dispatch', apiKeyHash: 'hash_ws' });
  await db.insert(nodes).values({
    id: NODE_ID,
    workspaceId: WORKSPACE_ID,
    name: 'dispatch-node',
    tokenHash: 'hash_node',
    kind: 'ws',
    role: 'broker',
    deliveryAdapter: 'ws.node.v1',
    status: 'online',
  });
  await db.insert(agents).values({
    id: AGENT_ID,
    workspaceId: WORKSPACE_ID,
    name: 'dispatch-agent',
    tokenHash: 'hash_agent',
    locationType: 'via_node',
    locationNodeId: NODE_ID,
    providerName: 'default',
  });
  await db.insert(agentNodeBindings).values({
    id: 'bind_dispatch',
    workspaceId: WORKSPACE_ID,
    agentId: AGENT_ID,
    nodeId: NODE_ID,
    status: 'active',
  });
  await db.insert(channels).values({ id: CHANNEL_ID, workspaceId: WORKSPACE_ID, name: 'general' });
  await db.insert(channelMembers).values({ channelId: CHANNEL_ID, agentId: AGENT_ID });

  return db;
}

/** Add a second node hosting a second member of the same channel. */
async function seedSecondNode(db: Awaited<ReturnType<typeof seedFixture>>) {
  await db.insert(nodes).values({
    id: SECOND_NODE_ID,
    workspaceId: WORKSPACE_ID,
    name: 'dispatch-node-2',
    tokenHash: 'hash_node_2',
    kind: 'ws',
    role: 'broker',
    deliveryAdapter: 'ws.node.v1',
    status: 'online',
  });
  await db.insert(agents).values({
    id: SECOND_AGENT_ID,
    workspaceId: WORKSPACE_ID,
    name: 'dispatch-agent-2',
    tokenHash: 'hash_agent_2',
    locationType: 'via_node',
    locationNodeId: SECOND_NODE_ID,
    providerName: 'default',
  });
  await db.insert(agentNodeBindings).values({
    id: 'bind_dispatch_2',
    workspaceId: WORKSPACE_ID,
    agentId: SECOND_AGENT_ID,
    nodeId: SECOND_NODE_ID,
    status: 'active',
  });
  await db.insert(channelMembers).values({ channelId: CHANNEL_ID, agentId: SECOND_AGENT_ID });
}

/** Add a ws node in `status` hosting one extra member of the channel. */
async function seedMemberNode(
  db: Awaited<ReturnType<typeof seedFixture>>,
  suffix: string,
  status: 'online' | 'offline' | 'draining',
  kind: 'ws' | 'http_push' = 'ws',
) {
  const nodeId = `node_${suffix}`;
  const agentId = `ag_${suffix}`;
  await db.insert(nodes).values({
    id: nodeId,
    workspaceId: WORKSPACE_ID,
    name: `node-${suffix}`,
    tokenHash: `hash_node_${suffix}`,
    kind,
    role: 'broker',
    deliveryAdapter: kind === 'ws' ? 'ws.node.v1' : 'http.hmac.v1',
    status,
  });
  await db.insert(agents).values({
    id: agentId,
    workspaceId: WORKSPACE_ID,
    name: `agent-${suffix}`,
    tokenHash: `hash_agent_${suffix}`,
    locationType: 'via_node',
    locationNodeId: nodeId,
    providerName: 'default',
  });
  await db.insert(agentNodeBindings).values({
    id: `bind_${suffix}`,
    workspaceId: WORKSPACE_ID,
    agentId,
    nodeId,
    status: 'active',
  });
  await db.insert(channelMembers).values({ channelId: CHANNEL_ID, agentId });
  return { nodeId, agentId };
}

function makeEngine(overrides: {
  publish?: (args: { workspaceId: string; event: Record<string, unknown> }) => Promise<void>;
  send?: (nodeId: string) => Promise<boolean>;
} = {}) {
  const published: Array<{ workspaceId: string; event: Record<string, unknown> }> = [];
  const frames: ContextFrame[] = [];
  const engine = {
    realtime: {
      publishToWorkspaceStream: async (args: { workspaceId: string; event: Record<string, unknown> }) => {
        published.push(args);
        await overrides.publish?.(args);
      },
    },
    nodeConnections: {
      sendToProvider: async (
        workspaceId: string,
        nodeId: string,
        providerName: string,
        message: FleetRelaycastToBrokerMessage,
      ) => {
        frames.push({ workspaceId, nodeId, providerName, message });
        return overrides.send ? overrides.send(nodeId) : true;
      },
    },
    config: { environment: 'test' },
  } as unknown as EventDispatchEngine;
  return { engine, published, frames };
}

function contextUpdates(frames: ContextFrame[]) {
  return frames
    .map((frame) => frame.message)
    .filter((message) => message.type === 'context.update');
}

describe('publishEvent', () => {
  it.each([...NODE_DELIVER_FRAME_EVENT_TYPES])(
    'does not push a context.update for the deliver-frame type %s',
    async (type) => {
      const db = await seedFixture();
      const { engine, published, frames } = makeEngine();

      await publishEvent({ db, engine }, {
        workspaceId: WORKSPACE_ID,
        type,
        data: { agent_id: AGENT_ID, agent_name: 'dispatch-agent' },
        scope: { kind: 'channel', channelId: CHANNEL_ID },
      });

      expect(frames).toHaveLength(0);
      // The observer stream still sees it — only the node push is suppressed.
      expect(published).toHaveLength(1);
      expect(published[0].event.type).toBe(type);
    },
  );

  it('pushes a channel-scoped context.update for a context-frame type', async () => {
    const db = await seedFixture();
    const { engine, published, frames } = makeEngine();

    await publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'member.joined',
      data: { agent_id: AGENT_ID, agent_name: 'dispatch-agent', channel_name: 'general' },
      scope: { kind: 'channel', channelId: CHANNEL_ID },
    });

    expect(published).toHaveLength(1);
    expect(contextUpdates(frames)).toEqual([
      {
        v: 1,
        type: 'context.update',
        topic: 'channel',
        event: 'member.joined',
        channel_id: CHANNEL_ID,
        agent_ids: [AGENT_ID],
        data: { agent_id: AGENT_ID, agent_name: 'dispatch-agent', channel_name: 'general' },
      },
    ]);
  });

  it('uses the thread topic for thread events', async () => {
    const db = await seedFixture();
    const { engine, frames } = makeEngine();

    await publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'thread.updated',
      data: { thread_id: 'th_1' },
      scope: { kind: 'channel', channelId: CHANNEL_ID },
    });

    expect(contextUpdates(frames).map((message) => message.topic)).toEqual(['thread']);
  });

  it('pushes an agent-scoped context.update for delivery.failed', async () => {
    const db = await seedFixture();
    const { engine, frames } = makeEngine();

    await publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'delivery.failed',
      data: { delivery_id: 'dl_1', reason: 'node_unavailable' },
      scope: { kind: 'agents', agentIds: [AGENT_ID, AGENT_ID] },
    });

    expect(contextUpdates(frames)).toEqual([
      {
        v: 1,
        type: 'context.update',
        topic: 'agent',
        event: 'delivery.failed',
        channel_id: null,
        agent_ids: [AGENT_ID],
        data: { delivery_id: 'dl_1', reason: 'node_unavailable' },
      },
    ]);
  });

  it('pushes a presence-scoped context.update for agent.status.changed', async () => {
    const db = await seedFixture();
    const { engine, frames } = makeEngine();

    await publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'agent.status.changed',
      data: { agent_id: AGENT_ID, agent_name: 'dispatch-agent', status: 'idle' },
      scope: { kind: 'presence', subjectAgentId: AGENT_ID },
    });

    const updates = contextUpdates(frames);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      topic: 'presence',
      event: 'agent.status.changed',
      agent_ids: [AGENT_ID],
    });
  });

  it('never pushes node context for a workspace-scoped event', async () => {
    const db = await seedFixture();
    const { engine, published, frames } = makeEngine();

    await publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'agent.status.changed',
      data: { agent_id: AGENT_ID, agent_name: 'dispatch-agent', status: 'idle' },
      scope: { kind: 'workspace' },
    });

    expect(frames).toHaveLength(0);
    expect(published).toHaveLength(1);
  });

  it('keeps sinks independent: a failing stream publish still pushes node context', async () => {
    const db = await seedFixture();
    const errors: Array<[string, unknown]> = [];
    const { engine, frames } = makeEngine({
      publish: async () => { throw new Error('stream down'); },
    });

    await expect(publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'member.joined',
      data: { agent_name: 'dispatch-agent' },
      scope: { kind: 'channel', channelId: CHANNEL_ID },
      onSinkError: (sink, err) => errors.push([sink, err]),
    })).resolves.toBeUndefined();

    expect(contextUpdates(frames)).toHaveLength(1);
    expect(errors.map(([sink]) => sink)).toEqual(['workspace_stream']);
  });

  it('keeps sinks independent: a failing node push still publishes to the stream', async () => {
    const db = await seedFixture();
    const errors: Array<[string, unknown]> = [];
    const { engine, published } = makeEngine({
      send: async () => { throw new Error('socket gone'); },
    });

    await expect(publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'member.joined',
      data: { agent_name: 'dispatch-agent' },
      scope: { kind: 'channel', channelId: CHANNEL_ID },
      onSinkError: (sink, err) => errors.push([sink, err]),
    })).resolves.toBeUndefined();

    expect(published).toHaveLength(1);
    // sendContextToRows settles its sends independently, then reports the batch.
    expect(errors.map(([sink]) => sink)).toEqual(['node_context']);
  });

  it('reports a rejected workspace-log append and still pushes node context', async () => {
    const db = await seedFixture();
    const errors: Array<[string, unknown]> = [];
    const { engine, frames } = makeEngine();
    workspaceLog.failure = new Error('append rejected');

    await expect(publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'member.joined',
      data: { agent_name: 'dispatch-agent' },
      scope: { kind: 'channel', channelId: CHANNEL_ID },
      onSinkError: (sink, err) => errors.push([sink, err]),
    })).resolves.toBeUndefined();

    expect(errors).toHaveLength(1);
    expect(errors[0][0]).toBe('workspace_stream');
    expect((errors[0][1] as Error).message).toBe('append rejected');
    expect(contextUpdates(frames)).toHaveLength(1);
  });

  it('delivers to the healthy node and reports node_context once when one node send fails', async () => {
    const db = await seedFixture();
    await seedSecondNode(db);
    const errors: Array<[string, unknown]> = [];
    const { engine, published, frames } = makeEngine({
      send: async (nodeId) => {
        if (nodeId === NODE_ID) throw new Error('socket gone');
        return true;
      },
    });

    await expect(publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'member.joined',
      data: { agent_name: 'dispatch-agent' },
      scope: { kind: 'channel', channelId: CHANNEL_ID },
      onSinkError: (sink, err) => errors.push([sink, err]),
    })).resolves.toBeUndefined();

    expect(published).toHaveLength(1);
    // Both nodes were attempted; the healthy one still received its frame.
    expect(frames.map((frame) => frame.nodeId).sort()).toEqual([NODE_ID, SECOND_NODE_ID]);
    expect(errors.map(([sink]) => sink)).toEqual(['node_context']);
    const reported = errors[0][1] as AggregateError;
    expect(reported).toBeInstanceOf(AggregateError);
    expect(reported.message).toBe('node context push failed for 1 of 2 node targets');
  });
});

describe('publishEventsToAgents', () => {
  /** A second workspace with its own node, agent and active binding. */
  async function seedOtherWorkspace(db: Awaited<ReturnType<typeof seedFixture>>, suffix: string) {
    const workspaceId = `ws_other_${suffix}`;
    const nodeId = `node_other_${suffix}`;
    const agentId = `ag_other_${suffix}`;
    await db.insert(workspaces).values({ id: workspaceId, name: `other-${suffix}`, apiKeyHash: `hash_ws_${suffix}` });
    await db.insert(nodes).values({
      id: nodeId,
      workspaceId,
      name: `other-node-${suffix}`,
      tokenHash: `hash_node_${suffix}`,
      kind: 'ws',
      role: 'broker',
      deliveryAdapter: 'ws.node.v1',
      status: 'online',
    });
    await db.insert(agents).values({
      id: agentId,
      workspaceId,
      name: `other-agent-${suffix}`,
      tokenHash: `hash_agent_${suffix}`,
      locationType: 'via_node',
      locationNodeId: nodeId,
      providerName: 'default',
    });
    await db.insert(agentNodeBindings).values({
      id: `bind_other_${suffix}`,
      workspaceId,
      agentId,
      nodeId,
      status: 'active',
    });
    return { workspaceId, nodeId, agentId };
  }

  it('resolves a batch spanning workspaces to each target\'s own node only', async () => {
    const db = await seedFixture();
    const a = await seedOtherWorkspace(db, 'a');
    const b = await seedOtherWorkspace(db, 'b');
    const { engine, frames } = makeEngine();

    await publishEventsToAgents({ db, engine }, [
      { workspaceId: WORKSPACE_ID, agentId: AGENT_ID, type: 'delivery.failed', data: { delivery_id: 'dl_1' } },
      { workspaceId: a.workspaceId, agentId: a.agentId, type: 'delivery.failed', data: { delivery_id: 'dl_2' } },
      // An agent id paired with a workspace it does not belong to reaches no node.
      { workspaceId: a.workspaceId, agentId: b.agentId, type: 'delivery.failed', data: { delivery_id: 'dl_3' } },
    ]);

    expect(frames.map((frame) => [frame.workspaceId, frame.nodeId]).sort()).toEqual([
      [a.workspaceId, a.nodeId],
      [WORKSPACE_ID, NODE_ID],
    ].sort());
  });

  it('delivers to every target when a batch of one-agent workspaces splits across lookups', async () => {
    const db = await seedFixture();
    const count = AGENT_CONTEXT_EVENT_QUERY_CHUNK_SIZE + 8;
    const seeded = [];
    for (let index = 0; index < count; index += 1) seeded.push(await seedOtherWorkspace(db, `split_${index}`));
    const { engine, frames } = makeEngine();
    const errors: Array<[string, unknown]> = [];

    await publishEventsToAgents(
      { db, engine },
      seeded.map((target, index) => ({
        workspaceId: target.workspaceId,
        agentId: target.agentId,
        type: 'delivery.failed',
        data: { delivery_id: `dl_${index}` },
      })),
      (sink, err) => errors.push([sink, err]),
    );

    expect(errors).toEqual([]);
    expect(frames.map((frame) => `${frame.workspaceId}/${frame.nodeId}`).sort())
      .toEqual(seeded.map((target) => `${target.workspaceId}/${target.nodeId}`).sort());
  });

  it('keeps every cross-workspace binding lookup indexable and under the D1 bind limit', async () => {
    const db = await seedFixture();
    const handle = handles[handles.length - 1];
    // Hosted deployments add foreign-key helper indexes of their own; one of
    // them is what a scan-driven plan walks.
    handle.sqlite.exec(`
      CREATE INDEX IF NOT EXISTS idx_agents_location_node_fk
        ON agents(location_node_id) WHERE location_node_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_agent_node_bindings_node_fk
        ON agent_node_bindings(node_id);
    `);

    // The shape that matters is several workspaces with at least one of them
    // carrying more than one agent. Some SQLite builds cannot serve that
    // per-workspace OR from indexes alone and fall back to scanning `agents`;
    // the top-level `agent_id IN (...)` gives every build one indexable term.
    // This build may plan the OR well by itself, so the plan assertions are on
    // the shipped statement. SQLite's EXPLAIN accepts more binds than D1 does,
    // so the bind count is asserted separately, through the production chunker.
    const D1_MAX_BOUND_PARAMETERS = 100;
    const shapes: Array<Array<[string, string]>> = [
      [['ws_a', 'ag_1'], ['ws_a', 'ag_2'], ['ws_a', 'ag_3'], ['ws_b', 'ag_4'], ['ws_c', 'ag_5']],
      Array.from({ length: 40 }, (_, index): [string, string] => [`ws_${index % 7}`, `ag_${index}`]),
      Array.from({ length: 40 }, (_, index): [string, string] => [`ws_${index}`, `ag_${index}`]),
      Array.from({ length: 100 }, (_, index): [string, string] => [`ws_${index}`, `ag_${index}`]),
    ];
    for (const shape of shapes) {
      const targets = shape.map(([workspaceId, agentId]) => ({ workspaceId, agentId }));
      const queries = agentContextBindingsQueries(db, targets);
      expect(queries).toHaveLength(Math.ceil(targets.length / AGENT_CONTEXT_EVENT_QUERY_CHUNK_SIZE));
      let covered = 0;
      for (const [index, query] of queries.entries()) {
        const chunk = targets.slice(
          index * AGENT_CONTEXT_EVENT_QUERY_CHUNK_SIZE,
          (index + 1) * AGENT_CONTEXT_EVENT_QUERY_CHUNK_SIZE,
        );
        covered += chunk.length;
        const { sql, params } = query.toSQL();
        expect(params.length).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
        for (const target of chunk) {
          expect(params).toContain(target.workspaceId);
          expect(params).toContain(target.agentId);
        }
        expect(sql).toContain(
          `"agent_node_bindings"."agent_id" in (${chunk.map(() => '?').join(', ')}) and (`,
        );
        const plan = handle.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
        const details = plan.map((step) => step.detail).join(' | ');
        expect(details).not.toMatch(/\bSCAN\b/);
        expect(details).toMatch(/SEARCH agents USING INDEX sqlite_autoindex_agents_1 \(id=\?\)/);
        expect(details).toMatch(/SEARCH agent_node_bindings /);
        expect(details).toMatch(/SEARCH nodes /);
      }
      expect(covered).toBe(targets.length);
    }
  });

  it('leaves a single-workspace binding lookup without the redundant agent term', async () => {
    const db = await seedFixture();
    const targets = Array.from({ length: AGENT_CONTEXT_EVENT_QUERY_CHUNK_SIZE }, (_, index) => ({
      workspaceId: WORKSPACE_ID,
      agentId: `ag_${index}`,
    }));
    const [query, ...rest] = agentContextBindingsQueries(db, targets);
    expect(rest).toEqual([]);
    const { sql, params } = query.toSQL();
    // location type, binding status, one workspace id, one bind per agent.
    expect(params).toHaveLength(3 + targets.length);
    expect(sql.match(/"agent_node_bindings"\."agent_id" in \(/g)).toHaveLength(1);
  });

  it('publishes each event and pushes context-frame ones to their agent nodes', async () => {
    const db = await seedFixture();
    const { engine, published, frames } = makeEngine();

    await publishEventsToAgents({ db, engine }, [
      { workspaceId: WORKSPACE_ID, agentId: AGENT_ID, type: 'delivery.failed', data: { delivery_id: 'dl_1' } },
      { workspaceId: WORKSPACE_ID, agentId: AGENT_ID, type: 'delivery.failed', data: { delivery_id: 'dl_2' } },
    ]);

    expect(published.map((entry) => entry.event.type)).toEqual(['delivery.failed', 'delivery.failed']);
    expect(contextUpdates(frames).map((message) => message.event)).toEqual([
      'delivery.failed',
      'delivery.failed',
    ]);
  });

  it('suppresses the node push for deliver-frame types', async () => {
    const db = await seedFixture();
    const { engine, published, frames } = makeEngine();

    await publishEventsToAgents({ db, engine }, [
      { workspaceId: WORKSPACE_ID, agentId: AGENT_ID, type: 'message.created', data: { id: 'msg_1' } },
    ]);

    expect(published).toHaveLength(1);
    expect(frames).toHaveLength(0);
  });

  it('reports a rejected batch workspace-log append and still pushes node context', async () => {
    const db = await seedFixture();
    const errors: Array<[string, unknown]> = [];
    const { engine, frames } = makeEngine();
    workspaceLog.failure = new Error('batch append rejected');

    await publishEventsToAgents(
      { db, engine },
      [{ workspaceId: WORKSPACE_ID, agentId: AGENT_ID, type: 'delivery.failed', data: { delivery_id: 'dl_1' } }],
      (sink, err) => errors.push([sink, err]),
    );

    expect(errors).toHaveLength(1);
    expect(errors[0][0]).toBe('workspace_stream');
    expect((errors[0][1] as Error).message).toBe('batch append rejected');
    expect(contextUpdates(frames)).toHaveLength(1);
  });

  it('is a no-op for an empty batch', async () => {
    const db = await seedFixture();
    const { engine, published, frames } = makeEngine();

    await publishEventsToAgents({ db, engine }, []);

    expect(published).toHaveLength(0);
    expect(frames).toHaveLength(0);
  });
});

describe('node context audience', () => {
  it('skips offline WebSocket nodes for channel fan-out but keeps draining ones', async () => {
    const db = await seedFixture();
    const draining = await seedMemberNode(db, 'draining', 'draining');
    // A long-lived workspace accumulates offline nodes whose bindings stay active.
    for (let i = 0; i < 25; i += 1) await seedMemberNode(db, `offline_${i}`, 'offline');
    const errors: Array<[string, unknown]> = [];
    const { engine, frames } = makeEngine();

    await publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'member.joined',
      data: { agent_name: 'dispatch-agent' },
      scope: { kind: 'channel', channelId: CHANNEL_ID },
      onSinkError: (sink, err) => errors.push([sink, err]),
    });

    expect(frames.map((frame) => frame.nodeId).sort()).toEqual([draining.nodeId, NODE_ID].sort());
    expect(errors).toEqual([]);
  });

  it('skips offline WebSocket nodes for presence fan-out', async () => {
    const db = await seedFixture();
    for (let i = 0; i < 10; i += 1) await seedMemberNode(db, `offline_${i}`, 'offline');
    const { engine, frames } = makeEngine();

    await publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'agent.status.changed',
      data: { agent_id: AGENT_ID, status: 'idle' },
      scope: { kind: 'presence', subjectAgentId: AGENT_ID },
    });

    expect(frames.map((frame) => frame.nodeId)).toEqual([NODE_ID]);
  });

  it('skips offline WebSocket nodes for agent-scoped fan-out, single and batched', async () => {
    const db = await seedFixture();
    const offline = await seedMemberNode(db, 'offline_agent', 'offline');
    const { engine, frames } = makeEngine();

    await publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'delivery.failed',
      data: { delivery_id: 'dl_1' },
      scope: { kind: 'agents', agentIds: [AGENT_ID, offline.agentId] },
    });
    await publishEventsToAgents({ db, engine }, [
      { workspaceId: WORKSPACE_ID, agentId: offline.agentId, type: 'delivery.failed', data: { delivery_id: 'dl_2' } },
      { workspaceId: WORKSPACE_ID, agentId: AGENT_ID, type: 'delivery.failed', data: { delivery_id: 'dl_3' } },
    ]);

    expect(frames.map((frame) => frame.nodeId)).toEqual([NODE_ID, NODE_ID]);
  });

  it('bounds concurrent node pushes and still reaches every live node', async () => {
    const db = await seedFixture();
    const live = [NODE_ID];
    for (let i = 0; i < 12; i += 1) live.push((await seedMemberNode(db, `live_${i}`, 'online')).nodeId);
    let inFlight = 0;
    let maxInFlight = 0;
    const { engine, frames } = makeEngine({
      send: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return true;
      },
    });

    await publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'member.joined',
      data: { agent_name: 'dispatch-agent' },
      scope: { kind: 'channel', channelId: CHANNEL_ID },
    });

    expect(frames.map((frame) => frame.nodeId).sort()).toEqual([...live].sort());
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(NODE_CONTEXT_SEND_CONCURRENCY);
  });

  it('sends every WebSocket push before any slow http_push target holds a slot', async () => {
    const db = await seedFixture();
    // Seeded first, so row order alone would put them ahead of the sockets.
    for (let i = 0; i < 6; i += 1) await seedMemberNode(db, `http_${i}`, 'online', 'http_push');
    for (let i = 0; i < 5; i += 1) await seedMemberNode(db, `ws_${i}`, 'online');
    httpPush.starts = [];
    let release!: () => void;
    httpPush.gate = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const { engine, frames } = makeEngine({
      send: async () => {
        order.push('ws');
        return true;
      },
    });

    const published = publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'member.joined',
      data: { agent_name: 'dispatch-agent' },
      scope: { kind: 'channel', channelId: CHANNEL_ID },
    });
    // Every socket is delivered while the HTTP targets are still hanging.
    await vi.waitFor(() => expect(frames).toHaveLength(6));
    expect(httpPush.starts.length).toBeLessThanOrEqual(NODE_CONTEXT_SEND_CONCURRENCY);
    release();
    await published;
    httpPush.gate = null;
    expect(httpPush.starts).toHaveLength(6);
    expect(order).toHaveLength(6);
  });

  it('keeps reporting a failed push under bounded concurrency', async () => {
    const db = await seedFixture();
    for (let i = 0; i < 6; i += 1) await seedMemberNode(db, `live_${i}`, 'online');
    const errors: Array<[string, unknown]> = [];
    const { engine, frames } = makeEngine({
      send: async (nodeId) => {
        if (nodeId === 'node_live_3') throw new Error('socket gone');
        return true;
      },
    });

    await publishEvent({ db, engine }, {
      workspaceId: WORKSPACE_ID,
      type: 'member.joined',
      data: { agent_name: 'dispatch-agent' },
      scope: { kind: 'channel', channelId: CHANNEL_ID },
      onSinkError: (sink, err) => errors.push([sink, err]),
    });

    expect(frames).toHaveLength(7);
    expect(errors.map(([sink]) => sink)).toEqual(['node_context']);
    expect((errors[0][1] as AggregateError).message).toBe('node context push failed for 1 of 7 node targets');
  });
});
