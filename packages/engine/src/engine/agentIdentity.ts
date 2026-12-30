import { and, eq, gt, gte, inArray, ne, or, sql, isNull, exists, notExists, type SQL } from 'drizzle-orm';
import type { getDb } from '../db/index.js';
import { actionInvocations, agentIdentityAudit, agentRecoveryCredentials, agents, nodes, senderIncarnations, workspaces } from '../db/tables.js';
import { randomHex, sha256Hex } from '../lib/crypto.js';
import { codedError } from '../lib/httpError.js';
import { deleteAgentDeviceTokens } from './agentDevice.js';
import { directNodeIdForAgent } from './node.js';
import { runAtomicWrites, type AtomicWrite } from '../ports/database.js';
import { generateId } from './snowflake.js';
import { AGENT_TOKEN_GRACE_MS } from './tokenRotate.js';
import { DESKTOP_OWNER_RECOVERY_AUDIT_KEY, RELEASED_AGENT_STATUS, withoutOwnerBinding, OWNER_REVOCATION_AUDIT_KEY } from './agent.js';
import { issueCredential } from '../auth/credentials.js';
import * as sqlx from '../db/sqlx.js';

type Db = ReturnType<typeof getDb>;

export type AgentIdentityAuthority =
  | 'current_agent_token'
  | 'origin_node'
  | 'work_unit_proof'
  | 'workspace_admin';

export interface AgentIdentityTarget {
  workspaceId: string;
  agentId: string;
  agentName: string;
}

export interface AgentIdentityAuditContext {
  authority: AgentIdentityAuthority;
  actor: string;
  reason: string;
  sessionRef?: string | null;
  nodeId?: string | null;
  originActor: string;
}

function targetPredicate(target: AgentIdentityTarget) {
  return and(
    eq(agents.workspaceId, target.workspaceId),
    eq(agents.id, target.agentId),
    eq(agents.name, target.agentName),
    ne(agents.status, RELEASED_AGENT_STATUS),
  );
}

/**
 * End the direct-node token (`POST /v1/agent/node-token`) of a holder whose
 * agent credentials this atomic unit just replaced with `newTokenHash`. That
 * node token speaks as the agent, and on the agent's origin node also recovers
 * its shared token. The hash is overwritten in the row, so an older handler
 * refuses the token too. The row stays: the next holder mints on it. Its
 * device binding also stays, as the dead binding refuses sockets of hosts that
 * do not track which token opened each one.
 */
function fenceDirectNodeCredential(
  writeDb: Db,
  target: AgentIdentityTarget,
  newTokenHash: string,
  fencedNodeTokenHash: string,
): AtomicWrite {
  return writeDb.update(nodes).set({
    tokenHash: fencedNodeTokenHash,
    previousTokenHash: null,
    previousTokenExpiresAt: null,
    rotationIdempotencyKeyHash: null,
    rotationRequestDigest: null,
    provenLiveAt: null,
  }).where(and(
    eq(nodes.workspaceId, target.workspaceId),
    eq(nodes.id, directNodeIdForAgent(target.agentId)),
    exists(writeDb.select({ id: agents.id }).from(agents).where(and(
      targetPredicate(target), eq(agents.tokenHash, newTokenHash),
    ))),
  ));
}

/**
 * Fail the built-in releases of the former holder still open on its direct
 * node. Only its socket could answer them, that socket is about to close, and
 * no sweep retries a dispatched release. A release names its node in
 * `handler_node_id` before the frame is sent and in `dispatched_node_id` after;
 * failing it in between also makes that later write miss.
 */
function failFormerHolderReleases(writeDb: Db, target: AgentIdentityTarget, newTokenHash: string) {
  const directNodeId = directNodeIdForAgent(target.agentId);
  return writeDb.update(actionInvocations).set({
    status: 'failed',
    error: 'agent_release_generation_conflict',
    completedAt: new Date(),
  }).where(and(
    eq(actionInvocations.workspaceId, target.workspaceId),
    or(
      eq(actionInvocations.dispatchedNodeId, directNodeId),
      and(isNull(actionInvocations.dispatchedNodeId), eq(actionInvocations.handlerNodeId, directNodeId)),
    ),
    eq(actionInvocations.actionName, 'release'),
    eq(actionInvocations.invocationOrigin, 'builtin'),
    sql`${actionInvocations.status} IN ('pending', 'dispatched', 'invoked')`,
    exists(writeDb.select({ id: agents.id }).from(agents).where(and(
      targetPredicate(target), eq(agents.tokenHash, newTokenHash),
    ))),
  )).returning();
}

export type FailedReleases = Array<typeof actionInvocations.$inferSelect>;
/**
 * Receives the releases the identity change failed. Call `failLate` once the
 * direct node's sockets are closed, for one sent to them in between.
 */
type OnFailedReleases = (rows: FailedReleases, failLate: () => Promise<FailedReleases>) => void;

