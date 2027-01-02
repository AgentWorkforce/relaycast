import { nodeLivenessAuthority, inspectNodeLiveness, inspectNodesLiveness, invalidateDirectPresence } from './nodeLiveness.js';
import type { NodeLivenessSnapshot } from '../ports/nodeLiveness.js';
import { eq, and, exists, gt, lt, ne, or, sql, inArray, isNull, type Column, type SQL } from 'drizzle-orm';
import type { getDb } from '../db/index.js';
import { agents, agentNodeBindings, agentRecoveryCredentials, channels, channelMembers, dmParticipants, deliveries, nodes } from '../db/tables.js';
import { randomHex, sha256Hex } from '../lib/crypto.js';
import { generateId } from './snowflake.js';
import { invalidateChannelCache } from './cache.js';
import { queryInChunks } from '../lib/queryChunks.js';
import { codedError } from '../lib/httpError.js';
import type { RegistrationAdmission } from './registrationAdmission.js';
import { directNodeIdForAgent, isOnlineCandidate, NODE_ONLINE_CANDIDATE_RECENCY_MS } from './node.js';
import { addressNodeSelection, formatAgentAddress } from './address.js';
import { deleteAgentDeviceTokens, forgetDeviceLiveness } from './agentDevice.js';
import { runAtomicWrites, type AtomicWrite } from '../ports/database.js';
import {
  AGENT_RECOVERY_PROOF_HASH_PATTERN,
  canonicalizeAgentName,
  validateAgentName,
} from '@relaycast/types';
import { APPROVAL_NOTICE_AGENT_NAME, WEBHOOK_AGENT_NAME } from './messageMetadata.js';
import { issueCredential } from '../auth/credentials.js';
import * as sqlx from '../db/sqlx.js';

export {
  AGENT_NAME_MAX_LENGTH,
  AGENT_NAME_PATTERN,
  AGENT_RECOVERY_PROOF_HASH_PATTERN,
  canonicalizeAgentName,
  validateAgentName,
} from '@relaycast/types';

type Db = ReturnType<typeof getDb>;

/** Metadata verifier used by brokers to reclaim their own registration. */
export const AGENT_IDENTITY_METADATA_KEY = 'identity_key';
export const AGENT_IDENTITY_HASH_PATTERN = /^[a-f0-9]{64}$/;
const AGENT_IDENTITY_METADATA_JSON_PATH = `$.${AGENT_IDENTITY_METADATA_KEY}`;
export const DESKTOP_OWNER_RECOVERY_AUDIT_KEY = 'desktop_owner_recovery_audit_id';
export const DESKTOP_OWNER_METADATA_KEYS = ['owner_hash', 'cloud_user_id', 'cloud_workspace_id'] as const;
const DESKTOP_SESSION_BINDING_KEYS = ['source', 'session_kind', 'session_id'] as const;

function hasValidRegistrationIdentity(
  metadata: Record<string, unknown> | undefined,
): boolean {
  if (!metadata || !Object.prototype.hasOwnProperty.call(metadata, AGENT_IDENTITY_METADATA_KEY)) {
    return true;
  }
  const verifier = metadata[AGENT_IDENTITY_METADATA_KEY];
  return typeof verifier === 'string' && AGENT_IDENTITY_HASH_PATTERN.test(verifier);
}

/** How long an authenticated agent can be silent before it is no longer present. */
export const AGENT_LIVENESS_TTL_MS = 5 * 60 * 1000;

/**
 * How long an agent must be silent before a DIFFERENT node may reclaim its
 * name and overwrite its `token_hash` (`registerAgentViaNode`).
 *
 * Deliberately NOT `AGENT_LIVENESS_TTL_MS`, and deliberately not the `status`
 * column. Presence and identity are different questions: "should the roster
 * show this agent as here" is cheap to get wrong and self-corrects on the next
 * heartbeat, whereas "may another node take this name and be issued a working
 * token for it" is a credential handover that cannot be undone. They must not
 * share a threshold, and they must not share a field that a roster read can
 * write — gating identity on `status` meant a stale-agent sweep, triggered by
 * an `agent list`, silently made records claimable.
 *
 * 24h chosen against measured production data (relaycast-cloud, 2026-08-07):
 * of the 1,578 records whose reclaim eligibility this governs, silence was
 * <5m: 5, 5m-24h: 9, 1d-7d: 1, >7d: 1,568. So 99.4% have been silent over a
 * week and a 24h grace costs essentially nothing steady-state (1,569 eligible
 * vs 1,578) while protecting the ~14 identities a human would still call live.
 *
 * Lower this only with fresh measurements — shortening it converts live agents
 * into reclaimable ones.
 */
export const AGENT_RECLAIM_GRACE_MS = 24 * 60 * 60 * 1000;

type AgentPresenceRow = Pick<typeof agents.$inferSelect, 'status' | 'lastSeen'>;

/**
 * Status of a row whose name has been released back to the workspace
 * (relaycast#309). The row is retained so the four RESTRICT foreign keys to
 * `agents.id` stay valid and the agent's history keeps its author; only the
 * name is freed. A released row is not a roster member and never serves as a
 * delivery target.
 */
export const RELEASED_AGENT_STATUS = 'released';

/** Terminal reason applied to deliveries whose recipient is permanently released. */
export const RELEASED_AGENT_DELIVERY_ERROR = 'recipient agent released';

/**
 * Build the terminal delivery transition that accompanies an irreversible
 * agent release.
 *
 * Removing channel/DM membership prevents future fan-out, but it does not
 * touch already queued rows. Those rows count against the workspace delivery
 * cap until they are acknowledged, failed, dead-lettered, or expire. A
 * tombstoned agent can never acknowledge them, so leaving them active turns a
 * clean fleet teardown into a workspace-wide messaging outage until TTL.
 *
 * Callers include this statement in the same required atomic release unit.
 * `releaseGuard` binds the transition to the caller's own CAS (for
 * example a successfully completed release invocation), so a losing release
 * race cannot discard deliveries owned by the surviving generation.
 */
export function buildDeadLetterReleasedAgentDeliveriesWrite(
  db: Db,
  workspaceId: string,
  agentId: string,
  releasedAt: Date,
  releaseGuard?: SQL,
): AtomicWrite {
  return db
    .update(deliveries)
    .set({
      status: 'dead_lettered',
      error: RELEASED_AGENT_DELIVERY_ERROR,
      retryable: false,
      nextAttemptAt: null,
      deadLetteredAt: releasedAt,
      updatedAt: releasedAt,
    })
    .where(and(
      eq(deliveries.workspaceId, workspaceId),
      eq(deliveries.agentId, agentId),
      // Keep the active predicate literal so SQLite can use the partial index.
      sql`${deliveries.status} IN ('queued', 'delivered')`,
      releaseGuard,
    ));
}

/**
 * Marker separating a released agent's original name from its tombstone
 * suffix. Reserved: registration rejects it, which is what makes
 * {@link releasedAgentName} collision-free (see {@link assertRegistrableAgentName}).
 */
export const RELEASED_NAME_MARKER = '#released-';

/**
 * Tombstone name for a released agent.
 *
 * Keyed on the agent id, not a timestamp: the release runs inside an atomic
 * batch where a `UNIQUE(workspace_id, name)` violation aborts the WHOLE unit
 * rather than failing just this statement — which is the exact defect the
 * tombstone exists to avoid. A timestamped name can collide; an id-keyed one
 * cannot, because the id is already unique per workspace.
 *
 * That argument only holds while no ordinary agent can occupy this namespace.
 * Agent names are otherwise arbitrary strings, so without the registration
 * guard a caller could pre-register `<name>#released-<victimId>` and make the
 * victim's release abort. Hence the reserved marker.
 */
