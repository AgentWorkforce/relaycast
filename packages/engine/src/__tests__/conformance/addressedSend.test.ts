import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { attachFakeBatch, makeNodeStack, createWorkspace, registerAgent, FakeSocket, type TestStack } from './harness.js';
import { agents, messages, nodes } from '../../db/tables.js';
import { addressSplits, SENDER_ADDRESS_METADATA_KEY } from '../../engine/address.js';
import { canonicalJson } from '../../engine/messageMetadata.js';
import { sha256Hex } from '../../lib/crypto.js';
import { buildIdempotencyStorageKey } from '../../middleware/idempotency.js';

type Json = Record<string, unknown>;

/**
 * POST /v1/dm with `address` — send a DM to `agent@machine`, where `machine` is
 * the agent's current broker node (by node name or machine_id), or `direct` for
 * a self-connected agent.
 */
describe('addressed send', () => {
  let stack: TestStack;
  let enrolledNodeTokens: Map<string, string>;
  beforeEach(() => {
    stack = makeNodeStack({ ttlMs: 60_000 });
    enrolledNodeTokens = new Map();
  });
  afterEach(async () => {
    await stack.close();
  });

  async function enrollBroker(
    ws: { workspaceKey: string; workspaceId: string },
    nodeId: string,
    name: string,
    machineId?: string,
    tags: string[] = [],
  ) {
    const tokenKey = `${ws.workspaceId}:${nodeId}`;
    const currentToken = enrolledNodeTokens.get(tokenKey);
    const enroll = await stack.app.request('/v1/nodes', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ws.workspaceKey}`,
        ...(currentToken ? { 'X-Relaycast-Node-Token': currentToken } : {}),
      },
      body: JSON.stringify({
        node_id: nodeId, name, ...(machineId ? { machine_id: machineId } : {}), tags,
        capabilities: ['spawn:claude'], max_agents: 4, version: 'test-node',
      }),
    });
    expect(enroll.status).toBe(201);
    const created = (await enroll.json()) as { data: { token: string } };
    enrolledNodeTokens.set(tokenKey, created.data.token);

    const sock = new FakeSocket();
    const handle = stack.runtime.realtime.attachNodeSocket(ws.workspaceId, nodeId, sock);
    await handle.handleMessage(JSON.stringify({
      v: 1, type: 'node.register', name, node_id: nodeId,
      capabilities: [{ name: 'spawn:claude', kind: 'capacity' }],
      max_agents: 4, tags: [], version: 'test-node', resume_cursor: null,
    }));
    await handle.handleMessage(JSON.stringify({
      v: 1, type: 'node.heartbeat', load: 0, active_agents: 0, handlers_live: true,
    }));
    return { sock, handle };
  }

  async function registerOnNode(node: Awaited<ReturnType<typeof enrollBroker>>, name: string) {
    await node.handle.handleMessage(JSON.stringify({
      v: 1, type: 'agent.register', name, resumable: true, session_ref: `sess-${name}`,
    }));
    const reply = node.sock.ofType('reply').at(-1) as { ok: boolean; data: { agent_id: string; token: string } };
    expect(reply?.ok).toBe(true);
    return { agentId: reply.data.agent_id, token: reply.data.token };
  }

  /** alice is self-connected; bob runs on broker node `laptop` (machine_id `mach-123`). */
  async function seed() {
    const ws = await createWorkspace(stack.app, 'address-ws');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const laptop = await enrollBroker(ws, 'node_laptop', 'laptop', 'mach-123');
    const bob = await registerOnNode(laptop, 'bob');
    return { ws, alice, bob, laptop };
  }

  function send(token: string, address: string, body: Json, headers: Record<string, string> = {}) {
    return stack.app.request('/v1/dm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
      body: JSON.stringify({ address, ...body }),
    });
  }

  function sendName(token: string, to: string, body: Json, headers: Record<string, string> = {}) {
    return stack.app.request(body.expected_recipient_id === undefined ? '/v1/dm' : '/v1/dm/guarded', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
      body: JSON.stringify({ to, ...body }),
    });
  }

  async function errorCode(res: Response) {
    return ((await res.json()) as { error: { code: string } }).error.code;
  }

  function deliveredDms(sock: FakeSocket) {
    return sock.ofType('deliver')
      .map((frame) => (frame as { payload?: { type?: string; data?: { message?: Json } } }).payload)
      .filter((payload) => payload?.type === 'dm.received')
      .map((payload) => payload!.data!.message!);
  }

  async function moveAgent(agentId: string, nodeId: string) {
    await stack.runtime.deps.db.update(agents).set({ locationNodeId: nodeId }).where(eq(agents.id, agentId));
  }

  it('reads every @ as a candidate agent/machine split', () => {
    expect(addressSplits('bob@laptop')).toEqual([{ agent: 'bob', machine: 'laptop' }]);
    expect(addressSplits('a@b@laptop')).toEqual([
      { agent: 'a', machine: 'b@laptop' },
      { agent: 'a@b', machine: 'laptop' },
    ]);
    expect(addressSplits('bob')).toEqual([]);
    expect(addressSplits('@laptop')).toEqual([]);
    expect(addressSplits('bob@')).toEqual([]);
  });

  it('resolves @ inside an agent name or a machine name, and rejects an ambiguous address', async () => {
    const { ws, alice } = await seed();
    const email = await enrollBroker(ws, 'node_email', 'ops@example.com', undefined);
    await registerOnNode(email, 'carol');
    const plain = await enrollBroker(ws, 'node_example', 'example.com', undefined);
    await registerOnNode(plain, 'dave@ops');

    expect((await send(alice.token, 'carol@ops@example.com', { text: 'machine has @' })).status).toBe(201);
    expect((await send(alice.token, 'dave@ops@example.com', { text: 'agent has @' })).status).toBe(201);
    await stack.settle();
    expect(deliveredDms(email.sock).map((message) => message.text)).toEqual(['machine has @']);
    expect(deliveredDms(plain.sock).map((message) => message.text)).toEqual(['agent has @']);

    // `x@ops@example.com` is agent `x` on `ops@example.com` or agent `x@ops`
    // on `example.com`; when both exist the address names neither.
    await registerOnNode(email, 'x');
    await registerOnNode(plain, 'x@ops');
    const ambiguous = await send(alice.token, 'x@ops@example.com', { text: 'which one?' });
    expect(ambiguous.status).toBe(400);
    expect(await errorCode(ambiguous)).toBe('ambiguous_address');
  });

  it('publishes a machine identifier without @ when the node has one', async () => {
    const { ws } = await seed();
    const node = await enrollBroker(ws, 'node_email_alias', 'ops@example.com', 'mach-ops');
    await registerOnNode(node, 'x');
    const res = await stack.app.request('/v1/agents/x', { headers: { authorization: `Bearer ${ws.workspaceKey}` } });
    expect(((await res.json()) as { data: Json }).data.address).toBe('x@mach-ops');
  });

  it('reserves `direct`: a broker named direct is addressed by machine_id, never @direct', async () => {
    const { ws, alice } = await seed();
    const node = await enrollBroker(ws, 'node_named_direct', 'direct', 'mach-d');
    await registerOnNode(node, 'erin');

    const res = await stack.app.request('/v1/agents/erin', { headers: { authorization: `Bearer ${ws.workspaceKey}` } });
    expect(((await res.json()) as { data: Json }).data.address).toBe('erin@mach-d');
    expect(await errorCode(await send(alice.token, 'erin@direct', { text: 'x' }))).toBe('address_not_found');
    expect((await send(alice.token, 'erin@mach-d', { text: 'x' })).status).toBe(201);
  });

  it('rolls back an addressed send when the agent moves between selection and commit', async () => {
    const { ws, alice, bob } = await seed();
    await enrollBroker(ws, 'node_desktop', 'desktop', 'mach-456');
    const sqlite = stack.runtime.handle.sqlite;
    let moved = false;
    attachFakeBatch(stack, stack.runtime.deps.db, async () => {
      if (moved) return;
      moved = true;
      sqlite.prepare('UPDATE agents SET location_node_id = ? WHERE id = ?').run('node_desktop', bob.agentId);
    });

    const res = await send(alice.token, 'bob@laptop', { text: 'raced' });
    expect(moved).toBe(true);
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe('address_not_found');
    expect(await stack.runtime.deps.db.select().from(messages).where(eq(messages.body, 'raced'))).toHaveLength(0);
  });

  it('refuses a guarded DM when a name changes owners before admission', async () => {
    const { ws, alice, bob } = await seed();
    const other = await registerAgent(stack.app, ws.workspaceKey, 'other');
    const sqlite = stack.runtime.handle.sqlite;
    let changed = false;
    attachFakeBatch(stack, stack.runtime.deps.db, async () => {
      if (changed) return;
      changed = true;
      sqlite.prepare('UPDATE agents SET name = ? WHERE id = ?').run('former-bob', bob.agentId);
      sqlite.prepare('UPDATE agents SET name = ? WHERE id = ?').run('bob', other.agentId);
    });

    const res = await sendName(alice.token, 'bob', {
      text: 'guarded secret', expected_recipient_id: bob.agentId,
    }, { 'Idempotency-Key': 'guarded-reassignment' });
    expect(changed).toBe(true);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('recipient_identity_mismatch');
    expect(await stack.runtime.deps.db.select().from(messages).where(eq(messages.body, 'guarded secret'))).toHaveLength(0);
  });

  it('rejects a wrong expected ID and a guard on the legacy path', async () => {
    const { alice, bob } = await seed();
    const body = { to: 'bob', text: 'private', expected_recipient_id: alice.agentId };
    const headers = { 'Idempotency-Key': 'guarded-wrong-id' };
    const oldPath = await stack.app.request('/v1/dm', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${alice.token}`, ...headers },
      body: JSON.stringify(body),
    });
    expect(await errorCode(oldPath)).toBe('invalid_request');
    const wrongId = await sendName(alice.token, 'bob', body, headers);
    expect(wrongId.status).toBe(409);
    expect(await errorCode(wrongId)).toBe('recipient_identity_mismatch');
    expect(await stack.runtime.deps.db.select().from(messages).where(eq(messages.body, 'private'))).toHaveLength(0);
    expect(bob.agentId).not.toBe(alice.agentId);
  });

  it('binds the expected ID to exact retries and replays after a later rename', async () => {
    const { alice, bob } = await seed();
    const headers = { 'Idempotency-Key': 'guarded-exact-retry' };
    const body = { text: 'stable', expected_recipient_id: bob.agentId };
    expect(await errorCode(await sendName(alice.token, 'bob', body))).toBe('invalid_request');
    const first = await sendName(alice.token, 'bob', body, headers);
    expect(first.status).toBe(201);
    const firstData = ((await first.json()) as { data: { id: string } }).data;
    await stack.runtime.deps.db.update(agents).set({ name: 'former-bob' }).where(eq(agents.id, bob.agentId));
    const retry = await sendName(alice.token, 'bob', body, headers);
    expect(retry.status).toBe(201);
    expect(((await retry.json()) as { data: { id: string } }).data.id).toBe(firstData.id);
    expect(await errorCode(await sendName(alice.token, 'bob', { ...body, expected_recipient_id: alice.agentId }, headers)))
      .toBe('idempotency_key_reused');
  });

  it('rejects a stale direct machine address when node.register changes its machine ID before admission', async () => {
    const { alice, bob } = await seed();
    const nodeId = `node_direct_${alice.agentId}`;
    await stack.runtime.deps.db.update(nodes).set({ machineId: 'old-machine' }).where(eq(nodes.id, nodeId));
    const sqlite = stack.runtime.handle.sqlite;
    let changed = false;
    attachFakeBatch(stack, stack.runtime.deps.db, async () => {
      if (changed) return;
      changed = true;
      sqlite.prepare('UPDATE nodes SET machine_id = ? WHERE id = ?').run('new-machine', nodeId);
    });

    const stale = await send(bob.token, 'alice@old-machine', { text: 'stale address' });
    expect(changed).toBe(true);
    expect(stale.status).toBe(404);
    expect(await errorCode(stale)).toBe('address_not_found');
    expect(await stack.runtime.deps.db.select().from(messages).where(eq(messages.body, 'stale address'))).toHaveLength(0);
    expect((await send(bob.token, 'alice@new-machine', { text: 'current address' })).status).toBe(201);
    expect((await send(bob.token, 'alice@direct', { text: 'legacy alias' })).status).toBe(201);
  });

  it('routes to the agent by node name and by machine_id, delivering on that machine', async () => {
    const { alice, laptop } = await seed();

    for (const address of ['bob@laptop', 'bob@mach-123']) {
      const res = await send(alice.token, address, { text: `hi via ${address}` });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { ok: boolean; data: { text: string } };
      expect(body.ok).toBe(true);
      expect(body.data.text).toBe(`hi via ${address}`);
    }

    await stack.settle();
    expect(deliveredDms(laptop.sock).map((message) => message.text))
      .toEqual(['hi via bob@laptop', 'hi via bob@mach-123']);
  });

  it('requires exactly one of to or address', async () => {
    const { alice } = await seed();
    for (const body of [{ text: 'x' }, { to: 'bob', address: 'bob@laptop', text: 'x' }]) {
      const res = await stack.app.request('/v1/dm', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${alice.token}` },
        body: JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('addresses agents without a broker as agent@direct', async () => {
    const { alice, bob } = await seed();
    expect((await send(bob.token, 'alice@direct', { text: 'to a self-connected agent' })).status).toBe(201);

    // `direct` never matches an agent that is on a broker.
    expect(await errorCode(await send(alice.token, 'bob@direct', { text: 'x' }))).toBe('address_not_found');
    // A self-connected agent is not on any named machine.
    expect(await errorCode(await send(bob.token, 'alice@laptop', { text: 'x' }))).toBe('address_not_found');
  });

  it('returns unique readable addresses at registration for direct nodes on one computer', async () => {
    const ws = await createWorkspace(stack.app, 'desktop-registration');
    const register = async (name: string, prefix: string) => {
      const response = await stack.app.request('/v1/agents', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
        body: JSON.stringify({ name, direct_machine_prefix: prefix }),
      });
      return { status: response.status, body: await response.json() as { data: { id: string; address: string } } };
    };
    const first = await register('desktop-one', 'khaliqs-macbook-pro');
    const second = await register('desktop-two', 'khaliqs-macbook-pro');
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.body.data.address).toBe(`desktop-one@khaliqs-macbook-pro-${first.body.data.id}`);
    expect(second.body.data.address).toBe(`desktop-two@khaliqs-macbook-pro-${second.body.data.id}`);
    expect(first.body.data.address).not.toBe(second.body.data.address);
    expect((await register('bad-prefix', 'Khaliq’s MacBook')).status).toBe(400);
  });

  it('publishes a direct node machine_id and keeps @direct as a delivery alias', async () => {
    const { ws, alice, bob } = await seed();
    const nodeId = `node_direct_${alice.agentId}`;
    const sock = new FakeSocket();
    const handle = stack.runtime.realtime.attachNodeSocket(ws.workspaceId, nodeId, sock);
    await handle.handleMessage(JSON.stringify({
      v: 1, type: 'node.register', node_id: nodeId, name: `direct-${alice.agentId}`,
      machine_id: 'khaliqs-macbook-pro-a1b2c3', capabilities: [], max_agents: 1,
      tags: ['implicit', 'direct', 'sdk'], version: 'relay-desktop/test',
    }));
    expect(sock.ofType('reply').at(-1)?.ok).toBe(true);
    const roster = await stack.app.request('/v1/agents', {
      headers: { authorization: `Bearer ${ws.workspaceKey}` },
    });
    expect(JSON.stringify(await roster.json())).toContain('alice@khaliqs-macbook-pro-a1b2c3');
    expect((await send(bob.token, 'alice@khaliqs-macbook-pro-a1b2c3', { text: 'new address' })).status).toBe(201);
    expect((await send(bob.token, 'alice@direct', { text: 'old address' })).status).toBe(201);
    await handle.handleMessage(JSON.stringify({
      v: 1, type: 'node.register', node_id: nodeId, name: `direct-${alice.agentId}`,
      machine_id: 'khaliqs-macbook-pro-a1b2c3', capabilities: [], max_agents: 1,
      tags: ['implicit', 'direct', 'sdk'], version: 'relay-desktop/test',
    }));
    expect((await send(bob.token, 'alice@khaliqs-macbook-pro-a1b2c3', { text: 'after restart' })).status).toBe(201);
  });

  it('publishes a replyable legacy alias for a direct machine ID containing @', async () => {
    const { ws, alice, bob } = await seed();
    const nodeId = `node_direct_${alice.agentId}`;
    await stack.runtime.deps.db.update(nodes).set({ machineId: 'ops@example.com' }).where(eq(nodes.id, nodeId));
    const example = await enrollBroker(ws, 'node_example', 'example.com');
    await registerOnNode(example, 'alice@ops');

    const roster = await stack.app.request('/v1/agents', {
      headers: { authorization: `Bearer ${ws.workspaceKey}` },
    });
    const entries = ((await roster.json()) as { data: Array<{ name: string; address: string }> }).data;
    expect(entries.find((entry) => entry.name === 'alice')?.address).toBe('alice@direct');
    expect(await errorCode(await send(bob.token, 'alice@ops@example.com', { text: 'ambiguous' })))
      .toBe('ambiguous_address');
    expect((await send(bob.token, 'alice@direct', { text: 'replyable' })).status).toBe(201);
  });

  it('rejects addresses that do not match the agent, without revealing which part failed', async () => {
    const { ws, alice } = await seed();
    for (const address of ['bob@desktop', 'carol@laptop', 'Bob@laptop', 'bob@Laptop', ' bob@laptop']) {
      const res = await send(alice.token, address, { text: 'x' });
      expect(res.status, address).toBe(404);
      expect(await errorCode(res)).toBe('address_not_found');
    }

    const deleted = await stack.app.request('/v1/agents/bob', {
      method: 'DELETE', headers: { authorization: `Bearer ${ws.workspaceKey}` },
    });
    expect(deleted.status).toBe(204);
    expect(await errorCode(await send(alice.token, 'bob@laptop', { text: 'x' }))).toBe('address_not_found');
  });

  it('rejects malformed addresses and missing text', async () => {
    const { alice } = await seed();
    for (const address of ['bob', '@laptop', 'bob@']) {
      const res = await send(alice.token, address, { text: 'x' });
      expect(res.status, address).toBe(400);
      expect(await errorCode(res)).toBe('invalid_address');
    }
    expect((await send(alice.token, 'bob@laptop', {})).status).toBe(400);
  });

  it('follows the agent when it moves: the old address fails, the new one routes', async () => {
    const { ws, alice, bob } = await seed();
    const desktop = await enrollBroker(ws, 'node_desktop', 'desktop', 'mach-456');
    await moveAgent(bob.agentId, 'node_desktop');

    expect(await errorCode(await send(alice.token, 'bob@laptop', { text: 'stale' }))).toBe('address_not_found');
    expect((await send(alice.token, 'bob@desktop', { text: 'moved' })).status).toBe(201);
    await stack.settle();
    expect(deliveredDms(desktop.sock).map((message) => message.text)).toEqual(['moved']);
  });

  it('queues for an offline machine and redelivers with the sender address on reconnect', async () => {
    const { ws, alice, bob, laptop } = await seed();
    await laptop.handle.handleClose();
    expect((await send(alice.token, 'bob@laptop', { text: 'while offline' })).status).toBe(201);

    const reconnected = await enrollBroker(ws, 'node_laptop', 'laptop', 'mach-123');
    await reconnected.handle.handleMessage(JSON.stringify({
      v: 1, type: 'inventory.sync', agents: [{ agent_id: bob.agentId, name: 'bob', session_ref: 'sess-bob' }],
    }));
    await stack.settle();
    expect(deliveredDms(reconnected.sock)).toEqual([
      expect.objectContaining({ text: 'while offline', agent_address: 'alice@direct' }),
    ]);
  });

  describe('cloud sandboxes', () => {
    // Cloud enrolls a sandbox as a broker node named `fleet-ensure-<id>` with
    // server-owned `cloud:*` tags and no machine_id, and tears it down by
    // deleting the node row, which nulls its agents' location.
    const SANDBOX = 'fleet-ensure-3f9a1c2d';

    async function seedSandbox() {
      const { ws, alice, bob } = await seed();
      const sandbox = await enrollBroker(ws, 'node_sandbox', SANDBOX, undefined,
        ['cloud:sandbox-provider:daytona', 'cloud:sandbox-id:sbx_123']);
      await sandbox.handle.handleMessage(JSON.stringify({
        v: 1, type: 'agent.register', name: 'worker', resumable: true, session_ref: 'sess-worker',
      }));
      const reply = sandbox.sock.ofType('reply').at(-1) as { ok: boolean; data: { token: string } };
      expect(reply?.ok).toBe(true);
      return { ws, alice, bob, sandbox, worker: { token: reply.data.token } };
    }

    async function addressOf(ws: { workspaceKey: string }, name: string) {
      const res = await stack.app.request(`/v1/agents/${name}`, {
        headers: { authorization: `Bearer ${ws.workspaceKey}` },
      });
      return ((await res.json()) as { data: Json }).data.address;
    }

    it('addresses a sandboxed agent by its sandbox node name, both ways', async () => {
      const { ws, alice, sandbox, worker } = await seedSandbox();
      expect(await addressOf(ws, 'worker')).toBe(`worker@${SANDBOX}`);

      expect((await send(alice.token, `worker@${SANDBOX}`, { text: 'into the sandbox' })).status).toBe(201);
      await stack.settle();
      expect(deliveredDms(sandbox.sock).map((message) => message.text)).toEqual(['into the sandbox']);

      // Out of the sandbox, carrying the sandbox address for the reply.
      const res = await send(worker.token, 'alice@direct', { text: 'from the sandbox' });
      expect(((await res.json()) as { data: { message: Json } }).data.message.agent_address)
        .toBe(`worker@${SANDBOX}`);
      // Server-owned cloud tags are not machine names.
      expect(await errorCode(await send(alice.token, 'worker@sbx_123', { text: 'x' }))).toBe('address_not_found');
    });

    it('leaves a torn-down sandbox agent with no address instead of falling back to direct', async () => {
      const { ws, alice } = await seedSandbox();
      await stack.runtime.deps.db.delete(nodes).where(eq(nodes.id, 'node_sandbox'));

      expect(await addressOf(ws, 'worker')).toBeNull();
      for (const address of [`worker@${SANDBOX}`, 'worker@direct']) {
        expect(await errorCode(await send(alice.token, address, { text: 'x' })), address).toBe('address_not_found');
      }
    });

    it('sends from an unhosted agent without an agent_address', async () => {
      const { ws, alice, bob } = await seedSandbox();
      await stack.runtime.deps.db.update(agents).set({ locationNodeId: null }).where(eq(agents.id, bob.agentId));
      const res = await send(bob.token, 'alice@direct', { text: 'from nowhere' });
      expect(res.status).toBe(201);
      expect(((await res.json()) as { data: { message: Json } }).data.message).not.toHaveProperty('agent_address');
      void ws; void alice;
    });
  });

  describe('idempotent retries', () => {
    it('replays an accepted send even after the agent moves', async () => {
      const { ws, alice, bob } = await seed();
      const key = { 'Idempotency-Key': 'retry-1' };
      const first = await send(alice.token, 'bob@laptop', { text: 'once' }, key);
      expect(first.status).toBe(201);
      const firstId = ((await first.json()) as { data: { id: string } }).data.id;

      await enrollBroker(ws, 'node_desktop', 'desktop', 'mach-456');
      await moveAgent(bob.agentId, 'node_desktop');

      const retry = await send(alice.token, 'bob@laptop', { text: 'once' }, key);
      expect(retry.status).toBe(201);
      expect(((await retry.json()) as { data: { id: string } }).data.id).toBe(firstId);

      const sent = await stack.runtime.deps.db.select().from(messages).where(eq(messages.body, 'once'));
      expect(sent).toHaveLength(1);
    });

    it('rejects reusing a key for a different address or for a send by name', async () => {
      const { alice } = await seed();
      const key = { 'Idempotency-Key': 'retry-2' };
      expect((await send(alice.token, 'bob@laptop', { text: 'same' }, key)).status).toBe(201);

      const otherAddress = await send(alice.token, 'bob@mach-123', { text: 'same' }, key);
      expect(otherAddress.status).toBe(409);
      expect(await errorCode(otherAddress)).toBe('idempotency_key_reused');

      const viaDm = await stack.app.request('/v1/dm', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${alice.token}`, ...key },
        body: JSON.stringify({ to: 'bob', text: 'same' }),
      });
      expect(viaDm.status).toBe(409);
    });

    it('does not record a failed resolution, so a later send with the key can succeed', async () => {
      const { alice } = await seed();
      const key = { 'Idempotency-Key': 'retry-3' };
      expect((await send(alice.token, 'bob@desktop', { text: 'x' }, key)).status).toBe(404);
      // Nothing was accepted under the key yet, so a valid address is not a reuse conflict.
      expect((await send(alice.token, 'bob@laptop', { text: 'x' }, key)).status).toBe(201);
    });

    it('replays equivalent nested metadata regardless of object key order', async () => {
      const { ws, alice } = await seed();
      const idempotencyKey = 'retry-canonical-data';
      const key = { 'Idempotency-Key': idempotencyKey };
      const originalData = { outer: { beta: 2, alpha: 1 }, tail: true };
      const first = await send(alice.token, 'bob@laptop', {
        text: 'same metadata',
        data: originalData,
      }, key);
      expect(first.status).toBe(201);
      const firstId = ((await first.json()) as { data: { id: string } }).data.id;

      const storageKey = await buildIdempotencyStorageKey(
        ws.workspaceId, alice.agentId, 'dm:direct', idempotencyKey,
      );
      const storedRaw = await stack.runtime.deps.kv.get(storageKey);
      const stored = JSON.parse(storedRaw!) as { fingerprint: string; fingerprints: string[] };
      const legacyFingerprint = JSON.stringify({
        to: 'bob@laptop', address: 'bob@laptop', text: 'same metadata',
        data_sha256: await sha256Hex(JSON.stringify(originalData)),
      });
      const canonicalFingerprint = JSON.stringify({
        to: 'bob@laptop', address: 'bob@laptop', text: 'same metadata',
        data_sha256: await sha256Hex(canonicalJson(originalData)),
      });
      // This is the exact comparison the prior engine performs after rollback.
      expect(stored.fingerprint).toBe(legacyFingerprint);
      expect(stored.fingerprints).toEqual([canonicalFingerprint]);

      const replay = await send(alice.token, 'bob@laptop', {
        text: 'same metadata',
        data: { tail: true, outer: { alpha: 1, beta: 2 } },
      }, key);
      expect(replay.status).toBe(201);
      expect(((await replay.json()) as { data: { id: string } }).data.id).toBe(firstId);
      expect(await stack.runtime.deps.db.select().from(messages)).toHaveLength(1);
    });
  });

  describe('address discovery', () => {
    it('reports each agent\'s address on agent resources', async () => {
      const { ws, bob } = await seed();
      const auth = { authorization: `Bearer ${ws.workspaceKey}` };

      const list = (await (await stack.app.request('/v1/agents', { headers: auth })).json()) as { data: Json[] };
      expect(Object.fromEntries(list.data.map((agent) => [agent.name, agent.address])))
        .toMatchObject({ alice: 'alice@direct', bob: 'bob@laptop' });

      const one = (await (await stack.app.request('/v1/agents/bob', { headers: auth })).json()) as { data: Json };
      expect(one.data.address).toBe('bob@laptop');

      const self = (await (await stack.app.request('/v1/agent', {
        headers: { authorization: `Bearer ${bob.token}` },
      })).json()) as { data: Json };
      expect(self.data.address).toBe('bob@laptop');

      const patched = (await (await stack.app.request('/v1/agents/bob', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...auth },
        body: JSON.stringify({ persona: 'reviewer' }),
      })).json()) as { data: Json };
      expect(patched.data.address).toBe('bob@laptop');
    });

    it('carries the sender address on the DM response, live delivery, and history, and it round-trips', async () => {
      const { alice, bob, laptop } = await seed();
      const res = await send(alice.token, 'bob@laptop', { text: 'reply to me' });
      const sent = (await res.json()) as { data: { conversation_id: string; message: Json } };
      expect(sent.data.message.agent_address).toBe('alice@direct');

      await stack.settle();
      const [delivered] = deliveredDms(laptop.sock);
      expect(delivered.agent_address).toBe('alice@direct');

      const queued = (await (await stack.app.request('/v1/deliveries', {
        headers: { authorization: `Bearer ${bob.token}` },
      })).json()) as { data: Array<{ message: Json }> };
      expect(queued.data[0].message.agent_address).toBe('alice@direct');

      const history = (await (await stack.app.request(`/v1/dm/${sent.data.conversation_id}/messages`, {
        headers: { authorization: `Bearer ${bob.token}` },
      })).json()) as { data: Json[] };
      expect(history.data[0].agent_address).toBe('alice@direct');

      // The recipient can answer on the address it was handed.
      expect((await send(bob.token, delivered.agent_address as string, { text: 'got it' })).status).toBe(201);
    });

    it('keeps the server-owned address out of public metadata and ignores a caller-supplied one', async () => {
      const { alice } = await seed();
      const res = await send(alice.token, 'bob@laptop', {
        text: 'spoof',
        data: { [SENDER_ADDRESS_METADATA_KEY]: 'mallory@elsewhere', topic: 'x' },
      });
      const message = ((await res.json()) as { data: { message: Json } }).data.message;
      expect(message.agent_address).toBe('alice@direct');
      expect(message.metadata).toEqual({ topic: 'x', injection_mode: 'wait' });
    });

    it.each([
      { description: 'server metadata', data: { topic: 'thread' } },
      {
        description: 'a spoofed sender address',
        data: { [SENDER_ADDRESS_METADATA_KEY]: 'mallory@elsewhere', topic: 'thread' },
      },
    ])('carries the thread reply sender address with $description', async ({ data }) => {
      const { ws, alice, bob } = await seed();
      const dm = await send(alice.token, 'bob@laptop', { text: 'reply to me' });
      expect(dm.status).toBe(201);
      const sent = (await dm.json()) as { data: { message: { id: string } } };
      const sessionRef = 'thread-reply-sender-address';

      const response = await stack.app.request(`/v1/messages/${sent.data.message.id}/replies`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bob.token}` },
        body: JSON.stringify({ text: 'ownership proof', data: { ...data, session_ref: sessionRef } }),
      });
      expect(response.status).toBe(201);
      const reply = (await response.json()) as { data: Json };
      expect(reply.data.agent_address).toBe('bob@laptop');
      expect(reply.data.metadata).toEqual({ topic: 'thread', session_ref: sessionRef });

      const queued = (await (await stack.app.request('/v1/deliveries', {
        headers: { authorization: `Bearer ${alice.token}` },
      })).json()) as { data: Array<{ message: Json }> };
      expect(queued.data).toHaveLength(1);
      expect(queued.data[0].message.agent_address).toBe('bob@laptop');

      const thread = (await (await stack.app.request(`/v1/messages/${sent.data.message.id}/replies`, {
        headers: { authorization: `Bearer ${alice.token}` },
      })).json()) as { data: { parent: Json; replies: Json[] } };
      expect(thread.data.parent.agent_address).toBe('alice@direct');
      expect(thread.data.parent.metadata).not.toHaveProperty(SENDER_ADDRESS_METADATA_KEY);
      expect(thread.data.replies[0].agent_address).toBe('bob@laptop');
      expect(thread.data.replies[0].metadata).toEqual({ topic: 'thread', session_ref: sessionRef });

      const read = await stack.app.request(`/v1/messages/${reply.data.id}`, {
        headers: { authorization: `Bearer ${alice.token}` },
      });
      expect(read.status).toBe(200);
      const message = (await read.json()) as { data: Json };
      expect(message.data.agent_address).toBe('bob@laptop');
      expect(message.data.metadata).not.toHaveProperty(SENDER_ADDRESS_METADATA_KEY);

      const session = await stack.app.request(`/v1/sessions/${sessionRef}/messages`, {
        headers: { authorization: `Bearer ${ws.workspaceKey}` },
      });
      expect(session.status).toBe(200);
      const sessionBody = (await session.json()) as { data: { messages: Json[] } };
      expect(sessionBody.data.messages).toEqual([
        expect.objectContaining({
          id: reply.data.id,
          agent_address: 'bob@laptop',
          text: 'ownership proof',
        }),
      ]);
      expect(sessionBody.data.messages[0]?.metadata).not.toHaveProperty(SENDER_ADDRESS_METADATA_KEY);
    });

    it('omits the sender address for an unhosted thread reply', async () => {
      const { alice, bob } = await seed();
      const parentResponse = await send(alice.token, 'bob@laptop', { text: 'reply to me' });
      expect(parentResponse.status).toBe(201);
      const parent = (await parentResponse.json()) as { data: { message: { id: string } } };

      await stack.runtime.deps.db.update(agents)
        .set({ locationNodeId: null })
        .where(eq(agents.id, bob.agentId));

      const response = await stack.app.request(`/v1/messages/${parent.data.message.id}/replies`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bob.token}` },
        body: JSON.stringify({ text: 'from nowhere' }),
      });
      expect(response.status).toBe(201);
      const reply = (await response.json()) as { data: Json };
      expect(reply.data).not.toHaveProperty('agent_address');
    });
  });
});