/**
 * Whether a takeover or revocation ended the agent's credentials at or after
 * `since`. Audit times have second precision, so one in the same second counts.
 */
export async function identityEndedSince(db: Db, workspaceId: string, agentId: string, since: number): Promise<boolean> {
  const [row] = await db.select({ id: agentIdentityAudit.id }).from(agentIdentityAudit).where(and(
    eq(agentIdentityAudit.workspaceId, workspaceId),
    eq(agentIdentityAudit.agentId, agentId),
    inArray(agentIdentityAudit.action, ['takeover', 'revoke']),
    gte(agentIdentityAudit.createdAt, new Date(Math.floor(since / 1000) * 1000)),
  )).limit(1);
  return Boolean(row);
}

const fencedNodeTokenHash = () => sha256Hex(`direct-node-fence:${randomHex(32)}`);

function auditInsertAfterIdentityChange(
  writeDb: Db,
  target: AgentIdentityTarget,
  changeProof: SQL,
  row: typeof agentIdentityAudit.$inferInsert,
) {
  // The SELECT sees the exact change earlier in the same transaction/batch.
  // If the target predicate matched no live agent, it produces no row, so D1
  // cannot commit a successful-looking audit entry for a failed mutation.
  return sqlx.insertSelect(writeDb, agentIdentityAudit,
    writeDb
      .select({
        id: sql<string>`${row.id}`.as('id'),
        workspaceId: sql<string>`${row.workspaceId}`.as('workspace_id'),
        agentId: sql<string>`${row.agentId}`.as('agent_id'),
        agentName: sql<string>`${row.agentName}`.as('agent_name'),
        action: sql<string>`${row.action}`.as('action'),
        authority: sql<string>`${row.authority}`.as('authority'),
        actor: sql<string>`${row.actor}`.as('actor'),
        reason: sql<string>`${row.reason}`.as('reason'),
        sessionRef: sql<string | null>`${row.sessionRef ?? null}`.as('session_ref'),
        nodeId: sql<string | null>`${row.nodeId ?? null}`.as('node_id'),
        originActor: sql<string>`${row.originActor}`.as('origin_actor'),
        createdAt: sql<Date>`${sqlx.now(writeDb)}`.as('created_at'),
      })
      .from(agents)
      .where(and(targetPredicate(target), changeProof)),
  );
}

function firstReturnedRow<T>(result: unknown): T | undefined {
  return Array.isArray(result) ? result[0] as T | undefined : undefined;
}

type LegacyOwner = { cloud_user_id: string; cloud_workspace_id: string };

interface BindingSnapshot {
  target: AgentIdentityTarget;
  nodeId: string;
  tokenHash: string;
  source: string;
  sessionId: string;
  sessionKind: string;
  address: string;
  revision: string;
  principal: string | null;
}

function metadataField(db: Db, name: string) {
  return sqlx.jsonGet(db, agents.metadata, { bind: `$.${name}` });
}

// PostgreSQL json text extraction alone would also accept arrays and scalars.
function storedString(db: Db, name: string, value: string) {
  return and(
    inArray(sqlx.jsonType(db, agents.metadata, { bind: `$.${name}` }), ['text', 'string']),
    eq(metadataField(db, name), value),
  );
}

function activeWorkspace(db: Db, workspaceId: string) {
  return exists(db.select({ id: workspaces.id }).from(workspaces).where(and(
    eq(workspaces.id, workspaceId),
    or(isNull(workspaces.expiresAt), gt(workspaces.expiresAt, new Date())),
  )));
}

// A takeover transfers credentials but is never evidence of ownership. This
// covers existing takeovers too, including those predating projection cleanup.
function noTakeover(db: Db, workspaceId: string, agentId: string) {
  return and(isNull(metadataField(db, OWNER_REVOCATION_AUDIT_KEY)),
    notExists(db.select({ id: agentIdentityAudit.id }).from(agentIdentityAudit).where(and(
      eq(agentIdentityAudit.workspaceId, workspaceId), eq(agentIdentityAudit.agentId, agentId),
      eq(agentIdentityAudit.action, 'takeover'),
    ))),
  );
}

