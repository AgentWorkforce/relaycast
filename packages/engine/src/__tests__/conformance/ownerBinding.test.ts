import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { agents, agentIdentityAudit } from '../../db/tables.js';
import { updateAgentById, RELEASED_AGENT_STATUS } from '../../engine/agent.js';
import { sha256Hex } from '../../lib/crypto.js';
import { createWorkspace, makeNodeStack, type TestStack } from './harness.js';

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
    return { request, path, body, workspaceId, workspaceKey, token, id, metadata };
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
    expect((await request({ ...body, expected_credential_hash: await sha256Hex('previous') })).status).toBe(409);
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
