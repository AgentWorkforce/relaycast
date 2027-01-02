import { assertMayMessage } from './messagingPolicy.js';
import { invalidateDirectPresence, nodeLive, nodeReady, providerLive } from './nodeLiveness.js';
import { and, asc, eq, gt, inArray, isNotNull, isNull, like, lt, lte, or, sql, type AnyColumn } from 'drizzle-orm';
import type { getDb } from '../db/index.js';
import { actions, actionInvocations, agentDeviceTokens, agents, agentNodeBindings, channelMembers, dmParticipants, nodes } from '../db/tables.js';
import { disconnectFencedNode, forgetDeviceLiveness } from './agentDevice.js';
import { waitForPendingInvocationRetry } from './invocationRetry.js';
import { generateId } from './snowflake.js';
import {
  assertRegistrableAgentName,
  buildDeadLetterReleasedAgentDeliveriesWrite,
  RELEASED_AGENT_STATUS,
  releasedAgentName,
} from './agent.js';
import { randomHex, sha256Hex } from '../lib/crypto.js';
import { codedError } from '../lib/httpError.js';
import { chunkValues, queryInChunks } from '../lib/queryChunks.js';
import { toFleetWireJson } from './deliveryWire.js';
import {
  emitAgentExitedEffects,
  emitInvocationCompletionEffects,
  fleetInvocationId,
  type InvocationCompletionDeps,
} from './invocationCompletion.js';
import type { NodeConnectionRegistry, NodeDrainOptions } from '../ports/realtime.js';
import { databaseConstraintKind, runAtomic, runAtomicWrites, type AtomicWrite } from '../ports/database.js';
import { exclusiveClaimWrite, retryAfterAtMatches, type InvocationClaimStatus } from './invocationClaim.js';
import { claimSpawnNode, chooseNodeForAction, nodeHasCapability, releaseNodeCapacity, reserveNodeCapacity } from './placement.js';
import { DEFAULT_PROVIDER_NAME, capacityProviderName, claimOrphanedGlobalAliases, getProvider } from './nodeProvider.js';
import { AGENT_TOKEN_HASH_PATTERN } from '@relaycast/types';
import { createTaskState, expireTaskInvocation, expireTaskInvocations, taskExecution } from './taskInvocation.js';
import { withEngineOperation } from '../lib/engineDiagnostics.js';
import * as sqlx from '../db/sqlx.js';
import {
  claimStrictSpawnDispatch,
  failExactStrictSpawnDispatch,
  placeStrictSpawn,
  releaseStrictSpawnPlacementReservation,
  restoreStrictSpawnDispatch,
} from './strictSpawnPlacement.js';

type Db = ReturnType<typeof getDb>;
type ActionRow = typeof actions.$inferSelect;
type InvocationRow = typeof actionInvocations.$inferSelect;
type RetryableInvocationRow = Pick<
  InvocationRow,
  'id' | 'workspaceId' | 'actionId' | 'actionName' | 'invocationOrigin' | 'callerId' | 'input' | 'status' | 'dispatchedNodeId' | 'dispatchedAt' | 'spawnDispatchGeneration' | 'providerAcceptedAttempt' | 'spawnReservedAt' | 'attemptedNodeIds' | 'dispatchAttempts' | 'retryAfterAt'
>;

const OPEN_INVOCATION_STATUSES = ['pending', 'dispatched', 'invoked'];
const REPLAYED_INVOCATION = Symbol('replayed-action-invocation');

/**
 * Optional on-behalf-of identity supplied by the invoking agent (for example a
 * hosted launcher spawning for another workspace agent). caller_id/caller_name
 * always remain the authenticated caller; the route validates requester ids.
 */
type InvocationRequester = {
  requester_agent_id?: string | null;
  requester_name?: string | null;
};

function requesterFields(row: Pick<InvocationRow, 'requesterAgentId' | 'requesterName'>) {
  return {
    requester_agent_id: row.requesterAgentId ?? null,
    requester_name: row.requesterName ?? null,
  };
}
export const ACTION_DISPATCH_TIMEOUT_MS = 30_000;
/**
 * How long an agent handler's connection must be CONTINUOUSLY unreachable
 * before its open invocations are failed with `handler_unavailable`. The clock
 * starts at the sweep's first unreachable observation and resets when
 * connectivity recovers — generous enough to ride out a handler restart at any
 * invocation age, bounded enough that a caller blocked on the invocation gets
 * a signal instead of an unbounded hang.
 */
export const ACTION_HANDLER_UNREACHABLE_TTL_MS = 120_000;
/**
 * Absolute age bound for a `pending` invocation that was NEVER dispatched to a
 * node (`dispatch_attempts = 0`). The handler-unreachable TTL only fires once a
 * dispatched handler connection has been observed offline; an invocation that
 * never left the queue has no handler to observe, so the clock never starts
 * and the row can sit `pending` forever. When the queue eventually drains
 * (e.g. a node returns after a long outage), week-old spawn briefs come back
 * to life as fresh agents that can evict the live resident under the same
 * name — a delayed-action identity hazard, not inert backlog. Sized deliberately:
 * long enough to ride out a weekend-scale node outage plus a day of buffer,
 * far shorter than the observed multi-month backlog that motivated it.
 */
export const PENDING_INVOCATION_MAX_AGE_MS = 72 * 60 * 60 * 1000;
/**
 * Minimum time between the never-dispatched sweep first seeing an expired
 * candidate and failing it. Builtin spawn and agent-hosted sends claim before
 * the frame, so `dispatch_attempts` is already set. Release and other unclaimed
 * sends still record the attempt after the frame. A sweep landing in that gap
 * could mark the row `never_dispatched_expired` while the handler already has
 * the frame. The sweep therefore notes candidates on one run and fails them on
 * a later run at least this long after; the atomic UPDATE re-checks
 * `dispatch_attempts = 0`, so a row whose attempt was recorded in between is
 * excluded. No run sleeps. Set to 0 in tests to fail in a single run.
 */
export const NEVER_DISPATCHED_SWEEP_GRACE_MS = 5_000;
const ACTION_RETRY_BACKOFF_MS = 5_000;
const NODE_DRAIN_REQUEUE_RETRY_MS = 5_000;

export interface SweepTimedOutInvocationsOptions {
  timeoutMs?: number;
  /** Override for {@link ACTION_HANDLER_UNREACHABLE_TTL_MS}. */
  handlerUnreachableTtlMs?: number;
  /** Override for {@link PENDING_INVOCATION_MAX_AGE_MS}. */
  pendingInvocationMaxAgeMs?: number;
  /** Override for {@link NEVER_DISPATCHED_SWEEP_GRACE_MS}. */
  neverDispatchedSweepGraceMs?: number;
  /** When provided, TTL failures emit `action.failed` back to the caller. */
  completionDeps?: InvocationCompletionDeps;
  /**
   * Rows each phase (unreachable handler, never-dispatched, timed-out
   * dispatched, due pending) selects per run, oldest first. Defaults to
   * {@link INVOCATION_SWEEP_MAX_ROWS_PER_PASS}.
   */
  maxRowsPerPass?: number;
  /**
   * Wall-clock budget for one run, shared fairly between the phases: each
   * phase may spend at most an equal share of what is left when it starts, so
   * time an earlier phase does not use carries forward and no phase can starve
   * the ones after it. Once a phase's share is spent it starts no further row
   * work; the next run continues where it stopped. Work already started
   * finishes, so a phase can overrun its share by one unit: one row, or one
   * never-dispatched sub-batch of {@link NEVER_DISPATCHED_SWEEP_SUB_BATCH} rows
   * with their completion effects. Defaults to
   * {@link INVOCATION_SWEEP_BUDGET_MS}.
   */
  budgetMs?: number;
  /** Receives what the run did, including whether the budget ran out. */
  onReport?: (report: SweepTimedOutInvocationsReport) => void;
}

function capabilityName(capability: string | { name?: string } | null | undefined): string | null {
  if (typeof capability === 'string') return capability;
  if (capability && typeof capability.name === 'string') return capability.name;
  return null;
}

function isSpawnInvocation(actionName: string): boolean {
  return actionName === 'spawn' || actionName.startsWith('spawn:');
}

function isReleaseInvocation(actionName: string): boolean {
  return actionName === 'release';
}

function isBuiltinReleaseInvocation(
  invocation: Pick<InvocationRow, 'actionName' | 'invocationOrigin'>,
): boolean {
  return invocation.invocationOrigin === 'builtin' && isReleaseInvocation(invocation.actionName);
}

function isDeletedRegisteredActionInvocation(
  invocation: Pick<InvocationRow, 'actionId' | 'invocationOrigin' | 'providerAcceptedAttempt' | 'dispatchAttempts'>,
): boolean {
  // For a registered-action origin, actionId is cleared only by the FK when its
  // exact action row is deleted. The immutable origin prevents that orphan
  // from being mistaken for a built-in, and this predicate prevents it from
  // being rebound by name during drain/retry/reconciliation.
  return invocation.invocationOrigin === 'registered_action'
    && invocation.actionId === null
    && invocation.providerAcceptedAttempt !== invocation.dispatchAttempts;
}

function isAcceptedDeletedRegisteredActionInvocation(
  invocation: Pick<InvocationRow, 'actionId' | 'invocationOrigin' | 'providerAcceptedAttempt' | 'dispatchAttempts'>,
): boolean {
  return invocation.invocationOrigin === 'registered_action'
    && invocation.actionId === null
    && invocation.providerAcceptedAttempt !== null
    && invocation.providerAcceptedAttempt === invocation.dispatchAttempts;
}

const RELEASE_GENERATION_CONFLICT_CODE = 'agent_release_generation_conflict';
const RELEASE_IDENTITY_MISMATCH_CODE = 'agent_identity_mismatch';

function releaseExpectedTokenHash(input: Record<string, unknown>): string | null {
  const value = input.expected_token_hash;
  if (value === undefined) return null;
  if (typeof value !== 'string' || !AGENT_TOKEN_HASH_PATTERN.test(value)) {
    throw codedError(
      'release action input.expected_token_hash must be a lowercase SHA-256 hash',
      'invalid_release_request',
      400,
    );
  }
  return value;
}

function releaseExpectedAgentId(input: Record<string, unknown>): string | null {
  const value = input.expected_agent_id;
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw codedError(
      'release action input.expected_agent_id must be a non-empty immutable agent id',
      'invalid_release_request',
      400,
    );
  }
  return value;
}

function releaseGenerationStillCurrent(
  workspaceId: string,
  agentId: string,
  expectedTokenHash: string | null,
  expectedAgentId: string | null = null,
) {
  return sql`EXISTS (
    SELECT 1 FROM ${agents}
    WHERE ${agents.workspaceId} = ${workspaceId}
      AND ${agents.id} = ${agentId}
      ${expectedAgentId ? sql`AND ${agents.id} = ${expectedAgentId}` : sql``}
      ${expectedTokenHash ? sql`AND ${agents.tokenHash} = ${expectedTokenHash}` : sql``}
  )`;
}

function dispatchActionNameForInvocation(actionName: string, input: Record<string, unknown>): string {
  if (!isSpawnInvocation(actionName)) return actionName;
  const raw = input.capability ?? input.cli;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return actionName.startsWith('spawn:') ? actionName : 'spawn';
  }
  const value = raw.trim();
  return value.startsWith('spawn:') ? value : `spawn:${value}`;
}

function normalizeAttemptedNodeIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function nextRetryAfter(attempts: number): Date {
  const backoff = Math.min(ACTION_RETRY_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), 60_000);
  return new Date(Date.now() + backoff);
}

/**
 * Live `dispatched` fields (`dispatchedAt`, `retryAfterAt`). The timeout sweep
 * keys off `dispatchedAt`. A builtin spawn or agent-hosted claim writes them
 * before the frame; offline-queue drain writes them when a queued frame is
 * delivered.
 */
function dispatchedStateFields(opts: { retryAfterAt?: Date | null } = {}): {
  status: 'dispatched';
  dispatchedAt: Date;
  retryAfterAt: Date | null;
} {
  return {
    status: 'dispatched',
    dispatchedAt: new Date(),
    retryAfterAt: opts.retryAfterAt ?? null,
  };
}

function isActionVisibleToCaller(availableTo: string[] | null, callerName?: string): boolean {
  if (!availableTo || availableTo.length === 0) return true;
  return !!callerName && availableTo.includes(callerName);
}

function requireOneHandler(data: { handler_agent?: string; handler_node?: string }) {
  const hasAgent = !!data.handler_agent;
  const hasNode = !!data.handler_node;
  if (hasAgent === hasNode) {
    throw codedError('Exactly one of handler_agent or handler_node is required', 'invalid_action_handler', 400);
  }
}

function recordInput(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function publicAction(row: {
  id: string;
  name: string;
  description: string;
  handlerAgentName: string | null;
  handlerNodeName: string | null;
  handlerNodeId: string | null;
  inputSchema: Record<string, unknown> | null;
  outputSchema: Record<string, unknown> | null;
  availableTo: string[] | null;
  isActive: boolean;
  createdAt: Date;
}) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    handler_agent: row.handlerAgentName,
    handler_node: row.handlerNodeName,
    handler_node_id: row.handlerNodeId,
    input_schema: row.inputSchema ?? {},
    output_schema: row.outputSchema ?? {},
    available_to: row.availableTo ?? null,
    is_active: row.isActive,
    created_at: row.createdAt.toISOString(),
  };
}

/** Resolution priority when a name has several handlers: agent-hosted, then a
 * node action with a workspace-global alias, then a plain node-scoped action. */
function actionResolutionRank(row: Pick<ActionRow, 'handlerNodeId' | 'isGlobal'>): number {
  if (row.handlerNodeId === null) return 0;
  if (row.isGlobal) return 1;
  return 2;
}

/**
 * Resolve an action by name for invocation. The workspace-scoped invoke
 * (`POST /v1/actions/:name/invoke`) reaches only agent-hosted actions and node
 * actions that claimed a workspace-global alias — plain node-scoped actions are
 * node-addressed there. `includeNodeScoped` lifts that filter for callers that
 * bind to a name without a node (message triggers), so a trigger can fire a
 * fleet-provider action; the resolved node-scoped row is then dispatched
 * node-addressed by {@link invokeAction}. `(workspaceId, name)` is not unique
 * across nodes, so a stable id tiebreak keeps resolution deterministic.
 */
export async function fetchAction(
  db: Db,
  workspaceId: string,
  actionName: string,
  includeNodeScoped = false,
): Promise<ActionRow | null> {
  const rows = await db
    .select()
    .from(actions)
    .where(
      and(
        eq(actions.workspaceId, workspaceId),
        eq(actions.name, actionName),
        eq(actions.isActive, true),
        ...(includeNodeScoped ? [] : [or(isNull(actions.handlerNodeId), eq(actions.isGlobal, true))]),
      ),
    );
  return rows.sort(
    (a, b) =>
      actionResolutionRank(a) - actionResolutionRank(b) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )[0] ?? null;
}

/** Resolve a node-addressed action by its unique `(node, name)` key. */
async function fetchNodeAction(db: Db, workspaceId: string, nodeId: string, actionName: string): Promise<ActionRow | null> {
  const [action] = await db
    .select()
    .from(actions)
    .where(and(
      eq(actions.workspaceId, workspaceId),
      eq(actions.handlerNodeId, nodeId),
      eq(actions.name, actionName),
      eq(actions.isActive, true),
    ));
  return action ?? null;
}

export async function registerAction(
  db: Db,
  workspaceId: string,
  data: {
    name: string;
    description: string;
    handler_agent?: string;
    handler_node?: string;
    input_schema?: Record<string, unknown>;
    output_schema?: Record<string, unknown>;
    available_to?: string[];
  },
  options: {
    completionDeps?: InvocationCompletionDeps;
    callerAgent?: { id: string; name: string };
  } = {},
) {
  requireOneHandler(data);

  if (options.callerAgent && (data.handler_node || data.handler_agent !== options.callerAgent.name)) {
    throw codedError(
      `Agent "${options.callerAgent.name}" may only register actions it will handle itself`,
      'forbidden',
      403,
    );
  }

  let handlerAgentId: string | null = null;
  let handlerAgentName: string | null = null;
  let handlerNodeId: string | null = null;
  let handlerNodeName: string | null = null;

  if (data.handler_agent) {
    const [agent] = await db
      .select()
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.name, data.handler_agent)));

    if (!agent) {
      throw codedError(`Agent "${data.handler_agent}" not found`, 'agent_not_found', 404);
    }
    handlerAgentId = agent.id;
    handlerAgentName = agent.name;
  }

  if (data.handler_node) {
    const [node] = await db
      .select()
      .from(nodes)
      .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.name, data.handler_node)));

    if (!node) {
      throw codedError(`Node "${data.handler_node}" not found`, 'node_not_found', 404);
    }
    const nodeCapabilities = Array.isArray(node.capabilities)
      ? node.capabilities.map(capabilityName).filter((value): value is string => !!value)
      : [];
    if (!nodeCapabilities.includes(data.name)) {
      throw codedError(`Node "${data.handler_node}" does not provide ${data.name}`, 'capability_mismatch', 409);
    }
    handlerNodeId = node.id;
    handlerNodeName = node.name;
  }

  const id = `act_${generateId()}`;
  // Registration is an idempotent assertion (PUT semantics): re-registering an
  // existing name refreshes the handler pointer, schemas, and visibility so a
  // reconnecting publisher heals a stale handler instead of surfacing the
  // unique index as a 500. Provider-owned fields (handlerProvider, isGlobal,
  // queue) are deliberately not touched — they belong to node-control
  // registration (materializeProviderActions).
  const refresh = {
    description: data.description,
    handlerAgentId,
    inputSchema: data.input_schema ?? {},
    outputSchema: data.output_schema ?? {},
    availableTo: data.available_to ?? null,
    isActive: true,
  };
  let action: ActionRow;
  let stranded: InvocationRow[];
  try {
    // The read-upsert-strand sequence runs atomically so a concurrent invoke
    // cannot land between the handler move and the stranded-invocation snapshot
    // (it either targets the old handler and is swept, or the new handler and
    // is untouched).
    ({ action, stranded } = await runAtomic(db, async (tx) => {
      // Read the row the upsert may refresh so a handler move can be detected.
      // The agent branch conflicts on the agent-hosted partial index, the node
      // branch on the per-node index.
      if (options.callerAgent) {
        const existingRows = await tx
          .select({
            id: actions.id,
            handlerAgentId: actions.handlerAgentId,
            handlerNodeId: actions.handlerNodeId,
            handlerProvider: actions.handlerProvider,
            isGlobal: actions.isGlobal,
          })
          .from(actions)
          .where(and(eq(actions.workspaceId, workspaceId), eq(actions.name, data.name)));
        const ownsAgentAction = existingRows.some(
          (existing) =>
            existing.handlerNodeId === null
            && existing.handlerProvider === null
            && !existing.isGlobal
            && existing.handlerAgentId === options.callerAgent!.id,
        );
        if (!ownsAgentAction) {
          for (const existing of existingRows) {
            if (existing.isGlobal || existing.handlerNodeId !== null || existing.handlerProvider !== null) {
              throw codedError(
                `Agent "${options.callerAgent.name}" cannot overwrite global or provider-owned action "${data.name}"`,
                'forbidden',
                403,
              );
            }
          }
        }
      }
      const [previous] = await tx
        .select({ id: actions.id, handlerAgentId: actions.handlerAgentId })
        .from(actions)
        .where(and(
          eq(actions.workspaceId, workspaceId),
          eq(actions.name, data.name),
          handlerNodeId ? eq(actions.handlerNodeId, handlerNodeId) : isNull(actions.handlerNodeId),
        ));
      const [row] = await tx
        .insert(actions)
        .values({
          id,
          workspaceId,
          name: data.name,
          description: data.description,
          handlerAgentId,
          handlerNodeId,
          inputSchema: data.input_schema ?? {},
          outputSchema: data.output_schema ?? {},
          availableTo: data.available_to ?? null,
        })
        .onConflictDoUpdate(
          handlerNodeId
            ? { target: [actions.workspaceId, actions.handlerNodeId, actions.name], set: refresh }
            // Agent-hosted uniqueness is a partial index, so the conflict target
            // must carry its WHERE clause to match it.
            : { target: [actions.workspaceId, actions.name], targetWhere: isNull(actions.handlerNodeId), set: refresh },
        )
        .returning();
      // An agent-hosted action outranks a node's alias for the same name, and
      // a default provider claims the alias only while no agent hosts it.
      if (!handlerNodeId) {
        await tx
          .update(actions)
          .set({ isGlobal: false })
          .where(and(
            eq(actions.workspaceId, workspaceId),
            eq(actions.name, data.name),
            eq(actions.handlerProvider, DEFAULT_PROVIDER_NAME),
            eq(actions.isGlobal, true),
          ));
      }

      // A refresh that moves the handler to a DIFFERENT agent strands
      // invocations still waiting for provider acceptance. Once the previous
      // handler accepted an exact attempt, detach that invocation from the
      // mutable action row instead: its snapshotted route remains authorized
      // to complete and timeout recovery cannot retarget it to the replacement.
      let strandedRows: InvocationRow[] = [];
      if (previous && previous.handlerAgentId && previous.handlerAgentId !== handlerAgentId) {
        await tx
          .update(actionInvocations)
          .set({ actionId: null })
          .where(and(
            eq(actionInvocations.workspaceId, workspaceId),
            eq(actionInvocations.actionId, previous.id),
            eq(actionInvocations.invocationOrigin, 'registered_action'),
            isNotNull(actionInvocations.providerAcceptedAttempt),
            sql`${actionInvocations.providerAcceptedAttempt} = ${actionInvocations.dispatchAttempts}`,
            inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
          ));
        const strandedIds = await openInvocationIdsForActions(tx, workspaceId, [previous.id]);
        strandedRows = await failOpenInvocationRows(tx, workspaceId, strandedIds, 'handler_unavailable');
      }
      return { action: row, stranded: strandedRows };
    }));
  } catch (err) {
    // A residual uniqueness race must surface as a conflict, never as a 500
    // internal_error (which reads as a server outage and invites retries).
    if (err instanceof Error && /unique constraint failed/i.test(err.message)) {
      throw codedError(`Action "${data.name}" conflicts with an existing action`, 'action_name_conflict', 409);
    }
    throw err;
  }
  if (options.completionDeps) {
    await emitFailedInvocationEffects(options.completionDeps, workspaceId, stranded);
  }

  return {
    created: action.id === id,
    action: {
      id: action.id,
      name: action.name,
      description: action.description,
      handler_agent: handlerAgentName,
      handler_node: handlerNodeName,
      handler_node_id: handlerNodeId,
      input_schema: action.inputSchema,
      output_schema: action.outputSchema,
      available_to: action.availableTo ?? null,
      is_active: action.isActive,
      created_at: action.createdAt.toISOString(),
    },
  };
}

export async function listActions(db: Db, workspaceId: string, callerName?: string) {
  const rows = await db
    .select({
      id: actions.id,
      name: actions.name,
      description: actions.description,
      handlerAgentName: agents.name,
      handlerNodeName: nodes.name,
      handlerNodeId: actions.handlerNodeId,
      inputSchema: actions.inputSchema,
      outputSchema: actions.outputSchema,
      availableTo: actions.availableTo,
      isActive: actions.isActive,
      createdAt: actions.createdAt,
    })
    .from(actions)
    .leftJoin(agents, eq(actions.handlerAgentId, agents.id))
    .leftJoin(nodes, eq(actions.handlerNodeId, nodes.id))
    .where(eq(actions.workspaceId, workspaceId));

  return rows
    .filter((r) => isActionVisibleToCaller(r.availableTo ?? null, callerName))
    .map(publicAction);
}

export async function getAction(db: Db, workspaceId: string, name: string, callerName?: string) {
  const rows = await db
    .select({
      id: actions.id,
      name: actions.name,
      description: actions.description,
      handlerAgentName: agents.name,
      handlerNodeName: nodes.name,
      handlerNodeId: actions.handlerNodeId,
      isGlobal: actions.isGlobal,
      inputSchema: actions.inputSchema,
      outputSchema: actions.outputSchema,
      availableTo: actions.availableTo,
      isActive: actions.isActive,
      createdAt: actions.createdAt,
    })
    .from(actions)
    .leftJoin(agents, eq(actions.handlerAgentId, agents.id))
    .leftJoin(nodes, eq(actions.handlerNodeId, nodes.id))
    .where(and(eq(actions.workspaceId, workspaceId), eq(actions.name, name)));
  const row = rows.sort(
    (a, b) =>
      actionResolutionRank(a) - actionResolutionRank(b) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )[0];

  if (!row || !isActionVisibleToCaller(row.availableTo ?? null, callerName)) return null;
  return publicAction(row);
}

export async function deleteAction(
  db: Db,
  workspaceId: string,
  name: string,
  options: {
    completionDeps?: InvocationCompletionDeps;
    callerAgent?: { id: string; name: string };
  } = {},
) {
  // Fail open invocations WITH the delete in one atomic step: actionId is set
  // null on action delete, which would orphan them outside every
  // handler-resolution join (the TTL sweep included) so they retry forever and
  // the caller never hears back. Atomicity closes the window where an invoke
  // lands between the stranded snapshot and the delete. Rows a node provider
  // materialized belong to its advertised capabilities and are left to it.
  const hasInteractiveTransaction = typeof (db as Db & { withTransaction?: unknown }).withTransaction === 'function';
  const { deleted, stranded } = await runAtomic(db, async (tx) => {
    const rows = await tx
      .select({
        id: actions.id,
        handlerAgentId: actions.handlerAgentId,
        handlerNodeId: actions.handlerNodeId,
        handlerProvider: actions.handlerProvider,
        isGlobal: actions.isGlobal,
      })
      .from(actions)
      .where(and(eq(actions.workspaceId, workspaceId), eq(actions.name, name)));
    if (options.callerAgent) {
      if (rows.length === 0) return { deleted: false, stranded: [] };
      const ownAgentRow = rows.find(
        (row) =>
          row.handlerNodeId === null
          && row.handlerProvider === null
          && !row.isGlobal
          && row.handlerAgentId === options.callerAgent!.id,
      );
      const unauthorizedNonProvider = rows.some(
        (row) =>
          row.handlerProvider === null
          && (row.handlerNodeId !== null || row.isGlobal || row.handlerAgentId !== options.callerAgent!.id),
      );
      if (!ownAgentRow || unauthorizedNonProvider) {
        throw codedError(
          `Agent "${options.callerAgent.name}" cannot delete action "${name}"`,
          'forbidden',
          403,
        );
      }
    }
    const ids = rows.filter((row) => row.handlerProvider === null).map((row) => row.id);
    if (ids.length === 0 && rows.length > 0) {
      throw codedError(
        `Action "${name}" is provided by a node provider; it is removed when the provider stops advertising it`,
        'action_provider_owned',
        409,
      );
    }
    const strandedIds = await openInvocationIdsForActions(tx, workspaceId, ids);
    const strandedRows = await failOpenInvocationRows(tx, workspaceId, strandedIds, 'action_deleted');
    if (ids.length === 0) return { deleted: false, stranded: strandedRows };
    // The deletes (chunked under D1's bind cap) and the alias settlement a
    // deleted agent-hosted action calls for commit as one unit, so neither a
    // partial delete nor an unsettled alias can outlive a failure.
    const writes = (w: Db) => [
      ...chunkValues(ids).map((chunk) => w
        .delete(actions)
        .where(and(eq(actions.workspaceId, workspaceId), inArray(actions.id, chunk), isNull(actions.handlerProvider)))
        .returning({ id: actions.id })),
      claimOrphanedGlobalAliases(w, workspaceId),
    ];
    const results: unknown[] = [];
    if (hasInteractiveTransaction) {
      for (const write of writes(tx)) results.push(await write);
    } else {
      results.push(...await runAtomicWrites(tx, writes, { requireAtomic: true }));
    }
    const deletedRows = (results.slice(0, -1) as Array<Array<{ id: string }>>).flat();
    return { deleted: deletedRows.length > 0, stranded: strandedRows };
  });
  if (options.completionDeps) {
    await emitFailedInvocationEffects(options.completionDeps, workspaceId, stranded);
  }

  return deleted;
}

/**
 * Resolve the optional on-behalf-of identity a caller attached to an invoke.
 * A requester id must name an agent in the same workspace, and the recorded
 * requester_name is always that agent's current name: an optional
 * requester_name must equal it exactly, and requester_name without
 * requester_agent_id is rejected. The requester is a claim made by the
 * authenticated caller (any agent token may name any agent in its workspace),
 * so consumers must not treat it as authorization. Always returns explicit
 * nulls so idempotent replays compare it.
 */
