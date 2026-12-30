import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { actionInvocations, agents, nodes } from '../../db/tables.js';
import { createCredentialTagSigner } from '../../auth/credentialTags.js';
import { sha256Hex } from '../../lib/crypto.js';
import { attachAuthenticatedNodeSocket, authenticateNodeWs } from '../../engine/wsAuth.js';
import {
  attachFakeBatch,
  contextUpdatesOfType,
  createWorkspace,
  FakeSocket,
  makeNodeStack,
  registerAgent,
  type TestStack,
} from './harness.js';
import { conformancePgDb } from './pgMode.js';

type Json = Record<string, any>;

/**
 * An agent's direct-node token (`POST /v1/agent/node-token`) speaks as the
 * agent, so whatever ends the holder's agent credentials must end it too, and
 * close the sockets it opened.
 */
describe('direct node credential fencing', () => {
  let stack: TestStack;
  beforeEach(() => { stack = makeNodeStack(); });
  afterEach(() => stack.close());

  const laptop = { id: 'ada-laptop-3f2a91c0', name: 'laptop', kind: 'desktop' };

  function request(method: string, path: string, token: string, body?: unknown) {
    return stack.app.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  const post = (path: string, token: string, body: unknown) => request('POST', path, token, body);
  const data = async (response: Response) => ((await response.json()) as { data: Json }).data;
  const me = async (token: string) => (await request('GET', '/v1/agent', token)).status;
  const wsAuth = (token: string) =>
    authenticateNodeWs({ auth: stack.runtime.deps.auth, db: stack.runtime.deps.db } as never, token);
  const speak = async (nodeToken: string) =>
    (await post('/v1/channels/ops/messages', nodeToken, { text: 'via node', from: 'ada' })).status;

  async function seed() {
    const ws = await createWorkspace(stack.app, 'direct-node-fence');
    const registered = await post('/v1/agents', ws.workspaceKey, { name: 'ada', type: 'human' });
    expect(registered.status).toBe(201);
    const ada = await data(registered) as { id: string; token: string };
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');
    expect((await post('/v1/channels', bob.token, { name: 'ops' })).status).toBe(201);
    expect((await post('/v1/channels/ops/join', ada.token, {})).status).toBeLessThan(300);
    return { ws, ada, bob };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  async function mintNodeToken(token: string) {
    const response = await post('/v1/agent/node-token', token, {});
    expect(response.status).toBe(200);
    return data(response) as Promise<{ node_id: string; token: string }>;
  }

  /** The credential the node token is minted with: the shared token, or a device's. */
  async function holderToken({ ws, ada }: Seed, minter: 'shared' | 'device') {
    if (minter === 'shared') return ada.token;
    const minted = await post('/v1/agents/ada/device-tokens', ws.workspaceKey, { agent_id: ada.id, device: laptop });
    expect(minted.status).toBe(201);
    return (await data(minted)).token as string;
  }

  /** Open and register a node socket the way the Node entrypoint does. */
  async function openSocket(node: { node_id: string; token: string }) {
    const auth = await wsAuth(node.token);
    if (!auth.ok) throw new Error('node token did not authenticate');
    const sock = new FakeSocket();
    const handle = attachAuthenticatedNodeSocket(stack.runtime.realtime, auth, sock);
    await handle.handleMessage(JSON.stringify({
      v: 1, id: 'reg', type: 'node.register', node_id: node.node_id, name: `direct-${node.node_id.slice('node_direct_'.length)}`,
      capabilities: [], max_agents: 1, tags: [], version: 't', resume_cursor: null,
    }));
    return { sock, handle };
  }
  type Socket = Awaited<ReturnType<typeof openSocket>>;

  const takeover = ({ ws, ada }: Seed) => post('/v1/agents/ada/takeover', ws.workspaceKey, {
    expected_agent_id: ada.id, actor: 'operator', reason: 'lost holder', session_ref: 's1', node_id: 'n1',
  });
  const revoke = ({ ws, ada }: Seed) => post('/v1/agents/ada/revoke-token', ws.workspaceKey, {
    expected_agent_id: ada.id, actor: 'operator', reason: 'compromise',
  });

  for (const [path, end] of [
    ['takeover', takeover],
    ['revoke-token', revoke],
    ['agent delete', ({ ws }: Seed) => request('DELETE', '/v1/agents/ada', ws.workspaceKey)],
    ['release with delete_agent', async ({ ws }: Seed, { handle }: Socket) => {
      const released = await post('/v1/agents/release', ws.workspaceKey, { name: 'ada', delete_agent: true });
      const { invocation_id, status } = await data(released.clone());
      // The live direct node is asked to release its own agent: answer as it would.
      expect(status).toBe('dispatched');
      await handle.handleMessage(JSON.stringify({ v: 1, type: 'action.result', invocation_id, output: { released: true } }));
      return released;
    }],
    ['release with delete_agent and no live host', async ({ ws, ada }: Seed) => {
      await stack.runtime.deps.db.update(nodes).set({ status: 'offline', lastHeartbeatAt: null })
        .where(eq(nodes.id, `node_direct_${ada.id}`));
      const released = await post('/v1/agents/release', ws.workspaceKey, { name: 'ada', delete_agent: true });
      expect((await data(released.clone())).status).toBe('completed');
      return released;
    }],
  ] as const) {
    for (const minter of ['shared', 'device'] as const) {
      it(`${path} ends a node token minted with a ${minter} token, and its open socket`, async () => {
        const ctx = await seed();
        const holder = await holderToken(ctx, minter);
        const node = await mintNodeToken(holder);
        expect(await speak(node.token)).toBe(201);
        const socket = await openSocket(node);
        const { sock, handle } = socket;
        expect(sock.closed).toBe(false);

        expect((await end(ctx, socket)).status).toBeLessThan(300);

        expect.soft(await me(ctx.ada.token), 'agent token').toBe(401);
        expect.soft(await me(holder), 'minting token').toBe(401);
        expect.soft(await speak(node.token), 'post as the agent').toBe(401);
        expect.soft(await wsAuth(node.token), 'node socket auth').toMatchObject({ ok: false });
        expect.soft(sock.closed, 'socket closed').toBe(true);
        // The former direct node must not recover the agent's shared token.
        expect.soft((await post('/v1/agents/ada/recover', node.token, { expected_agent_id: ctx.ada.id })).status, 'recover')
          .toBe(403);
        const before = sock.received.length;
        await post('/v1/channels/ops/messages', ctx.bob.token, { text: 'after the fence' });
        await stack.settle();
        expect.soft(sock.received.length, 'frames after the fence').toBe(before);
        // Frames the peer sends before its side of the close completes are dropped.
        await handle.handleMessage(JSON.stringify({
          v: 1, id: 'late', type: 'agent.recover', name: 'ada', expected_agent_id: ctx.ada.id, session_ref: 's1',
        }));
        expect.soft(sock.received.filter((frame) => frame.id === 'late'), 'late frame').toEqual([]);
      });
    }
  }

  for (const [path, end] of [['takeover', takeover], ['revoke-token', revoke]] as const) {
    it(`${path} clears every credential slot of the direct node row, and keeps the row`, async () => {
      const ctx = await seed();
      const node = await mintNodeToken(ctx.ada.token);
      const db = stack.runtime.deps.db;
      const oldHash = await sha256Hex(node.token);
      await db.update(nodes).set({
        previousTokenHash: await sha256Hex('older'), previousTokenExpiresAt: new Date(Date.now() + 60_000),
        rotationIdempotencyKeyHash: 'k', rotationRequestDigest: 'd',
      }).where(eq(nodes.id, node.node_id));
      expect((await end(ctx)).status).toBe(200);
      const [row] = await db.select().from(nodes).where(eq(nodes.id, node.node_id));
      expect(row).toMatchObject({
        previousTokenHash: null, previousTokenExpiresAt: null,
        rotationIdempotencyKeyHash: null, rotationRequestDigest: null, provenLiveAt: null,
      });
      expect(row.tokenHash).not.toBe(oldHash);
    });

    it(`${path} touches no other agent's direct node`, async () => {
      const ctx = await seed();
      const bobNode = await mintNodeToken(ctx.bob.token);
      const { sock } = await openSocket(bobNode);
      expect((await end(ctx)).status).toBe(200);
      expect(await wsAuth(bobNode.token)).toMatchObject({ ok: true });
      expect(sock.closed).toBe(false);
    });

    it(`${path} keeps the node token when the identity change does not apply`, async () => {
      const ctx = await seed();
      const node = await mintNodeToken(ctx.ada.token);
      const { sock } = await openSocket(node);
      expect((await end({ ...ctx, ada: { ...ctx.ada, id: 'agent_stale' } })).status).toBe(409);
      expect(await speak(node.token)).toBe(201);
      expect(sock.closed).toBe(false);
    });

    it.skipIf(Boolean(conformancePgDb()))(`${path} fences the node token in one D1 batch`, async () => {
      const ctx = await seed();
      const node = await mintNodeToken(ctx.ada.token);
      const batches = attachFakeBatch(stack, stack.runtime.deps.db);
      expect((await end(ctx)).status).toBe(200);
      const identity = batches.filter((batch) => batch.some((sql) => /insert into "agent_identity_audit"/i.test(sql)));
      expect(identity).toHaveLength(1);
      expect(identity[0].some((sql) => /^update "nodes" set/i.test(sql))).toBe(true);
      expect(await speak(node.token)).toBe(401);
    });

    it(`${path} refuses a node token mint that authenticated before it`, async () => {
      const ctx = await seed();
      await mintNodeToken(ctx.ada.token);
      const authenticate = stack.runtime.deps.auth.authenticate.bind(stack.runtime.deps.auth);
      let raced = false;
      stack.runtime.deps.auth.authenticate = async (args) => {
        const result = await authenticate(args);
        if (!raced && args.token === ctx.ada.token) {
          raced = true;
          expect((await end(ctx)).status).toBe(200);
        }
        return result;
      };
      const late = await post('/v1/agent/node-token', ctx.ada.token, {});
      expect(raced).toBe(true);
      expect(late.status).toBe(409);
      expect(((await late.json()) as Json).error.code).toBe('agent_identity_conflict');
    });
  }

  it('revoke-token refuses an HTTP recovery whose node token authenticated before it', async () => {
    const ctx = await seed();
    const node = await mintNodeToken(ctx.ada.token);
    const authenticate = stack.runtime.deps.auth.authenticate.bind(stack.runtime.deps.auth);
    let raced = false;
    stack.runtime.deps.auth.authenticate = async (args) => {
      const result = await authenticate(args);
      if (!raced && args.token === node.token) {
        raced = true;
        expect((await revoke(ctx)).status).toBe(200);
      }
      return result;
    };
    const recovered = await post('/v1/agents/ada/recover', node.token, { expected_agent_id: ctx.ada.id });
    expect(raced).toBe(true);
    expect(recovered.status).toBe(409);
  });

  it('revoke-token refuses a socket recovery sent before the host closed the socket', async () => {
    const ctx = await seed();
    const { sock, handle } = await openSocket(await mintNodeToken(ctx.ada.token));
    const recover = (id: string) => handle.handleMessage(JSON.stringify({
      v: 1, id, type: 'agent.recover', name: 'ada', expected_agent_id: ctx.ada.id, session_ref: 's1',
    }));
    await recover('before');
    expect(sock.received.find((frame) => frame.id === 'before')).toMatchObject({ type: 'reply', ok: true });
    const realtime = stack.runtime.realtime;
    const disconnectNode = realtime.disconnectNode.bind(realtime);
    realtime.disconnectNode = async (...args) => {
      await recover('between');
      return disconnectNode(...args);
    };
    expect((await revoke(ctx)).status).toBe(200);
    expect(sock.received.find((frame) => frame.id === 'between')).toMatchObject({ type: 'error', ok: false });
    expect(sock.closed).toBe(true);
  });

  for (const [path, end] of [['takeover', takeover], ['revoke-token', revoke]] as const) {
    for (const minter of ['shared', 'device'] as const) {
      it(`${path} takes the node and the agent offline (${minter} token socket)`, async () => {
        const ctx = await seed();
        const node = await mintNodeToken(await holderToken(ctx, minter));
        await openSocket(node);
        const db = stack.runtime.deps.db;
        const state = async () => {
          const [row] = await db.select({ status: nodes.status }).from(nodes).where(eq(nodes.id, node.node_id));
          const [agent] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, ctx.ada.id));
          return { node: row.status, agent: agent.status };
        };
        expect(await state()).toEqual({ node: 'online', agent: 'active' });
        expect((await end(ctx)).status).toBe(200);
        expect(await state()).toEqual({ node: 'offline', agent: 'offline' });
      });
    }
  }

  for (const [path, end] of [['takeover', takeover], ['revoke-token', revoke]] as const) {
    for (const guarded of [true, false]) {
      it(`${path} settles a ${guarded ? 'guarded' : 'legacy'} release the former holder never answered`, async () => {
        const ctx = await seed();
        await openSocket(await mintNodeToken(ctx.ada.token));
        const released = await post('/v1/agents/release', ctx.ws.workspaceKey, {
          name: 'ada', delete_agent: true, ...(guarded ? { expected_token_hash: await sha256Hex(ctx.ada.token) } : {}),
        });
        const { invocation_id, status } = await data(released);
        expect(status).toBe('dispatched');
        expect((await end(ctx)).status).toBe(200);
        const [row] = await stack.runtime.deps.db
          .select({ status: actionInvocations.status, error: actionInvocations.error, completedAt: actionInvocations.completedAt })
          .from(actionInvocations).where(eq(actionInvocations.id, invocation_id));
        expect(row).toMatchObject({ status: 'failed', error: 'agent_release_generation_conflict' });
        expect(row.completedAt).not.toBeNull();
        const [agent] = await stack.runtime.deps.db.select({ name: agents.name }).from(agents).where(eq(agents.id, ctx.ada.id));
        expect(agent.name).toBe('ada');
      });
    }

    it(`${path} sends nothing to a late socket before its token check settles`, async () => {
      const ctx = await seed();
      const auth = await wsAuth((await mintNodeToken(ctx.ada.token)).token);
      if (!auth.ok) throw new Error('node token did not authenticate');
      expect((await end(ctx)).status).toBe(200);
      const sock = new FakeSocket();
      attachAuthenticatedNodeSocket(stack.runtime.realtime, auth, sock);
      await stack.runtime.realtime.sendToProvider(ctx.ws.workspaceId, auth.node.id, 'default', {
        v: 1, type: 'action.invoke', invocation_id: 'inv_late', action: 'secret', input: {},
      });
      await stack.settle();
      // The check is a database read that settle() does not wait for.
      await vi.waitFor(() => expect(sock.closed).toBe(true));
      expect(sock.received).toEqual([]);
    });

    for (const guarded of [true, false]) {
      it(`${path} settles a ${guarded ? 'guarded' : 'legacy'} release sent but not yet recorded as dispatched`, async () => {
        const ctx = await seed();
        const { sock } = await openSocket(await mintNodeToken(ctx.ada.token));
        const realtime = stack.runtime.realtime;
        const method = guarded ? 'sendAuthorizedActionToProvider' : 'sendToProvider';
        const send = (realtime[method] as (...args: any[]) => Promise<boolean>).bind(realtime);
        let ended = 0;
        (realtime as any)[method] = async (...args: any[]) => {
          const sent = await send(...args);
          if (args[3]?.type === 'action.invoke' && !ended) {
            expect(sent).toBe(true);
            ended = (await end(ctx)).status;
          }
          return sent;
        };
        const released = await post('/v1/agents/release', ctx.ws.workspaceKey, {
          name: 'ada', delete_agent: true, ...(guarded ? { expected_token_hash: await sha256Hex(ctx.ada.token) } : {}),
        });
        expect(ended).toBe(200);
        expect(sock.ofType('action.invoke')).toHaveLength(1);
        expect(released.status).toBe(409);
        const rows = await stack.runtime.deps.db
          .select({ status: actionInvocations.status, error: actionInvocations.error })
          .from(actionInvocations).where(eq(actionInvocations.actionName, 'release'));
        expect(rows).toEqual([{ status: 'failed', error: 'agent_release_generation_conflict' }]);
        const [agent] = await stack.runtime.deps.db.select({ name: agents.name }).from(agents).where(eq(agents.id, ctx.ada.id));
        expect(agent.name).toBe('ada');
      });
    }

    it(`${path} answers a conflict for a legacy release whose send the host then refuses`, async () => {
      const ctx = await seed();
      await openSocket(await mintNodeToken(ctx.ada.token));
      const realtime = stack.runtime.realtime;
      const send = realtime.sendToProvider.bind(realtime);
      realtime.sendToProvider = async (...args) => {
        if (args[3].type !== 'action.invoke') return send(...args);
        expect((await end(ctx)).status).toBe(200);
        return false;
      };
      const released = await post('/v1/agents/release', ctx.ws.workspaceKey, { name: 'ada', delete_agent: true });
      expect(released.status).toBe(409);
      expect(await released.json()).toMatchObject({ error: { code: 'agent_release_generation_conflict' } });
    });

    it(`${path} settles a legacy release sent to the former holder just before its socket closes`, async () => {
      const ctx = await seed();
      await openSocket(await mintNodeToken(ctx.ada.token));
      const realtime = stack.runtime.realtime;
      const disconnectNode = realtime.disconnectNode.bind(realtime);
      let status: string | undefined;
      realtime.disconnectNode = async (...args) => {
        status ??= (await data(await post('/v1/agents/release', ctx.ws.workspaceKey, { name: 'ada', delete_agent: true }))).status;
        return disconnectNode(...args);
      };
      expect((await end(ctx)).status).toBe(200);
      expect(status).toBe('dispatched');
      const rows = await stack.runtime.deps.db
        .select({ status: actionInvocations.status, error: actionInvocations.error })
        .from(actionInvocations).where(eq(actionInvocations.actionName, 'release'));
      expect(rows).toEqual([{ status: 'failed', error: 'agent_release_generation_conflict' }]);
    });

    it(`${path} closes a socket that authenticated before it and attached after`, async () => {
      const ctx = await seed();
      const node = await mintNodeToken(ctx.ada.token);
      const auth = await wsAuth(node.token);
      if (!auth.ok) throw new Error('node token did not authenticate');
      expect((await end(ctx)).status).toBe(200);
      const sock = new FakeSocket();
      const handle = attachAuthenticatedNodeSocket(stack.runtime.realtime, auth, sock);
      await handle.handleMessage(JSON.stringify({
        v: 1, id: 'reg', type: 'node.register', node_id: node.node_id, name: `direct-${ctx.ada.id}`,
        capabilities: [], max_agents: 1, tags: [], version: 't', resume_cursor: null,
      }));
      await stack.settle();
      expect(sock.closed).toBe(true);
      await post('/v1/channels/ops/messages', ctx.bob.token, { text: 'after the fence' });
      await stack.settle();
      expect(JSON.stringify(sock.received)).not.toContain('after the fence');
    });
  }

  it('takeover lets the new holder mint a node token, connect and speak, and tells the former holder once', async () => {
    const ctx = await seed();
    const former = await mintNodeToken(ctx.ada.token);
    const { sock } = await openSocket(former);
    const taken = await takeover(ctx);
    expect(taken.status).toBe(200);
    expect(contextUpdatesOfType(sock, 'agent.identity_taken_over')).toHaveLength(1);
    expect(sock.closed).toBe(true);

    const fresh = await mintNodeToken((await data(taken)).token);
    expect(fresh.node_id).toBe(former.node_id);
    const next = await openSocket(fresh);
    expect(await speak(fresh.token)).toBe(201);
    expect(await speak(former.token)).toBe(401);
    await post('/v1/channels/ops/messages', ctx.bob.token, { text: 'for the new holder' });
    await stack.settle();
    expect(JSON.stringify(next.sock.received)).toContain('for the new holder');
    expect(JSON.stringify(sock.received)).not.toContain('for the new holder');
    const [agent] = await stack.runtime.deps.db.select({ origin: agents.originNodeId }).from(agents)
      .where(eq(agents.id, ctx.ada.id));
    expect(agent.origin).toBe(`node_direct_takeover_${ctx.ada.id}`);
  });

  it('refuses an upgraded legacy node token rotated away while its socket authenticates', async () => {
    await stack.close();
    stack = makeNodeStack({ credentialTagger: createCredentialTagSigner({ current: 'a', keys: { a: 'direct-node-fence-secret' } }) });
    const ctx = await seed();
    const node = await mintNodeToken(ctx.ada.token);
    expect(node.token).toMatch(/^nt_live_/);
    expect((await post('/v1/credentials/upgrade', node.token, {})).status).toBe(200);
    expect(await wsAuth(node.token)).toMatchObject({ ok: true }); // grace
    const db = stack.runtime.deps.db;
    const select = db.select.bind(db) as (...args: any[]) => any;
    let reads = 0;
    // Reads: the node by hash, the upgrade, its principal's hash, then the node by id.
    const racing = new Proxy(db, {
      get(target, key) {
        if (key !== 'select') return Reflect.get(target, key);
        return (...args: any[]) => {
          if (++reads === 4) {
            return {
              from: (table: any) => ({
                where: async (condition: any) => {
                  await target.update(nodes).set({ tokenHash: 'f'.repeat(64) }).where(eq(nodes.id, node.node_id));
                  return select(...args).from(table).where(condition);
                },
              }),
            };
          }
          return select(...args);
        };
      },
    });
    expect(await authenticateNodeWs({ auth: stack.runtime.deps.auth, db: racing } as never, node.token)).toMatchObject({ ok: false });
    expect(reads).toBeGreaterThanOrEqual(4);
  });

  it('still mints for the caller holding the grace slot after a concurrent rotation', async () => {
    const ctx = await seed();
    expect((await post('/v1/agents/ada/rotate-token', ctx.ada.token, {})).status).toBe(200);
    expect(await speak((await mintNodeToken(ctx.ada.token)).token)).toBe(201);
  });

  it('answers every concurrent mint of one holder, and the last one works', async () => {
    const ctx = await seed();
    const minted = await Promise.all([1, 2, 3].map(() => mintNodeToken(ctx.ada.token)));
    const statuses = await Promise.all(minted.map(({ token }) => speak(token)));
    expect(statuses.filter((status) => status === 201)).toHaveLength(1);
  });

  it('retries closing the former socket when the host fails to close it', async () => {
    const ctx = await seed();
    const { sock } = await openSocket(await mintNodeToken(ctx.ada.token));
    const realtime = stack.runtime.realtime;
    const disconnectNode = realtime.disconnectNode.bind(realtime);
    let calls = 0;
    realtime.disconnectNode = async (...args) => {
      calls += 1;
      if (calls === 1) throw new Error('host unavailable');
      return disconnectNode(...args);
    };
    expect((await takeover(ctx)).status).toBe(200);
    expect(calls).toBe(2);
    expect(sock.closed).toBe(true);
  });
});