export function releasedAgentName(name: string, agentId: string): string {
  return `${name}${RELEASED_NAME_MARKER}${agentId}`;
}

/**
 * Reject names the engine reserves for itself (`__relay_webhook__` and the
 * `#released-` tombstone namespace), matched case-insensitively.
 *
 * Used by both new registrations (via {@link assertRegistrableAgentName}) and
 * recovery of existing identities (`recoverAgentViaNode`), so pre-existing
 * legacy agents with spaces, non-ASCII characters, or >128-char names remain
 * recoverable by their owning node while reserved namespaces stay protected.
 */
export function assertUnreservedAgentName(name: string): void {
  const canonical = canonicalizeAgentName(name);
  if (canonical === WEBHOOK_AGENT_NAME) {
    throw codedError(
      `Agent name "${name}" is reserved for the inbound webhook identity`,
      'invalid_agent_name',
      400,
    );
  }
  if (canonical === APPROVAL_NOTICE_AGENT_NAME) {
    throw codedError(`Agent name "${name}" is reserved for approval notices`, 'invalid_agent_name', 400);
  }
  if (canonical.includes(RELEASED_NAME_MARKER)) {
    throw codedError(
      `Agent name "${name}" is reserved: "${RELEASED_NAME_MARKER}" marks a released agent`,
      'invalid_agent_name',
      400,
    );
  }
}

/**
 * Validate an agent name and reject names the engine reserves for itself.
 *
 * Called on every new registration path. Rejects whitespace, control
 * characters, invisible/bidi format characters, non-ASCII homoglyphs, and
 * oversized names. Reserved checks run against the canonical (lowercased) name
 * so case variants cannot spoof {@link WEBHOOK_AGENT_NAME} or collide with
 * {@link releasedAgentName} tombstones. Returns the canonical uniqueness key.
 */
export function assertRegistrableAgentName(name: string): string {
  const validation = validateAgentName(name);
  if (!validation.ok) {
    throw codedError(validation.reason, 'invalid_agent_name', 400);
  }
  assertUnreservedAgentName(name);
  return validation.canonical;
}

/**
 * Match any active (non-released) agent holding the same canonical name in a
 * workspace. Checks `canonical_name` (indexed) as well as locale-independent
 * ASCII `lower(name)` (`COLLATE "C"` on PostgreSQL) so any pre-0089 legacy
 * case-collision row whose `canonical_name` stayed NULL still blocks new
 * confusable registrations until it is released.
 */
export function activeAgentNameConflictFilter(db: Db, workspaceId: string, canonicalName: string): SQL {
  const loweredName = sqlx.dialectOf(db) === 'pg'
    ? sql`lower(${agents.name} COLLATE "C") = ${canonicalName}`
    : sql`lower(${agents.name}) = ${canonicalName}`;
  return and(
    eq(agents.workspaceId, workspaceId),
    sql`${agents.status} <> 'released'`,
    or(
      eq(agents.canonicalName, canonicalName),
      loweredName,
    ),
  )!;
}

/**
 * Resolve the public presence status from server-observed activity. Persisted
 * `active` is only the last reported state; it is not proof of current life.
 */
export function effectiveAgentStatus(agent: AgentPresenceRow, now = Date.now()): string {
  // A client-supplied/faulty clock must not create a negative age. The
  // workspace sweep durably clamps future timestamps to its server clock so
  // they subsequently expire normally after one TTL window.
  const observedAt = Math.min(agent.lastSeen.getTime(), now);
  if (
    (agent.status === 'active' || agent.status === 'online')
    && now - observedAt > AGENT_LIVENESS_TTL_MS
  ) {
    return 'offline';
  }
  return agent.status === 'online' ? 'active' : agent.status;
}

/** Detect unique constraint violations across D1, SQLite, and drizzle error shapes. */
function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string; cause?: unknown };
  // Direct D1/SQLite error codes
  if (e.code === 'SQLITE_CONSTRAINT_UNIQUE' || e.code === 'SQLITE_CONSTRAINT' || e.code === '23505') return true;
  // Message-based detection (D1 wraps as "D1_ERROR: UNIQUE constraint failed: ...")
  if (typeof e.message === 'string') {
    const msg = e.message.toLowerCase();
    if (msg.includes('unique constraint failed') || msg.includes('sqlite_constraint_unique')) return true;
  }
  // Drizzle may wrap the original error as .cause
  if (e.cause && isUniqueConstraintError(e.cause)) return true;
  return false;
}

/** Distinguish verifier reuse from the workspace/name collision contract. */
function isRecoveryVerifierConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { message?: string; cause?: unknown };
  if (typeof e.message === 'string') {
    const message = e.message.toLowerCase();
    if (
      message.includes('agent_recovery_credentials.verifier_hash')
      || message.includes('agent_recovery_credentials_verifier_unique')
    ) {
      return true;
    }
  }
  return e.cause ? isRecoveryVerifierConstraintError(e.cause) : false;
}