export async function resolveInvocationRequester(
  db: Db,
  workspaceId: string,
  data: { requester_agent_id?: string; requester_name?: string },
): Promise<{ requester_agent_id: string | null; requester_name: string | null }> {
  if (data.requester_agent_id === undefined) {
    if (data.requester_name !== undefined) {
      throw codedError('requester_name requires requester_agent_id', 'invalid_request', 400);
    }
    return { requester_agent_id: null, requester_name: null };
  }
  const [requester] = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, data.requester_agent_id)));
  if (!requester) {
    throw codedError('requester_agent_id does not match an agent in this workspace', 'invalid_request', 400);
  }
  if (data.requester_name !== undefined && data.requester_name !== requester.name) {
    throw codedError('requester_name does not match the requester agent', 'invalid_request', 400);
  }
  return { requester_agent_id: requester.id, requester_name: requester.name };
}

async function createInvocation(
  db: Db,
  workspaceId: string,
  action: Pick<ActionRow, 'id' | 'name' | 'handlerAgentId' | 'handlerNodeId' | 'executionMode'> | null,
  data: {
    input?: Record<string, unknown>;
    caller_id?: string | null;
    caller_name?: string | null;
    requester_agent_id?: string | null;
    requester_name?: string | null;
    handler_agent_id?: string | null;
    handler_node_id?: string | null;
    action_name?: string;
    status?: string;
    invocation_id?: string;
  },
) {
  if (action?.executionMode === 'task' && !data.invocation_id) {
    throw codedError('Task actions require the idempotent action invoke route', 'task_idempotency_required', 400);
  }
  const invocationId = data.invocation_id ?? `inv_${generateId()}`;
  const expectedActionName = action?.name ?? data.action_name ?? 'spawn';
  const [created] = await db
    .insert(actionInvocations)
    .values({
      id: invocationId,
      workspaceId,
      actionId: action?.id ?? null,
      actionName: expectedActionName,
      invocationOrigin: action ? 'registered_action' : 'builtin',
      callerId: data.caller_id ?? null,
      callerName: data.caller_name ?? null,
      requesterAgentId: data.requester_agent_id ?? null,
      requesterName: data.requester_name ?? null,
      handlerAgentId: data.handler_agent_id ?? action?.handlerAgentId ?? null,
      handlerNodeId: data.handler_node_id ?? action?.handlerNodeId ?? null,
      input: data.input ?? {},
      taskState: action?.executionMode === 'task' ? createTaskState(data.input ?? {}) : null,
      status: data.status ?? 'pending',
    })
    .onConflictDoNothing()
    .returning();
  if (created) return { invocation: created, replayed: false };

  // Only a deterministic idempotency claim is expected to conflict. Its row
  // is the durable pre-dispatch claim: a concurrent request or later retry
  // observes the same invocation instead of sending another provider frame.
  if (!data.invocation_id) {
    throw new Error(`Action invocation id collision: ${invocationId}`);
  }
  const [existing] = await db
    .select()
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.id, invocationId),
    ));
  if (!existing) {
    throw codedError('Idempotency claim could not be read after conflict', 'idempotency_unavailable', 503);
  }
  assertInvocationClaimMatches(existing, expectedActionName, data);
  return { invocation: existing, replayed: true };
}

function assertInvocationClaimMatches(
  existing: InvocationRow,
  expectedActionName: string,
  data: { input?: Record<string, unknown>; caller_id?: string | null; requester_agent_id?: string | null },
): void {
  const existingInput = recordInput(existing.input);
  const incomingInput = recordInput(data.input);
  const exactPayload = canonicalJson(existingInput) === canonicalJson(incomingInput);
  const logicalReplay = !exactPayload
    && expectedActionName === 'spawn'
    && sameSpawnLogicalRequest(existingInput, incomingInput);
  const samePayload = existing.actionName === expectedActionName
    && existing.callerId === (data.caller_id ?? null)
    // Internal re-checks of the same row may omit the requester; every HTTP
    // invoke passes it explicitly (null when absent), so a reused key with a
    // different on-behalf-of identity is rejected like a different payload.
    // requester_name is derived from the id, so only the id is compared.
    && (data.requester_agent_id === undefined
      || (existing.requesterAgentId ?? null) === (data.requester_agent_id ?? null))
    && (exactPayload || logicalReplay);
  if (!samePayload) {
    throw codedError(
      'Idempotency-Key was reused with a different request payload',
      'idempotency_key_reused',
      409,
    );
  }
}

const SPAWN_LOGICAL_REQUEST_SCHEMA = 'relay.spawn.invoke.logical/1';
const SPAWN_REPLAY_RESUME_REQUEST_SCHEMA = 'relay.spawn.invoke.logical-replay-resume/1';
const SPAWN_REPLAY_RESUME_CAPABILITY = 'relay.spawn.replay-resume/1';
const SPAWN_LOGICAL_REQUEST_KEYS = [
  'schema', 'target_node_id', 'target_node', 'name', 'cli', 'task', 'directory', 'verify_ready',
] as const;
const SPAWN_MATERIALIZED_INPUT_KEYS = [
  'spawn_contract', 'target_node_id', 'target_node', 'name', 'cli', 'task', 'worker_cwd', 'verify_ready',
  'logical_request',
] as const;
const SPAWN_STORED_INPUT_KEYS = [
  ...SPAWN_MATERIALIZED_INPUT_KEYS, 'spawn_contract_applied',
] as const;
const SPAWN_REPLAY_RESUME_STORED_INPUT_KEYS = [
  ...SPAWN_STORED_INPUT_KEYS, 'spawn_replay_capability_applied',
] as const;

function isSupportedSpawnLogicalRequestSchema(value: unknown): value is string {
  return value === SPAWN_LOGICAL_REQUEST_SCHEMA
    || value === SPAWN_REPLAY_RESUME_REQUEST_SCHEMA;
}

function spawnLogicalRequest(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw codedError('spawn logical_request must be an object', 'invalid_spawn_request', 400);
  }
  const logical = value as Record<string, unknown>;
  if (canonicalJson(Object.keys(logical).sort()) !== canonicalJson([...SPAWN_LOGICAL_REQUEST_KEYS].sort())) {
    throw codedError('spawn logical_request has unknown or missing fields', 'invalid_spawn_request', 400);
  }
  if (!isSupportedSpawnLogicalRequestSchema(logical.schema)) {
    throw codedError('spawn logical_request schema is unsupported', 'invalid_spawn_request', 400);
  }
  for (const field of ['target_node_id', 'target_node', 'name', 'cli', 'task', 'directory'] as const) {
    if (typeof logical[field] !== 'string' || logical[field].trim().length === 0) {
      throw codedError(`spawn logical_request.${field} is required`, 'invalid_spawn_request', 400);
    }
  }
  if (typeof logical.verify_ready !== 'boolean') {
    throw codedError('spawn logical_request.verify_ready must be boolean', 'invalid_spawn_request', 400);
  }
  return logical;
}

function materializedSpawnLogicalRequest(
  input: Record<string, unknown>,
  stored: boolean,
): Record<string, unknown> | null {
  if (!isSupportedSpawnLogicalRequestSchema(input.spawn_contract)) return null;
  const logical = spawnLogicalRequest(input.logical_request);
  if (input.spawn_contract !== logical.schema) {
    throw codedError('spawn input.spawn_contract does not match logical_request', 'invalid_spawn_request', 400);
  }
  const replayResume = logical.schema === SPAWN_REPLAY_RESUME_REQUEST_SCHEMA;
  const expectedKeys = stored
    ? replayResume ? SPAWN_REPLAY_RESUME_STORED_INPUT_KEYS : SPAWN_STORED_INPUT_KEYS
    : SPAWN_MATERIALIZED_INPUT_KEYS;
  if (canonicalJson(Object.keys(input).sort()) !== canonicalJson([...expectedKeys].sort())) {
    throw codedError('fingerprinted spawn input has unknown or missing fields', 'invalid_spawn_request', 400);
  }
  if (stored && input.spawn_contract_applied !== logical.schema) {
    throw codedError('stored spawn contract was not applied', 'invalid_spawn_request', 400);
  }
  if (stored && replayResume
    && input.spawn_replay_capability_applied !== SPAWN_REPLAY_RESUME_CAPABILITY) {
    throw codedError('stored spawn replay capability was not applied', 'invalid_spawn_request', 400);
  }
  for (const field of ['target_node_id', 'target_node', 'name', 'cli', 'task', 'verify_ready'] as const) {
    if (input[field] !== logical[field]) {
      throw codedError(`spawn input.${field} does not match logical_request`, 'invalid_spawn_request', 400);
    }
  }
  if (typeof input.worker_cwd !== 'string' || input.worker_cwd.trim().length === 0) {
    throw codedError('spawn input.worker_cwd is required', 'invalid_spawn_request', 400);
  }
  return logical;
}

function rejectClientSpawnContractProof(input: Record<string, unknown>): void {
  if (Object.prototype.hasOwnProperty.call(input, 'spawn_contract_applied')) {
    throw codedError('spawn_contract_applied is server-owned', 'invalid_spawn_request', 400);
  }
  if (Object.prototype.hasOwnProperty.call(input, 'spawn_replay_capability_applied')) {
    throw codedError(
      'spawn_replay_capability_applied is server-owned',
      'invalid_spawn_request',
      400,
    );
  }
}

function prepareSpawnClaimInput(input: Record<string, unknown>): Record<string, unknown> {
  rejectClientSpawnContractProof(input);
  const logical = materializedSpawnLogicalRequest(input, false);
  if (!logical) return input;
  return {
    ...input,
    spawn_contract_applied: logical.schema,
    ...(logical.schema === SPAWN_REPLAY_RESUME_REQUEST_SCHEMA
      ? { spawn_replay_capability_applied: SPAWN_REPLAY_RESUME_CAPABILITY }
      : {}),
  };
}

function sameSpawnLogicalRequest(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): boolean {
  const existingLogical = materializedSpawnLogicalRequest(existing, true);
  const preparedIncoming = isSupportedSpawnLogicalRequestSchema(incoming.spawn_contract_applied)
    ? incoming
    : prepareSpawnClaimInput(incoming);
  const incomingLogical = materializedSpawnLogicalRequest(preparedIncoming, true);
  return existingLogical !== null
    && incomingLogical !== null
    && canonicalJson(existingLogical) === canonicalJson(incomingLogical);
}

function strictBuiltinSpawnContract(
  invocation: Pick<InvocationRow, 'invocationOrigin' | 'actionId' | 'input'>,
): Record<string, unknown> | null {
  if (invocation.invocationOrigin !== 'builtin' || invocation.actionId !== null) return null;
  return materializedSpawnLogicalRequest(recordInput(invocation.input), true);
}

function strictSpawnAppliedProof(
  invocation: Pick<InvocationRow, 'invocationOrigin' | 'actionId' | 'input'>,
): Record<string, string> | null {
  const logical = strictBuiltinSpawnContract(invocation);
  if (!logical) return null;
  const proof = { spawn_contract_applied: String(logical.schema) };
  return logical.schema === SPAWN_REPLAY_RESUME_REQUEST_SCHEMA
    ? { ...proof, spawn_replay_capability_applied: SPAWN_REPLAY_RESUME_CAPABILITY }
    : proof;
}

export function isStrictBuiltinSpawnInvocation(
  invocation: Pick<InvocationRow, 'invocationOrigin' | 'actionId' | 'input'>,
): boolean {
  return strictBuiltinSpawnContract(invocation) !== null;
}

async function refreshUnsentStrictSpawnWorkerCwd(
  db: Db,
  invocation: InvocationRow,
  incomingInput: Record<string, unknown>,
): Promise<InvocationRow> {
  if (!strictBuiltinSpawnContract(invocation)) return invocation;
  const workerCwd = incomingInput.worker_cwd;
  const storedInput = recordInput(invocation.input);
  if (typeof workerCwd !== 'string' || workerCwd === storedInput.worker_cwd) return invocation;

  const [refreshed] = await db
    .update(actionInvocations)
    .set({ input: { ...storedInput, worker_cwd: workerCwd } })
    .where(and(
      eq(actionInvocations.workspaceId, invocation.workspaceId),
      eq(actionInvocations.id, invocation.id),
      eq(actionInvocations.status, 'pending'),
      eq(actionInvocations.dispatchAttempts, 0),
      isNull(actionInvocations.dispatchedNodeId),
      isNull(actionInvocations.dispatchedAt),
    ))
    .returning();
  if (refreshed) return refreshed;

  const [current] = await db
    .select()
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.workspaceId, invocation.workspaceId),
      eq(actionInvocations.id, invocation.id),
    ));
  if (!current) {
    throw codedError('Spawn invocation is no longer available', 'idempotency_unavailable', 503);
  }
  assertInvocationClaimMatches(current, 'spawn', {
    input: incomingInput,
    caller_id: invocation.callerId,
    requester_agent_id: invocation.requesterAgentId,
  });
  return current;
}

async function idempotentInvocationId(
  workspaceId: string,
  callerId: string,
  actionName: string,
  key: string,
): Promise<string> {
  const digest = await sha256Hex(['action-invoke-v1', workspaceId, callerId, actionName, key].join('\0'));
  return `inv_idem_${digest}`;
}

/**
 * Poll a durable idempotency claim until the winning request's dispatch is
 * visible, for up to 500ms.
 *
 * Resolves as soon as the row leaves the pre-dispatch state: it returns the row
 * once `dispatchedNodeId` is set (or, with `acceptDispatchStarted`, once an
 * attempt has been recorded), returns a settled non-open row, and throws the
 * row's own failure for one that failed before dispatch.
 *
 * `onDeadline` picks what a still-open row does when the 500ms deadline passes:
 * `'throw'` (the default) raises a retryable 503 `idempotency_unavailable`,
 * which is what a replay observing someone else's claim wants; `'return'` hands
 * the still-open row back so a caller that owns the claim itself — the
 * post-send takeover re-read below — can classify it.
 *
 * @param options.acceptDispatchStarted - treat a recorded attempt as dispatch.
 * @param options.onDeadline - deadline behavior for a still-open row.
 * @returns the invocation row as last read.
 */
async function waitForInvocationReplayOutcome(
  db: Db,
  workspaceId: string,
  invocation: InvocationRow,
  options: { acceptDispatchStarted?: boolean; onDeadline?: 'throw' | 'return' } = {},
): Promise<InvocationRow> {
  let current = invocation;
  const deadline = Date.now() + 500;
  while (true) {
    // A guarded release can lose its generation CAS after provider dispatch.
    // Surface that durable terminal conflict before the generic dispatched-row
    // replay shortcut, otherwise the same idempotency key changes 409 into 201.
    if (
      isBuiltinReleaseInvocation(current)
      && current.status === 'failed'
      && (current.error === RELEASE_GENERATION_CONFLICT_CODE || current.error === RELEASE_IDENTITY_MISMATCH_CODE)
    ) {
      throw codedError(
        current.error === RELEASE_IDENTITY_MISMATCH_CODE
          ? 'Action invocation failed because the immutable agent identity changed'
          : 'Action invocation failed because the release generation changed',
        current.error,
        409,
      );
    }
    // Registered node actions only enter action_deleted before the provider
    // accepts the frame. Surface that durable result before the route snapshot
    // shortcut so the winning request and every replay return the same 503.
    if (current.status === 'failed' && current.error === 'action_deleted') {
      throw codedError(
        'Action invocation failed before provider dispatch completed',
        'action_deleted',
        503,
      );
    }
    if (
      current.dispatchedNodeId
      || (options.acceptDispatchStarted && current.dispatchAttempts > 0)
    ) {
      return current;
    }
    if (!OPEN_INVOCATION_STATUSES.some((status) => status === current.status)) {
      if (current.status === 'failed') {
        const errorCode = current.error ?? 'handler_unavailable';
        throw codedError(
          'Action invocation failed before provider dispatch completed',
          errorCode,
          isBuiltinReleaseInvocation(current) && errorCode === RELEASE_GENERATION_CONFLICT_CODE ? 409 : 503,
        );
      }
      return current;
    }
    if (Date.now() >= deadline) {
      // The winning request may have died after its durable claim but before
      // provider dispatch started or completed. Fail retryably without
      // releasing the key for another execution. Callers that own the claim
      // themselves (the post-send takeover re-read) opt out and classify the
      // still-open row instead.
      if (options.onDeadline === 'return') return current;
      throw codedError('Idempotent action dispatch is still pending', 'idempotency_unavailable', 503);
    }
    await waitForPendingInvocationRetry();
    const [updated] = await db
      .select()
      .from(actionInvocations)
      .where(and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, invocation.id),
      ));
    if (!updated) {
      throw codedError('Idempotency claim disappeared during dispatch', 'idempotency_unavailable', 503);
    }
    current = updated;
  }
}

/**
 * Resolve a losing durable claim from the immutable invocation snapshots.
 *
 * This is shared by the optimistic pre-read and every branch-local insert
 * conflict. The action row resolved by the losing request may have changed
 * scope or handler after the winning claim was created, so it is never a safe
 * source for replay classification.
 */
async function replayInvocationClaim(
  db: Db,
  workspaceId: string,
  invocation: InvocationRow,
): Promise<InvocationRow> {
  if (
    isSpawnInvocation(invocation.actionName)
    || isBuiltinReleaseInvocation(invocation)
    || (!!invocation.handlerNodeId && !invocation.handlerAgentId)
  ) {
    return waitForInvocationReplayOutcome(db, workspaceId, invocation);
  }
  if (invocation.handlerAgentId) {
    // A handler takeover can win after the durable claim insert but before the
    // winner revalidates the handler and starts provider dispatch. Do not
    // acknowledge that pre-send claim. Once the durable attempt marker exists,
    // preserve the accepted post-send replay contract even if a later takeover
    // terminally fails the row.
    return waitForInvocationReplayOutcome(
      db,
      workspaceId,
      invocation,
      { acceptDispatchStarted: true },
    );
  }
  return invocation;
}

function invocationAck(
  invocation: InvocationRow,
  {
    actionName = invocation.actionName,
    handlerAgentId = invocation.handlerAgentId,
    handlerNodeId = invocation.handlerNodeId,
  }: {
    actionName?: string;
    handlerAgentId?: string | null;
    handlerNodeId?: string | null;
  } = {},
) {
  const input = recordInput(invocation.input);
  const strictSpawnProof = strictSpawnAppliedProof(invocation);
  return {
    invocation_id: invocation.id,
    action_name: actionName,
    handler_agent_id: handlerAgentId,
    // The snapshot is the handler returned by the original 201. The mutable
    // dispatched node remains available separately for current lifecycle state.
    handler_node_id: handlerNodeId ?? invocation.dispatchedNodeId,
    dispatched_node_id: invocation.dispatchedNodeId,
    input,
    ...(strictSpawnProof ?? {}),
    status: invocation.status,
    ...requesterFields(invocation),
    created_at: invocation.createdAt.toISOString(),
  };
}

function markInvocationReplay<T extends object>(result: T): T {
  Object.defineProperty(result, REPLAYED_INVOCATION, { value: true });
  return result;
}

export function wasInvocationReplayed(result: object): boolean {
  return REPLAYED_INVOCATION in result;
}

/**
 * Liveness rule for the connection that hosts an agent handler, mirroring the
 * drain-time rule: the provider socket must be connected, and when a provider
 * row exists and is explicitly attached its heartbeat must say handlers are
 * live. A missing provider row (direct node, legacy single-socket broker)
 * keeps connection state as the available liveness signal.
 */
async function isHandlerConnectionLive(
  db: Db,
  registry: NodeConnectionRegistry,
  workspaceId: string,
  nodeId: string,
  providerName: string,
): Promise<boolean> {
  if (!registry.isProviderConnected(workspaceId, nodeId, providerName)) return false;
  const provider = await getProvider(db, workspaceId, nodeId, providerName);
  if (!provider) return true;
  const explicitlyAttached = registry.isProviderAttached?.(workspaceId, nodeId, providerName) ?? true;
  return !explicitlyAttached || await providerLive(db, workspaceId, nodeId, provider);
}

/** Is a node provider currently invokable — connection up AND heartbeat handlers_live. */
async function isNodeProviderLive(
  db: Db,
  registry: NodeConnectionRegistry,
  workspaceId: string,
  nodeId: string,
  providerName: string,
): Promise<boolean> {
  if (!registry.isProviderConnected(workspaceId, nodeId, providerName)) return false;
  const provider = await getProvider(db, workspaceId, nodeId, providerName);
  return !!provider && await providerLive(db, workspaceId, nodeId, provider);
}

async function failInvocationForUnavailableProvider(
  db: Db,
  workspaceId: string,
  invocationId: string,
  expectedNodeLivenessRevision?: number,
): Promise<void> {
  await db
    .update(actionInvocations)
    .set({ status: 'failed', error: 'handler_unavailable', completedAt: new Date(), spawnReservedAt: null })
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.id, invocationId),
      inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      ...(expectedNodeLivenessRevision !== undefined
        ? [eq(actionInvocations.nodeLivenessRevision, expectedNodeLivenessRevision)]
        : []),
    ));
}

/**
 * Terminally fail one invocation ONLY while it is still open AND was never
 * dispatched — no recorded attempt and no dispatched node. The predicates make
 * the failure atomic against a concurrent dispatcher (`drainNodeInvocations`
 * on a handler reconnect): once that dispatcher's attempt lands, this update
 * matches nothing and the live dispatch is left alone. Sets the same columns as
 * {@link failInvocationForUnavailableProvider}; no spawn reservation can be
 * held by a row with no dispatched node, so there is no capacity to release.
 *
 * @returns true when this call is the one that failed the row.
 */
async function failNeverDispatchedInvocation(
  db: Db,
  workspaceId: string,
  invocationId: string,
  error: string,
): Promise<boolean> {
  const [strictHeld] = await db
    .select({
      nodeId: actionInvocations.handlerNodeId,
      placementToken: actionInvocations.spawnPlacementToken,
      reservedAt: actionInvocations.spawnReservedAt,
    })
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.id, invocationId),
      eq(actionInvocations.status, 'pending'),
      eq(actionInvocations.dispatchAttempts, 0),
      isNull(actionInvocations.dispatchedNodeId),
      isNotNull(actionInvocations.spawnPlacementToken),
      isNotNull(actionInvocations.spawnReservedAt),
      isNotNull(actionInvocations.handlerNodeId),
    ));
  if (strictHeld?.nodeId && strictHeld.placementToken && strictHeld.reservedAt) {
    const heldNodeId = strictHeld.nodeId;
    const exactClaim = sql`${actionInvocations.status} = 'pending'
      AND ${actionInvocations.dispatchAttempts} = 0
      AND ${actionInvocations.dispatchedNodeId} IS NULL
      AND ${actionInvocations.handlerNodeId} = ${strictHeld.nodeId}
      AND ${actionInvocations.spawnPlacementToken} = ${strictHeld.placementToken}
      AND ${eq(actionInvocations.spawnReservedAt, strictHeld.reservedAt)}`;
    try {
      const [failedResult] = await runAtomicWrites(db, (writeDb) => [
        writeDb
          .update(actionInvocations)
          .set({
            status: sql`CASE WHEN ${exactClaim} THEN 'failed' ELSE NULL END`,
            error,
            completedAt: new Date(),
            spawnReservedAt: null,
            spawnPlacementToken: null,
            handlerUnreachableSince: null,
          })
          .where(and(
            eq(actionInvocations.workspaceId, workspaceId),
            eq(actionInvocations.id, invocationId),
          ))
          .returning({ id: actionInvocations.id }),
        writeDb
          .update(nodes)
          .set({
            reservedAgents: sql`CASE WHEN COALESCE(${nodes.reservedAgents}, 0) > 0
              THEN ${nodes.reservedAgents} - 1 ELSE 0 END`,
          })
          .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, heldNodeId))),
      ], { requireAtomic: true });
      return (failedResult as Array<{ id: string }>).length > 0;
    } catch (failure) {
      if (databaseConstraintKind(failure) === 'spawn_claim_changed') return false;
      throw failure;
    }
  }
  const failed = await db
    .update(actionInvocations)
    .set({
      status: 'failed',
      error,
      completedAt: new Date(),
      spawnReservedAt: null,
      spawnPlacementToken: null,
      handlerUnreachableSince: null,
    })
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.id, invocationId),
      inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      eq(actionInvocations.dispatchAttempts, 0),
      isNull(actionInvocations.dispatchedNodeId),
      isNull(actionInvocations.spawnReservedAt),
    ))
    .returning({ id: actionInvocations.id });
  return failed.length > 0;
}

/**
 * Terminally fail the given open invocations (no completion emission — call
 * {@link emitFailedInvocationEffects} with the returned rows after the
 * enclosing transaction commits). A spawn invocation holding a native node
 * reservation releases that capacity, mirroring `completeNodeInvocation`.
 */
async function failOpenInvocationRows(
  db: Db,
  workspaceId: string,
  invocationIds: string[],
  error: string,
  expectedNodeLivenessRevision?: number,
): Promise<InvocationRow[]> {
  if (invocationIds.length === 0) return [];
  // Capture reservation state before the update clears spawnReservedAt.
  const held = await db
    .select({
      id: actionInvocations.id,
      actionName: actionInvocations.actionName,
      dispatchedNodeId: actionInvocations.dispatchedNodeId,
      spawnReservedAt: actionInvocations.spawnReservedAt,
    })
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      inArray(actionInvocations.id, invocationIds),
      inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      ...(expectedNodeLivenessRevision !== undefined
        ? [eq(actionInvocations.nodeLivenessRevision, expectedNodeLivenessRevision)]
        : []),
    ));
  const failed = await db
    .update(actionInvocations)
    .set({ status: 'failed', error, completedAt: new Date(), spawnReservedAt: null })
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      inArray(actionInvocations.id, invocationIds),
      inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      ...(expectedNodeLivenessRevision !== undefined
        ? [eq(actionInvocations.nodeLivenessRevision, expectedNodeLivenessRevision)]
        : []),
    ))
    .returning();
  const failedIds = new Set(failed.map((row) => row.id));
  for (const row of held) {
    if (failedIds.has(row.id) && isSpawnInvocation(row.actionName) && row.dispatchedNodeId && row.spawnReservedAt) {
      await releaseNodeCapacity(db, workspaceId, row.dispatchedNodeId);
    }
  }
  return failed;
}

/** Emit `action.failed` to each failed invocation's caller. Best-effort per row. */
export async function emitFailedInvocationEffects(
  completionDeps: InvocationCompletionDeps,
  workspaceId: string,
  failed: InvocationRow[],
): Promise<void> {
  for (const invocation of failed) {
    try {
      await emitInvocationCompletionEffects(completionDeps, workspaceId, {
        invocation_id: invocation.id,
        action_name: invocation.actionName,
        caller_id: invocation.callerId,
        status: 'failed',
        output: invocation.output,
        error: invocation.error,
      });
    } catch {
      // Notification is best-effort; the invocation is already terminally failed.
    }
  }
}

/**
 * Terminally fail the given open invocations, emitting `action.failed` to each
 * caller when completion deps are provided. Used when an invocation can no
 * longer reach a handler that will answer: the handler pointer moved to a
 * different agent (re-register takeover), the action was deleted, or the
 * handler connection stayed unreachable past the TTL.
 */
async function failOpenInvocations(
  db: Db,
  workspaceId: string,
  invocationIds: string[],
  error: string,
  completionDeps?: InvocationCompletionDeps,
): Promise<InvocationRow[]> {
  const failed = await failOpenInvocationRows(db, workspaceId, invocationIds, error);
  if (completionDeps) await emitFailedInvocationEffects(completionDeps, workspaceId, failed);
  return failed;
}

/** Ids of open invocations pointing at any of the given action rows. */
async function openInvocationIdsForActions(db: Db, workspaceId: string, actionIds: string[]): Promise<string[]> {
  const rows = await queryInChunks(actionIds, (ids) => db
    .select({ id: actionInvocations.id })
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      inArray(actionInvocations.actionId, ids),
      inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      or(
        isNull(actionInvocations.providerAcceptedAttempt),
        sql`${actionInvocations.providerAcceptedAttempt} <> ${actionInvocations.dispatchAttempts}`,
      ),
    )));
  return rows.map((row) => row.id);
}

/**
 * Dispatch an invoke to a specific provider on a node. When the provider is
 * offline the invoke fails fast (the invocation is failed) unless it opted into
 * the per-provider offline queue. Retry placement can request a non-terminal
 * unavailable result so it can try another node before failing the invocation.
 */
