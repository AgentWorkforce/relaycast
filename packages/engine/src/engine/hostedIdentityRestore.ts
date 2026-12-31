import { and, eq, inArray, or, sql, exists, notExists, isNull, getTableColumns, SQL, type Table } from 'drizzle-orm';
import { z } from 'zod';
import {
  workspaces, agents, agentNodeBindings, agentRecoveryCredentials, channelMembers,
  dmConversationReservations, dmConversations, dmParticipants, nodes, hostedIdentityRestores, agentIdentityAudit, senderIncarnations, agentDeviceTokens,
} from '../db/tables.js';
import { sha256Hex, randomHex } from '../lib/crypto.js';
import { codedError } from '../lib/httpError.js';
import { runAtomicWrites, type EngineDb, type AtomicWrite } from '../ports/database.js';
import { directNodeIdForAgent } from './node.js';
import { issueCredential } from '../auth/credentials.js';
import * as sqlx from '../db/sqlx.js';

const MAX_PREPARED_OPERATIONS = 10;
const MAX_SEALED_CREDENTIAL_BYTES = 65_536;
const credentialSchema = z.array(z.object({ agent_id: z.string().min(1).max(128), token: z.string().min(1).max(4096) }).strict()).min(1).max(10);

const id = z.string().min(1).max(128);
/** An operator-reviewed manifest. No ordinal lookup, replacement registration,
 * historical grant inference, or customer identifier is built into this code. */
export const hostedRestoreManifestSchema = z.object({
  operation_id: z.string().uuid(),
  grant_id: z.string().uuid(),
  cloud_workspace_id: id,
  owner_hash: z.string().regex(/^[a-f0-9]{64}$/),
  targets: z.array(z.object({
    agent_id: id,
    original_name: id,
    original_machine_id: id,
    released_at: z.iso.datetime(),
    // Explicit review of the retained pair reservations is required. A message
    // authored in a channel is never permission to join that channel.
    conversation_ids: z.array(id).max(100),
  }).strict()).min(1).max(10),
}).strict().superRefine((manifest, ctx) => {
  for (const key of ['agent_id', 'original_name', 'original_machine_id'] as const) {
    if (new Set(manifest.targets.map(target => key === 'original_name' ? target[key].toLowerCase() : target[key])).size !== manifest.targets.length) {
      ctx.addIssue({ code: 'custom', message: `Duplicate ${key}` });
    }
  }
  if (manifest.targets.some(target => new Set(target.conversation_ids).size !== target.conversation_ids.length)) {
    ctx.addIssue({ code: 'custom', message: 'Duplicate conversation' });
  }
});

export type HostedRestoreManifest = z.infer<typeof hostedRestoreManifestSchema>;

export function canonicalRestoreManifest(input: HostedRestoreManifest): HostedRestoreManifest {
  const parsed = hostedRestoreManifestSchema.parse(input);
  return {
    operation_id: parsed.operation_id,
    grant_id: parsed.grant_id,
    cloud_workspace_id: parsed.cloud_workspace_id,
    owner_hash: parsed.owner_hash,
    targets: parsed.targets.map(target => ({
      ...target, conversation_ids: [...target.conversation_ids].sort(),
    })).sort((a, b) => a.agent_id.localeCompare(b.agent_id)),
  };
}

function refuse(code: string): never {
  // Stable reason codes only; never stringify database exceptions, proofs or rows.
  throw codedError('Hosted identity restore precondition failed', code, 409);
}

export type HostedRestoreBefore = {
  agent: typeof agents.$inferSelect;
  recoveryCredentials: (typeof agentRecoveryCredentials.$inferSelect)[];
  deviceTokens: (typeof agentDeviceTokens.$inferSelect)[];
  senderIncarnations: (typeof senderIncarnations.$inferSelect)[];
  reservations: (typeof dmConversationReservations.$inferSelect)[];
  conversations: (typeof dmConversations.$inferSelect)[];
};

/** Read-only preview and private before-images. This function issues SELECTs
 * only: no credential generation, journal insertion or name reservation.
 * beforeImages must stay in the service journal; only preview is a wire result. */