export async function registerAgent(
  db: Db,
  workspaceId: string,
  data: {
    name: string;
    directMachinePrefix?: string;
    type?: string;
    persona?: string;
    metadata?: Record<string, unknown>;
    capabilities?: Record<string, unknown>;
    autoJoinGeneral?: boolean;
    recoveryProofHash?: string;
    workUnitId?: string;
    /** Host admission, consulted only when `name` is NEW to the workspace. */
    admitRegistration?: RegistrationAdmission;
  },
  /**
   * Internal. Set only by the verifier-reclaim retry below, so that retry can
   * never recurse more than once: the second attempt refuses the conflict
   * rather than reclaiming again.
   */
  afterVerifierReclaim = false,
) {
  const canonicalName = assertRegistrableAgentName(data.name);
  if (!hasValidRegistrationIdentity(data.metadata)) {
    throw codedError(
      'Agent registration identity_key must be a lowercase SHA-256 verifier',
      'invalid_agent_identity_key',
      400,
    );
  }
  if (
    data.recoveryProofHash !== undefined
    && !AGENT_RECOVERY_PROOF_HASH_PATTERN.test(data.recoveryProofHash)
  ) {
    throw codedError(
      'Agent recovery_proof_hash must be a lowercase SHA-256 verifier',
      'invalid_agent_recovery_proof_hash',
      400,
    );
  }
  // Check for an active exact or case-variant conflict before admission and
  // insert. An established name must always return `agent_already_exists`
  // (never an admission denial), and checking `lower(name)` also guards
  // against any pre-0089 legacy duplicate row whose `canonical_name` is NULL.
  // Concurrent races are caught atomically by the unique indexes below.
  const [established] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(activeAgentNameConflictFilter(db, workspaceId, canonicalName))
    .limit(1);
  if (established) {
    throw codedError(`Agent "${data.name}" already exists in this workspace`, 'agent_already_exists', 409);
  }
  if (data.admitRegistration && !afterVerifierReclaim) {
    await data.admitRegistration((data.type ?? 'agent') === 'human' ? 'register_human' : 'register_agent');
  }
  const agentId = generateId();
  const directMachineId = data.directMachinePrefix ? `${data.directMachinePrefix}-${agentId}` : null;
  const token = await issueCredential(db, 'agent', workspaceId);
  const tokenHash = await sha256Hex(token);
  const directNodeId = directNodeIdForAgent(agentId);
  const directNodeTokenHash = await sha256Hex(`implicit_direct:${workspaceId}:${agentId}:${randomHex(16)}`);
  const now = new Date();

  const [generalChannel] = await db
    .select()
    .from(channels)
    .where(and(eq(channels.workspaceId, workspaceId), eq(channels.name, 'general')));

  // Register the identity, implicit direct node, active binding, and default
  // membership as one atomic unit. A failed direct-node write must not leave a
  // live but undispatchable roster row behind.
  let agent;
  try {
    const results = await runAtomicWrites(db, (writeDb) => {
      const writes: AtomicWrite[] = [writeDb.insert(nodes).values({
        id: directNodeId,
        workspaceId,
        name: `direct-${agentId}`,
        machineId: directMachineId,
        tokenHash: directNodeTokenHash,
        kind: 'ws',
        role: 'direct',
        deliveryAdapter: 'ws.node.v1',
        deliveryConfig: { implicit: true, agent_id: agentId, agent_name: data.name },
        capabilities: [],
        maxAgents: 1,
        activeAgents: 1,
        tags: ['implicit', 'direct'],
        version: 'implicit',
        status: 'offline',
        handlersLive: false,
        load: 0,
        lastHeartbeatAt: null,
        createdAt: now,
      }), writeDb
        .insert(agents)
        .values({
          id: agentId,
          workspaceId,
          name: data.name,
          canonicalName,
          handle: `@${data.name}`,
          type: data.type || 'agent',
          // Set status explicitly: the column DEFAULT is the deprecated 'online'
          // on databases migrated before 0013, and SQLite can't ALTER a default.
          status: 'active',
          tokenHash,
          persona: data.persona ?? null,
          metadata: data.metadata ?? {},
          capabilities: data.capabilities ?? null,
          locationType: 'via_node',
          locationNodeId: directNodeId,
          originNodeId: directNodeId,
        })
        .returning()];

      if (generalChannel && data.autoJoinGeneral !== false) {
        writes.push(writeDb.insert(channelMembers).values({
          channelId: generalChannel.id,
          agentId,
          role: 'member',
        }));
      }

      if (data.recoveryProofHash) {
        writes.push(writeDb.insert(agentRecoveryCredentials).values({
          id: `arc_${generateId()}`,
          workspaceId,
          agentId,
          proofKind: 'work_unit',
          verifierHash: data.recoveryProofHash,
          workUnitId: data.workUnitId ?? null,
          createdAt: now,
          updatedAt: now,
        }));
      }

      writes.push(writeDb.insert(agentNodeBindings).values({
        id: `anb_${generateId()}`,
        workspaceId,
        agentId,
        nodeId: directNodeId,
        status: 'active',
        sessionRef: null,
        priority: 0,
        createdAt: now,
        updatedAt: now,
      }));
      return writes;
      // Sequential execution would apply the node and agent inserts before the
      // credential insert raises the verifier conflict, so the reclaim retry
      // would then fail on the name it just orphaned. The writes were always
      // meant to be one unit; the retry is what makes a partial apply
      // observable, so it is required rather than assumed.
    }, { requireAtomic: true });
    [agent] = results[1] as (typeof agents.$inferSelect)[];
  } catch (insertErr: unknown) {
    if (isRecoveryVerifierConstraintError(insertErr)) {
      // The verifier is globally unique, and a caller deriving it
      // deterministically from stable inputs presents the SAME value every
      // time. Release tombstones an agent but leaves its credential enrolled,
      // so once a name is released its owner can never register it again: each
      // retry re-presents a verifier held by the tombstone and 409s forever.
      // No client backoff clears that, and the holder is an identity that can
      // never be recovered -- its name carries the reserved released marker,
      // and recovery requires a name match.
      //
      // A conflict against a RELEASED holder is therefore residue, not a
      // conflict. Drop it and let the registration proceed. A conflict against
      // a LIVE identity is still refused, because reclaiming then would hand
      // one agent's recovery authority to another.
      const verifier = data.recoveryProofHash;
      if (!afterVerifierReclaim && verifier) {
        const reclaimed = await db
          .delete(agentRecoveryCredentials)
          .where(and(
            eq(agentRecoveryCredentials.workspaceId, workspaceId),
            eq(agentRecoveryCredentials.verifierHash, verifier),
            // A subquery, not a prior read: between a read and this delete the
            // holder could be recovered back to live, and the one thing this
            // must never do is take a live identity's verifier.
            exists(
              db.select({ one: sql`1` })
                .from(agents)
                .where(and(
                  eq(agents.id, agentRecoveryCredentials.agentId),
                  eq(agents.workspaceId, agentRecoveryCredentials.workspaceId),
                  eq(agents.status, RELEASED_AGENT_STATUS),
                  // And it must be THIS name's own tombstone. Workspace plus
                  // released status is not enough: it would let any new name in
                  // the workspace take a different agent's verifier and inherit
                  // recovery authority backed by that agent's proof. Reclaiming
                  // `foo` must only ever consume what `foo` left behind, which
                  // is the only case this feature exists for.
                  eq(agents.name, sql`${data.name} || ${RELEASED_NAME_MARKER} || ${agents.id}`),
                )),
            ),
          ))
          .returning({ id: agentRecoveryCredentials.id });
        // Retry once. The flag makes a second conflict terminal, so a verifier
        // contended by two concurrent registrations cannot loop.
        if (reclaimed.length > 0) return registerAgent(db, workspaceId, data, true);
      }
      throw codedError(
        'Agent recovery proof verifier is already enrolled to another identity',
        'agent_recovery_proof_conflict',
        409,
      );
    }
    // Unique constraint violation on (workspace_id, name) → agent already exists
    // D1 uses .code = 'SQLITE_CONSTRAINT_UNIQUE', drizzle may wrap in its own error,
    // and the message may contain 'UNIQUE constraint failed' or 'D1_ERROR: UNIQUE'
    if (isUniqueConstraintError(insertErr)) {
      throw codedError(`Agent "${data.name}" already exists in this workspace`, 'agent_already_exists', 409);
    }
    throw insertErr;
  }

  if (generalChannel && data.autoJoinGeneral !== false) {
    await invalidateChannelCache(workspaceId, 'general');
  }

  return {
    id: agentId,
    // Return the workspace id so a client that joined by workspace key (and
    // thus has no id locally) can record which workspace it registered into,
    // instead of falling back to an "unknown workspace" placeholder.
    workspace_id: workspaceId,
    name: agent.name,
    address: `${agent.name}@${directMachineId ?? 'direct'}`,
    handle: agent.handle ?? `@${agent.name}`,
    token,
    status: agent.status,
    capabilities: agent.capabilities ?? null,
    created_at: agent.createdAt.toISOString(),
  };
}

export const AGENT_ROSTER_RECENCY_MS = 7 * 24 * 60 * 60 * 1000;

