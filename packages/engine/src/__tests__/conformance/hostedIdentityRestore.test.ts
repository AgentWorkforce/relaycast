import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { agents, dmConversationReservations, dmParticipants, hostedIdentityRestores, agentIdentityAudit, nodes, dmConversations, agentRecoveryCredentials, senderIncarnations, agentDeviceTokens } from '../../db/tables.js';
import * as sqlx from '../../db/sqlx.js';
import { deleteAgent } from '../../engine/agent.js';
import { planHostedIdentityRestore, prepareHostedIdentityRestore, activateHostedIdentityRestore,
  cancelHostedIdentityRestore, hostedRestoreManifestSchema, type HostedRestoreManifest } from '../../engine/hostedIdentityRestore.js';
import { sha256Hex, randomHex } from '../../lib/crypto.js';
import { createWorkspace, makeNodeStack, registerAgent, attachFakeBatch, enforceD1ParameterLimit, type TestStack } from './harness.js';
import { requireTransactionCapability } from '../../ports/database.js';
import { conformancePgDb } from './pgMode.js';

describe('hosted identity restore', () => {
  let stack: TestStack;
  beforeEach(() => { stack = makeNodeStack(); });
  afterEach(() => stack.close());

  async function fixture(count = 3) {
    const workspace = await createWorkspace(stack.app, 'restore-fixture');
    const peer = await registerAgent(stack.app, workspace.workspaceKey, 'retained-peer');
    const db = stack.runtime.deps.db;
    const ownerHash = await sha256Hex('test-owner');
    const manifest: HostedRestoreManifest = {
      operation_id: crypto.randomUUID(), grant_id: crypto.randomUUID(), cloud_workspace_id: 'test-cloud-workspace', owner_hash: ownerHash, targets: [],
    };
    const credentials: string[] = [];
    for (let i = 0; i < count; i++) {
      const name = `original-${i}`;
      const response = await stack.app.request('/v1/agents', {
        method: 'POST', headers: { authorization: `Bearer ${workspace.workspaceKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name, direct_machine_prefix: 'cloud', auto_join_general: false,
          metadata: { source: 'cloud-hosted-mcp', cloud_workspace_id: manifest.cloud_workspace_id, owner_hash: ownerHash } }),
      });
      expect(response.status).toBe(201);
      const { data: agent } = await response.json() as { data: { id: string; token: string } };
      credentials.push(agent.token);
      const message = await stack.app.request('/v1/dm', {
        method: 'POST', headers: { authorization: `Bearer ${agent.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ to: 'retained-peer', text: 'Retained test history' }),
      });
      expect(message.status).toBe(201);
      const reservations = await db.select().from(dmConversationReservations)
        .where(eq(dmConversationReservations.participantOneId, agent.id));
      const allPairs = await db.select().from(dmConversationReservations);
      const pair = reservations[0] ?? allPairs.find(row => row.participantTwoId === agent.id);
      expect(pair).toBeDefined();
      await deleteAgent(db, workspace.workspaceId, name);
      const [released] = await db.select().from(agents).where(eq(agents.id, agent.id));
      const release = released.metadata?.release as { released_at: string };
      await db.update(agents).set({ metadata: { ...released.metadata, release: {
        reason: 'Hosted MCP participant left', released_at: release.released_at, previous_name: name,
      } } }).where(eq(agents.id, agent.id));
      manifest.targets.push({ agent_id: agent.id, original_name: name, original_machine_id: `cloud-${agent.id}`,
        released_at: release.released_at, conversation_ids: [pair!.conversationId] });
    }
    return { workspace, peer, manifest, credentials };
  }

  it('previews all original IDs and authorized pairs without changing rows or issuing credentials', async () => {
    const { workspace, manifest, credentials } = await fixture();
    const db = stack.runtime.deps.db;
    const before = await db.select().from(agents);
    const memberships = await db.select().from(dmParticipants);
    const messages = await sqlx.all(db, sql`SELECT id, agent_id FROM messages ORDER BY id`);
    const plan = await planHostedIdentityRestore(db, workspace.workspaceId, manifest);
    expect(plan.preview.targets.map(row => row.agent_id).sort()).toEqual(manifest.targets.map(row => row.agent_id).sort());
    expect(plan.preview.dry_run).toBe(true);
    for (const target of plan.preview.targets) {
      expect(target.changes.agents.metadata).toEqual({ action: 'merge', chat_grant_id: manifest.grant_id, other_fields: 'preserved' });
      expect(target.changes).not.toHaveProperty('metadata');
    }
    expect(JSON.stringify(plan.preview)).not.toContain('tokenHash');
    for (const token of credentials) expect(JSON.stringify(plan.preview)).not.toContain(token);
    expect(await db.select().from(agents)).toEqual(before);
    expect(await db.select().from(dmParticipants)).toEqual(memberships);
    expect(await sqlx.all(db, sql`SELECT id, agent_id FROM messages ORDER BY id`)).toEqual(messages);
    const repeated = await planHostedIdentityRestore(db, workspace.workspaceId, {
      ...manifest, targets: [...manifest.targets].reverse(),
    });
    expect(repeated.manifestDigest).toBe(plan.manifestDigest);
  });

  it.each([1, 10])('restores a reviewed batch of %i identities with bounded credentials', async count => {
    const { workspace, manifest } = await fixture(count);
    const db = stack.runtime.deps.db;
    if (!conformancePgDb()) attachFakeBatch(stack, db);
    const limit = !conformancePgDb() ? enforceD1ParameterLimit(stack) : undefined;
    try {
      const plan = await planHostedIdentityRestore(db, workspace.workspaceId, manifest);
      const args = [db, workspace.workspaceId, manifest, plan.manifestDigest, randomHex(32)] as const;
      const prepared = await prepareHostedIdentityRestore(...args, 'test-operator');
      expect(prepared.credentials).toHaveLength(count);
      await expect(activateHostedIdentityRestore(...args)).resolves.toMatchObject({ phase: 'active', replayed: false });
      expect((await db.select().from(agentIdentityAudit)).filter(row => row.action === 'hosted_restore')).toHaveLength(count);
      expect(hostedRestoreManifestSchema.safeParse({ ...manifest, targets: [] }).success).toBe(false);
      expect(hostedRestoreManifestSchema.safeParse({ ...manifest, targets: Array(11).fill(manifest.targets[0]) }).success).toBe(false);
      await db.update(hostedIdentityRestores).set({ sealedCredentials: 'x'.repeat(65_537) });
      await expect(prepareHostedIdentityRestore(...args, 'test-operator')).rejects.toMatchObject({ code: 'restore_handoff_limit' });
    } finally { limit?.restore(); }
  });

  it('caps prepared operations, preserves retries at capacity, and frees cancelled slots', async () => {
    const { workspace, manifest } = await fixture(1);
    const db = stack.runtime.deps.db;
    if (!conformancePgDb()) attachFakeBatch(stack, db);
    const argsList = [];
    for (let i = 0; i < 11; i++) {
      const next = { ...manifest, operation_id: crypto.randomUUID() };
      const plan = await planHostedIdentityRestore(db, workspace.workspaceId, next);
      argsList.push([db, workspace.workspaceId, next, plan.manifestDigest, randomHex(32)] as const);
    }
    for (const args of argsList.slice(0, 10)) await prepareHostedIdentityRestore(...args, 'test-operator');
    const repeated = await prepareHostedIdentityRestore(...argsList[0], 'test-operator');
    expect(await prepareHostedIdentityRestore(...argsList[0], 'test-operator')).toEqual(repeated);
    await expect(prepareHostedIdentityRestore(...argsList[10], 'test-operator')).rejects.toMatchObject({ code: 'restore_prepared_limit' });
    await cancelHostedIdentityRestore(db, workspace.workspaceId, argsList[0][2].operation_id, argsList[0][3]);
    await expect(prepareHostedIdentityRestore(...argsList[10], 'test-operator')).resolves.toMatchObject({ phase: 'prepared' });
    expect((await db.select().from(hostedIdentityRestores)).filter(row => row.phase === 'prepared')).toHaveLength(10);
  });

  it.skipIf(!conformancePgDb())('serializes concurrent PostgreSQL prepare quota decisions', async () => {
    const { workspace, manifest } = await fixture(1);
    const db = stack.runtime.deps.db;
    const attempts = await Promise.all(Array.from({ length: 12 }, async () => {
      const next = { ...manifest, operation_id: crypto.randomUUID() };
      const plan = await planHostedIdentityRestore(db, workspace.workspaceId, next);
      return [db, workspace.workspaceId, next, plan.manifestDigest, randomHex(32)] as const;
    }));
    const results = await Promise.allSettled(attempts.map(args => prepareHostedIdentityRestore(...args, 'test-operator')));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(10);
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'restore_prepared_limit' });
    expect(await db.select().from(hostedIdentityRestores)).toHaveLength(10);
  });

  it.skipIf(!conformancePgDb())('commits one PostgreSQL activation under three concurrent calls', async () => {
    const { args } = await preparedFixture();
    const results = await Promise.all(Array.from({ length: 3 }, () => activateHostedIdentityRestore(...args)));
    expect(results.filter(result => !result.replayed)).toHaveLength(1);
    expect(results.filter(result => result.replayed)).toHaveLength(2);
    expect((await stack.runtime.deps.db.select().from(agentIdentityAudit)).filter(row => row.action === 'hosted_restore')).toHaveLength(3);
  });

  it.skipIf(!conformancePgDb())('keeps PostgreSQL cancel versus activate atomic', async () => {
    const { args, workspace, manifest } = await preparedFixture();
    const db = stack.runtime.deps.db;
    await Promise.allSettled([activateHostedIdentityRestore(...args), cancelHostedIdentityRestore(db, workspace.workspaceId, manifest.operation_id, args[3])]);
    const [receipt] = await db.select().from(hostedIdentityRestores);
    const audits = (await db.select().from(agentIdentityAudit)).filter(row => row.action === 'hosted_restore');
    const restored = (await db.select().from(agents)).filter(row => manifest.targets.some(target => target.agent_id === row.id) && row.status !== 'released');
    expect(['active', 'cancelled']).toContain(receipt.phase);
    expect(audits).toHaveLength(receipt.phase === 'active' ? 3 : 0);
    expect(restored).toHaveLength(receipt.phase === 'active' ? 3 : 0);
  });

  it.each([['Web/Operator/Restore', 'web/operator/restore'], ['invalid actor!', 'unknown']])('audits the validated origin actor %s', async (header, expected) => {
    const { workspace, manifest } = await fixture(1);
    const db = stack.runtime.deps.db;
    const plan = await planHostedIdentityRestore(db, workspace.workspaceId, manifest);
    const handoff = { manifest, manifest_digest: plan.manifestDigest, handoff_secret: randomHex(32) };
    const response = await stack.app.request('/v1/agents/hosted-restore/prepare', {
      method: 'POST', headers: { authorization: `Bearer ${workspace.workspaceKey}`, 'content-type': 'application/json', 'x-relaycast-origin-actor': header },
      body: JSON.stringify(handoff),
    });
    expect(response.status).toBe(200);
    await activateHostedIdentityRestore(db, workspace.workspaceId, manifest, plan.manifestDigest, handoff.handoff_secret);
    const audit = (await db.select().from(agentIdentityAudit)).find(row => row.action === 'hosted_restore')!;
    expect(audit.actor).toBe(expected);
    expect(audit.originActor).toBe(expected);
  });

  it('refuses another owner, workspace, release generation, or invented conversation', async () => {
    const { workspace, manifest } = await fixture();
    const db = stack.runtime.deps.db;
    for (const changed of [
      { ...manifest, owner_hash: await sha256Hex('other-owner') },
      { ...manifest, cloud_workspace_id: 'other-workspace' },
      { ...manifest, targets: manifest.targets.map((target, index) => index ? target : { ...target, released_at: '2020-01-01T00:00:00.000Z' }) },
      { ...manifest, targets: manifest.targets.map((target, index) => index ? target : { ...target, conversation_ids: ['unrelated-conversation'] }) },
    ]) {
      await expect(planHostedIdentityRestore(db, workspace.workspaceId, changed)).rejects.toMatchObject({ status: 409 });
    }
    await expect(planHostedIdentityRestore(db, 'other-workspace', manifest)).rejects.toMatchObject({ status: 409 });
  });

  it('refuses a newly occupied original name without disturbing its holder', async () => {
    const { workspace, manifest } = await fixture();
    const db = stack.runtime.deps.db;
    const replacement = await registerAgent(stack.app, workspace.workspaceKey, manifest.targets[0].original_name.toUpperCase());
    await expect(planHostedIdentityRestore(db, workspace.workspaceId, manifest)).rejects.toMatchObject({ code: 'restore_name_conflict' });
    const [row] = await db.select().from(agents).where(eq(agents.id, replacement.agentId));
    expect(row.status).toBe('active');
  });

  async function preparedFixture() {
    const fixtureResult = await fixture();
    const db = stack.runtime.deps.db;
    const plan = await planHostedIdentityRestore(db, fixtureResult.workspace.workspaceId, fixtureResult.manifest);
    const secret = randomHex(32);
    const args = [db, fixtureResult.workspace.workspaceId, fixtureResult.manifest, plan.manifestDigest, secret] as const;
    const before = await db.select().from(agents);
    const prepared = await prepareHostedIdentityRestore(...args, 'test-operator');
    expect(await db.select().from(agents)).toEqual(before);
    return { ...fixtureResult, args, prepared, secret };
  }

  for (const mode of ['transaction', 'D1 batch'] as const) {
    it.skipIf(mode === 'D1 batch' && Boolean(conformancePgDb()))(`restores exact IDs and accessible history once through ${mode}`, async () => {
      const { workspace, manifest, args, prepared, credentials, secret } = await preparedFixture();
      const db = stack.runtime.deps.db;
      const beforeMessages = await sqlx.all(db, sql`SELECT id, agent_id FROM messages ORDER BY id`);
      if (mode === 'D1 batch') attachFakeBatch(stack, db);
      const limit = mode === 'D1 batch' ? enforceD1ParameterLimit(stack) : undefined;
      try {
        // Simulate a lost prepare response: it must recover the same tokens.
        expect(await prepareHostedIdentityRestore(...args, 'test-operator')).toEqual(prepared);
        for (const credential of prepared.credentials) {
          const response = await stack.app.request('/v1/agent', { headers: { authorization: `Bearer ${credential.token}` } });
          expect(response.status).toBe(401);
        }
        await expect(activateHostedIdentityRestore(...args)).resolves.toMatchObject({ phase: 'active', replayed: false });
        await expect(activateHostedIdentityRestore(...args)).resolves.toMatchObject({ phase: 'active', replayed: true });
        const audit = await db.select().from(agentIdentityAudit);
        expect(audit.filter(row => row.action === 'hosted_restore')).toHaveLength(3);
        expect(await sqlx.all(db, sql`SELECT id, agent_id FROM messages ORDER BY id`)).toEqual(beforeMessages);
        for (const target of manifest.targets) {
          const credential = prepared.credentials.find(row => row.agent_id === target.agent_id)!;
          const [agent] = await db.select().from(agents).where(eq(agents.id, target.agent_id));
          expect(agent.name).toBe(target.original_name);
          expect(agent.metadata?.chat_grant_id).toBe(manifest.grant_id);
          const [node] = await db.select().from(nodes).where(eq(nodes.id, agent.locationNodeId!));
          expect(`${agent.name}@${node.machineId}`).toBe(`${target.original_name}@${target.original_machine_id}`);
          const history = await stack.app.request(`/v1/dm/${target.conversation_ids[0]}/messages`, {
            headers: { authorization: `Bearer ${credential.token}` },
          });
          expect(history.status).toBe(200);
          expect(await history.text()).toContain('Retained test history');
        }
        for (const token of credentials) {
          expect((await stack.app.request('/v1/agent', { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
        }
        const [journal] = await db.select().from(hostedIdentityRestores);
        for (const credential of prepared.credentials) expect(JSON.stringify(journal)).not.toContain(credential.token);
        expect(JSON.stringify(journal)).not.toContain(secret);
        await expect(cancelHostedIdentityRestore(db, workspace.workspaceId, manifest.operation_id, args[3]))
          .rejects.toMatchObject({ code: 'restore_forward_repair_required' });
      } finally { limit?.restore(); }
    });
  }

  it('cancels only prepared state, retains the receipt, and never revives its tokens', async () => {
    const { workspace, manifest, args, prepared } = await preparedFixture();
    const db = stack.runtime.deps.db;
    const before = await db.select().from(agents);
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(cancelHostedIdentityRestore(db, workspace.workspaceId, manifest.operation_id, args[3]))
        .resolves.toMatchObject({ phase: 'cancelled' });
    }
    expect(await db.select().from(agents)).toEqual(before);
    expect(await db.select().from(hostedIdentityRestores)).toHaveLength(1);
    await expect(activateHostedIdentityRestore(...args)).rejects.toMatchObject({ code: 'restore_cancelled' });
    await expect(prepareHostedIdentityRestore(...args, 'test-operator')).rejects.toMatchObject({ code: 'restore_cancelled' });
    for (const credential of prepared.credentials) {
      expect((await stack.app.request('/v1/agent', { headers: { authorization: `Bearer ${credential.token}` } })).status).toBe(401);
    }
  });

  it('refuses a changed manifest, handoff key, or before-state on an existing operation', async () => {
    const { args, manifest } = await preparedFixture();
    const [db, workspaceId, , digest, secret] = args;
    await expect(prepareHostedIdentityRestore(db, workspaceId, { ...manifest, owner_hash: await sha256Hex('other') }, digest, secret, 'operator'))
      .rejects.toMatchObject({ code: 'restore_operation_conflict' });
    await expect(prepareHostedIdentityRestore(db, workspaceId, manifest, digest, randomHex(32), 'operator'))
      .rejects.toMatchObject({ code: 'restore_operation_conflict' });
    await db.update(agents).set({ tokenHash: await sha256Hex('another-revocation') }).where(eq(agents.id, manifest.targets[0].agent_id));
    await expect(activateHostedIdentityRestore(...args)).rejects.toMatchObject({ code: 'restore_before_state_changed' });
  });

  it.skipIf(Boolean(conformancePgDb()))('refuses a changed release generation between planning and the atomic D1 batch', async () => {
    const { args, manifest } = await preparedFixture();
    const db = stack.runtime.deps.db;
    attachFakeBatch(stack, db, async () => {
      await db.update(agents).set({ tokenHash: await sha256Hex('concurrent-release') }).where(eq(agents.id, manifest.targets[1].agent_id));
    });
    await expect(activateHostedIdentityRestore(...args)).rejects.toMatchObject({ code: 'restore_before_state_changed' });
    const all = await db.select().from(agents);
    for (const target of manifest.targets) expect(all.find(row => row.id === target.agent_id)?.status).toBe('released');
    expect((await db.select().from(hostedIdentityRestores))[0].phase).toBe('prepared');
    expect(await db.select().from(agentIdentityAudit)).toEqual([]);
  });

  it('requires workspace authority and returns a secret-free dry run', async () => {
    const { workspace, manifest, peer } = await fixture();
    const send = (token: string) => stack.app.request('/v1/agents/hosted-restore/plan', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(manifest),
    });
    expect((await send(peer.token)).status).toBe(401);
    const response = await send(workspace.workspaceKey);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain('beforeImages');
    expect(text).not.toContain('tokenHash');
    expect(await stack.runtime.deps.db.select().from(hostedIdentityRestores)).toEqual([]);
  });

  for (const mode of ['transaction', 'D1 batch'] as const) {
    it.skipIf(mode === 'D1 batch' && Boolean(conformancePgDb()))(`rolls back the entire activation on a late audit conflict through ${mode}`, async () => {
      const { args, manifest, workspace } = await preparedFixture();
      const db = stack.runtime.deps.db;
      const before = await db.select().from(agents);
      const beforeNodes = await db.select().from(nodes);
      await db.insert(agentIdentityAudit).values({
        id: `restore_${manifest.operation_id}_2`, workspaceId: workspace.workspaceId,
        agentId: manifest.targets[2].agent_id, agentName: manifest.targets[2].original_name,
        action: 'test_conflict', authority: 'workspace_admin', actor: 'fixture', reason: 'fixture', originActor: 'fixture',
      });
      if (mode === 'D1 batch') attachFakeBatch(stack, db);
      const response = await stack.app.request('/v1/agents/hosted-restore/activate', {
        method: 'POST', headers: { authorization: `Bearer ${workspace.workspaceKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ manifest, manifest_digest: args[3], handoff_secret: args[4] }),
      });
      expect(response.status).toBe(500);
      const body = await response.text();
      expect(body).not.toContain(args[4]);
      expect(body).not.toContain('INSERT');
      expect(body).not.toContain('constraint');
      expect(await db.select().from(agents)).toEqual(before);
      expect(await db.select().from(nodes)).toEqual(beforeNodes);
      expect((await db.select().from(hostedIdentityRestores))[0].phase).toBe('prepared');
      expect(await db.select().from(agentIdentityAudit)).toHaveLength(1);
    });
  }
  it('rejects names that collide after canonicalization before preview', async () => {
    const { manifest } = await fixture();
    manifest.targets[1].original_name = manifest.targets[0].original_name.toUpperCase();
    expect(hostedRestoreManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it('retires former recovery proofs and sender incarnations atomically', async () => {
    const { manifest, workspace } = await fixture();
    const db = stack.runtime.deps.db;
    const target = manifest.targets[0];
    await db.insert(agentRecoveryCredentials).values({ id: 'old-proof', workspaceId: workspace.workspaceId, agentId: target.agent_id,
      proofKind: 'work_unit', verifierHash: await sha256Hex('former-proof'), workUnitId: 'old-work-unit' });
    await db.insert(agentDeviceTokens).values({ id: 'old-device', workspaceId: workspace.workspaceId, agentId: target.agent_id, deviceId: 'old-device', deviceName: 'old-device', deviceKind: 'test', tokenHash: await sha256Hex('old-device-token') });
    const now = new Date();
    await db.insert(senderIncarnations).values({ id: 'old-incarnation', workspaceId: workspace.workspaceId, agentId: target.agent_id,
      publicKey: 'test-public-key', enrollmentRef: 'test-enrollment', enrollmentRevision: '1', logicalRuntimeId: 'old-runtime',
      issuedAt: now, observedAt: now, validUntil: new Date(now.getTime()+60_000) });
    const oldProofRequest = () => stack.app.request(`/v1/agents/${target.original_name}/recover`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expected_agent_id: target.agent_id, recovery_proof: 'former-proof' }),
    });
    expect((await oldProofRequest()).status).toBe(403);
    const plan = await planHostedIdentityRestore(db, workspace.workspaceId, manifest);
    const args = [db, workspace.workspaceId, manifest, plan.manifestDigest, randomHex(32)] as const;
    await prepareHostedIdentityRestore(...args, 'test-operator');
    await activateHostedIdentityRestore(...args);
    expect((await oldProofRequest()).status).toBe(403);
    expect(await db.select().from(agentRecoveryCredentials)).toEqual([]);
    expect(await db.select().from(agentDeviceTokens)).toEqual([]);
    const [incarnation] = await db.select().from(senderIncarnations);
    expect(incarnation.retiredAt).not.toBeNull();
    expect(incarnation.fence).toBe(1);
    const captured = JSON.parse((await db.select().from(hostedIdentityRestores))[0].beforeImages) as Array<{ agent: { id: string }; recoveryCredentials: unknown[]; deviceTokens: unknown[] }>;
    const before = captured.find(row => row.agent.id === target.agent_id)!;
    expect(before.recoveryCredentials).toHaveLength(1);
    expect(before.deviceTokens).toHaveLength(1);
    await activateHostedIdentityRestore(...args);
    expect((await db.select().from(senderIncarnations))[0].fence).toBe(1);
  });

  it.skipIf(Boolean(conformancePgDb()))('plans and activates 100 retained conversations within the D1 parameter limit', async () => {
    const { manifest, workspace } = await fixture();
    const db = stack.runtime.deps.db;
    const target = manifest.targets[0];
    const [conversation] = await db.select().from(dmConversations).where(eq(dmConversations.id, target.conversation_ids[0]));
    for (let index=1; index<100; index++) {
      const id = `retained-${index}`;
      await db.insert(dmConversations).values({ id, workspaceId: workspace.workspaceId, channelId: conversation.channelId, dmType: '1:1' });
      const pair = [target.agent_id, `peer-${index}`].sort();
      await db.insert(dmConversationReservations).values({ conversationId:id, workspaceId:workspace.workspaceId, participantOneId:pair[0], participantTwoId:pair[1] });
      target.conversation_ids.push(id);
    }
    attachFakeBatch(stack, db);
    const limit = enforceD1ParameterLimit(stack);
    try {
      const plan=await planHostedIdentityRestore(db,workspace.workspaceId,manifest);
      const args=[db,workspace.workspaceId,manifest,plan.manifestDigest,randomHex(32)] as const;
      await prepareHostedIdentityRestore(...args,'test-operator');
      await activateHostedIdentityRestore(...args);
      expect((await db.select().from(dmParticipants).where(eq(dmParticipants.agentId,target.agent_id)))).toHaveLength(100);
      expect(limit.maxObserved()).toBeLessThanOrEqual(100);
    } finally { limit.restore(); }
  });

  it('fences restored credentials by expected immutable ID without deleting identity or history', async () => {
    const { args, manifest, workspace, prepared } = await preparedFixture();
    const db = stack.runtime.deps.db;
    await activateHostedIdentityRestore(...args);
    const target = manifest.targets[0];
    const messages = await sqlx.all(db, sql`SELECT id, agent_id FROM messages ORDER BY id`);
    const memberships = await db.select().from(dmParticipants);
    const fence = (expectedId: string) => stack.app.request(`/v1/agents/${target.original_name}/revoke-token`, {
      method: 'POST', headers: { authorization: `Bearer ${workspace.workspaceKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expected_agent_id: expectedId, actor: 'restore-operator', reason: 'hosted restore containment' }),
    });
    expect((await fence('different-identity')).status).toBe(409);
    const token = prepared.credentials.find(row => row.agent_id === target.agent_id)!.token;
    expect((await stack.app.request('/v1/agent', { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    const response = await fence(target.agent_id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { agent_id: target.agent_id } });
    expect((await stack.app.request('/v1/agent', { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
    const [current] = await db.select().from(agents).where(eq(agents.id, target.agent_id));
    expect(current.name).toBe(target.original_name);
    expect(current.status).not.toBe('released');
    expect(await sqlx.all(db, sql`SELECT id, agent_id FROM messages ORDER BY id`)).toEqual(messages);
    expect(await db.select().from(dmParticipants)).toEqual(memberships);
    await expect(activateHostedIdentityRestore(...args)).rejects.toMatchObject({ code: 'restore_active_generation_changed' });
  });

  it.skipIf(!conformancePgDb())('refuses a PostgreSQL node-address writer committed after the last plan read', async () => {
    const { args, manifest } = await preparedFixture();
    const db = stack.runtime.deps.db;
    const [peerNode] = await db.select().from(nodes);
    const atomic = requireTransactionCapability(db);
    const original = atomic.withTransaction.bind(atomic);
    let releaseWriter!: () => void;
    let writerReady!: () => void;
    let activationReady!: () => void;
    const release = new Promise<void>(resolve => { releaseWriter = resolve; });
    const ready = new Promise<void>(resolve => { writerReady = resolve; });
    const activating = new Promise<void>(resolve => { activationReady = resolve; });
    const writer = original(async tx => {
      await tx.update(nodes).set({ machineId: manifest.targets[0].original_machine_id }).where(eq(nodes.id, peerNode.id));
      writerReady();
      await release;
    });
    await ready;
    atomic.withTransaction = fn => { activationReady(); return original(fn); };
    const activation = activateHostedIdentityRestore(...args);
    try {
      await activating;
      releaseWriter();
      await writer;
      await expect(activation).rejects.toMatchObject({ code: 'restore_before_state_changed' });
      expect((await db.select().from(hostedIdentityRestores))[0].phase).toBe('prepared');
    } finally {
      releaseWriter();
      atomic.withTransaction = original;
      await writer;
    }
  });

  it.skipIf(Boolean(conformancePgDb()))('refuses a node-address conflict introduced after the last plan read', async () => {
    const { args, manifest }=await preparedFixture();
    const db=stack.runtime.deps.db;
    const [peerNode]=await db.select().from(nodes);
    attachFakeBatch(stack,db,async()=>{
      await db.update(nodes).set({ machineId:manifest.targets[0].original_machine_id }).where(eq(nodes.id,peerNode.id));
    });
    await expect(activateHostedIdentityRestore(...args)).rejects.toMatchObject({code:'restore_before_state_changed'});
    expect((await db.select().from(hostedIdentityRestores))[0].phase).toBe('prepared');
  });

  it.skipIf(Boolean(conformancePgDb()))('a losing activation verifies live generation before reporting replay', async () => {
    const { args, manifest, prepared }=await preparedFixture();
    const db=stack.runtime.deps.db;
    attachFakeBatch(stack,db,async()=>{
      // Another activation committed after this call planned, then a holder rotated.
      await db.update(hostedIdentityRestores).set({phase:'active',activationNonce:'another-winner'});
      for (const target of manifest.targets) {
        await db.update(agents).set({name:target.original_name,status:'active',tokenHash:await sha256Hex(prepared.credentials.find(value=>value.agent_id===target.agent_id)!.token)})
          .where(eq(agents.id,target.agent_id));
      }
      await db.update(agents).set({tokenHash:await sha256Hex('subsequent-rotation')}).where(eq(agents.id,manifest.targets[0].agent_id));
    });
    await expect(activateHostedIdentityRestore(...args)).rejects.toMatchObject({code:'restore_active_generation_changed'});
  });

});