export async function planHostedIdentityRestore(db: EngineDb, workspaceId: string, input: HostedRestoreManifest) {
  const manifest = canonicalRestoreManifest(input);
  const beforeImages: HostedRestoreBefore[] = [];
  for (const target of manifest.targets) {
    const [agent] = await db.select().from(agents).where(and(
      eq(agents.workspaceId, workspaceId), eq(agents.id, target.agent_id),
    ));
    if (!agent || agent.status !== 'released' || agent.type !== 'agent') refuse('restore_not_released');
    const metadata = agent.metadata ?? {};
    const release = z.object({
      reason: z.literal('Hosted MCP participant left'),
      released_at: z.literal(target.released_at),
      previous_name: z.literal(target.original_name),
    }).safeParse(metadata.release);
    if (!release.success) refuse('restore_release_changed');
    if (metadata.source !== 'cloud-hosted-mcp'
      || metadata.cloud_workspace_id !== manifest.cloud_workspace_id
      || metadata.owner_hash !== manifest.owner_hash) refuse('restore_owner_mismatch');
    if (agent.locationNodeId !== null || agent.originNodeId !== null
      || agent.canonicalName !== null || agent.previousTokenHash !== null
      || agent.previousTokenExpiresAt !== null) refuse('restore_tombstone_changed');
    const liveNames = await db.select({ id: agents.id, name: agents.name, status: agents.status }).from(agents)
      .where(eq(agents.workspaceId, workspaceId));
    if (liveNames.some(other => other.id !== agent.id
      && (other.name === target.original_name
        || (other.status !== 'released' && other.name.toLowerCase() === target.original_name.toLowerCase())))) {
      refuse('restore_name_conflict');
    }
    const [nodeRows, bindings, channels, memberships, credentials, reservations, incarnations, deviceTokens] = await Promise.all([
      db.select().from(nodes).where(or(eq(nodes.id, directNodeIdForAgent(agent.id)), and(
        eq(nodes.workspaceId, workspaceId), eq(nodes.machineId, target.original_machine_id),
      ))),
      db.select().from(agentNodeBindings).where(eq(agentNodeBindings.agentId, agent.id)),
      db.select().from(channelMembers).where(eq(channelMembers.agentId, agent.id)),
      db.select().from(dmParticipants).where(eq(dmParticipants.agentId, agent.id)),
      db.select().from(agentRecoveryCredentials).where(eq(agentRecoveryCredentials.agentId, agent.id)),
      db.select().from(dmConversationReservations).where(and(
        eq(dmConversationReservations.workspaceId, workspaceId),
        or(eq(dmConversationReservations.participantOneId, agent.id), eq(dmConversationReservations.participantTwoId, agent.id)),
      )),
      db.select().from(senderIncarnations).where(and(eq(senderIncarnations.workspaceId, workspaceId), eq(senderIncarnations.agentId, agent.id))),
      db.select().from(agentDeviceTokens).where(and(eq(agentDeviceTokens.workspaceId, workspaceId), eq(agentDeviceTokens.agentId, agent.id))),
    ]);
    if (nodeRows.length || bindings.length || channels.length || memberships.length) refuse('restore_routing_conflict');
    if (credentials.some(row => row.workspaceId !== workspaceId)) refuse('restore_owner_mismatch');
    // An omitted historical pair would hide retained history. An extra pair
    // would grant access to a conversation never reserved for this identity.
    const reservedIds = reservations.map(row => row.conversationId).sort();
    if (JSON.stringify(reservedIds) !== JSON.stringify(target.conversation_ids)) refuse('restore_membership_changed');
    const conversations = reservedIds.length === 0 ? [] : await db.select().from(dmConversations)
      .where(and(eq(dmConversations.workspaceId, workspaceId), sqlx.inJsonArray(db, dmConversations.id, reservedIds)));
    if (conversations.length !== reservedIds.length || conversations.some(row => row.dmType !== '1:1')) {
      refuse('restore_membership_changed');
    }
    beforeImages.push({ agent,
      deviceTokens: deviceTokens.sort((a, b) => a.id.localeCompare(b.id)),
      senderIncarnations: incarnations.sort((a, b) => a.id.localeCompare(b.id)),
      recoveryCredentials: credentials.sort((a, b) => a.id.localeCompare(b.id)),
      reservations: reservations.sort((a, b) => a.conversationId.localeCompare(b.conversationId)),
      conversations: conversations.sort((a, b) => a.id.localeCompare(b.id)),
    });
  }
  const manifestDigest = await sha256Hex(JSON.stringify({ workspace_id: workspaceId, manifest, beforeImages }));
  return {
    manifest, manifestDigest, beforeImages,
    preview: {
      operation_id: manifest.operation_id,
      manifest_digest: manifestDigest,
      dry_run: true as const,
      targets: manifest.targets.map(target => ({
        agent_id: target.agent_id,
        original_address: `${target.original_name}@${target.original_machine_id}`,
        changes: {
          agents: { action: 'update_existing', id: target.agent_id,
            values: { name: target.original_name, canonical_name: target.original_name.toLowerCase(),
              handle: `@${target.original_name}`, status: 'active', token_hash: 'fresh credential generation',
              location_type: 'via_node', location_node_id: directNodeIdForAgent(target.agent_id),
              origin_node_id: directNodeIdForAgent(target.agent_id), status_updated_at: 'database activation time' },
            metadata: { action: 'merge', chat_grant_id: manifest.grant_id, other_fields: 'preserved' } },
          nodes: { action: 'insert_if_absent', id: directNodeIdForAgent(target.agent_id),
            name: `direct-${target.agent_id}`, machine_id: target.original_machine_id, role: 'direct', kind: 'ws',
            delivery_adapter: 'ws.node.v1', status: 'offline', token_hash: 'unheld random fence',
            max_agents: 1, active_agents: 1, handlers_live: false, other_fields: 'schema defaults' },
          agent_node_bindings: { action: 'insert_if_absent', agent_id: target.agent_id,
            node_id: directNodeIdForAgent(target.agent_id), status: 'active', priority: 0, session_ref: null },
          dm_participants: { action: 'insert_if_absent', conversation_ids: target.conversation_ids,
            agent_id: target.agent_id, joined_at: 'activation time', left_at: null, last_read_id: null },
          agent_identity_audit: { action: 'append' },
          agent_recovery_credentials: { action: 'delete old recovery verifiers for this actor' },
          sender_incarnations: { action: 'retire open incarnations and increment their fences' },
          agent_device_tokens: { action: 'delete remaining former-holder tokens' },
        },
      })),
      history: 'retained_in_place' as const,
      activation_rollback: 'reviewed_forward_repair_required' as const,
    },
  };
}