// Only direct session registrations are eligible. The revision identifies the
// exact registration snapshot, not presence, profile or owner changes. Repeat
// every predicate in the write to cover changes after this read.
async function bindingSnapshot(db: Db, workspaceId: string, agentId: string): Promise<BindingSnapshot | null> {
  const [row] = await db.select({
    name: agents.name, tokenHash: agents.tokenHash, nodeId: nodes.id, machineId: nodes.machineId,
    metadata: agents.metadata, principal: agentIdentityAudit.actor,
  }).from(agents).innerJoin(nodes, and(
    eq(nodes.id, agents.locationNodeId), eq(nodes.workspaceId, workspaceId), eq(nodes.role, 'direct'),
  )).leftJoin(agentIdentityAudit, and(
    eq(agentIdentityAudit.id, metadataField(db, DESKTOP_OWNER_RECOVERY_AUDIT_KEY)),
    eq(agentIdentityAudit.workspaceId, workspaceId), eq(agentIdentityAudit.agentId, agentId),
    eq(agentIdentityAudit.action, 'owner_bound'),
  )).where(and(
    eq(agents.workspaceId, workspaceId), eq(agents.id, agentId), eq(agents.type, 'agent'),
    ne(agents.status, RELEASED_AGENT_STATUS), eq(agents.originNodeId, agents.locationNodeId),
    activeWorkspace(db, workspaceId), noTakeover(db, workspaceId, agentId),
  ));
  if (!row?.machineId) return null;
  const { source, session_id: sessionId, session_kind: sessionKind } = row.metadata ?? {};
  if (typeof source !== 'string' || typeof sessionId !== 'string' || typeof sessionKind !== 'string'
    || !source || !sessionId || !sessionKind) return null;
  const target = { workspaceId, agentId, agentName: row.name };
  const address = `${row.name}@${row.machineId}`;
  const revision = await sha256Hex(JSON.stringify([
    workspaceId, agentId, row.name, row.tokenHash, row.nodeId, address, source, sessionKind, sessionId,
  ]));
  return {
    target, nodeId: row.nodeId, tokenHash: row.tokenHash, address, source, sessionId,
    sessionKind, revision, principal: row.principal,
  };
}

export async function readOwnerBinding(db: Db, workspaceId: string, agentId: string) {
  const snapshot = await bindingSnapshot(db, workspaceId, agentId);
  if (!snapshot) throw codedError('Registration not found', 'not_found', 404);
  return {
    workspace_id: workspaceId, agent_id: agentId, name: snapshot.target.agentName, address: snapshot.address,
    source: snapshot.source, session_kind: snapshot.sessionKind, session_id: snapshot.sessionId,
    registration_revision: snapshot.revision, principal_ref: snapshot.principal,
  };
}

function bindingConflict() {
  return codedError('The registration or its owner has changed', 'owner_binding_conflict', 409);
}

export async function bindAgentOwner(
  db: Db, workspaceId: string, agentId: string,
  input: {
    expected_registration_revision: string;
    expected_credential_hash?: string;
    principal_ref: string;
    audit_ref: string;
    legacy_owner?: LegacyOwner;
  },
) {
  const snapshot = await bindingSnapshot(db, workspaceId, agentId);
  if (!snapshot || snapshot.revision !== input.expected_registration_revision ||
    (input.legacy_owner !== undefined && input.expected_credential_hash === undefined) ||
    (input.expected_credential_hash !== undefined && snapshot.tokenHash !== input.expected_credential_hash)) {
    throw bindingConflict();
  }
  const ownerHash = await sha256Hex(input.legacy_owner?.cloud_user_id ?? input.principal_ref);
  return writeOwnerBinding(db, snapshot.target, snapshot, ownerHash, input.legacy_owner, {
    action: 'owner_bound', authority: 'internal', actor: input.principal_ref,
    reason: input.audit_ref, originActor: `identity-service:${snapshot.revision}`,
  });
}