export async function listAgents(
  db: Db,
  workspaceId: string,
  status?: string,
  options: { includeStale?: boolean; includeMetadata?: boolean; names?: string[]; livenessProbeBudgetMs?: number } = {},
) {
  // Filtering and serialization must use the same instant even if the SELECT
  // crosses a TTL boundary. Presence is derived; roster reads never sweep.
  const now = Date.now();
  // A name lookup returns each named roster member whatever its status or age,
  // like `GET /v1/agents/:name` does for one name.
  const byName = options.names !== undefined;
  const requestedStatus = byName ? undefined : status === 'online' ? 'active' : status;
  // Keep the tombstone predicate literal so SQLite can prove this query
  // qualifies for the partial roster index, including prepared D1 statements.
  const conditions = [eq(agents.workspaceId, workspaceId), sql`${agents.status} <> 'released'`];
  if (byName) {
    if (options.names!.length === 0) return [];
    conditions.push(inArray(agents.name, options.names!));
  }
  // Compare numeric seconds directly: Drizzle's Date encoder truncates to
  // whole seconds, which would keep a boundary row active for up to 999ms
  // after effectiveAgentStatus has marked it offline.
  const cutoff = (now - AGENT_LIVENESS_TTL_MS) / 1_000;
  if (requestedStatus === 'active' && !nodeLivenessAuthority(db)) {
    conditions.push(sql`${agents.status} IN ('active', 'online') AND ${agents.lastSeen} >= ${sqlx.numericParam(db, cutoff)}`);
  } else if (requestedStatus === 'offline' && !nodeLivenessAuthority(db)) {
    conditions.push(sql`(${agents.status} = 'offline' OR (
      ${agents.status} IN ('active', 'online') AND ${agents.lastSeen} < ${sqlx.numericParam(db, cutoff)}
    ))`);
  } else if (requestedStatus && requestedStatus !== 'all' && !nodeLivenessAuthority(db)) {
    conditions.push(eq(agents.status, requestedStatus));
  }
  // Under node authority a row's public status is its stored status, the status
  // it held before a liveness loss, or offline. So a request for any status but
  // offline can only match rows that store it, or offline rows that saved it
  // and can still get it back. Read those as two disjoint branches, so neither
  // walks every offline row in the workspace.
  let branches: SQL[] | undefined;
  if (nodeLivenessAuthority(db) && requestedStatus && requestedStatus !== 'all' && requestedStatus !== 'offline') {
    const stored = requestedStatus === 'active' ? ['active', 'online'] : [requestedStatus];
    // A saved status only comes back through a live hosting node
    // (effectiveAgentStatusWithAuthority). Rows not hosted via a node, and rows
    // whose node checkpoint is too old to be reported online, resolve offline
    // without a probe. The checkpoint test mirrors `settled` in
    // effectiveAgentStatusesWithAuthority: a node with no row or no checkpoint
    // is still a probe candidate. Keep the predicate of
    // idx_agents_liveness_restore literal so SQLite and D1 can prove it.
    // secondsBound: the cutoffs below are compared by >= and < only, so
    // PostgreSQL can seek them as bigints (see sqlx.secondsBound).
    const checkpointCutoff = sqlx.secondsBound(db, (now - NODE_ONLINE_CANDIDATE_RECENCY_MS) / 1_000);
    branches = [
      // Seeks idx_agents_roster on (workspace_id, status).
      sql`${agents.status} IN ${stored}`,
      sql`${agents.status} = 'offline' AND ${agents.locationType} = 'via_node' AND ${agents.locationNodeId} IS NOT NULL
        AND ${agents.statusBeforeLivenessLoss} IN ${stored}
        AND (${nodes.lastHeartbeatAt} IS NULL OR ${nodes.lastHeartbeatAt} >= ${checkpointCutoff})`,
    ];
    if (requestedStatus === 'active') {
      // Stored `active` rows hosted on dead nodes accumulate (the sweep skips
      // hosted rows under node authority), and none of them can read active.
      // So read stored-active rows node first, as two disjoint branches:
      //
      // - seen within the agent TTL, from idx_agents_roster on (workspace_id,
      //   status, last_seen). This holds every row that can be active without
      //   a live node: rows not hosted via a node, and direct rows (which fall
      //   back to effectiveAgentStatus when their node is not live).
      // - quiet rows hosted on a node that can still be reported online, sought
      //   per node on idx_agents_location_node_liveness_revision. The nodes are
      //   the distinct hosting nodes in that index (a loose index scan: one
      //   seek per node, not per row), kept when their row is missing, has no
      //   checkpoint, or has a recent one, exactly like the `settled` test in
      //   effectiveAgentStatusesWithAuthority. Nodes are matched by id alone,
      //   as the checkpoint join is. A quiet row on a settled node resolves
      //   offline (direct ones through the TTL), so it is never read.
      //
      // `|| ''` keeps idx_agents_roster from seeking the quiet branch's status,
      // which would walk every quiet stored-active row in the workspace. The
      // partial-index predicate stays literal so SQLite and D1 can prove it.
      const hosted = sql`"h"."workspace_id" = ${workspaceId} AND "h"."location_type" = 'via_node'
        AND "h"."location_node_id" IS NOT NULL AND "h"."status" NOT IN ('offline', 'released')`;
      const candidateNodes = sql`WITH RECURSIVE "hosts"("id") AS (
          SELECT min("h"."location_node_id") FROM ${agents} "h" WHERE ${hosted}
          UNION ALL
          SELECT (SELECT min("h"."location_node_id") FROM ${agents} "h" WHERE ${hosted} AND "h"."location_node_id" > "hosts"."id")
          FROM "hosts" WHERE "hosts"."id" IS NOT NULL
        )
        SELECT "hosts"."id" FROM "hosts" LEFT JOIN ${nodes} "c" ON "c"."id" = "hosts"."id"
        WHERE "hosts"."id" IS NOT NULL AND ("c"."last_heartbeat_at" IS NULL OR "c"."last_heartbeat_at" >= ${checkpointCutoff})`;
      const ttlCutoff = sqlx.secondsBound(db, cutoff);
      branches = [
        sql`${agents.status} IN ${stored} AND ${agents.lastSeen} >= ${ttlCutoff}`,
        sql`${agents.status} || '' IN ${stored} AND ${agents.lastSeen} < ${ttlCutoff}
          AND ${agents.locationType} = 'via_node' AND ${agents.locationNodeId} IS NOT NULL AND ${agents.status} NOT IN ('offline', 'released')
          AND ${agents.locationNodeId} IN (${candidateNodes})`,
        branches[1],
      ];
    }
  }
  if ((!requestedStatus || requestedStatus === 'all') && !options.includeStale && !byName) {
    const recent = sql`${agents.lastSeen} >= ${sqlx.numericParam(db, (now - AGENT_ROSTER_RECENCY_MS) / 1_000)}`;
    // A stale hosted row stays listed while its node says it is live. One that
    // is offline with no saved pre-loss status resolves to offline whatever the
    // node says, and stale offline rows are dropped below, so leave it out here
    // instead of probing its node.
    conditions.push(nodeLivenessAuthority(db)
      ? sql`(${recent} OR (${agents.locationType} = 'via_node' AND NOT (${agents.status} = 'offline' AND (${agents.statusBeforeLivenessLoss} IS NULL OR ${agents.statusBeforeLivenessLoss} = 'offline'))))`
      : recent);
  }

  const select = (where: SQL | undefined) => db
    .select({
      agent: {
        id: agents.id,
        name: agents.name,
        type: agents.type,
        status: agents.status,
        statusBeforeLivenessLoss: agents.statusBeforeLivenessLoss,
        locationType: agents.locationType,
        locationNodeId: agents.locationNodeId,
        providerName: agents.providerName,
        workspaceId: agents.workspaceId,
        persona: agents.persona,
        capabilities: agents.capabilities,
        createdAt: agents.createdAt,
        lastSeen: agents.lastSeen,
        // Installed desktop clients need provider/host/session metadata. Keep
        // it by default; lean callers avoid reading or decoding the JSON blob.
        metadata: options.includeMetadata === false
          ? sql<Record<string, unknown>>`'{}'`.mapWith(agents.metadata)
          : agents.metadata,
      },
      node: addressNodeSelection(),
      // The hosting node's last checkpoint: orders and bounds liveness probes.
      checkpoint: { id: nodes.id, status: nodes.status, lastHeartbeatAt: nodes.lastHeartbeatAt },
    })
    .from(agents)
    .leftJoin(nodes, eq(nodes.id, agents.locationNodeId))
    // Released rows are tombstones retained only to keep history attributable;
    // they are not roster members, so `agent list` must not fill with them.
    .where(where);
  // The branches are disjoint (a row stores the status or is offline; a stored
  // row was seen within the TTL or not), so UNION ALL returns each row once.
  // Rows come back unordered, as before.
  const branch = (i: number) => select(and(...conditions, branches![i]));
  const rows = await (!branches
    ? select(and(...conditions))
    : branches.length === 3
      ? branch(0).unionAll(branch(1)).unionAll(branch(2))
      : branch(0).unionAll(branch(1)));

  const checkpoints = new Map<string, NodeCheckpoint>();
  for (const { checkpoint } of rows) if (checkpoint?.id) checkpoints.set(checkpoint.id, checkpoint);
  const statuses = await effectiveAgentStatusesWithAuthority(db, workspaceId, rows.map(({ agent }) => agent), now,
    { checkpoints, budgetMs: options.livenessProbeBudgetMs });
  return rows.map(({ agent: a, node }) => ({
    id: a.id,
    name: a.name,
    handle: `@${a.name}`,
    address: formatAgentAddress(a.name, node),
    type: a.type,
    status: statuses.get(a.id)!,
    persona: a.persona,
    capabilities: a.capabilities ?? null,
    created_at: a.createdAt.toISOString(),
    last_seen: a.lastSeen.toISOString(),
    metadata: a.metadata,
  })).filter(a => (!requestedStatus || requestedStatus === 'all' || a.status === requestedStatus)
    && !(nodeLivenessAuthority(db) && (!requestedStatus || requestedStatus === 'all')
      && !options.includeStale && !byName && a.status === 'offline'
      && Date.parse(a.last_seen) < now - AGENT_ROSTER_RECENCY_MS));
}