async function dispatchNodeProviderInvocation(args: {
  db: Db;
  registry: NodeConnectionRegistry;
  workspaceId: string;
  invocationId: string;
  nodeId: string;
  providerName: string;
  action: string;
  input: Record<string, unknown>;
  agent?: { id: string; name: string } | null;
  queue: boolean;
  /** Durable registered-action identity; null is reserved for built-in protocols. */
  actionId: string | null;
  /** Original invocation identity; retry placement must never replace it by name. */
  expectedActionId?: string | null;
  /** Immutable provenance; unlike actionId, this survives action-row pruning. */
  invocationOrigin: InvocationRow['invocationOrigin'];
  reservationHeld?: boolean;
  expectedNodeLivenessRevision?: number;
  /**
   * Claim tokens from the retry that selected this row. A later read would
   * observe the winner's generation and send a second frame.
   */
  claimStatus?: InvocationClaimStatus;
  observedRetryAfterAt?: Date | null;
  observedDispatchAttempts?: number;
  observedDispatchedNodeId?: string | null;
}, options: {
  failIfUnavailable?: boolean;
} = {}): Promise<{
  accepted: boolean;
  pending: boolean;
  providerUnavailable?: boolean;
  settled?: InvocationRow;
}> {
  const live = await isNodeProviderLive(args.db, args.registry, args.workspaceId, args.nodeId, args.providerName);
  if (!live) {
    if (!args.queue) {
      // Release any capacity reserved for this fail-fast spawn so the node's
      // reserved-agent count doesn't stay inflated.
      if (args.reservationHeld) {
        await releaseNodeCapacity(args.db, args.workspaceId, args.nodeId);
      }
      if (options.failIfUnavailable === false) {
        return { accepted: false, pending: false, providerUnavailable: true };
      }
      await failInvocationForUnavailableProvider(
        args.db,
        args.workspaceId,
        args.invocationId,
        args.expectedNodeLivenessRevision,
      );
      throw codedError(`Provider "${args.providerName}" is offline for action "${args.action}"`, 'handler_unavailable', 503);
    }
    // The DB is the authoritative offline queue. Do not call sendToProvider
    // here: a connected provider whose heartbeat says handlers_live=false still
    // has a socket, and sendToProvider would deliver the frame immediately.
    const expectedActionId = args.invocationOrigin === 'registered_action'
      ? (args.expectedActionId ?? args.actionId)
      : null;
    const accepted = await dispatchNodeAttempt(
      args.db,
      args.workspaceId,
      args.invocationId,
      args.nodeId,
      {
        providerName: args.providerName,
        pending: true,
        reservationHeld: args.reservationHeld,
        expectedAction: expectedActionId
          ? { id: expectedActionId, name: args.action }
          : undefined,
        targetActionId: args.actionId ?? undefined,
        expectedNodeLivenessRevision: args.expectedNodeLivenessRevision,
      },
    );
    if (!accepted && args.invocationOrigin === 'registered_action') {
      const settled = await settleDeletedRegisteredAction(
        args.db,
        args.workspaceId,
        args.invocationId,
        args.expectedNodeLivenessRevision,
      );
      return { accepted: false, pending: false, settled };
    }
    return { accepted, pending: true };
  }
  // A retry passes the generation it selected. Re-reading here would adopt a
  // claim that won while this retry was placing, and both would send. Callers
  // without a snapshot still read the row so a dispatched spawn does not fall
  // back to the fresh-row defaults.
  const suppliedClaim = args.claimStatus
    ? {
      claimStatus: args.claimStatus,
      observedRetryAfterAt: args.observedRetryAfterAt ?? null,
      observedDispatchAttempts: args.observedDispatchAttempts ?? 0,
      observedDispatchedNodeId: args.observedDispatchedNodeId ?? null,
    }
    : null;
  const [claimRow] = suppliedClaim
    ? []
    : await args.db
      .select({
        status: actionInvocations.status,
        retryAfterAt: actionInvocations.retryAfterAt,
        dispatchAttempts: actionInvocations.dispatchAttempts,
        dispatchedNodeId: actionInvocations.dispatchedNodeId,
      })
      .from(actionInvocations)
      .where(and(
        eq(actionInvocations.workspaceId, args.workspaceId),
        eq(actionInvocations.id, args.invocationId),
      ));
  return dispatchNodeInvocation({
    ...args,
    ...(suppliedClaim ?? (claimRow ? observedInvocationClaim(claimRow) : {})),
  });
}

async function dispatchRelease(args: {
  db: Db;
  registry?: NodeConnectionRegistry;
  completionDeps?: InvocationCompletionDeps;
  workspaceId: string;
  invocationId?: string;
  idempotencyKey?: string;
  idempotencyActorId?: string;
  data: {
    input?: Record<string, unknown>;
    caller_id?: string;
    caller_name?: string;
    requester_agent_id?: string | null;
    requester_name?: string | null;
  };
}) {
  const input = recordInput(args.data.input);
  const name = typeof input.name === 'string' ? input.name : null;
  if (!name) {
    throw codedError('release action input.name is required', 'invalid_release_request', 400);
  }
  const expectedTokenHash = releaseExpectedTokenHash(input);
  const expectedAgentId = releaseExpectedAgentId(input);

  // Claim the operation before resolving the mutable name. A completed exact
  // release tombstones/renames the row, so a lost-response replay must find
  // this immutable invocation before it looks up the name again.
  const exactClaim = expectedAgentId ? await createInvocation(args.db, args.workspaceId, null, {
    input,
    caller_id: args.data.caller_id,
    caller_name: args.data.caller_name,
    requester_agent_id: args.data.requester_agent_id,
    requester_name: args.data.requester_name,
    action_name: 'release',
    invocation_id: args.invocationId ?? (args.idempotencyKey && (args.idempotencyActorId ?? args.data.caller_id)
      ? await idempotentInvocationId(args.workspaceId, args.idempotencyActorId ?? args.data.caller_id!, 'release', args.idempotencyKey)
      : undefined),
  }) : null;
  if (exactClaim?.replayed) {
    const { invocation } = exactClaim;
    const settled = await waitForInvocationReplayOutcome(args.db, args.workspaceId, invocation);
    return markInvocationReplay(invocationAck(settled, { actionName: 'release' }));
  }

  const failExactClaim = async (error: string) => {
    if (!exactClaim) return;
    await args.db
      .update(actionInvocations)
      .set({ status: 'failed', error, completedAt: new Date() })
      .where(and(
        eq(actionInvocations.workspaceId, args.workspaceId),
        eq(actionInvocations.id, exactClaim.invocation.id),
        inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      ));
  };
  const absent = () => expectedAgentId
    ? codedError(`Agent "${name}" with expected identity is absent`, RELEASE_IDENTITY_MISMATCH_CODE, 409)
    : codedError(`Agent "${name}" not found`, 'agent_not_found', 404);

  // Resolve by name first, then the messaging policy, then the identity and
  // generation guards: a caller who may not message the agent gets exactly
  // what a missing name gets on this route, whatever id or token hash it
  // expected, so neither guard can tell it the agent exists.
  const [named] = await args.db
    .select()
    .from(agents)
    .where(and(eq(agents.workspaceId, args.workspaceId), eq(agents.name, name)));
  // Messaging policy: releasing another person's agent needs the same right
  // as messaging it. A workspace-key or node caller has no caller agent and
  // is not gated.
  if (named && args.data.caller_id && args.data.caller_id !== named.id) {
    try {
      await assertMayMessage(args.db, args.workspaceId, args.data.caller_id, named.id, {
        surface: 'action.release',
        recipientName: name,
        notFound: absent,
      });
    } catch (error) {
      await failExactClaim(expectedAgentId ? RELEASE_IDENTITY_MISMATCH_CODE : 'agent_not_found');
      throw error;
    }
  }
  const agent = named
    && (!expectedAgentId || named.id === expectedAgentId)
    && (!expectedTokenHash || named.tokenHash === expectedTokenHash)
    ? named
    : undefined;
  if (!agent) {
    if (expectedAgentId) {
      await failExactClaim(RELEASE_IDENTITY_MISMATCH_CODE);
      if (named) {
        throw codedError(
          `Agent "${name}" no longer matches the expected immutable identity`,
          RELEASE_IDENTITY_MISMATCH_CODE,
          409,
        );
      }
      throw absent();
    }
    if (expectedTokenHash && named) {
      throw codedError(
        `Agent "${name}" no longer matches the expected token generation`,
        RELEASE_GENERATION_CONFLICT_CODE,
        409,
      );
    }
    throw absent();
  }
  // Legacy requests retain their prior behavior: invalid names/generation
  // guards fail before creating an invocation. Exact requests have already
  // claimed so their post-release replay survives the tombstone rename.
  const { invocation, replayed } = exactClaim ?? await createInvocation(args.db, args.workspaceId, null, {
    input,
    caller_id: args.data.caller_id,
    caller_name: args.data.caller_name,
    requester_agent_id: args.data.requester_agent_id,
    requester_name: args.data.requester_name,
    action_name: 'release',
    invocation_id: args.invocationId ?? (args.idempotencyKey && (args.idempotencyActorId ?? args.data.caller_id)
      ? await idempotentInvocationId(args.workspaceId, args.idempotencyActorId ?? args.data.caller_id!, 'release', args.idempotencyKey)
      : undefined),
  });
  if (replayed) {
    const settled = await waitForInvocationReplayOutcome(args.db, args.workspaceId, invocation);
    return markInvocationReplay(invocationAck(settled, { actionName: 'release' }));
  }
  const completeLocally = async () => {
    const completedAt = new Date();
    const exitNodeId = nodeId ?? agent.locationNodeId;
    // Keyed on the agent id, not on the clock: the id is already unique per
    // workspace, so the tombstone can never collide with an existing row (a
    // second release of the same row is idempotent). A timestamped name would
    // reintroduce a unique-constraint abort into the very path this is fixing.
    // The release time is preserved in `metadata.release.releasedAt`.
    const releasedName = releasedAgentName(agent.name, agent.id);
    const releasedTokenHash = await sha256Hex(`released:${agent.id}:${randomHex(16)}`);
    const invocationCompleted = sql`EXISTS (
      SELECT 1 FROM ${actionInvocations}
      WHERE ${actionInvocations.workspaceId} = ${args.workspaceId}
        AND ${actionInvocations.id} = ${invocation.id}
        AND ${actionInvocations.status} = 'completed'
    )`;
    const generationStillCurrent = releaseGenerationStillCurrent(
      args.workspaceId,
      agent.id,
      expectedTokenHash,
      expectedAgentId,
    );
    const atomicExitNodeId = sql<string | null>`COALESCE(
      (
        SELECT ${agentNodeBindings.nodeId}
        FROM ${agentNodeBindings}
        WHERE ${agentNodeBindings.workspaceId} = ${args.workspaceId}
          AND ${agentNodeBindings.agentId} = ${agent.id}
          AND ${agentNodeBindings.status} = 'active'
        ORDER BY
          CASE
            WHEN ${agentNodeBindings.nodeId} = (
              SELECT ${agents.locationNodeId}
              FROM ${agents}
              WHERE ${agents.workspaceId} = ${args.workspaceId}
                AND ${agents.id} = ${agent.id}
            ) THEN 0
            WHEN ${agentNodeBindings.nodeId} = ${`node_direct_${agent.id}`} THEN 1
            ELSE 2
          END,
          ${agentNodeBindings.priority} DESC,
          ${agentNodeBindings.nodeId}
        LIMIT 1
      ),
      (
        SELECT ${agents.locationNodeId}
        FROM ${agents}
        WHERE ${agents.workspaceId} = ${args.workspaceId}
          AND ${agents.id} = ${agent.id}
      ),
      ${exitNodeId}
    )`;

    let deviceDeleteIndex = -1;
    const results = await runAtomicWrites(args.db, (writeDb) => {
      const writes: AtomicWrite[] = [];

      // If the optional generation lease no longer matches, settle the
      // invocation as a durable conflict in the same atomic unit in which all
      // lifecycle mutations are conditioned to no-op.
      writes.push(writeDb
        .update(actionInvocations)
        .set({
          status: 'failed',
          error: expectedAgentId ? RELEASE_IDENTITY_MISMATCH_CODE : RELEASE_GENERATION_CONFLICT_CODE,
          completedAt,
        })
        .where(and(
          eq(actionInvocations.workspaceId, args.workspaceId),
          eq(actionInvocations.id, invocation.id),
          inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
          expectedTokenHash || expectedAgentId ? sql`NOT (${generationStillCurrent})` : sqlx.bool(writeDb, false),
        ))
        .returning({ id: actionInvocations.id }));

      // Win completion and snapshot the current binding before deactivating
      // it. The returned node drives the response and agent.exited event, so a
      // concurrent rebind cannot leave either pointing at the stale host read
      // before this atomic unit began.
      writes.push(writeDb
        .update(actionInvocations)
        .set({
          status: 'completed',
          handlerNodeId: atomicExitNodeId,
          output: {
            released: true,
            // The roster row is retained as a tombstone so the agent's history
            // keeps its author; the name is what the caller gets back.
            deleted: false,
            reaped_locally: true,
            released_name: releasedName,
          },
          completedAt,
        })
        .where(and(
          eq(actionInvocations.workspaceId, args.workspaceId),
          eq(actionInvocations.id, invocation.id),
          inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
          generationStillCurrent,
        ))
        .returning({ id: actionInvocations.id, handlerNodeId: actionInvocations.handlerNodeId }));

      // Resolve every active binding in this atomic unit instead of from a
      // pre-transaction snapshot. A concurrent rebind therefore decrements
      // exactly the node or nodes that are deactivated below.
      writes.push(writeDb
        .update(nodes)
        .set({
          activeAgents: sql`CASE WHEN ${nodes.activeAgents} > 0 THEN ${nodes.activeAgents} - 1 ELSE 0 END`,
        })
        .where(and(
          eq(nodes.workspaceId, args.workspaceId),
          invocationCompleted,
          generationStillCurrent,
          sql`EXISTS (
            SELECT 1 FROM ${agentNodeBindings}
            WHERE ${agentNodeBindings.workspaceId} = ${args.workspaceId}
              AND ${agentNodeBindings.agentId} = ${agent.id}
              AND ${agentNodeBindings.nodeId} = ${nodes.id}
              AND ${agentNodeBindings.status} = 'active'
          )`,
        )));

      writes.push(writeDb
        .update(agentNodeBindings)
        .set({ status: 'inactive', updatedAt: completedAt })
        .where(and(
          eq(agentNodeBindings.workspaceId, args.workspaceId),
          eq(agentNodeBindings.agentId, agent.id),
          eq(agentNodeBindings.status, 'active'),
          invocationCompleted,
          generationStillCurrent,
        )));
      // `channel_members` and `dm_participants` cascade on DELETE; the
      // tombstone's UPDATE does not fire that cascade, so drop the memberships
      // in the SAME atomic unit or the released agent stays a delivery target.
      writes.push(writeDb
        .delete(channelMembers)
        .where(and(
          eq(channelMembers.agentId, agent.id),
          invocationCompleted,
          generationStillCurrent,
        )));
      writes.push(writeDb
        .delete(dmParticipants)
        .where(and(
          eq(dmParticipants.agentId, agent.id),
          invocationCompleted,
          generationStillCurrent,
        )));
      writes.push(buildDeadLetterReleasedAgentDeliveriesWrite(
        writeDb,
        args.workspaceId,
        agent.id,
        completedAt,
        and(invocationCompleted, generationStillCurrent),
      ));
      writes.push(writeDb
        .delete(nodes)
        .where(and(
          eq(nodes.workspaceId, args.workspaceId),
          eq(nodes.id, `node_direct_${agent.id}`),
          invocationCompleted,
          generationStillCurrent,
        )));
      // A tombstone keeps the agent row so the FK cascade never fires: drop
      // any per-device tokens in the same atomic unit.
      deviceDeleteIndex = writes.length;
      writes.push(writeDb
        .delete(agentDeviceTokens)
        .where(and(
          eq(agentDeviceTokens.workspaceId, args.workspaceId),
          eq(agentDeviceTokens.agentId, agent.id),
          invocationCompleted,
          generationStillCurrent,
        ))
        .returning({ tokenHash: agentDeviceTokens.tokenHash }));

      // Tombstone after the invocation has won its completion CAS. The whole
      // batch/transaction rolls back together, while this ordering lets the
      // success predicate inspect the still-current token hash before we rotate
      // it to an unusable released credential.
      writes.push(writeDb
        .update(agents)
        .set({
          name: releasedName,
          canonicalName: null,
          handle: `@${releasedName}`,
          status: RELEASED_AGENT_STATUS,
          tokenHash: releasedTokenHash,
          previousTokenHash: null,
          previousTokenExpiresAt: null,
          metadata: sqlx.jsonMerge(writeDb, sql`COALESCE(${agents.metadata}, '{}')`, sql`${JSON.stringify({
            release: {
              reason: typeof input.reason === 'string' ? input.reason : null,
              released_at: completedAt.toISOString(),
              previous_name: agent.name,
            },
          })}`),
        })
        .where(and(
          eq(agents.workspaceId, args.workspaceId),
          eq(agents.id, agent.id),
          ...(expectedTokenHash ? [eq(agents.tokenHash, expectedTokenHash)] : []),
          invocationCompleted,
        )));

      return writes;
    }, { requireAtomic: true });
    const generationConflict = results[0] as Array<{ id: string }>;
    const completed = results[1] as Array<{ id: string; handlerNodeId: string | null }>;
    const completedExitNodeId = completed[0]?.handlerNodeId ?? null;

    if ((expectedTokenHash || expectedAgentId) && (generationConflict.length > 0 || completed.length === 0)) {
      throw codedError(
        expectedAgentId
          ? `Agent "${name}" no longer matches the expected immutable identity`
          : `Agent "${name}" no longer matches the expected token generation`,
        expectedAgentId ? RELEASE_IDENTITY_MISMATCH_CODE : RELEASE_GENERATION_CONFLICT_CODE,
        409,
      );
    }

    // External completion effects belong after the durable atomic unit: an
    // aborted local reap must never publish agent.exited.
    if (completed.length > 0) {
      const deletedDeviceHashes = deviceDeleteIndex >= 0
        ? (results[deviceDeleteIndex] as Array<{ tokenHash: string }>).map((row) => row.tokenHash)
        : [];
      if (deletedDeviceHashes.length > 0) forgetDeviceLiveness(deletedDeviceHashes);
      if (args.registry) {
        // The direct node row is gone, whichever token opened its sockets.
        await disconnectFencedNode(args.registry, args.workspaceId, `node_direct_${agent.id}`);
      }
      await invalidateDirectPresence(args.db, args.workspaceId, [agent.id]);
    }
    if (completed.length > 0 && args.completionDeps && completedExitNodeId) {
      await emitAgentExitedEffects(args.completionDeps, args.workspaceId, {
        agentId: agent.id,
        agentName: agent.name,
        nodeId: completedExitNodeId,
        invocationId: fleetInvocationId(agent.metadata),
        reason: 'released',
      });
    }
    return {
      invocation_id: invocation.id,
      action_name: 'release',
      handler_agent_id: null,
      handler_node_id: completedExitNodeId,
      dispatched_node_id: null,
      input,
      status: 'completed',
      ...requesterFields(invocation),
      created_at: invocation.createdAt.toISOString(),
    };
  };
  const failClosed = async (): Promise<never> => {
    const completedAt = new Date();
    if (expectedTokenHash || expectedAgentId) {
      const generationStillCurrent = releaseGenerationStillCurrent(
        args.workspaceId,
        agent.id,
        expectedTokenHash,
        expectedAgentId,
      );
      const results = await runAtomicWrites(args.db, (writeDb) => [
        writeDb
          .update(actionInvocations)
          .set({
            status: 'failed',
            error: expectedAgentId ? RELEASE_IDENTITY_MISMATCH_CODE : RELEASE_GENERATION_CONFLICT_CODE,
            completedAt,
          })
          .where(and(
            eq(actionInvocations.workspaceId, args.workspaceId),
            eq(actionInvocations.id, invocation.id),
            inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
            sql`NOT (${generationStillCurrent})`,
          ))
          .returning({ id: actionInvocations.id }),
        writeDb
          .update(actionInvocations)
          .set({ status: 'failed', error: 'agent_host_unavailable', completedAt })
          .where(and(
            eq(actionInvocations.workspaceId, args.workspaceId),
            eq(actionInvocations.id, invocation.id),
            inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
            generationStillCurrent,
          ))
          .returning({ id: actionInvocations.id }),
      ], { requireAtomic: true });
      const generationConflict = results[0] as Array<{ id: string }>;
      if (generationConflict.length > 0) {
        throw codedError(
          expectedAgentId
            ? `Agent "${name}" no longer matches the expected immutable identity`
            : `Agent "${name}" no longer matches the expected token generation`,
          expectedAgentId ? RELEASE_IDENTITY_MISMATCH_CODE : RELEASE_GENERATION_CONFLICT_CODE,
          409,
        );
      }
    } else {
      await args.db
        .update(actionInvocations)
        .set({ status: 'failed', error: 'agent_host_unavailable', completedAt })
        .where(and(
          eq(actionInvocations.workspaceId, args.workspaceId),
          eq(actionInvocations.id, invocation.id),
          inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
        ));
    }
    throw codedError(
      `Agent "${name}" has no live host node; cannot dispatch release`,
      'agent_host_unavailable',
      503,
    );
  };

  const registry = args.registry;
  const activeBindings = await args.db
    .select({ nodeId: agentNodeBindings.nodeId })
    .from(agentNodeBindings)
    .where(and(
      eq(agentNodeBindings.workspaceId, args.workspaceId),
      eq(agentNodeBindings.agentId, agent.id),
      eq(agentNodeBindings.status, 'active'),
    ));
  const implicitDirectNodeId = `node_direct_${agent.id}`;
  const nodeId = activeBindings.find((binding) => binding.nodeId === agent.locationNodeId)?.nodeId
    ?? activeBindings.find((binding) => binding.nodeId === implicitDirectNodeId)?.nodeId
    ?? activeBindings[0]?.nodeId
    ?? (agent.locationType === 'via_node' ? agent.locationNodeId : null);
  // An implicit direct node has no provider row and the Cloudflare edge adapter
  // cannot see the DO, so `isHandlerConnectionLive` reports it connected. For a
  // guarded release the node row is the only liveness signal: a never-attached
  // ghost (status 'offline', null heartbeat) can never accept the dispatch and
  // must complete locally; a connected real direct node is 'online' with a fresh
  // heartbeat and keeps the existing dispatch fence. Scoped to the implicit
  // direct node so all other node/legacy semantics are unchanged.
  let hostLive = !!registry
    && !!nodeId
    && await isHandlerConnectionLive(
      args.db,
      registry,
      args.workspaceId,
      nodeId,
      agent.providerName,
    );
  if (hostLive && nodeId === implicitDirectNodeId) {
    const [directNode] = await args.db
      .select({ status: nodes.status, lastHeartbeatAt: nodes.lastHeartbeatAt })
      .from(nodes)
      .where(and(eq(nodes.workspaceId, args.workspaceId), eq(nodes.id, nodeId)));
    if (!directNode || !(await nodeLive(args.db, { ...directNode, workspaceId: args.workspaceId, id: nodeId! }))) hostLive = false;
  }

  if (!hostLive || !registry) {
    return input.delete_agent === true ? completeLocally() : failClosed();
  }

  // Release is a capacity operation handled by the provider hosting the agent.
  const dispatched = await dispatchNodeInvocation({
    db: args.db,
    registry,
    workspaceId: args.workspaceId,
    invocationId: invocation.id,
    nodeId,
    providerName: agent.providerName,
    action: 'release',
    input,
    actionId: null,
    invocationOrigin: 'builtin',
  });

  // Some socket owners durably record or complete an accepted frame before
  // this process resumes to stamp its own dispatch attempt. Return that
  // terminal winner instead of treating the failed post-send stamp as a
  // rejected send and entering local fallback.
  if (dispatched.settled) {
    if (dispatched.settled.status === 'failed') {
      const errorCode = dispatched.settled.error ?? 'handler_unavailable';
      throw codedError(
        'Release invocation failed after provider dispatch',
        errorCode,
        errorCode === RELEASE_GENERATION_CONFLICT_CODE || errorCode === RELEASE_IDENTITY_MISMATCH_CODE ? 409 : 503,
      );
    }
    return invocationAck(dispatched.settled, { actionName: 'release' });
  }

  // The provider can disconnect between the liveness check and send. Complete
  // the DB lifecycle locally instead of creating an ownerless pending request.
  if (!dispatched.accepted) {
    // Also for an unguarded release: a takeover or revocation that ended its
    // target's host mid-send failed it, and nothing was released.
    const [settled] = await args.db
      .select({ error: actionInvocations.error })
      .from(actionInvocations)
      .where(and(
        eq(actionInvocations.workspaceId, args.workspaceId),
        eq(actionInvocations.id, invocation.id),
      ));
    if (settled?.error === RELEASE_GENERATION_CONFLICT_CODE || settled?.error === RELEASE_IDENTITY_MISMATCH_CODE) {
      throw codedError(
        expectedAgentId
          ? `Agent "${name}" no longer matches the expected immutable identity`
          : `Agent "${name}" no longer matches the expected token generation`,
        expectedAgentId ? RELEASE_IDENTITY_MISMATCH_CODE : RELEASE_GENERATION_CONFLICT_CODE,
        409,
      );
    }
    if (settled?.error === 'node_dispatch_unavailable') {
      throw codedError(
        'Node adapter does not support generation-authorized release dispatch',
        'node_dispatch_unavailable',
        503,
      );
    }
    return input.delete_agent === true ? completeLocally() : failClosed();
  }

  return {
    invocation_id: invocation.id,
    action_name: 'release',
    handler_agent_id: null,
    handler_node_id: nodeId,
    dispatched_node_id: dispatched.accepted ? nodeId : null,
    input: recordInput(invocation.input),
    status: dispatched.accepted ? (dispatched.pending ? 'pending' : 'dispatched') : 'pending',
    ...requesterFields(invocation),
    created_at: invocation.createdAt.toISOString(),
  };
}

/**
 * Agent-lifecycle release used by `POST /v1/agents/release`. Unlike the
 * generic action endpoint, this path must always enforce the built-in release
 * lifecycle and its optional generation guard; a user-defined `release`
 * action must not be able to shadow it.
 */
export async function dispatchAgentRelease(
  db: Db,
  workspaceId: string,
  data: {
    input?: Record<string, unknown>;
    caller_id?: string;
    caller_name?: string;
    requester_agent_id?: string | null;
    requester_name?: string | null;
  },
  options: {
    nodeConnections?: NodeConnectionRegistry;
    completionDeps?: InvocationCompletionDeps;
    /** Required by the exact route; derives a durable action-invocation claim. */
    idempotencyKey?: string;
    /** Stable idempotency scope; may be a workspace-key principal, not an agent FK. */
    idempotencyActorId?: string;
  } = {},
) {
  return dispatchRelease({
    db,
    registry: options.nodeConnections,
    completionDeps: options.completionDeps,
    workspaceId,
    data,
    idempotencyKey: options.idempotencyKey,
    idempotencyActorId: options.idempotencyActorId,
  });
}

function spawnResult(
  invocation: InvocationRow,
  nodeId: string,
  dispatched: { accepted: boolean; pending: boolean },
) {
  const input = recordInput(invocation.input);
  const strictSpawn = strictBuiltinSpawnContract(invocation);
  const strictSpawnProof = strictSpawnAppliedProof(invocation);
  const status = strictSpawn !== null
    && !OPEN_INVOCATION_STATUSES.some((value) => value === invocation.status)
    ? invocation.status
    : dispatched.accepted ? (dispatched.pending ? 'pending' : 'dispatched') : 'pending';
  return {
    invocation_id: invocation.id,
    action_name: 'spawn',
    handler_agent_id: null,
    handler_node_id: nodeId,
    dispatched_node_id: dispatched.accepted ? nodeId : null,
    input,
    ...(strictSpawnProof ?? {}),
    status,
    ...requesterFields(invocation),
    created_at: invocation.createdAt.toISOString(),
  };
}

/**
 * Bind a strict spawn to the node named by its signed logical request before
 * any capacity or provider side effect. The token is the durable proof that no
 * send claim has crossed the database boundary yet. A concurrent retry either
 * wins this CAS or observes the winner; it never chooses another node.
 */