async function writeOwnerBinding(
  db: Db,
  target: AgentIdentityTarget,
  proof: Pick<BindingSnapshot, 'address' | 'source' | 'sessionKind' | 'sessionId' | 'nodeId' | 'tokenHash'>,
  ownerHash: string,
  legacy: LegacyOwner | undefined,
  receipt: { action: string; authority: string; actor: string; reason: string; originActor: string },
) {
  const metadata = { owner_hash: ownerHash, ...legacy };
  const auditId = `aid_${generateId()}`;
  const registration = (db: Db) => and(
    targetPredicate(target), activeWorkspace(db, target.workspaceId),
    eq(agents.type, 'agent'),
    eq(agents.originNodeId, agents.locationNodeId),
    // Check the locked row as well as the audit snapshot. PostgreSQL can
    // wait on a concurrent takeover whose audit isn't in this statement's snapshot.
    eq(agents.originNodeId, proof.nodeId), eq(agents.tokenHash, proof.tokenHash),
    noTakeover(db, target.workspaceId, target.agentId),
    storedString(db, 'source', proof.source),
    storedString(db, 'session_kind', proof.sessionKind),
    storedString(db, 'session_id', proof.sessionId),
    exists(db.select({ id: nodes.id }).from(nodes).where(and(
      eq(nodes.id, agents.locationNodeId),
      eq(nodes.workspaceId, target.workspaceId),
      eq(nodes.role, 'direct'),
      eq(sql`${agents.name} || '@' || ${nodes.machineId}`, proof.address),
    ))),
  );
  const results = await runAtomicWrites(db, writeDb => {
    const audit = metadataField(writeDb, DESKTOP_OWNER_RECOVERY_AUDIT_KEY);
    const unbound = (name: string, compatible?: string) => or(
      isNull(metadataField(writeDb, name)), storedString(writeDb, name, ''),
      compatible === undefined ? undefined : storedString(writeDb, name, compatible),
    );
    return [
      writeDb.update(agents).set({
        metadata: sqlx.jsonMerge(writeDb, agents.metadata, sql`${JSON.stringify({
          ...metadata, [DESKTOP_OWNER_RECOVERY_AUDIT_KEY]: auditId,
        })}`),
      }).where(and(
        registration(writeDb), isNull(audit), unbound('owner_hash'),
        unbound('cloud_user_id', legacy?.cloud_user_id),
        unbound('cloud_workspace_id', legacy?.cloud_workspace_id),
      )).returning({ id: agents.id }),
      auditInsertAfterIdentityChange(writeDb, target, eq(audit, auditId), {
        id: auditId, workspaceId: target.workspaceId, agentId: target.agentId,
        agentName: target.agentName, sessionRef: proof.sessionId, ...receipt,
      }),
    ];
  }, { requireAtomic: true });
  if (firstReturnedRow(results[0])) return { agent_id: target.agentId, bound: true, audit_id: auditId };
  const sameOwner = and(
    registration(db),
    ...Object.entries(metadata).map(([name, value]) => storedString(db, name, value)),
  );
  if (receipt.action === 'desktop_owner_recovered') {
    // v1 also accepts an already-owned registration without a receipt.
    const [existing] = await db.select({ id: agents.id }).from(agents).where(sameOwner);
    if (existing) return { agent_id: target.agentId, bound: false, audit_id: null };
    throw codedError('The Desktop registration or its owner has changed', 'desktop_owner_conflict', 409);
  }
  const [existing] = await db.select({ id: agentIdentityAudit.id }).from(agents)
    .innerJoin(agentIdentityAudit, eq(agentIdentityAudit.id, metadataField(db, DESKTOP_OWNER_RECOVERY_AUDIT_KEY)))
    .where(and(
      sameOwner, eq(agentIdentityAudit.workspaceId, target.workspaceId), eq(agentIdentityAudit.agentId, target.agentId),
      eq(agentIdentityAudit.action, receipt.action), eq(agentIdentityAudit.actor, receipt.actor),
      eq(agentIdentityAudit.reason, receipt.reason), eq(agentIdentityAudit.originActor, receipt.originActor),
      legacy ? undefined : and(
        or(isNull(metadataField(db, 'cloud_user_id')), storedString(db, 'cloud_user_id', '')),
        or(isNull(metadataField(db, 'cloud_workspace_id')), storedString(db, 'cloud_workspace_id', '')),
      ),
    ));
  if (existing) return { agent_id: target.agentId, bound: false, audit_id: existing.id };
  throw bindingConflict();
}

/** v1 adapter for a workspace administrator's historical Desktop attribution. */
export async function recoverDesktopAgentOwner(
  db: Db,
  target: AgentIdentityTarget,
  proof: { address: string; sessionId: string; sessionKind: string; cloudUserId: string; cloudWorkspaceId: string },
  originActor: string,
): Promise<{ agent_id: string; recovered: boolean; audit_id?: string }> {
  const snapshot = await bindingSnapshot(db, target.workspaceId, target.agentId);
  if (!snapshot || snapshot.target.agentName !== target.agentName || snapshot.source !== 'relay-desktop' ||
      snapshot.address !== proof.address || snapshot.sessionId !== proof.sessionId ||
      snapshot.sessionKind !== proof.sessionKind) {
    throw codedError('The Desktop registration or its owner has changed', 'desktop_owner_conflict', 409);
  }
  const ownerHash = await sha256Hex(proof.cloudUserId);
  const result = await writeOwnerBinding(db, target, snapshot, ownerHash, {
    cloud_user_id: proof.cloudUserId, cloud_workspace_id: proof.cloudWorkspaceId,
  }, {
    action: 'desktop_owner_recovered', authority: 'workspace_admin', actor: `desktop-owner:${ownerHash}`,
    reason: 'restore historical ownership of an existing Desktop registration', originActor,
  });
  return { agent_id: target.agentId, recovered: result.bound, ...(result.audit_id && { audit_id: result.audit_id }) };
}

export async function getRecoveryCredentialByProof(
  db: Db,
  rawProof: string,
): Promise<{
  workspaceId: string;
  agentId: string;
  agentName: string;
  tokenHash: string;
  workUnitId: string | null;
} | null> {
  const verifierHash = await sha256Hex(rawProof);
  const [row] = await db
    .select({
      workspaceId: agentRecoveryCredentials.workspaceId,
      agentId: agentRecoveryCredentials.agentId,
      agentName: agents.name,
      tokenHash: agents.tokenHash,
      workUnitId: agentRecoveryCredentials.workUnitId,
    })
    .from(agentRecoveryCredentials)
    .innerJoin(agents, and(
      eq(agents.workspaceId, agentRecoveryCredentials.workspaceId),
      eq(agents.id, agentRecoveryCredentials.agentId),
    ))
    .where(eq(agentRecoveryCredentials.verifierHash, verifierHash));
  return row ?? null;
}