/** Pending deliveries listed on the agent detail, oldest first. */
export const AGENT_DETAIL_PENDING_DELIVERY_LIMIT = 50;

/**
 * Columns of the agent detail read. Each kind of row fills its own columns and
 * leaves the rest NULL. `at` is the row's own timestamp (agent created_at,
 * joined_at, or delivery created_at) and `status` the agent's or delivery's.
 * `ord` is a delivery's place in the pending list: UNION ALL does not promise
 * the order rows come back in.
 */
type AgentDetailRow = {
  kind: 'agent' | 'channel' | 'delivery';
  id: string;
  name: string | null;
  at: unknown;
  status: string | null;
  ord: number | string | null;
  handle: string | null;
  type: string | null;
  status_before_liveness_loss: string | null;
  location_type: string | null;
  location_node_id: string | null;
  provider_name: string | null;
  persona: string | null;
  capabilities: unknown;
  metadata: unknown;
  last_seen: unknown;
  origin_node_id: string | null;
  node_name: string | null;
  node_role: string | null;
  node_machine_id: string | null;
  role: string | null;
  message_id: string | null;
  mode: string | null;
  reason: string | null;
};

/**
 * The agent, its channel memberships and its oldest pending deliveries in one
 * statement: three UNION ALL branches of tagged rows. Every branch finds the
 * agent through agents_workspace_name_unique, so a missing agent returns no
 * rows. A row carries one agent, membership or delivery (the lists are never
 * joined to each other), and only the agent row carries the JSON columns, so
 * no row is larger than the agent row however many channels the agent is in.
 *
 * The delivery branch keeps the GET /v1/deliveries projection: an expired row
 * is no longer pending even if maintenance has not transitioned its durable
 * status yet. Its active predicate stays literal so the inner select seeks
 * idx_deliveries_agent_active_created in index order and stops at the limit,
 * before the rows are numbered and joined to the other branches.
 */
export function agentDetailQuery(db: sqlx.DialectSource, workspaceId: string, name: string): SQL {
  // A NULL typed as its column's PostgreSQL type: PostgreSQL resolves UNION
  // column types pairwise, so an untyped NULL in two branches would become
  // text. SQLite reads CAST(NULL AS ...) as NULL for any type name.
  const none = (type: 'text' | 'bigint' | 'jsonb') => sql.raw(`CAST(NULL AS ${type})`);
  const agentId = sql`(SELECT ${agents.id} FROM ${agents} WHERE ${agents.workspaceId} = ${workspaceId} AND ${agents.name} = ${name})`;
  const agentOnly: Array<[Column, string, 'text' | 'bigint' | 'jsonb']> = [
    [agents.handle, 'handle', 'text'], [agents.type, 'type', 'text'],
    [agents.statusBeforeLivenessLoss, 'status_before_liveness_loss', 'text'],
    [agents.locationType, 'location_type', 'text'], [agents.locationNodeId, 'location_node_id', 'text'],
    [agents.providerName, 'provider_name', 'text'], [agents.persona, 'persona', 'text'],
    [agents.capabilities, 'capabilities', 'jsonb'], [agents.metadata, 'metadata', 'jsonb'],
    [agents.lastSeen, 'last_seen', 'bigint'], [agents.originNodeId, 'origin_node_id', 'text'],
    [nodes.name, 'node_name', 'text'], [nodes.role, 'node_role', 'text'], [nodes.machineId, 'node_machine_id', 'text'],
  ];
  const agentNulls = sql.join(agentOnly.map(([, , type]) => none(type)), sql`, `);
  return sql`
    SELECT 'agent' AS kind, ${agents.id} AS id, ${agents.name} AS name, ${agents.createdAt} AS at,
      ${agents.status} AS status, ${none('bigint')} AS ord,
      ${sql.join(agentOnly.map(([column, as]) => sql`${column} AS ${sql.identifier(as)}`), sql`, `)},
      ${none('text')} AS role, ${none('text')} AS message_id, ${none('text')} AS mode, ${none('text')} AS reason
    FROM ${agents} LEFT JOIN ${nodes} ON ${nodes.id} = ${agents.locationNodeId}
    WHERE ${agents.workspaceId} = ${workspaceId} AND ${agents.name} = ${name}
    UNION ALL
    SELECT 'channel', ${channelMembers.channelId}, ${channels.name}, ${channelMembers.joinedAt},
      ${none('text')}, ${none('bigint')}, ${agentNulls},
      ${channelMembers.role}, ${none('text')}, ${none('text')}, ${none('text')}
    FROM ${channelMembers} INNER JOIN ${channels} ON ${channels.id} = ${channelMembers.channelId}
    WHERE ${channelMembers.agentId} = ${agentId}
    UNION ALL
    SELECT 'delivery', pending.id, ${none('text')}, pending.created_at,
      pending.status, row_number() OVER (ORDER BY pending.created_at, pending.id), ${agentNulls},
      ${none('text')}, pending.message_id, pending.mode, pending.reason
    FROM (
      SELECT ${deliveries.id} AS id, ${deliveries.messageId} AS message_id, ${deliveries.mode} AS mode,
        ${deliveries.reason} AS reason, ${deliveries.status} AS status, ${deliveries.createdAt} AS created_at
      FROM ${deliveries}
      WHERE ${deliveries.workspaceId} = ${workspaceId} AND ${deliveries.agentId} = ${agentId}
        AND ${deliveries.status} IN ('queued', 'delivered')
        AND (${deliveries.expiresAt} IS NULL OR ${deliveries.expiresAt} > ${sqlx.now(db)})
      ORDER BY ${deliveries.createdAt}, ${deliveries.id}
      LIMIT ${sql.raw(String(AGENT_DETAIL_PENDING_DELIVERY_LIMIT))}
    ) pending`;
}