async function placeStrictSpawnClaim(
  db: Db,
  workspaceId: string,
  invocation: InvocationRow,
): Promise<{
  invocation: InvocationRow;
  node: typeof nodes.$inferSelect;
  capability: string;
  providerName: string;
}> {
  const input = recordInput(invocation.input);
  const logical = strictBuiltinSpawnContract(invocation);
  if (!logical) {
    throw codedError('Stored strict spawn contract is invalid', 'invalid_spawn_request', 400);
  }
  const nodeId = String(logical.target_node_id);
  const nodeName = String(logical.target_node);
  const capability = dispatchActionNameForInvocation('spawn', input);
  const [node] = await db
    .select()
    .from(nodes)
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));
  if (!node) throw codedError(`Node "${nodeId}" not found`, 'node_not_found', 404);
  if (node.name !== nodeName) {
    throw codedError(`Node id "${nodeId}" does not name "${nodeName}"`, 'node_target_mismatch', 409);
  }
  if (!nodeHasCapability(node, capability)) {
    throw codedError(`Node "${node.name}" does not provide ${capability}`, 'capability_mismatch', 409);
  }
  const providerName = await capacityProviderName(db, workspaceId, nodeId, capability);
  if (!providerName) {
    throw codedError(
      `Node "${node.name}" does not provide ${capability} as capacity`,
      'capability_mismatch',
      409,
    );
  }

  if (invocation.spawnPlacementToken) return { invocation, node, capability, providerName };
  const placed = await placeStrictSpawn(db, {
    workspaceId,
    invocationId: invocation.id,
    nodeId,
    placementToken: randomHex(16),
    reserve: await nodeReady(db, node),
  });
  if (placed) return { invocation: placed, node, capability, providerName };

  const [winner] = await db
    .select()
    .from(actionInvocations)
    .where(and(eq(actionInvocations.workspaceId, workspaceId), eq(actionInvocations.id, invocation.id)));
  if (!winner) throw codedError('Spawn invocation is no longer available', 'idempotency_unavailable', 503);
  assertInvocationClaimMatches(winner, 'spawn', {
    input,
    caller_id: invocation.callerId,
    requester_agent_id: invocation.requesterAgentId,
  });
  if (
    winner.status === 'pending'
    && winner.dispatchAttempts === 0
    && !winner.dispatchedNodeId
    && !winner.spawnPlacementToken
  ) {
    const [exactNode] = await db
      .select({ id: nodes.id })
      .from(nodes)
      .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));
    if (!exactNode) throw codedError(`Node "${nodeId}" not found`, 'node_not_found', 404);
    throw codedError(
      'Strict spawn placement changed before its durable claim committed; retry the same key',
      'idempotency_unavailable',
      503,
    );
  }
  return { invocation: winner, node, capability, providerName };
}

async function dispatchStrictSpawnClaim(args: {
  db: Db;
  registry: NodeConnectionRegistry;
  workspaceId: string;
  invocation: InvocationRow;
  replayed: boolean;
}) {
  if (
    args.invocation.dispatchedNodeId !== null
    || args.invocation.dispatchAttempts > 0
    || !OPEN_INVOCATION_STATUSES.some((status) => status === args.invocation.status)
  ) {
    const settled = await waitForInvocationReplayOutcome(
      args.db,
      args.workspaceId,
      args.invocation,
    );
    const logical = strictBuiltinSpawnContract(settled);
    if (!logical) {
      throw codedError('Stored strict spawn contract is invalid', 'invalid_spawn_request', 400);
    }
    const nodeId = settled.dispatchedNodeId
      ?? settled.handlerNodeId
      ?? String(logical.target_node_id);
    const result = spawnResult(settled, nodeId, {
      accepted: settled.dispatchedNodeId !== null,
      pending: settled.status === 'pending',
    });
    return args.replayed ? markInvocationReplay(result) : result;
  }

  const placed = await placeStrictSpawnClaim(args.db, args.workspaceId, args.invocation);
  let invocation = placed.invocation;
  const nodeId = placed.node.id;
  const placementToken = invocation.spawnPlacementToken;
  if (!placementToken) {
    const settled = await waitForInvocationReplayOutcome(args.db, args.workspaceId, invocation);
    const result = spawnResult(settled, settled.handlerNodeId ?? nodeId, {
      accepted: !!settled.dispatchedNodeId,
      pending: settled.status === 'pending',
    });
    return args.replayed ? markInvocationReplay(result) : result;
  }

  const providerName = placed.providerName;
  const providerReady = await isNodeProviderLive(
    args.db,
    args.registry,
    args.workspaceId,
    nodeId,
    providerName,
  );
  if (!providerReady || !await nodeReady(args.db, placed.node)) {
    const input = recordInput(invocation.input);
    if (invocation.spawnReservedAt) {
      await releaseStrictSpawnPlacementReservation(args.db, {
        workspaceId: args.workspaceId,
        invocationId: invocation.id,
        nodeId,
        placementToken,
        reservedAt: invocation.spawnReservedAt,
      });
    }
    if (input.verify_ready === true) {
      throw codedError(
        'Verified spawn target is not connected and ready to accept work; retry when it is available',
        'spawn_target_unavailable',
        503,
      );
    }
    const pending = spawnResult(invocation, nodeId, { accepted: false, pending: true });
    return args.replayed ? markInvocationReplay(pending) : pending;
  }

  const reservationWasHeld = invocation.spawnReservedAt !== null;
  const claim = await claimStrictSpawnDispatch(args.db, {
    workspaceId: args.workspaceId,
    invocationId: invocation.id,
    nodeId,
    providerName,
    placementToken,
    reservationHeldAt: invocation.spawnReservedAt,
    dispatchTimeoutMs: ACTION_DISPATCH_TIMEOUT_MS,
  });
  if (!claim.claimed || !claim.reservedAt) {
    const [winner] = await args.db
      .select()
      .from(actionInvocations)
      .where(and(
        eq(actionInvocations.workspaceId, args.workspaceId),
        eq(actionInvocations.id, invocation.id),
      ));
    if (!winner) throw codedError('Spawn invocation is no longer available', 'idempotency_unavailable', 503);
    const settled = await waitForInvocationReplayOutcome(args.db, args.workspaceId, winner);
    return markInvocationReplay(spawnResult(settled, settled.handlerNodeId ?? nodeId, {
      accepted: !!settled.dispatchedNodeId,
      pending: settled.status === 'pending',
    }));
  }

  invocation = claim.invocation ?? invocation;

  const frame = {
    v: 1 as const,
    type: 'action.invoke' as const,
    invocation_id: invocation.id,
    action: placed.capability,
    input: toFleetWireJson(recordInput(invocation.input)),
  };
  let sent = false;
  try {
    sent = await args.registry.sendToProvider(
      args.workspaceId,
      nodeId,
      providerName,
      frame,
    );
  } catch {
    // The database claim committed before the socket call. The receiver has no
    // durable invocation-id dedupe, so the outcome is unknowable and must not
    // be automatically replayed. The timeout/liveness path settles it closed.
    const unknown = invocationAck(invocation, {
      actionName: 'spawn',
      handlerAgentId: null,
      handlerNodeId: nodeId,
    });
    return args.replayed ? markInvocationReplay(unknown) : unknown;
  }
  if (!sent) {
    await restoreStrictSpawnDispatch(args.db, {
      workspaceId: args.workspaceId,
      invocationId: invocation.id,
      nodeId,
      placementToken,
      reservedAt: claim.reservedAt,
      preserveReservation: reservationWasHeld,
    });
    const [restored] = await args.db
      .select()
      .from(actionInvocations)
      .where(and(
        eq(actionInvocations.workspaceId, args.workspaceId),
        eq(actionInvocations.id, invocation.id),
      ));
    invocation = restored ?? invocation;
  }
  const result = spawnResult(invocation, nodeId, {
    accepted: sent,
    pending: !sent,
  });
  return args.replayed ? markInvocationReplay(result) : result;
}

async function dispatchSpawn(args: {
  db: Db;
  registry?: NodeConnectionRegistry;
  workspaceId: string;
  invocationId?: string;
  data: {
    input?: Record<string, unknown>;
    caller_id?: string;
    caller_name?: string;
    requester_agent_id?: string | null;
    requester_name?: string | null;
  };
  /** Node-address the spawn instead of placing by capacity. */
  targetNodeId?: string;
  /** Capacity-direct delegation (`ctx.spawnAgent`) — never re-enters a shadow. */
  bypassShadow?: boolean;
}) {
  if (!args.registry) {
    throw codedError('Node dispatch is not available', 'node_dispatch_unavailable', 503);
  }

  const input = prepareSpawnClaimInput(recordInput(args.data.input));
  const data = { ...args.data, input };
  const requestedName = typeof input.name === 'string' ? input.name : '';
  if (requestedName.trim().length === 0) {
    throw codedError('spawn action input.name is required', 'invalid_spawn_request', 400);
  }
  assertRegistrableAgentName(requestedName);
  const logicalRequest = materializedSpawnLogicalRequest(input, true);
  const capability = dispatchActionNameForInvocation('spawn', input);
  const inputTargetNodeId = typeof logicalRequest?.target_node_id === 'string'
    ? logicalRequest.target_node_id.trim()
    : '';
  if (inputTargetNodeId && args.targetNodeId && inputTargetNodeId !== args.targetNodeId) {
    throw codedError(
      `Spawn target node id "${inputTargetNodeId}" does not match addressed node "${args.targetNodeId}"`,
      'node_target_mismatch',
      409,
    );
  }
  const targetNodeId = args.targetNodeId ?? (inputTargetNodeId || undefined);
  const bypassShadow = args.bypassShadow || logicalRequest !== null;

  const claim = await createInvocation(args.db, args.workspaceId, null, {
    input,
    caller_id: data.caller_id,
    caller_name: data.caller_name,
    requester_agent_id: data.requester_agent_id,
    requester_name: data.requester_name,
    invocation_id: args.invocationId,
  });
  let { invocation } = claim;
  const { replayed } = claim;
  if (logicalRequest) {
    if (replayed) {
      invocation = await refreshUnsentStrictSpawnWorkerCwd(args.db, invocation, input);
    }
    return dispatchStrictSpawnClaim({
      db: args.db,
      registry: args.registry,
      workspaceId: args.workspaceId,
      invocation,
      replayed,
    });
  }
  if (replayed) {
    const dispatched = await waitForInvocationReplayOutcome(args.db, args.workspaceId, invocation);
    return markInvocationReplay(invocationAck(dispatched, { actionName: 'spawn' }));
  }

  let placement;
  try {
    placement = await claimSpawnNode(args.db, args.workspaceId, {
      actionName: 'spawn',
      input,
      callerId: data.caller_id,
      preferredNodeId: targetNodeId,
    });
  } catch (error) {
    // Placement is transactional and no provider frame can exist yet. Release
    // only this untouched pre-placement claim so a keyed retry can try again
    // after capacity recovers. Once any target/attempt state exists, the claim
    // remains immutable and the normal replay path owns it.
    await args.db
      .delete(actionInvocations)
      .where(and(
        eq(actionInvocations.workspaceId, args.workspaceId),
        eq(actionInvocations.id, invocation.id),
        eq(actionInvocations.status, 'pending'),
        isNull(actionInvocations.handlerNodeId),
        isNull(actionInvocations.dispatchedNodeId),
        isNull(actionInvocations.spawnReservedAt),
        eq(actionInvocations.dispatchAttempts, 0),
      ));
    throw error;
  }
  const nodeId = placement.node.id;
  const shadow = bypassShadow ? null : await fetchNodeAction(args.db, args.workspaceId, nodeId, capability);
  const capProvider = (await capacityProviderName(args.db, args.workspaceId, nodeId, capability)) ?? DEFAULT_PROVIDER_NAME;
  if (input.verify_ready === true && (placement.queued || !await isNodeProviderLive(args.db, args.registry, args.workspaceId, nodeId, shadow?.handlerProvider ?? capProvider))) {
    await failNeverDispatchedInvocation(args.db, args.workspaceId, invocation.id, 'spawn_target_unavailable');
    if (!placement.queued) await releaseNodeCapacity(args.db, args.workspaceId, nodeId);
    throw codedError('Verified spawn target is not connected and ready to accept work; retry when it is available', 'spawn_target_unavailable', 503);
  }
  // Placement and the durable idempotency claim are separate writes on D1.
  // Publish the selected response target immediately; a concurrent replay in
  // this narrow interval waits for this snapshot instead of returning null.
  if (!await snapshotInvocationHandlerNode(args.db, args.workspaceId, invocation.id, nodeId)) {
    if (!placement.queued) await releaseNodeCapacity(args.db, args.workspaceId, nodeId);
    throw codedError('Spawn invocation is no longer available for placement', 'idempotency_unavailable', 503);
  }

  // A registered `spawn:<harness>` action shadows native capacity on this node.
  // Capacity-direct delegation (ctx.spawnAgent) bypasses the shadow so a handler
  // that delegates cannot re-enter itself.
  if (!bypassShadow) {
    if (shadow && shadow.handlerProvider) {
      const bound = await bindInvocationToRegisteredNodeAction(args.db, {
        workspaceId: args.workspaceId,
        invocationId: invocation.id,
        nodeId,
        providerName: shadow.handlerProvider,
        actionId: shadow.id,
        actionName: capability,
      });
      if (bound) {
        if (!placement.queued) await releaseNodeCapacity(args.db, args.workspaceId, nodeId);
        const dispatched = await dispatchNodeProviderInvocation({
          db: args.db,
          registry: args.registry,
          workspaceId: args.workspaceId,
          invocationId: invocation.id,
          nodeId,
          providerName: shadow.handlerProvider,
          action: capability,
          input,
          queue: shadow.queue,
          actionId: shadow.id,
          expectedActionId: shadow.id,
          invocationOrigin: 'registered_action',
        });
        if (dispatched.settled) {
          const settled = await waitForInvocationReplayOutcome(args.db, args.workspaceId, dispatched.settled);
          return invocationAck(settled, { actionName: 'spawn', handlerNodeId: nodeId });
        }
        return spawnResult(invocation, nodeId, dispatched);
      }
      // The shadow disappeared before its exact identity could be claimed.
      // Keep the native reservation and continue through native capacity; a
      // stale shadow snapshot must never receive an unbound invocation.
    }
  }

  const dispatched = await dispatchNodeInvocation({
    db: args.db,
    registry: args.registry,
    workspaceId: args.workspaceId,
    invocationId: invocation.id,
    nodeId,
    providerName: capProvider,
    action: capability,
    input,
    actionId: null,
    invocationOrigin: 'builtin',
    pending: placement.queued,
    reservationHeld: !placement.queued,
  });
  // Placement reserved capacity for an attempt that never landed. Return it
  // first, then mark the row unsent: only the mark makes it drainable, so a
  // drain never sees it while this send is in flight or still holding the
  // reservation. A thrown send has an unknown outcome, so it is not marked
  // and only the never-dispatched sweep ends it.
  if (!dispatched.accepted && !placement.queued && !dispatched.reservationStillHeld) {
    await releaseNodeCapacity(args.db, args.workspaceId, nodeId);
  }
  if (!dispatched.sent && !dispatched.sendOutcomeUnknown) {
    await markUnsentNativeSpawn(args.db, args.workspaceId, invocation.id, nodeId);
  }
  return spawnResult(invocation, nodeId, dispatched);
}

/**
 * Capacity-direct spawn used by handler-context `ctx.spawnAgent`: it targets a
 * node's capacity executor and never re-enters action dispatch, so a
 * `spawn:<harness>` shadow handler that delegates cannot recurse into itself.
 */
export async function dispatchCapacitySpawn(
  db: Db,
  workspaceId: string,
  data: { input?: Record<string, unknown>; caller_id?: string; caller_name?: string; target_node_id?: string } & InvocationRequester,
  options: { nodeConnections?: NodeConnectionRegistry } = {},
) {
  return dispatchSpawn({
    db,
    registry: options.nodeConnections,
    workspaceId,
    data,
    targetNodeId: data.target_node_id,
    bypassShadow: true,
  });
}

/**
 * Invoke a node-addressed action: `POST /v1/nodes/:node/actions/:name/invoke`.
 * Resolves capability -> provider -> socket on the given node. A `spawn:*` name
 * with no shadow action falls through to native capacity on that node.
 */
export async function invokeNodeAction(
  db: Db,
  workspaceId: string,
  nodeId: string,
  actionName: string,
  data: {
    input?: Record<string, unknown>;
    caller_id?: string;
    caller_name?: string;
    requester_agent_id?: string | null;
    requester_name?: string | null;
  },
  options: { nodeConnections?: NodeConnectionRegistry } = {},
) {
  if (!options.nodeConnections) {
    throw codedError('Node dispatch is not available', 'node_dispatch_unavailable', 503);
  }
  const requestInput = recordInput(data.input);
  if (isSpawnInvocation(actionName)) rejectClientSpawnContractProof(requestInput);
  const strictLogicalRequest = isSpawnInvocation(actionName)
    ? materializedSpawnLogicalRequest(requestInput, false)
    : null;
  if (strictLogicalRequest) {
    throw codedError(
      'Strict spawn contracts require /v1/actions/spawn/strict-invoke',
      'invalid_spawn_request',
      400,
    );
  }
  const action = await fetchNodeAction(db, workspaceId, nodeId, actionName);
  if (!action) {
    if (isSpawnInvocation(actionName)) {
      // Carry the harness from the URL (`spawn:<harness>`) into placement so the
      // native fallback targets the right capacity even when the body omits it.
      const harness = actionName.startsWith('spawn:') ? actionName.slice('spawn:'.length) : undefined;
      const spawnInput = harness ? { ...(data.input ?? {}), capability: harness } : data.input;
      return dispatchSpawn({ db, registry: options.nodeConnections, workspaceId, data: { ...data, input: spawnInput }, targetNodeId: nodeId });
    }
    if (isReleaseInvocation(actionName)) {
      return dispatchRelease({ db, registry: options.nodeConnections, workspaceId, data });
    }
    throw codedError(`Action "${actionName}" not found on node`, 'action_not_found', 404);
  }

  if (action.availableTo && action.availableTo.length > 0) {
    if (!data.caller_name || !action.availableTo.includes(data.caller_name)) {
      const who = data.caller_name ? `Agent "${data.caller_name}"` : 'Caller';
      throw codedError(`${who} is not authorized to invoke action "${actionName}"`, 'action_denied', 403);
    }
  }

  const { invocation } = await createInvocation(db, workspaceId, action, {
    input: data.input,
    caller_id: data.caller_id,
    caller_name: data.caller_name,
    requester_agent_id: data.requester_agent_id,
    requester_name: data.requester_name,
  });
  const providerName = action.handlerProvider ?? DEFAULT_PROVIDER_NAME;
  const reservedNode = isSpawnInvocation(action.name)
    ? await reserveNodeCapacity(db, workspaceId, nodeId)
    : null;
  const dispatched = await dispatchNodeProviderInvocation({
    db,
    registry: options.nodeConnections,
    workspaceId,
    invocationId: invocation.id,
    nodeId,
    providerName,
    action: action.name,
    input: recordInput(invocation.input),
    queue: action.queue,
    actionId: action.id,
    invocationOrigin: 'registered_action',
    reservationHeld: !!reservedNode,
  });
  if (dispatched.settled) {
    const settled = await waitForInvocationReplayOutcome(db, workspaceId, dispatched.settled);
    return invocationAck(settled, { actionName, handlerNodeId: nodeId });
  }
  return {
    invocation_id: invocation.id,
    action_name: actionName,
    handler_agent_id: null,
    handler_node_id: nodeId,
    dispatched_node_id: dispatched.accepted ? nodeId : null,
    input: recordInput(invocation.input),
    status: dispatched.accepted ? (dispatched.pending ? 'pending' : 'dispatched') : 'pending',
    ...requesterFields(invocation),
    created_at: invocation.createdAt.toISOString(),
  };
}

/**
 * Invoke builtin spawn through the strict logical contract. This dedicated
 * entry point lets rolling-upgrade clients fail before any side effect on an
 * older server, where the route is absent, and never resolves a registered
 * action or shadow handler.
 */
export async function invokeStrictSpawn(
  db: Db,
  workspaceId: string,
  data: { input?: Record<string, unknown>; caller_id: string; caller_name?: string } & InvocationRequester,
  options: { nodeConnections?: NodeConnectionRegistry; idempotencyKey: string },
) {
  const input = recordInput(data.input);
  rejectClientSpawnContractProof(input);
  if (!materializedSpawnLogicalRequest(input, false)) {
    throw codedError('Strict spawn contract is required', 'invalid_spawn_request', 400);
  }
  const invocationId = await idempotentInvocationId(
    workspaceId,
    data.caller_id,
    'spawn',
    options.idempotencyKey,
  );
  return dispatchSpawn({
    db,
    registry: options.nodeConnections,
    workspaceId,
    data,
    invocationId,
    bypassShadow: true,
  });
}

/**
 * Recover an existing keyed builtin-spawn claim. Logical/1 remains lookup-only;
 * only an originally persisted replay-resume claim may resume definitely-unsent
 * dispatch from its stored materialized input.
 */
export async function replaySpawnInvocation(
  db: Db,
  workspaceId: string,
  data: { logical_request: Record<string, unknown>; caller_id: string },
  options: { idempotencyKey: string; nodeConnections?: NodeConnectionRegistry },
) {
  const logical = spawnLogicalRequest(data.logical_request);
  const invocationId = await idempotentInvocationId(
    workspaceId,
    data.caller_id,
    'spawn',
    options.idempotencyKey,
  );
  const [invocation] = await db
    .select()
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.id, invocationId),
      eq(actionInvocations.actionName, 'spawn'),
      eq(actionInvocations.callerId, data.caller_id),
      eq(actionInvocations.invocationOrigin, 'builtin'),
      isNull(actionInvocations.actionId),
    ));
  if (!invocation) {
    throw codedError('No matching spawn invocation exists', 'invocation_not_found', 404);
  }
  const stored = strictBuiltinSpawnContract(invocation);
  if (!stored || canonicalJson(stored) !== canonicalJson(logical)) {
    throw codedError(
      'Idempotency-Key was reused with a different request payload',
      'idempotency_key_reused',
      409,
    );
  }
  if (stored.schema === SPAWN_REPLAY_RESUME_REQUEST_SCHEMA) {
    if (!OPEN_INVOCATION_STATUSES.some((status) => status === invocation.status)) {
      return markInvocationReplay(invocationAck(invocation, { actionName: 'spawn' }));
    }
    if (!options.nodeConnections) {
      throw codedError('Node dispatch is not available', 'node_dispatch_unavailable', 503);
    }
    return dispatchStrictSpawnClaim({
      db,
      registry: options.nodeConnections,
      workspaceId,
      invocation,
      replayed: true,
    });
  }
  return markInvocationReplay(invocationAck(invocation, { actionName: 'spawn' }));
}

export async function invokeAction(
  db: Db,
  workspaceId: string,
  actionName: string,
  data: {
    input?: Record<string, unknown>;
    caller_id?: string;
    caller_name?: string;
    requester_agent_id?: string | null;
    requester_name?: string | null;
  },
  options: {
    nodeConnections?: NodeConnectionRegistry;
    completionDeps?: InvocationCompletionDeps;
    /** A validated caller-supplied key for an atomic durable invocation claim. */
    idempotencyKey?: string;
    /** Resolve plain node-scoped actions too (message triggers bind by name
     * without a node); the resolved row is dispatched node-addressed. */
    includeNodeScoped?: boolean;
    /**
     * Builtin `release` runs only when the caller sets this. It is not an HTTP
     * field. `POST /v1/actions/:name/invoke` is the only caller that sets it;
     * message triggers must not.
     */
    authorizeBuiltinRelease?: boolean;
  } = {},
) {
  const requestInput = recordInput(data.input);
  if (actionName === 'spawn') rejectClientSpawnContractProof(requestInput);
  const strictSpawnRequested = actionName === 'spawn'
    && materializedSpawnLogicalRequest(requestInput, false) !== null;
  if (strictSpawnRequested) {
    throw codedError(
      'Strict spawn contracts require /v1/actions/spawn/strict-invoke',
      'invalid_spawn_request',
      400,
    );
  }
  const action = await fetchAction(db, workspaceId, actionName, options.includeNodeScoped);
  let invocationId: string | undefined;
  if (options.idempotencyKey !== undefined) {
    if (!data.caller_id) {
      throw codedError('Authenticated caller is required for idempotent action invocation', 'idempotency_actor_required', 400);
    }
    invocationId = await idempotentInvocationId(
      workspaceId,
      data.caller_id,
      actionName,
      options.idempotencyKey,
    );
    const [existing] = await db
      .select()
      .from(actionInvocations)
      .where(and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, invocationId),
    ));
    if (existing) {
      assertInvocationClaimMatches(existing, actionName, data);
      const replay = await replayInvocationClaim(db, workspaceId, existing);
      return markInvocationReplay(invocationAck(replay, { actionName }));
    }
  }

  // Check availableTo access control — deny if caller is absent OR not in the list
  if (action?.executionMode === 'task' && (!action.handlerNodeId || options.idempotencyKey === undefined)) {
    throw codedError('Task actions require a node handler and Idempotency-Key', 'task_idempotency_required', 400);
  }
  if (action?.availableTo && action.availableTo.length > 0) {
    if (!data.caller_name || !action.availableTo.includes(data.caller_name)) {
      const who = data.caller_name ? `Agent "${data.caller_name}"` : 'Caller';
      throw codedError(`${who} is not authorized to invoke action "${actionName}"`, 'action_denied', 403);
    }
  }

  // Legacy workspace-global broker aliases must not swallow an explicit
  // target_node. Capacity placement validates that target and its live provider.
  // Keep the alias ACL above this branch; explicit targeting is not an ACL bypass.
  if (actionName === 'spawn' && (
    !action
    || (action.handlerNodeId && typeof data.input?.target_node === 'string' && data.input.target_node.trim().length > 0)
  )) {
    return dispatchSpawn({
      db,
      registry: options.nodeConnections,
      workspaceId,
      data,
      invocationId,
    });
  }

  // Destructive roster mutation. The input shape is not the guard: a payload
  // that already carries `name` and `delete_agent` still does not release
  // unless this caller set `authorizeBuiltinRelease`.
  if (!action && actionName === 'release' && options.authorizeBuiltinRelease) {
    return dispatchRelease({
      db,
      registry: options.nodeConnections,
      completionDeps: options.completionDeps,
      workspaceId,
      data,
      invocationId,
    });
  }

  if (!action) {
    throw codedError(`Action "${actionName}" not found`, 'action_not_found', 404);
  }

  if (action.handlerNodeId) {
    if (!options.nodeConnections) {
      throw codedError('Node dispatch is not available', 'node_dispatch_unavailable', 503);
    }
    const { invocation, replayed } = await createInvocation(db, workspaceId, action, {
      input: data.input,
      caller_id: data.caller_id,
      caller_name: data.caller_name,
      requester_agent_id: data.requester_agent_id,
      requester_name: data.requester_name,
      invocation_id: invocationId,
    });
    if (replayed) {
      const settled = await replayInvocationClaim(db, workspaceId, invocation);
      return markInvocationReplay(invocationAck(settled, { actionName }));
    }
    // Only mark the reservation held when we actually incremented the node's
    // reserved-capacity counter, so completion/reschedule release stays balanced.
    // If the reservation can't be taken (node offline / at capacity) the queued
    // frame reserves later on drain via the spawnReservedAt check.
    const reservedNode = isSpawnInvocation(action.name)
      ? await reserveNodeCapacity(db, workspaceId, action.handlerNodeId)
      : null;
    const providerName = action.handlerProvider ?? DEFAULT_PROVIDER_NAME;
    // Route through the per-provider liveness gate so an offline provider fails
    // fast unless the capability opted into queue. The synthetic `default`
    // provider keeps the legacy queue-on-offline behavior (broker reconnect
    // resilience), so its aliases queue and drain on reconnect as before.
    const dispatched = await dispatchNodeProviderInvocation({
      db,
      registry: options.nodeConnections,
      workspaceId,
      invocationId: invocation.id,
      nodeId: action.handlerNodeId,
      providerName,
      action: action.name,
      input: recordInput(invocation.input),
      queue: action.queue || providerName === DEFAULT_PROVIDER_NAME,
      actionId: action.id,
      invocationOrigin: 'registered_action',
      reservationHeld: !!reservedNode,
    });
    if (dispatched.settled) {
      const settled = await waitForInvocationReplayOutcome(db, workspaceId, dispatched.settled);
      return invocationAck(settled, { actionName, handlerNodeId: action.handlerNodeId });
    }
    return {
      invocation_id: invocation.id,
      action_name: actionName,
      handler_agent_id: null,
      handler_node_id: action.handlerNodeId,
      dispatched_node_id: dispatched.accepted ? action.handlerNodeId : null,
      input: recordInput(invocation.input),
      status: dispatched.accepted ? (dispatched.pending ? 'pending' : 'dispatched') : 'pending',
      ...requesterFields(invocation),
      created_at: invocation.createdAt.toISOString(),
    };
  }

  if (!action.handlerAgentId) {
    throw codedError(`Action "${actionName}" has no handler`, 'handler_unavailable', 503);
  }

  if (!options.nodeConnections) {
    throw codedError('Node dispatch is not available', 'node_dispatch_unavailable', 503);
  }
  const [handlerAgent] = await db
    .select({
      id: agents.id,
      name: agents.name,
      locationType: agents.locationType,
      locationNodeId: agents.locationNodeId,
      providerName: agents.providerName,
    })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, action.handlerAgentId)));
  if (!handlerAgent || handlerAgent.locationType !== 'via_node' || !handlerAgent.locationNodeId) {
    throw codedError(`Action "${actionName}" handler is not bound to a node`, 'handler_unavailable', 503);
  }
  // Messaging policy: invoking an action is messaging its handler agent. A
  // denial is the 404 an unknown action gets; a workspace-key caller has no
  // caller agent and is not gated.
  if (data.caller_id && data.caller_id !== handlerAgent.id) {
    await assertMayMessage(db, workspaceId, data.caller_id, handlerAgent.id, {
      surface: 'action.invoke',
      notFound: () => codedError(`Action "${actionName}" not found`, 'action_not_found', 404),
    });
  }

  // Fail fast when the handler agent's connection is not live: an invocation
  // queued toward a dead handler never completes and the caller gets no signal
  // — it just hangs on the tool call. An action that opted into `queue` keeps
  // the queue-and-drain semantics (the TTL sweep still bounds it).
  if (!action.queue) {
    const live = await isHandlerConnectionLive(
      db,
      options.nodeConnections,
      workspaceId,
      handlerAgent.locationNodeId,
      handlerAgent.providerName,
    );
    if (!live) {
      throw codedError(
        `Action "${actionName}" handler "${handlerAgent.name}" has no live connection`,
        'handler_unavailable',
        503,
      );
    }
  }

  const { invocation, replayed } = await createInvocation(db, workspaceId, action, {
    input: data.input,
    caller_id: data.caller_id,
    caller_name: data.caller_name,
    requester_agent_id: data.requester_agent_id,
    requester_name: data.requester_name,
    handler_node_id: handlerAgent.locationNodeId,
    invocation_id: invocationId,
  });
  if (replayed) {
    const settled = await replayInvocationClaim(db, workspaceId, invocation);
    return markInvocationReplay(invocationAck(settled, { actionName }));
  }
  if (!options.nodeConnections.sendAuthorizedActionToProvider) {
    await failOpenInvocationRows(db, workspaceId, [invocation.id], 'node_dispatch_unavailable');
    throw codedError(
      'Node adapter does not support owner-authorized agent action dispatch',
      'node_dispatch_unavailable',
      503,
    );
  }
  // Re-validate the handler pointer AFTER the insert. A takeover committing
  // between action resolution above and the insert misses this invocation in
  // its stranded snapshot (the row was not visible yet), which would leave it
  // dispatched toward the old handler whose completions no longer authorize.
  // The two orderings are now both covered: a takeover before the insert is
  // caught here; a takeover after the insert sees the row and sweeps it.
  // (A concurrent DELETE needs no equivalent check — the actionId foreign key
  // rejects an insert that lands after the delete commits.)
  const [currentHandler] = await db
    .select({ handlerAgentId: actions.handlerAgentId })
    .from(actions)
    .where(and(eq(actions.workspaceId, workspaceId), eq(actions.id, action.id)));
  if (!currentHandler || currentHandler.handlerAgentId !== handlerAgent.id) {
    await failOpenInvocationRows(db, workspaceId, [invocation.id], 'handler_unavailable');
    throw codedError(
      `Action "${actionName}" handler changed during invoke`,
      'handler_unavailable',
      503,
    );
  }
  const dispatched = await dispatchNodeInvocation({
    db,
    registry: options.nodeConnections,
    workspaceId,
    invocationId: invocation.id,
    nodeId: handlerAgent.locationNodeId,
    providerName: handlerAgent.providerName,
    action: action.name,
    input: recordInput(invocation.input),
    agent: { id: handlerAgent.id, name: handlerAgent.name },
    actionId: action.id,
    invocationOrigin: 'registered_action',
  });

  if (dispatched.sent && !dispatched.accepted) {
    // The provider owns the frame once the send returns true. A fast completion
    // can make the following open-row dispatch UPDATE lose legitimately; in
    // that case acknowledge the durable terminal state instead of reporting a
    // retryable send failure for work the handler already executed.
    const [settled] = await db
      .select()
      .from(actionInvocations)
      .where(and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, invocation.id),
      ));
    if (settled) {
      return invocationAck(settled, {
        actionName,
        handlerAgentId: action.handlerAgentId,
        handlerNodeId: handlerAgent.locationNodeId,
      });
    }
  }

  // The agent CAS recorded dispatch before the frame. A handler can complete
  // that row before this response is built, and the ack returns that terminal row.
  if (dispatched.sent && dispatched.accepted) {
    const [current] = await db
      .select()
      .from(actionInvocations)
      .where(and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, invocation.id),
      ));
    if (current && !OPEN_INVOCATION_STATUSES.some((status) => status === current.status)) {
      return invocationAck(current, {
        actionName,
        handlerAgentId: action.handlerAgentId,
        handlerNodeId: handlerAgent.locationNodeId,
      });
    }
  }

  if (!dispatched.sent) {
    if (invocationId !== undefined) {
      // A keyed claim must stay consistent with its replays. Re-read it so a
      // takeover that raced the last-moment adapter gate is observed here (a
      // row it already failed throws its own error) instead of this request
      // and its replay disagreeing on the pre-send outcome. A row still open
      // at the deadline is handed back for classification below rather than
      // reported as a retryable idempotency stall.
      await waitForInvocationReplayOutcome(
        db,
        workspaceId,
        invocation,
        { acceptDispatchStarted: true, onDeadline: 'return' },
      );
    }
    // The host adapter could not deliver to the handler. A hosted adapter can
    // only learn that from the send itself, so the pre-dispatch liveness gate
    // above could not catch it. Resolve it the same way that gate would. The
    // failure is conditional on the row still being open AND never dispatched:
    // a handler that reconnected in the meantime may have had this very row
    // dispatched by `drainNodeInvocations`, and overwriting a live dispatch
    // with `handler_unavailable` would fail the caller while the handler runs
    // the action.
    const failed = await failNeverDispatchedInvocation(
      db,
      workspaceId,
      invocation.id,
      'handler_unavailable',
    );
    if (failed) {
      throw codedError(
        `Action "${actionName}" handler "${handlerAgent.name}" has no live connection`,
        'handler_unavailable',
        503,
      );
    }
    // Someone else owns the row now: a dispatcher on handler reconnect, or a
    // takeover that already failed it. Report that outcome rather than this
    // request's failed send.
    const [current] = await db
      .select()
      .from(actionInvocations)
      .where(and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, invocation.id),
      ));
    if (!current || current.status === 'failed') {
      throw codedError(
        'Action invocation failed before provider dispatch completed',
        current?.error ?? 'handler_unavailable',
        503,
      );
    }
    return invocationAck(current, {
      actionName,
      handlerAgentId: action.handlerAgentId,
      handlerNodeId: handlerAgent.locationNodeId,
    });
  }

  return {
    invocation_id: invocation.id,
    action_name: actionName,
    handler_agent_id: action.handlerAgentId,
    handler_node_id: handlerAgent.locationNodeId,
    dispatched_node_id: dispatched.accepted ? handlerAgent.locationNodeId : null,
    input: recordInput(invocation.input),
    status: dispatched.accepted ? (dispatched.pending ? 'pending' : 'dispatched') : 'pending',
    ...requesterFields(invocation),
    created_at: invocation.createdAt.toISOString(),
  };
}