export async function enrollRecoveryCredential(
  db: Db,
  target: Pick<AgentIdentityTarget, 'workspaceId' | 'agentId'> & { expectedTokenHash: string },
  input: {
    verifierHash: string;
    proofKind?: 'work_unit';
    workUnitId?: string | null;
  },
): Promise<void> {
  const now = new Date();
  const currentHolder = (writeDb: Db) => exists(writeDb.select({ id: agents.id }).from(agents).where(and(
    eq(agents.workspaceId, target.workspaceId),
    eq(agents.id, target.agentId),
    eq(agents.tokenHash, target.expectedTokenHash),
    ne(agents.status, RELEASED_AGENT_STATUS),
  )));
  // Authentication happened before the handler. A takeover can rotate the
  // token between that read and this write, so both upsert branches must test
  // the same live token in the database at write time. Lock the agent row
  // first: PostgreSQL otherwise lets an INSERT SELECT read the old committed
  // token while a takeover is deleting the proof in another transaction.
  const writes = await runAtomicWrites(db, writeDb => [
    writeDb.update(agents).set({ tokenHash: sql`${agents.tokenHash}` }).where(and(
      eq(agents.workspaceId, target.workspaceId),
      eq(agents.id, target.agentId),
      eq(agents.tokenHash, target.expectedTokenHash),
      ne(agents.status, RELEASED_AGENT_STATUS),
    )).returning({ id: agents.id }),
    writeDb.update(agentRecoveryCredentials).set({
      proofKind: input.proofKind ?? 'work_unit',
      verifierHash: input.verifierHash,
      workUnitId: input.workUnitId ?? null,
      updatedAt: now,
    }).where(and(
      eq(agentRecoveryCredentials.workspaceId, target.workspaceId),
      eq(agentRecoveryCredentials.agentId, target.agentId),
      currentHolder(writeDb),
    )),
    sqlx.insertSelect(writeDb, agentRecoveryCredentials, writeDb.select({
      id: sql<string>`${`arc_${generateId()}`}`.as('id'),
      workspaceId: agents.workspaceId,
      agentId: agents.id,
      proofKind: sql<string>`${input.proofKind ?? 'work_unit'}`.as('proof_kind'),
      verifierHash: sql<string>`${input.verifierHash}`.as('verifier_hash'),
      workUnitId: sql<string | null>`${input.workUnitId ?? null}`.as('work_unit_id'),
      createdAt: sql<Date>`${sqlx.now(writeDb)}`.as('created_at'),
      updatedAt: sql<Date>`${sqlx.now(writeDb)}`.as('updated_at'),
    }).from(agents).where(and(
      eq(agents.workspaceId, target.workspaceId),
      eq(agents.id, target.agentId),
      eq(agents.tokenHash, target.expectedTokenHash),
      ne(agents.status, RELEASED_AGENT_STATUS),
    )), { onConflictDoNothing: true }),
  ], { requireAtomic: true });
  if (!firstReturnedRow<{ id: string }>(writes[0])) {
    throw codedError('The agent credential changed before recovery proof enrollment', 'agent_identity_conflict', 409);
  }
  const [enrolled] = await db.select({ verifierHash: agentRecoveryCredentials.verifierHash })
    .from(agentRecoveryCredentials)
    .innerJoin(agents, and(
      eq(agents.workspaceId, agentRecoveryCredentials.workspaceId),
      eq(agents.id, agentRecoveryCredentials.agentId),
    ))
    .where(and(
      eq(agents.workspaceId, target.workspaceId),
      eq(agents.id, target.agentId),
      eq(agents.tokenHash, target.expectedTokenHash),
    ));
  if (enrolled?.verifierHash !== input.verifierHash) {
    throw codedError('The agent credential changed before recovery proof enrollment', 'agent_identity_conflict', 409);
  }
}

