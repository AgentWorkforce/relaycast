import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { agentIdentityAudit, agentRecoveryCredentials, agents, nodes } from '../../db/tables.js';
import * as sqlx from '../../db/sqlx.js';
import { sha256Hex } from '../../lib/crypto.js';
import { DESKTOP_OWNER_RECOVERY_AUDIT_KEY, RELEASED_AGENT_STATUS, updateAgentById } from '../../engine/agent.js';
import { conformancePgDb } from './pgMode.js';
import type { PostgresEngineDb } from '../../adapters/postgres/engineDb.js';
import {
  attachDirectNodeSocket,
  attachFakeBatch,
  contextUpdatesOfType,
  createWorkspace,
  failOnExecute,
  FakeSocket,
  makeNodeStack,
  registerAgent,
  type TestStack,
} from './harness.js';

describe('explicit agent identity recovery', () => {
  let stack: TestStack;

  beforeEach(() => { stack = makeNodeStack(); });
  afterEach(() => stack.close());

  function post(
    path: string,
    token: string,
    body: Record<string, unknown>,
  ): Promise<Response> {
    return stack.app.request(path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-relaycast-origin-actor': 'conformance/operator/test',
      },
      body: JSON.stringify(body),
    });
  }

  async function authenticate(token: string): Promise<Response> {
    return stack.app.request('/v1/agent', {
      headers: { authorization: `Bearer ${token}` },
    });
  }

  async function responseToken(response: Response): Promise<string> {
    const body = await response.json() as { data?: { token?: string } };
    return body.data?.token ?? '';
  }

  const desktopBinding = { source: 'relay-desktop', session_kind: 'codex', session_id: 'session' };

  async function ownerlessDesktop(
    workspaceName: string,
    sessionId = desktopBinding.session_id,
    binding: Record<string, unknown> = {},
  ) {
    const workspace = await createWorkspace(stack.app, workspaceName);
    const registration = await post('/v1/agents', workspace.workspaceKey, {
      name: 'codex-incumbent',
      direct_machine_prefix: 'original-machine',
      metadata: { ...desktopBinding, session_id: sessionId, ...binding, objective: 'keep this' },
    });
    expect(registration.status).toBe(201);
    const { data: { id, token } } = await registration.json() as { data: { id: string; token: string } };
    const path = '/v1/agents/codex-incumbent/desktop-owner-recovery';
    const body = {
      expected_agent_id: id,
      expected_address: `codex-incumbent@original-machine-${id}`,
      expected_session_id: desktopBinding.session_id,
      expected_workspace_id: workspace.workspaceId,
      cloud_user_id: 'original-owner',
      cloud_workspace_id: 'cloud-workspace',
    };
    return { workspace, id, token, path, body };
  }

  it('restores the owner of the exact Codex registration once and retains its DM history', async () => {
    const { workspace, id, token, path, body } = await ownerlessDesktop('codex-owner-recovery');
    const peer = await registerAgent(stack.app, workspace.workspaceKey, 'desktop-peer');
    const message = await post('/v1/dm', peer.token, { to: 'codex-incumbent', text: 'Earlier desktop message' });
    expect(message.status).toBe(201);
    const { data: prior } = await message.json() as { data: { id: string; conversation_id: string } };
    expect((await post(path, token, body)).status).toBeGreaterThanOrEqual(400);
    for (const mismatch of [
      { expected_agent_id: 'different-agent' },
      { expected_address: 'codex-incumbent@other-machine' },
      { expected_session_id: 'different-session' },
      { expected_workspace_id: 'different-workspace' },
    ]) {
      expect((await post(path, workspace.workspaceKey, { ...body, ...mismatch })).status).toBe(409);
    }
    const db = stack.runtime.deps.db;
    const [{ metadata: before }] = await db.select().from(agents).where(eq(agents.id, id));
    await db.update(agents).set({ metadata: { ...before, cloud_user_id: 'different-owner' } }).where(eq(agents.id, id));
    expect((await post(path, workspace.workspaceKey, body)).status).toBe(409);
    await db.update(agents).set({ metadata: before }).where(eq(agents.id, id));
    expect(await db.select().from(agentIdentityAudit).where(eq(agentIdentityAudit.agentId, id))).toEqual([]);

    const attempts = await Promise.all([
      post(path, workspace.workspaceKey, body),
      post(path, workspace.workspaceKey, body),
    ]);
    expect(attempts.map(response => response.status)).toEqual([200, 200]);
    const receipts = await Promise.all(attempts.map(response => response.json() as Promise<{
      data: { agent_id: string; recovered: boolean; audit_id?: string };
    }>));
    expect(receipts.map(({ data }) => data.recovered).sort()).toEqual([false, true]);
    const auditId = receipts.find(({ data }) => data.recovered)?.data.audit_id;
    expect(auditId).toBeTruthy();
    expect((await post(path, workspace.workspaceKey, { ...body, cloud_user_id: 'different-owner' })).status).toBe(409);

    const auth = await authenticate(token);
    expect(auth.status).toBe(200);
    await expect(auth.json()).resolves.toMatchObject({ data: {
      id, address: body.expected_address, metadata: {
        ...desktopBinding, objective: 'keep this', owner_hash: await sha256Hex('original-owner'),
        cloud_user_id: 'original-owner', cloud_workspace_id: 'cloud-workspace',
      },
    } });
    const history = await stack.app.request(`/v1/dm/${prior.conversation_id}/messages`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(history.status).toBe(200);
    await expect(history.json()).resolves.toMatchObject({ data: [
      { id: prior.id, text: 'Earlier desktop message' },
    ] });
    expect(await db.select().from(agentIdentityAudit).where(eq(agentIdentityAudit.agentId, id)))
      .toEqual([expect.objectContaining({ id: auditId, action: 'desktop_owner_recovered', authority: 'workspace_admin' })]);
  });

  it('matches the stored session kind exactly for recovery and replay', async () => {
    const { workspace, id, token, path, body } = await ownerlessDesktop('antigravity-owner-recovery', undefined, { session_kind: 'antigravity' });
    const db = stack.runtime.deps.db;
    const agentRow = async () => (await db.select({ metadata: agents.metadata }).from(agents).where(eq(agents.id, id)))[0];
    const auditRows = () => db.select().from(agentIdentityAudit).where(eq(agentIdentityAudit.agentId, id));
    const before = await agentRow();

    // Invalid kinds are refused before any lookup.
    for (const expected_session_kind of ['', 'k'.repeat(65), null, 7]) {
      expect((await post(path, workspace.workspaceKey, { ...body, expected_session_kind })).status).toBe(400);
    }
    // Omission means codex, which this registration is not; a different kind conflicts.
    for (const kind of [{}, { expected_session_kind: 'codex' }, { expected_session_kind: 'Antigravity' }]) {
      const response = await post(path, workspace.workspaceKey, { ...body, ...kind });
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: { code: 'desktop_owner_conflict' } });
    }
    expect(await agentRow()).toEqual(before);
    expect(await auditRows()).toEqual([]);

    const matching = { ...body, expected_session_kind: 'antigravity' };
    const recovered = await post(path, workspace.workspaceKey, matching);
    expect(recovered.status).toBe(200);
    const { data: receipt } = await recovered.json() as { data: { recovered: boolean; audit_id: string } };
    expect(receipt.recovered).toBe(true);
    await expect(post(path, workspace.workspaceKey, matching).then(response => response.json()))
      .resolves.toMatchObject({ data: { agent_id: id, recovered: false } });
    const after = await agentRow();
    // A replay with an omitted or different kind is refused and changes nothing.
    for (const kind of [{}, { expected_session_kind: 'codex' }]) {
      expect((await post(path, workspace.workspaceKey, { ...body, ...kind })).status).toBe(409);
    }
    expect(await agentRow()).toEqual(after);
    const auth = await authenticate(token);
    await expect(auth.json()).resolves.toMatchObject({ data: { id, metadata: {
      ...desktopBinding, session_kind: 'antigravity', cloud_user_id: 'original-owner',
      [DESKTOP_OWNER_RECOVERY_AUDIT_KEY]: receipt.audit_id,
    } } });
    expect(await auditRows()).toEqual([expect.objectContaining({
      id: receipt.audit_id,
      reason: 'restore historical ownership of an existing Desktop registration',
    })]);
  });

  it('never defaults a missing stored session kind', async () => {
    const { workspace, id, path, body } = await ownerlessDesktop('kindless-owner-recovery', undefined, { session_kind: undefined });
    const db = stack.runtime.deps.db;
    const [{ metadata: before }] = await db.select({ metadata: agents.metadata }).from(agents).where(eq(agents.id, id));
    expect(before).not.toHaveProperty('session_kind');
    for (const kind of [{}, { expected_session_kind: 'codex' }]) {
      expect((await post(path, workspace.workspaceKey, { ...body, ...kind })).status).toBe(409);
    }
    expect((await db.select({ metadata: agents.metadata }).from(agents).where(eq(agents.id, id)))[0].metadata).toEqual(before);
    expect(await db.select().from(agentIdentityAudit).where(eq(agentIdentityAudit.agentId, id))).toEqual([]);
  });

  it('never matches the serialized text of a stored kind or session that is not a string', async () => {
    const db = stack.runtime.deps.db;
    for (const [index, { binding, expected }] of [
      { binding: { session_kind: ['antigravity'] }, expected: { expected_session_kind: '["antigravity"]' } },
      { binding: { session_kind: { kind: 'codex' } }, expected: { expected_session_kind: '{"kind":"codex"}' } },
      { binding: { session_kind: 7 }, expected: { expected_session_kind: '7' } },
      { binding: { session_kind: true }, expected: { expected_session_kind: 'true' } },
      { binding: { session_id: ['session'] }, expected: { expected_session_id: '["session"]' } },
      { binding: { session_id: 7 }, expected: { expected_session_id: '7' } },
    ].entries()) {
      const { workspace, id, path, body } = await ownerlessDesktop(`non-string-binding-${index}`, undefined, binding);
      const [{ metadata: before }] = await db.select({ metadata: agents.metadata }).from(agents).where(eq(agents.id, id));
      expect(before).toMatchObject(binding);
      expect((await post(path, workspace.workspaceKey, { ...body, ...expected })).status).toBe(409);
      expect((await db.select({ metadata: agents.metadata }).from(agents).where(eq(agents.id, id)))[0].metadata).toEqual(before);
      expect(await db.select().from(agentIdentityAudit).where(eq(agentIdentityAudit.agentId, id))).toEqual([]);
    }
  });

  it('rejects a stale conflicting binding atomically and permits unrelated metadata edits', async () => {
    const { workspace, id, token, path, body } = await ownerlessDesktop('codex-owner-stale-edit', 'previous-session');
    const db = stack.runtime.deps.db;
    const [{ metadata: stale }] = await db.select().from(agents).where(eq(agents.id, id));
    await updateAgentById(db, workspace.workspaceId, id, { metadata: { ...stale, ...desktopBinding } });
    const recovery = await post(path, workspace.workspaceKey, body);
    expect(recovery.status).toBe(200);
    const { data: { audit_id: auditId } } = await recovery.json() as { data: { audit_id: string } };

    await expect(updateAgentById(db, workspace.workspaceId, id, {
      persona: 'reject the entire write', metadata: { ...stale, objective: 'stale objective' },
    })).rejects.toMatchObject({ code: 'desktop_owner_conflict', status: 409 });

    const patchMetadata = (metadata: Record<string, unknown>) =>
      stack.app.request('/v1/agents/codex-incumbent', {
        method: 'PATCH',
        headers: { authorization: `Bearer ${workspace.workspaceKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ metadata }),
      });
    for (const metadata of [{ source: 'other-source' }, { session_kind: null }, { session_id: 'other-session' }]) {
      const response = await patchMetadata(metadata);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: { code: 'desktop_owner_conflict' } });
    }
    expect((await patchMetadata({ ...desktopBinding, objective: 'matching binding' })).status).toBe(200);

    // An in-flight PATCH can carry an older snapshot without requesting a binding change.
    await expect(updateAgentById(db, workspace.workspaceId, id, {
      metadata: { ...stale, objective: 'fresh objective' },
      metadataPatch: { objective: 'fresh objective' },
    })).resolves.toMatchObject({ metadata: { ...desktopBinding, objective: 'fresh objective' } });
    // A metadata replacement that omits the binding still preserves it.
    await updateAgentById(db, workspace.workspaceId, id, { metadata: { objective: 'replacement objective' } });
    const auth = await authenticate(token);
    await expect(auth.json()).resolves.toMatchObject({ data: {
      id, address: body.expected_address, persona: null, metadata: {
        ...desktopBinding, objective: 'replacement objective', cloud_user_id: 'original-owner',
        [DESKTOP_OWNER_RECOVERY_AUDIT_KEY]: auditId,
      },
    } });
    expect(await db.select().from(agentIdentityAudit).where(eq(agentIdentityAudit.agentId, id)))
      .toEqual([expect.objectContaining({ id: auditId, sessionRef: desktopBinding.session_id })]);
  });

  it('commits one owner and one audit when distinct owners recover concurrently', async () => {
    const { workspace, id, token, path, body } = await ownerlessDesktop('codex-owner-race');
    const owners = ['owner-first', 'owner-second'];
    const responses = await Promise.all(owners.map(cloud_user_id => post(path, workspace.workspaceKey, { ...body, cloud_user_id })));
    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
    const winningIndex = responses.findIndex(response => response.status === 200);
    const { data: receipt } = await responses[winningIndex].json() as { data: { recovered: boolean; audit_id: string } };
    expect(receipt.recovered).toBe(true);
    const ownerHash = await sha256Hex(owners[winningIndex]);
    const auth = await authenticate(token);
    await expect(auth.json()).resolves.toMatchObject({ data: { id, metadata: {
      ...desktopBinding, cloud_user_id: owners[winningIndex], owner_hash: ownerHash,
      [DESKTOP_OWNER_RECOVERY_AUDIT_KEY]: receipt.audit_id,
    } } });
    expect(await stack.runtime.deps.db.select().from(agentIdentityAudit).where(eq(agentIdentityAudit.agentId, id)))
      .toEqual([expect.objectContaining({ id: receipt.audit_id, actor: `desktop-owner:${ownerHash}` })]);
  });

  const auditModes = conformancePgDb() ? ['transaction'] : ['transaction', 'D1-style batch'];
  it.each(auditModes)('rolls the owner update back when its audit fails in a %s', async mode => {
    const { workspace, id, path, body } = await ownerlessDesktop('codex-owner-audit-rollback');
    const db = stack.runtime.deps.db;
    const auditRows = () => db.select().from(agentIdentityAudit).where(eq(agentIdentityAudit.agentId, id));
    const agentRow = async () => (await db.select({ metadata: agents.metadata }).from(agents).where(eq(agents.id, id)))[0];
    const before = await agentRow();
    if (mode === 'D1-style batch') attachFakeBatch(stack, db);
    const insertSelect = sqlx.insertSelect;
    const failAudit = vi.spyOn(sqlx, 'insertSelect').mockImplementation((handle, table, select, options) => {
      const statement = insertSelect(handle, table, select, options);
      return table === agentIdentityAudit ? failOnExecute(statement, 'audit unavailable') : statement;
    });
    try {
      expect((await post(path, workspace.workspaceKey, body)).status).toBe(500);
    } finally {
      failAudit.mockRestore();
    }
    expect(await agentRow()).toEqual(before);
    expect(await auditRows()).toEqual([]);
    expect((await post(path, workspace.workspaceKey, body)).status).toBe(200);
    expect(await auditRows()).toHaveLength(1);
  });

  // Regression coverage for #770: formatAgentAddress emits `<name>@direct` when
  // a direct node has no usable machineId (null, empty, or containing `@`), so
  // the SQL that matches `expected_address` must mirror that fallback instead
  // of concatenating a NULL / stale machineId that never matches.
  async function directAddressDesktop(
    workspaceName: string,
    mutate?: (db: TestStack['runtime']['deps']['db'], agentId: string) => Promise<void>,
  ) {
    const workspace = await createWorkspace(stack.app, workspaceName);
    const registration = await post('/v1/agents', workspace.workspaceKey, {
      name: 'codex-incumbent',
      metadata: { ...desktopBinding, objective: 'keep this' },
    });
    expect(registration.status).toBe(201);
    const { data: { id, token } } = await registration.json() as { data: { id: string; token: string } };
    if (mutate) await mutate(stack.runtime.deps.db, id);
    const path = '/v1/agents/codex-incumbent/desktop-owner-recovery';
    const body = {
      expected_agent_id: id,
      expected_address: 'codex-incumbent@direct',
      expected_session_id: desktopBinding.session_id,
      expected_workspace_id: workspace.workspaceId,
      cloud_user_id: 'original-owner',
      cloud_workspace_id: 'cloud-workspace',
    };
    return { workspace, id, token, path, body };
  }

  async function setDirectMachineId(
    db: TestStack['runtime']['deps']['db'],
    agentId: string,
    machineId: string | null,
  ) {
    const [{ locationNodeId }] = await db
      .select({ locationNodeId: agents.locationNodeId })
      .from(agents)
      .where(eq(agents.id, agentId));
    await db.update(nodes).set({ machineId }).where(eq(nodes.id, locationNodeId!));
  }

  it('recovers a name@direct address when the direct node has a null machineId (#770)', async () => {
    const { workspace, id, path, body } = await directAddressDesktop('codex-owner-null-machine');
    const first = await post(path, workspace.workspaceKey, body);
    expect(first.status).toBe(200);
    const { data: receipt } = await first.json() as { data: { agent_id: string; recovered: boolean; audit_id?: string } };
    expect(receipt).toMatchObject({ agent_id: id, recovered: true });
    expect(receipt.audit_id).toBeTruthy();

    const again = await post(path, workspace.workspaceKey, body);
    expect(again.status).toBe(200);
    await expect(again.json()).resolves.toMatchObject({ data: { recovered: false } });
  });

  it('recovers name@direct when the direct node machineId is empty or contains @ (#770)', async () => {
    for (const [label, machineId] of [['empty', ''], ['at-containing', 'laptop@home']] as const) {
      const { workspace, id, path, body } = await directAddressDesktop(
        `codex-owner-${label}-machine`,
        (db, agentId) => setDirectMachineId(db, agentId, machineId),
      );
      const recovery = await post(path, workspace.workspaceKey, body);
      expect(recovery.status).toBe(200);
      await expect(recovery.json()).resolves.toMatchObject({ data: { agent_id: id, recovered: true } });
    }
  });

  // SQLite LIKE stops at an embedded NUL and would miss the `@`. PostgreSQL text cannot hold NUL.
  it.skipIf(Boolean(conformancePgDb()))('recovers name@direct when the machineId has @ after an embedded NUL (#770)', async () => {
    const { workspace, id, path, body } = await directAddressDesktop(
      'codex-owner-nul-machine',
      (db, agentId) => setDirectMachineId(db, agentId, 'mbp\u0000@home'),
    );
    const recovery = await post(path, workspace.workspaceKey, body);
    expect(recovery.status).toBe(200);
    await expect(recovery.json()).resolves.toMatchObject({ data: { agent_id: id, recovered: true } });
  });

  it('refuses name@direct when the direct node carries a valid machineId, and accepts name@<machineId> (#770 safety)', async () => {
    const workspace = await createWorkspace(stack.app, 'codex-owner-direct-safety');
    const registration = await post('/v1/agents', workspace.workspaceKey, {
      name: 'codex-incumbent',
      direct_machine_prefix: 'mbp',
      metadata: { ...desktopBinding, objective: 'keep this' },
    });
    expect(registration.status).toBe(201);
    const { data: { id } } = await registration.json() as { data: { id: string } };
    const path = '/v1/agents/codex-incumbent/desktop-owner-recovery';
    const common = {
      expected_agent_id: id,
      expected_session_id: desktopBinding.session_id,
      expected_workspace_id: workspace.workspaceId,
      cloud_user_id: 'original-owner',
      cloud_workspace_id: 'cloud-workspace',
    };
    const spoofed = await post(path, workspace.workspaceKey, { ...common, expected_address: 'codex-incumbent@direct' });
    expect(spoofed.status).toBe(409);
    await expect(spoofed.json()).resolves.toMatchObject({ error: { code: 'desktop_owner_conflict' } });

    const correct = await post(path, workspace.workspaceKey, { ...common, expected_address: `codex-incumbent@mbp-${id}` });
    expect(correct.status).toBe(200);
    await expect(correct.json()).resolves.toMatchObject({ data: { agent_id: id, recovered: true } });
  });

  it('still refuses a mismatched session for a name@direct address (#770 safety)', async () => {
    const { workspace, path, body } = await directAddressDesktop('codex-owner-direct-session-mismatch');
    const bad = await post(path, workspace.workspaceKey, { ...body, expected_session_id: 'other-session' });
    expect(bad.status).toBe(409);
    await expect(bad.json()).resolves.toMatchObject({ error: { code: 'desktop_owner_conflict' } });
  });

  async function registerViaNode(
    workspace: { workspaceKey: string; workspaceId: string },
    nodeId: string,
    nodeName: string,
    agentName: string,
  ): Promise<{ agentId: string; nodeToken: string; socket: FakeSocket; send: (raw: string) => Promise<void> }> {
    const enrolled = await stack.app.request('/v1/nodes', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workspace.workspaceKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        node_id: nodeId,
        name: nodeName,
        role: 'broker',
        capabilities: [],
        max_agents: 2,
        tags: ['identity-recovery-test'],
        version: 'v1',
      }),
    });
    expect(enrolled.status).toBe(201);
    const nodeToken = (await enrolled.json() as { data: { token: string } }).data.token;
    const socket = new FakeSocket();
    const handle = stack.runtime.realtime.attachNodeSocket(workspace.workspaceId, nodeId, socket);
    await handle.handleMessage(JSON.stringify({
      v: 1,
      id: `register-${nodeId}`,
      type: 'node.register',
      node_id: nodeId,
      name: nodeName,
      capabilities: [],
      max_agents: 2,
      tags: ['identity-recovery-test'],
      version: 'v1',
      resume_cursor: null,
    }));
    await handle.handleMessage(JSON.stringify({
      v: 1,
      id: `agent-${nodeId}`,
      type: 'agent.register',
      name: agentName,
    }));
    const reply = socket.received.findLast((frame) => frame.id === `agent-${nodeId}`) as {
      ok?: boolean;
      data?: { agent_id?: string };
    } | undefined;
    expect(reply).toMatchObject({ ok: true });
    return {
      agentId: reply?.data?.agent_id ?? '',
      nodeToken,
      socket,
      send: raw => handle.handleMessage(raw),
    };
  }

  it('recovers with the current agent token and refuses another agent token', async () => {
    const workspace = await createWorkspace(stack.app, 'current-token-recovery');
    const incumbent = await registerAgent(stack.app, workspace.workspaceKey, 'incumbent');
    const stranger = await registerAgent(stack.app, workspace.workspaceKey, 'stranger');

    const denied = await post('/v1/agents/incumbent/recover', stranger.token, {
      expected_agent_id: incumbent.agentId,
    });
    expect(denied.status).toBe(403);
    await expect(denied.json()).resolves.toMatchObject({
      error: { code: 'agent_recovery_not_authorized' },
    });
    expect((await authenticate(incumbent.token)).status).toBe(200);

    const recovered = await post('/v1/agents/incumbent/recover', incumbent.token, {
      expected_agent_id: incumbent.agentId,
    });
    expect(recovered.status).toBe(200);
    const replacement = await responseToken(recovered);
    expect(replacement).toMatch(/^at_live_[0-9a-f]{32}$/);
    expect((await authenticate(replacement)).status).toBe(200);
    // Authorised rollover retains #332's grace slot.
    expect((await authenticate(incumbent.token)).status).toBe(200);
  });

  it('recovers with a registered work-unit proof and refuses a bad proof', async () => {
    const workspace = await createWorkspace(stack.app, 'work-unit-recovery');
    const proof = 'stable-work-unit-proof';
    const registration = await stack.app.request('/v1/agents', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workspace.workspaceKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: 'proof-holder',
        recovery_proof_hash: await sha256Hex(proof),
      }),
    });
    expect(registration.status).toBe(201);
    const registeredBody = await registration.json() as { data: { id: string; token: string } };

    const denied = await stack.app.request('/v1/agents/proof-holder/recover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expected_agent_id: registeredBody.data.id,
        recovery_proof: 'wrong-proof',
      }),
    });
    expect(denied.status).toBe(403);
    await expect(denied.json()).resolves.toMatchObject({
      error: { code: 'agent_recovery_not_authorized' },
    });
    expect((await authenticate(registeredBody.data.token)).status).toBe(200);

    const recovered = await stack.app.request('/v1/agents/proof-holder/recover', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workspace.workspaceKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        expected_agent_id: registeredBody.data.id,
        recovery_proof: proof,
      }),
    });
    expect(recovered.status).toBe(200);
    expect((await authenticate(await responseToken(recovered))).status).toBe(200);
  });

  it('only reclaims the tombstone belonging to the SAME name', async () => {
    // Review caught this: workspace + released status alone would let any new
    // name in the workspace consume a different agent's verifier and inherit
    // recovery authority backed by that agent's proof. Reclaiming `foo` must
    // only ever consume what `foo` left behind.
    const workspace = await createWorkspace(stack.app, 'cross-name-reclaim-workspace');
    const verifierHash = 'e'.repeat(64);
    const register = (name: string) => stack.app.request('/v1/agents', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workspace.workspaceKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name, recovery_proof_hash: verifierHash }),
    });

    expect((await register('original-name')).status).toBe(201);
    expect((await stack.app.request('/v1/agents/original-name', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${workspace.workspaceKey}` },
    })).status).toBe(204);

    // A DIFFERENT name must not inherit the tombstone's verifier.
    const other = await register('unrelated-name');
    expect(other.status).toBe(409);
    await expect(other.json()).resolves.toMatchObject({
      error: { code: 'agent_recovery_proof_conflict' },
    });

    // ...and the tombstone's credential is still there, so the rightful name
    // can still reclaim it afterwards.
    expect((await register('original-name')).status).toBe(201);
  });

  it('never takes a verifier from a LIVE identity in the same workspace', async () => {
    // The guard that matters. Reclaim only applies to a tombstoned holder; if
    // it ever applied to a live one it would hand that agent's recovery
    // authority to whoever registered next. The existing reuse test is
    // cross-workspace, where the workspace scope alone would block it, so this
    // one is deliberately SAME-workspace: it fails if the released check is
    // dropped while every other test still passes.
    const workspace = await createWorkspace(stack.app, 'live-verifier-workspace');
    const verifierHash = 'd'.repeat(64);
    const register = (name: string) => stack.app.request('/v1/agents', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workspace.workspaceKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name, recovery_proof_hash: verifierHash }),
    });

    const live = await register('live-holder');
    expect(live.status).toBe(201);
    const liveAgent = await live.json() as { data: { id: string } };

    const stolen = await register('would-be-thief');
    expect(stolen.status).toBe(409);
    await expect(stolen.json()).resolves.toMatchObject({
      error: { code: 'agent_recovery_proof_conflict' },
    });

    // The holder keeps its credential: refusing the request is not enough if
    // the row was already deleted on the way to refusing it.
    const rows = await stack.runtime.deps.db
      .select()
      .from(agentRecoveryCredentials)
      .where(eq(agentRecoveryCredentials.verifierHash, verifierHash));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.agentId).toBe(liveAgent.data.id);
  });

  it('lets a released name be registered again with the same derived verifier', async () => {
    // Release tombstones the agent but keeps its credential enrolled, and the
    // verifier is globally unique. A caller deriving the verifier from stable
    // inputs -- workspace, owner, agent name -- re-presents the same value on
    // every attempt, so without reclaim a released name is unregisterable
    // forever and no retry can clear it.
    const workspace = await createWorkspace(stack.app, 'released-verifier-workspace');
    const verifierHash = 'c'.repeat(64);
    const register = () => stack.app.request('/v1/agents', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workspace.workspaceKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'recycled-name', recovery_proof_hash: verifierHash }),
    });

    expect((await register()).status).toBe(201);

    const released = await stack.app.request('/v1/agents/recycled-name', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${workspace.workspaceKey}` },
    });
    expect(released.status).toBe(204);

    // Before the reclaim this was a permanent 409.
    const again = await register();
    expect(again.status).toBe(201);

    // The reclaim must take exactly one credential, not leave a duplicate or
    // strand the tombstone's row: the new identity owns the verifier now.
    const rows = await stack.runtime.deps.db
      .select()
      .from(agentRecoveryCredentials)
      .where(eq(agentRecoveryCredentials.verifierHash, verifierHash));
    expect(rows).toHaveLength(1);
  });

  it('reports verifier reuse accurately and rejects cross-workspace credential rows', async () => {
    const firstWorkspace = await createWorkspace(stack.app, 'proof-owner-workspace');
    const secondWorkspace = await createWorkspace(stack.app, 'proof-attacker-workspace');
    const verifierHash = 'a'.repeat(64);

    const first = await stack.app.request('/v1/agents', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${firstWorkspace.workspaceKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'proof-owner', recovery_proof_hash: verifierHash }),
    });
    expect(first.status).toBe(201);
    const firstAgent = await first.json() as { data: { id: string } };

    const duplicate = await stack.app.request('/v1/agents', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secondWorkspace.workspaceKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'different-name', recovery_proof_hash: verifierHash }),
    });
    expect(duplicate.status).toBe(409);
    await expect(duplicate.json()).resolves.toMatchObject({
      error: { code: 'agent_recovery_proof_conflict' },
    });

    await expect(stack.runtime.deps.db.insert(agentRecoveryCredentials).values({
      workspaceId: secondWorkspace.workspaceId,
      agentId: firstAgent.data.id,
      proofKind: 'work_unit',
      verifierHash: 'b'.repeat(64),
    })).rejects.toThrow();
  });

  it('recovers through HTTP only with the server-owned origin node token', async () => {
    const workspace = await createWorkspace(stack.app, 'origin-node-http-recovery');
    const origin = await registerViaNode(workspace, 'node_origin', 'origin', 'node-worker');
    const foreign = await registerViaNode(workspace, 'node_foreign', 'foreign', 'other-worker');

    const denied = await post('/v1/agents/node-worker/recover', foreign.nodeToken, {
      expected_agent_id: origin.agentId,
      node_id: 'node_foreign',
    });
    expect(denied.status).toBe(403);

    const recovered = await post('/v1/agents/node-worker/recover', origin.nodeToken, {
      expected_agent_id: origin.agentId,
      node_id: 'node_origin',
    });
    expect(recovered.status).toBe(200);
    expect((await authenticate(await responseToken(recovered))).status).toBe(200);
  });

  it('never issues a token for a terminal released identity', async () => {
    const workspace = await createWorkspace(stack.app, 'released-agent-recovery');
    const proof = 'released-agent-proof';
    const registration = await stack.app.request('/v1/agents', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workspace.workspaceKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: 'released-worker',
        recovery_proof_hash: await sha256Hex(proof),
      }),
    });
    const registered = await registration.json() as { data: { id: string } };
    await stack.runtime.deps.db
      .update(agents)
      .set({ status: RELEASED_AGENT_STATUS })
      .where(eq(agents.id, registered.data.id));

    const recovered = await stack.app.request('/v1/agents/released-worker/recover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expected_agent_id: registered.data.id,
        recovery_proof: proof,
      }),
    });
    expect(recovered.status).toBe(409);
    await expect(recovered.json()).resolves.toMatchObject({
      error: { code: 'agent_identity_conflict' },
    });
    expect(await stack.runtime.deps.db.select().from(agentIdentityAudit)).toHaveLength(0);
  });

  it('requires an exact id and audit context for an owner takeover and notifies the incumbent', async () => {
    const workspace = await createWorkspace(stack.app, 'owner-takeover');
    const incumbent = await registerAgent(stack.app, workspace.workspaceKey, 'contested');
    const { sock } = await attachDirectNodeSocket(stack, workspace.workspaceId, incumbent);

    const incomplete = await post('/v1/agents/contested/takeover', workspace.workspaceKey, {
      expected_agent_id: incumbent.agentId,
      actor: 'operator-test',
      reason: 'missing incident context',
    });
    expect(incomplete.status).toBe(400);

    const stale = await post('/v1/agents/contested/takeover', workspace.workspaceKey, {
      expected_agent_id: 'agent_stale',
      actor: 'operator-test',
      reason: 'lost durable recovery state',
      session_ref: 'session-test',
      node_id: 'node-test',
    });
    expect(stale.status).toBe(409);
    expect((await authenticate(incumbent.token)).status).toBe(200);

    const taken = await post('/v1/agents/contested/takeover', workspace.workspaceKey, {
      expected_agent_id: incumbent.agentId,
      actor: 'operator-test',
      reason: 'lost durable recovery state',
      session_ref: 'session-test',
      node_id: 'node-test',
    });
    expect(taken.status).toBe(200);
    await expect(taken.clone().json()).resolves.toMatchObject({
      data: {
        agent_id: incumbent.agentId,
        audit_id: expect.stringMatching(/^aid_/),
      },
    });
    expect((await authenticate(await responseToken(taken))).status).toBe(200);
    expect((await authenticate(incumbent.token)).status).toBe(401);

    const auditRows = await stack.runtime.deps.db
      .select()
      .from(agentIdentityAudit)
      .where(eq(agentIdentityAudit.agentId, incumbent.agentId));
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      action: 'takeover',
      authority: 'workspace_admin',
      actor: 'operator-test',
      reason: 'lost durable recovery state',
      sessionRef: 'session-test',
      nodeId: 'node-test',
      originActor: 'conformance/operator/test',
    });

    const notifications = contextUpdatesOfType(sock, 'agent.identity_taken_over');
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.data).toMatchObject({
      agent_id: incumbent.agentId,
      actor: 'operator-test',
      reason: 'lost durable recovery state',
      session_ref: 'session-test',
      node_id: 'node-test',
    });
  });

  it('fences both old agent token slots and recovery proof on an admin takeover', async () => {
    const workspace = await createWorkspace(stack.app, 'takeover-fences-old-holder');
    const incumbent = await registerAgent(stack.app, workspace.workspaceKey, 'contested');
    const db = stack.runtime.deps.db;
    const proof = 'old-holder-work-unit-proof';
    const peer = await registerAgent(stack.app, workspace.workspaceKey, 'history-peer');
    const sent = await post('/v1/dm', peer.token, { to: 'contested', text: 'Earlier message' });
    expect(sent.status).toBe(201);
    const { data: priorMessage } = await sent.json() as { data: { id: string; conversation_id: string } };
    expect((await post('/v1/agent/recovery-credential', incumbent.token, {
      recovery_proof_hash: await sha256Hex('superseded-proof'),
    })).status).toBe(200);
    expect((await post('/v1/agent/recovery-credential', incumbent.token, {
      recovery_proof_hash: await sha256Hex(proof),
    })).status).toBe(200);

    const rolled = await post('/v1/agents/contested/recover', incumbent.token, {
      expected_agent_id: incumbent.agentId,
    });
    expect(rolled.status).toBe(200);
    const prior = await responseToken(rolled);
    expect((await authenticate(incumbent.token)).status).toBe(200);
    expect((await authenticate(prior)).status).toBe(200);

    const taken = await post('/v1/agents/contested/takeover', workspace.workspaceKey, {
      expected_agent_id: incumbent.agentId,
      actor: 'operator-test',
      reason: 'resolve an unproven holder',
      session_ref: 'session-test',
      node_id: 'node-test',
    });
    expect(taken.status).toBe(200);
    const newToken = await responseToken(taken);
    const current = await authenticate(newToken);
    expect(current.status).toBe(200);
    await expect(current.json()).resolves.toMatchObject({ data: { id: incumbent.agentId, name: 'contested' } });
    const history = await stack.app.request(`/v1/dm/${priorMessage.conversation_id}/messages`, {
      headers: { authorization: `Bearer ${newToken}` },
    });
    expect(history.status).toBe(200);
    await expect(history.json()).resolves.toMatchObject({ data: [
      { id: priorMessage.id, text: 'Earlier message' },
    ] });
    expect((await authenticate(incumbent.token)).status).toBe(401);
    expect((await authenticate(prior)).status).toBe(401);

    const [agent] = await db.select({
      previousTokenHash: agents.previousTokenHash,
      previousTokenExpiresAt: agents.previousTokenExpiresAt,
    }).from(agents).where(eq(agents.id, incumbent.agentId));
    expect(agent).toEqual({ previousTokenHash: null, previousTokenExpiresAt: null });
    expect(await db.select().from(agentRecoveryCredentials)
      .where(eq(agentRecoveryCredentials.agentId, incumbent.agentId))).toEqual([]);
    const oldProof = await post('/v1/agents/contested/recover', workspace.workspaceKey, {
      expected_agent_id: incumbent.agentId,
      recovery_proof: proof,
    });
    expect(oldProof.status).toBe(403);
    await expect(oldProof.json()).resolves.toMatchObject({
      error: { code: 'agent_recovery_not_authorized' },
    });
  });

  it('does not let the former origin node reclaim an admin-taken-over agent', async () => {
    const workspace = await createWorkspace(stack.app, 'takeover-fences-origin-node');
    const { agentId, nodeToken, socket, send } = await registerViaNode(
      workspace, 'origin-node', 'origin-node', 'contested',
    );
    // Another workspace node can claim the old predictable fence name. It
    // must not block revocation of the former holder's credentials.
    const preclaimed = await post('/v1/nodes', workspace.workspaceKey, {
      node_id: 'preclaimer-node',
      name: `takeover-fence-${agentId}`,
      role: 'broker',
      capabilities: [],
      max_agents: 2,
      tags: [],
      version: 'v1',
    });
    expect(preclaimed.status).toBe(201);
    const taken = await post('/v1/agents/contested/takeover', workspace.workspaceKey, {
      expected_agent_id: agentId,
      actor: 'operator-test',
      reason: 'resolve an unproven holder',
      session_ref: 'session-test',
      node_id: 'origin-node',
    });
    expect(taken.status).toBe(200);
    const newToken = await responseToken(taken);
    const [fenced] = await stack.runtime.deps.db.select({
      id: agents.id,
      originNodeId: agents.originNodeId,
      locationNodeId: agents.locationNodeId,
    }).from(agents).where(eq(agents.id, agentId));
    expect(fenced).toMatchObject({
      id: agentId,
      originNodeId: `node_direct_takeover_${agentId}`,
      locationNodeId: 'origin-node',
    });
    const stolenFence = await post('/v1/nodes', workspace.workspaceKey, {
      node_id: fenced.originNodeId,
      name: 'takeover-fence',
      role: 'direct',
    });
    expect(stolenFence.status).toBe(400);

    const reclaimed = await post('/v1/agents/contested/recover', nodeToken, {
      expected_agent_id: agentId,
      node_id: 'origin-node',
    });
    expect(reclaimed.status).toBe(403);
    await expect(reclaimed.json()).resolves.toMatchObject({
      error: { code: 'agent_recovery_not_authorized' },
    });
    await send(JSON.stringify({
      v: 1,
      id: 'origin-reclaim',
      type: 'agent.recover',
      name: 'contested',
      expected_agent_id: agentId,
    }));
    expect(socket.received.findLast(frame => frame.id === 'origin-reclaim')).toMatchObject({
      type: 'error', ok: false, code: 'agent_recovery_not_authorized',
    });
    await send(JSON.stringify({
      v: 1, id: 'origin-inventory', type: 'inventory.sync',
      agents: [{ agent_id: agentId, name: 'contested', session_ref: 'session-test' }],
    }));
    const [afterInventory] = await stack.runtime.deps.db.select({ originNodeId: agents.originNodeId })
      .from(agents).where(eq(agents.id, agentId));
    expect(afterInventory.originNodeId).toBe(`node_direct_takeover_${agentId}`);
    expect((await authenticate(newToken)).status).toBe(200);
  });

  it.skipIf(Boolean(conformancePgDb()))('fences origin-node recovery after takeover in a D1 batch', async () => {
    const workspace = await createWorkspace(stack.app, 'takeover-fences-d1-node');
    const { agentId, socket, send } = await registerViaNode(
      workspace, 'origin-d1', 'origin-d1', 'contested-d1',
    );
    const taken = await post('/v1/agents/contested-d1/takeover', workspace.workspaceKey, {
      expected_agent_id: agentId,
      actor: 'operator-test',
      reason: 'resolve an unproven holder',
      session_ref: 'session-test',
      node_id: 'origin-d1',
    });
    expect(taken.status).toBe(200);
    const newToken = await responseToken(taken);
    const db = stack.runtime.deps.db;
    const [before] = await db.select().from(agents).where(eq(agents.id, agentId));
    attachFakeBatch(stack, db);
    await send(JSON.stringify({
      v: 1, id: 'd1-origin-reclaim', type: 'agent.recover',
      name: 'contested-d1', expected_agent_id: agentId,
    }));
    expect(socket.received.findLast(frame => frame.id === 'd1-origin-reclaim')).toMatchObject({
      type: 'error', ok: false, code: 'agent_recovery_not_authorized',
    });
    const [after] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(after).toEqual(before);
    expect((await authenticate(newToken)).status).toBe(200);
  });

  it.skipIf(Boolean(conformancePgDb()))('inventory preserves a takeover fence installed after its agent read', async () => {
    const workspace = await createWorkspace(stack.app, 'inventory-fence-race');
    const { agentId, send } = await registerViaNode(
      workspace, 'origin-inventory-race', 'origin-inventory-race', 'contested-inventory',
    );
    expect((await post('/v1/agents/contested-inventory/takeover', workspace.workspaceKey, {
      expected_agent_id: agentId,
      actor: 'operator-test',
      reason: 'fence the old node',
      session_ref: 'session-test',
      node_id: 'origin-inventory-race',
    })).status).toBe(200);
    const db = stack.runtime.deps.db;
    const fenceId = `node_direct_takeover_${agentId}`;
    // Restore the pre-takeover value only in this fixture. The prepare hook
    // simulates takeover committing after inventory's read but before UPDATE.
    await db.update(agents).set({ originNodeId: 'origin-inventory-race' }).where(eq(agents.id, agentId));
    const sqlite = stack.runtime.handle.sqlite;
    const originalPrepare = sqlite.prepare.bind(sqlite);
    let raced = false;
    sqlite.prepare = ((source: string) => {
      if (!raced && /^update "agents" set/i.test(source)
        && source.includes('"origin_node_id"') && source.includes('"location_node_id"')) {
        raced = true;
        originalPrepare('UPDATE agents SET origin_node_id = ? WHERE id = ?').run(fenceId, agentId);
      }
      return originalPrepare(source);
    }) as typeof sqlite.prepare;
    try {
      await send(JSON.stringify({
        v: 1, id: 'raced-inventory', type: 'inventory.sync',
        agents: [{ agent_id: agentId, name: 'contested-inventory', session_ref: 'session-test' }],
      }));
    } finally {
      sqlite.prepare = originalPrepare as typeof sqlite.prepare;
    }
    expect(raced).toBe(true);
    const [after] = await db.select({ originNodeId: agents.originNodeId })
      .from(agents).where(eq(agents.id, agentId));
    expect(after.originNodeId).toBe(fenceId);
  });

  it.skipIf(Boolean(conformancePgDb()))('refuses proof enrollment if takeover rotates the token after authentication', async () => {
    const workspace = await createWorkspace(stack.app, 'late-proof-enrollment');
    const incumbent = await registerAgent(stack.app, workspace.workspaceKey, 'contested');
    const db = stack.runtime.deps.db;
    let raced = false;
    attachFakeBatch(stack, db, async () => {
      if (raced) return;
      raced = true;
      await db.update(agents).set({ tokenHash: await sha256Hex('admin-replacement-token') })
        .where(eq(agents.id, incumbent.agentId));
    });

    const enrolled = await post('/v1/agent/recovery-credential', incumbent.token, {
      recovery_proof_hash: await sha256Hex('former-holder-proof'),
      work_unit_id: 'former-holder',
    });
    expect(enrolled.status).toBe(409);
    await expect(enrolled.json()).resolves.toMatchObject({
      error: { code: 'agent_identity_conflict' },
    });
    expect(await db.select().from(agentRecoveryCredentials)
      .where(eq(agentRecoveryCredentials.agentId, incumbent.agentId))).toEqual([]);
  });

  it.skipIf(!conformancePgDb())('serializes PostgreSQL proof enrollment with a takeover token write', async () => {
    const workspace = await createWorkspace(stack.app, 'pg-takeover-proof-race');
    const incumbent = await registerAgent(stack.app, workspace.workspaceKey, 'contested');
    const db = stack.runtime.deps.db as PostgresEngineDb;
    const holder = await db.$client.connect();
    const replacementHash = await sha256Hex('administrator-replacement-token');
    let enrolling: Promise<Response> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('UPDATE agents SET token_hash = $1 WHERE id = $2', [replacementHash, incumbent.agentId]);
      enrolling = post('/v1/agent/recovery-credential', incumbent.token, {
        recovery_proof_hash: await sha256Hex('former-holder-proof'),
      });
      // A blocked agent-row UPDATE proves enrollment reached its write after
      // authenticating, rather than merely starting after the holder commits.
      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const { rows } = await holder.query<{ blocked: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks lock
            WHERE NOT lock.granted AND lock.pid IS NOT NULL
              AND pg_backend_pid() = ANY(pg_blocking_pids(lock.pid))
          ) AS blocked
        `);
        if (rows[0]?.blocked) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(blocked).toBe(true);
      await holder.query('DELETE FROM agent_recovery_credentials WHERE agent_id = $1', [incumbent.agentId]);
      await holder.query('COMMIT');
      const enrolled = await enrolling;
      expect(enrolled.status).toBe(409);
      expect(await db.select().from(agentRecoveryCredentials)
        .where(eq(agentRecoveryCredentials.agentId, incumbent.agentId))).toEqual([]);
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
      await enrolling?.catch(() => {});
    }
  });

  it.skipIf(!conformancePgDb())('rejects a proof replaced while PostgreSQL recovery waits on the agent row', async () => {
    const workspace = await createWorkspace(stack.app, 'pg-proof-replacement-race');
    const incumbent = await registerAgent(stack.app, workspace.workspaceKey, 'contested');
    const db = stack.runtime.deps.db as PostgresEngineDb;
    const oldProof = 'proof-before-replacement';
    const replacementProof = 'proof-after-replacement';
    expect((await post('/v1/agent/recovery-credential', incumbent.token, {
      recovery_proof_hash: await sha256Hex(oldProof),
    })).status).toBe(200);
    const holder = await db.$client.connect();
    let recovering: Promise<Response> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('UPDATE agents SET token_hash = token_hash WHERE id = $1', [incumbent.agentId]);
      await holder.query('UPDATE agent_recovery_credentials SET verifier_hash = $1 WHERE agent_id = $2', [
        await sha256Hex(replacementProof), incumbent.agentId,
      ]);
      recovering = post('/v1/agents/contested/recover', workspace.workspaceKey, {
        expected_agent_id: incumbent.agentId, recovery_proof: oldProof,
      });
      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const { rows } = await holder.query<{ blocked: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks lock
            WHERE NOT lock.granted AND lock.pid IS NOT NULL
              AND pg_backend_pid() = ANY(pg_blocking_pids(lock.pid))
          ) AS blocked
        `);
        if (rows[0]?.blocked) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(blocked).toBe(true);
      await holder.query('COMMIT');
      const attempted = await recovering;
      expect(attempted.status).toBe(409);
      await expect(attempted.json()).resolves.toMatchObject({ error: { code: 'agent_identity_conflict' } });
      expect((await authenticate(incumbent.token)).status).toBe(200);
      const [proof] = await db.select({ verifierHash: agentRecoveryCredentials.verifierHash })
        .from(agentRecoveryCredentials).where(eq(agentRecoveryCredentials.agentId, incumbent.agentId));
      expect(proof.verifierHash).toBe(await sha256Hex(replacementProof));
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
      await recovering?.catch(() => {});
    }
  });

  const pendingRecoveryModes = conformancePgDb() ? [] : ['agent token', 'work-unit proof'];
  it.each(pendingRecoveryModes)('does not let a pre-authorized %s recovery undo a takeover', async mode => {
    const workspace = await createWorkspace(stack.app, `pending-recovery-${mode.replaceAll(' ', '-')}`);
    const incumbent = await registerAgent(stack.app, workspace.workspaceKey, 'contested');
    const db = stack.runtime.deps.db;
    const proof = 'pending-recovery-proof';
    if (mode === 'work-unit proof') {
      expect((await post('/v1/agent/recovery-credential', incumbent.token, {
        recovery_proof_hash: await sha256Hex(proof),
      })).status).toBe(200);
    }
    let raced = false;
    attachFakeBatch(stack, db, async () => {
      if (raced) return;
      raced = true;
      await db.update(agents).set({
        tokenHash: await sha256Hex('administrator-replacement-token'),
        previousTokenHash: null,
        previousTokenExpiresAt: null,
      }).where(eq(agents.id, incumbent.agentId));
      await db.delete(agentRecoveryCredentials)
        .where(eq(agentRecoveryCredentials.agentId, incumbent.agentId));
    });

    const attempted = await post('/v1/agents/contested/recover',
      mode === 'agent token' ? incumbent.token : workspace.workspaceKey,
      {
        expected_agent_id: incumbent.agentId,
        ...(mode === 'work-unit proof' ? { recovery_proof: proof } : {}),
      });
    expect(attempted.status).toBe(409);
    await expect(attempted.json()).resolves.toMatchObject({
      error: { code: 'agent_identity_conflict' },
    });
    expect((await db.select({ tokenHash: agents.tokenHash }).from(agents)
      .where(eq(agents.id, incumbent.agentId)))[0]?.tokenHash)
      .toBe(await sha256Hex('administrator-replacement-token'));
    expect(await db.select().from(agentIdentityAudit)).toEqual([]);
  });

  it('immediately revokes both token slots without overloading rollover', async () => {
    const workspace = await createWorkspace(stack.app, 'immediate-revoke');
    const agent = await registerAgent(stack.app, workspace.workspaceKey, 'compromised');
    const rolled = await post('/v1/agents/compromised/recover', agent.token, {
      expected_agent_id: agent.agentId,
    });
    expect(rolled.status).toBe(200);
    const current = await responseToken(rolled);
    expect((await authenticate(agent.token)).status).toBe(200);
    expect((await authenticate(current)).status).toBe(200);

    const revoked = await post('/v1/agents/compromised/revoke-token', workspace.workspaceKey, {
      expected_agent_id: agent.agentId,
      actor: 'security-operator',
      reason: 'credential compromise',
    });
    expect(revoked.status).toBe(200);
    expect((await authenticate(agent.token)).status).toBe(401);
    expect((await authenticate(current)).status).toBe(401);
  });
});