const handoffSchema = z.string().regex(/^[a-f0-9]{64}$/);
type RestoreCredential = { agent_id: string; token: string };
const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, value => parseInt(value, 16));
const encode64 = (value: Uint8Array) => btoa(String.fromCharCode(...value));
const decode64 = (value: string) => Uint8Array.from(atob(value), value => value.charCodeAt(0));

/** The coordinator persists this random handoff key under its established
 * credential encryption before calling prepare. The engine stores only its
 * verifier and an authenticated ciphertext; lost responses recover the same
 * issued credentials, including across credential-format changes. */
async function handoffKey(secret: string) {
  handoffSchema.parse(secret);
  return crypto.subtle.importKey('raw', bytes(secret), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
const aad = (workspaceId: string, operationId: string, digest: string) =>
  new TextEncoder().encode(JSON.stringify(['hosted-restore:v1', workspaceId, operationId, digest]));

async function sealCredentials(value: RestoreCredential[], secret: string, additionalData: Uint8Array<ArrayBuffer>) {
  credentialSchema.parse(value);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, await handoffKey(secret),
    new TextEncoder().encode(JSON.stringify(value)));
  const sealed = `${encode64(iv)}.${encode64(new Uint8Array(encrypted))}`;
  if (sealed.length > MAX_SEALED_CREDENTIAL_BYTES) refuse('restore_handoff_limit');
  return sealed;
}

async function openCredentials(sealed: string, secret: string, additionalData: Uint8Array<ArrayBuffer>): Promise<RestoreCredential[]> {
  if (sealed.length > MAX_SEALED_CREDENTIAL_BYTES) refuse('restore_handoff_limit');
  const [iv, payload] = sealed.split('.');
  const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode64(iv), additionalData }, await handoffKey(secret), decode64(payload));
  return credentialSchema.parse(JSON.parse(new TextDecoder().decode(clear)));
}