export async function rotateAgentIdentity(
  db: Db,
  target: AgentIdentityTarget,
  audit: AgentIdentityAuditContext,
  action: 'recover' | 'takeover' = 'recover',
  options: {
    requireAtomic?: boolean;
    alreadyAtomic?: boolean;
    expectedTokenHash?: string;
    recoveryProofHash?: string;
    /**
     * With `origin_node` authority: the hash of the node token that proved it.
     * The recovery applies only while the node still holds it, so a token that
     * authenticated just before a revocation cannot undo it.
     */
    originNodeTokenHash?: string;
    onRevokedDeviceTokens?: (hashes: string[]) => void;
    /** With `takeover`: the former holder's releases it failed. */
    onFailedReleases?: OnFailedReleases;
    /** Additional writes that must commit with the identity change (D1 batch). */
    atomicWrites?: (writeDb: Db, newTokenHash: string) => AtomicWrite[];
    /** Make a stale recovery abort the whole batch before additional writes. */
    abortBatchOnConflict?: boolean;
  } = {},
): Promise<{ agent_id: string; name: string; token: string; audit_id: string }> {
  if (action === 'recover' && (!options.expectedTokenHash
    || (audit.authority === 'work_unit_proof' && !options.recoveryProofHash))) {
    throw new Error('Identity recovery requires its authenticated token and proof precondition');
  }
  if (options.abortBatchOnConflict && action !== 'recover') {
    throw new Error('Batch conflict abort is only supported for recovery');
  }
  const token = await issueCredential(db, 'agent', target.workspaceId);
  const tokenHash = await sha256Hex(token);
  const auditId = `aid_${generateId()}`;
  const graceExpiresAtSeconds = Math.floor((Date.now() + AGENT_TOKEN_GRACE_MS) / 1000);
  // A rollback to an older handler must not restore authority to the former
  // origin node. This reserved direct-node id can never be enrolled through
  // the public node API; its credential is random and never issued.
  const takeoverFenceNodeId = action === 'takeover' ? `node_direct_takeover_${target.agentId}` : null;
  // Node names are caller-chosen. Keep the fixed, reserved ID for repeat
  // takeovers, but make its unique name impossible to preclaim in advance.
  const takeoverFenceNodeName = takeoverFenceNodeId ? `takeover-fence-${randomHex(16)}` : null;
  const takeoverFenceTokenHash = takeoverFenceNodeId
    ? await sha256Hex(`takeover-fence:${randomHex(32)}`) : null;
  const directNodeFenceHash = action === 'takeover' ? await fencedNodeTokenHash() : null;

  const buildWrites = (writeDb: Db) => {
    const originNodeCurrent = options.originNodeTokenHash && audit.nodeId
      ? exists(writeDb.select({ id: nodes.id }).from(nodes).where(and(
        eq(nodes.workspaceId, target.workspaceId),
        eq(nodes.id, audit.nodeId),
        eq(nodes.tokenHash, options.originNodeTokenHash),
      )))
      : undefined;
    const recoveryAllowed = options.abortBatchOnConflict ? and(
      targetPredicate(target),
      eq(agents.tokenHash, options.expectedTokenHash!),
      originNodeCurrent,
      options.recoveryProofHash ? exists(writeDb.select({ id: agentRecoveryCredentials.id })
        .from(agentRecoveryCredentials).where(and(
          eq(agentRecoveryCredentials.workspaceId, target.workspaceId),
          eq(agentRecoveryCredentials.agentId, target.agentId),
          eq(agentRecoveryCredentials.verifierHash, options.recoveryProofHash),
        ))) : undefined,
      audit.authority === 'origin_node'
        ? notExists(writeDb.select({ id: agentIdentityAudit.id })
          .from(agentIdentityAudit).where(and(
            eq(agentIdentityAudit.workspaceId, target.workspaceId),
            eq(agentIdentityAudit.agentId, target.agentId),
            eq(agentIdentityAudit.action, 'takeover'),
          )))
        : undefined,
    ) : undefined;
    return [
    ...(takeoverFenceNodeId && takeoverFenceNodeName && takeoverFenceTokenHash ? [writeDb.insert(nodes).values({
      id: takeoverFenceNodeId,
      workspaceId: target.workspaceId,
      name: takeoverFenceNodeName,
      tokenHash: takeoverFenceTokenHash,
      kind: 'ws',
      role: 'direct',
      deliveryAdapter: 'ws.node.v1',
      deliveryConfig: { implicit: true, takeover_fence: true, agent_id: target.agentId },
      capabilities: [],
      maxAgents: 1,
      activeAgents: 0,
      tags: ['implicit', 'takeover-fence'],
      version: 'implicit',
      status: 'offline',
      handlersLive: false,
      load: 0,
      lastHeartbeatAt: null,
    }).onConflictDoNothing()] : []),
    // Enrollment locks this same agent row before replacing its verifier.
    // On PostgreSQL READ COMMITTED, waiting here and then checking proof in
    // the next statement gives recovery a fresh snapshot after enrollment.
    // Both paths acquire the agent lock first, so they cannot deadlock by
    // taking the proof row and agent row in opposite orders.
    ...(options.recoveryProofHash ? [writeDb.update(agents)
      .set({ tokenHash: sql`${agents.tokenHash}` })
      .where(and(targetPredicate(target), eq(agents.tokenHash, options.expectedTokenHash!)))
      .returning({ id: agents.id })] : []),
    writeDb
      .update(agents)
      .set({
        // A proven recovery may overlap its old holder briefly. An admin
        // takeover must fence every old shared credential immediately.
        previousTokenHash: action === 'takeover' ? null : sql`${agents.tokenHash}`,
        previousTokenExpiresAt: action === 'takeover' ? null : sql`${graceExpiresAtSeconds}`,
        originNodeId: takeoverFenceNodeId ?? undefined,
        // A D1 batch cannot inspect this statement's returned rows. Force a
        // constraint failure on a stale recovery so routing/capacity writes in
        // the same batch roll back too.
        tokenHash: options.abortBatchOnConflict
          ? sql`CASE WHEN ${recoveryAllowed} THEN ${tokenHash} ELSE NULL END`
          : tokenHash,
        // Revoke the projection in the same row write as the takeover.
        // Keep the old receipt in audit history, never as live authority.
        ...(action === 'takeover' ? {
          metadata: sqlx.jsonSet(writeDb, withoutOwnerBinding(writeDb, sql`COALESCE(${agents.metadata}, '{}')`),
            { bind: `$.${OWNER_REVOCATION_AUDIT_KEY}` }, sql`${auditId}`, 'text'),
        } : {}),
      })
      .where(and(
        options.abortBatchOnConflict
          ? and(eq(agents.workspaceId, target.workspaceId), eq(agents.id, target.agentId))
          : targetPredicate(target),
        !options.abortBatchOnConflict && action === 'recover' ? eq(agents.tokenHash, options.expectedTokenHash!) : undefined,
        !options.abortBatchOnConflict ? originNodeCurrent : undefined,
        !options.abortBatchOnConflict && options.recoveryProofHash ? exists(writeDb.select({ id: agentRecoveryCredentials.id })
          .from(agentRecoveryCredentials).where(and(
            eq(agentRecoveryCredentials.workspaceId, target.workspaceId),
            eq(agentRecoveryCredentials.agentId, target.agentId),
            eq(agentRecoveryCredentials.verifierHash, options.recoveryProofHash),
          ))) : undefined,
        // A node that originated the old holder remains a workspace node after
        // takeover. Its node token must not be enough to reclaim this agent.
        !options.abortBatchOnConflict && action === 'recover' && audit.authority === 'origin_node'
          ? notExists(writeDb.select({ id: agentIdentityAudit.id })
            .from(agentIdentityAudit).where(and(
              eq(agentIdentityAudit.workspaceId, target.workspaceId),
              eq(agentIdentityAudit.agentId, target.agentId),
              eq(agentIdentityAudit.action, 'takeover'),
            )))
          : undefined,
      ))
      .returning({ id: agents.id }),
    auditInsertAfterIdentityChange(writeDb, target, eq(agents.tokenHash, tokenHash), {
      id: auditId,
      workspaceId: target.workspaceId,
      agentId: target.agentId,
      agentName: target.agentName,
      action,
      authority: audit.authority,
      actor: audit.actor,
      reason: audit.reason,
      sessionRef: audit.sessionRef ?? null,
      nodeId: audit.nodeId ?? null,
      originActor: audit.originActor,
    }),
    // Recovery and takeover hand the identity to a new holder: no device of
    // the previous one keeps speaking as it (engine/agentDevice.ts). Only when
    // the token change above applied.
    deleteAgentDeviceTokens(writeDb, target.workspaceId, target.agentId, tokenHash),
    // A former holder must not use an enrolled work-unit proof to recover the
    // identity after an explicit admin takeover. Keep recovery proofs for
    // ordinary, proven rotation.
    ...(action === 'takeover' ? [writeDb.delete(agentRecoveryCredentials).where(and(
      eq(agentRecoveryCredentials.workspaceId, target.workspaceId),
      eq(agentRecoveryCredentials.agentId, target.agentId),
      exists(writeDb.select({ id: agents.id }).from(agents).where(and(
        targetPredicate(target), eq(agents.tokenHash, tokenHash),
      ))),
    ))] : []),
    ...(directNodeFenceHash ? [fenceDirectNodeCredential(writeDb, target, tokenHash, directNodeFenceHash)] : []),
    writeDb.update(senderIncarnations).set({ retiredAt: sqlx.greatest(writeDb, sqlx.now(writeDb), senderIncarnations.issuedAt), fence: sql`${senderIncarnations.fence} + 1` }).where(and(
      eq(senderIncarnations.workspaceId, target.workspaceId), eq(senderIncarnations.agentId, target.agentId), isNull(senderIncarnations.retiredAt),
      exists(writeDb.select({ id: agents.id }).from(agents).where(and(targetPredicate(target), eq(agents.tokenHash, tokenHash)))),
    )),
    ...(action === 'takeover' ? [failFormerHolderReleases(writeDb, target, tokenHash)] : []),
    ...(options.atomicWrites?.(writeDb, tokenHash) ?? []),
  ];
  };
  let results: unknown[];
  if (options.alreadyAtomic) {
    results = [];
    for (const write of buildWrites(db)) results.push(await write);
  } else {
    try {
      results = await runAtomicWrites(db, buildWrites, {
        requireAtomic: options.requireAtomic ?? true,
      });
    } catch (err) {
      if (options.abortBatchOnConflict && /NOT NULL constraint failed:\s*agents\.token_hash/i.test(String(err))) {
        throw codedError(`Agent "${target.agentName}" changed before identity recovery completed`, 'agent_identity_conflict', 409);
      }
      throw err;
    }
  }

  const identityIndex = (options.recoveryProofHash ? 1 : 0) + (takeoverFenceNodeId ? 1 : 0);
  if (!firstReturnedRow<{ id: string }>(results[identityIndex])) {
    throw codedError(
      `Agent "${target.agentName}" changed before identity recovery completed`,
      'agent_identity_conflict',
      409,
    );
  }

  const deletedDevices = (results[identityIndex + 2] as Array<{ tokenHash: string }> | undefined)?.map((row) => row.tokenHash) ?? [];
  options.onRevokedDeviceTokens?.(deletedDevices);
  // Takeover passes no `atomicWrites`, so its releases are the last write.
  if (action === 'takeover') options.onFailedReleases?.(
    results[results.length - 1] as FailedReleases, async () => failFormerHolderReleases(db, target, tokenHash));
  return { agent_id: target.agentId, name: target.agentName, token, audit_id: auditId };
}