function publicInvocation(row: InvocationRow) {
  return {
    invocation_id: row.id,
    action_name: row.actionName,
    caller_id: row.callerId,
    caller_name: row.callerName,
    ...requesterFields(row),
    input: row.input,
    output: row.output,
    status: row.status,
    error: row.error,
    duration_ms: row.durationMs,
    dispatched_node_id: row.dispatchedNodeId,
    dispatched_at: row.dispatchedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    completed_at: row.completedAt?.toISOString() ?? null,
    ...(row.taskState ? { task_execution: taskExecution(row) } : {}),
  };
}

async function completeReleaseNodeInvocation(
  db: Db,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  invocation: Pick<InvocationRow, 'id' | 'actionName' | 'input'>,
  data: { output?: unknown },
  deps?: InvocationCompletionDeps,
  registry?: NodeConnectionRegistry,
): Promise<ReturnType<typeof publicInvocation> | null> {
  const input = recordInput(invocation.input);
  const name = typeof input.name === 'string' ? input.name : null;
  const persistedTokenHash = input.expected_token_hash;
  const expectedTokenHash = typeof persistedTokenHash === 'string'
    && AGENT_TOKEN_HASH_PATTERN.test(persistedTokenHash)
    ? persistedTokenHash
    : null;
  const expectedAgentId = releaseExpectedAgentId(input);
  if (!name || (persistedTokenHash !== undefined && !expectedTokenHash && !expectedAgentId)) {
    const [failed] = await db
      .update(actionInvocations)
      .set({
        status: 'failed',
        error: expectedAgentId ? RELEASE_IDENTITY_MISMATCH_CODE : RELEASE_GENERATION_CONFLICT_CODE,
        completedAt: new Date(),
        spawnReservedAt: null,
      })
      .where(and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, invocation.id),
        eq(actionInvocations.dispatchedNodeId, nodeId),
        eq(actionInvocations.dispatchedProvider, providerName),
        inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      ))
      .returning();
    return failed ? publicInvocation(failed) : null;
  }

  const [agent] = await db
    .select()
    .from(agents)
    .where(and(
      eq(agents.workspaceId, workspaceId),
      eq(agents.name, name),
      ...(expectedAgentId ? [eq(agents.id, expectedAgentId)] : []),
    ));
  if (!agent) {
    const [failed] = await db
      .update(actionInvocations)
      .set({
        status: 'failed',
        error: expectedAgentId ? RELEASE_IDENTITY_MISMATCH_CODE : RELEASE_GENERATION_CONFLICT_CODE,
        completedAt: new Date(),
        spawnReservedAt: null,
      })
      .where(and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, invocation.id),
        eq(actionInvocations.dispatchedNodeId, nodeId),
        eq(actionInvocations.dispatchedProvider, providerName),
        inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      ))
      .returning();
    return failed ? publicInvocation(failed) : null;
  }

  const completedAt = new Date();
  const generationStillCurrent = releaseGenerationStillCurrent(
    workspaceId,
    agent.id,
    expectedTokenHash,
    expectedAgentId,
  );
  const activeBindingStillCurrent = sql`EXISTS (
    SELECT 1 FROM ${agentNodeBindings}
    WHERE ${agentNodeBindings.workspaceId} = ${workspaceId}
      AND ${agentNodeBindings.agentId} = ${agent.id}
      AND ${agentNodeBindings.nodeId} = ${nodeId}
      AND ${agentNodeBindings.status} = 'active'
  )`;
  const invocationIsOpen = sql`EXISTS (
    SELECT 1 FROM ${actionInvocations}
    WHERE ${actionInvocations.workspaceId} = ${workspaceId}
      AND ${actionInvocations.id} = ${invocation.id}
      AND ${actionInvocations.dispatchedNodeId} = ${nodeId}
      AND ${actionInvocations.dispatchedProvider} = ${providerName}
      AND ${actionInvocations.status} IN ('pending', 'dispatched', 'invoked')
  )`;
  const invocationCompleted = sql`EXISTS (
    SELECT 1 FROM ${actionInvocations}
    WHERE ${actionInvocations.workspaceId} = ${workspaceId}
      AND ${actionInvocations.id} = ${invocation.id}
      AND ${actionInvocations.dispatchedNodeId} = ${nodeId}
      AND ${actionInvocations.dispatchedProvider} = ${providerName}
      AND ${actionInvocations.status} = 'completed'
  )`;
  const releaseCanApply = sql`(${generationStillCurrent}) AND (${activeBindingStillCurrent})`;
  const releasedName = releasedAgentName(agent.name, agent.id);
  const releasedTokenHash = await sha256Hex(`released:${agent.id}:${randomHex(16)}`);
  let successIndex = -1;
  let deviceDeleteIndex = -1;

  const results = await runAtomicWrites(db, (writeDb) => {
    const writes: AtomicWrite[] = [];

    // Settle conflicts before lifecycle mutations. Every statement belongs
    // to one required transaction or atomic batch, including legacy releases
    // without an explicit identity or token guard.
    writes.push(writeDb
      .update(actionInvocations)
      .set({
        status: 'failed',
        error: expectedAgentId ? RELEASE_IDENTITY_MISMATCH_CODE : RELEASE_GENERATION_CONFLICT_CODE,
        completedAt,
        spawnReservedAt: null,
      })
      .where(and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, invocation.id),
        eq(actionInvocations.dispatchedNodeId, nodeId),
        eq(actionInvocations.dispatchedProvider, providerName),
        inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
        sql`NOT (${releaseCanApply})`,
      ))
      .returning());

    writes.push(writeDb
      .update(nodes)
      .set({
        activeAgents: sql`CASE WHEN ${nodes.activeAgents} > 0 THEN ${nodes.activeAgents} - 1 ELSE 0 END`,
      })
      .where(and(
        eq(nodes.workspaceId, workspaceId),
        eq(nodes.id, nodeId),
        invocationIsOpen,
        generationStillCurrent,
        activeBindingStillCurrent,
      )));

    writes.push(writeDb
      .update(agentNodeBindings)
      .set({ status: 'inactive', updatedAt: completedAt })
      .where(and(
        eq(agentNodeBindings.workspaceId, workspaceId),
        eq(agentNodeBindings.agentId, agent.id),
        eq(agentNodeBindings.nodeId, nodeId),
        eq(agentNodeBindings.status, 'active'),
        invocationIsOpen,
        generationStillCurrent,
      )));

    if (input.delete_agent === true) {
      writes.push(writeDb
        .delete(channelMembers)
        .where(and(
          eq(channelMembers.agentId, agent.id),
          invocationIsOpen,
          generationStillCurrent,
        )));
      writes.push(writeDb
        .delete(dmParticipants)
        .where(and(
          eq(dmParticipants.agentId, agent.id),
          invocationIsOpen,
          generationStillCurrent,
        )));
    }

    successIndex = writes.length;
    writes.push(writeDb
      .update(actionInvocations)
      .set({
        output: data.output ?? null,
        error: null,
        status: 'completed',
        completedAt,
        spawnReservedAt: null,
      })
      .where(and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, invocation.id),
        eq(actionInvocations.dispatchedNodeId, nodeId),
        eq(actionInvocations.dispatchedProvider, providerName),
        inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
        generationStillCurrent,
      ))
      .returning());

    const currentAgent = and(
      eq(agents.workspaceId, workspaceId),
      eq(agents.id, agent.id),
      eq(agents.name, name),
      ...(expectedTokenHash ? [eq(agents.tokenHash, expectedTokenHash)] : []),
      invocationCompleted,
    );
    if (input.delete_agent === true) {
      // Settle while the release generation is still current. The tombstone
      // update below intentionally rotates its token and name, after which the
      // same generation predicate must no longer match.
      writes.push(buildDeadLetterReleasedAgentDeliveriesWrite(
        writeDb,
        workspaceId,
        agent.id,
        completedAt,
        and(invocationCompleted, generationStillCurrent),
      ));
      // A tombstone keeps the agent row so the FK cascade never fires: drop
      // any per-device tokens while the release generation is still current.
      deviceDeleteIndex = writes.length;
      writes.push(writeDb
        .delete(agentDeviceTokens)
        .where(and(
          eq(agentDeviceTokens.workspaceId, workspaceId),
          eq(agentDeviceTokens.agentId, agent.id),
          invocationCompleted,
          generationStillCurrent,
        ))
        .returning({ tokenHash: agentDeviceTokens.tokenHash }));
      writes.push(writeDb
        .update(agents)
        .set({
          name: releasedName,
          canonicalName: null,
          handle: `@${releasedName}`,
          status: RELEASED_AGENT_STATUS,
          tokenHash: releasedTokenHash,
          previousTokenHash: null,
          previousTokenExpiresAt: null,
          locationType: 'self_connected',
          locationNodeId: null,
          lastSeen: completedAt,
          metadata: sqlx.jsonMerge(writeDb, sql`COALESCE(${agents.metadata}, '{}')`, sql`${JSON.stringify({
            release: {
              reason: typeof input.reason === 'string' ? input.reason : null,
              released_at: completedAt.toISOString(),
              previous_name: agent.name,
            },
          })}`),
        })
        .where(currentAgent));
    } else {
      const existingMetadata = agent.metadata ?? {};
      const { spawn: _spawn, cli: _cli, ...restMetadata } = existingMetadata;
      writes.push(writeDb
        .update(agents)
        .set({
          status: 'offline',
          locationType: 'self_connected',
          locationNodeId: null,
          lastSeen: completedAt,
          metadata: {
            ...restMetadata,
            release: {
              reason: typeof input.reason === 'string' ? input.reason : null,
              released_at: completedAt.toISOString(),
            },
          },
        })
        .where(currentAgent));
    }

    if (input.delete_agent === true) {
      // Deleting the implicit node clears action_invocations.dispatched_node_id
      // via its FK. Do this only after the owned completion and agent CAS have
      // both succeeded, or their node predicates could no longer match.
      writes.push(writeDb
        .delete(nodes)
        .where(and(
          eq(nodes.workspaceId, workspaceId),
          eq(nodes.id, `node_direct_${agent.id}`),
          sql`EXISTS (
            SELECT 1 FROM ${actionInvocations}
            WHERE ${actionInvocations.workspaceId} = ${workspaceId}
              AND ${actionInvocations.id} = ${invocation.id}
              AND ${actionInvocations.status} = 'completed'
          )`,
        )));
    }

    return writes;
  }, { requireAtomic: true });

  const completed = results[successIndex] as InvocationRow[];
  const generationConflict = results[0] as InvocationRow[];
  const settled = completed[0] ?? generationConflict[0];
  if (!settled) return null;

  if (completed[0]) {
    const deletedDeviceHashes = deviceDeleteIndex >= 0
      ? (results[deviceDeleteIndex] as Array<{ tokenHash: string }>).map((row) => row.tokenHash)
      : [];
    if (deletedDeviceHashes.length > 0) forgetDeviceLiveness(deletedDeviceHashes);
    if (input.delete_agent === true && registry) {
      const directNodeId = `node_direct_${agent.id}`;
      // Completing on the agent's own direct node may run inside its
      // `serializeNodeOp` lock — avoid awaiting disconnect synchronously so
      // closing a provider-attached socket cannot deadlock on the same lock.
      const disconnect = disconnectFencedNode(registry, workspaceId, directNodeId);
      if (nodeId === directNodeId) {
        void disconnect.catch((err) => {
          console.warn('[action.release] direct device disconnect failed', {
            workspaceId,
            agentId: agent.id,
            message: err instanceof Error ? err.message : String(err),
          });
        });
      } else {
        await disconnect;
      }
    }
    await invalidateDirectPresence(db, workspaceId, [agent.id]);
  }
  if (completed[0] && deps) {
    await emitAgentExitedEffects(deps, workspaceId, {
      agentId: agent.id,
      agentName: agent.name,
      nodeId,
      invocationId: fleetInvocationId(agent.metadata),
      reason: 'released',
    });
  }
  return publicInvocation(settled);
}

async function dispatchNodeAttempt(
  db: Db,
  workspaceId: string,
  invocationId: string,
  nodeId: string,
  opts: {
    providerName: string;
    pending?: boolean;
    retryAfterAt?: Date | null;
    reservationHeld?: boolean;
    skipIncrementAttempts?: boolean;
    expectedAction?: {
      id: string;
      name: string;
      handlerAgentId?: string;
    };
    /** Selected retry target; differs from expectedAction.id during a valid failover. */
    targetActionId?: string;
    /**
     * Exclusive pre-send claim. The update matches this observed status,
     * deadline, and attempt count. `retryAfterAt` is the deadline to store,
     * already chosen by `exclusiveClaimWrite`.
     */
    claim?: {
      status: InvocationClaimStatus;
      retryAfterAt: Date | null;
      dispatchAttempts: number;
      /**
       * Hold the caller is reusing. The claim loses when a retry has already
       * cleared this timestamp and released the slot.
       */
      spawnReservedAt?: Date;
    };
    /** Reject a stale lost-node rescheduler after any newer dispatch mutation. */
    expectedNodeLivenessRevision?: number;
  },
) {
  const stateFields = opts.pending
    ? { status: 'pending' as const, dispatchedAt: null, retryAfterAt: opts.retryAfterAt ?? null }
    : dispatchedStateFields({ retryAfterAt: opts.retryAfterAt });
  const attemptFields = opts.skipIncrementAttempts
    ? {}
    : {
      attemptedNodeIds: sqlx.jsonAppend(db, sql`COALESCE(${actionInvocations.attemptedNodeIds}, '[]')`, sql`${nodeId}`, 'text'),
      dispatchAttempts: sql`COALESCE(${actionInvocations.dispatchAttempts}, 0) + 1`,
    };
  const [updated] = await db
    .update(actionInvocations)
    .set({
      ...stateFields,
      // The first selected target is part of the immutable 201 response. Keep
      // it even when this invocation is later rescheduled to a different node.
      handlerNodeId: sql`COALESCE(${actionInvocations.handlerNodeId}, ${nodeId})`,
      dispatchedNodeId: nodeId,
      dispatchedProvider: opts.providerName,
      spawnReservedAt: opts.reservationHeld ? new Date() : null,
      ...(opts.targetActionId ? { actionId: opts.targetActionId } : {}),
      ...attemptFields,
    })
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.id, invocationId),
      ...(opts.claim
        ? [
          eq(actionInvocations.status, opts.claim.status),
          retryAfterAtMatches(opts.claim.retryAfterAt),
          eq(actionInvocations.dispatchAttempts, opts.claim.dispatchAttempts),
          ...(opts.claim.spawnReservedAt
            ? [eq(actionInvocations.spawnReservedAt, opts.claim.spawnReservedAt)]
            : []),
        ]
        : [inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES)]),
      ...(opts.expectedNodeLivenessRevision !== undefined
        ? [eq(actionInvocations.nodeLivenessRevision, opts.expectedNodeLivenessRevision)]
        : []),
      ...(opts.expectedAction ? [
        eq(actionInvocations.invocationOrigin, 'registered_action'),
        eq(actionInvocations.actionId, opts.expectedAction.id),
        sql`EXISTS (
          SELECT 1 FROM ${actions}
          WHERE ${actions.workspaceId} = ${workspaceId}
            AND ${actions.id} = ${opts.expectedAction.id}
        )`,
        ...(opts.targetActionId || opts.expectedAction.handlerAgentId ? [
          registeredActionDispatchPredicate(db, {
            workspaceId,
            nodeId,
            providerName: opts.providerName,
            actionId: opts.targetActionId ?? opts.expectedAction.id,
            actionName: opts.expectedAction.name,
            handlerAgentId: opts.expectedAction.handlerAgentId,
          }),
        ] : []),
      ] : []),
    ))
    .returning();
  return !!updated;
}

/**
 * Drop a spawn claim whose frame was not accepted. The compare matches the
 * attempt count and deadline this claim wrote, so a failed older send cannot
 * reset a newer winner. Restore the observed attempt count, route, deadline,
 * and reservation token so the pending row is due for another sender.
 */
async function restoreUnsentSpawnClaim(
  db: Db,
  workspaceId: string,
  invocationId: string,
  claim: {
    dispatchAttempts: number;
    retryAfterAt: Date | null;
    restoreRetryAfterAt: Date | null;
    restoreDispatchAttempts: number;
    restoreDispatchedNodeId: string | null;
    /** Original token when reusing a hold; null when the caller releases its new slot. */
    restoreSpawnReservedAt: Date | null;
  },
): Promise<void> {
  await db
    .update(actionInvocations)
    .set({
      status: 'pending',
      dispatchedAt: null,
      dispatchedNodeId: claim.restoreDispatchedNodeId,
      spawnReservedAt: claim.restoreSpawnReservedAt,
      retryAfterAt: claim.restoreRetryAfterAt,
      dispatchAttempts: claim.restoreDispatchAttempts,
    })
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.id, invocationId),
      inArray(actionInvocations.status, ['pending', 'dispatched']),
      eq(actionInvocations.dispatchAttempts, claim.dispatchAttempts),
      retryAfterAtMatches(claim.retryAfterAt),
    ));
}

function registeredActionDispatchPredicate(db: object, args: {
  workspaceId: string;
  nodeId: string;
  providerName: string;
  actionId: string;
  actionName: string;
  handlerAgentId?: string;
}) {
  const handlerPredicate = args.handlerAgentId
    ? sql`AND ${actions.handlerAgentId} = ${args.handlerAgentId} AND ${actions.handlerNodeId} IS NULL`
    : sql`AND ${actions.handlerNodeId} = ${args.nodeId}
        AND COALESCE(${actions.handlerProvider}, ${DEFAULT_PROVIDER_NAME}) = ${args.providerName}`;
  return sql`EXISTS (
    SELECT 1 FROM ${actions}
    WHERE ${actions.workspaceId} = ${args.workspaceId}
      AND ${actions.id} = ${args.actionId}
      AND ${actions.name} = ${args.actionName}
      AND ${actions.isActive} = ${sqlx.bool(db, true)}
      ${handlerPredicate}
  )`;
}

async function claimRegisteredActionHandoff(
  db: Db,
  args: {
    workspaceId: string;
    invocationId: string;
    nodeId: string;
    providerName: string;
    expectedActionId: string;
    targetActionId?: string;
    actionName: string;
    pending: boolean;
    retryAfterAt?: Date | null;
    reservationHeld?: boolean;
    skipIncrementAttempts?: boolean;
    expectedNodeLivenessRevision?: number;
  },
): Promise<{ actionId: string; actionName: string; dispatchAttempts: number; taskState: InvocationRow['taskState'] } | null> {
  const claimedActionId = args.targetActionId ?? args.expectedActionId;
  const stateFields = args.pending
    ? { status: 'pending' as const, dispatchedAt: null, retryAfterAt: args.retryAfterAt ?? null }
    : dispatchedStateFields({ retryAfterAt: args.retryAfterAt });
  const attemptFields = args.skipIncrementAttempts
    ? {}
    : {
      attemptedNodeIds: sqlx.jsonAppend(db, sql`COALESCE(${actionInvocations.attemptedNodeIds}, '[]')`, sql`${args.nodeId}`, 'text'),
      dispatchAttempts: sql`COALESCE(${actionInvocations.dispatchAttempts}, 0) + 1`,
    };
  const [claimed] = await db
    .update(actionInvocations)
    // This CAS is the durable dispatch linearization point. Claim the exact
    // action generation, route, and attempt before awaiting the provider. A
    // retry may hand off between same-name registrations only while it owns the
    // source generation; a later rescheduler observes the new route instead of
    // sending the same attempt again.
    .set({
      ...stateFields,
      handlerNodeId: sql`COALESCE(${actionInvocations.handlerNodeId}, ${args.nodeId})`,
      dispatchedNodeId: args.nodeId,
      dispatchedProvider: args.providerName,
      spawnReservedAt: args.reservationHeld ? new Date() : null,
      actionId: claimedActionId,
      ...attemptFields,
    })
    .where(and(
      eq(actionInvocations.workspaceId, args.workspaceId),
      eq(actionInvocations.id, args.invocationId),
      eq(actionInvocations.invocationOrigin, 'registered_action'),
      eq(actionInvocations.actionId, args.expectedActionId),
      inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      ...(args.expectedNodeLivenessRevision !== undefined
        ? [eq(actionInvocations.nodeLivenessRevision, args.expectedNodeLivenessRevision)]
        : []),
      sql`NOT (
        ${actionInvocations.actionId} = ${claimedActionId}
        AND COALESCE(${actionInvocations.dispatchedNodeId}, '') = ${args.nodeId}
        AND COALESCE(${actionInvocations.dispatchedProvider}, ${DEFAULT_PROVIDER_NAME}) = ${args.providerName}
        AND ${actionInvocations.status} IN ('dispatched', 'invoked')
      )`,
      sql`EXISTS (
        SELECT 1 FROM ${actions}
        WHERE ${actions.workspaceId} = ${args.workspaceId}
          AND ${actions.id} = ${args.expectedActionId}
      )`,
      ...(args.targetActionId ? [registeredActionDispatchPredicate(db, {
        workspaceId: args.workspaceId,
        nodeId: args.nodeId,
        providerName: args.providerName,
        actionId: args.targetActionId,
        actionName: args.actionName,
      })] : []),
    ))
    .returning({
      actionId: actionInvocations.actionId,
      actionName: actionInvocations.actionName,
      dispatchAttempts: actionInvocations.dispatchAttempts,
      taskState: actionInvocations.taskState,
    });
  return claimed?.actionId ? {
    actionId: claimed.actionId,
    actionName: claimed.actionName,
    dispatchAttempts: claimed.dispatchAttempts,
    taskState: claimed.taskState,
  } : null;
}

async function bindInvocationToRegisteredNodeAction(
  db: Db,
  args: {
    workspaceId: string;
    invocationId: string;
    nodeId: string;
    providerName: string;
    actionId: string;
    actionName: string;
  },
): Promise<boolean> {
  const [bound] = await db
    .update(actionInvocations)
    .set({ actionId: args.actionId, invocationOrigin: 'registered_action' })
    .where(and(
      eq(actionInvocations.workspaceId, args.workspaceId),
      eq(actionInvocations.id, args.invocationId),
      eq(actionInvocations.invocationOrigin, 'builtin'),
      isNull(actionInvocations.actionId),
      inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      eq(actionInvocations.dispatchAttempts, 0),
      registeredActionDispatchPredicate(db, args),
    ))
    .returning({ id: actionInvocations.id });
  return !!bound;
}