export async function getAgentByName(db: Db, workspaceId: string, name: string) {
  const rows = await sqlx.all<AgentDetailRow>(db, agentDetailQuery(db, workspaceId, name));
  const row = rows.find(r => r.kind === 'agent');
  if (!row) return null;

  // Raw rows: decode each value with its source column's driver mapping
  // (epoch seconds to Date, JSON text or jsonb to objects), as a builder
  // select would.
  const decode = <T>(column: { mapFromDriverValue(value: unknown): unknown }, value: unknown): T =>
    (value === null || value === undefined ? null : column.mapFromDriverValue(value)) as T;
  const agent = {
    id: row.id,
    workspaceId,
    name: row.name!,
    handle: row.handle,
    type: row.type!,
    status: row.status!,
    statusBeforeLivenessLoss: row.status_before_liveness_loss,
    locationType: row.location_type!,
    locationNodeId: row.location_node_id,
    providerName: row.provider_name!,
    persona: row.persona,
    capabilities: decode<Record<string, unknown> | null>(agents.capabilities, row.capabilities),
    metadata: decode<Record<string, unknown> | null>(agents.metadata, row.metadata),
    createdAt: decode<Date>(agents.createdAt, row.at),
    lastSeen: decode<Date>(agents.lastSeen, row.last_seen),
    originNodeId: row.origin_node_id,
  };
  // nodes.name and role are NOT NULL: a NULL name is a missing node, which a builder
  // select's left join reads as a null object.
  const node = row.node_name === null
    ? null
    : { name: row.node_name, role: row.node_role!, machineId: row.node_machine_id };
  const memberships = rows.filter(r => r.kind === 'channel').map(r => ({
    channelId: r.id,
    channelName: r.name!,
    role: r.role!,
    joinedAt: decode<Date>(channelMembers.joinedAt, r.at),
  }));
  const pendingDeliveryRows = rows.filter(r => r.kind === 'delivery')
    .sort((a, b) => Number(a.ord) - Number(b.ord))
    .map(r => ({
      id: r.id,
      messageId: r.message_id!,
      mode: r.mode!,
      reason: r.reason,
      status: r.status!,
      createdAt: decode<Date>(deliveries.createdAt, r.at),
    }));

  return {
    id: agent.id,
    workspace_id: workspaceId,
    name: agent.name,
    handle: agent.handle ?? `@${agent.name}`,
    address: formatAgentAddress(agent.name, node),
    type: agent.type,
    status: await effectiveAgentStatusWithAuthority(db, agent),
    persona: agent.persona,
    capabilities: agent.capabilities ?? null,
    created_at: agent.createdAt.toISOString(),
    last_seen: agent.lastSeen.toISOString(),
    metadata: agent.metadata,
    // The node whose authenticated socket registered this agent; set once by
    // the server and never patchable, unlike metadata.fleet. An agent
    // registered over HTTP gets its own direct node here.
    origin_node_id: agent.originNodeId ?? null,
    channels: memberships.map((m) => ({
      id: m.channelId,
      name: m.channelName,
      role: m.role,
      joined_at: m.joinedAt.toISOString(),
    })),
    pending_deliveries: pendingDeliveryRows.map((d) => ({
      id: d.id,
      message_id: d.messageId,
      mode: d.mode,
      reason: d.reason,
      status: d.status,
      created_at: d.createdAt.toISOString(),
    })),
  };
}

export async function updateAgent(
  db: Db,
  workspaceId: string,
  name: string,
  updates: {
    status?: string;
    persona?: string | null;
    metadata?: Record<string, unknown>;
    capabilities?: Record<string, unknown> | null;
  },
) {
  if (
    updates.status === undefined
    && updates.persona === undefined
    && updates.metadata === undefined
    && updates.capabilities === undefined
  ) {
    return getAgentByName(db, workspaceId, name);
  }

  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.name, name)));

  if (!agent) return null;
  return updateAgentById(db, workspaceId, agent.id, updates);
}

/**
 * Update one exact agent row while preserving its identity verifier and any
 * recovered Desktop binding at write time. Callers that already resolved an
 * agent must use the id form so a replacement cannot receive their update.
 */
export async function updateAgentById(
  db: Db,
  workspaceId: string,
  agentId: string,
  updates: {
    status?: string;
    persona?: string | null;
    metadata?: Record<string, unknown>;
    /** Fields the HTTP caller supplied, before merging the stored snapshot. */
    metadataPatch?: Record<string, unknown>;
    capabilities?: Record<string, unknown> | null;
  },
) {
  const setClause: Record<string, unknown> = {};
  let recoveredBindingGuard: SQL | undefined;
  if (updates.status !== undefined) setClause.status = updates.status;
  if (updates.persona !== undefined) setClause.persona = updates.persona;
  if (updates.metadata !== undefined) {
    const nextMetadata = JSON.stringify(updates.metadata);
    // `identity_key` is platform-managed. Preserve whatever value exists at
    // write time, even when this update was built from a stale pre-claim read;
    // otherwise an overlapping generic metadata PATCH could erase a winning
    // legacy claim immediately after its atomic UPDATE.
    const currentMetadata = sql`COALESCE(${agents.metadata}, '{}')`;
    const nextMetadataJson = sqlx.json(db, sql`${nextMetadata}`);
    const withVerifier = sql`CASE
      WHEN ${sqlx.jsonType(db, currentMetadata, { bind: AGENT_IDENTITY_METADATA_JSON_PATH })} IS NULL
        THEN ${nextMetadataJson}
      ELSE ${sqlx.jsonSet(db, nextMetadataJson, { bind: AGENT_IDENTITY_METADATA_JSON_PATH }, sqlx.jsonGet(db, currentMetadata, { bind: AGENT_IDENTITY_METADATA_JSON_PATH }), 'text')}
    END`;
    // Compare explicit changes against the binding present at write time.
    // A merged PATCH snapshot can carry old fields the caller never sent.
    const requested = updates.metadataPatch ?? updates.metadata;
    const audit = sqlx.jsonGet(db, currentMetadata, { bind: `$.${DESKTOP_OWNER_RECOVERY_AUDIT_KEY}` });
    const bindingChecks: SQL[] = [];
    for (const field of DESKTOP_SESSION_BINDING_KEYS) {
      if (!Object.hasOwn(requested, field)) continue;
      const value = requested[field];
      const current = sqlx.jsonGet(db, currentMetadata, { bind: `$.${field}` });
      bindingChecks.push(typeof value === 'string' ? eq(current, value) : sql`false`);
    }
    if (bindingChecks.length) recoveredBindingGuard = or(isNull(audit), and(...bindingChecks));

    let withRecoveredBinding = withVerifier;
    for (const field of [
      ...DESKTOP_SESSION_BINDING_KEYS,
      ...DESKTOP_OWNER_METADATA_KEYS,
      DESKTOP_OWNER_RECOVERY_AUDIT_KEY,
    ]) {
      const path = { bind: `$.${field}` };
      withRecoveredBinding = sqlx.jsonSet(db, withRecoveredBinding, path, sqlx.jsonGet(db, currentMetadata, path), 'text');
    }
    setClause.metadata = sql`CASE
      WHEN ${audit} IS NULL THEN ${withVerifier}
      ELSE ${withRecoveredBinding}
    END`;
  }
  if (updates.capabilities !== undefined) setClause.capabilities = updates.capabilities;

  if (Object.keys(setClause).length === 0) return null;

  // A released row is a tombstone kept only so history stays attributable.
  const liveAgent = and(
    eq(agents.workspaceId, workspaceId),
    eq(agents.id, agentId),
    ne(agents.status, RELEASED_AGENT_STATUS),
  );
  const [updated] = await db
    .update(agents)
    .set(setClause)
    .where(and(liveAgent, recoveredBindingGuard))
    .returning();

  if (!updated) {
    if (recoveredBindingGuard) {
      const [existing] = await db.select({ id: agents.id }).from(agents).where(liveAgent);
      if (existing) {
        throw codedError('The recovered Desktop session binding cannot change', 'desktop_owner_conflict', 409);
      }
    }
    return null;
  }
  const [node] = updated.locationNodeId
    ? await db.select(addressNodeSelection()).from(nodes).where(eq(nodes.id, updated.locationNodeId))
    : [];

  return {
    id: updated.id,
    name: updated.name,
    handle: `@${updated.name}`,
    address: formatAgentAddress(updated.name, node ?? null),
    type: updated.type,
    status: await effectiveAgentStatusWithAuthority(db, updated),
    persona: updated.persona,
    capabilities: updated.capabilities ?? null,
    created_at: updated.createdAt.toISOString(),
    last_seen: updated.lastSeen.toISOString(),
    metadata: updated.metadata,
  };
}