async function receipt(db: EngineDb, workspaceId: string, operationId: string) {
  const [row] = await db.select().from(hostedIdentityRestores).where(and(
    eq(hostedIdentityRestores.workspaceId, workspaceId), eq(hostedIdentityRestores.operationId, operationId),
  ));
  return row;
}

/** Prepare changes only the protected journal. Released credentials remain
 * unusable and ordinary registration/recovery semantics remain unchanged. */
export async function prepareHostedIdentityRestore(
  db: EngineDb, workspaceId: string, input: HostedRestoreManifest, expectedDigest: string, handoffSecret: string, actor: string,
) {
  handoffSchema.parse(handoffSecret);
  const manifest = canonicalRestoreManifest(input);
  const manifestText = JSON.stringify(manifest);
  const digest = z.string().regex(/^[a-f0-9]{64}$/).parse(expectedDigest);
  const handoffHash = await sha256Hex(handoffSecret);
  let row = await receipt(db, workspaceId, manifest.operation_id);
  if (!row) {
    const plan = await planHostedIdentityRestore(db, workspaceId, manifest);
    if (plan.manifestDigest !== digest) refuse('restore_before_state_changed');
    const credentials = await Promise.all(manifest.targets.map(async target => ({
      agent_id: target.agent_id, token: await issueCredential(db, 'agent', workspaceId),
    })));
    const sealed = await sealCredentials(credentials, handoffSecret, aad(workspaceId, manifest.operation_id, digest));
    // Serialize workspace quota decisions on PostgreSQL; D1/SQLite serialize
    // the atomic unit. The guarded INSERT also makes retries safe at capacity.
    await runAtomicWrites(db, writeDb => [
      sqlx.lockSelectedRows(writeDb, writeDb.select({ id: workspaces.id }).from(workspaces)
        .where(eq(workspaces.id, workspaceId))),
      insertFrom(writeDb, hostedIdentityRestores, {
        operationId: manifest.operation_id, workspaceId, manifestDigest: digest, manifest: manifestText,
        beforeImages: JSON.stringify(plan.beforeImages), handoffHash, sealedCredentials: sealed,
        phase: 'prepared', actor,
      }, workspaces, and(eq(workspaces.id, workspaceId),
        sql`(SELECT count(*) FROM ${hostedIdentityRestores} WHERE ${hostedIdentityRestores.workspaceId} = ${workspaceId}
          AND ${hostedIdentityRestores.phase} = 'prepared') < ${MAX_PREPARED_OPERATIONS}`)!, true),
    ], { requireAtomic: true });
    row = await receipt(db, workspaceId, manifest.operation_id);
    if (!row) refuse('restore_prepared_limit');
  }
  if (!row || row.manifest !== manifestText || row.manifestDigest !== digest || row.handoffHash !== handoffHash) {
    refuse('restore_operation_conflict');
  }
  if (row.phase === 'cancelled') refuse('restore_cancelled');
  return { operation_id: manifest.operation_id, manifest_digest: digest, phase: row.phase,
    credentials: await openCredentials(row.sealedCredentials, handoffSecret, aad(workspaceId, manifest.operation_id, digest)) };
}

/** All values use their bound column encoder (including JSON and dates), and
 * every insert is gated by the receipt transition in the same atomic unit. */
function insertWhen(db: EngineDb, table: Table, values: Record<string, unknown>, proof: SQL): AtomicWrite {
  return insertFrom(db, table, values, hostedIdentityRestores, proof);
}

function insertFrom(db: EngineDb, table: Table, values: Record<string, unknown>, source: Table, proof: SQL, onConflictDoNothing = false): AtomicWrite {
  const fields = Object.entries(sqlx.insertColumns(table)).map(([key, column]) => {
    const value = values[key] === undefined ? column.default ?? null : values[key];
    return value instanceof SQL ? value : sql`${sql.param(value, column)}`;
  });
  return sqlx.insertSelect(db, table, sql`SELECT ${sql.join(fields, sql`, `)} FROM ${source} WHERE ${proof}`, { onConflictDoNothing });
}