async function settleDeletedRegisteredAction(
  db: Db,
  workspaceId: string,
  invocationId: string,
  expectedNodeLivenessRevision?: number,
): Promise<InvocationRow | undefined> {
  // A failed handoff can also mean another dispatcher already advanced the
  // same invocation to a different live action. Fail only the FK-null state
  // that proves pruning won; never clobber that concurrent dispatch winner.
  const [failed] = await db
    .update(actionInvocations)
    .set({
      status: 'failed',
      error: 'action_deleted',
      completedAt: new Date(),
      spawnReservedAt: null,
    })
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.id, invocationId),
      eq(actionInvocations.invocationOrigin, 'registered_action'),
      isNull(actionInvocations.actionId),
      or(
        isNull(actionInvocations.providerAcceptedAttempt),
        sql`${actionInvocations.providerAcceptedAttempt} <> ${actionInvocations.dispatchAttempts}`,
      ),
      inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      ...(expectedNodeLivenessRevision !== undefined
        ? [eq(actionInvocations.nodeLivenessRevision, expectedNodeLivenessRevision)]
        : []),
    ))
    .returning();
  if (failed) return failed;
  const [settled] = await db
    .select()
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.id, invocationId),
    ));
  return settled;
}

async function settleRegisteredActionSendFailure(
  db: Db,
  args: {
    workspaceId: string;
    invocationId: string;
    nodeId: string;
    providerName: string;
    actionId: string;
    dispatchAttempts: number;
  },
): Promise<InvocationRow | undefined> {
  const [failed] = await db
    .update(actionInvocations)
    .set({ status: 'failed', error: 'node_dispatch_unavailable', completedAt: new Date() })
    .where(and(
      eq(actionInvocations.workspaceId, args.workspaceId),
      eq(actionInvocations.id, args.invocationId),
      eq(actionInvocations.invocationOrigin, 'registered_action'),
      eq(actionInvocations.actionId, args.actionId),
      eq(actionInvocations.dispatchedNodeId, args.nodeId),
      eq(actionInvocations.dispatchedProvider, args.providerName),
      eq(actionInvocations.dispatchAttempts, args.dispatchAttempts),
      inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
    ))
    .returning();
  return failed ?? settleDeletedRegisteredAction(db, args.workspaceId, args.invocationId);
}

async function snapshotInvocationHandlerNode(
  db: Db,
  workspaceId: string,
  invocationId: string,
  nodeId: string,
  expectedNodeLivenessRevision?: number,
): Promise<boolean> {
  const [updated] = await db
    .update(actionInvocations)
    .set({
      handlerNodeId: sql`COALESCE(${actionInvocations.handlerNodeId}, ${nodeId})`,
    })
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.id, invocationId),
      inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      ...(expectedNodeLivenessRevision !== undefined
        ? [eq(actionInvocations.nodeLivenessRevision, expectedNodeLivenessRevision)]
        : []),
    ))
    .returning({ id: actionInvocations.id });
  return !!updated;
}

/**
 * Transition a drained offline-queue invocation into the live `dispatched` state
 * once its queued `action.invoke` frame is actually delivered on node
 * reconnect/drain. Reuses the same dispatched-state fields as the live dispatch
 * path (stamping `dispatchedAt` and `retryAfterAt`) so the dispatch-timeout sweep
 * and reschedule cover drained invocations. This is the SAME attempt that was
 * queued, so `dispatchAttempts`/`attemptedNodeIds` are intentionally left intact.
 * Guarded on the invocation still being `pending` on this node so a completion or
 * reschedule that raced the drain is never clobbered.
 */
export async function markDrainedInvocationDispatched(
  db: Db,
  workspaceId: string,
  invocationId: string,
  nodeId: string,
): Promise<boolean> {
  const [updated] = await db
    .update(actionInvocations)
    .set(dispatchedStateFields({ retryAfterAt: new Date(Date.now() + ACTION_DISPATCH_TIMEOUT_MS) }))
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.id, invocationId),
      eq(actionInvocations.dispatchedNodeId, nodeId),
      eq(actionInvocations.status, 'pending'),
    ))
    .returning({ id: actionInvocations.id });
  return !!updated;
}

async function dispatchNodeInvocation(args: {
  db: Db;
  registry: NodeConnectionRegistry;
  workspaceId: string;
  invocationId: string;
  nodeId: string;
  /** Provider connection that owns this dispatch attempt. */
  providerName: string;
  action: string;
  input: Record<string, unknown>;
  agent?: { id: string; name: string } | null;
  /** Durable registered-action identity; null is reserved for built-in protocols. */
  actionId: string | null;
  /** Original invocation identity; retry placement must never replace it by name. */
  expectedActionId?: string | null;
  /** Immutable provenance; unlike actionId, this survives action-row pruning. */
  invocationOrigin: InvocationRow['invocationOrigin'];
  pending?: boolean;
  retryAfterAt?: Date | null;
  reservationHeld?: boolean;
  skipIncrementAttempts?: boolean;
  /** Status observed on the row this call is claiming. Absent means `pending`. */
  claimStatus?: InvocationClaimStatus;
  /** Deadline observed on that row. Absent means unset. */
  observedRetryAfterAt?: Date | null;
  /** Attempt count observed on that row. Absent means zero. */
  observedDispatchAttempts?: number;
  /** `dispatched_node_id` observed on that row. Absent means unset. */
  observedDispatchedNodeId?: string | null;
  /**
   * The caller reused a capacity hold it will not release if this send fails.
   * Restoring the claim must restore the original `spawn_reserved_at` token.
   */
  preserveSpawnReservation?: boolean;
  /**
   * `spawn_reserved_at` observed with a reused hold. The pre-send claim
   * matches it, so a retry that already released the slot cannot lose the
   * race to a drain that skipped reserving another one.
   */
  observedSpawnReservedAt?: Date | null;
  expectedNodeLivenessRevision?: number;
}): Promise<{
  accepted: boolean;
  pending: boolean;
  sent: boolean;
  /** The send threw after the claim. The frame may have left; do not re-queue it. */
  sendOutcomeUnknown?: boolean;
  /**
   * The claim wrote `spawnReservedAt` and restoring that claim did not commit.
   * The slot is still counted. Callers must not release it; a later sweep
   * releases the marker once.
   */
  reservationStillHeld?: boolean;
  settled?: InvocationRow;
}> {
  const guardedReleaseHash = args.invocationOrigin === 'builtin' && isReleaseInvocation(args.action)
    ? releaseExpectedTokenHash(args.input)
    : null;
  const guardedReleaseAgentId = args.invocationOrigin === 'builtin' && isReleaseInvocation(args.action)
    ? releaseExpectedAgentId(args.input)
    : null;
  const releaseConflictCode = guardedReleaseAgentId
    ? RELEASE_IDENTITY_MISMATCH_CODE
    : RELEASE_GENERATION_CONFLICT_CODE;
  if (guardedReleaseHash || guardedReleaseAgentId) {
    const name = typeof args.input.name === 'string' ? args.input.name : '';
    const [current] = await args.db
      .select({ id: agents.id })
      .from(agents)
      .where(and(
        eq(agents.workspaceId, args.workspaceId),
        eq(agents.name, name),
        ...(guardedReleaseHash ? [eq(agents.tokenHash, guardedReleaseHash)] : []),
        ...(guardedReleaseAgentId ? [eq(agents.id, guardedReleaseAgentId)] : []),
        sql`EXISTS (
            SELECT 1 FROM ${agentNodeBindings}
            WHERE ${agentNodeBindings.workspaceId} = ${args.workspaceId}
              AND ${agentNodeBindings.agentId} = ${agents.id}
              AND ${agentNodeBindings.nodeId} = ${args.nodeId}
              AND ${agentNodeBindings.status} = 'active'
          )`,
      ));
    if (!current) {
      await args.db
        .update(actionInvocations)
        .set({
          status: 'failed',
          error: releaseConflictCode,
          completedAt: new Date(),
        })
        .where(and(
          eq(actionInvocations.workspaceId, args.workspaceId),
          eq(actionInvocations.id, args.invocationId),
          inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
        ));
      return { accepted: false, pending: false, sent: false };
    }
    if (!args.registry.sendAuthorizedActionToProvider) {
      await args.db
        .update(actionInvocations)
        .set({
          status: 'failed',
          error: 'node_dispatch_unavailable',
          completedAt: new Date(),
        })
        .where(and(
          eq(actionInvocations.workspaceId, args.workspaceId),
          eq(actionInvocations.id, args.invocationId),
          inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
        ));
      return { accepted: false, pending: false, sent: false };
    }
  }

  type ActionInvokeFrame = {
    v: 1; type: 'action.invoke'; invocation_id: string; action: string;
    agent_id?: string; agent_name?: string; input: ReturnType<typeof toFleetWireJson>;
    task_execution?: ReturnType<typeof taskExecution>;
  };
  const frame: ActionInvokeFrame = {
    v: 1 as const,
    type: 'action.invoke' as const,
    invocation_id: args.invocationId,
    action: args.action,
    ...(args.agent ? { agent_id: args.agent.id, agent_name: args.agent.name } : {}),
    input: toFleetWireJson(args.input),
  };
  // Agent-hosted createInvocation() already persisted the immutable handler
  // node. Avoid another awaited DB write after handler revalidation; the socket
  // owner performs the last-moment gate below immediately before the send.
  const snapshotted = args.agent
    ? true
    : await snapshotInvocationHandlerNode(
        args.db,
        args.workspaceId,
        args.invocationId,
        args.nodeId,
        args.expectedNodeLivenessRevision,
      );
  if (!snapshotted) return { accepted: false, pending: false, sent: false };
  const connectedBefore = args.registry.isProviderConnected(args.workspaceId, args.nodeId, args.providerName);
  const pending = !!args.pending || !connectedBefore;
  const claimStatus = args.claimStatus ?? 'pending';
  const observedRetryAfterAt = args.observedRetryAfterAt ?? null;
  const observedDispatchAttempts = args.observedDispatchAttempts ?? 0;
  const claimWrite = exclusiveClaimWrite({
    observedStatus: claimStatus,
    observedRetryAfterAt,
    observedDispatchAttempts,
    nextStatus: pending ? 'pending' : 'dispatched',
    nextRetryAfterAt: args.retryAfterAt ?? null,
    incrementAttempts: !args.skipIncrementAttempts,
  });
  const expectedActionId = args.invocationOrigin === 'registered_action'
    ? (args.expectedActionId ?? args.actionId)
    : null;
  let registeredNodeClaim: { actionId: string; actionName: string; dispatchAttempts: number; taskState: InvocationRow['taskState'] } | null = null;
  if (args.invocationOrigin === 'registered_action' && !args.agent) {
    registeredNodeClaim = expectedActionId
      ? await claimRegisteredActionHandoff(args.db, {
        workspaceId: args.workspaceId,
        invocationId: args.invocationId,
        nodeId: args.nodeId,
        providerName: args.providerName,
        expectedActionId,
        targetActionId: args.actionId ?? undefined,
        actionName: args.action,
        pending,
        retryAfterAt: args.retryAfterAt,
        reservationHeld: args.reservationHeld,
        skipIncrementAttempts: args.skipIncrementAttempts,
        expectedNodeLivenessRevision: args.expectedNodeLivenessRevision,
      })
      : null;
    if (!registeredNodeClaim) {
      const settled = await settleDeletedRegisteredAction(
        args.db,
        args.workspaceId,
        args.invocationId,
        args.expectedNodeLivenessRevision,
      );
      return { accepted: false, pending: false, sent: false, settled };
    }
  }
  if (registeredNodeClaim?.taskState) {
    frame.task_execution = taskExecution({ id: args.invocationId, ...registeredNodeClaim });
  }
  // Native spawn has no registered handoff. Claim before the frame so a
  // concurrent drain and sweep cannot both send. The claim matches the
  // observed status, so a dispatched timeout retry can win, and it changes
  // the attempt count or the deadline so a second scheduler loses. Success
  // does not update the row again.
  const nativeSpawnSend = isSpawnInvocation(args.action) && !args.agent && !registeredNodeClaim;
  let nativeSpawnClaimed = false;
  if (nativeSpawnSend) {
    try {
      nativeSpawnClaimed = await dispatchNodeAttempt(
        args.db,
        args.workspaceId,
        args.invocationId,
        args.nodeId,
        {
          pending,
          providerName: args.providerName,
          retryAfterAt: claimWrite.retryAfterAt,
          reservationHeld: args.reservationHeld,
          skipIncrementAttempts: args.skipIncrementAttempts,
          expectedNodeLivenessRevision: args.expectedNodeLivenessRevision,
          claim: {
            status: claimStatus,
            retryAfterAt: observedRetryAfterAt,
            dispatchAttempts: observedDispatchAttempts,
            ...(args.preserveSpawnReservation && args.observedSpawnReservedAt
              ? { spawnReservedAt: args.observedSpawnReservedAt }
              : {}),
          },
        },
      );
    } catch {
      // The claim write did not commit: no frame left, and the row has no
      // reservation marker for a later sweep to release. A false result lets
      // the caller return the slot it already reserved and leave the
      // invocation pending for another sender.
      return { accepted: false, pending: false, sent: false };
    }
  }
  if (nativeSpawnSend && !nativeSpawnClaimed) {
    return { accepted: false, pending: false, sent: false };
  }
  const restoreSpawnClaim = () => restoreUnsentSpawnClaim(
    args.db,
    args.workspaceId,
    args.invocationId,
    {
      dispatchAttempts: claimWrite.dispatchAttempts,
      retryAfterAt: claimWrite.retryAfterAt,
      restoreRetryAfterAt: observedRetryAfterAt,
      restoreDispatchAttempts: observedDispatchAttempts,
      restoreDispatchedNodeId: args.observedDispatchedNodeId ?? null,
      restoreSpawnReservedAt: args.preserveSpawnReservation ? args.observedSpawnReservedAt ?? null : null,
    },
  );
  // A failed restore leaves the marker set. Returning the slot as well lets
  // the timeout sweep release it a second time.
  const restoreSpawnClaimOrHold = async (): Promise<boolean> => {
    try {
      await restoreSpawnClaim();
      return false;
    } catch {
      return true;
    }
  };
  let sent = false;
  try {
    sent = args.agent && args.actionId
      ? await (args.registry.sendAuthorizedActionToProvider?.(
          args.workspaceId,
          args.nodeId,
          args.providerName,
          frame,
          {
            kind: 'agent-action-v1',
            invocationId: args.invocationId,
            actionId: args.actionId,
            handlerAgentId: args.agent.id,
            recordAttempt: !args.skipIncrementAttempts,
            pending,
            retryAfterAt: claimWrite.retryAfterAt,
            claimStatus,
            observedRetryAfterAt,
            observedDispatchAttempts,
            reservationHeld: !!args.reservationHeld,
            ...(args.expectedNodeLivenessRevision !== undefined
              ? { expectedNodeLivenessRevision: args.expectedNodeLivenessRevision }
              : {}),
          },
        ) ?? false)
      : registeredNodeClaim
        ? await (args.registry.sendAuthorizedActionToProvider?.(
            args.workspaceId,
            args.nodeId,
            args.providerName,
            frame,
            {
              kind: 'registered-node-action-v2',
              invocationId: args.invocationId,
              actionId: registeredNodeClaim.actionId,
              dispatchAttempt: registeredNodeClaim.dispatchAttempts,
              invocationActionName: registeredNodeClaim.actionName,
              actionName: args.action,
            },
          ) ?? false)
        : guardedReleaseHash || guardedReleaseAgentId
          ? await (args.registry.sendAuthorizedActionToProvider?.(
              args.workspaceId,
              args.nodeId,
              args.providerName,
              frame,
              {
                kind: 'release-generation-v1',
                invocationId: args.invocationId,
                agentName: typeof args.input.name === 'string' ? args.input.name : '',
                ...(guardedReleaseHash && guardedReleaseAgentId
                  ? { expectedTokenHash: guardedReleaseHash, expectedAgentId: guardedReleaseAgentId }
                  : guardedReleaseHash
                    ? { expectedTokenHash: guardedReleaseHash }
                    : { expectedAgentId: guardedReleaseAgentId! }),
              },
            ) ?? false)
          : await args.registry.sendToProvider(
              args.workspaceId,
              args.nodeId,
              args.providerName,
              frame,
            );
  } catch (error) {
    // A thrown send never reached the false-result path. Restore only this
    // claim, then report a false result so the caller releases the capacity
    // it reserved. The outcome is unknown, so callers must not queue another
    // send. Registered-action crashes still propagate: their claim has to stay
    // in place for the keyed replay.
    if (nativeSpawnClaimed) {
      const reservationStillHeld = await restoreSpawnClaimOrHold();
      return {
        accepted: false,
        pending: false,
        sent: false,
        sendOutcomeUnknown: true,
        ...(reservationStillHeld ? { reservationStillHeld: true } : {}),
      };
    }
    throw error;
  }

  if (!sent && nativeSpawnClaimed) {
    const reservationStillHeld = await restoreSpawnClaimOrHold();
    if (reservationStillHeld) {
      return { accepted: false, pending: false, sent: false, reservationStillHeld: true };
    }
  }
  if (!sent && (guardedReleaseHash || guardedReleaseAgentId)) {
    // An adapter compiled against the older owner-authorization contract may
    // expose the method but reject the new proof kind. Settle any still-open
    // row before the caller considers local fallback, so a guarded delete can
    // never degrade to an unguarded lifecycle mutation.
    await args.db
      .update(actionInvocations)
      .set({
        status: 'failed',
        error: 'node_dispatch_unavailable',
        completedAt: new Date(),
      })
      .where(and(
        eq(actionInvocations.workspaceId, args.workspaceId),
        eq(actionInvocations.id, args.invocationId),
        inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      ));
  }
  if (!sent) {
    if (registeredNodeClaim) {
      const settled = await settleRegisteredActionSendFailure(args.db, {
        workspaceId: args.workspaceId,
        invocationId: args.invocationId,
        nodeId: args.nodeId,
        providerName: args.providerName,
        actionId: registeredNodeClaim.actionId,
        dispatchAttempts: registeredNodeClaim.dispatchAttempts,
      });
      return { accepted: false, pending: false, sent: false, settled };
    }
    return { accepted: false, pending: false, sent: false };
  }

  // Registered node-action and native-spawn state was committed by the
  // pre-send claim. Agent-action state was committed by the socket owner's
  // authorization CAS, then re-read below in case the handler already finished.
  // Do not write either generation again after the frame is accepted.
  if (registeredNodeClaim || nativeSpawnClaimed) {
    return { accepted: true, pending, sent: true };
  }
  if (args.agent && args.actionId) {
    const [settled] = await args.db
      .select()
      .from(actionInvocations)
      .where(and(
        eq(actionInvocations.workspaceId, args.workspaceId),
        eq(actionInvocations.id, args.invocationId),
      ));
    if (settled && !OPEN_INVOCATION_STATUSES.some((status) => status === settled.status)) {
      return { accepted: false, pending: false, sent: true, settled };
    }
    return { accepted: true, pending, sent: true };
  }

  const finalExpectedActionId = expectedActionId;
  const accepted = await dispatchNodeAttempt(
      args.db,
      args.workspaceId,
      args.invocationId,
      args.nodeId,
      {
        pending,
        providerName: args.providerName,
        retryAfterAt: args.retryAfterAt,
        reservationHeld: args.reservationHeld,
        skipIncrementAttempts: args.skipIncrementAttempts || !!args.agent,
        expectedAction: finalExpectedActionId
          ? {
            id: finalExpectedActionId,
            name: args.action,
            ...(args.agent ? { handlerAgentId: args.agent.id } : {}),
          }
          : undefined,
        targetActionId: args.agent || args.actionId
          ? finalExpectedActionId ?? undefined
          : undefined,
        expectedNodeLivenessRevision: args.expectedNodeLivenessRevision,
      },
    );
  if (!accepted && args.invocationOrigin === 'registered_action') {
    const settled = await settleDeletedRegisteredAction(
      args.db,
      args.workspaceId,
      args.invocationId,
      args.expectedNodeLivenessRevision,
    );
    return { accepted: false, pending: false, sent: true, settled };
  }
  if (!accepted && (guardedReleaseHash || guardedReleaseAgentId)) {
    const [settled] = await args.db
      .select()
      .from(actionInvocations)
      .where(and(
        eq(actionInvocations.workspaceId, args.workspaceId),
        eq(actionInvocations.id, args.invocationId),
      ));
    if (settled && !OPEN_INVOCATION_STATUSES.some((status) => status === settled.status)) {
      return { accepted: false, pending: false, sent: true, settled };
    }
  }
  return { accepted, pending, sent: true };
}

function attemptedNodeSet(invocation: Pick<InvocationRow, 'attemptedNodeIds' | 'dispatchedNodeId'>): string[] {
  return Array.from(new Set([
    ...normalizeAttemptedNodeIds(invocation.attemptedNodeIds),
    invocation.dispatchedNodeId,
  ].filter((nodeId): nodeId is string => !!nodeId)));
}

async function selectRetryPlacement(
  db: Db,
  invocation: RetryableInvocationRow,
  excludeNodeIds: string[],
) {
  const input = recordInput(invocation.input);
  if (isSpawnInvocation(invocation.actionName)) {
    const logicalRequest = materializedSpawnLogicalRequest(input, true);
    const preferredNodeId = typeof logicalRequest?.target_node_id === 'string'
      ? logicalRequest.target_node_id.trim()
      : undefined;
    return claimSpawnNode(db, invocation.workspaceId, {
      actionName: 'spawn',
      input,
      callerId: invocation.callerId,
      preferredNodeId,
      excludeNodeIds,
    });
  }
  return chooseNodeForAction(db, invocation.workspaceId, {
    actionName: invocation.actionName,
    input,
    callerId: invocation.callerId,
    excludeNodeIds,
  });
}

async function targetAgentForInvocation(
  db: Db,
  invocation: Pick<InvocationRow, 'id' | 'workspaceId'>,
): Promise<{ actionId: string; agentId: string; agentName: string; nodeId: string; providerName: string } | null> {
  const [row] = await db
    .select({
      actionId: actions.id,
      agentId: agents.id,
      agentName: agents.name,
      locationType: agents.locationType,
      nodeId: agents.locationNodeId,
      providerName: agents.providerName,
    })
    .from(actionInvocations)
    .innerJoin(actions, eq(actionInvocations.actionId, actions.id))
    .innerJoin(agents, eq(actions.handlerAgentId, agents.id))
    .where(and(
      eq(actionInvocations.workspaceId, invocation.workspaceId),
      eq(actionInvocations.id, invocation.id),
    ));
  if (!row || row.locationType !== 'via_node' || !row.nodeId) return null;
  return {
    actionId: row.actionId,
    agentId: row.agentId,
    agentName: row.agentName,
    nodeId: row.nodeId,
    providerName: row.providerName,
  };
}

/**
 * A native spawn whose first `action.invoke` send failed. A send can fail on a
 * live node — the provider socket is between reconnects, or the node's owner
 * rejects the send under pressure — and Cloud keeps no per-node frame queue, so
 * such a row records no dispatch attempt and no `dispatchedNodeId`. Its
 * placement survives only in the immutable `handlerNodeId` snapshot.
 *
 * `handlerUnreachableSince` marks the send as settled-unsent. The same
 * snapshot exists while a first send is still in flight, so the mark, not the
 * snapshot, is what lets a drain re-send. Built-in spawns have no action row,
 * so the agent-handler reachability sweep (which joins on one) never reads it.
 */
function unsentNativeSpawnOn(workspaceId: string, invocationId: string | null, nodeId: string | null) {
  return and(
    eq(actionInvocations.workspaceId, workspaceId),
    ...(invocationId ? [eq(actionInvocations.id, invocationId)] : []),
    eq(actionInvocations.status, 'pending'),
    isNull(actionInvocations.actionId),
    isNull(actionInvocations.dispatchedNodeId),
    // Strict keyed spawns are resumed only by the caller-held idempotency key.
    // The legacy node drain cannot prove the logical request or own this token.
    isNull(actionInvocations.spawnPlacementToken),
    eq(actionInvocations.dispatchAttempts, 0),
    ...(nodeId ? [eq(actionInvocations.handlerNodeId, nodeId)] : []),
    or(eq(actionInvocations.actionName, 'spawn'), like(actionInvocations.actionName, 'spawn:%')),
  );
}

async function markUnsentNativeSpawn(db: Db, workspaceId: string, invocationId: string, nodeId: string) {
  await db
    .update(actionInvocations)
    .set({ handlerUnreachableSince: new Date() })
    .where(unsentNativeSpawnOn(workspaceId, invocationId, nodeId));
}

/** One drain wins the re-send; a loser, or a send still in flight, sees no mark. */
async function claimUnsentNativeSpawn(db: Db, workspaceId: string, invocationId: string): Promise<boolean> {
  const [claimed] = await db
    .update(actionInvocations)
    .set({ handlerUnreachableSince: null })
    .where(and(
      unsentNativeSpawnOn(workspaceId, invocationId, null),
      isNotNull(actionInvocations.handlerUnreachableSince),
    ))
    .returning({ id: actionInvocations.id });
  return !!claimed;
}

/** `registry`, calling `onSend` before any provider send starts. */
function observeSends(registry: NodeConnectionRegistry, onSend: () => void): NodeConnectionRegistry {
  return new Proxy(registry, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (key === 'sendToProvider' || key === 'sendAuthorizedActionToProvider') {
        return (...args: unknown[]) => {
          onSend();
          return Reflect.apply(value, target, args);
        };
      }
      return value.bind(target);
    },
  });
}