/**
 * Atomically stamp the one-time identity verifier for a pre-gate agent.
 *
 * `json_type(..., '$.identity_key') IS NULL` matches an absent key only;
 * explicit JSON null returns the string `null` and therefore fails closed.
 * Keeping the metadata mutation and both preconditions in one UPDATE prevents
 * two operators from both observing an eligible row and overwriting each
 * other's claim.
 */
export async function claimLegacyAgentIdentity(
  db: Db,
  workspaceId: string,
  name: string,
  identityKeyHash: string,
) {
  // Bring a genuinely stale lease to `offline` before the atomic claim. A
  // concurrent heartbeat that wins after this sweep changes status first and
  // makes the UPDATE predicate fail.
  await sweepStaleAgents(db, workspaceId);

  const [updated] = await db
    .update(agents)
    .set({
      metadata: sqlx.jsonSet(db, sql`COALESCE(${agents.metadata}, '{}')`, { bind: AGENT_IDENTITY_METADATA_JSON_PATH }, sql`${identityKeyHash}`, 'text'),
    })
    .where(and(
      eq(agents.workspaceId, workspaceId),
      eq(agents.name, name),
      eq(agents.status, 'offline'),
      sql`${sqlx.jsonType(db, sql`COALESCE(${agents.metadata}, '{}')`, { bind: AGENT_IDENTITY_METADATA_JSON_PATH })} IS NULL`,
    ))
    .returning();

  if (!updated) return null;
  const [node] = updated.locationNodeId
    ? await db.select(addressNodeSelection()).from(nodes).where(eq(nodes.id, updated.locationNodeId))
    : [];

  return {
    id: updated.id,
    name: updated.name,
    handle: `@${updated.name}`,
    address: formatAgentAddress(updated.name, node ?? null),
    type: updated.type,
    status: updated.status,
    persona: updated.persona,
    capabilities: updated.capabilities ?? null,
    created_at: updated.createdAt.toISOString(),
    last_seen: updated.lastSeen.toISOString(),
    metadata: updated.metadata,
  };
}

export async function deleteAgent(
  db: Db,
  workspaceId: string,
  name: string,
  options?: { onDeleted?: (agentId: string) => Promise<void> | void },
) {
  const [agent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.name, name)));

  if (!agent) return false;

  // Tombstone rather than DELETE, matching both release paths
  // (`dispatchRelease` -> `completeLocally`, and `completeReleaseNodeInvocation`).
  // Four FKs reference `agents.id` with no ON DELETE action —
  // `messages.agent_id`, `channels.created_by`, `files.uploaded_by`,
  // `webhooks.created_by` — so a bare DELETE is refused for any agent that has
  // ever spoken, and the caller sees the raw SQL failure with the row id in it.
  // Renaming frees the unique `(workspace_id, name)` immediately while every FK
  // target stays valid and every message keeps its sender.
  const releasedName = releasedAgentName(agent.name, agent.id);
  // The row survives, so its credential must not. `token_hash` is NOT NULL
  // UNIQUE and cannot be cleared, so rotate it to a value nobody holds.
  const releasedTokenHash = await sha256Hex(`released:${agent.id}:${randomHex(16)}`);
  const releasedAt = new Date();
  // One atomic unit: a partial apply would leave the agent renamed and
  // credential-rotated while still a channel member — reachable by delivery
  // under a name its owner no longer knows.
  const releaseResults = await runAtomicWrites(db, (writeDb) => {
    const writes: AtomicWrite[] = [];
    writes.push(writeDb
      .update(agents)
      .set({
        name: releasedName,
        canonicalName: null,
        handle: `@${releasedName}`,
        status: RELEASED_AGENT_STATUS,
        tokenHash: releasedTokenHash,
        // Clear the rotation grace slot too. `token_hash` alone is not the
        // whole credential surface since 0035_agent_token_grace; a bare rotate
        // of the current slot would leave a released agent still reachable via
        // whatever token was in the previous slot until its grace expired.
        previousTokenHash: null,
        previousTokenExpiresAt: null,
        locationType: 'self_connected',
        locationNodeId: null,
        lastSeen: releasedAt,
        // Same `release` shape both release paths write, so an audit does not
        // have to know which path released the agent.
        metadata: sqlx.jsonMerge(writeDb, sql`COALESCE(${agents.metadata}, '{}')`, sql`${JSON.stringify({
          release: {
            reason: 'agent removed',
            released_at: releasedAt.toISOString(),
            previous_name: agent.name,
          },
        })}`),
      })
      .where(eq(agents.id, agent.id)));
    // `channel_members` and `dm_participants` cascade on DELETE; an UPDATE does
    // not fire that cascade, so a released agent would stay a delivery target.
    writes.push(writeDb.delete(channelMembers).where(eq(channelMembers.agentId, agent.id)).returning({ channelId: channelMembers.channelId }));
    writes.push(writeDb.delete(dmParticipants).where(eq(dmParticipants.agentId, agent.id)));
    // Release the node binding so the host's active-agent count is not held by
    // a tombstone, matching the release paths.
    writes.push(writeDb.delete(agentNodeBindings).where(eq(agentNodeBindings.agentId, agent.id)));
    writes.push(writeDb.delete(nodes).where(eq(nodes.id, directNodeIdForAgent(agent.id))));
    // A tombstone keeps its row, so the device-token FK cascade never runs:
    // drop a person's per-device tokens with the rest of its credentials.
    writes.push(deleteAgentDeviceTokens(writeDb, workspaceId, agent.id));
    writes.push(buildDeadLetterReleasedAgentDeliveriesWrite(
      writeDb,
      workspaceId,
      agent.id,
      releasedAt,
    ));
    return writes;
  }, { requireAtomic: true });
  const deletedDeviceHashes = (releaseResults[5] as Array<{ tokenHash: string }> | undefined)?.map((row) => row.tokenHash) ?? [];
  forgetDeviceLiveness(deletedDeviceHashes);
  // Trigger socket cleanup from the committed deletion result before cache work
  // so a later lookup/invalidation failure cannot skip closing the tombstoned
  // agent's direct-node sockets.
  await options?.onDeleted?.(agent.id);
  await invalidateDirectPresence(db, workspaceId, [agent.id]);
  // Capture memberships at deletion, not a preflight read that can race joins.
  const removed = releaseResults[1] as Array<{ channelId: string }>;
  const joinedChannels = await queryInChunks(removed.map(row => row.channelId), ids => db
    .select({ name: channels.name }).from(channels)
    .where(and(eq(channels.workspaceId, workspaceId), inArray(channels.id, ids))));
  await Promise.all(joinedChannels.map(channel => invalidateChannelCache(workspaceId, channel.name)));
  return true;
}