function exactAgent(before: typeof agents.$inferSelect): SQL {
  return and(...Object.entries(getTableColumns(agents)).filter(([key]) => key !== 'rowid').map(([key, column]) => {
    const value = before[key as keyof typeof before];
    return value === null ? isNull(column) : eq(column, value);
  }))!;
}

/** Activate only after the coordinator has committed the encrypted participant
 * handoff and reconnect reservations. All selected immutable IDs activate in one
 * local atomic unit. Unknown outcomes are reconciled by this operation ID. */
export async function activateHostedIdentityRestore(
  db: EngineDb, workspaceId: string, input: HostedRestoreManifest, expectedDigest: string, handoffSecret: string,
) {
  const manifest = canonicalRestoreManifest(input);
  const row = await receipt(db, workspaceId, manifest.operation_id);
  if (!row || row.manifest !== JSON.stringify(manifest) || row.manifestDigest !== expectedDigest
    || row.handoffHash !== await sha256Hex(handoffSchema.parse(handoffSecret))) refuse('restore_operation_conflict');
  if (row.phase === 'cancelled') refuse('restore_cancelled');
  const credentials = await openCredentials(row.sealedCredentials, handoffSecret, aad(workspaceId, manifest.operation_id, expectedDigest));
  const hashes = await Promise.all(credentials.map(async credential => ({ ...credential, hash: await sha256Hex(credential.token) })));
  async function activeReplay() {
    // An active receipt proves historical activation, not current authority.
    for (const target of manifest.targets) {
      const [current] = await db.select().from(agents).where(and(eq(agents.id, target.agent_id), eq(agents.workspaceId, workspaceId)));
      if (!current || current.status === 'released' || current.name !== target.original_name
        || current.tokenHash !== hashes.find(value => value.agent_id === target.agent_id)?.hash) refuse('restore_active_generation_changed');
    }
    return { operation_id: manifest.operation_id, phase: 'active', replayed: true };
  }
  if (row.phase === 'active') return activeReplay();
  let plan: Awaited<ReturnType<typeof planHostedIdentityRestore>>;
  try {
    plan = await planHostedIdentityRestore(db, workspaceId, manifest);
    if (JSON.stringify(plan.beforeImages) !== row.beforeImages) refuse('restore_before_state_changed');
  } catch (error) {
    const raced = await receipt(db, workspaceId, manifest.operation_id);
    if (raced?.phase === 'active') return activeReplay();
    if (raced?.phase === 'cancelled') refuse('restore_cancelled');
    throw error;
  }
  const nonce = randomHex(16);
  const nodeHashes = await Promise.all(manifest.targets.map(() => sha256Hex(randomHex(32))));
  await runAtomicWrites(db, writeDb => {
    const proof = and(eq(hostedIdentityRestores.workspaceId, workspaceId),
      eq(hostedIdentityRestores.operationId, manifest.operation_id), eq(hostedIdentityRestores.activationNonce, nonce),
      eq(hostedIdentityRestores.phase, 'active'))!;
    const writes: AtomicWrite[] = [];
    // One-time operator activation must also fence node namespace phantoms.
    // PostgreSQL row locks cannot lock an absent machine ID. This brief table
    // lock serializes node INSERT/UPDATE writers until the atomic unit commits.
    if (sqlx.dialectOf(writeDb) === 'pg') {
      const statement = sql`LOCK TABLE ${nodes} IN SHARE ROW EXCLUSIVE MODE`;
      writes.push({ getSQL: () => statement, then: (resolve, reject) => sqlx.run(writeDb, statement).then(resolve, reject) });
    }

    // PostgreSQL row locks serialize identity mutation before evaluating the
    // compare-state transition. SQLite/D1 serialize the whole atomic batch.
    writes.push(sqlx.lockSelectedRows(writeDb, writeDb.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, manifest.targets.map(target => target.agent_id))))
      .orderBy(agents.id)));
    const prepared = and(eq(hostedIdentityRestores.workspaceId, workspaceId),
      eq(hostedIdentityRestores.operationId, manifest.operation_id), eq(hostedIdentityRestores.phase, 'prepared'))!;
    writes.push(writeDb.update(hostedIdentityRestores).set({ activationNonce: `${nonce}:0` }).where(prepared));
    // A bounded condition per statement stays below D1's 100-parameter limit.
    // The chain advances only when every previous check succeeded. A failed
    // check leaves a resumable prepared receipt, with no identity writes.
    const checks = [
      ...plan.beforeImages.map(before => exists(writeDb.select({ id: agents.id }).from(agents).where(exactAgent(before.agent)))),
      ...plan.beforeImages.flatMap(before => [
        notExists(writeDb.select({ id: nodes.id }).from(nodes).where(or(eq(nodes.id, directNodeIdForAgent(before.agent.id)), and(
          eq(nodes.workspaceId, workspaceId), eq(nodes.machineId, manifest.targets.find(target => target.agent_id === before.agent.id)!.original_machine_id),
        )))),

        notExists(writeDb.select({ id: agentNodeBindings.id }).from(agentNodeBindings).where(eq(agentNodeBindings.agentId, before.agent.id))),
        notExists(writeDb.select({ id: channelMembers.channelId }).from(channelMembers).where(eq(channelMembers.agentId, before.agent.id))),
        notExists(writeDb.select({ id: dmParticipants.conversationId }).from(dmParticipants).where(eq(dmParticipants.agentId, before.agent.id))),
        sql`(SELECT count(*) FROM ${dmConversationReservations} WHERE ${dmConversationReservations.workspaceId} = ${workspaceId}
          AND (${dmConversationReservations.participantOneId} = ${before.agent.id} OR ${dmConversationReservations.participantTwoId} = ${before.agent.id})) = ${before.reservations.length}`,
        ...before.reservations.map(pair => exists(writeDb.select({ id: dmConversationReservations.conversationId }).from(dmConversationReservations).where(and(
          eq(dmConversationReservations.workspaceId, workspaceId), eq(dmConversationReservations.conversationId, pair.conversationId),
          eq(dmConversationReservations.participantOneId, pair.participantOneId), eq(dmConversationReservations.participantTwoId, pair.participantTwoId),
        )))),
        ...before.conversations.map(conversation => exists(writeDb.select({ id: dmConversations.id }).from(dmConversations).where(and(
          eq(dmConversations.workspaceId, workspaceId), eq(dmConversations.id, conversation.id),
          eq(dmConversations.dmType, '1:1'), eq(dmConversations.channelId, conversation.channelId),
        )))),
      ]),
    ];
    for (let index = 0; index < checks.length; index++) {
      writes.push(writeDb.update(hostedIdentityRestores).set({ activationNonce: `${nonce}:${index + 1}` }).where(and(
        prepared, eq(hostedIdentityRestores.activationNonce, `${nonce}:${index}`), checks[index],
      )));
    }
    writes.push(writeDb.update(hostedIdentityRestores).set({ phase: 'active', activationNonce: nonce }).where(and(
      prepared, eq(hostedIdentityRestores.activationNonce, `${nonce}:${checks.length}`),
    )));
    for (let index = 0; index < manifest.targets.length; index++) {
      const target = manifest.targets[index];
      const nodeId = directNodeIdForAgent(target.agent_id);
      writes.push(insertWhen(writeDb, nodes, {
        id: nodeId, workspaceId, name: `direct-${target.agent_id}`, machineId: target.original_machine_id,
        tokenHash: nodeHashes[index], kind: 'ws', role: 'direct', deliveryAdapter: 'ws.node.v1',
        deliveryConfig: { implicit: true, agent_id: target.agent_id, agent_name: target.original_name },
        capabilities: [], maxAgents: 1, activeAgents: 1, tags: ['implicit', 'direct'], version: 'implicit',
        status: 'offline', handlersLive: false, load: 0,
      }, proof));
      writes.push(writeDb.update(agents).set({
        name: target.original_name, canonicalName: target.original_name.toLowerCase(), handle: `@${target.original_name}`,
        status: 'active', statusUpdatedAt: sqlx.now(writeDb), tokenHash: hashes.find(value => value.agent_id === target.agent_id)!.hash,
        locationType: 'via_node', locationNodeId: nodeId, originNodeId: nodeId,
        metadata: { ...plan.beforeImages[index].agent.metadata, chat_grant_id: manifest.grant_id },
      }).where(and(eq(agents.id, target.agent_id), exists(writeDb.select({ operationId: hostedIdentityRestores.operationId })
        .from(hostedIdentityRestores).where(proof)))));
      const activated = exists(writeDb.select({ operationId: hostedIdentityRestores.operationId }).from(hostedIdentityRestores).where(proof));
      writes.push(writeDb.delete(agentRecoveryCredentials).where(and(eq(agentRecoveryCredentials.workspaceId, workspaceId),
        eq(agentRecoveryCredentials.agentId, target.agent_id), activated)));
      writes.push(writeDb.update(senderIncarnations).set({ retiredAt: sqlx.greatest(writeDb, sqlx.now(writeDb), senderIncarnations.issuedAt),
        fence: sql`${senderIncarnations.fence} + 1` }).where(and(eq(senderIncarnations.workspaceId, workspaceId),
        eq(senderIncarnations.agentId, target.agent_id), isNull(senderIncarnations.retiredAt), activated)));
      writes.push(writeDb.delete(agentDeviceTokens).where(and(eq(agentDeviceTokens.workspaceId, workspaceId), eq(agentDeviceTokens.agentId, target.agent_id), activated)));
      writes.push(insertWhen(writeDb, agentNodeBindings, {
        id: `restore_${manifest.operation_id}_${index}`, workspaceId, agentId: target.agent_id,
        nodeId, status: 'active', priority: 0,
      }, proof));
      for (const conversationId of target.conversation_ids) {
        writes.push(insertWhen(writeDb, dmParticipants, { conversationId, agentId: target.agent_id }, proof));
      }
      writes.push(insertWhen(writeDb, agentIdentityAudit, {
        id: `restore_${manifest.operation_id}_${index}`, workspaceId, agentId: target.agent_id,
        agentName: target.original_name, action: 'hosted_restore', authority: 'workspace_admin', actor: row.actor,
        reason: 'Reviewed exact-ID hosted restore', sessionRef: manifest.operation_id, nodeId, originActor: row.actor,
      }, proof));
    }
    return writes;
  }, { requireAtomic: true });
  const committed = await receipt(db, workspaceId, manifest.operation_id);
  if (committed?.phase === 'cancelled') refuse('restore_cancelled');
  if (committed?.phase !== 'active') refuse('restore_before_state_changed');
  if (committed.activationNonce !== nonce) return activeReplay();
  return { operation_id: manifest.operation_id, phase: 'active', replayed: false };
}

