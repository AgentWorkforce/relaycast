import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { makeNodeStack, createWorkspace, registerAgent, FakeSocket, type TestStack } from './harness.js';
import { actionInvocations, actions, agentIdentityAudit, agentNodeBindings, agents, nodes, workspaceEvents } from '../../db/tables.js';
import { claimNodeOffline, deleteNode as deleteNodeById, ensureDirectNodeForAgent } from '../../engine/node.js';
import { emitNodeStatusEffects } from '../../engine/invocationCompletion.js';
import { NODE_LIVENESS_TTL_MS } from '../../engine/placement.js';

/**
 * DELETE /v1/nodes/:name implements the contract `relay.nodes.delete()` and
 * openapi.yaml already publish, so self-hosted rosters can be pruned too.
 */
describe('DELETE /v1/nodes/:name', () => {
  let stack: TestStack;
  let ws: Awaited<ReturnType<typeof createWorkspace>>;
  beforeEach(async () => {
    stack = makeNodeStack();
    ws = await createWorkspace(stack.app, 'node-delete-ws');
  });
  afterEach(async () => { await stack.close(); });

  const db = () => stack.runtime.deps.db;

  async function enroll(id: string, name: string) {
    const res = await stack.app.request('/v1/nodes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ node_id: id, name, max_agents: 4, tags: ['test'] }),
    });
    expect(res.status).toBe(201);
  }

  function deleteNode(idOrName: string, opts: { force?: boolean; token?: string } = {}) {
    return stack.app.request(`/v1/nodes/${encodeURIComponent(idOrName)}${opts.force ? '?force=true' : ''}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${opts.token ?? ws.workspaceKey}` },
    });
  }

  async function errorCode(res: Response) {
    return ((await res.json()) as { error: { code: string } }).error.code;
  }

  async function nodeRow(id: string) {
    const [row] = await db().select().from(nodes).where(eq(nodes.id, id));
    return row;
  }

  async function hostAction(nodeId: string, name: string) {
    await db().insert(actions).values({
      id: `action_${nodeId}_${name}`, workspaceId: ws.workspaceId, name, description: name, handlerNodeId: nodeId,
    });
  }

  it('deletes an offline node by name and drops it from the roster', async () => {
    await enroll('node_dead', 'dead-probe');

    const res = await deleteNode('dead-probe');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      data: { id: 'node_dead', name: 'dead-probe', deleted: true, cascaded_actions: 0 },
    });
    expect(await nodeRow('node_dead')).toBeUndefined();

    const get = await stack.app.request('/v1/nodes/dead-probe', {
      headers: { authorization: `Bearer ${ws.workspaceKey}` },
    });
    expect(get.status).toBe(404);
  });

  it('resolves an exact id before a name', async () => {
    await enroll('node_a', 'alpha');
    // A second node whose *name* is the first node's id.
    await enroll('node_b', 'node_a');

    const res = await deleteNode('node_a');
    expect(res.status).toBe(200);
    expect(await nodeRow('node_a')).toBeUndefined();
    expect(await nodeRow('node_b')).toBeDefined();
  });

  it('deletes a node whose heartbeat lapsed even though its status still reads online', async () => {
    await enroll('node_lapsed', 'lapsed');
    await db().update(nodes)
      .set({ status: 'online', lastHeartbeatAt: new Date(Date.now() - NODE_LIVENESS_TTL_MS - 60_000) })
      .where(eq(nodes.id, 'node_lapsed'));

    expect((await deleteNode('lapsed')).status).toBe(200);
    expect(await nodeRow('node_lapsed')).toBeUndefined();
  });

  it('cascades bindings and clears agent references', async () => {
    await enroll('node_bound', 'bound');
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'bound-agent');
    await db().insert(agentNodeBindings).values({
      id: 'binding_bound', workspaceId: ws.workspaceId, agentId: agent.agentId, nodeId: 'node_bound', status: 'active',
    });
    await db().update(agents).set({ locationNodeId: 'node_bound' }).where(eq(agents.id, agent.agentId));

    expect((await deleteNode('bound')).status).toBe(200);
    expect(await db().select().from(agentNodeBindings).where(eq(agentNodeBindings.id, 'binding_bound'))).toEqual([]);
    const [kept] = await db().select().from(agents).where(eq(agents.id, agent.agentId));
    expect(kept).toMatchObject({ id: agent.agentId, locationNodeId: null });
  });

  it('returns 404 for an unknown node', async () => {
    const res = await deleteNode('never-enrolled');
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe('node_not_found');
  });

  it('requires the workspace key', async () => {
    await enroll('node_guarded', 'guarded');
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'not-an-admin');

    const res = await deleteNode('guarded', { token: agent.token });
    expect(res.status).toBeGreaterThanOrEqual(401);
    expect(res.status).toBeLessThanOrEqual(403);
    expect(await nodeRow('node_guarded')).toBeDefined();
  });

  it('refuses an online node unless forced', async () => {
    await enroll('node_live', 'live');
    await db().update(nodes).set({ status: 'online', lastHeartbeatAt: new Date() }).where(eq(nodes.id, 'node_live'));

    const res = await deleteNode('live');
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('node_online');
    expect(await nodeRow('node_live')).toBeDefined();

    expect((await deleteNode('live', { force: true })).status).toBe(200);
    expect(await nodeRow('node_live')).toBeUndefined();
  });

  it('treats a heartbeat skewed into the future as online', async () => {
    await enroll('node_skewed', 'skewed');
    await db().update(nodes)
      .set({ status: 'online', lastHeartbeatAt: new Date(Date.now() + 60_000) })
      .where(eq(nodes.id, 'node_skewed'));

    const res = await deleteNode('skewed');
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('node_online');
  });

  it('refuses a node hosting actions unless forced, then cascades them', async () => {
    await enroll('node_host', 'host');
    await hostAction('node_host', 'echo');
    await hostAction('node_host', 'deploy');

    const res = await deleteNode('host');
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('node_has_actions');
    expect(await nodeRow('node_host')).toBeDefined();

    const forced = await deleteNode('host', { force: true });
    expect(forced.status).toBe(200);
    expect(((await forced.json()) as { data: { cascaded_actions: number } }).data.cascaded_actions).toBe(2);
    expect(await db().select().from(actions).where(eq(actions.handlerNodeId, 'node_host'))).toEqual([]);
  });

  it('does not fall back to a name when the resolved id is already gone', async () => {
    await enroll('node_a', 'alpha');
    await enroll('node_b', 'node_a');
    // A queued delete that resolved node_a before a concurrent delete removed it.
    await db().delete(nodes).where(eq(nodes.id, 'node_a'));

    const result = await deleteNodeById(db(), stack.runtime.deps, ws.workspaceId, 'node_a', { force: true });
    expect(result).toEqual({ ok: false, code: 'node_not_found' });
    expect(await nodeRow('node_b')).toBeDefined();
  });

  it('takes hosted agents offline instead of leaving them active without a route', async () => {
    await enroll('node_host', 'agent-host');
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'hosted-worker');
    await db().update(agents)
      .set({ status: 'active', lastSeen: new Date(), locationType: 'via_node', locationNodeId: 'node_host' })
      .where(eq(agents.id, agent.agentId));
    // The host stopped heartbeating but nothing has settled it yet.
    await db().update(nodes)
      .set({ status: 'online', lastHeartbeatAt: new Date(Date.now() - NODE_LIVENESS_TTL_MS - 60_000) })
      .where(eq(nodes.id, 'node_host'));

    expect((await deleteNode('agent-host')).status).toBe(200);
    const [after] = await db().select().from(agents).where(eq(agents.id, agent.agentId));
    expect(after.status).toBe('offline');
    expect(after.locationNodeId).toBeNull();
    const events = await db().select().from(workspaceEvents).where(eq(workspaceEvents.workspaceId, ws.workspaceId));
    expect(events.map((event) => event.type)).toContain('node.status.offline');
  });

  it('fails a parked invocation bound to an action the forced delete removes', async () => {
    await enroll('node_parked', 'parked');
    await hostAction('node_parked', 'echo');
    await db().insert(actionInvocations).values({
      id: 'inv_parked',
      workspaceId: ws.workspaceId,
      actionId: 'action_node_parked_echo',
      actionName: 'echo',
      invocationOrigin: 'registered_action',
      status: 'pending',
      handlerNodeId: 'node_parked',
      dispatchAttempts: 1,
    });

    expect((await deleteNode('parked', { force: true })).status).toBe(200);
    const [inv] = await db().select().from(actionInvocations).where(eq(actionInvocations.id, 'inv_parked'));
    expect(inv).toMatchObject({ status: 'failed', error: 'node_deleted', actionId: null });
    const events = await db().select().from(workspaceEvents).where(eq(workspaceEvents.workspaceId, ws.workspaceId));
    expect(events.map((event) => event.type)).toContain('action.failed');
  });

  it('touches nothing when the node changed after the checks', async () => {
    await enroll('node_raced', 'raced');
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'raced-worker');
    await db().update(agents)
      .set({ status: 'active', locationType: 'via_node', locationNodeId: 'node_raced' })
      .where(eq(agents.id, agent.agentId));
    await db().update(nodes)
      .set({ status: 'online', lastHeartbeatAt: new Date(Date.now() - NODE_LIVENESS_TTL_MS - 60_000) })
      .where(eq(nodes.id, 'node_raced'));
    // Another isolate's heartbeat lands between the liveness check and the
    // offline claim: the claim's CAS on the observed epoch must miss.
    const realDb = db();
    let refreshed = false;
    const racingDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop === 'update' && !refreshed) {
          refreshed = true;
          return (table: unknown) => {
            const pending = target.update(nodes)
              .set({ lastHeartbeatAt: new Date(), livenessRevision: 99 })
              .where(eq(nodes.id, 'node_raced'));
            return {
              set: (values: unknown) => ({
                where: (cond: unknown) => ({
                  returning: async (cols: unknown) => {
                    await pending;
                    return (target.update(table as typeof nodes).set(values as never).where(cond as never) as never as {
                      returning: (c: unknown) => Promise<unknown[]>;
                    }).returning(cols);
                  },
                }),
              }),
            };
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const result = await deleteNodeById(racingDb, stack.runtime.deps, ws.workspaceId, 'node_raced');
    expect(result).toEqual({ ok: false, code: 'node_delete_conflict' });
    expect(await nodeRow('node_raced')).toBeDefined();
    const [kept] = await db().select().from(agents).where(eq(agents.id, agent.agentId));
    expect(kept).toMatchObject({ status: 'active', locationNodeId: 'node_raced' });
  });

  it('fails an open invocation the node took with it', async () => {
    await enroll('node_gone', 'gone');
    // A dispatched built-in release is pinned to its node and is never
    // rescheduled, so deleting the node strands it.
    await db().insert(actionInvocations).values({
      id: 'inv_pinned',
      workspaceId: ws.workspaceId,
      actionName: 'release',
      invocationOrigin: 'builtin',
      input: { name: 'someone' },
      status: 'dispatched',
      handlerNodeId: 'node_gone',
      dispatchedNodeId: 'node_gone',
      dispatchedProvider: 'default',
      attemptedNodeIds: ['node_gone'],
      dispatchAttempts: 1,
    });

    expect((await deleteNode('gone')).status).toBe(200);
    const [inv] = await db().select().from(actionInvocations).where(eq(actionInvocations.id, 'inv_pinned'));
    expect(inv).toMatchObject({ status: 'failed', error: 'node_deleted', dispatchedNodeId: null });
  });

  it('takes an agent bound to an already-offline node offline', async () => {
    await enroll('node_cold', 'cold');
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'cold-worker');
    await db().update(agents)
      .set({ status: 'active', lastSeen: new Date(), locationNodeId: 'node_cold' })
      .where(eq(agents.id, agent.agentId));
    expect((await nodeRow('node_cold')).status).toBe('offline');

    expect((await deleteNode('cold')).status).toBe(200);
    const [after] = await db().select().from(agents).where(eq(agents.id, agent.agentId));
    expect(after).toMatchObject({ status: 'offline', locationNodeId: null });
  });

  it('archives a direct origin once across repeated deletion of its implicit node', async () => {
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'direct-worker');
    const nodeId = 'node_direct_' + agent.agentId;
    expect((await deleteNode(nodeId)).status).toBe(200);
    await ensureDirectNodeForAgent(db(), ws.workspaceId, {
      id: agent.agentId, name: agent.name, locationNodeId: null,
    });
    await db().update(agents).set({ originNodeId: nodeId }).where(eq(agents.id, agent.agentId));
    expect((await deleteNode(nodeId)).status).toBe(200);
    expect(await db().select().from(agentIdentityAudit)).toMatchObject([{
      workspaceId: ws.workspaceId, agentId: agent.agentId, nodeId, action: 'direct_origin_preserved',
    }]);
  });

  it.each(['broker', 'direct'])('keeps agents, invocations and origin audit untouched on a lost %s delete', async kind => {
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'kept-worker');
    const nodeId = kind === 'direct' ? 'node_direct_' + agent.agentId : 'node_kept';
    if (kind === 'broker') await enroll(nodeId, 'kept');
    await db().update(agents)
      .set({ status: 'active', locationNodeId: nodeId })
      .where(eq(agents.id, agent.agentId));
    await db().insert(actionInvocations).values({
      id: 'inv_kept', workspaceId: ws.workspaceId, actionName: 'echo', status: 'dispatched',
      handlerNodeId: nodeId, dispatchedNodeId: nodeId,
    });
    // An action registered after the checks: the guarded group must not run.
    const realDb = db();
    let registered = false;
    const racingDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if ((prop === 'withTransaction' || prop === 'batch') && typeof value === 'function' && !registered) {
          return async (...args: unknown[]) => {
            registered = true;
            await target.insert(actions).values({
              id: 'action_late', workspaceId: ws.workspaceId, name: 'late', description: 'late', handlerNodeId: nodeId,
            });
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return value;
      },
    });

    const result = await deleteNodeById(racingDb, stack.runtime.deps, ws.workspaceId, nodeId);
    expect(registered).toBe(true);
    expect(result).toEqual({ ok: false, code: 'node_delete_conflict' });
    expect(await nodeRow(nodeId)).toBeDefined();
    const [kept] = await db().select().from(agents).where(eq(agents.id, agent.agentId));
    expect(kept).toMatchObject({ status: 'active', locationNodeId: nodeId });
    const [inv] = await db().select().from(actionInvocations).where(eq(actionInvocations.id, 'inv_kept'));
    expect(inv.status).toBe('dispatched');
    expect(await db().select().from(agentIdentityAudit)).toEqual([]);
  });

  it('fails an accepted task and an unsent native spawn pinned to the node', async () => {
    await enroll('node_worker', 'worker');
    await db().insert(actionInvocations).values([
      {
        id: 'inv_task', workspaceId: ws.workspaceId, actionName: 'build', status: 'running',
        handlerNodeId: 'node_worker', dispatchedNodeId: 'node_worker', dispatchedProvider: 'default', dispatchAttempts: 1,
      },
      {
        id: 'inv_spawn', workspaceId: ws.workspaceId, actionName: 'spawn:claude', status: 'pending',
        handlerNodeId: 'node_worker',
      },
      // Unpinned generic work stays pending for placement on another node.
      {
        id: 'inv_generic', workspaceId: ws.workspaceId, actionName: 'echo', status: 'pending',
        handlerNodeId: 'node_worker',
      },
      // A spawn sent before and since unpinned for retry: handler_node_id is
      // only its 201 snapshot.
      {
        id: 'inv_unpinned_spawn', workspaceId: ws.workspaceId, actionName: 'spawn:claude', status: 'pending',
        handlerNodeId: 'node_worker', dispatchAttempts: 1,
      },
    ]);

    expect((await deleteNode('worker')).status).toBe(200);
    const rows = await db().select().from(actionInvocations).where(eq(actionInvocations.workspaceId, ws.workspaceId));
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(byId.inv_task).toMatchObject({ status: 'failed', error: 'node_deleted' });
    expect(byId.inv_spawn).toMatchObject({ status: 'failed', error: 'node_deleted' });
    expect(byId.inv_generic.status).toBe('pending');
    expect(byId.inv_unpinned_spawn.status).toBe('pending');
  });

  it('a forced delete still goes through when a heartbeat beats its offline claim', async () => {
    await enroll('node_beating', 'beating');
    await db().update(nodes).set({ status: 'online', lastHeartbeatAt: new Date() }).where(eq(nodes.id, 'node_beating'));
    const realDb = db();
    let raced = false;
    const racingDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop === 'update' && !raced) {
          raced = true;
          return (table: unknown) => {
            const heartbeat = target.update(nodes)
              .set({ lastHeartbeatAt: new Date(Date.now() + 1_000), livenessRevision: 42 })
              .where(eq(nodes.id, 'node_beating'));
            return {
              set: (values: unknown) => ({
                where: (cond: unknown) => ({
                  returning: async (cols: unknown) => {
                    await heartbeat;
                    return (target.update(table as typeof nodes).set(values as never).where(cond as never) as never as {
                      returning: (c: unknown) => Promise<unknown[]>;
                    }).returning(cols);
                  },
                }),
              }),
            };
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const result = await deleteNodeById(racingDb, stack.runtime.deps, ws.workspaceId, 'node_beating', { force: true });
    expect(raced).toBe(true);
    expect(result).toMatchObject({ ok: true, id: 'node_beating' });
    expect(await nodeRow('node_beating')).toBeUndefined();
  });

  it.each([false, true])('a forced delete finishes the offline settle another writer claimed (claimer already published: %s)', async (claimerPublished) => {
    await enroll('node_claimed', 'claimed');
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'claimed-worker');
    await db().update(agents)
      .set({ status: 'active', lastSeen: new Date(), locationType: 'via_node', locationNodeId: 'node_claimed' })
      .where(eq(agents.id, agent.agentId));
    await db().update(nodes).set({ status: 'online', lastHeartbeatAt: new Date() }).where(eq(nodes.id, 'node_claimed'));
    const realDb = db();
    let raced = false;
    const racingDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop === 'update' && !raced) {
          raced = true;
          return (table: unknown) => {
            // Another isolate's claim lands first and has not settled yet.
            const otherClaim = (async () => {
              await target.update(nodes)
                .set({ status: 'offline', lastHeartbeatAt: new Date(), livenessRevision: 77 })
                .where(eq(nodes.id, 'node_claimed'));
              if (claimerPublished) {
                await emitNodeStatusEffects(stack.runtime.deps, ws.workspaceId, {
                  status: 'offline', nodeId: 'node_claimed', nodeName: 'claimed', reason: 'deregistered', claimRevision: 77,
                });
              }
            })();
            return {
              set: (values: unknown) => ({
                where: (cond: unknown) => ({
                  returning: async (cols: unknown) => {
                    await otherClaim;
                    return (target.update(table as typeof nodes).set(values as never).where(cond as never) as never as {
                      returning: (c: unknown) => Promise<unknown[]>;
                    }).returning(cols);
                  },
                }),
              }),
            };
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const result = await deleteNodeById(racingDb, stack.runtime.deps, ws.workspaceId, 'node_claimed', { force: true });
    expect(raced).toBe(true);
    expect(result).toMatchObject({ ok: true, id: 'node_claimed' });
    const [after] = await db().select().from(agents).where(eq(agents.id, agent.agentId));
    expect(after.status).toBe('offline');
    const events = await db().select().from(workspaceEvents).where(eq(workspaceEvents.workspaceId, ws.workspaceId));
    // Published exactly once, by whichever writer got there first.
    expect(events.filter((event) => event.type === 'node.status.offline')).toHaveLength(1);
  });

  describe('claimed node.status.offline publication', () => {
    async function offlineAt(revision: number) {
      await db().update(nodes)
        .set({ status: 'offline', lastHeartbeatAt: new Date(), livenessRevision: revision })
        .where(eq(nodes.id, 'node_pub'));
    }
    function emit(status: 'online' | 'offline', claimRevision?: number) {
      return emitNodeStatusEffects(stack.runtime.deps, ws.workspaceId, {
        status, nodeId: 'node_pub', nodeName: 'pub',
        ...(status === 'offline' ? { reason: 'deregistered' as const } : {}),
        ...(claimRevision !== undefined ? { claimRevision } : {}),
      });
    }
    async function statusEvents() {
      const rows = await db().select().from(workspaceEvents).where(eq(workspaceEvents.workspaceId, ws.workspaceId));
      return rows.filter((row) => row.type.startsWith('node.status.')).map((row) => row.type);
    }

    it('publishes one claim at most once, whichever writer emits', async () => {
      await enroll('node_pub', 'pub');
      await offlineAt(5);
      await emit('offline', 5);
      await emit('offline', 5);
      expect(await statusEvents()).toEqual(['node.status.offline']);
    });

    it('still publishes an offline that follows a reconnect in the same second', async () => {
      await enroll('node_pub', 'pub');
      await offlineAt(5);
      await emit('offline', 5);
      await emit('online');
      await offlineAt(6);
      await emit('offline', 6);
      expect(await statusEvents()).toEqual(['node.status.offline', 'node.status.online', 'node.status.offline']);
    });
  });

  it('finishes a pending offline claim it finds on its first read', async () => {
    await enroll('node_pending', 'pending');
    const agent = await registerAgent(stack.app, ws.workspaceKey, 'pending-worker');
    await db().update(agents)
      .set({ status: 'active', lastSeen: new Date(), locationType: 'via_node', locationNodeId: 'node_pending' })
      .where(eq(agents.id, agent.agentId));
    const lastHeartbeatAt = new Date(Date.now() - NODE_LIVENESS_TTL_MS + 5_000);
    await db().update(nodes).set({ status: 'online', lastHeartbeatAt }).where(eq(nodes.id, 'node_pending'));
    // Another isolate claimed it offline and has not settled or published yet.
    const [row] = await db().select().from(nodes).where(eq(nodes.id, 'node_pending'));
    const claim = await claimNodeOffline(db(), ws.workspaceId, 'node_pending', {
      lastHeartbeatAt: row.lastHeartbeatAt, livenessRevision: row.livenessRevision,
    });
    expect(claim).toBeDefined();

    expect((await deleteNode('pending')).status).toBe(200);
    const [after] = await db().select().from(agents).where(eq(agents.id, agent.agentId));
    expect(after.status).toBe('offline');
    const events = await db().select().from(workspaceEvents).where(eq(workspaceEvents.workspaceId, ws.workspaceId));
    expect(events.filter((event) => event.type === 'node.status.offline')).toHaveLength(1);
  });

  it('sends a pending claim\'s dispatched work back to the queue without resending it', async () => {
    async function attach(nodeId: string, name: string) {
      await enroll(nodeId, name);
      const sock = new FakeSocket();
      const handle = stack.runtime.realtime.attachNodeSocket(ws.workspaceId, nodeId, sock);
      const provider = { name: 'default', instance_id: `${name}-i1` };
      await handle.handleMessage(JSON.stringify({
        v: 1, id: `reg-${name}`, type: 'node.register', name, node_id: nodeId, provider,
        capabilities: [{ name: 'spawn:claude', kind: 'capacity' }], max_agents: 4, tags: ['test'], version: 'v1', resume_cursor: null,
      }));
      await handle.handleMessage(JSON.stringify({
        v: 1, type: 'node.heartbeat', provider, load: 0, active_agents: 0, handlers_live: true,
      }));
      return sock;
    }
    const caller = await registerAgent(stack.app, ws.workspaceKey, 'spawn-caller');
    const lost = await attach('node_lost', 'lost');
    const invoke = await stack.app.request('/v1/nodes/lost/actions/spawn:claude/invoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${caller.token}` },
      body: JSON.stringify({ input: { name: 'worker-1' } }),
    });
    expect(invoke.status).toBe(201);
    const invocationId = (await invoke.json() as { data: { invocation_id: string } }).data.invocation_id;
    expect(lost.ofType('action.invoke')).toHaveLength(1);
    // A live node the spawn could move to.
    const spare = await attach('node_spare', 'spare');

    await db().insert(actionInvocations).values({
      id: 'inv_sent_release', workspaceId: ws.workspaceId, actionName: 'release', invocationOrigin: 'builtin',
      input: { name: 'someone' }, status: 'dispatched', handlerNodeId: 'node_lost', dispatchedNodeId: 'node_lost',
      dispatchedProvider: 'default', attemptedNodeIds: ['node_lost'], dispatchAttempts: 1,
    });

    // Another isolate claimed the node offline; its own settle may be resending now.
    const [row] = await db().select().from(nodes).where(eq(nodes.id, 'node_lost'));
    const claim = await claimNodeOffline(db(), ws.workspaceId, 'node_lost', {
      lastHeartbeatAt: row.lastHeartbeatAt, livenessRevision: row.livenessRevision,
    });
    expect(claim).toBeDefined();

    const result = await deleteNodeById(db(), stack.runtime.deps, ws.workspaceId, 'node_lost', { force: true });
    expect(result).toMatchObject({ ok: true, id: 'node_lost' });
    // Only the claimer may resend; a second sender could start the spawn twice.
    expect(spare.ofType('action.invoke')).toHaveLength(0);
    const [inv] = await db().select().from(actionInvocations).where(eq(actionInvocations.id, invocationId));
    expect(inv).toMatchObject({ status: 'pending', dispatchedNodeId: null });
    // A sent release cannot be retried, so it stays attached and fails with the node.
    const [release] = await db().select().from(actionInvocations).where(eq(actionInvocations.id, 'inv_sent_release'));
    expect(release).toMatchObject({ status: 'failed', error: 'node_deleted' });
  });

  it('does not announce an offline transition for a node that never connected', async () => {
    await enroll('node_never', 'never');
    expect((await deleteNode('never')).status).toBe(200);
    const events = await db().select().from(workspaceEvents).where(eq(workspaceEvents.workspaceId, ws.workspaceId));
    expect(events.filter((event) => event.type.startsWith('node.status.'))).toEqual([]);
  });
});