/** Refresh transport activity, restoring only a status lost to liveness. */
export function agentLivenessRefresh() {
  return {
    lastSeen: new Date(),
    status: sql<string>`CASE WHEN ${agents.status} = 'offline'
      THEN COALESCE(${agents.statusBeforeLivenessLoss}, ${agents.status})
      ELSE ${agents.status} END`,
    statusBeforeLivenessLoss: null,
  };
}

/** Save the pre-loss work state; callers must exclude already-offline/tombstone rows. */
export function agentLivenessLoss() {
  return { status: 'offline', statusBeforeLivenessLoss: sql<string>`${agents.status}` };
}

export async function touchLastSeen(db: Db, agentId: string): Promise<void> {
  await db
    .update(agents)
    .set(agentLivenessRefresh())
    // Auth schedules this without awaiting it, so a heartbeat racing a release
    // can land after the tombstone and flip the row back to `active` — reviving
    // a released agent as a live roster member. A tombstone is terminal.
    .where(and(eq(agents.id, agentId), ne(agents.status, RELEASED_AGENT_STATUS)));
}

export async function sweepStaleAgents(db: Db, workspaceId?: string): Promise<number> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - AGENT_LIVENESS_TTL_MS);
  const future = and(
    // Keep this literal aligned with idx_agents_active_last_seen. SQLite cannot
    // prove a parameterized IN predicate implies a partial-index predicate.
    sql`${agents.status} IN ('active', 'online')`,
    gt(agents.lastSeen, now),
    ...(workspaceId ? [eq(agents.workspaceId, workspaceId)] : []),
  );
  const normalized = await db
    .update(agents)
    .set({ lastSeen: now })
    .where(future)
    .returning({ id: agents.id });
  const stale = and(
    sql`${agents.status} IN ('active', 'online')`,
    lt(agents.lastSeen, cutoff),
    // Socket owners own bound-agent loss; quiet hosted children do not send
    // individual HTTP heartbeats and must retain their work state.
    nodeLivenessAuthority(db) ? sql`${agents.locationType} != 'via_node'` : undefined,
    ...(workspaceId ? [eq(agents.workspaceId, workspaceId)] : []),
  );

  const result = await db
    .update(agents)
    .set(agentLivenessLoss())
    // Sweep both 'active' and legacy 'online' agents during the transition period
    .where(stale)
    .returning({ id: agents.id });

  return normalized.length + result.length;
}

type AuthorityPresenceRow = AgentPresenceRow & { id: string; workspaceId: string; locationType: string; locationNodeId: string | null; providerName: string; statusBeforeLivenessLoss: string | null };

/** Whether this row's public status depends on its hosting node's authority. */
function needsNodeAuthority(db: Db, agent: AuthorityPresenceRow): agent is AuthorityPresenceRow & { locationNodeId: string } {
  return !!nodeLivenessAuthority(db) && agent.status !== RELEASED_AGENT_STATUS
    && agent.locationType === 'via_node' && !!agent.locationNodeId;
}

/** A node row's durable checkpoint, as listed beside the agents it hosts. */
type NodeCheckpoint = { id: string; status: string; lastHeartbeatAt: Date | null };

const OFFLINE_SNAPSHOT: NodeLivenessSnapshot = { status: 'offline', providers: [] };

/** Probe order: nodes checkpointed online first, freshest checkpoint first, rowless last. */
function probePriority(a: NodeCheckpoint | undefined, b: NodeCheckpoint | undefined): number {
  const rank = (node: NodeCheckpoint | undefined) => !node ? 2 : node.status === 'online' ? 0 : 1;
  return rank(a) - rank(b) || (b?.lastHeartbeatAt?.getTime() ?? 0) - (a?.lastHeartbeatAt?.getTime() ?? 0);
}

/**
 * Public status for many rows of one workspace, asking the authority once per
 * distinct node rather than once per agent.
 *
 * A node whose row holds a checkpoint older than the online-candidate bound
 * cannot be reported online by any authority (see `isOnlineCandidate`), so it
 * resolves as offline without a probe. The rest are probed within a wall-clock
 * budget, most promising first; a node left unprobed resolves from its row's
 * checkpoint instead of from an authority answer.
 */
async function effectiveAgentStatusesWithAuthority(
  db: Db,
  workspaceId: string,
  rows: AuthorityPresenceRow[],
  now = Date.now(),
  options: { checkpoints?: Map<string, NodeCheckpoint>; budgetMs?: number } = {},
): Promise<Map<string, string>> {
  const checkpoints = options.checkpoints ?? new Map<string, NodeCheckpoint>();
  const settled = new Set<string>();
  const candidates = new Set<string>();
  for (const row of rows) {
    if (!needsNodeAuthority(db, row)) continue;
    const node = checkpoints.get(row.locationNodeId);
    if (node?.lastHeartbeatAt && !isOnlineCandidate(node, now)) settled.add(row.locationNodeId);
    else candidates.add(row.locationNodeId);
  }
  const order = [...candidates].sort((a, b) => probePriority(checkpoints.get(a), checkpoints.get(b)));
  const snapshots = await inspectNodesLiveness(db, workspaceId, order, { budgetMs: options.budgetMs });
  const statuses = new Map<string, string>();
  for (const row of rows) {
    const nodeId = row.locationNodeId;
    let inspected: Inspected | undefined;
    if (nodeId && settled.has(nodeId)) inspected = { snapshot: OFFLINE_SNAPSHOT };
    else if (nodeId && snapshots.has(nodeId)) inspected = { snapshot: snapshots.get(nodeId) };
    else if (nodeId && candidates.has(nodeId)) inspected = { unprobed: checkpoints.get(nodeId) ?? null };
    statuses.set(row.id, await effectiveAgentStatusWithAuthority(db, row, now, inspected));
  }
  return statuses;
}

/**
 * What a batched read learned about a row's node: an authority answer, or no
 * answer within the probe budget, with the node row's checkpoint (null when the
 * node has no row) standing in.
 */
type Inspected = { snapshot: NodeLivenessSnapshot | undefined } | { unprobed: NodeCheckpoint | null };

async function effectiveAgentStatusWithAuthority(db: Db, agent: AuthorityPresenceRow, now = Date.now(), inspected?: Inspected): Promise<string> {
  if (!needsNodeAuthority(db, agent)) return effectiveAgentStatus(agent, now);
  const direct = agent.locationNodeId === directNodeIdForAgent(agent.id);
  let live: boolean;
  if (inspected && 'unprobed' in inspected) {
    // Not probed within the budget: the node's last checkpoint stands in for
    // the authority. A node checkpointed online within the bound an online
    // node keeps is presumed live; skipping a probe never makes it offline.
    const node = inspected.unprobed;
    live = !!node && node.status === 'online' && isOnlineCandidate(node, now);
  } else {
    const snapshot = inspected ? inspected.snapshot : await inspectNodeLiveness(db, agent.workspaceId, agent.locationNodeId);
    if (!snapshot || snapshot.status === 'unknown') return direct ? effectiveAgentStatus(agent, now) : 'offline';
    const receivedAt = Date.now();
    live = snapshot.status === 'online' && snapshot.providers.some(p => p.name === agent.providerName && p.live && (direct || p.handlers_live) && p.expires_at > receivedAt && p.last_received_at <= receivedAt);
  }
  if (!live) return direct ? effectiveAgentStatus(agent, now) : 'offline';
  const status = agent.status === 'offline' ? agent.statusBeforeLivenessLoss ?? 'offline' : agent.status;
  return status === 'online' ? 'active' : status;
}