export async function takeOverAgentIdentity(
  db: Db,
  target: AgentIdentityTarget,
  audit: Omit<AgentIdentityAuditContext, 'authority'>,
  options: { onRevokedDeviceTokens?: (hashes: string[]) => void; onFailedReleases?: OnFailedReleases } = {},
): Promise<{ agent_id: string; name: string; token: string; audit_id: string }> {
  return rotateAgentIdentity(db, target, {
    ...audit,
    authority: 'workspace_admin',
  }, 'takeover', options);
}

export async function revokeAgentIdentityTokens(
  db: Db,
  target: AgentIdentityTarget,
  audit: Omit<AgentIdentityAuditContext, 'authority'>,
  options: { onRevokedDeviceTokens?: (hashes: string[]) => void; onFailedReleases?: OnFailedReleases } = {},
): Promise<{ agent_id: string; name: string; audit_id: string }> {
  const replacementHash = await sha256Hex(`revoked:${target.agentId}:${randomHex(16)}`);
  const directNodeFenceHash = await fencedNodeTokenHash();
  const auditId = `aid_${generateId()}`;
  const results = await runAtomicWrites(db, (writeDb) => [
    writeDb
      .update(agents)
      .set({
        tokenHash: replacementHash,
        previousTokenHash: null,
        previousTokenExpiresAt: null,
      })
      .where(targetPredicate(target))
      .returning({ id: agents.id }),
    auditInsertAfterIdentityChange(writeDb, target, eq(agents.tokenHash, replacementHash), {
      id: auditId,
      workspaceId: target.workspaceId,
      agentId: target.agentId,
      agentName: target.agentName,
      action: 'revoke',
      authority: 'workspace_admin',
      actor: audit.actor,
      reason: audit.reason,
      sessionRef: audit.sessionRef ?? null,
      nodeId: audit.nodeId ?? null,
      originActor: audit.originActor,
    }),
    deleteAgentDeviceTokens(writeDb, target.workspaceId, target.agentId, replacementHash),
    fenceDirectNodeCredential(writeDb, target, replacementHash, directNodeFenceHash),
    writeDb.update(senderIncarnations).set({ retiredAt: sqlx.greatest(writeDb, sqlx.now(writeDb), senderIncarnations.issuedAt), fence: sql`${senderIncarnations.fence} + 1` }).where(and(
      eq(senderIncarnations.workspaceId, target.workspaceId), eq(senderIncarnations.agentId, target.agentId), isNull(senderIncarnations.retiredAt),
      exists(writeDb.select({ id: agents.id }).from(agents).where(and(targetPredicate(target), eq(agents.tokenHash, replacementHash)))),
    )),
    failFormerHolderReleases(writeDb, target, replacementHash),
  ], { requireAtomic: true });

  if (!firstReturnedRow<{ id: string }>(results[0])) {
    throw codedError(
      `Agent "${target.agentName}" changed before revocation completed`,
      'agent_identity_conflict',
      409,
    );
  }
  const deletedDevices = (results[2] as Array<{ tokenHash: string }> | undefined)?.map((row) => row.tokenHash) ?? [];
  options.onRevokedDeviceTokens?.(deletedDevices);
  options.onFailedReleases?.(
    results[results.length - 1] as FailedReleases, async () => failFormerHolderReleases(db, target, replacementHash));
  return { agent_id: target.agentId, name: target.agentName, audit_id: auditId };
}