export async function drainNodeInvocations(
  db: Db,
  registry: NodeConnectionRegistry,
  workspaceId: string,
  nodeId: string,
  options: NodeDrainOptions = {},
): Promise<number> {
  const now = new Date();
  const rows = await db
    .select({
      id: actionInvocations.id,
      actionId: actionInvocations.actionId,
      invocationOrigin: actionInvocations.invocationOrigin,
      workspaceId: actionInvocations.workspaceId,
      actionName: actionInvocations.actionName,
      input: actionInvocations.input,
      providerAcceptedAttempt: actionInvocations.providerAcceptedAttempt,
      dispatchAttempts: actionInvocations.dispatchAttempts,
      retryAfterAt: actionInvocations.retryAfterAt,
      spawnReservedAt: actionInvocations.spawnReservedAt,
      dispatchedNodeId: actionInvocations.dispatchedNodeId,
      dispatchedProvider: actionInvocations.dispatchedProvider,
      placedNodeId: actionInvocations.handlerNodeId,
      handlerNodeId: actions.handlerNodeId,
      handlerProvider: actions.handlerProvider,
      handlerAgentId: agents.id,
      handlerAgentName: agents.name,
      handlerAgentLocationType: agents.locationType,
      handlerAgentNodeId: agents.locationNodeId,
      handlerAgentProvider: agents.providerName,
    })
    .from(actionInvocations)
    .leftJoin(actions, eq(actionInvocations.actionId, actions.id))
    .leftJoin(agents, eq(actions.handlerAgentId, agents.id))
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.status, 'pending'),
      options.includeDeferred
        ? undefined
        : or(isNull(actionInvocations.retryAfterAt), lte(actionInvocations.retryAfterAt, now)),
      or(
        eq(actionInvocations.dispatchedNodeId, nodeId),
        eq(actions.handlerNodeId, nodeId),
        and(eq(agents.locationType, 'via_node'), eq(agents.locationNodeId, nodeId)),
        // A native spawn whose first send failed on this node: no attempt
        // landed, so no other column names it.
        and(
          unsentNativeSpawnOn(workspaceId, null, nodeId),
          isNotNull(actionInvocations.handlerUnreachableSince),
        ),
      ),
    ))
    .orderBy(asc(actionInvocations.createdAt));

  let drained = 0;
  for (const row of rows) {
    if (isDeletedRegisteredActionInvocation(row)) {
      await failOpenInvocationRows(db, workspaceId, [row.id], 'action_deleted');
      continue;
    }
    const targetAgent = row.handlerAgentId
      && row.handlerAgentName
      && row.handlerAgentLocationType === 'via_node'
      && row.handlerAgentNodeId
      ? { id: row.handlerAgentId, name: row.handlerAgentName, nodeId: row.handlerAgentNodeId }
      : null;
    // Only the unsent-spawn branch above matches a row with no action and no
    // dispatched node; its placed node is the target.
    const unsentSpawn = row.actionId === null && row.dispatchedNodeId === null;
    const targetNodeId = targetAgent?.nodeId
      ?? row.handlerNodeId
      ?? row.dispatchedNodeId
      ?? (unsentSpawn ? row.placedNodeId : null);
    if (targetNodeId !== nodeId) continue;

    const input = recordInput(row.input);
    // Resolve the target provider so the offline queue drains per provider. A
    // spawn with a registered shadow re-dispatches to the shadow (no capacity
    // reservation); otherwise native capacity handles it.
    let shadowProvider: string | null = null;
    if (isSpawnInvocation(row.actionName)) {
      const shadow = await fetchNodeAction(db, workspaceId, nodeId, dispatchActionNameForInvocation(row.actionName, input));
      shadowProvider = shadow?.handlerProvider ?? null;
    }
    const providerName = targetAgent
      ? row.handlerAgentProvider ?? DEFAULT_PROVIDER_NAME
      : row.handlerNodeId
        ? row.handlerProvider ?? DEFAULT_PROVIDER_NAME
        : isBuiltinReleaseInvocation(row)
          ? row.dispatchedProvider ?? DEFAULT_PROVIDER_NAME
          : shadowProvider
            ?? (isSpawnInvocation(row.actionName)
              ? (await capacityProviderName(db, workspaceId, nodeId, dispatchActionNameForInvocation(row.actionName, input))) ?? DEFAULT_PROVIDER_NAME
              : DEFAULT_PROVIDER_NAME);
    const nativeSpawn = isSpawnInvocation(row.actionName) && !shadowProvider;

    // Skip draining to a provider that is disconnected or whose heartbeat says
    // handlers are not live. A missing provider row is a legacy single-socket
    // node, for which connection state remains the available liveness signal.
    if (!(await isHandlerConnectionLive(db, registry, workspaceId, nodeId, providerName))) continue;
    // Claim before reserving, so concurrent drains cannot both reserve and send.
    if (unsentSpawn && !await claimUnsentNativeSpawn(db, workspaceId, row.id)) continue;
    // A definitely-unsent outcome below restores the mark, after returning
    // any reservation this drain took. Whether a send started separates a
    // pre-send throw (unsent) from a throw with an unknown outcome.
    const remarkUnsent = () => unsentSpawn
      ? markUnsentNativeSpawn(db, workspaceId, row.id, nodeId)
      : Promise.resolve();
    let sendStarted = false;
    const sendRegistry = unsentSpawn ? observeSends(registry, () => { sendStarted = true; }) : registry;

    let reservedForDrain = false;
    try {
      let reservationHeld = nativeSpawn && !!row.spawnReservedAt;
      if (nativeSpawn && !reservationHeld) {
        const reserved = await reserveNodeCapacity(db, workspaceId, nodeId);
        if (!reserved) {
          await remarkUnsent();
          const [node] = await db
            .select({
              status: nodes.status,
              handlersLive: nodes.handlersLive,
              lastHeartbeatAt: nodes.lastHeartbeatAt,
            })
            .from(nodes)
            .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));
          if (node && await nodeReady(db, { ...node, workspaceId, id: nodeId })) {
            await db
              .update(actionInvocations)
              .set({ retryAfterAt: new Date(Date.now() + NODE_DRAIN_REQUEUE_RETRY_MS) })
              .where(and(
                eq(actionInvocations.workspaceId, workspaceId),
                eq(actionInvocations.id, row.id),
                eq(actionInvocations.status, 'pending'),
              ));
          }
          continue;
        }
        reservationHeld = true;
        reservedForDrain = true;
      }

      const dispatched = await dispatchNodeInvocation({
        db,
        registry: sendRegistry,
        workspaceId,
        invocationId: row.id,
        nodeId,
        providerName,
        action: dispatchActionNameForInvocation(row.actionName, input),
        input,
        agent: targetAgent ? { id: targetAgent.id, name: targetAgent.name } : null,
        actionId: row.actionId,
        expectedActionId: row.actionId,
        invocationOrigin: row.invocationOrigin,
        retryAfterAt: new Date(Date.now() + ACTION_DISPATCH_TIMEOUT_MS),
        reservationHeld,
        skipIncrementAttempts: row.dispatchedNodeId === nodeId,
        claimStatus: 'pending',
        observedRetryAfterAt: row.retryAfterAt,
        observedDispatchAttempts: row.dispatchAttempts,
        observedDispatchedNodeId: row.dispatchedNodeId,
        observedSpawnReservedAt: row.spawnReservedAt,
        preserveSpawnReservation: reservationHeld && !reservedForDrain,
      });
      if (dispatched.accepted) {
        drained++;
      } else if (reservedForDrain && !dispatched.reservationStillHeld) {
        await releaseNodeCapacity(db, workspaceId, nodeId);
        reservedForDrain = false;
      }
      // A thrown send may have delivered the frame. Leave an unsent spawn
      // unmarked so a later drain does not send it again.
      if (!dispatched.sent && !dispatched.sendOutcomeUnknown) await remarkUnsent();
    } catch {
      if (reservedForDrain) {
        await releaseNodeCapacity(db, workspaceId, nodeId).catch(() => {});
      }
      // Leave the invocation pending; a later drain or timeout sweep can retry.
      // A throw before any send leaves the spawn unsent, so it is re-marked. A
      // throw once a send started is an unknown outcome, so the spawn stays
      // unmarked and only the never-dispatched sweep ends it.
      if (!sendStarted) await remarkUnsent().catch(() => {});
    }
  }
  return drained;
}

function observedInvocationClaim(invocation: {
  status: string;
  retryAfterAt?: Date | null;
  dispatchAttempts?: number | null;
  dispatchedNodeId?: string | null;
}): {
  claimStatus?: InvocationClaimStatus;
  observedRetryAfterAt?: Date | null;
  observedDispatchAttempts?: number;
  observedDispatchedNodeId?: string | null;
} {
  if (invocation.status !== 'pending' && invocation.status !== 'dispatched' && invocation.status !== 'invoked') return {};
  return {
    claimStatus: invocation.status,
    observedRetryAfterAt: invocation.retryAfterAt ?? null,
    observedDispatchAttempts: invocation.dispatchAttempts ?? 0,
    observedDispatchedNodeId: invocation.dispatchedNodeId ?? null,
  };
}

export async function rescheduleNodeInvocation(
  db: Db,
  registry: NodeConnectionRegistry,
  invocation: RetryableInvocationRow,
  opts: {
    allowAttemptedFallback?: boolean;
    retryAfterAt?: Date | null;
    expectedNodeLivenessRevision?: number;
    completionDeps?: InvocationCompletionDeps;
  } = {},
) {
  // Strict built-in spawn owns its exact-node retry contract. Once an attempt
  // started, a socket error is indeterminate because providers do not durably
  // deduplicate invocation ids; legacy timeout or node-loss rescheduling must
  // therefore settle the row closed instead of sending a second frame. An
  // attempt-zero claim remains available only to strict-invoke/replay or its
  // never-dispatched expiry path.
  if (strictBuiltinSpawnContract(invocation)) {
    if ((invocation.dispatchAttempts ?? 0) > 0) {
      let failed: InvocationRow | undefined;
      try {
        failed = await failExactStrictSpawnDispatch(db, {
          workspaceId: invocation.workspaceId,
          invocationId: invocation.id,
          status: invocation.status,
          dispatchAttempts: invocation.dispatchAttempts ?? 0,
          dispatchGeneration: invocation.spawnDispatchGeneration,
          nodeId: invocation.dispatchedNodeId,
          reservedAt: invocation.spawnReservedAt,
          dispatchedAt: invocation.dispatchedAt,
          error: 'handler_unavailable',
          expectedNodeLivenessRevision: opts.expectedNodeLivenessRevision,
        });
      } catch {
        // A settlement write failure leaves this indeterminate attempt exactly
        // where it is. Let a later recovery retry the terminal CAS; legacy
        // callers must never reopen it for a second provider send.
        return false;
      }
      if (failed && opts.completionDeps) {
        await emitFailedInvocationEffects(opts.completionDeps, invocation.workspaceId, [failed]);
      }
    }
    return false;
  }
  // Once the exact provider accepted this generation, pruning only clears its
  // materialized action FK. It must not make timeout, disconnect, or inventory
  // recovery move the invocation to a same-name replacement and invalidate the
  // original provider's result.
  if (isAcceptedDeletedRegisteredActionInvocation(invocation)) {
    return false;
  }
  if (isDeletedRegisteredActionInvocation(invocation)) {
    await failOpenInvocationRows(
      db,
      invocation.workspaceId,
      [invocation.id],
      'action_deleted',
      opts.expectedNodeLivenessRevision,
    );
    return false;
  }
  // Only release capacity the invocation actually holds. A shadowed spawn
  // dropped its native reservation at dispatch (spawnReservedAt is null), so it
  // must not release capacity that now belongs to another spawn. Clear the
  // marker once so overlapping retries release that one hold, not every hold
  // on the node.
  if (invocation.dispatchedNodeId && isSpawnInvocation(invocation.actionName) && invocation.spawnReservedAt) {
    const heldAt = invocation.spawnReservedAt;
    const nodeId = invocation.dispatchedNodeId;
    const holdWhere = and(
      eq(actionInvocations.workspaceId, invocation.workspaceId),
      eq(actionInvocations.id, invocation.id),
      eq(actionInvocations.status, invocation.status),
      eq(actionInvocations.dispatchAttempts, invocation.dispatchAttempts ?? 0),
      retryAfterAtMatches(invocation.retryAfterAt ?? null),
      ...(opts.expectedNodeLivenessRevision !== undefined
        ? [eq(actionInvocations.nodeLivenessRevision, opts.expectedNodeLivenessRevision)]
        : []),
    );
    try {
      // Clear the marker and decrement together. A transaction rolls both
      // back when the counter update throws. A handle without one can commit
      // the clear first; the catch puts that marker back.
      await runAtomic(db, async (tx) => {
        const [releasedHold] = await tx
          .update(actionInvocations)
          .set({ spawnReservedAt: null })
          .where(and(holdWhere, eq(actionInvocations.spawnReservedAt, heldAt)))
          .returning({ id: actionInvocations.id });
        if (releasedHold) await releaseNodeCapacity(tx, invocation.workspaceId, nodeId);
      });
    } catch (error) {
      await db
        .update(actionInvocations)
        .set({ spawnReservedAt: heldAt })
        .where(and(holdWhere, isNull(actionInvocations.spawnReservedAt)));
      throw error;
    }
  }
  // A shadowed spawn stays pinned to its node: while a `spawn:<harness>` shadow
  // is registered there, native capacity for that harness is unreachable — even
  // across a node loss — so it never falls through to generic placement (which
  // would silently bypass the shadow). It re-drains when the provider returns.
  if (invocation.dispatchedNodeId && isSpawnInvocation(invocation.actionName)) {
    const capability = dispatchActionNameForInvocation(invocation.actionName, recordInput(invocation.input));
    const shadow = await fetchNodeAction(db, invocation.workspaceId, invocation.dispatchedNodeId, capability);
    if (shadow) {
      const [reset] = await db
        .update(actionInvocations)
        .set({ status: 'pending', dispatchedAt: null, spawnReservedAt: null, retryAfterAt: null })
        .where(and(
          eq(actionInvocations.workspaceId, invocation.workspaceId),
          eq(actionInvocations.id, invocation.id),
          inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
          ...(opts.expectedNodeLivenessRevision !== undefined
            ? [eq(actionInvocations.nodeLivenessRevision, opts.expectedNodeLivenessRevision)]
            : []),
        ))
        .returning({ id: actionInvocations.id });
      if (!reset) return false;
      return false;
    }
  }
  // A built-in release that has been dispatched cannot be rescheduled, and
  // cannot become bindable: only bindInvocationToRegisteredNodeAction sets an
  // actionId, and it requires dispatch_attempts = 0, which never decreases. So
  // the lookup below would read nothing. Skip it — inventory.sync and the
  // timeout sweep walk every open release on a node, and one read each spent a
  // node's whole liveness deadline before inventory could reply.
  if (isBuiltinReleaseInvocation(invocation) && invocation.actionId === null && invocation.dispatchAttempts > 0) {
    return false;
  }
  const targetAgent = await targetAgentForInvocation(db, invocation);
  if (targetAgent) {
    const dispatched = await dispatchNodeInvocation({
      db,
      registry,
      workspaceId: invocation.workspaceId,
      invocationId: invocation.id,
      nodeId: targetAgent.nodeId,
      providerName: targetAgent.providerName,
      action: invocation.actionName,
      input: recordInput(invocation.input),
      agent: { id: targetAgent.agentId, name: targetAgent.agentName },
      actionId: targetAgent.actionId,
      expectedActionId: invocation.actionId,
      invocationOrigin: invocation.invocationOrigin,
      retryAfterAt: opts.retryAfterAt ?? null,
      expectedNodeLivenessRevision: opts.expectedNodeLivenessRevision,
      ...observedInvocationClaim(invocation),
    });
    return dispatched.accepted;
  }
  // Release invocations carry no actionId, so targetAgentForInvocation() returns
  // null. They must never fall through to generic node placement, which could
  // route a release to an unrelated node that doesn't own the agent.
  if (isBuiltinReleaseInvocation(invocation)) {
    return false;
  }
  const attempted = attemptedNodeSet(invocation);
  const current = invocation.dispatchedNodeId ? [invocation.dispatchedNodeId] : [];
  const input = recordInput(invocation.input);
  const actionToSend = dispatchActionNameForInvocation(invocation.actionName, input);
  const baseExclude = Array.from(new Set([...attempted, ...current]));
  const candidates = opts.allowAttemptedFallback ? [baseExclude, []] : [baseExclude];
  const providerRejectedNodeIds = new Set<string>();

  for (const candidateExcludes of candidates) {
    const excludeNodeIds = new Set([...candidateExcludes, ...providerRejectedNodeIds]);
    while (true) {
      try {
        const placement = await selectRetryPlacement(db, invocation, Array.from(excludeNodeIds));
        // Resolve the owning provider before accepting node-level queued
        // placement. A node can be live through its broker while the named
        // provider for this action is offline, and provider queue policy must
        // decide whether that retry may wait.
        const target = await fetchNodeAction(db, invocation.workspaceId, placement.node.id, actionToSend);
        const reservationHeld = isSpawnInvocation(invocation.actionName) && !placement.queued;
        if (target?.handlerProvider) {
          // A spawn shadow is an action, not native capacity. claimSpawnNode
          // reserved capacity before discovering the shadow, so release it just
          // like the initial dispatch path does before provider dispatch.
          if (reservationHeld) {
            await releaseNodeCapacity(db, invocation.workspaceId, placement.node.id);
          }
          const dispatched = await dispatchNodeProviderInvocation({
            db,
            registry,
            workspaceId: invocation.workspaceId,
            invocationId: invocation.id,
            nodeId: placement.node.id,
            providerName: target.handlerProvider,
            action: actionToSend,
            actionId: target.id,
            expectedActionId: invocation.actionId,
            invocationOrigin: invocation.invocationOrigin,
            input,
            queue: target.queue,
            reservationHeld: false,
            expectedNodeLivenessRevision: opts.expectedNodeLivenessRevision,
            ...observedInvocationClaim(invocation),
          }, { failIfUnavailable: false });
          if (dispatched.providerUnavailable) {
            providerRejectedNodeIds.add(placement.node.id);
            excludeNodeIds.add(placement.node.id);
            continue;
          }
          return dispatched.accepted;
        }

        // No named action owner means native spawn/capacity or a legacy
        // single-socket node; retain the node-level pending/default behavior.
        const providerName = isSpawnInvocation(invocation.actionName)
          ? (await capacityProviderName(db, invocation.workspaceId, placement.node.id, actionToSend)) ?? DEFAULT_PROVIDER_NAME
          : DEFAULT_PROVIDER_NAME;
        if (placement.queued) {
          const expectedActionId = invocation.invocationOrigin === 'registered_action'
            ? invocation.actionId
            : null;
          const queuedClaim = invocation.status === 'pending' || invocation.status === 'dispatched' || invocation.status === 'invoked'
            ? exclusiveClaimWrite({
              observedStatus: invocation.status,
              observedRetryAfterAt: invocation.retryAfterAt ?? null,
              observedDispatchAttempts: invocation.dispatchAttempts ?? 0,
              nextStatus: 'pending',
              nextRetryAfterAt: opts.retryAfterAt ?? null,
              incrementAttempts: true,
            })
            : null;
          const accepted = await dispatchNodeAttempt(
            db,
            invocation.workspaceId,
            invocation.id,
            placement.node.id,
            {
              providerName,
              pending: true,
              retryAfterAt: queuedClaim?.retryAfterAt ?? opts.retryAfterAt ?? null,
              reservationHeld: false,
              expectedAction: expectedActionId
                ? { id: expectedActionId, name: actionToSend }
                : undefined,
              targetActionId: target?.id,
              ...(queuedClaim ? {
                claim: {
                  status: invocation.status as InvocationClaimStatus,
                  retryAfterAt: invocation.retryAfterAt ?? null,
                  dispatchAttempts: invocation.dispatchAttempts ?? 0,
                },
              } : {}),
              expectedNodeLivenessRevision: opts.expectedNodeLivenessRevision,
            },
          );
          if (!accepted && invocation.invocationOrigin === 'registered_action') {
            await settleDeletedRegisteredAction(
              db,
              invocation.workspaceId,
              invocation.id,
              opts.expectedNodeLivenessRevision,
            );
          }
          return accepted;
        }
        let dispatched: { accepted: boolean; sent: boolean; reservationStillHeld?: boolean };
        try {
          dispatched = await dispatchNodeInvocation({
            db,
            registry,
            workspaceId: invocation.workspaceId,
            invocationId: invocation.id,
            nodeId: placement.node.id,
            providerName,
            action: actionToSend,
            actionId: target?.id ?? null,
            expectedActionId: invocation.actionId,
            invocationOrigin: invocation.invocationOrigin,
            input,
            reservationHeld,
            retryAfterAt: opts.retryAfterAt ?? null,
            expectedNodeLivenessRevision: opts.expectedNodeLivenessRevision,
            ...observedInvocationClaim(invocation),
          });
        } catch (error) {
          // A throw before the claim commits has no marker, so return the
          // new slot. A restore failure returns reservationStillHeld instead
          // of throwing, and the check below leaves that slot in place.
          if (reservationHeld) {
            await releaseNodeCapacity(db, invocation.workspaceId, placement.node.id);
          }
          throw error;
        }
        // claimSpawnNode incremented reservedAgents for this attempt. Release
        // it when the pending claim loses or the send never starts. Leave it
        // when the reservation marker is still set.
        if (!dispatched.accepted && !dispatched.sent && reservationHeld && !dispatched.reservationStillHeld) {
          await releaseNodeCapacity(db, invocation.workspaceId, placement.node.id);
        }
        return dispatched.accepted;
      } catch {
        // This candidate phase is exhausted; optionally retry attempted nodes.
        break;
      }
    }
  }

  if (providerRejectedNodeIds.size > 0) {
    await failInvocationForUnavailableProvider(
      db,
      invocation.workspaceId,
      invocation.id,
      opts.expectedNodeLivenessRevision,
    );
    return false;
  }

  await db
    .update(actionInvocations)
    .set({
      status: 'pending',
      dispatchedNodeId: null,
      dispatchedProvider: null,
      dispatchedAt: null,
      spawnReservedAt: null,
      retryAfterAt: opts.retryAfterAt ?? nextRetryAfter(invocation.dispatchAttempts + 1),
    })
    .where(and(
      eq(actionInvocations.workspaceId, invocation.workspaceId),
      eq(actionInvocations.id, invocation.id),
      eq(actionInvocations.status, invocation.status),
      eq(actionInvocations.dispatchAttempts, invocation.dispatchAttempts ?? 0),
      retryAfterAtMatches(invocation.retryAfterAt ?? null),
      ...(opts.expectedNodeLivenessRevision !== undefined
        ? [eq(actionInvocations.nodeLivenessRevision, opts.expectedNodeLivenessRevision)]
        : []),
    ));
  return false;
}

export async function rescheduleInvocationsForLostNode(
  db: Db,
  registry: NodeConnectionRegistry,
  workspaceId: string,
  nodeId: string,
  opts: { claimRevision?: number; completionDeps?: InvocationCompletionDeps } = {},
) {
  const rows = await db
    .select()
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.dispatchedNodeId, nodeId),
      inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      // The dispatch trigger stamps the accepting node generation. A reconnect
      // can dispatch new work while settlement runs, including in the same
      // timestamp second; only attempts older than this claim are recoverable.
      ...(opts.claimRevision !== undefined
        ? [lt(actionInvocations.nodeLivenessRevision, opts.claimRevision)]
        : []),
    ));

  let rescheduled = 0;
  for (const invocation of rows) {
    try {
      if (await rescheduleNodeInvocation(db, registry, invocation, {
        retryAfterAt: nextRetryAfter(invocation.dispatchAttempts + 1),
        ...(opts.claimRevision !== undefined
          ? { expectedNodeLivenessRevision: invocation.nodeLivenessRevision }
          : {}),
        completionDeps: opts.completionDeps,
      })) {
        rescheduled++;
      }
    } catch {
      // Keep the invocation pending; another heartbeat/sweep can retry.
      await db
        .update(actionInvocations)
        .set({
          status: 'pending',
          dispatchedNodeId: null,
          dispatchedProvider: null,
          dispatchedAt: null,
          spawnReservedAt: null,
          retryAfterAt: nextRetryAfter(invocation.dispatchAttempts + 1),
        })
        .where(and(
          eq(actionInvocations.workspaceId, invocation.workspaceId),
          eq(actionInvocations.id, invocation.id),
          inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
          ...(opts.claimRevision !== undefined
            ? [eq(actionInvocations.nodeLivenessRevision, invocation.nodeLivenessRevision)]
            : []),
        ));
    }
  }
  return rescheduled;
}

/**
 * Like rescheduleInvocationsForLostNode, but never sends: each attempt the claim
 * covers goes back to pending for the next sweep to place. For a writer that
 * finishes another writer's claim, whose own reschedule may be running: two
 * writers sending the same attempt could reach two nodes before either
 * dispatch CAS is checked.
 */
export async function detachInvocationsFromLostNode(
  db: Db,
  workspaceId: string,
  nodeId: string,
  opts: { claimRevision: number; completionDeps?: InvocationCompletionDeps },
) {
  const rows = await db
    .select()
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.dispatchedNodeId, nodeId),
      inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      lt(actionInvocations.nodeLivenessRevision, opts.claimRevision),
    ));

  let detached = 0;
  for (const invocation of rows) {
    if (strictBuiltinSpawnContract(invocation)) {
      const failed = await failExactStrictSpawnDispatch(db, {
        workspaceId,
        invocationId: invocation.id,
        status: invocation.status,
        dispatchAttempts: invocation.dispatchAttempts ?? 0,
        dispatchGeneration: invocation.spawnDispatchGeneration,
        nodeId: invocation.dispatchedNodeId,
        reservedAt: invocation.spawnReservedAt,
        dispatchedAt: invocation.dispatchedAt,
        error: 'handler_unavailable',
        expectedNodeLivenessRevision: invocation.nodeLivenessRevision,
      });
      if (failed && opts.completionDeps) {
        await emitFailedInvocationEffects(opts.completionDeps, workspaceId, [failed]);
      }
      continue;
    }
    // Work no retry could place stays attached, for the node's own cleanup to
    // fail: a release is pinned to its agent's node, and an orphaned
    // registered action is never rebound by name.
    if (
      isBuiltinReleaseInvocation(invocation)
      || isDeletedRegisteredActionInvocation(invocation)
      || isAcceptedDeletedRegisteredActionInvocation(invocation)
    ) {
      continue;
    }
    const [reset] = await db
      .update(actionInvocations)
      .set({
        status: 'pending',
        dispatchedNodeId: null,
        dispatchedProvider: null,
        dispatchedAt: null,
        spawnReservedAt: null,
        retryAfterAt: nextRetryAfter(invocation.dispatchAttempts + 1),
      })
      .where(and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, invocation.id),
        eq(actionInvocations.dispatchedNodeId, nodeId),
        inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
        eq(actionInvocations.nodeLivenessRevision, invocation.nodeLivenessRevision),
      ))
      .returning({ id: actionInvocations.id });
    if (!reset) continue;
    detached++;
    // Release only the reservation this row held and this CAS took from it.
    if (isSpawnInvocation(invocation.actionName) && invocation.spawnReservedAt) {
      await releaseNodeCapacity(db, workspaceId, nodeId);
    }
  }
  return detached;
}

export async function completeInvocation(
  db: Db,
  workspaceId: string,
  actionName: string,
  invocationId: string,
  data: {
    output?: unknown;
    error?: string;
    duration_ms?: number;
    caller_agent_id?: string;
  },
) {
  // Fetch the invocation joined with its action — verify action name matches URL param
  const [existing] = await db
    .select({
      id: actionInvocations.id,
      status: actionInvocations.status,
      actionName: actionInvocations.actionName,
      attemptedNodeIds: actionInvocations.attemptedNodeIds,
      dispatchAttempts: actionInvocations.dispatchAttempts,
      dispatchedNodeId: actionInvocations.dispatchedNodeId,
      // Completion authority belongs to the immutable invocation snapshot.
      // The action row may be absent for builtins or may have changed since
      // the invocation was claimed.
      handlerAgentId: actionInvocations.handlerAgentId,
      handlerNodeId: actionInvocations.handlerNodeId,
      invocationOrigin: actionInvocations.invocationOrigin,
      actionId: actionInvocations.actionId,
      input: actionInvocations.input,
    })
    .from(actionInvocations)
    .leftJoin(actions, eq(actionInvocations.actionId, actions.id))
    .where(
      and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, invocationId),
        eq(actionInvocations.actionName, actionName),
      ),
    );

  if (!existing) return null;

  if (
    strictBuiltinSpawnContract(existing)
    || (!existing.handlerAgentId && (existing.handlerNodeId || existing.dispatchedNodeId))
  ) {
    throw codedError('Node-owned invocations must be completed over the node control channel', 'node_owned_invocation', 403);
  }

  // Agent tokens must belong to the handler agent
  if (data.caller_agent_id && existing.handlerAgentId && data.caller_agent_id !== existing.handlerAgentId) {
    throw codedError('Only the handler agent can complete this invocation', 'forbidden', 403);
  }

  const status = data.error ? 'failed' : 'completed';

  const [updated] = await db
    .update(actionInvocations)
    .set({
      output: data.output ?? null,
      error: data.error ?? null,
      status,
      durationMs: data.duration_ms ?? null,
      completedAt: new Date(),
    })
    .where(
      and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, invocationId),
        eq(actionInvocations.actionName, actionName),
        inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
      ),
    )
    .returning();

  if (!updated) return null;

  return publicInvocation(updated);
}

export async function completeNodeInvocation(
  db: Db,
  registry: NodeConnectionRegistry,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  invocationId: string,
  data: {
    output?: unknown;
    error?: string;
  },
  deps?: InvocationCompletionDeps,
) {
  const [existing] = await db
    .select({
      id: actionInvocations.id,
      workspaceId: actionInvocations.workspaceId,
      actionId: actionInvocations.actionId,
      invocationOrigin: actionInvocations.invocationOrigin,
      actionName: actionInvocations.actionName,
      callerId: actionInvocations.callerId,
      input: actionInvocations.input,
      output: actionInvocations.output,
      status: actionInvocations.status,
      error: actionInvocations.error,
      durationMs: actionInvocations.durationMs,
      dispatchedNodeId: actionInvocations.dispatchedNodeId,
      dispatchedAt: actionInvocations.dispatchedAt,
      spawnDispatchGeneration: actionInvocations.spawnDispatchGeneration,
      providerAcceptedAttempt: actionInvocations.providerAcceptedAttempt,
      spawnReservedAt: actionInvocations.spawnReservedAt,
      attemptedNodeIds: actionInvocations.attemptedNodeIds,
      dispatchAttempts: actionInvocations.dispatchAttempts,
      retryAfterAt: actionInvocations.retryAfterAt,
      createdAt: actionInvocations.createdAt,
      completedAt: actionInvocations.completedAt,
    })
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.id, invocationId),
      eq(actionInvocations.dispatchedProvider, providerName),
    ));

  if (!existing) return null;

  if (existing.dispatchedNodeId && existing.dispatchedNodeId !== nodeId) {
    return null;
  }

  if (existing.status === 'completed' || existing.status === 'failed') {
    return null;
  }

  if (data.error === 'handler_unavailable') {
    await db
      .update(nodes)
      .set({ handlersLive: false })
      .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));
    if (strictBuiltinSpawnContract(existing) && existing.dispatchAttempts > 0) {
      const failed = await failExactStrictSpawnDispatch(db, {
        workspaceId,
        invocationId,
        status: existing.status,
        dispatchAttempts: existing.dispatchAttempts,
        dispatchGeneration: existing.spawnDispatchGeneration,
        nodeId: existing.dispatchedNodeId,
        reservedAt: existing.spawnReservedAt,
        dispatchedAt: existing.dispatchedAt,
        error: 'handler_unavailable',
      });
      return failed ? publicInvocation(failed) : null;
    }
    try {
      if (await rescheduleNodeInvocation(db, registry, existing, { retryAfterAt: nextRetryAfter(existing.dispatchAttempts + 1) })) {
        return null;
      }
    } catch {
      // Fall through and fail the invocation if no eligible node exists.
    }
  }

  if (!data.error && isBuiltinReleaseInvocation(existing)) {
    return completeReleaseNodeInvocation(
      db,
      workspaceId,
      nodeId,
      providerName,
      existing,
      data,
      deps,
      registry,
    );
  }

  const [updated] = await db
    .update(actionInvocations)
    .set({
      output: data.output ?? null,
      error: data.error ?? null,
      status: data.error ? 'failed' : 'completed',
      completedAt: new Date(),
      spawnReservedAt: null,
    })
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.id, invocationId),
      eq(actionInvocations.dispatchedNodeId, nodeId),
      eq(actionInvocations.dispatchedProvider, providerName),
      inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
    ))
    .returning();

  // Release only capacity this invocation actually reserved. A shadowed spawn
  // holds no native reservation (spawnReservedAt is null), so releasing here
  // would decrement capacity owned by another spawn.
  if (updated && isSpawnInvocation(updated.actionName) && updated.dispatchedNodeId && existing.spawnReservedAt) {
    await releaseNodeCapacity(db, workspaceId, updated.dispatchedNodeId);
  }

  return updated ? publicInvocation(updated) : null;
}

