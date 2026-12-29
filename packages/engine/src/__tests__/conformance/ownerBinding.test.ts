import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as sqlx from '../../db/sqlx.js';
import { agents, agentIdentityAudit } from '../../db/tables.js';
import { updateAgentById, RELEASED_AGENT_STATUS } from '../../engine/agent.js';
import { sha256Hex } from '../../lib/crypto.js';
import { attachFakeBatch, createWorkspace, enforceD1ParameterLimit, failOnExecute, makeNodeStack, type TestStack } from './harness.js';
import { conformancePgDb } from './pgMode.js';

describe('conditional owner binding', () => {
  let stack: TestStack;
  const secret = 'internal-owner-binding-secret-for-tests';
  beforeEach(() => { stack = makeNodeStack({ internalSecret: secret }); });
  afterEach(() => stack.close());

  async function fixture(source = 'external') {
    const { workspaceId, workspaceKey } = await createWorkspace(stack.app, 'binding');
    const metadata = { source, session_kind: 'codex', session_id: 'session', objective: 'preserve' };
    const response = await stack.app.request('/v1/agents', {
      method: 'POST', headers: { authorization: `Bearer ${workspaceKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'incumbent', direct_machine_prefix: 'machine', metadata }),
    });
    expect(response.status).toBe(201);
    const { data: { id, token } } = await response.json() as { data: { id: string; token: string } };
    const path = `/internal/workspaces/${workspaceId}/agents/${id}/owner-binding`;
    const request = (body?: unknown, credential = secret) => stack.app.request(path, {
      method: body ? 'PUT' : 'GET',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const read = await request();
    expect(read.status).toBe(200);
    const { data } = await read.json() as { data: { registration_revision: string } };
    expect(data).toEqual({
      workspace_id: workspaceId, agent_id: id, name: 'incumbent', address: `incumbent@machine-${id}`,
      source, session_kind: 'codex', session_id: 'session', principal_ref: null,
      registration_revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const body = { expected_registration_revision: data.registration_revision, principal_ref: 'person-1', audit_ref: 'proof-1' };
    const post = (action: string, payload: object) => stack.app.request('/v1/agents/incumbent/' + action, {
      method: 'POST', headers: { authorization: `Bearer ${workspaceKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expected_agent_id: id, ...payload }),
    });
    const legacy = { cloud_user_id: 'historical', cloud_workspace_id: 'product' };
    const legacyRepair = () => post('desktop-owner-recovery', {
      ...legacy, expected_address: `incumbent@machine-${id}`, expected_session_id: 'session', expected_workspace_id: workspaceId,
    });
    const takeover = () => post('takeover', {
      actor: 'operator', reason: 'lost durable recovery state', session_ref: 'session', node_id: 'test-node',
    });
    const repair = { ...body, expected_credential_hash: await sha256Hex(token), legacy_owner: legacy };
    return { request, path, body, workspaceId, workspaceKey, token, id, metadata, takeover, legacyRepair, repair };
  }

  it('denies workspace and agent credentials and refuses unknown or malformed fields', async () => {
    const { request, workspaceKey, token, body, path, workspaceId } = await fixture();
    expect((await request(undefined, workspaceKey)).status).toBe(401);
    expect((await request(body, token)).status).toBe(401);
    expect((await request({ ...body, principalRef: 'person-1' })).status).toBe(400);
    expect((await request({ ...body, audit_ref: '' })).status).toBe(400);
    const foreign = await stack.app.request(path.replace(workspaceId, 'other'), { headers: { authorization: `Bearer ${secret}` } });
    expect(foreign.status).toBe(404);
  });

  it('serializes competing owners, replays only the winning receipt and protects it across PATCH', async () => {
    const { request, body, id, metadata, workspaceId } = await fixture();
    const attempts = [body, { ...body, principal_ref: 'person-2' }];
    const results = await Promise.all(attempts.map(input => request(input)));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const winner = results.findIndex(r => r.ok);
    const db = stack.runtime.deps.db;
    const rows = await db.select().from(agentIdentityAudit).where(eq(agentIdentityAudit.agentId, id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'owner_bound', actor: attempts[winner].principal_ref, reason: body.audit_ref });
    const receipt = { agent_id: id, audit_id: rows[0].id };
    expect(await results[winner].json()).toEqual({ ok: true, data: { ...receipt, bound: true } });
    await updateAgentById(db, workspaceId, id, { metadata: { ...metadata, owner_hash: 'forged' } });
    expect(await (await request(attempts[winner])).json()).toEqual({ ok: true, data: { ...receipt, bound: false } });
    expect(await (await request()).json()).toMatchObject({ data: { principal_ref: attempts[winner].principal_ref } });
    expect((await request({ ...attempts[winner], audit_ref: 'different' })).status).toBe(409);
  });

  it('projects an independently supplied legacy owner without rotating credentials', async () => {
    const { request, body, token, metadata, id } = await fixture('relay-desktop');
    const legacy = { cloud_user_id: 'historical', cloud_workspace_id: 'product' };
    expect((await request({ ...body, legacy_owner: legacy })).status).toBe(400);
    expect((await request({ ...body, legacy_owner: legacy, expected_credential_hash: await sha256Hex('previous') })).status).toBe(409);
    const input = { ...body, expected_credential_hash: await sha256Hex(token), legacy_owner: legacy };
    const attempts = await Promise.all([request(input), request(input)]);
    const receipts = await Promise.all(attempts.map(r => r.json() as Promise<{ data: { bound: boolean; audit_id: string } }>));
    expect(receipts.map(r => r.data.bound).sort()).toEqual([false, true]);
    expect(receipts[0].data.audit_id).toEqual(receipts[1].data.audit_id);
    expect((await request({ ...input, legacy_owner: { ...legacy, cloud_user_id: 'other' } })).status).toBe(409);
    const auth = await stack.app.request('/v1/agent', { headers: { authorization: `Bearer ${token}` } });
    expect(await auth.json()).toMatchObject({ data: { id, metadata: {
      ...metadata, ...legacy, owner_hash: await sha256Hex(legacy.cloud_user_id),
    } } });
  });

  it('allows a migrated host to disable workspace-key repairs without disabling conditional binding', async () => {
    await stack.close();
    stack = makeNodeStack({ internalSecret: secret, disableLegacyOwnerRecovery: true });
    const { legacyRepair, request, repair } = await fixture('relay-desktop');
    expect((await legacyRepair()).status).toBe(404);
    expect((await request(repair)).status).toBe(200);
    expect((await legacyRepair()).status).toBe(404);
  });

  it.each(['unbound', 'v1', 'internal'])('revokes %s ownership at takeover, even across a stale PATCH', async mode => {
    const { request, repair, legacyRepair, takeover, workspaceId, id, metadata, token } = await fixture('relay-desktop');
    const db = stack.runtime.deps.db;
    if (mode === 'v1') expect((await legacyRepair()).status).toBe(200);
    if (mode === 'internal') expect((await request(repair)).status).toBe(200);
    const row = async () => (await db.select().from(agents).where(eq(agents.id, id)))[0];
    const stale = (await row()).metadata;
    const response = await takeover();
    expect(response.status).toBe(200);
    const { data: { audit_id: auditId } } = await response.json() as { data: { audit_id: string } };
    const priorHolder = await stack.app.request('/v1/agent', { headers: { authorization: `Bearer ${token}` } });
    expect(priorHolder.status).toBe(401);
    const revoked = { ...metadata, owner_binding_revoked_by: auditId };
    expect((await row()).metadata).toEqual(revoked);
    await updateAgentById(db, workspaceId, id, {
      metadata: { ...stale, owner_hash: 'forged', ...repair.legacy_owner, objective: 'new' },
      metadataPatch: { objective: 'new' },
    });
    expect((await row()).metadata).toEqual({ ...revoked, objective: 'new' });
    expect((await request()).status).toBe(404);
    expect((await request(repair)).status).toBe(409);
    expect((await legacyRepair()).status).toBe(409);
    const audit = await db.select().from(agentIdentityAudit).where(eq(agentIdentityAudit.agentId, id));
    expect(audit).toHaveLength(mode === 'unbound' ? 1 : 2);
    expect(audit).toContainEqual(expect.objectContaining({ id: auditId, action: 'takeover' }));
  });

  it('honors historical takeover audit even when old handlers retained the original receipt', async () => {
    const { request, repair, legacyRepair, takeover, id, workspaceId, metadata } = await fixture('relay-desktop');
    const db = stack.runtime.deps.db;
    expect((await request(repair)).status).toBe(200);
    const [old] = await db.select().from(agents).where(eq(agents.id, id));
    expect((await takeover()).status).toBe(200);
    // Simulate old projection and matching credential. Only the takeover audit distinguishes this state.
    await db.update(agents).set({ metadata: old.metadata, tokenHash: old.tokenHash }).where(eq(agents.id, id));
    expect((await request()).status).toBe(404);
    expect((await request(repair)).status).toBe(409);
    expect((await legacyRepair()).status).toBe(409);
    const patched = await updateAgentById(db, workspaceId, id, { metadata: { ...old.metadata, objective: 'changed' } });
    expect(patched?.metadata).toEqual({ ...metadata, objective: 'changed', owner_binding_revoked_by: expect.any(String) });
  });

  it.skipIf(!!conformancePgDb())('rolls back D1 takeover and revocation together on audit failure', async () => {
    const { request, repair, takeover, id } = await fixture('relay-desktop');
    const db = stack.runtime.deps.db;
    expect((await request(repair)).status).toBe(200);
    const row = async () => (await db.select().from(agents).where(eq(agents.id, id)))[0];
    const before = await row();
    attachFakeBatch(stack, db);
    const insert = sqlx.insertSelect;
    const fail = vi.spyOn(sqlx, 'insertSelect').mockImplementation((handle, table, select, options) => {
      const statement = insert(handle, table, select, options);
      return table === agentIdentityAudit ? failOnExecute(statement, 'audit unavailable') : statement;
    });
    try {
      expect((await takeover()).status).toBe(500);
    } finally {
      fail.mockRestore();
    }
    expect(await row()).toEqual(before);
    expect((await request(repair)).status).toBe(200);
    expect((await takeover()).status).toBe(200);
    expect((await request()).status).toBe(404);
  });

  it.skipIf(!!conformancePgDb()).each(['v1', 'internal'])('checks the exact %s credential at D1 batch execution', async mode => {
    const { request, repair, legacyRepair, id } = await fixture('relay-desktop');
    const db = stack.runtime.deps.db;
    const limit = enforceD1ParameterLimit(stack);
    try {
      attachFakeBatch(stack, db, async () => {
        await db.update(agents).set({ tokenHash: 'changed-after-snapshot' }).where(eq(agents.id, id));
      });
      expect((await (mode === 'v1' ? legacyRepair() : request(repair))).status).toBe(409);
      expect(await db.select().from(agentIdentityAudit).where(eq(agentIdentityAudit.agentId, id))).toEqual([]);
    } finally {
      limit.restore();
    }
  });

  it.each(['session_id', 'source', 'session_kind', 'cloud_user_id', 'token', 'release'])('rejects a changed %s', async field => {
    const { request, body, id, metadata } = await fixture();
    const db = stack.runtime.deps.db;
    await db.update(agents).set(field === 'token' ? { tokenHash: 'rotated' }
      : field === 'release' ? { status: RELEASED_AGENT_STATUS }
        : { metadata: { ...metadata, [field]: 'different' } }).where(eq(agents.id, id));
    expect((await request(body)).status).toBe(409);
    expect(await db.select().from(agentIdentityAudit).where(eq(agentIdentityAudit.agentId, id))).toHaveLength(0);
  });
});