/** Cancellation before activation needs no identity undo: the tombstones were
 * never changed. After activation, access/history may already have been read;
 * automatic rollback therefore refuses and requires reviewed forward repair. */
export async function cancelHostedIdentityRestore(db: EngineDb, workspaceId: string, operationId: string, digest: string) {
  await db.update(hostedIdentityRestores).set({ phase: 'cancelled', sealedCredentials: '' }).where(and(
    eq(hostedIdentityRestores.workspaceId, workspaceId), eq(hostedIdentityRestores.operationId, operationId),
    eq(hostedIdentityRestores.manifestDigest, digest), eq(hostedIdentityRestores.phase, 'prepared'),
  ));
  const row = await receipt(db, workspaceId, operationId);
  if (!row || row.manifestDigest !== digest) refuse('restore_operation_conflict');
  if (row.phase === 'active') refuse('restore_forward_repair_required');
  return { operation_id: operationId, phase: row.phase };
}

/** Read-only reconciliation; never issue credentials or implicitly prepare. */
export async function getHostedIdentityRestore(db: EngineDb, workspaceId: string, operationId: string) {
  const row = await receipt(db, workspaceId, operationId);
  if (!row) return { operation_id: operationId, phase: 'absent' };
  return { operation_id: operationId, manifest_digest: row.manifestDigest, phase: row.phase };
}