/** Rows each sweep phase may select per run. See {@link SweepTimedOutInvocationsOptions.maxRowsPerPass}. */
export const INVOCATION_SWEEP_MAX_ROWS_PER_PASS = 50;
/** Wall-clock budget for one sweep run. See {@link SweepTimedOutInvocationsOptions.budgetMs}. */
export const INVOCATION_SWEEP_BUDGET_MS = 4_000;

/** What one sweep run did. Rows it did not reach are picked up by the next run. */
export interface SweepTimedOutInvocationsReport {
  /** Agent-handled invocations failed with `handler_unavailable`. */
  unreachableFailed: number;
  /** Never-dispatched invocations failed with `never_dispatched_expired`. */
  neverDispatchedFailed: number;
  /**
   * Of {@link neverDispatchedFailed}, legacy rows (no strict placement token)
   * that still held a `spawn_reserved_at` capacity hold, which was returned.
   */
  neverDispatchedHeldReleased: number;
  /** Never-dispatched rows seen past the age bound and left for a later run, after the grace. */
  neverDispatchedDeferred: boolean;
  rescheduled: number;
  /** True when at least one phase stopped early because its share of `budgetMs` ran out. */
  budgetExhausted: boolean;
}

/**
 * Budgeted phases of one run, in order: unreachable handler, never-dispatched,
 * timed-out dispatched, due pending.
 */
const INVOCATION_SWEEP_PHASES = 4;
/**
 * Never-dispatched rows failed per unit of work. The phase re-checks its
 * budget between sub-batches, and each sub-batch's completion effects are
 * emitted before that check, so a spent budget never strands a failed row
 * without its notifications. Kept small because those effects can include
 * an HTTP push with its own multi-second timeout per row.
 */
export const NEVER_DISPATCHED_SWEEP_SUB_BATCH = 5;

type SweepBudget = {
  readonly maxRows: number;
  /**
   * Start the next phase. Its share is an equal split of what is left of the
   * run's budget over the phases not yet started, so unused time carries
   * forward and a phase that spends its whole share leaves the rest intact.
   */
  beginPhase(): void;
  /** True once the current phase's share is spent. */
  spent(): boolean;
  report: SweepTimedOutInvocationsReport;
};

function createSweepBudget(budgetMs: number, maxRows: number, report: SweepTimedOutInvocationsReport): SweepBudget {
  const deadline = Date.now() + budgetMs;
  let phasesLeft = INVOCATION_SWEEP_PHASES;
  let phaseDeadline = deadline;
  return {
    maxRows,
    report,
    beginPhase() {
      const now = Date.now();
      phaseDeadline = now + Math.max(0, deadline - now) / Math.max(1, phasesLeft);
      phasesLeft = Math.max(0, phasesLeft - 1);
    },
    spent() {
      if (Date.now() < phaseDeadline) return false;
      report.budgetExhausted = true;
      return true;
    },
  };
}

type SweepKey = { createdAtMs: number; id: string };

const SWEEP_CURSOR_PREFIX = 'invocation-sweep-v1:';
/** Never-dispatched sweep: the run that first saw expired candidates, and its age cutoff. */
const NEVER_DISPATCHED_ARM_CURSOR = `${SWEEP_CURSOR_PREFIX}never-dispatched-armed`;

async function readSweepCursor(db: Db, id: string): Promise<Record<string, unknown> | null> {
  const [saved] = await sqlx.all<{ cursor: string }>(db, sql`SELECT cursor FROM maintenance_cursors WHERE id = ${id}`);
  if (!saved) return null;
  try {
    const parsed: unknown = JSON.parse(saved.cursor);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    // A damaged advisory cursor restarts from the beginning.
    return null;
  }
}

async function writeSweepCursor(db: Db, id: string, value: Record<string, unknown> | null): Promise<void> {
  if (value === null) {
    await sqlx.run(db, sql`DELETE FROM maintenance_cursors WHERE id = ${id}`);
    return;
  }
  await sqlx.run(db, sql`INSERT INTO maintenance_cursors(id, cursor) VALUES (${id}, ${JSON.stringify(value)})
    ON CONFLICT(id) DO UPDATE SET cursor = excluded.cursor`);
}

async function readSweepKey(db: Db, id: string): Promise<SweepKey | null> {
  const saved = await readSweepCursor(db, id);
  return saved && typeof saved.createdAtMs === 'number' && typeof saved.id === 'string'
    ? { createdAtMs: saved.createdAtMs, id: saved.id }
    : null;
}

/** Keyset predicate for rows strictly after `key` in (created_at, id) order. */
function afterSweepKey(key: SweepKey | null) {
  if (!key) return undefined;
  const at = new Date(key.createdAtMs);
  return or(
    gt(actionInvocations.createdAt, at),
    and(eq(actionInvocations.createdAt, at), gt(actionInvocations.id, key.id)),
  );
}

/**
 * Persist where a rotating phase stopped. The cursor records scan progress,
 * not changes: `checked` counts every row the phase looked at, including rows
 * it left open (live handler, no eligible node), so a run that stops on its
 * budget resumes after the last checked row, even on a short page, instead of
 * re-reading the same oldest rows forever. Only a page that was checked to
 * the end and came back short wraps to the start. Nothing checked keeps the
 * cursor. Advisory only: a lost write repeats work, it never skips a row's
 * terminal handling because every phase re-checks its predicates on the row.
 */
async function advanceSweepKey(
  db: Db,
  id: string,
  page: Array<{ id: string; createdAt: Date }>,
  checked: number,
  limit: number,
): Promise<void> {
  if (checked === 0 && page.length > 0) return;
  const last = page[checked - 1];
  const wrapped = checked === page.length && page.length < limit;
  await writeSweepCursor(db, id, wrapped || !last ? null : { createdAtMs: last.createdAt.getTime(), id: last.id });
}

/**
 * Bound the wait on agent-handled invocations: an open invocation whose handler
 * agent's connection has been CONTINUOUSLY unreachable for the TTL is failed
 * with `handler_unavailable` — emitting `action.failed` to the caller when
 * completion deps are provided — instead of staying `pending`/`dispatched`
 * forever. The first unreachable observation stamps
 * `handler_unreachable_since`; a recovered connection clears it, so a brief
 * handler restart never kills an invocation regardless of its age.
 *
 * Each run checks at most `maxRows` rows, oldest first, resuming after the
 * last row the previous run checked (reachable rows included).
 */
async function failUnreachableAgentInvocations(
  db: Db,
  registry: NodeConnectionRegistry,
  ttlMs: number,
  budget: SweepBudget,
  completionDeps?: InvocationCompletionDeps,
): Promise<void> {
  budget.beginPhase();
  if (budget.spent()) return;
  const cursorId = `${SWEEP_CURSOR_PREFIX}unreachable`;
  const after = await readSweepKey(db, cursorId);
  const rows = await db
    .select({
      id: actionInvocations.id,
      workspaceId: actionInvocations.workspaceId,
      createdAt: actionInvocations.createdAt,
      handlerUnreachableSince: actionInvocations.handlerUnreachableSince,
    })
    .from(actionInvocations)
    .innerJoin(actions, eq(actionInvocations.actionId, actions.id))
    .where(and(
      inArray(actionInvocations.status, ['pending', 'dispatched']),
      isNull(actions.handlerNodeId),
      isNotNull(actions.handlerAgentId),
      afterSweepKey(after),
    ))
    .orderBy(asc(actionInvocations.createdAt), asc(actionInvocations.id))
    .limit(budget.maxRows);

  let checked = 0;
  for (const row of rows) {
    if (budget.spent()) break;
    checked++;
    try {
      // targetAgentForInvocation returns null when the handler agent is gone or
      // no longer node-bound — both count as unreachable.
      const target = await targetAgentForInvocation(db, row);
      const reachable = !!target
        && await isHandlerConnectionLive(db, registry, row.workspaceId, target.nodeId, target.providerName);
      if (reachable) {
        if (row.handlerUnreachableSince) {
          await db
            .update(actionInvocations)
            .set({ handlerUnreachableSince: null })
            .where(and(eq(actionInvocations.workspaceId, row.workspaceId), eq(actionInvocations.id, row.id)));
        }
        continue;
      }
      const since = row.handlerUnreachableSince ?? new Date();
      if (!row.handlerUnreachableSince) {
        await db
          .update(actionInvocations)
          .set({ handlerUnreachableSince: since })
          .where(and(
            eq(actionInvocations.workspaceId, row.workspaceId),
            eq(actionInvocations.id, row.id),
            inArray(actionInvocations.status, OPEN_INVOCATION_STATUSES),
          ));
      }
      if (Date.now() - since.getTime() >= ttlMs) {
        const failed = await failOpenInvocations(db, row.workspaceId, [row.id], 'handler_unavailable', completionDeps);
        budget.report.unreachableFailed += failed.length;
      }
    } catch {
      // Leave the invocation for the next sweep.
    }
  }
  await advanceSweepKey(db, cursorId, rows, checked, budget.maxRows);
}

/**
 * Absolute-age bound for never-dispatched pending invocations. The
 * handler-unreachable TTL keys off a dispatched connection going quiet; an
 * invocation that never left the queue has no handler to observe, so it needs
 * its own bound. Fails rows that are `pending`, have `dispatch_attempts = 0`,
 * and are older than `maxAgeMs` with a distinguishing error so operators can
 * tell a never-dispatched expiry from a handler-that-went-quiet expiry.
 *
 * Two passes instead of an in-process sleep. Unclaimed sends (release and
 * other sends that do not claim before the frame) record `dispatch_attempts`
 * after the frame, so a row seen with zero attempts may already be on the
 * wire. The run that first sees expired candidates only records when it saw
 * them and the age cutoff it used (a `maintenance_cursors` row). A later run,
 * at least `graceMs` after that, fails rows at or before that cutoff; its
 * UPDATE re-checks `dispatch_attempts = 0`, so a row whose attempt landed in
 * the meantime is skipped. This is the same select, wait `graceMs`, re-check
 * update the sleep gave, spread over two runs. `graceMs <= 0` fails in one run.
 *
 * Rows are failed in sub-batches of {@link NEVER_DISPATCHED_SWEEP_SUB_BATCH}.
 * Each sub-batch's completion effects are emitted before the budget is
 * re-checked, so a run overruns its share by at most one sub-batch and every
 * row it failed has had its notifications sent.
 */
async function failNeverDispatchedExpiredInvocations(
  db: Db,
  maxAgeMs: number,
  graceMs: number,
  budget: SweepBudget,
  completionDeps?: InvocationCompletionDeps,
): Promise<void> {
  budget.beginPhase();
  if (budget.spent()) return;
  const nowMs = Date.now();
  const currentCutoff = new Date(nowMs - maxAgeMs);
  let cutoff = currentCutoff;
  if (graceMs > 0) {
    const armed = await readSweepCursor(db, NEVER_DISPATCHED_ARM_CURSOR);
    const observedAtMs = typeof armed?.observedAtMs === 'number' ? armed.observedAtMs : null;
    const armedCutoffMs = typeof armed?.cutoffMs === 'number' ? armed.cutoffMs : null;
    if (observedAtMs === null || armedCutoffMs === null) {
      await armNeverDispatchedSweep(db, nowMs, currentCutoff, budget);
      return;
    }
    if (nowMs - observedAtMs < graceMs) {
      budget.report.neverDispatchedDeferred = true;
      return;
    }
    cutoff = new Date(Math.min(armedCutoffMs, currentCutoff.getTime()));
  }

  const rows = await neverDispatchedCandidates(db, cutoff, budget.maxRows);
  const byWorkspace = new Map<string, string[]>();
  for (const row of rows) {
    const list = byWorkspace.get(row.workspaceId) ?? [];
    list.push(row.id);
    byWorkspace.set(row.workspaceId, list);
  }
  for (const [workspaceId, ids] of byWorkspace) {
    // Small sub-batches (well under D1's 100-bound-parameter IN cap) are the
    // unit of budgeted work: fail one, emit its effects, then re-check. A per-
    // sub-batch try/catch keeps one bad batch from stalling the rest, so a
    // large stale backlog can actually drain across sweeps.
    for (let i = 0; i < ids.length; i += NEVER_DISPATCHED_SWEEP_SUB_BATCH) {
      if (budget.spent()) return;
      const subBatch = ids.slice(i, i + NEVER_DISPATCHED_SWEEP_SUB_BATCH);
      let failed: InvocationRow[] = [];
      try {
        failed = await failNeverDispatchedInvocationRows(
          db,
          workspaceId,
          subBatch,
          cutoff,
          'never_dispatched_expired',
          budget.report,
        );
      } catch {
        // Leave this sub-batch for the next sweep; the others still get their shot.
      }
      budget.report.neverDispatchedFailed += failed.length;
      // Always, even if the budget is now spent: these rows are terminal.
      if (completionDeps && failed.length > 0) {
        await emitFailedInvocationEffects(completionDeps, workspaceId, failed);
      }
    }
  }
  // A full page may have more rows at or before the armed cutoff; keep the
  // armed marker so the next run continues without a new grace wait.
  if (graceMs > 0 && rows.length < budget.maxRows && !budget.spent()) {
    await armNeverDispatchedSweep(db, nowMs, currentCutoff, budget);
  }
}

/** Record that expired never-dispatched rows exist now, or clear the marker when none do. */
async function armNeverDispatchedSweep(
  db: Db,
  nowMs: number,
  cutoff: Date,
  budget: SweepBudget,
): Promise<void> {
  const [candidate] = await neverDispatchedCandidates(db, cutoff, 1);
  if (candidate) budget.report.neverDispatchedDeferred = true;
  await writeSweepCursor(
    db,
    NEVER_DISPATCHED_ARM_CURSOR,
    candidate ? { observedAtMs: nowMs, cutoffMs: cutoff.getTime() } : null,
  );
}

function neverDispatchedCandidates(db: Db, cutoff: Date, limit: number) {
  return db
    .select({ id: actionInvocations.id, workspaceId: actionInvocations.workspaceId })
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.status, 'pending'),
      eq(actionInvocations.dispatchAttempts, 0),
      lte(actionInvocations.createdAt, cutoff),
    ))
    .orderBy(asc(actionInvocations.createdAt), asc(actionInvocations.id))
    .limit(limit);
}

/**
 * Terminally fail never-dispatched rows atomically: the UPDATE re-checks the
 * SELECT predicates (`status = 'pending'`, `dispatch_attempts = 0`, `created_at
 * <= cutoff`), so a row that was concurrently dispatched between the sweep's
 * SELECT and this UPDATE is skipped instead of being killed mid-flight.
 *
 * Rows still holding a `spawn_reserved_at` capacity hold are failed one at a
 * time together with returning that hold. Strict keyed spawns own an
 * exact-node reservation while still definitely unsent and go through
 * {@link failNeverDispatchedInvocation}. Any other held row (no placement
 * token, e.g. a legacy native spawn whose unsent claim was restored with its
 * hold) returns the slot on the node that holds it. The bulk UPDATE below
 * only matches rows with no hold, so before these paths existed such rows
 * were never failed.
 *
 * Every given row is attempted; callers bound the work by passing a small
 * batch. A held row that throws is skipped (left for the next run) so rows
 * already failed here are still returned for their completion effects.
 */
async function failNeverDispatchedInvocationRows(
  db: Db,
  workspaceId: string,
  invocationIds: string[],
  cutoff: Date,
  error: string,
  report?: SweepTimedOutInvocationsReport,
): Promise<InvocationRow[]> {
  if (invocationIds.length === 0) return [];
  const held = await db
    .select()
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      inArray(actionInvocations.id, invocationIds),
      eq(actionInvocations.status, 'pending'),
      eq(actionInvocations.dispatchAttempts, 0),
      lte(actionInvocations.createdAt, cutoff),
      isNotNull(actionInvocations.spawnReservedAt),
    ));
  const failed: InvocationRow[] = [];
  for (const row of held) {
    const strictShape = !!row.spawnPlacementToken && !!row.handlerNodeId && !row.dispatchedNodeId;
    let settledHere: boolean;
    try {
      settledHere = strictShape
        ? await failNeverDispatchedInvocation(db, workspaceId, row.id, error)
        : await failNeverDispatchedHeldInvocation(db, workspaceId, {
          id: row.id,
          placementToken: row.spawnPlacementToken,
          reservedAt: row.spawnReservedAt!,
          handlerNodeId: row.handlerNodeId,
          dispatchedNodeId: row.dispatchedNodeId,
        }, cutoff, error);
    } catch {
      // Both shapes are a single atomic CAS, so a throw left the row open; the
      // next run retries it.
      continue;
    }
    if (!settledHere) continue;
    if (!strictShape && report) report.neverDispatchedHeldReleased++;
    // No re-read: the effects only need the row's identity and the failure,
    // and a failing re-read must not cost a terminal row its notifications.
    failed.push({ ...row, status: 'failed', error, spawnReservedAt: null, spawnPlacementToken: null });
  }
  const heldIds = new Set(held.map((row) => row.id));
  const remainingIds = invocationIds.filter((id) => !heldIds.has(id));
  if (remainingIds.length === 0) return failed;
  const remaining = await db
    .update(actionInvocations)
    .set({
      status: 'failed',
      error,
      completedAt: new Date(),
      spawnReservedAt: null,
      spawnPlacementToken: null,
      handlerUnreachableSince: null,
    })
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      inArray(actionInvocations.id, remainingIds),
      eq(actionInvocations.status, 'pending'),
      eq(actionInvocations.dispatchAttempts, 0),
      isNull(actionInvocations.spawnReservedAt),
      lte(actionInvocations.createdAt, cutoff),
    ))
    .returning();
  return [...failed, ...remaining];
}

/**
 * Fail one never-dispatched row that holds a non-strict capacity hold and
 * return that slot, both or neither. The exact observed hold is the claim: a
 * dispatcher that took the row since (attempt recorded, hold moved or
 * cleared) makes the status write NULL, rolling the slot release back too.
 * The slot is on the node a claim reserved it on: `dispatched_node_id` when
 * set, else the placement snapshot `handler_node_id`. With neither there is
 * no node to return it to, so only the row is failed.
 */
async function failNeverDispatchedHeldInvocation(
  db: Db,
  workspaceId: string,
  row: {
    id: string;
    placementToken: string | null;
    reservedAt: Date;
    handlerNodeId: string | null;
    dispatchedNodeId: string | null;
  },
  cutoff: Date,
  error: string,
): Promise<boolean> {
  const matches = (column: AnyColumn, value: string | null) => (
    value === null ? sql`${column} IS NULL` : sql`${column} = ${value}`
  );
  const exactClaim = sql`${actionInvocations.status} = 'pending'
    AND ${actionInvocations.dispatchAttempts} = 0
    AND ${lte(actionInvocations.createdAt, cutoff)}
    AND ${eq(actionInvocations.spawnReservedAt, row.reservedAt)}
    AND ${matches(actionInvocations.spawnPlacementToken, row.placementToken)}
    AND ${matches(actionInvocations.handlerNodeId, row.handlerNodeId)}
    AND ${matches(actionInvocations.dispatchedNodeId, row.dispatchedNodeId)}`;
  const holdNodeId = row.dispatchedNodeId ?? row.handlerNodeId;
  const failedFields = {
    error,
    completedAt: new Date(),
    spawnReservedAt: null,
    spawnPlacementToken: null,
    handlerUnreachableSince: null,
  };
  if (!holdNodeId) {
    const failed = await db
      .update(actionInvocations)
      .set({ status: 'failed', ...failedFields })
      .where(and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, row.id),
        exactClaim,
      ))
      .returning({ id: actionInvocations.id });
    return failed.length > 0;
  }
  try {
    const [failedResult] = await runAtomicWrites(db, (writeDb) => [
      writeDb
        .update(actionInvocations)
        .set({
          status: sql`CASE WHEN ${exactClaim} THEN 'failed' ELSE NULL END`,
          ...failedFields,
        })
        .where(and(
          eq(actionInvocations.workspaceId, workspaceId),
          eq(actionInvocations.id, row.id),
        ))
        .returning({ id: actionInvocations.id }),
      writeDb
        .update(nodes)
        .set({
          reservedAgents: sql`CASE WHEN COALESCE(${nodes.reservedAgents}, 0) > 0
            THEN ${nodes.reservedAgents} - 1 ELSE 0 END`,
        })
        .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, holdNodeId))),
    ], { requireAtomic: true });
    return (failedResult as Array<{ id: string }>).length > 0;
  } catch (failure) {
    if (databaseConstraintKind(failure) === 'spawn_claim_changed') return false;
    throw failure;
  }
}

/**
 * Re-dispatch timed-out `dispatched` rows and due `pending` rows. Each status
 * is its own budgeted phase (so a slow dispatched lane cannot starve due
 * retries) and gets at most `maxRows` rows per run, oldest first, resuming
 * after the last row the previous run checked.
 */
async function rescheduleDueInvocations(
  db: Db,
  registry: NodeConnectionRegistry,
  timeoutMs: number,
  budget: SweepBudget,
  completionDeps?: InvocationCompletionDeps,
): Promise<void> {
  const now = new Date();
  const lanes = [
    {
      cursorId: `${SWEEP_CURSOR_PREFIX}dispatched`,
      due: and(
        eq(actionInvocations.status, 'dispatched'),
        lte(actionInvocations.dispatchedAt, new Date(now.getTime() - timeoutMs)),
      ),
    },
    {
      cursorId: `${SWEEP_CURSOR_PREFIX}pending`,
      due: and(
        eq(actionInvocations.status, 'pending'),
        lte(actionInvocations.retryAfterAt, now),
      ),
    },
  ];
  for (const lane of lanes) {
    budget.beginPhase();
    if (budget.spent()) continue;
    const after = await readSweepKey(db, lane.cursorId);
    const rows = await db
      .select()
      .from(actionInvocations)
      .where(and(lane.due, afterSweepKey(after)))
      .orderBy(asc(actionInvocations.createdAt), asc(actionInvocations.id))
      .limit(budget.maxRows);
    let checked = 0;
    for (const invocation of rows) {
      if (budget.spent()) break;
      checked++;
      try {
        const allowFallback = invocation.status === 'pending';
        if (await rescheduleNodeInvocation(db, registry, invocation, {
          allowAttemptedFallback: allowFallback,
          retryAfterAt: allowFallback ? null : nextRetryAfter(invocation.dispatchAttempts + 1),
          completionDeps,
        })) {
          budget.report.rescheduled++;
        }
      } catch {
        // Leave the invocation for the next sweep.
      }
    }
    await advanceSweepKey(db, lane.cursorId, rows, checked, budget.maxRows);
  }
}

/**
 * One bounded sweep run. Every phase selects at most `maxRowsPerPass` rows and
 * stops starting new row work once its share of `budgetMs` is spent; whatever
 * is left is re-selected by the next run, so the outcome for each invocation
 * is the same, only spread over runs. Each phase's share is what is left of
 * the budget divided by the phases still to run, so every phase gets a turn
 * every run. Returns the number of rescheduled invocations.
 */
export async function sweepTimedOutInvocations(
  db: Db,
  registry: NodeConnectionRegistry,
  opts: SweepTimedOutInvocationsOptions | number | null = {},
) {
  return withEngineOperation('invocations.sweep', undefined, () => sweepTimedOutInvocationsUnlabeled(db, registry, opts));
}

async function sweepTimedOutInvocationsUnlabeled(
  db: Db,
  registry: NodeConnectionRegistry,
  opts: SweepTimedOutInvocationsOptions | number | null,
) {
  const sweepOpts = typeof opts === 'number' || opts === null ? {} : opts;
  const timeoutMs = typeof opts === 'number' ? opts : sweepOpts.timeoutMs ?? ACTION_DISPATCH_TIMEOUT_MS;
  const report: SweepTimedOutInvocationsReport = {
    unreachableFailed: 0,
    neverDispatchedFailed: 0,
    neverDispatchedHeldReleased: 0,
    neverDispatchedDeferred: false,
    rescheduled: 0,
    budgetExhausted: false,
  };
  const budget = createSweepBudget(
    Math.max(0, sweepOpts.budgetMs ?? INVOCATION_SWEEP_BUDGET_MS),
    Math.max(1, Math.floor(sweepOpts.maxRowsPerPass ?? INVOCATION_SWEEP_MAX_ROWS_PER_PASS)),
    report,
  );
  try {
    await expireTaskInvocations(db);
    await failUnreachableAgentInvocations(
      db,
      registry,
      sweepOpts.handlerUnreachableTtlMs ?? ACTION_HANDLER_UNREACHABLE_TTL_MS,
      budget,
      sweepOpts.completionDeps,
    );
    await failNeverDispatchedExpiredInvocations(
      db,
      sweepOpts.pendingInvocationMaxAgeMs ?? PENDING_INVOCATION_MAX_AGE_MS,
      sweepOpts.neverDispatchedSweepGraceMs ?? NEVER_DISPATCHED_SWEEP_GRACE_MS,
      budget,
      sweepOpts.completionDeps,
    );
    await rescheduleDueInvocations(db, registry, timeoutMs, budget, sweepOpts.completionDeps);
  } finally {
    sweepOpts.onReport?.(report);
  }
  return report.rescheduled;
}

// Read the same snapshot as status and output. A claim can precede socket I/O,
// and restoring an unsent claim can rewind dispatchAttempts while retaining
// attemptedNodeIds. Neither field proves that the provider received a frame.
function explainSpawn(row: InvocationRow): string {
  if (row.status === 'completed') return 'The spawn completed.';
  if (row.status === 'failed') return 'The spawn failed. See the invocation error.';
  if (row.status === 'dispatched') return 'A dispatch is recorded. No final result is recorded.';
  if (row.status !== 'pending') return 'See the invocation status for the current state.';
  if (row.dispatchedNodeId) return 'The spawn is queued for its assigned node.';
  if (row.spawnPlacementToken) return 'The spawn is placed on its exact target and awaits dispatch.';
  if (row.dispatchAttempts > 0) return 'The spawn is pending again after a dispatch attempt. No node is assigned.';
  if (row.handlerUnreachableSince) return 'The spawn was marked unsent after placement.';
  if (row.handlerNodeId) return 'A target was selected. No dispatch attempt is recorded.';
  return 'No placement or dispatch attempt is recorded.';
}

function spawnDiagnostics(row: InvocationRow) {
  return {
    explanation: explainSpawn(row),
    dispatch_attempts: row.dispatchAttempts,
    initial_node_id: row.handlerNodeId,
    last_target_node_id: normalizeAttemptedNodeIds(row.attemptedNodeIds).at(-1) ?? null,
    // Dispatched rows can carry a timeout here. Only pending rows use it for retry.
    retry_after_at: row.status === 'pending' ? row.retryAfterAt?.toJSON() ?? null : null,
  };
}

export async function getInvocation(db: Db, workspaceId: string, actionName: string, invocationId: string) {
  const [row] = await db
    .select()
    .from(actionInvocations)
    .where(
      and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, invocationId),
        eq(actionInvocations.actionName, actionName),
      ),
    );

  if (!row) return null;
  const current = await expireTaskInvocation(db, row);
  return {
    ...publicInvocation(current),
    ...(current.invocationOrigin === 'builtin' && isSpawnInvocation(current.actionName)
      ? { spawn_diagnostics: spawnDiagnostics(current) }
      : {}),
  };
}
