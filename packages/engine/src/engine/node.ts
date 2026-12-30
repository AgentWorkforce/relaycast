import { nodeMayOwn, providerLive, filterAsync, nodeLivenessAuthority, inspectNodeLiveness, snapshotOnline, invalidateDirectPresence } from './nodeLiveness.js';
import { z } from 'zod';
import { isEngineOwnedSender } from './messageMetadata.js';
import { invalidateChannelCache } from './cache.js';
import { and, asc, eq, exists, gt, gte, inArray, isNotNull, isNull, like, lt, lte, ne, notExists, or, sql } from 'drizzle-orm';
import type {
  FleetAgentRecoverMessage,
  FleetAgentRegisterMessage,
  FleetBrokerToRelaycastMessage,
  FleetCapabilityAcceptance,
  FleetInventoryAgent,
  FleetNodeHeartbeatMessage,
  FleetNodeRegisterMessage,
  FleetProviderIdentity,
  FleetCapability,
  AgentRegisterReplyData,
} from '@relaycast/types';
import {
  FLEET_ACTION_CALLER_METADATA_KEY,
  FLEET_ACTION_CALLER_METADATA_VERSION,
  FLEET_DELIVERY_CURSOR_CAPABILITY,
  FLEET_REPLY_INTENT_CAPABILITY,
  NODE_CAPABILITIES,
  NODE_REGISTRATION_CONTRACT_V1,
  parseFleetBrokerToRelaycastMessage,
} from '@relaycast/types';
import type { getDb } from '../db/index.js';
import { actionInvocations, actions, agentIdentityAudit, agents, agentDeviceTokens, agentNodeBindings, channelMembers, channels, nodeProviders, nodes, workspaces } from '../db/tables.js';
import { deviceTokenLive, deviceTokenLiveCached, disconnectDeadNodeDeviceSockets, liveNodeBinding, nodeBindingDead, nodeBindingDeadCached, nodeDeviceJoin, nodeIsDeviceBound } from './agentDevice.js';
import { isWorkspaceExpired, WORKSPACE_EXPIRED_CODE, WORKSPACE_EXPIRED_MESSAGE } from '../auth/workspaceExpiry.js';
import { randomHex, sha256Hex } from '../lib/crypto.js';
import { codedError } from '../lib/httpError.js';
import type { RegistrationAdmission } from './registrationAdmission.js';
import { AdmissionDeniedError } from '../lib/admissionError.js';
import { acceptTaskInvocation, completeTaskInvocation } from './taskInvocation.js';
import {
  databaseConstraintKind,
  databaseUniqueViolation,
  hasBatchCapability,
  hasTransactionCapability,
  runAtomic,
  runAtomicWrites,
} from '../ports/database.js';
import { retryD1Write } from '../lib/d1Retry.js';
import { chunkValues } from '../lib/queryChunks.js';
import type { AtomicWrite, BatchCapability, EngineDb } from '../ports/database.js';
import type { PresenceTracker } from '../ports/presence.js';
import type { NodeConnectionRegistry } from '../ports/realtime.js';
import { NODE_LIVENESS_CHECKPOINT_INTERVAL_MS } from '../ports/nodeLiveness.js';
import { generateId } from './snowflake.js';
import {
  activeAgentNameConflictFilter,
  assertRegistrableAgentName,
  assertUnreservedAgentName,
  agentLivenessLoss,
  agentLivenessRefresh,
  RELEASED_AGENT_STATUS,
} from './agent.js';
import { rotateAgentIdentity } from './agentIdentity.js';
import { isNodeLive, isReusableForMachineMatch, nodeHasCapacity, NODE_LIVENESS_TTL_MS } from './placement.js';
import {
  DEFAULT_PROVIDER_NAME,
  assertActionTaskMode,
  capabilityKind,
  claimOrphanedGlobalAliases,
  effectiveActionCapabilities,
  heartbeatProvider,
  isProviderLive,
  markProviderOffline,
  materializeProviderActions,
  recomputeNodeAggregate,
  refreshNodeAggregate,
  removeProvider,
  upsertProvider,
} from './nodeProvider.js';
import { serializeNodeOp } from './nodeLock.js';
import {
  ACTION_DISPATCH_TIMEOUT_MS,
  completeNodeInvocation,
  detachInvocationsFromLostNode,
  dispatchCapacitySpawn,
  emitFailedInvocationEffects,
  isStrictBuiltinSpawnInvocation,
  rescheduleInvocationsForLostNode,
  rescheduleNodeInvocation,
} from './action.js';
import { emitInvocationCompletionEffects, emitAgentExitedEffects, emitNodeStatusEffects, fleetInvocationId } from './invocationCompletion.js';
import type { InvocationCompletionDeps, NodeOfflineReason } from './invocationCompletion.js';
import { acceptDeliveries, ackDeliveriesUpToSeq, ackNodeDelivery, CumulativeAckCommittedError, deliverPendingToNode, type DeliveryReplayDeps } from './delivery.js';
import { notifySenderDeliveryReceipts } from './deliveryReceipts.js';
import { issueCredential } from '../auth/credentials.js';
import * as sqlx from '../db/sqlx.js';

type Db = ReturnType<typeof getDb>;
type NodeRow = typeof nodes.$inferSelect;
type AgentRow = typeof agents.$inferSelect;
type NodeKind = 'ws' | 'http_push' | 'poll';
type NodeRole = 'direct' | 'broker';

const NODE_ROTATION_RECOVERY_TTL_MS = 24 * 60 * 60 * 1_000;

/** Minimal socket surface used by node-control dispatchers to send reply frames. */
export interface NodeSocketLike {
  send(data: string): void;
}

// A host retains this opaque context for retries of ONE logical control frame.
// The WeakMap is the authority: caller-supplied IDs or lookalike objects cannot
// choose an agent generation. The first actual subject read is the admission
// point, not an atomic snapshot of network arrival.
declare const nodeControlFrameBrand: unique symbol;
export type NodeControlFrameContext = { readonly [nodeControlFrameBrand]: true };
type FrameSubject = { id: string | null; error?: unknown };
type FrameContextState = { scope?: string; subject?: Promise<FrameSubject> };
const frameContexts = new WeakMap<NodeControlFrameContext, FrameContextState>();
export function createNodeControlFrameContext(): NodeControlFrameContext {
  const context = Object.freeze({}) as NodeControlFrameContext;
  frameContexts.set(context, {});
  return context;
}

function cumulativeFrameSubject(
  args: HandleNodeControlMessageArgs, providerName: string, agentName: string,
): Promise<FrameSubject> {
  const context = args.frameContext ?? createNodeControlFrameContext();
  const state = frameContexts.get(context);
  const scope = JSON.stringify([args.workspaceId, args.nodeId, providerName, args.connectionId ?? null, args.raw]);
  if (!state || (state.scope !== undefined && state.scope !== scope)) {
    return Promise.resolve({ id: null, error: codedError('Control frame retry scope changed', 'invalid_message', 400) });
  }
  state.scope = scope;
  // Capture once BEFORE the explicit node-control queue. A failed or missing
  // read remains failed/absent on retry; it must not adopt a recreated name.
  return state.subject ??= (async (): Promise<FrameSubject> => {
    try {
      const [subject] = await args.db.select({ id: agents.id }).from(agents).where(and(
        eq(agents.workspaceId, args.workspaceId), eq(agents.name, agentName),
        eq(agents.locationType, 'via_node'), eq(agents.locationNodeId, args.nodeId),
        sql`COALESCE(${agents.providerName}, 'default') = ${providerName}`,
      )).limit(1);
      return { id: subject?.id ?? null };
    } catch (error) { return { id: null, error }; }
  })();
}

export interface HandleNodeControlMessageArgs {
  db: EngineDb;
  registry: NodeConnectionRegistry;
  completionDeps?: InvocationCompletionDeps;
  /** Enables acknowledged agent presence for implicit direct-node heartbeats. */
  presence?: PresenceTracker;
  workspaceId: string;
  nodeId: string;
  socket?: NodeSocketLike;
  /**
   * The registry connection this frame arrived on. Providers are bound to it at
   * `node.register`; later frames resolve their provider from it. Absent when a
   * caller drives node control without a registry-managed socket.
   */
  connectionId?: string;
  /**
   * The device-token binding of the node token that OPENED this socket
   * (nodes.device_token_hash when it authenticated), not the node row's
   * current one, which a later mint may have changed.
   * - a string: opened with a device-bound node token;
   * - null: the host tracks bindings and this socket was opened unbound;
   * - undefined: the host does not track per-socket bindings. Every check
   *   then falls back to the node row's current binding (the weaker rule),
   *   never to "unbound".
   */
  connectionDeviceTokenHash?: string | null;
  /**
   * The hash of the node token that opened this socket, when the host tracks
   * it. An implicit direct node then recovers its agent only while it still
   * holds that token (see `rotateAgentIdentity`'s `originNodeTokenHash`).
   */
  connectionNodeTokenHash?: string;
  /**
   * Host admission for `agent.register` (see `createRegistrationAdmission`).
   * Absent when the host has no `admit` hook.
   */
  admitRegistration?: RegistrationAdmission;
  /**
   * The socket owner's copy of this workspace's deadline. Heartbeats check it
   * instead of reading `workspaces.expires_at`; every other gated frame reads
   * the row and refreshes the copy. Absent: every gated frame reads the row.
   */
  workspaceDeadline?: WorkspaceDeadlineHolder;
  /**
   * Read inside the serialized callback: true when a reconnect's
   * `node.register` superseded this frame's connection, even if that
   * connection's close has since been processed (the registry's own
   * `isConnectionSuperseded` forgets a closed connection). Either source
   * refuses the frame.
   */
  connectionSuperseded?: () => boolean;
  /**
   * The provider the connection held before a reconnect superseded it. A
   * settling frame it still sends (`action.result` for work dispatched to
   * it) resolves to this provider, which the invocation row names, rather
   * than to the cleared binding's `default` fallback.
   */
  supersededProviderName?: string;
  /**
   * Set by a socket owner that verified this `node.heartbeat` is identical to
   * the last heartbeat the engine accepted on this connection, in the same
   * liveness generation, under `role`: a durable checkpoint of unchanged
   * state. The engine skips the transition read and the drain, which only a
   * different earlier frame could have made necessary.
   */
  heartbeatCheckpoint?: { role: NodeRole };
  /** Reuse only for retries of this exact logical frame; never across frames. */
  frameContext?: NodeControlFrameContext;
  raw: string;
}

/**
 * A host-held copy of `workspaces.expires_at`. The deadline is set when the
 * workspace is created and only ever moves earlier (a deferred delete pulls it
 * to now), so a held copy enforces natural expiry exactly. `get` returns
 * undefined when the host holds no copy or wants it re-read; the host bounds
 * how long a copy may hide a deletion.
 */
export interface WorkspaceDeadlineHolder {
  get(): { expiresAt: Date | null } | undefined;
  set(expiresAt: Date | null): void;
}

function resolveProviderIdentity(
  message: { provider?: FleetProviderIdentity },
  nodeId: string,
  connectionId: string | undefined,
): FleetProviderIdentity {
  if (message.provider) return message.provider;
  // An implicit direct node is one agent's own delivery host, reached by one
  // client with that agent's credential; it never names a provider instance.
  // Its identity is the node itself, stable across sockets, so the attach
  // arbitration reads a reconnect as the same instance (the new socket
  // supersedes the old one) rather than a live duplicate. The connection id
  // would make every reconnect a conflict whenever the old socket's close
  // reaches the server after the new socket's register.
  if (nodeId.startsWith(IMPLICIT_DIRECT_NODE_ID_PREFIX)) return { name: DEFAULT_PROVIDER_NAME, instance_id: nodeId };
  return { name: DEFAULT_PROVIDER_NAME, instance_id: connectionId ?? generateId() };
}

type CapabilityLike = string | FleetCapability;

/** Id prefix of the implicit direct node minted for every agent; reserved. */
export const IMPLICIT_DIRECT_NODE_ID_PREFIX = 'node_direct_';

export function directNodeIdForAgent(agentId: string): string {
  return `${IMPLICIT_DIRECT_NODE_ID_PREFIX}${agentId}`;
}

function directNodeNameForAgent(agentId: string): string {
  return `direct-${agentId}`;
}

function isImplicitDirectLocation(agent: Pick<AgentRow, 'id' | 'locationNodeId'>): boolean {
  return agent.locationNodeId === directNodeIdForAgent(agent.id);
}

/**
 * An agent adopted onto a node keeps a provider identity that node can serve:
 * deliveries are pushed to the `(node, provider)` socket named by
 * `agents.provider_name`, so a provider the node does not serve is a silent
 * dead end. Precedence, most specific first:
 *
 *  1. The node already serves the agent's provider — keep it. It routes today,
 *     and it is the closest thing to evidence of which provider owns the agent;
 *     rewriting it would hand the agent to a sibling provider on the same host.
 *  2. The node serves exactly one provider — adopt it; there is no other answer.
 *  3. The node serves the synthetic `default` — adopt it as the generic
 *     fallback, since the agent's own provider is not served here.
 *  4. Otherwise (several named providers, none of them the agent's) nothing
 *     identifies the owner, so the existing provider stands rather than guessing.
 *
 * A node with no live providers at all falls through to (4): no socket exists
 * to adopt, and rewriting to a name nobody serves would not help. Callers pass
 * only live provider names — a persisted-but-offline row is a historical
 * manifest entry, not a connection deliveries can reach.
 */
function adoptNodeProviderName(current: string, nodeProviderNames: string[]): string {
  if (nodeProviderNames.includes(current)) return current;
  if (nodeProviderNames.length === 1) return nodeProviderNames[0];
  if (nodeProviderNames.includes(DEFAULT_PROVIDER_NAME)) return DEFAULT_PROVIDER_NAME;
  return current;
}

function normalizeCapabilities(capabilities: CapabilityLike[]): FleetCapability[] {
  return capabilities.map((capability) => (
    (typeof capability === 'string' ? capability : capability.name) === FLEET_REPLY_INTENT_CAPABILITY
      ? { name: FLEET_REPLY_INTENT_CAPABILITY, kind: 'capacity' }
      : typeof capability === 'string' ? { name: capability } : capability
  ));
}

const REPO_TAG_PREFIX = 'repo:';

function isRepoTag(tag: string): boolean {
  return tag.startsWith(REPO_TAG_PREFIX);
}

// Placement matches a node to an assignment by its `repo:<owner/name>` tag, so
// a node that can inject its own `repo:` tag can claim work for repositories it
// has no checkout of. Structured `repo_keys` is therefore the only source of
// repo advertisements: once a registration carries the field at all - even as an
// empty list - every caller-supplied `repo:` tag is dropped rather than merged.
// Registrations that omit the field entirely are pre-`repo_keys` clients and
// stay on the legacy tag-only path. Other tags round-trip, except server-owned
// tags (below), which a registration can never supply.
function registrationTags(message: FleetNodeRegisterMessage): string[] {
  const callerTags = message.tags.filter((tag) => !isServerOwnedTag(tag));
  if (!message.repo_keys) return [...new Set(callerTags)];
  return [...new Set([
    ...callerTags.filter((tag) => !isRepoTag(tag)),
    ...message.repo_keys.map((repoKey) => `repo:${repoKey}`),
  ])];
}

// `cloud:*` tags are server-owned lifecycle identity (sandbox provider, node
// type, sandbox id, route). The control plane writes them at enrollment through
// POST /v1/nodes; the broker on the node never learns them and re-registers
// with its own tag list, often `[]`. So `node.register` carries the enrolled
// `cloud:*` tags over and ignores any `cloud:*` tag in the frame: a connected
// node must not be able to shed the identity reclaim uses to find it, or forge
// one that makes it look like a different sandbox. Only enrollment sets them,
// and only enrollment clears them: re-enrolling replaces the whole tag set, so
// a `cloud:*` value a pre-reservation broker once registered is removed by
// re-enrolling the node, not by a later register frame. A frame's `cloud:*`
// tags are ignored with a server-side warning rather than rejected, so a
// broker still configured with one keeps coming online.
export const SERVER_OWNED_NODE_TAG_PREFIX = 'cloud:';

function isServerOwnedTag(tag: string): boolean {
  return tag.startsWith(SERVER_OWNED_NODE_TAG_PREFIX);
}

// The tags a broker registration writes: the row's current `cloud:*` tags,
// then the broker's own (already stripped of `cloud:*` by registrationTags).
// This is computed inside the UPDATE rather than from a row read earlier,
// because a concurrent re-enroll can replace the `cloud:*` set in between and
// a read-then-write would put the stale set back. runAtomic is not isolated on
// every adapter (it runs unwrapped on D1) and enrollment does not take the
// node lock, so a single statement is the only boundary that holds everywhere.
// `substr` keeps the match case-sensitive like isServerOwnedTag; LIKE would not.
function brokerTagsPreservingServerOwned(db: object, callerTags: string[]) {
  return sql<string[]>`(
    SELECT ${sqlx.jsonAgg(db, sql.raw('value'))} FROM (
      SELECT 0 AS src, key AS pos, value FROM ${sqlx.jsonEach(db, nodes.tags, { elements: 'text' })}
        WHERE substr(value, 1, ${SERVER_OWNED_NODE_TAG_PREFIX.length}) = ${SERVER_OWNED_NODE_TAG_PREFIX}
      UNION ALL
      SELECT 1 AS src, key AS pos, value FROM ${sqlx.jsonEach(db, JSON.stringify(callerTags), { elements: 'text' })}
      ORDER BY src, pos
    )
  )`;
}

function supportsProviderDeliveryReadiness(registry: NodeConnectionRegistry): boolean {
  return typeof registry.setProviderDeliveryReadiness === 'function'
    && typeof registry.markProviderAgentsDeliveryReady === 'function'
    && typeof registry.isProviderAgentDeliveryReady === 'function';
}

/**
 * Whether a provider's current registration advertised the delivery-cursor
 * capability. Registration persists the advertised set, so later frames on the
 * same provider can recover the handshake `node.register` negotiated without
 * the client re-asserting it.
 */
async function providerAdvertisesDeliveryCursor(
  db: EngineDb,
  workspaceId: string,
  nodeId: string,
  providerName: string,
): Promise<boolean> {
  const [provider] = await db
    .select({ capabilities: nodeProviders.capabilities })
    .from(nodeProviders)
    .where(and(
      eq(nodeProviders.workspaceId, workspaceId),
      eq(nodeProviders.nodeId, nodeId),
      eq(nodeProviders.name, providerName),
    ));
  return provider?.capabilities?.some(
    (capability) => capability.name === FLEET_DELIVERY_CURSOR_CAPABILITY,
  ) ?? false;
}

/**
 * Capabilities that are NEGOTIATED at `node.register` (answered in its
 * acceptance list and wired into the connection's delivery mode) rather than
 * merely advertised. A heartbeat refreshes the provider's roster of spawn /
 * action capacity; it is not a renegotiation, so it may neither drop nor
 * introduce one of these. Dropping would demote a live cursor-gated connection
 * that was deliberately denied the register-time flush — stranding its backlog;
 * introducing would promote an immediate connection and replay frames that
 * flush already sent. The registered value stands until the next
 * `node.register`.
 */
const NEGOTIATED_PROTOCOL_CAPABILITIES: readonly string[] = [FLEET_DELIVERY_CURSOR_CAPABILITY, FLEET_REPLY_INTENT_CAPABILITY];

function isNegotiatedProtocolCapability(capability: FleetCapability): boolean {
  return NEGOTIATED_PROTOCOL_CAPABILITIES.includes(capability.name);
}

function withRegisteredProtocolCapabilities(
  heartbeatCapabilities: FleetCapability[],
  registeredCapabilities: FleetCapability[],
): FleetCapability[] {
  return [
    ...heartbeatCapabilities.filter((capability) => !isNegotiatedProtocolCapability(capability)),
    ...registeredCapabilities.filter(isNegotiatedProtocolCapability),
  ];
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, field]) => field !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, field]) => `${JSON.stringify(key)}:${stableJson(field)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Order-insensitive structural equality on capability sets. The persisted
 * manifest is a JSON round-trip of what the client sent, so key order and
 * absent-vs-undefined fields must not count as a roster change.
 */
function sameCapabilities(a: FleetCapability[], b: FleetCapability[]): boolean {
  if (a.length !== b.length) return false;
  const left = a.map(stableJson).sort();
  const right = b.map(stableJson).sort();
  return left.every((entry, index) => entry === right[index]);
}

/**
 * Whether the provider's LIVE connection negotiated cursor-gated delivery at
 * `node.register` — i.e. whether it was denied the register-time flush and so
 * depends on a later certification to replay.
 *
 * The registry owns that answer: `node.register` hands it the negotiated mode
 * per connection, and a reconnect starts a fresh one. Ask it first. Only a
 * registry that does not expose the mode (an out-of-process owner on an older
 * contract) falls back to the persisted advertisement — which heartbeats keep
 * off-limits (see `heartbeatNode`) precisely so the fallback answers for the
 * registration rather than for the latest roster snapshot.
 *
 * When the method DOES exist, its `undefined` is an answer too: the connection
 * asking is not the provider's current owner (a superseded connection whose
 * frame queued behind the replacement's register). Reading the persisted
 * advertisement then would classify a stale connection's sync by whichever
 * registration owns the provider now — replaying certified deliveries to a
 * connection that has not certified those sessions. A registry that can
 * answer gets the last word; the fallback is only for one that cannot.
 */
async function connectionNegotiatedDeliveryCursor(
  db: EngineDb,
  registry: NodeConnectionRegistry,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  connectionId: string | undefined,
): Promise<boolean> {
  if (!supportsProviderDeliveryReadiness(registry)) return false;
  if (registry.providerDeliveryReadinessMode) {
    return registry.providerDeliveryReadinessMode(workspaceId, nodeId, providerName, connectionId)
      === 'agent_scoped';
  }
  return providerAdvertisesDeliveryCursor(db, workspaceId, nodeId, providerName);
}

function requestId(message: { id?: string }): string {
  return message.id ?? generateId();
}

function publicNode(row: NodeRow, now?: number, authoritativeLive?: boolean, authorityStatus?: 'online' | 'offline' | 'unknown') {
  const live = authoritativeLive ?? isNodeLive(row, now);
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    role: row.role,
    machine_id: row.machineId,
    delivery_adapter: row.deliveryAdapter,
    delivery: redactDeliveryConfig(row.deliveryConfig),
    capabilities: row.capabilities,
    tags: row.tags,
    version: row.version,
    status: live ? 'online' : 'offline',
    ...(authorityStatus ? { liveness_status: authorityStatus } : {}),
    live,
    handlers_live: live && row.handlersLive,
    load: row.loadReported ? row.load : null,
    active_agents: row.activeAgents,
    // `active_agents` is only an authoritative live occupancy count while the
    // node is proven live within NODE_LIVENESS_TTL_MS. Once a node goes
    // offline, its last-reported value is frozen history: it can no longer
    // change and must not be presented as current capacity. Callers that
    // need current occupancy must check this flag rather than assuming a
    // non-null `active_agents` means "right now".
    active_agents_stale: !live,
    max_agents: row.maxAgents,
    last_heartbeat_at: row.lastHeartbeatAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
  };
}

const SENSITIVE_DELIVERY_KEY = /api[_-]?key|authorization|cookie|credential|headers|password|private[_-]?key|secret|token/i;

function redactDeliveryValue(key: string | null, value: unknown): unknown {
  if (key && /^headers$/i.test(key) && value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).map((name) => [name, '[redacted]']));
  }
  if (key && SENSITIVE_DELIVERY_KEY.test(key)) {
    return '[redacted]';
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDeliveryValue(null, item));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([childKey, childValue]) => [
        childKey,
        redactDeliveryValue(childKey, childValue),
      ]),
    );
  }
  return value;
}

function redactDeliveryConfig(config: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!config) return null;
  return redactDeliveryValue(null, config) as Record<string, unknown>;
}

function normalizeLegacyNodeShape(kind: string, role?: string | null): { kind: NodeKind; role: NodeRole } {
  if (kind === 'fleet_ws') return { kind: 'ws', role: 'broker' };
  if (kind === 'direct_ws') return { kind: 'ws', role: 'direct' };
  if (kind === 'http_push') return { kind: 'http_push', role: role === 'broker' ? 'broker' : 'direct' };
  if (kind === 'poll') return { kind: 'poll', role: role === 'broker' ? 'broker' : 'direct' };
  return { kind: 'ws', role: role === 'direct' ? 'direct' : 'broker' };
}

function defaultAdapter(kind: NodeKind, deliveryConfig?: Record<string, unknown> | null): string {
  if (kind === 'ws') return 'ws.node.v1';
  if (kind === 'poll') return 'poll.v1';
  const auth = deliveryConfig?.auth;
  const authType = auth && typeof auth === 'object' && !Array.isArray(auth)
    ? (auth as { type?: unknown }).type
    : undefined;
  if (authType === 'hmac_sha256') return 'http.hmac.v1';
  if (authType === 'bearer') return 'http.bearer.v1';
  if (authType === 'static_headers') return 'http.static_headers.v1';
  return 'http.basic.v1';
}

function normalizeLegacyAdapter(adapter: string | null | undefined): string | undefined {
  if (!adapter) return undefined;
  if (adapter === 'fleet.ws.v1' || adapter === 'direct.ws.v1') return 'ws.node.v1';
  return adapter;
}

/** Refuse a direct-node mint whose agent credential was replaced after the caller authenticated. */
async function assertAgentCredentialCurrent(db: Db, workspaceId: string, agentId: string, tokenHash: string): Promise<void> {
  const [current] = await db.select({ id: agents.id }).from(agents).where(and(
    eq(agents.workspaceId, workspaceId),
    eq(agents.id, agentId),
    ne(agents.status, RELEASED_AGENT_STATUS),
    or(
      eq(agents.tokenHash, tokenHash),
      and(eq(agents.previousTokenHash, tokenHash), gt(agents.previousTokenExpiresAt, new Date())),
    ),
  ));
  if (!current) {
    throw codedError('The agent credential changed before the node token was minted', 'agent_identity_conflict', 409);
  }
}

/** Attempts of a direct-node mint that keeps losing its row to a concurrent mint. */
const DIRECT_MINT_ATTEMPTS = 3;

export async function createNodeToken(
  db: Db,
  workspaceId: string,
  data: {
    node_id?: string;
    name: string;
    machine_id?: string;
    kind?: NodeKind;
    role?: NodeRole;
    delivery_adapter?: string;
    delivery?: Record<string, unknown> | null;
    capabilities?: CapabilityLike[];
    max_agents?: number;
    tags?: string[];
    version?: string;
  },
  authorization: {
    expectedTokenHash?: string;
    directAgentId?: string;
    /**
     * With `directAgentId`: the agent's token hash when the caller was
     * authenticated. The mint applies only while the agent still holds it (or
     * a rotation moved it to the grace slot), so a takeover or revocation that
     * commits in between is not undone by a late mint.
     */
    directAgentTokenHash?: string;
    /**
     * With `directAgentId`: the hash of the person's device token that asked
     * for this node token. The minted token is bound to it (nodes.device_token_hash)
     * and dies with it. Absent: an unbound node token, as before.
     */
    deviceTokenHash?: string;
    /**
     * Keyed recovery for a rotation (with `expectedTokenHash`) or a first
     * enrollment (without). The token is derived from the caller's secrets and
     * the request, never stored: a replay re-derives it and matches the hash.
     */
    keyedRecovery?: {
      /** The deterministic token, under each tag the deployment knows (current first). */
      replacementTokens: readonly string[];
      idempotencyKeyHash: string;
      requestDigest: string;
    };
    /** Host admission, consulted only when this enrolls a NEW device. */
    admitRegistration?: RegistrationAdmission;
  } = {},
  attempt = 1,
): Promise<ReturnType<typeof publicNode> & { token: string }> {
  const token = authorization.keyedRecovery?.replacementTokens[0] ?? await issueCredential(db, 'node', workspaceId);
  const tokenHash = await sha256Hex(token);
  const name = data.name.startsWith('#') ? data.name.slice(1) : data.name;
  // Reject names that are empty or still #-prefixed after normalization: an
  // empty name is unreachable via /v1/nodes/:name, and a residual "#" would
  // dodge every name lookup (including the conflict check below).
  if (!name || name.startsWith('#')) {
    throw codedError('Node name must be non-empty and cannot begin with "#"', 'invalid_node_name', 400);
  }
  // `node_direct_<agent id>` is the engine-minted implicit direct node, which
  // the device count excludes. The namespace is reserved so a host cannot
  // enroll a node that is miscounted as implicit.
  if (
    data.node_id !== undefined
    && authorization.directAgentId === undefined
    && data.node_id.startsWith(IMPLICIT_DIRECT_NODE_ID_PREFIX)
  ) {
    throw codedError(
      `Node ids beginning with "${IMPLICIT_DIRECT_NODE_ID_PREFIX}" are reserved for implicit direct nodes`,
      'reserved_node_id',
      400,
    );
  }
  // Enrollment keys on node_id (the stable identity) when supplied; the name
  // lookup is only a fallback for callers without a stable id. A name held by
  // a *different* node id is a conflict — mirroring node.register — never a
  // silent rewrite of the other node.
  const existing = await resolveNodeForEnroll(db, workspaceId, data, authorization.expectedTokenHash);
  if (data.node_id !== undefined) {
    const nameHolder = await getNodeByName(db, workspaceId, name);
    if (nameHolder && nameHolder.id !== data.node_id) {
      throw codedError(`Node name "${name}" is already enrolled by another node`, 'node_name_conflict', 409);
    }
  }
  const now = new Date();
  const existingShape = existing ? normalizeLegacyNodeShape(existing.kind, existing.role) : null;
  const normalized = normalizeLegacyNodeShape(
    data.kind ?? existing?.kind ?? 'ws',
    data.role ?? existing?.role ?? (data.max_agents !== undefined && data.max_agents > 1 ? 'broker' : undefined),
  );
  const kind = normalized.kind;
  const role = normalized.role;
  // When the node shape (transport or role) changes on update, recompute the
  // delivery adapter and capacity instead of reusing the stale values: rotating
  // an http_push node to ws must not keep an http.* adapter, and switching a
  // broker to direct must not retain a capacity > 1.
  const shapeChanged = !!existingShape && (existingShape.kind !== kind || existingShape.role !== role);
  const deliveryConfig = data.delivery === undefined ? existing?.deliveryConfig ?? null : data.delivery;
  const deliveryAdapter = data.delivery_adapter
    ?? (!shapeChanged && data.delivery === undefined ? normalizeLegacyAdapter(existing?.deliveryAdapter) : undefined)
    ?? defaultAdapter(kind, deliveryConfig);
  const maxAgents = role === 'direct'
    ? (data.max_agents ?? 1)
    : (data.max_agents ?? existing?.maxAgents ?? 0);
  if (role === 'direct' && maxAgents !== 1) {
    throw codedError('Direct nodes can bind at most one agent', 'direct_node_capacity_exceeded', 400);
  }
  // Only a NEW device is admitted. Rotating or re-enrolling an established
  // row never is (its role may change, but it was admitted when it was
  // enrolled), and an agent's implicit direct node — minted on its behalf,
  // never enrolled by a host — is its own WebSocket, not a device.
  if (!existing && authorization.directAgentId === undefined && authorization.admitRegistration) {
    await authorization.admitRegistration('register_device');
  }

  const hasPresentedTokenProof = authorization.expectedTokenHash !== undefined;
  const recovery = authorization.keyedRecovery;
  // A replay returns the token the first attempt committed, whichever tag it
  // carries; a new rotation or enrollment mints under the current one.
  const replacements = recovery
    ? await Promise.all(recovery.replacementTokens.map(async (replacement) => ({ token: replacement, hash: await sha256Hex(replacement) })))
    : [];
  /** The row's recovery binding matches this key and body, inside its window. */
  const keyedBindingMatches = (candidate: NodeRow) => recovery !== undefined
    && candidate.rotationIdempotencyKeyHash === recovery.idempotencyKeyHash
    && candidate.rotationRequestDigest === recovery.requestDigest
    && candidate.previousTokenExpiresAt !== null
    && candidate.previousTokenExpiresAt.getTime() > now.getTime();
  // A keyed rotation retains the superseded proof it was authorized by; a
  // keyed first enrollment is a rotation from nothing and retains none
  // (`previousTokenHash` stays null). Either way the row replays only to a
  // caller presenting exactly the proof it retained — none, for a create —
  // inside the window, so a caller that never saw the minted token recovers it.
  const isIdempotentReplay = (candidate: NodeRow) =>
    candidate.previousTokenHash === (authorization.expectedTokenHash ?? null)
    && keyedBindingMatches(candidate);
  /** The token a row committed by this exact keyed request holds, if it is one. */
  const replayedToken = (candidate: NodeRow): string | undefined => {
    const committed = replacements.find((replacement) => replacement.hash === candidate.tokenHash);
    return committed && isIdempotentReplay(candidate) ? committed.token : undefined;
  };

  if (existing) {
    const authorizedDirectNode = authorization.directAgentId !== undefined
      && existing.id === directNodeIdForAgent(authorization.directAgentId)
      && existing.role === 'direct';
    const replayed = replayedToken(existing);
    if (replayed) {
      return { ...publicNode(existing), token: replayed };
    }
    if (!hasPresentedTokenProof && !authorizedDirectNode) {
      throw codedError(
        'Node already exists; its current node token is required to rotate or modify it',
        'node_token_proof_required',
        409,
      );
    }
    // A keyed rotation by proof retains the superseded hash and its key/body
    // binding for the recovery window; an agent's implicit direct node, minted
    // on its authority rather than a proof, never does.
    const keyedRotation = hasPresentedTokenProof && !authorizedDirectNode && recovery !== undefined;
    // `existing` was read first, and the UPDATE below requires its token hash:
    // an identity change before this check is seen here, and one after it
    // overwrote that hash in its own atomic unit.
    const fencedMint = authorizedDirectNode && authorization.directAgentTokenHash !== undefined;
    if (fencedMint) await assertAgentCredentialCurrent(db, workspaceId, authorization.directAgentId!, authorization.directAgentTokenHash!);
    const [updated] = await db
      .update(nodes)
      .set({
        name,
        tokenHash,
        // An agent's own mint binds (or unbinds) by the credential it used; a
        // rotation by proof keeps the proving token's binding.
        deviceTokenHash: authorizedDirectNode ? authorization.deviceTokenHash ?? null : existing.deviceTokenHash,
        previousTokenHash: keyedRotation ? authorization.expectedTokenHash : null,
        previousTokenExpiresAt: keyedRotation ? new Date(now.getTime() + NODE_ROTATION_RECOVERY_TTL_MS) : null,
        rotationIdempotencyKeyHash: keyedRotation ? recovery.idempotencyKeyHash : null,
        rotationRequestDigest: keyedRotation ? recovery.requestDigest : null,
        kind,
        role,
        deliveryAdapter,
        deliveryConfig,
        capabilities: normalizeCapabilities(data.capabilities ?? existing.capabilities),
        machineId: data.machine_id ?? existing.machineId,
        // The credential just changed, so whatever the previous holder proved
        // no longer applies to this row. Without clearing it, a row reused once
        // still looks proven and could be reused again immediately, revoking
        // the token this call is handing out.
        provenLiveAt: null,
        maxAgents,
        tags: data.tags ?? existing.tags,
        version: data.version ?? existing.version,
        status: 'offline',
        handlersLive: false,
        load: 0,
        loadReported: false,
      })
      // Token proof is a generation fence, not just a read-time check. If a
      // concurrent rotation changes the credential after `existing` was read,
      // this request must not overwrite the winner with stale authority.
      .where(and(
        eq(nodes.workspaceId, workspaceId),
        eq(nodes.id, existing.id),
        // Accepted reconnect/register advances this revision before its lease.
        ...(nodeLivenessAuthority(db) ? [eq(nodes.livenessRevision, existing.livenessRevision)] : []),
        ...(hasPresentedTokenProof && !authorizedDirectNode
          ? [eq(nodes.tokenHash, authorization.expectedTokenHash!)]
          : []),
        ...(fencedMint ? [eq(nodes.tokenHash, existing.tokenHash)] : []),
      ))
      .returning();
    if (!updated) {
      // Two identical retries can both read the previous generation before
      // either update runs. If the other request committed this exact keyed
      // rotation, recover its result instead of returning a spurious conflict.
      const winner = recovery ? await getNodeById(db, workspaceId, existing.id) : null;
      const replayedByWinner = winner ? replayedToken(winner) : undefined;
      if (winner && replayedByWinner) {
        return { ...publicNode(winner), token: replayedByWinner };
      }
      // A concurrent mint for the same agent won the row: mint over it, as
      // before, but only after checking the agent credential again.
      if (fencedMint && attempt < DIRECT_MINT_ATTEMPTS) {
        return createNodeToken(db, workspaceId, data, authorization, attempt + 1);
      }
      throw codedError(
        'Node token changed before enrollment completed; retry with the current node token',
        'node_token_proof_required',
        409,
      );
    }
    return { ...publicNode(updated), token };
  }

  // The route ensures the direct node row first; it is gone only when the
  // agent was deleted since, and minting would restore its node.
  if (authorization.directAgentTokenHash !== undefined) {
    throw codedError('The agent changed before the node token was minted', 'agent_identity_conflict', 409);
  }

  // A keyed first enrollment (no proof, no direct-agent authority) retains its
  // key/body binding for the recovery window so a lost 201 can be replayed.
  const keyedCreate = recovery !== undefined && !hasPresentedTokenProof && authorization.directAgentId === undefined;
  try {
    const [created] = await db
      .insert(nodes)
      .values({
        id: data.node_id ?? `node_${generateId()}`,
        workspaceId,
        name,
        tokenHash,
        deviceTokenHash: authorization.directAgentId !== undefined ? authorization.deviceTokenHash ?? null : null,
        previousTokenHash: null,
        previousTokenExpiresAt: keyedCreate ? new Date(now.getTime() + NODE_ROTATION_RECOVERY_TTL_MS) : null,
        rotationIdempotencyKeyHash: keyedCreate ? recovery.idempotencyKeyHash : null,
        rotationRequestDigest: keyedCreate ? recovery.requestDigest : null,
        kind,
        role,
        deliveryAdapter,
        deliveryConfig,
        capabilities: normalizeCapabilities(data.capabilities ?? []),
        machineId: data.machine_id ?? null,
        maxAgents,
        tags: data.tags ?? [],
        version: data.version ?? 'unknown',
        status: 'offline',
        handlersLive: false,
        load: 0,
        loadReported: false,
        activeAgents: 0,
        createdAt: now,
      })
      .returning();
    return { ...publicNode(created), token };
  } catch (err: unknown) {
    // Two identical keyed first enrollments can both miss the lookup before
    // either inserts; they derive the same token, so the loser trips the
    // token_hash (or node id) uniqueness. Recover the winner's row instead of
    // surfacing the constraint.
    if (!keyedCreate) throw err;
    let winner: NodeRow | null;
    try {
      winner = await getNodeByTokenHash(db, tokenHash);
    } catch {
      // The insert's own failure is the one to report, not the lookup's.
      throw err;
    }
    const replayedByWinner = winner && winner.workspaceId === workspaceId ? replayedToken(winner) : undefined;
    if (winner && replayedByWinner) {
      return { ...publicNode(winner), token: replayedByWinner };
    }
    throw err;
  }
}

/** Whether the node still accepts the token with this hash (its current one, or the one before a rotation). */
export async function nodeHoldsTokenHash(db: Db, workspaceId: string, nodeId: string, tokenHash: string): Promise<boolean> {
  const [row] = await db.select({ id: nodes.id }).from(nodes).where(and(
    eq(nodes.workspaceId, workspaceId),
    eq(nodes.id, nodeId),
    or(eq(nodes.tokenHash, tokenHash), eq(nodes.previousTokenHash, tokenHash)),
  ));
  return Boolean(row);
}

/** The node a token names, unless it is bound to a device token that is no longer live. */
export async function getNodeByTokenHash(db: Db, tokenHash: string) {
  const [row] = await db.select({ node: nodes }).from(nodes)
    .leftJoin(agentDeviceTokens, nodeDeviceJoin())
    .where(and(eq(nodes.tokenHash, tokenHash), liveNodeBinding(new Date())));
  return row?.node ?? null;
}

export async function getNodeByName(db: Db, workspaceId: string, name: string) {
  const normalized = name.startsWith('#') ? name.slice(1) : name;
  const [node] = await db
    .select()
    .from(nodes)
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.name, normalized)));
  return node ?? null;
}

export async function getNodeById(db: Db, workspaceId: string, nodeId: string) {
  const [node] = await db
    .select()
    .from(nodes)
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));
  return node ?? null;
}

/**
 * How many *reusable* rows sharing one machine_id the enroll lookup will
 * consider. Live rows are excluded in SQL before this bound applies, so a
 * machine with many live brokers cannot push its one offline row out of range.
 */
const MACHINE_MATCH_SCAN_LIMIT = 20;

/**
 * The broker a machine already has on the roster and is no longer running.
 *
 * Scoped to `broker` deliberately: a broker is the node-of-many fleet host and
 * a machine runs one, so machine_id identifies it. A `direct` node is a
 * node-of-one delivery host and a single machine legitimately runs many of
 * them, so machine_id is not a key there and must never collapse them.
 *
 * A LIVE incumbent is never returned. Adopting one would rename a running
 * broker and rotate its token out from under it — the caller cannot be that
 * host coming back, because that host has not left. Only a node that is gone
 * can be the one re-enrolling. Skipping the live row lets the caller fall
 * through to a new node instead, which is the right answer for the legitimate
 * duplicate too: a VM cloned from a snapshot, or containers baked from one
 * image, carry the same machine_id and run CONCURRENTLY, so they are genuinely
 * separate nodes. Declining the match costs an extra roster row; rejecting the
 * enrollment outright would break a whole fleet booted from one image.
 *
 * Current-token proof selects its exact reusable generation when several
 * brokers share one machine. Without matching proof, the fallback remains
 * oldest-first so a roster converges instead of picking arbitrarily.
 */
export async function getBrokerNodeByMachineId(
  db: Db,
  workspaceId: string,
  machineId: string,
  expectedTokenHash?: string,
) {
  // Exclude live rows in SQL so the bound below counts only reusable
  // candidates. Bounding first and filtering after would let a machine with
  // enough live brokers hide its one offline row past the limit, and enrollment
  // would insert a new row instead of reusing it.
  const now = new Date();
  const liveCutoff = new Date(now.getTime() - NODE_LIVENESS_TTL_MS);
  const reusableWhere = and(
    eq(nodes.workspaceId, workspaceId),
    eq(nodes.machineId, machineId),
    eq(nodes.role, 'broker'),
    // Mirrors isReusableForMachineMatch in full, so the scan bound below
    // counts only rows that are actually reusable. A stale proof alone is not
    // enough: a broker that registered recently has a fresh lastHeartbeatAt
    // and is therefore live, and admitting those here would let them crowd
    // the window and hide the one reusable row behind them.
    isNotNull(nodes.provenLiveAt),
    lt(nodes.provenLiveAt, liveCutoff),
    // not live — mirrors isNodeLive
    or(
      ne(nodes.status, 'online'),
      isNull(nodes.lastHeartbeatAt),
      lt(nodes.lastHeartbeatAt, liveCutoff),
    ),
    // no future-dated heartbeat — server clock rollback
    or(isNull(nodes.lastHeartbeatAt), lte(nodes.lastHeartbeatAt, now)),
  );

  // Several legitimate brokers may share one machine id (VM clones and
  // containers are common). When the caller retains its token, select that
  // exact reusable generation before the oldest-row fallback so one broker's
  // proof is never checked against a sibling row.
  if (expectedTokenHash !== undefined) {
    const [provenCandidate] = await db
      .select()
      .from(nodes)
      .where(and(reusableWhere, eq(nodes.tokenHash, expectedTokenHash)))
      .limit(1);
    if (provenCandidate && await reusableMachineNode(db, provenCandidate)) {
      return provenCandidate;
    }
  }

  const candidates = await db
    .select()
    .from(nodes)
    .where(reusableWhere)
    .orderBy(asc(nodes.createdAt), asc(nodes.id))
    .limit(MACHINE_MATCH_SCAN_LIMIT);
  // The SQL above is a pre-filter for `isReusableForMachineMatch`, which is the
  // single definition of reusability and mirrors it exactly — including
  // treating an `online` row with a future heartbeat as live. Re-checking here
  // keeps that definition authoritative rather than trusting the query alone.
  return (await filterAsync(candidates, node => reusableMachineNode(db, node)))[0] ?? null;
}

/**
 * The role an enroll is asking for, derived from the request alone.
 *
 * Enrollment's role default depends on `kind` (`ws` is a broker; `http_push`
 * and `poll` are direct) and on `max_agents`, and the machine lookup has to
 * know it *before* it runs. Otherwise a machine that already has a broker has
 * that broker rotated -- and its transport rewritten to http_push or poll --
 * by a node enrolling alongside it without an explicit `role`. That failure
 * would be silent and would move a live node's identity, which is worse than
 * the roster growth this dedupe exists to stop.
 */
export function requestedNodeRole(data: { kind?: string; role?: NodeRole; max_agents?: number }): NodeRole {
  if (data.role) return data.role;
  return normalizeLegacyNodeShape(
    data.kind ?? 'ws',
    data.max_agents !== undefined && data.max_agents > 1 ? 'broker' : undefined,
  ).role;
}

/**
 * Resolve the node an enroll (POST /v1/nodes) targets: by node_id when
 * supplied, then by name, then by machine_id.
 *
 * The machine_id step is what stops the roster refilling. A host that enrolls
 * without a persisted node_id arrives under a fresh name on every boot, and
 * each of those names used to mint a brand-new row that nothing ever reclaimed.
 * Falling back to the machine's existing broker lets an authorized holder
 * rotate the row that is already there. createNodeToken separately requires
 * current-node-token proof for enrollment, or authenticated-agent authorization
 * for that agent's canonical direct node, before an existing row can change.
 *
 * node_id and name still win, so a caller that pins either keeps the exact
 * identity it asked for; passing node_id is the way to opt out of machine
 * grouping and run two brokers on one host.
 *
 * The machine step only ever matches a node that is not live — see
 * getBrokerNodeByMachineId — so a running broker is never adopted by another
 * caller presenting its machine_id.
 */
export async function resolveNodeForEnroll(
  db: Db,
  workspaceId: string,
  data: { node_id?: string; name: string; machine_id?: string; kind?: string; role?: NodeRole; max_agents?: number },
  expectedTokenHash?: string,
) {
  if (data.node_id !== undefined) {
    const byId = await getNodeById(db, workspaceId, data.node_id);
    if (byId) return byId;
    // A caller retrying a committed rotation may change the request body by
    // mistake. Resolve the superseded proof below so that request is rejected
    // against the rotated row rather than treated as a new-node enrollment.
    return expectedTokenHash === undefined
      ? null
      : getNodeByPreviousTokenHash(db, workspaceId, expectedTokenHash);
  }
  const byName = await getNodeByName(db, workspaceId, data.name);
  if (byName) return byName;
  if (data.machine_id !== undefined && requestedNodeRole(data) === 'broker') {
    const byMachine = await getBrokerNodeByMachineId(db, workspaceId, data.machine_id, expectedTokenHash);
    if (byMachine) return byMachine;
  }
  // Machine reuse clears provenLiveAt, so a committed keyed rotation no
  // longer qualifies for the normal reusable-row lookup. Falling back to the
  // bounded superseded proof makes an exact retry recoverable and a changed
  // body/key fail closed instead of inserting a second node.
  return expectedTokenHash === undefined
    ? null
    : getNodeByPreviousTokenHash(db, workspaceId, expectedTokenHash);
}

async function getNodeByPreviousTokenHash(db: Db, workspaceId: string, tokenHash: string) {
  const [node] = await db
    .select()
    .from(nodes)
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.previousTokenHash, tokenHash)))
    .limit(1);
  return node ?? null;
}

export interface RegisterNodeResult {
  node: ReturnType<typeof publicNode>;
  acceptance: FleetCapabilityAcceptance[];
  provider: FleetProviderIdentity;
}

export async function registerNode(
  db: Db,
  workspaceId: string,
  authenticatedNodeId: string,
  message: FleetNodeRegisterMessage,
  provider: FleetProviderIdentity,
): Promise<RegisterNodeResult> {
  if (message.node_id !== authenticatedNodeId) {
    throw codedError('node_id does not match the authenticated node token', 'node_id_mismatch', 403);
  }

  const now = new Date();
  const [existing] = await db
    .select()
    .from(nodes)
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, authenticatedNodeId)));
  if (!existing) {
    throw codedError('Node token is not enrolled in this workspace', 'node_not_found', 404);
  }

  const tags = registrationTags(message);
  const ignoredServerOwnedTags = [...new Set(message.tags.filter(isServerOwnedTag))];
  if (ignoredServerOwnedTags.length > 0) {
    // Not rejected: a broker whose manifest predates the reserved namespace
    // must still come online. But dropping part of a valid frame without a
    // trace hides the misconfiguration, so record which tags were ignored.
    console.warn('[node.register] ignored server-owned tags', {
      workspaceId,
      nodeId: authenticatedNodeId,
      prefix: SERVER_OWNED_NODE_TAG_PREFIX,
      tags: ignoredServerOwnedTags,
    });
  }

  const [existingByName] = await db
    .select()
    .from(nodes)
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.name, message.name)));

  if (existingByName && existingByName.id !== authenticatedNodeId) {
    throw codedError(`Node name "${message.name}" is already enrolled`, 'node_name_conflict', 409);
  }

  // Direct nodes are the per-agent delivery hosts: they never carry providers.
  if (existing.role === 'direct') {
    // Direct-node registration historically preserved enrollment tags. Keep
    // those non-repo tags while refreshing only the node's repo advertisement.
    const directTags = [...new Set([
      ...existing.tags.filter((tag) => !isRepoTag(tag)),
      ...tags,
    ])];
    const [updated] = await db
      .update(nodes)
      .set({
        name: message.name,
        capabilities: [],
        kind: 'ws',
        role: 'direct',
        deliveryAdapter: 'ws.node.v1',
        deliveryConfig: existing.deliveryConfig,
        maxAgents: 1,
        activeAgents: 1,
        tags: directTags,
        machineId: message.machine_id ?? existing.machineId,
        version: message.version,
        status: 'online',
        handlersLive: false,
        load: 0,
        loadReported: false,
        lastHeartbeatAt: now,
      })
      .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, authenticatedNodeId)))
      .returning();
    return { node: publicNode(updated), acceptance: [], provider };
  }

  const capabilities = normalizeCapabilities(message.capabilities);
  await runAtomic(db, async (tx) => {
    // Actions first: if materialization fails (D1 has no rollback), the
    // provider's persisted capabilities still differ and its next heartbeat
    // retries it.
    await materializeProviderActions(tx, workspaceId, authenticatedNodeId, provider.name, capabilities);
    await upsertProvider(tx, workspaceId, authenticatedNodeId, {
      name: provider.name,
      instanceId: provider.instance_id,
      capabilities,
      maxAgents: message.max_agents,
      version: message.version,
      handlersLive: capabilities.length > 0,
    });
    await tx
      .update(nodes)
      .set({ name: message.name, kind: 'ws', role: 'broker', deliveryAdapter: 'ws.node.v1', deliveryConfig: null, tags: brokerTagsPreservingServerOwned(tx, tags) })
      .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, authenticatedNodeId)));
    await recomputeNodeAggregate(tx, workspaceId, authenticatedNodeId, {
      version: message.version,
      machineId: message.machine_id ?? null,
    });
  });

  const [updated] = await db
    .select()
    .from(nodes)
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, authenticatedNodeId)));
  const acceptance: FleetCapabilityAcceptance[] = capabilities.map((cap) => ({
    name: cap.name,
    kind: capabilityKind(cap),
    accepted: true,
  }));
  return { node: publicNode(updated), acceptance, provider };
}

/**
 * How often a heartbeat that changed no capabilities still recomputes its node's
 * union manifest. The union only moves when a provider's capabilities do, which
 * those heartbeats recompute at once; this periodic pass repairs a manifest
 * written out of band (REST enrollment on a provider-backed node) within a
 * bounded time, without paying the jsonb_agg on every beat (relaycast#661).
 */
export const NODE_UNION_REPAIR_INTERVAL_MS = 5 * 60_000;

/**
 * Per node: when this process last recomputed its union manifest, oldest
 * first (an entry is re-inserted on each refresh). Capped so node churn
 * cannot grow it without bound; an evicted node just refreshes early.
 */
const lastUnionRefreshAt = new Map<string, number>();
const UNION_REFRESH_TRACKED_NODES = 50_000;

function unionRepairDue(workspaceId: string, nodeId: string, now: Date): boolean {
  const key = JSON.stringify([workspaceId, nodeId]);
  const last = lastUnionRefreshAt.get(key);
  if (last !== undefined && now.getTime() - last < NODE_UNION_REPAIR_INTERVAL_MS) return false;
  lastUnionRefreshAt.delete(key);
  lastUnionRefreshAt.set(key, now.getTime());
  for (const oldest of lastUnionRefreshAt.keys()) {
    if (lastUnionRefreshAt.size <= UNION_REFRESH_TRACKED_NODES) break;
    lastUnionRefreshAt.delete(oldest);
  }
  return true;
}

export async function heartbeatNode(
  db: Db,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  message: FleetNodeHeartbeatMessage,
  // A caller that already read the node row may pass it to skip the role
  // probe: `null` means "the row was missing", an object supplies its role.
  // `undefined` keeps the historical own-read behavior.
  priorNode?: { role: string | null } | null,
) {
  // A heartbeat is provider-scoped by connection. It may carry the provider's
  // roster snapshot so the engine can refresh the descriptor between (or in the
  // absence of a fresh) node.register — e.g. after an engine restart where the
  // provider keeps heartbeating. lastHeartbeatAt is always stamped server-side
  // as the authoritative receipt time; the client never sends it.
  if (message.node_id !== undefined && message.node_id !== nodeId) {
    throw codedError('node_id does not match the authenticated node token', 'node_id_mismatch', 403);
  }

  const nodeState = priorNode === undefined
    ? (await db
      .select({ role: nodes.role })
      .from(nodes)
      .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId))))[0]
    : priorNode;
  if (!nodeState) return null;

  if (nodeState.role === 'direct') {
    const rosterUpdate: Partial<typeof nodes.$inferInsert> = {};
    if (message.name !== undefined) rosterUpdate.name = message.name;
    if (message.version !== undefined) rosterUpdate.version = message.version;
    const [updated] = await db
      .update(nodes)
      .set({
        ...rosterUpdate,
        status: 'online',
        load: message.load_reported === true && typeof message.load === 'number' ? message.load : 0,
        loadReported: message.load_reported === true && typeof message.load === 'number',
        activeAgents: 1,
        handlersLive: false,
        lastHeartbeatAt: new Date(),
        // A heartbeat frame arrived: this is proof of life, unlike the
        // registration and disconnect writes that also touch lastHeartbeatAt.
        provenLiveAt: new Date(),
      })
      .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)))
      .returning();
    return updated ? publicNode(updated) : null;
  }

  let updated: NodeRow | undefined;
  await runAtomic(db, async (tx) => {
    const now = new Date();
    // Only a heartbeat that changes its provider's capability set can change
    // the node's union manifest; most heartbeats carry none or the same set.
    let capabilitiesChanged = false;
    if (message.capabilities !== undefined) {
      const [existingProvider] = await tx
        .select()
        .from(nodeProviders)
        .where(and(
          eq(nodeProviders.workspaceId, workspaceId),
          eq(nodeProviders.nodeId, nodeId),
          eq(nodeProviders.name, providerName),
        ));
      const caps = withRegisteredProtocolCapabilities(
        normalizeCapabilities(message.capabilities),
        existingProvider?.capabilities ?? [],
      );
      assertActionTaskMode(caps);
      capabilitiesChanged = existingProvider === undefined
        || !sameCapabilities(existingProvider.capabilities ?? [], caps);
      const maxAgents = message.max_agents ?? existingProvider?.maxAgents ?? 0;
      // heartbeatProvider's load rule folded in here: a numeric load only
      // counts as a measurement when the provider opts in via load_reported
      // regardless of whether it has a finite agent cap.
      const reportedLoad = message.load_reported === true && typeof message.load === 'number'
        ? message.load
        : undefined;
      // Only action capabilities materialize into rows, so only a change to
      // that subset re-runs the prune/upsert pass. Capacity entries feed
      // placement: the broker's live-agent roster rides in one of them and
      // changes on every spawn and exit, which must not rewrite action rows.
      // The rows need no re-check: every other write that touches them keeps
      // them in the state materialization would produce. It runs before the
      // provider write, so if it fails (D1 has no rollback) the persisted
      // capabilities still differ and the next frame retries it.
      if (
        existingProvider === undefined
        || !sameCapabilities(
          effectiveActionCapabilities(existingProvider.capabilities ?? []),
          effectiveActionCapabilities(caps),
        )
      ) {
        await materializeProviderActions(tx, workspaceId, nodeId, providerName, caps);
      }
      // One write carries both the roster refresh (capabilities/max_agents/
      // version) and the liveness signal (load/active_agents/handlers_live)
      // that upsertProvider + heartbeatProvider used to write separately.
      const providerWrite = {
        capabilities: caps,
        maxAgents,
        load: reportedLoad ?? 0,
        loadReported: reportedLoad !== undefined,
        activeAgents: message.active_agents,
        handlersLive: message.handlers_live,
        status: 'online',
        lastHeartbeatAt: now,
      };
      if (existingProvider) {
        await tx
          .update(nodeProviders)
          .set({ ...providerWrite, version: message.version ?? existingProvider.version })
          .where(eq(nodeProviders.id, existingProvider.id));
      } else {
        await tx.insert(nodeProviders).values({
          id: `nprov_${generateId()}`,
          workspaceId,
          nodeId,
          name: providerName,
          instanceId: `${providerName}:heartbeat`,
          version: message.version ?? 'unknown',
          createdAt: now,
          ...providerWrite,
        });
      }
    } else {
      await heartbeatProvider(tx, workspaceId, nodeId, providerName, {
        load: message.load,
        loadReported: message.load_reported,
        activeAgents: message.active_agents,
        handlersLive: message.handlers_live,
      });
    }
    // One UPDATE carries the roster name, the aggregate (derived in-database
    // from the provider row written above, manifest union included) and
    // provenLiveAt. provenLiveAt rides the aggregate because the aggregate
    // derives lastHeartbeatAt from provider rows, which registration also
    // writes, whereas this column is only ever set by an arriving frame.
    updated = await refreshNodeAggregate(tx, workspaceId, nodeId, {
      ...(message.name !== undefined ? { name: message.name } : {}),
      ...(message.version !== undefined ? { version: message.version } : {}),
      provenLiveAt: now,
      capabilities: capabilitiesChanged || unionRepairDue(workspaceId, nodeId, now),
    });
  });

  return updated ? publicNode(updated) : null;
}

/**
 * Flip a node's row offline in ONE conditional UPDATE — the only part of an
 * offline transition a caller must serialize against reconnects. `expected`
 * carries the heartbeat the caller's stale-read observed: any heartbeat or
 * registration that landed since rewrote `last_heartbeat_at`, the CAS misses,
 * and the caller must abandon the transition rather than clobber the live
 * node. Returns the claimed row's name, timestamp, and monotonic revision; the
 * revision is the bound the settle tail scopes its writes to. Returns undefined
 * when the claim was lost.
 */
export async function claimNodeOffline(
  db: Db,
  workspaceId: string,
  nodeId: string,
  expected: { lastHeartbeatAt: Date | null; livenessRevision: number },
): Promise<{ name: string; claimAt: Date; claimRevision: number } | undefined> {
  const claimAt = new Date();
  const nextRevision = sql<number>`${sql.raw(sqlx.dialectOf(db) === 'pg' ? 'GREATEST' : 'MAX')}(
    ${nodes.livenessRevision},
    COALESCE((
      SELECT MAX(np.liveness_revision)
      FROM node_providers np
      WHERE np.workspace_id = ${workspaceId} AND np.node_id = ${nodeId}
    ), 0),
    COALESCE((
      SELECT MAX(a.node_liveness_revision)
      FROM agents a
      WHERE a.workspace_id = ${workspaceId} AND a.location_node_id = ${nodeId}
        AND a.location_type = 'via_node'
        AND a.status NOT IN ('offline', 'released')
    ), 0),
    COALESCE((
      SELECT MAX(ai.node_liveness_revision)
      FROM action_invocations ai
      WHERE ai.workspace_id = ${workspaceId} AND ai.dispatched_node_id = ${nodeId}
        AND ai.status IN ('pending', 'dispatched', 'invoked')
    ), 0)
  ) + 1`;
  const [claimed] = await db
    .update(nodes)
    .set({
      status: 'offline',
      handlersLive: false,
      load: 0,
      loadReported: false,
      activeAgents: 0,
      // The written heartbeat IS the claim epoch: settle tails and later
      // transitions detect a post-claim liveness write by observing a
      // `last_heartbeat_at` newer than `claimAt`, so both values must be the
      // same instant (second-granular column — two `new Date()` calls could
      // straddle a boundary).
      lastHeartbeatAt: claimAt,
      // This is the durable claim boundary. Triggers stamp every later child
      // liveness mutation above it, including writes in the same wall-clock
      // second, so the settle tail never relies on timestamp ordering.
      livenessRevision: nextRevision,
    })
    .where(and(
      eq(nodes.workspaceId, workspaceId),
      eq(nodes.id, nodeId),
      eq(nodes.status, 'online'),
      eq(nodes.livenessRevision, expected.livenessRevision),
      expected.lastHeartbeatAt === null
        ? isNull(nodes.lastHeartbeatAt)
        : eq(nodes.lastHeartbeatAt, expected.lastHeartbeatAt),
    ))
    .returning({ name: nodes.name, claimRevision: nodes.livenessRevision });
  return claimed ? { name: claimed.name, claimAt, claimRevision: claimed.claimRevision } : undefined;
}

/**
 * The resumable tail of an offline transition: provider/agent liveness loss,
 * invocation rescheduling, and the durable event. Safe to run after the
 * node's claim row is released and concurrently with a reconnect, because
 * every write is claim-scoped — `claimRevision` bounds the transition to rows
 * stamped before the claim, so a provider, hosted agent, or invocation changed
 * after it is never clobbered even when both writes share a timestamp second.
 * Callers that cannot interleave (in-process serialized paths) omit the claim
 * fields for the legacy unconditional sweep.
 */
export async function settleNodeOffline(
  db: Db,
  registry: NodeConnectionRegistry,
  workspaceId: string,
  nodeId: string,
  opts: {
    claimRevision?: number;
    before?: { status: string; name: string };
    deps?: InvocationCompletionDeps;
    reason?: NodeOfflineReason;
    /** Return covered attempts to pending instead of resending them (see detachInvocationsFromLostNode). */
    detachOnly?: boolean;
  } = {},
): Promise<boolean> {
  const claimRevision = opts.claimRevision;
  // Provider capability sets persist (offline nodes still show their manifest);
  // only their liveness flips. Zero activeAgents too, so a later
  // recomputeNodeAggregate never resurrects a dropped provider's agent count.
  await db
    .update(nodeProviders)
    .set({ status: 'offline', handlersLive: false, load: 0, loadReported: false, activeAgents: 0, lastHeartbeatAt: new Date() })
    .where(and(
      eq(nodeProviders.workspaceId, workspaceId),
      eq(nodeProviders.nodeId, nodeId),
      ...(claimRevision !== undefined
        ? [lt(nodeProviders.livenessRevision, claimRevision)]
        : []),
    ));

  const routeLostAt = new Date();
  // Literal predicates so SQLite can prove the partial
  // idx_agents_location_node_liveness_revision covers this statement. With
  // bound status values, and no stats (as on D1), the planner picks
  // idx_agents_roster and walks every live agent in the workspace.
  await db
    .update(agents)
    .set({ ...agentLivenessLoss(), lastSeen: routeLostAt })
    .where(and(
      eq(agents.workspaceId, workspaceId),
      eq(agents.locationNodeId, nodeId),
      sql`${agents.locationType} = 'via_node'`,
      sql`${agents.locationNodeId} IS NOT NULL`,
      sql`${agents.status} NOT IN ('offline', 'released')`,
      ...(claimRevision !== undefined
        ? [lt(agents.nodeLivenessRevision, claimRevision)]
        : []),
    ));
  // A quiet hosted agent may already be liveness-offline while its route is
  // still healthy. Start its exclusion grace at actual route loss without an
  // UPDATE OF status, which would clear the saved pre-sweep status via trigger.
  await db
    .update(agents)
    .set({ lastSeen: routeLostAt })
    .where(and(
      eq(agents.workspaceId, workspaceId),
      eq(agents.status, 'offline'),
      isNotNull(agents.statusBeforeLivenessLoss),
      eq(agents.locationType, 'via_node'),
      eq(agents.locationNodeId, nodeId),
      ...(claimRevision !== undefined
        ? [lt(agents.nodeLivenessRevision, claimRevision)]
        : []),
    ));

  if (opts.detachOnly && claimRevision !== undefined) {
    await detachInvocationsFromLostNode(db, workspaceId, nodeId, {
      claimRevision,
      completionDeps: opts.deps,
    });
  } else {
    await rescheduleInvocationsForLostNode(db, registry, workspaceId, nodeId, {
      claimRevision,
      completionDeps: opts.deps,
    });
  }

  if (opts.deps && opts.before && opts.before.status === 'online') {
    await emitNodeStatusEffects(opts.deps, workspaceId, {
      status: 'offline',
      nodeId,
      nodeName: opts.before.name,
      reason: opts.reason,
      ...(claimRevision !== undefined ? { claimRevision } : {}),
    });
  }
  return true;
}

export async function markNodeOffline(
  db: Db,
  registry: NodeConnectionRegistry,
  workspaceId: string,
  nodeId: string,
  effects?: { deps?: InvocationCompletionDeps; reason?: NodeOfflineReason },
) {
  // Capture the node's name + prior status BEFORE flipping it so a durable
  // node.status.offline is emitted only on a real online -> offline transition
  // (never on a node that was already offline).
  const [before] = await db
    .select({ status: nodes.status, name: nodes.name })
    .from(nodes)
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));

  await db
    .update(nodes)
    .set({
      status: 'offline',
      handlersLive: false,
      load: 0,
      loadReported: false,
      activeAgents: 0,
      lastHeartbeatAt: new Date(),
    })
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));

  await settleNodeOffline(db, registry, workspaceId, nodeId, {
    before,
    deps: effects?.deps,
    reason: effects?.reason,
  });
}

/**
 * A provider's control connection dropped. Its capability set persists (marked
 * offline) so the node still shows the manifest; agents it hosted go offline.
 * When it was the node's last connection the whole node goes offline.
 */
export async function handleProviderDisconnect(
  db: Db,
  registry: NodeConnectionRegistry,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  hasRemainingConnections: boolean,
  deps?: InvocationCompletionDeps,
  options: {
    /**
     * Read under the node lock, right before the first write: true when a
     * newer connection re-bound the provider while this teardown waited
     * its turn (a reconnect whose register was queued ahead of the old
     * socket's close). The close is then stale and nothing is written.
     */
    superseded?: () => boolean;
  } = {},
) {
  // Serialized with node-control operations so a teardown can't race a
  // concurrent register's provider upsert / aggregate recompute (or, on
  // better-sqlite3, deadlock its isolated transaction).
  return serializeNodeOp(workspaceId, nodeId, async () => {
    if (options.superseded?.()) return;
    if (!hasRemainingConnections) {
      await markNodeOffline(db, registry, workspaceId, nodeId, { deps, reason: 'disconnected' });
      return;
    }
    await markProviderOffline(db, workspaceId, nodeId, providerName);
    const routeLostAt = new Date();
    await db
      .update(agents)
      .set({ ...agentLivenessLoss(), lastSeen: routeLostAt })
      .where(and(
        eq(agents.workspaceId, workspaceId),
        ne(agents.status, 'offline'),
        ne(agents.status, RELEASED_AGENT_STATUS),
        eq(agents.locationType, 'via_node'),
        eq(agents.locationNodeId, nodeId),
        eq(agents.providerName, providerName),
      ));
    await db
      .update(agents)
      .set({ lastSeen: routeLostAt })
      .where(and(
        eq(agents.workspaceId, workspaceId),
        eq(agents.status, 'offline'),
        isNotNull(agents.statusBeforeLivenessLoss),
        eq(agents.locationType, 'via_node'),
        eq(agents.locationNodeId, nodeId),
        eq(agents.providerName, providerName),
      ));
    await recomputeNodeAggregate(db, workspaceId, nodeId);
  });
}

/**
 * Provider-scoped deregister: removes the provider's attachment, persisted
 * capability set, and materialized actions. When it was the node's last
 * provider the node goes fully offline.
 */
export async function deregisterProvider(
  db: Db,
  registry: NodeConnectionRegistry,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  deps?: InvocationCompletionDeps,
) {
  await removeProvider(db, workspaceId, nodeId, providerName);
  registry.detachProvider(workspaceId, nodeId, providerName);
  const routeLostAt = new Date();
  await db
    .update(agents)
    .set({ ...agentLivenessLoss(), lastSeen: routeLostAt })
    .where(and(
      eq(agents.workspaceId, workspaceId),
      ne(agents.status, 'offline'),
      ne(agents.status, RELEASED_AGENT_STATUS),
      eq(agents.locationType, 'via_node'),
      eq(agents.locationNodeId, nodeId),
      eq(agents.providerName, providerName),
    ));
  await db
    .update(agents)
    .set({ lastSeen: routeLostAt })
    .where(and(
      eq(agents.workspaceId, workspaceId),
      eq(agents.status, 'offline'),
      isNotNull(agents.statusBeforeLivenessLoss),
      eq(agents.locationType, 'via_node'),
      eq(agents.locationNodeId, nodeId),
      eq(agents.providerName, providerName),
    ));
  const [remaining] = await db
    .select({ count: sql<number>`count(*)` })
    .from(nodeProviders)
    .where(and(eq(nodeProviders.workspaceId, workspaceId), eq(nodeProviders.nodeId, nodeId)));
  if (!remaining || remaining.count === 0) {
    await markNodeOffline(db, registry, workspaceId, nodeId, { deps, reason: 'deregistered' });
  } else {
    // Other provider rows remain (possibly all offline): recompute the node
    // aggregate but don't reschedule node-wide — that would disturb the surviving
    // providers' in-flight invokes. Work dispatched to the removed provider is
    // caught by the dispatch-timeout sweep, matching the provider-disconnect path.
    // Capture status across the recompute so that when the deregistered provider
    // was the node's last *online* one, the resulting online -> offline flip still
    // emits a durable node.status.offline — recomputeNodeAggregate flips the
    // column but never emits.
    const [before] = await db
      .select({ status: nodes.status, name: nodes.name })
      .from(nodes)
      .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));
    await recomputeNodeAggregate(db, workspaceId, nodeId);
    if (deps && before?.status === 'online') {
      const [after] = await db
        .select({ status: nodes.status, name: nodes.name })
        .from(nodes)
        .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));
      if (after && after.status !== 'online') {
        await emitNodeStatusEffects(deps, workspaceId, {
          status: 'offline',
          nodeId,
          nodeName: after.name ?? before.name,
          reason: 'deregistered',
        });
      }
    }
  }
}

export async function sweepOfflineNodes(
  db: Db,
  registry: NodeConnectionRegistry,
  deps?: InvocationCompletionDeps,
): Promise<number> {
  // Only the external socket owner can fence this transition with reconnect.
  if (nodeLivenessAuthority(db)) return 0;
  const rows = await db.select().from(nodes).where(eq(nodes.status, 'online'));
  const stale = await filterAsync(rows, async node => {
    const authority = await inspectNodeLiveness(db, node.workspaceId, node.id);
    return authority ? authority.status === 'offline' : !isNodeLive(node);
  });
  let swept = 0;
  for (const node of stale) {
    const offlined = await serializeNodeOp(node.workspaceId, node.id, async () => {
      // Re-read under the lock: a heartbeat/register queued ahead of this sweep
      // may have refreshed the node since the stale snapshot was taken.
      const [current] = await db
        .select()
        .from(nodes)
        .where(and(eq(nodes.workspaceId, node.workspaceId), eq(nodes.id, node.id)));
      if (!current || current.status !== 'online') return false;
      const authority = await inspectNodeLiveness(db, current.workspaceId, current.id);
      if (authority ? authority.status !== 'offline' : isNodeLive(current)) return false;
      // External owners serialize offline transitions with reconnect; this
      // generic sweep cannot hold that fence across markNodeOffline.
      if (authority) return false;
      await markNodeOffline(db, registry, node.workspaceId, node.id, { deps, reason: 'liveness_timeout' });
      return true;
    });
    if (offlined) swept++;
  }
  return swept;
}

interface AgentNodeBindingOpts {
  sessionRef?: string | null;
  priority?: number;
  deactivateExisting?: boolean;
  /** Provider identity to adopt with the move; omitted leaves it untouched. */
  providerName?: string;
  /** Origin node to stamp when the agent has none; omitted leaves it untouched. */
  originNodeId?: string;
}

/**
 * Statements that bind `agent` to `nodeId` and move its routable location onto
 * that node. Built, not executed: a caller that owns the whole move hands them
 * to {@link runAtomicWrites} so the binding row, the location move and the
 * retirement of the bindings left behind commit as one unit — on D1 too, where
 * there is no interactive transaction to roll a half-applied move back.
 *
 * Statement order is the last-resort story for a caller that still runs them
 * one at a time inside its own transaction: every prefix has to leave the agent
 * routable, so the new binding is inserted first (inert on its own — delivery
 * joins bindings only where `agents.location_node_id` matches), then the agent
 * moves onto it, then the bindings it left behind are retired (inert once the
 * agent has moved off them). Deactivating first, or moving the agent before its
 * binding exists, would strand the agent with no active binding at its
 * location. Callers that mutate `agents` themselves must write through
 * `providerName`/`originNodeId` here rather than updating the row up front,
 * for the same reason.
 */
function agentNodeBindingWrites(
  db: Db,
  workspaceId: string,
  agent: Pick<AgentRow, 'id' | 'locationNodeId'>,
  nodeId: string,
  opts: AgentNodeBindingOpts = {},
): AtomicWrite[] {
  const now = new Date();
  const writes: AtomicWrite[] = [
    db
      .insert(agentNodeBindings)
      .values({
        id: `anb_${generateId()}`,
        workspaceId,
        agentId: agent.id,
        nodeId,
        status: 'active',
        sessionRef: opts.sessionRef ?? null,
        priority: opts.priority ?? 0,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [agentNodeBindings.agentId, agentNodeBindings.nodeId],
        set: {
          status: 'active',
          sessionRef: opts.sessionRef ?? null,
          priority: opts.priority ?? 0,
          updatedAt: now,
        },
      }),
    db
      .update(agents)
      .set({
        locationType: 'via_node',
        locationNodeId: nodeId,
        sessionRef: opts.sessionRef ?? undefined,
        providerName: opts.providerName ?? undefined,
        // An admin takeover can install a recovery fence after the caller's
        // snapshot. Only fill a still-null origin; never overwrite a live one.
        originNodeId: opts.originNodeId === undefined
          ? undefined : sql`COALESCE(${agents.originNodeId}, ${opts.originNodeId})`,
        status: 'active',
        lastSeen: now,
      })
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, agent.id))),
  ];

  if (opts.deactivateExisting ?? true) {
    writes.push(db
      .update(agentNodeBindings)
      .set({ status: 'inactive', updatedAt: now })
      .where(and(
        eq(agentNodeBindings.workspaceId, workspaceId),
        eq(agentNodeBindings.agentId, agent.id),
        eq(agentNodeBindings.status, 'active'),
        ne(agentNodeBindings.nodeId, nodeId),
      )));
  }
  return writes;
}

/** Run {@link agentNodeBindingWrites} one statement at a time. */
async function upsertAgentNodeBinding(
  db: Db,
  workspaceId: string,
  agent: Pick<AgentRow, 'id' | 'locationNodeId'>,
  nodeId: string,
  opts: AgentNodeBindingOpts = {},
) {
  for (const write of agentNodeBindingWrites(db, workspaceId, agent, nodeId, opts)) await write;
}

async function activeBindingNodeIdsForAgent(db: Db, workspaceId: string, agentId: string): Promise<string[]> {
  const rows = await db
    .select({ nodeId: agentNodeBindings.nodeId })
    .from(agentNodeBindings)
    .where(and(
      eq(agentNodeBindings.workspaceId, workspaceId),
      eq(agentNodeBindings.agentId, agentId),
      eq(agentNodeBindings.status, 'active'),
    ));
  return rows.map((row) => row.nodeId);
}

interface SpawnReservationClaim {
  invocationId?: string;
  providerName: string;
  agentName: string;
}

/**
 * The capacity-admission statement (at most one reserved slot). Built, not
 * executed, so a caller that owns the whole registration can commit it in the
 * same atomic unit as the identity insert the reservation is for.
 *
 * A refused admission must *fail*, not merely match no rows: batched
 * statements cannot inspect each other's results, so a soft refusal lets the
 * insert in the same unit commit a ghost agent until a compensating delete
 * lands (and in that window a same-named registration reads a false
 * `agent_already_exists`). Writing NULL into `active_agents` when the
 * capacity predicate fails makes the refusal a statement error that aborts
 * the whole atomic group on every adapter — the same NOT NULL sentinel the
 * workspace growth guards use. `databaseConstraintKind` reports it as
 * 'node_capacity'.
 */
function reserveNodeAgentSlotStatement(
  db: Db,
  workspaceId: string,
  node: NodeRow,
  claim?: SpawnReservationClaim,
) {
  const reservationCorrelation = claim?.invocationId
    ? eq(actionInvocations.id, claim.invocationId)
    : claim
      ? and(
        eq(actionInvocations.dispatchedNodeId, node.id),
        eq(actionInvocations.dispatchedProvider, claim.providerName),
        sql`${sqlx.jsonGet(db, actionInvocations.input, '$.name')} = ${claim.agentName}`,
      )
      : sqlx.bool(db, false);
  const ownsSpawnReservation = claim
    ? sql`EXISTS (
        SELECT 1 FROM ${actionInvocations}
        WHERE ${actionInvocations.workspaceId} = ${workspaceId}
          AND ${reservationCorrelation}
          AND ${actionInvocations.status} IN ('pending', 'dispatched', 'invoked')
          AND ${actionInvocations.spawnReservedAt} IS NOT NULL
          AND ${actionInvocations.dispatchedNodeId} = ${node.id}
          AND ${actionInvocations.dispatchedProvider} = ${claim.providerName}
          AND (
            ${actionInvocations.actionName} = 'spawn'
            OR ${actionInvocations.actionName} LIKE 'spawn:%'
          )
          AND ${sqlx.jsonGet(db, actionInvocations.input, '$.name')} = ${claim.agentName}
      )`
    : sqlx.bool(db, false);
  return db
    .update(nodes)
    .set({
      activeAgents: sql`CASE WHEN ${or(
        eq(nodes.maxAgents, 0),
        and(ownsSpawnReservation, sql`${nodes.activeAgents} < ${nodes.maxAgents}`),
        and(
          sql`NOT (${ownsSpawnReservation})`,
          sql`${nodes.activeAgents} + ${nodes.reservedAgents} < ${nodes.maxAgents}`,
        ),
      )} THEN ${nodes.activeAgents} + 1 ELSE NULL END`,
    })
    .where(and(
      eq(nodes.workspaceId, workspaceId),
      eq(nodes.id, node.id),
    ))
    .returning({ id: nodes.id });
}

/** Translate the admission sentinel (and the node-row-gone empty update) into the capacity refusal callers expect. */
async function reserveNodeAgentSlot(
  db: Db,
  workspaceId: string,
  node: NodeRow,
  claim?: SpawnReservationClaim,
): Promise<void> {
  try {
    const [reserved] = await reserveNodeAgentSlotStatement(db, workspaceId, node, claim);
    if (!reserved) {
      throw codedError(`Node "${node.name}" is at capacity`, 'node_capacity_exceeded', 409);
    }
  } catch (err) {
    if (databaseConstraintKind(err) === 'node_capacity') {
      throw codedError(`Node "${node.name}" is at capacity`, 'node_capacity_exceeded', 409);
    }
    throw err;
  }
}

/**
 * The migration-tombstone read for a pending registration. Built, not
 * executed: registration batches it with the rest of its read phase so the
 * whole phase costs one D1 request.
 */
function canceledSpawnTombstoneQuery(
  db: Db,
  workspaceId: string,
  registration: {
    invocationId?: string;
    nodeId: string;
    providerName: string;
    agentName: string;
  },
) {
  // Provider ownership added in migration 0030 is intentionally NULL for
  // legacy rows whose multi-provider owner could not be inferred. Treat that
  // unknown owner conservatively as matching any provider on the exact node
  // and agent-name tuple; otherwise a stale worker could escape the migration
  // tombstone after its reservation was released.
  const providerCorrelation = or(
    eq(actionInvocations.dispatchedProvider, registration.providerName),
    isNull(actionInvocations.dispatchedProvider),
  );
  const correlation = registration.invocationId
    ? and(
      eq(actionInvocations.id, registration.invocationId),
      eq(actionInvocations.dispatchedNodeId, registration.nodeId),
      providerCorrelation,
      sql`${sqlx.jsonGet(db, actionInvocations.input, '$.name')} = ${registration.agentName}`,
    )
    : and(
      eq(actionInvocations.dispatchedNodeId, registration.nodeId),
      providerCorrelation,
      sql`${sqlx.jsonGet(db, actionInvocations.input, '$.name')} = ${registration.agentName}`,
    );
  return db
    .select({ id: actionInvocations.id })
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      correlation,
      eq(actionInvocations.invocationOrigin, 'legacy_unknown'),
      eq(actionInvocations.status, 'failed'),
      eq(actionInvocations.error, 'invocation_origin_unavailable'),
      or(
        eq(actionInvocations.actionName, 'spawn'),
        sql`${actionInvocations.actionName} LIKE 'spawn:%'`,
      ),
    ));
}

/**
 * The statement (at most one) that gives back one agent slot on each of
 * `nodeIds`. Built, not executed, so a caller can commit the decrement in the
 * same atomic unit as the binding retirement that justifies it: a decrement
 * that lands without the retirement lets the node overshoot `maxAgents`, and a
 * retirement that lands without the decrement charges capacity to a binding
 * nothing will ever release.
 */
function releaseNodeAgentSlotWrites(db: Db, workspaceId: string, nodeIds: string[]): AtomicWrite[] {
  const uniqueNodeIds = [...new Set(nodeIds)];
  if (uniqueNodeIds.length === 0) return [];
  return [db
    .update(nodes)
    .set({
      activeAgents: sql`CASE WHEN ${nodes.activeAgents} > 0 THEN ${nodes.activeAgents} - 1 ELSE 0 END`,
    })
    .where(and(
      eq(nodes.workspaceId, workspaceId),
      inArray(nodes.id, uniqueNodeIds),
    ))];
}

async function releaseNodeAgentSlots(db: Db, workspaceId: string, nodeIds: string[]): Promise<void> {
  for (const write of releaseNodeAgentSlotWrites(db, workspaceId, nodeIds)) await write;
}

export async function ensureDirectNodeForAgent(
  db: Db,
  workspaceId: string,
  agent: Pick<AgentRow, 'id' | 'name' | 'locationNodeId'>,
  opts: { force?: boolean; online?: boolean; sessionRef?: string | null } = {},
) {
  return runAtomic(db, (tx) => ensureDirectNodeForAgentInTx(tx, workspaceId, agent, opts));
}

async function ensureDirectNodeForAgentInTx(
  db: Db,
  workspaceId: string,
  agent: Pick<AgentRow, 'id' | 'name' | 'locationNodeId'>,
  opts: { force?: boolean; online?: boolean; sessionRef?: string | null } = {},
) {
  const activeNodeIds = await activeBindingNodeIdsForAgent(db, workspaceId, agent.id);
  const nodeId = directNodeIdForAgent(agent.id);
  const alreadyDirect = activeNodeIds.includes(nodeId);
  const explicitNodeIds = activeNodeIds.filter((activeNodeId) => activeNodeId !== nodeId);
  if (!opts.force && explicitNodeIds.length > 0) {
    return null;
  }

  const now = new Date();
  const [existingDirect] = await db
    .select()
    .from(nodes)
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));

  if (!opts.force && alreadyDirect && existingDirect && agent.locationNodeId === nodeId) {
    const update: Partial<typeof nodes.$inferInsert> = {
      name: directNodeNameForAgent(agent.id),
      kind: 'ws',
      role: 'direct',
      deliveryAdapter: 'ws.node.v1',
      deliveryConfig: {
        implicit: true,
        agent_id: agent.id,
        agent_name: agent.name,
      },
      capabilities: [],
      maxAgents: 1,
      activeAgents: 1,
      tags: ['implicit', 'direct'],
      version: 'implicit',
      handlersLive: false,
      load: 0,
      loadReported: false,
    };
    if (opts.online) {
      update.status = 'online';
      update.lastHeartbeatAt = now;
    }
    const [updatedDirect] = await db
      .update(nodes)
      .set(update)
      .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)))
      .returning();
    return publicNode(updatedDirect ?? {
      ...existingDirect,
      ...update,
      activeAgents: 1,
      status: opts.online ? 'online' : existingDirect.status,
      lastHeartbeatAt: opts.online ? now : existingDirect.lastHeartbeatAt,
    });
  }

  let directNode = existingDirect;
  if (!directNode) {
    const tokenHash = await sha256Hex(`implicit_direct:${workspaceId}:${agent.id}:${randomHex(16)}`);
    [directNode] = await db
      .insert(nodes)
      .values({
        id: nodeId,
        workspaceId,
        name: directNodeNameForAgent(agent.id),
        tokenHash,
        kind: 'ws',
        role: 'direct',
        deliveryAdapter: 'ws.node.v1',
        deliveryConfig: {
          implicit: true,
          agent_id: agent.id,
          agent_name: agent.name,
        },
        capabilities: [],
        maxAgents: 1,
        activeAgents: 0,
        tags: ['implicit', 'direct'],
        version: 'implicit',
        status: opts.online ? 'online' : 'offline',
        handlersLive: false,
        load: 0,
        loadReported: false,
        lastHeartbeatAt: opts.online ? now : null,
        createdAt: now,
      })
      .returning();
  } else {
    const update: Partial<typeof nodes.$inferInsert> = {
      name: directNodeNameForAgent(agent.id),
      kind: 'ws',
      role: 'direct',
      deliveryAdapter: 'ws.node.v1',
      deliveryConfig: {
        implicit: true,
        agent_id: agent.id,
        agent_name: agent.name,
      },
      capabilities: [],
      maxAgents: 1,
      tags: ['implicit', 'direct'],
      version: 'implicit',
      handlersLive: false,
      load: 0,
      loadReported: false,
    };
    if (opts.online) {
      update.status = 'online';
      update.lastHeartbeatAt = now;
    }
    [directNode] = await db
      .update(nodes)
      .set(update)
      .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)))
      .returning();
  }

  await upsertAgentNodeBinding(db, workspaceId, agent, nodeId, {
    sessionRef: opts.sessionRef ?? null,
    deactivateExisting: true,
  });
  await releaseNodeAgentSlots(db, workspaceId, explicitNodeIds);
  await db
    .update(nodes)
    .set({
      activeAgents: 1,
      status: opts.online ? 'online' : directNode.status,
      lastHeartbeatAt: opts.online ? now : directNode.lastHeartbeatAt,
    })
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));

  return publicNode({
    ...directNode,
    activeAgents: 1,
    status: opts.online ? 'online' : directNode.status,
    lastHeartbeatAt: opts.online ? now : directNode.lastHeartbeatAt,
  });
}

export async function markDirectNodeOfflineForAgent(
  db: Db,
  workspaceId: string,
  agentId: string,
) {
  const nodeId = directNodeIdForAgent(agentId);
  await db
    .update(nodes)
    .set({
      status: 'offline',
      handlersLive: false,
      load: 0,
      loadReported: false,
      lastHeartbeatAt: new Date(),
    })
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));
}

function serializeBinding(row: {
  id: string;
  agentId: string;
  agentName: string;
  nodeId: string;
  nodeName: string;
  nodeKind: string;
  nodeRole: string;
  status: string;
  sessionRef: string | null;
  priority: number;
  deliveryAckSeq?: number | null;
  createdAt: Date;
  updatedAt: Date | null;
}) {
  return {
    id: row.id,
    agent_id: row.agentId,
    agent_name: row.agentName,
    node_id: row.nodeId,
    node_name: row.nodeName,
    node_kind: row.nodeKind,
    node_role: row.nodeRole,
    status: row.status,
    session_ref: row.sessionRef,
    priority: row.priority,
    // Only the bind response selects this: it hands the caller the agent's
    // authoritative delivery cursor, the same contract `agent.register` and
    // `agent.recover` replies carry for cursor-aware providers.
    ...(row.deliveryAckSeq !== undefined && row.deliveryAckSeq !== null
      ? { delivery_ack_seq: row.deliveryAckSeq }
      : {}),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt?.toISOString() ?? null,
  };
}

export async function bindAgentToNode(
  db: Db,
  workspaceId: string,
  nodeName: string,
  agentName: string,
  opts: { session_ref?: string | null; priority?: number } = {},
): Promise<{
  binding: ReturnType<typeof serializeBinding>;
  move: { nodeId: string; agentId: string; providerName: string };
}> {
  // `runAtomic` below already owns a transaction on an adapter that has one, so
  // the move's statements must not re-enter `withTransaction` (the shared
  // connection serializes transactions and would deadlock on itself) — they run
  // in order inside it instead. Without one, the move has to be a D1 batch, and
  // a handle offering neither is refused before a single statement lands rather
  // than committing half a move it cannot undo.
  const hasInteractiveTransaction = hasTransactionCapability(db);
  const bound = await runAtomic(db, async (tx) => {
    const node = await getNodeByName(tx, workspaceId, nodeName);
    if (!node) throw codedError(`Node "${nodeName}" not found`, 'node_not_found', 404);

    const [agent] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.name, agentName)));
    if (!agent) throw codedError(`Agent "${agentName}" not found`, 'agent_not_found', 404);
    if (node.id.startsWith(IMPLICIT_DIRECT_NODE_ID_PREFIX) && node.id !== directNodeIdForAgent(agent.id)) {
      throw codedError(
        `Agent "${agentName}" cannot be bound to another agent's direct node`,
        'agent_location_conflict',
        409,
      );
    }

    // A bind moves the agent's routable location onto this node. Delivery
    // routing joins bindings only where `agents.location_node_id` matches the
    // bound node, so a binding row alone leaves an HTTP-registered agent
    // stranded on its implicit `direct-*` pseudo-node and never woken — the
    // exact shape of the broker's create-only register falling back to this
    // endpoint. `unbindAgentFromNode` already assumes this move happened.
    let incumbentNode: NodeRow | undefined;
    if (
      agent.status === 'active'
      && agent.locationNodeId
      && agent.locationNodeId !== node.id
      && !isImplicitDirectLocation(agent)
    ) {
      const [locatedNode] = await tx
        .select()
        .from(nodes)
        .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, agent.locationNodeId)));
      // A dead or missing prior location is not a conflict — it is exactly what
      // a bind is for. Only a live one still owns the identity.
      if (locatedNode && await nodeMayOwn(db, locatedNode)) {
        throw codedError(
          `Agent "${agentName}" is already active on another live location`,
          'agent_location_conflict',
          409,
        );
      }
      incumbentNode = locatedNode;
    }

    // Provider rows persist after a disconnect so the node keeps its capability
    // manifest; they are history, not sockets. Adopt only among providers that
    // can actually receive a push right now — keeping or choosing an offline
    // row while a live sibling serves the node would point the agent at a
    // provider connection that does not exist.
    const providerCandidates = await tx
      .select({
        name: nodeProviders.name,
        status: nodeProviders.status,
        handlersLive: nodeProviders.handlersLive,
        lastHeartbeatAt: nodeProviders.lastHeartbeatAt,
      })
      .from(nodeProviders)
      .where(and(eq(nodeProviders.workspaceId, workspaceId), eq(nodeProviders.nodeId, node.id)));
    const liveProviderNames = (await filterAsync(providerCandidates, provider => providerLive(db, workspaceId, node.id, provider))).map(row => row.name);
    const adoptedProviderName = adoptNodeProviderName(agent.providerName, liveProviderNames);

    const activeNodeIds = await activeBindingNodeIdsForAgent(tx, workspaceId, agent.id);
    const targetWasActive = activeNodeIds.includes(node.id);
    let reservedTargetSlot = false;
    try {
      if (!targetWasActive) {
        await reserveNodeAgentSlot(tx, workspaceId, node);
        reservedTargetSlot = true;
      }
      // The binding row, the location move, the provider adoption, the
      // retirement of the bindings left behind and the slots those bindings
      // held are one mutation. Committing any subset is a corruption that no
      // retry repairs: a binding without its reservation lets the node exceed
      // `maxAgents`, and a retired binding whose slot was never given back
      // charges the old node forever, because the retry that would fix either
      // reads the half-applied state as already done.
      const buildMoveWrites = (writeDb: Db): AtomicWrite[] => [
        ...(incumbentNode && nodeLivenessAuthority(db) ? [writeDb.update(nodes).set({
          activeAgents: sql`CASE WHEN ${nodes.livenessRevision} = ${incumbentNode.livenessRevision} THEN ${nodes.activeAgents} ELSE NULL END`,
        }).where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, incumbentNode.id)))] : []),
        ...agentNodeBindingWrites(writeDb, workspaceId, agent, node.id, {
          sessionRef: opts.session_ref ?? null,
          priority: opts.priority ?? 0,
          providerName: adoptedProviderName,
          originNodeId: agent.originNodeId ?? node.id,
        }),
        ...releaseNodeAgentSlotWrites(
          writeDb,
          workspaceId,
          activeNodeIds.filter((nodeId) => nodeId !== node.id),
        ),
      ];
      if (hasInteractiveTransaction) {
        for (const write of buildMoveWrites(tx)) await write;
      } else {
        await runAtomicWrites(tx, buildMoveWrites, { requireAtomic: true });
      }
    } catch (err) {
      // Every statement of the move either landed or did not, so a throw means
      // none of it did and the slot reserved for it belongs to nobody.
      if (reservedTargetSlot) {
        await releaseNodeAgentSlots(tx, workspaceId, [node.id]);
      }
      throw err;
    }

    const [binding] = await tx
      .select({
        id: agentNodeBindings.id,
        agentId: agentNodeBindings.agentId,
        agentName: agents.name,
        nodeId: agentNodeBindings.nodeId,
        nodeName: nodes.name,
        nodeKind: nodes.kind,
        nodeRole: nodes.role,
        status: agentNodeBindings.status,
        sessionRef: agentNodeBindings.sessionRef,
        priority: agentNodeBindings.priority,
        deliveryAckSeq: agents.deliveryAckSeq,
        createdAt: agentNodeBindings.createdAt,
        updatedAt: agentNodeBindings.updatedAt,
      })
      .from(agentNodeBindings)
      .innerJoin(agents, eq(agentNodeBindings.agentId, agents.id))
      .innerJoin(nodes, eq(agentNodeBindings.nodeId, nodes.id))
      .where(and(
        eq(agentNodeBindings.workspaceId, workspaceId),
        eq(agentNodeBindings.agentId, agent.id),
        eq(agentNodeBindings.nodeId, node.id),
      ));

    return {
      binding: serializeBinding(binding),
      move: { nodeId: node.id, agentId: agent.id, providerName: adoptedProviderName },
    };
  });
  await invalidateDirectPresence(db, workspaceId, [bound.move.agentId]);
  return bound;
}

/**
 * The second half of a bind, run by the caller only after the cursor-bearing
 * response is on the wire — `agent.register`/`agent.recover` order their
 * cursor reply ahead of the ready mark and replay for the same reason.
 * Cursor-aware providers gate every delivery on a per-identity ready mark,
 * so a bound agent needs this transition or it points at a socket that will
 * never push to it; immediate-mode providers treat the mark as a no-op.
 */
export async function completeBoundAgentDelivery(
  db: Db,
  registry: NodeConnectionRegistry,
  workspaceId: string,
  move: { nodeId: string; agentId: string; providerName: string },
  replayDeps?: DeliveryReplayDeps,
): Promise<void> {
  registry.markProviderAgentsDeliveryReady?.(
    workspaceId,
    move.nodeId,
    move.providerName,
    undefined,
    [move.agentId],
  );
  await deliverPendingToNode(db, registry, workspaceId, move.nodeId, {
    providerName: move.providerName,
    agentIds: [move.agentId],
  }, replayDeps);
}

export async function unbindAgentFromNode(db: Db, workspaceId: string, nodeName: string, agentName: string) {
  const unboundAgentId = await runAtomic(db, async (tx) => {
    const node = await getNodeByName(tx, workspaceId, nodeName);
    if (!node) return undefined;
    const [agent] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.name, agentName)));
    if (!agent) return undefined;

    const updated = await tx
      .update(agentNodeBindings)
      .set({ status: 'inactive', updatedAt: new Date() })
      .where(and(
        eq(agentNodeBindings.workspaceId, workspaceId),
        eq(agentNodeBindings.nodeId, node.id),
        eq(agentNodeBindings.agentId, agent.id),
        eq(agentNodeBindings.status, 'active'),
      ))
      .returning({ id: agentNodeBindings.id });

    if (updated.length === 0) return undefined;
    await releaseNodeAgentSlots(tx, workspaceId, [node.id]);

    if (agent.locationNodeId === node.id) {
      await ensureDirectNodeForAgentInTx(tx, workspaceId, agent, { force: true });
    }
    return agent.id;
  });
  if (unboundAgentId === undefined) return false;
  await invalidateDirectPresence(db, workspaceId, [unboundAgentId]);
  return true;
}

/** A forced delete re-claims a node a live heartbeat keeps refreshing at most this often. */
const FORCED_DELETE_CLAIM_ATTEMPTS = 3;

export type DeleteNodeResult =
  | { ok: true; id: string; name: string; cascadedActions: number }
  | { ok: false; code: 'node_not_found' | 'node_online' | 'node_has_actions' | 'node_delete_conflict' };

/**
 * Delete one node by its resolved id. Callers resolve a path's id-or-name
 * once, before taking the node lock; looking the name up again here could
 * land on a different node whose name equals this id after a concurrent
 * delete.
 *
 * Unforced, an online node or one hosting actions is refused. Every write is
 * then conditioned on the node state those checks saw, because the node lock
 * only serializes this isolate:
 *  - a node whose row still reads online is taken offline through the same
 *    claim + claim-scoped settle a lost connection uses, so its hosted agents
 *    lose liveness and open invocations are rescheduled while the node and its
 *    actions still exist to route them. A lost claim means another isolate
 *    refreshed the node; nothing has been touched and the result is
 *    `node_delete_conflict`.
 *  - the unforced DELETE matches only the liveness epoch the checks (or the
 *    claim) observed, with no hosted action, so a heartbeat, registration or
 *    action registration landing in between leaves the row in place.
 * The delete itself is one atomic write group: open invocations still bound
 * to the node or its actions fail with `node_deleted` (as deleteAction does),
 * agents still located on it lose liveness, and its actions and row go.
 */
export async function deleteNode(
  db: Db,
  deps: InvocationCompletionDeps,
  workspaceId: string,
  nodeId: string,
  opts: { force?: boolean } = {},
): Promise<DeleteNodeResult> {
  const registry = deps.nodeConnections;
  const node = await getNodeById(db, workspaceId, nodeId);
  if (!node) return { ok: false, code: 'node_not_found' };

  const now = Date.now();
  const hostedActions = and(eq(actions.workspaceId, workspaceId), eq(actions.handlerNodeId, node.id));
  if (!opts.force) {
    const heartbeat = node.lastHeartbeatAt?.getTime();
    if (
      isNodeLive(node, now)
      // A heartbeat skewed into the future may belong to a running host.
      || (heartbeat !== undefined && heartbeat > now)
      || registry.isNodeConnected(workspaceId, node.id)
    ) {
      return { ok: false, code: 'node_online' };
    }
    const [hosted] = await db.select({ id: actions.id }).from(actions).where(hostedActions).limit(1);
    if (hosted) return { ok: false, code: 'node_has_actions' };
  }

  let current = node;
  let epoch = { lastHeartbeatAt: node.lastHeartbeatAt, livenessRevision: node.livenessRevision };
  let claimedHere = false;
  for (let attempt = 1; current.status === 'online'; attempt++) {
    const claim = await claimNodeOffline(db, workspaceId, current.id, epoch);
    if (claim) {
      await settleNodeOffline(db, registry, workspaceId, current.id, {
        claimRevision: claim.claimRevision,
        before: { status: 'online', name: current.name },
        deps,
        reason: 'deregistered',
      });
      epoch = { lastHeartbeatAt: claim.claimAt, livenessRevision: claim.claimRevision };
      claimedHere = true;
      break;
    }
    // Unforced, a lost claim means the node changed after the checks. Forced,
    // the delete goes ahead regardless, against the fresh row.
    if (!opts.force) return { ok: false, code: 'node_delete_conflict' };
    const reread = await getNodeById(db, workspaceId, node.id);
    if (!reread) return { ok: false, code: 'node_not_found' };
    current = reread;
    epoch = { lastHeartbeatAt: reread.lastHeartbeatAt, livenessRevision: reread.livenessRevision };
    if (current.status === 'online' && attempt >= FORCED_DELETE_CLAIM_ATTEMPTS) {
      return { ok: false, code: 'node_delete_conflict' };
    }
  }

  // An offline row this call did not claim may belong to another writer's
  // claim (a disconnect, or a concurrent delete on another isolate) whose
  // settle tail has not run yet; the delete would erase the references that
  // tail needs and the epoch its event is conditioned on. A claimer runs its
  // tail right after claiming, so only a recent claim (its time is the row's
  // heartbeat) can still be pending. Finish it here: the tail's writes are
  // scoped to the claim revision and CAS-guarded, and the emit publishes the
  // transition only if the claimer has not. It only detaches the claim's open
  // attempts: the claimer may be resending them now, and a second sender could
  // put one spawn on two nodes.
  const claimedAt = current.lastHeartbeatAt?.getTime();
  if (!claimedHere && claimedAt !== undefined && Date.now() - claimedAt <= NODE_LIVENESS_TTL_MS) {
    await settleNodeOffline(db, registry, workspaceId, current.id, {
      claimRevision: current.livenessRevision,
      detachOnly: true,
      deps,
    });
    await emitNodeStatusEffects(deps, workspaceId, {
      status: 'offline',
      nodeId: current.id,
      nodeName: current.name,
      reason: 'deregistered',
      claimRevision: current.livenessRevision,
    });
  }

  const thisNode = and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, node.id));
  const deletable = opts.force
    ? thisNode
    : and(
        thisNode,
        ne(nodes.status, 'online'),
        eq(nodes.livenessRevision, epoch.livenessRevision),
        epoch.lastHeartbeatAt === null
          ? isNull(nodes.lastHeartbeatAt)
          : eq(nodes.lastHeartbeatAt, epoch.lastHeartbeatAt),
        notExists(db.select({ id: actions.id }).from(actions).where(hostedActions)),
      );
  // Every statement below is conditioned on the node DELETE still matching,
  // and the group commits as one unit (a transaction, or a D1 batch), so a
  // conflict leaves no partial cleanup and a commit leaves no open reference
  // the FKs have already erased.
  const nodeStillDeletable = exists(db.select({ id: nodes.id }).from(nodes).where(deletable));
  const lostAt = new Date();
  const results = await runAtomicWrites(db, (w) => [
    // Open work bound to the node or one of its actions has nothing left to
    // complete it. Runs first, while both references are still set. `running`
    // is an accepted task, which only its dispatching node may complete.
    // A native spawn or builtin that has never been sent is pinned to the
    // handler_node_id snapshot (not an FK) and still waits on this node. Once
    // sent, that snapshot is only a 201 record: the settle may have unpinned
    // the row for placement elsewhere.
    w.update(actionInvocations)
      .set({ status: 'failed', error: 'node_deleted', completedAt: lostAt, spawnReservedAt: null })
      .where(and(
        eq(actionInvocations.workspaceId, workspaceId),
        inArray(actionInvocations.status, ['pending', 'dispatched', 'invoked', 'running']),
        or(
          eq(actionInvocations.dispatchedNodeId, node.id),
          inArray(actionInvocations.actionId, w.select({ id: actions.id }).from(actions).where(hostedActions)),
          and(
            eq(actionInvocations.handlerNodeId, node.id),
            isNull(actionInvocations.dispatchedNodeId),
            isNull(actionInvocations.actionId),
            eq(actionInvocations.dispatchAttempts, 0),
            or(
              eq(actionInvocations.invocationOrigin, 'builtin'),
              eq(actionInvocations.actionName, 'spawn'),
              like(actionInvocations.actionName, 'spawn:%'),
            ),
          ),
        ),
        nodeStillDeletable,
      ))
      .returning(),
    // An agent bound to an offline node is still active; losing the node's
    // row would leave it active with no route.
    w.update(agents)
      .set({ ...agentLivenessLoss(), lastSeen: lostAt })
      .where(and(
        eq(agents.workspaceId, workspaceId),
        eq(agents.locationNodeId, node.id),
        ne(agents.status, 'offline'),
        ne(agents.status, RELEASED_AGENT_STATUS),
        nodeStillDeletable,
      )),
    // Deleted explicitly rather than by cascade so the count reports the rows
    // actually removed.
    w.delete(actions).where(and(hostedActions, nodeStillDeletable)).returning({ id: actions.id }),
    w.delete(nodes).where(deletable).returning({ id: nodes.id }),
    // A deleted global alias passes to another node's default provider.
    claimOrphanedGlobalAliases(w, workspaceId),
  ], { requireAtomic: true });
  const [failed, , removedActions, deleted] = results as [
    Array<typeof actionInvocations.$inferSelect>, unknown, Array<{ id: string }>, Array<{ id: string }>,
  ];

  if (deleted.length === 0) {
    const stillThere = await getNodeById(db, workspaceId, node.id);
    return { ok: false, code: stillThere ? 'node_delete_conflict' : 'node_not_found' };
  }
  await emitFailedInvocationEffects(deps, workspaceId, failed);
  return { ok: true, id: node.id, name: node.name, cascadedActions: removedActions.length };
}

export async function listNodeAgents(db: Db, workspaceId: string, nodeName: string) {
  const node = await getNodeByName(db, workspaceId, nodeName);
  if (!node) return null;
  const rows = await db
    .select({
      id: agentNodeBindings.id,
      agentId: agentNodeBindings.agentId,
      agentName: agents.name,
      nodeId: agentNodeBindings.nodeId,
      nodeName: nodes.name,
      nodeKind: nodes.kind,
      nodeRole: nodes.role,
      status: agentNodeBindings.status,
      sessionRef: agentNodeBindings.sessionRef,
      priority: agentNodeBindings.priority,
      createdAt: agentNodeBindings.createdAt,
      updatedAt: agentNodeBindings.updatedAt,
    })
    .from(agentNodeBindings)
    .innerJoin(agents, eq(agentNodeBindings.agentId, agents.id))
    .innerJoin(nodes, eq(agentNodeBindings.nodeId, nodes.id))
    .where(and(
      eq(agentNodeBindings.workspaceId, workspaceId),
      eq(agentNodeBindings.nodeId, node.id),
      eq(agentNodeBindings.status, 'active'),
    ));
  return rows.map(serializeBinding);
}

export async function registerAgentViaNode(
  db: Db,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  message: FleetAgentRegisterMessage,
  options: { deliveryCursorSupported?: boolean; admitRegistration?: RegistrationAdmission } = {},
): Promise<AgentRegisterReplyData> {
  const canonicalName = assertRegistrableAgentName(message.name);
  const wantsAutoJoin = message.auto_join_general !== false;
  let admissionChecked = false;
  if (options.admitRegistration) {
    // Only a NEW identity is admitted: an established exact or case-variant
    // name is answered by the conflict below, never by a denial. If that
    // incumbent is released before the transactional read, we re-check
    // admission outside the transaction before inserting (see below).
    const [established] = await db
      .select({ id: agents.id })
      .from(agents)
      .where(activeAgentNameConflictFilter(db, workspaceId, canonicalName))
      .limit(1);
    if (!established) {
      await options.admitRegistration('register_agent');
      admissionChecked = true;
    }
  }
  const attemptRegister = async (): Promise<
    | { kind: 'registered'; reply: AgentRegisterReplyData }
    | { kind: 'needs_admission' }
  > => runAtomic(db, async (tx) => {
    // Every awaited statement is a separate D1 round-trip — and this path runs
    // under the node-control liveness deadline whose misses surface as
    // `d1_pressure`. The reads have no interdependencies and the writes split
    // into an admission pair (slot reserve + identity insert) and a landing
    // set (membership + bindings), so on a batch-capable handle each group
    // ships as one atomic `batch` call. Inside an interactive transaction
    // (Node adapters) the tx handle exposes no batch, and the same groups run
    // sequentially — with results still pushed into the sinks as they land,
    // so the catch below compensates exactly the writes that committed, no
    // more and no less.
    const hasBatch = typeof (tx as Partial<BatchCapability>).batch === 'function';
    const runStatements = async (
      statements: readonly AtomicWrite[],
      sink: unknown[],
    ): Promise<unknown[]> => {
      if (hasBatch) {
        const results = await runAtomicWrites(tx, statements);
        // A batch is all-or-nothing: populate the sink only once it has
        // committed every statement.
        sink.push(...results);
        return results;
      }
      for (const statement of statements) sink.push(await statement);
      return sink;
    };

    const [
      canceledRows,
      nodeRows,
      providerRows,
      existingRows,
      channelRows,
    ] = await runStatements([
      canceledSpawnTombstoneQuery(tx, workspaceId, {
        invocationId: message.invocation_id,
        nodeId,
        providerName,
        agentName: message.name,
      }),
      tx
        .select()
        .from(nodes)
        .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId))),
      tx
        .select({ capabilities: nodeProviders.capabilities })
        .from(nodeProviders)
        .where(and(
          eq(nodeProviders.workspaceId, workspaceId),
          eq(nodeProviders.nodeId, nodeId),
          eq(nodeProviders.name, providerName),
        )),
      tx
        .select({ id: agents.id })
        .from(agents)
        .where(activeAgentNameConflictFilter(tx, workspaceId, canonicalName))
        .limit(1),
      tx
        .select()
        .from(channels)
        .where(and(eq(channels.workspaceId, workspaceId), eq(channels.name, 'general'))),
    ], []) as [
      { id: string }[],
      NodeRow[],
      { capabilities: FleetCapability[] | null }[],
      { id: string }[],
      (typeof channels.$inferSelect)[],
    ];

    const [canceled] = canceledRows;
    if (canceled) {
      // An ID-less legacy registration cannot distinguish a stale canceled
      // worker from a newer reservation for the same tuple. Fail closed until
      // the replacement echoes its invocation id; otherwise the stale process
      // can consume the replacement generation's capacity and identity.
      throw codedError(
        `Spawn invocation "${canceled.id}" was canceled during migration`,
        'spawn_invocation_canceled',
        409,
      );
    }
    const [node] = nodeRows;
    if (!node) throw codedError(`Node "${nodeId}" not found`, 'node_not_found', 404);
    const [provider] = providerRows;
    const cursorHandshake = (options.deliveryCursorSupported ?? true)
      && (provider?.capabilities?.some(
        (capability) => capability.name === FLEET_DELIVERY_CURSOR_CAPABILITY,
      ) ?? false);
    // Preserve the established identity conflict even when this node is full.
    // A concurrent create after this read is still caught by the unique insert
    // below, aborting the whole atomic admission group cleanly.
    const [existing] = existingRows;
    if (existing) {
      throw codedError(
        `Agent "${message.name}" already exists; use agent.recover with proof of the immutable id`,
        'agent_already_exists',
        409,
      );
    }
    // Preflight saw an incumbent and skipped admission, but that incumbent was
    // released before this transactional read. Exit the transaction so the
    // external/async admission hook runs before any new identity is inserted.
    if (options.admitRegistration && !admissionChecked) {
      return { kind: 'needs_admission' };
    }
    const [generalChannel] = channelRows;

    const token = await issueCredential(db, 'agent', workspaceId);
    const tokenHash = await sha256Hex(token);
    const now = new Date().toISOString();
    const agentId = generateId();
    const admissionResults: unknown[] = [];

    // Landing writes are all idempotent (conflict-ignore inserts, upserted
    // binding, guarded retirement), so the ambiguous-commit recovery below can
    // safely replay them when the admission group committed but its response
    // was lost.
    const landingWrites = (): AtomicWrite[] => [
      ...(wantsAutoJoin && generalChannel
        ? [tx
          .insert(channelMembers)
          .values({
            channelId: generalChannel.id,
            agentId,
            role: 'member',
          })
          .onConflictDoNothing()]
        : []),
      ...agentNodeBindingWrites(tx, workspaceId, { id: agentId, locationNodeId: nodeId }, nodeId, {
        sessionRef: message.session_ref ?? null,
        deactivateExisting: true,
      }),
    ];
    const registeredReply = (agent: AgentRow) => ({
      agent_id: agent.id,
      name: agent.name,
      token,
      ...(cursorHandshake ? { delivery_ack_seq: agent.deliveryAckSeq } : {}),
    });

    // D1 has no interactive transaction, so the slot and the identity commit
    // as one atomic batch. A unique conflict on `(workspace_id, name)` or
    // `(workspace_id, canonical_name)` aborts the entire batch so a reserved
    // node slot can never commit without an identity row (even on lost reply).
    try {
      await runStatements([
        reserveNodeAgentSlotStatement(tx, workspaceId, node, {
          invocationId: message.invocation_id,
          providerName,
          agentName: message.name,
        }),
        tx
          .insert(agents)
          .values({
            id: agentId,
            workspaceId,
            name: message.name,
            canonicalName,
            handle: `@${message.name}`,
            type: 'agent',
            tokenHash,
            status: 'active',
            persona: null,
            metadata: { fleet: { node_id: nodeId, invocation_id: message.invocation_id ?? null, registered_at: now } },
            locationType: 'via_node',
            locationNodeId: nodeId,
            providerName,
            originNodeId: nodeId,
            resumable: message.resumable ?? false,
            sessionRef: message.session_ref ?? null,
          })
          .returning(),
      ], admissionResults);

      const [reserved] = (admissionResults[0] ?? []) as { id: string }[];
      const [agent] = (admissionResults[1] ?? []) as AgentRow[];
      if (!reserved) {
        throw codedError(`Node "${node.name}" is at capacity`, 'node_capacity_exceeded', 409);
      }
      if (!agent) {
        throw codedError(
          `Agent "${message.name}" already exists; use agent.recover with proof of the immutable id`,
          'agent_already_exists',
          409,
        );
      }

      await runStatements(landingWrites(), []);
      return { kind: 'registered', reply: registeredReply(agent) };
    } catch (err) {
      // The reserve statement writes NULL into active_agents on a refused
      // admission, aborting the group before the identity insert can run —
      // nothing landed, so there is nothing to compensate.
      if (databaseConstraintKind(err) === 'node_capacity') {
        throw codedError(`Node "${node.name}" is at capacity`, 'node_capacity_exceeded', 409);
      }
      // A unique-constraint failure on exact or canonical name aborts an
      // atomic batch or interactive transaction cleanly (do not issue queries
      // on an aborted PG transaction); only on non-transactional sequential
      // handles where the slot statement already committed do we compensate it.
      const unique = databaseUniqueViolation(err);
      if (
        unique?.table === 'agents'
        && unique.columns.length === 2
        && unique.columns[0] === 'workspace_id'
        && (unique.columns[1] === 'name' || unique.columns[1] === 'canonical_name')
      ) {
        if (!hasTransactionCapability(db) && (admissionResults[0] as { id: string }[] | undefined)?.[0]) {
          await runStatements(releaseNodeAgentSlotWrites(tx, workspaceId, [nodeId]), []);
        }
        throw codedError(
          `Agent "${message.name}" already exists; use agent.recover with proof of the immutable id`,
          'agent_already_exists',
          409,
        );
      }
      // A batch is all-or-nothing, but its response is not: D1 can commit the
      // admission group and then drop the reply, leaving the sink empty while
      // the slot and identity are durable. A row bearing this freshly
      // generated id can only have come from our own insert, so probe for it
      // (with bounded transient retries) before deciding nothing landed —
      // otherwise the committed agent strands the name behind a permanent
      // agent_already_exists while leaking the slot it holds.
      if (admissionResults.length === 0) {
        let landed: AgentRow | undefined;
        try {
          [landed] = await retryD1Write(() => db
            .select()
            .from(agents)
            .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, agentId)))
            .limit(1), 3) as AgentRow[];
        } catch {
          // Probe inconclusive — fall through and surface the original error.
        }
        if (landed) {
          try {
            await runStatements(landingWrites(), []);
            return { kind: 'registered', reply: registeredReply(landed) };
          } catch (landingErr) {
            // The replayed landing can hit the same lost-reply ambiguity —
            // a committed landing leaves this agent's binding active on the
            // node, so probe it before deciding the outcome.
            let bound = false;
            try {
              const [row] = await retryD1Write(() => db
                .select({ id: agentNodeBindings.id })
                .from(agentNodeBindings)
                .where(and(
                  eq(agentNodeBindings.workspaceId, workspaceId),
                  eq(agentNodeBindings.agentId, agentId),
                  eq(agentNodeBindings.nodeId, nodeId),
                  eq(agentNodeBindings.status, 'active'),
                ))
                .limit(1), 3);
              bound = !!row;
            } catch {
              // Probe inconclusive — treat as not landed and roll back.
            }
            if (bound) return { kind: 'registered', reply: registeredReply(landed) };
            // Landing never committed: roll the admitted identity back so a
            // retry registers cleanly instead of meeting agent_already_exists.
            await runStatements([
              tx
                .delete(agents)
                .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, agentId))),
              ...releaseNodeAgentSlotWrites(tx, workspaceId, [nodeId]),
              claimOrphanedGlobalAliases(tx, workspaceId),
            ], []);
            throw landingErr;
          }
        }
      }
      const compensations: AtomicWrite[] = [];
      if ((admissionResults[1] as AgentRow[] | undefined)?.[0]) {
        compensations.push(tx
          .delete(agents)
          .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, agentId))));
        // An action registered for the agent meanwhile cascades with it.
        compensations.push(claimOrphanedGlobalAliases(tx, workspaceId));
      }
      if ((admissionResults[0] as { id: string }[] | undefined)?.[0]) {
        compensations.push(...releaseNodeAgentSlotWrites(tx, workspaceId, [nodeId]));
      }
      if (compensations.length > 0) await runStatements(compensations, []);
      throw err;
    }
  });

  let outcome = await attemptRegister();
  if (outcome.kind === 'needs_admission') {
    await options.admitRegistration!('register_agent');
    admissionChecked = true;
    outcome = await attemptRegister();
  }
  const registered = (outcome as { kind: 'registered'; reply: AgentRegisterReplyData }).reply;
  if (wantsAutoJoin) await invalidateChannelCache(workspaceId, 'general');
  return registered;
}

/**
 * Recover an existing agent using the authenticated node as the authority.
 * The immutable id and server-owned `origin_node_id` must both match; name,
 * presence, silence, and the synthetic direct-node convention grant nothing.
 */
export async function recoverAgentViaNode(
  db: Db,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  message: FleetAgentRecoverMessage,
  options: {
    deliveryCursorSupported?: boolean;
    connectionDeviceTokenHash?: string | null;
    connectionNodeTokenHash?: string;
    onRevokedDeviceTokens?: (hashes: string[]) => void;
  } = {},
): Promise<AgentRegisterReplyData> {
  // Recovery operates on an already-registered identity pinned to immutable
  // `expected_agent_id` + `origin_node_id`, so keep only reserved-name checks
  // here; pre-0089 legacy agents with spaces or non-ASCII names must remain
  // recoverable after a node restart.
  assertUnreservedAgentName(message.name);
  const hasInteractiveTransaction = hasTransactionCapability(db);
  const recovered = await runAtomic(db, async (tx) => {
    const [node] = await tx
      .select()
      .from(nodes)
      .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));
    if (!node) throw codedError(`Node "${nodeId}" not found`, 'node_not_found', 404);

    const cursorHandshake = (options.deliveryCursorSupported ?? true)
      && await providerAdvertisesDeliveryCursor(tx, workspaceId, nodeId, providerName);

    const [target] = await tx
      .select()
      .from(agents)
      .where(and(
        eq(agents.workspaceId, workspaceId),
        eq(agents.name, message.name),
      ));
    if (!target) {
      throw codedError(`Agent "${message.name}" not found`, 'agent_not_found', 404);
    }
    if (isEngineOwnedSender(target)) {
      throw codedError(`Agent name "${message.name}" is reserved`, 'invalid_agent_name', 400);
    }
    if (target.id !== message.expected_agent_id || target.originNodeId !== nodeId) {
      throw codedError(
        `Node "${nodeId}" does not own expected agent "${message.expected_agent_id}"`,
        'agent_recovery_not_authorized',
        403,
      );
    }
    // A node token minted with a person's device token speaks for that device
    // only: it never recovers (and so never obtains) the shared token. Follow
    // the same opening-binding rule as `agent.register`: consult the node row
    // only when the host does not track per-socket binding (`undefined`).
    if (options.connectionDeviceTokenHash
      || (options.connectionDeviceTokenHash === undefined && Boolean(node.deviceTokenHash))) {
      throw codedError('A device token cannot manage agent credentials', 'device_token_forbidden', 403);
    }

    // A broker keeps its sockets when its own token rotates; a direct node's
    // token is the agent's credential, so a fenced one proves nothing.
    const originNodeTokenHash = nodeId === directNodeIdForAgent(target.id) ? options.connectionNodeTokenHash : undefined;
    const activeNodeIds = await activeBindingNodeIdsForAgent(tx, workspaceId, target.id);
    const targetWasActive = activeNodeIds.includes(nodeId);
    if (!hasInteractiveTransaction && !hasBatchCapability(tx)) {
      throw new Error('Atomic write capability required for node identity recovery');
    }
    if (!hasInteractiveTransaction && hasBatchCapability(tx)) {
      // D1 cannot roll back the sequential routing writes below. Commit the
      // token fence, capacity change, binding move and metadata as one batch.
      // The identity write uses a NOT NULL sentinel on a stale token so no
      // later routing statement can commit after a concurrent HTTP recovery.
      const now = new Date().toISOString();
      const fleetMetadata = sqlx.jsonObject(tx, sql`
        'node_id', ${sqlx.textParam(tx, nodeId)},
        'invocation_id', ${sqlx.textParam(tx, message.invocation_id ?? null)},
        'registered_at', ${sqlx.textParam(tx, now)}
      `);
      let rotated: Awaited<ReturnType<typeof rotateAgentIdentity>>;
      try {
        rotated = await rotateAgentIdentity(tx, {
          workspaceId,
          agentId: target.id,
          agentName: target.name,
        }, {
          authority: 'origin_node',
          actor: `node:${node.name}`,
          reason: 'explicit node identity recovery',
          sessionRef: message.session_ref ?? target.sessionRef,
          nodeId,
          originActor: 'node-control/agent.recover',
        }, 'recover', {
          expectedTokenHash: target.tokenHash,
          originNodeTokenHash,
          requireAtomic: true,
          abortBatchOnConflict: true,
          onRevokedDeviceTokens: options.onRevokedDeviceTokens,
          atomicWrites: (writeDb, newTokenHash) => [
            ...(!targetWasActive ? [reserveNodeAgentSlotStatement(writeDb, workspaceId, node, {
              invocationId: message.invocation_id,
              providerName,
              agentName: message.name,
            })] : []),
            ...agentNodeBindingWrites(writeDb, workspaceId, target, nodeId, {
              sessionRef: message.session_ref ?? null,
              deactivateExisting: true,
            }),
            writeDb.update(agents).set({
              metadata: sqlx.jsonMerge(writeDb, sql`COALESCE(${agents.metadata}, '{}')`, fleetMetadata),
              providerName,
              resumable: message.resumable ?? false,
              sessionRef: message.session_ref ?? null,
            }).where(and(
              eq(agents.workspaceId, workspaceId),
              eq(agents.id, target.id),
              eq(agents.tokenHash, newTokenHash),
            )),
            ...releaseNodeAgentSlotWrites(
              writeDb, workspaceId, activeNodeIds.filter((activeNodeId) => activeNodeId !== nodeId),
            ),
          ],
        });
      } catch (err) {
        if (databaseConstraintKind(err) === 'node_capacity') {
          throw codedError(`Node "${node.name}" is at capacity`, 'node_capacity_exceeded', 409);
        }
        throw err;
      }
      const [committedCursor] = cursorHandshake
        ? await tx.select({ deliveryAckSeq: agents.deliveryAckSeq }).from(agents).where(and(
          eq(agents.workspaceId, workspaceId), eq(agents.id, target.id),
        ))
        : [];
      if (cursorHandshake && !committedCursor) {
        throw codedError(`Agent "${message.name}" disappeared after node recovery`, 'agent_identity_conflict', 409);
      }
      return {
        agent_id: target.id,
        name: target.name,
        token: rotated.token,
        ...(cursorHandshake ? { delivery_ack_seq: committedCursor?.deliveryAckSeq } : {}),
      };
    }
    let reservedTargetSlot = false;
    // D1 has no interactive transaction, so capacity must be acquired before
    // any agent/location mutation. A full node now fails with the incumbent
    // row and bindings untouched; a later failure releases this reservation.
    if (!targetWasActive) {
      await reserveNodeAgentSlot(tx, workspaceId, node, {
        invocationId: message.invocation_id,
        providerName,
        agentName: message.name,
      });
      reservedTargetSlot = true;
    }
    try {
      const now = new Date().toISOString();
      const fleetMetadata = sqlx.jsonObject(tx, sql`
        'node_id', ${sqlx.textParam(tx, nodeId)},
        'invocation_id', ${sqlx.textParam(tx, message.invocation_id ?? null)},
        'registered_at', ${sqlx.textParam(tx, now)}
      `);
      const [result] = await tx
        .update(agents)
        .set({
          status: 'active',
          lastSeen: new Date(),
          metadata: sqlx.jsonMerge(tx, sql`COALESCE(${agents.metadata}, '{}')`, fleetMetadata),
          locationType: 'via_node',
          locationNodeId: nodeId,
          providerName,
          resumable: message.resumable ?? false,
          sessionRef: message.session_ref ?? null,
        })
        .where(and(
          eq(agents.workspaceId, workspaceId),
          eq(agents.id, message.expected_agent_id),
          eq(agents.name, message.name),
          eq(agents.originNodeId, nodeId),
          eq(agents.tokenHash, target.tokenHash),
          notExists(tx.select({ id: agentIdentityAudit.id }).from(agentIdentityAudit).where(and(
            eq(agentIdentityAudit.workspaceId, workspaceId),
            eq(agentIdentityAudit.agentId, target.id),
            eq(agentIdentityAudit.action, 'takeover'),
          ))),
        ))
        .returning();
      if (!result) {
        throw codedError(
          `Agent "${message.name}" changed during node recovery`,
          'agent_identity_conflict',
          409,
        );
      }

      // Recovery preserves memberships, including an intentionally isolated identity.
      await upsertAgentNodeBinding(tx, workspaceId, result, nodeId, {
        sessionRef: message.session_ref ?? null,
        deactivateExisting: true,
      });
      await releaseNodeAgentSlots(
        tx,
        workspaceId,
        activeNodeIds.filter((activeNodeId) => activeNodeId !== nodeId),
      );
      // Rotate only after every fallible routing/capacity mutation. On Node the
      // surrounding transaction still makes the whole recovery atomic; on D1
      // the rotation+audit pair remains one atomic batch.
      const rotated = await rotateAgentIdentity(tx, {
        workspaceId,
        agentId: target.id,
        agentName: target.name,
      }, {
        authority: 'origin_node',
        actor: `node:${node.name}`,
        reason: 'explicit node identity recovery',
        sessionRef: message.session_ref ?? target.sessionRef,
        nodeId,
        originActor: 'node-control/agent.recover',
      }, 'recover', {
        expectedTokenHash: target.tokenHash,
        originNodeTokenHash,
        requireAtomic: !hasInteractiveTransaction,
        alreadyAtomic: hasInteractiveTransaction,
        onRevokedDeviceTokens: options.onRevokedDeviceTokens,
      });

      return {
        agent_id: result.id,
        name: result.name,
        token: rotated.token,
        ...(cursorHandshake ? { delivery_ack_seq: result.deliveryAckSeq } : {}),
      };
    } catch (err) {
      if (reservedTargetSlot) await releaseNodeAgentSlots(tx, workspaceId, [nodeId]);
      throw err;
    }
  });
  await invalidateDirectPresence(db, workspaceId, [recovered.agent_id]);
  return recovered;
}

export async function deregisterAgentViaNode(
  db: Db,
  workspaceId: string,
  nodeId: string,
  message: { agent_id?: string; name?: string },
  deps?: InvocationCompletionDeps,
) {
  const conditions = [
    eq(agents.workspaceId, workspaceId),
    eq(agents.locationType, 'via_node'),
    eq(agents.locationNodeId, nodeId),
  ];
  if (message.agent_id) {
    conditions.push(eq(agents.id, message.agent_id));
  } else if (message.name) {
    conditions.push(eq(agents.name, message.name));
  } else {
    return null;
  }

  const [updated] = await db
    .update(agents)
    .set({ status: 'offline', lastSeen: new Date() })
    .where(and(...conditions))
    .returning();
  if (updated) {
    const activeNodeIds = await activeBindingNodeIdsForAgent(db, workspaceId, updated.id);
    await db
      .update(agentNodeBindings)
      .set({ status: 'inactive', updatedAt: new Date() })
      .where(and(
        eq(agentNodeBindings.workspaceId, workspaceId),
        eq(agentNodeBindings.nodeId, nodeId),
        eq(agentNodeBindings.agentId, updated.id),
        eq(agentNodeBindings.status, 'active'),
      ));
    await releaseNodeAgentSlots(db, workspaceId, [nodeId]);
    await ensureDirectNodeForAgent(db, workspaceId, updated, { force: true });
    await db
      .update(agents)
      .set({ status: 'offline', lastSeen: new Date() })
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, updated.id)));
    await markDirectNodeOfflineForAgent(db, workspaceId, updated.id);
    await releaseNodeAgentSlots(db, workspaceId, activeNodeIds.filter((activeNodeId) => activeNodeId !== nodeId));
    await invalidateDirectPresence(db, workspaceId, [updated.id]);

    if (deps) {
      await emitAgentExitedEffects(deps, workspaceId, {
        agentId: updated.id,
        agentName: updated.name,
        nodeId,
        invocationId: fleetInvocationId(updated.metadata),
        reason: 'deregistered',
      });
    }
  }
  return updated ?? null;
}

/** Inventory proves identity/presence, never a harness's ready state. */
const spawnReadinessSchema = z.object({ verify_ready: z.literal(true) }).passthrough();
function requiresSpawnReadiness(input: unknown): boolean {
  return spawnReadinessSchema.safeParse(input).success;
}

/**
 * The ids of `candidates` this node is releasing: an open built-in release
 * dispatched to this node and provider names each one (and its immutable id,
 * when the release carries one). A node stops listing an agent as soon as it
 * has ended it, before its release result arrives, so the missing sweep must
 * leave that binding to the release completion, which deactivates it and
 * tombstones the agent atomically. Deactivating it first makes the completion
 * fail (`agent_identity_mismatch`) although the agent did end. A release that
 * has waited longer than the dispatch timeout no longer shields its agent.
 * One indexed lookup (`dispatched_node_id`), however many agents are missing.
 */
async function releasingAgentIds(
  db: Db,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  candidates: ReadonlyArray<{ id: string; name: string }>,
): Promise<Set<string>> {
  const cutoff = new Date(Date.now() - ACTION_DISPATCH_TIMEOUT_MS);
  const releases = await db
    .select({ input: actionInvocations.input })
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.dispatchedNodeId, nodeId),
      eq(actionInvocations.dispatchedProvider, providerName),
      eq(actionInvocations.actionName, 'release'),
      eq(actionInvocations.invocationOrigin, 'builtin'),
      inArray(actionInvocations.status, ['pending', 'dispatched', 'invoked']),
      or(
        gt(actionInvocations.dispatchedAt, cutoff),
        and(isNull(actionInvocations.dispatchedAt), gt(actionInvocations.createdAt, cutoff)),
      ),
    ));
  const releasing = new Set<string>();
  for (const { input } of releases) {
    const release = input && typeof input === 'object' && !Array.isArray(input)
      ? input as Record<string, unknown>
      : {};
    const agent = candidates.find((candidate) => candidate.name === release.name
      && (release.expected_agent_id === undefined || release.expected_agent_id === candidate.id));
    if (agent) releasing.add(agent.id);
  }
  return releasing;
}

export async function reconcileInventory(
  db: Db,
  registry: NodeConnectionRegistry,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  inventoryAgents: FleetInventoryAgent[],
  completionDeps?: InvocationCompletionDeps,
) {
  let completedInvocations = 0;
  const [node] = await db
    .select()
    .from(nodes)
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));
  if (!node) throw codedError(`Node "${nodeId}" not found`, 'node_not_found', 404);

  // Validate the whole snapshot before applying it, but isolate rejected
  // members from valid siblings. A single stale/conflicting identity must stay
  // fail-closed without preventing every other live worker on the node from
  // renewing its presence lease. Existing rows are cached for the apply pass.
  const existingByName = new Map<string, typeof agents.$inferSelect>();
  const acceptedInventoryAgents: FleetInventoryAgent[] = [];
  const rejectedInventoryErrors: Array<ReturnType<typeof codedError>> = [];
  const legacyDefaultAdoptions = new Set<string>();
  const incumbentRevisions = new Map<string, { id: string; revision: number }>();
  let canAdoptLegacyDefault: boolean | undefined;
  let authorityAdoption: { brokerId: string; brokerRevision: number; defaultId?: string; defaultRevision?: number; expiresAt: number } | undefined;
  let acceptedExistingAgentCount = 0;
  for (const item of inventoryAgents) {
    const [existing] = await db
      .select()
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.name, item.name)));
    if (!existing) {
      acceptedInventoryAgents.push(item);
      continue;
    }
    let rejection: ReturnType<typeof codedError> | undefined;
    if (existing.providerName !== providerName) {
      // A pre-provider registration can be bound to this node while no
      // provider is connected, leaving its row on synthetic `default` even
      // though the surviving session is in the named broker's inventory.
      // Only the broker on the *same* node may adopt that exact identity, and
      // only after the old default provider has ceased to be live. Other
      // provider/name conflicts retain the fail-closed behavior.
      const legacyDefaultClaim = existing.providerName === DEFAULT_PROVIDER_NAME
        && providerName === 'broker'
        && existing.locationType === 'via_node'
        && existing.locationNodeId === nodeId
        && existing.id === item.agent_id;
      if (legacyDefaultClaim && canAdoptLegacyDefault === undefined) {
        const providerRows = await db
          .select()
          .from(nodeProviders)
          .where(and(
            eq(nodeProviders.workspaceId, workspaceId),
            eq(nodeProviders.nodeId, nodeId),
            inArray(nodeProviders.name, [DEFAULT_PROVIDER_NAME, 'broker']),
          ));
        const defaultProvider = providerRows.find((row) => row.name === DEFAULT_PROVIDER_NAME);
        const brokerProvider = providerRows.find((row) => row.name === 'broker');
        const authority = await inspectNodeLiveness(db, workspaceId, nodeId);
        if (authority) {
          const now = Date.now();
          const brokerLease = authority.providers.find(p => p.name === 'broker' && p.live && p.handlers_live && p.expires_at > now && p.last_received_at <= now);
          const defaultLive = authority.providers.some(p => p.name === DEFAULT_PROVIDER_NAME && p.live && p.handlers_live && p.expires_at > now && p.last_received_at <= now);
          canAdoptLegacyDefault = authority.status === 'online' && !!brokerProvider && !!brokerLease && !defaultLive;
          if (canAdoptLegacyDefault && brokerProvider && brokerLease) authorityAdoption = {
            brokerId: brokerProvider.id, brokerRevision: brokerProvider.livenessRevision,
            defaultId: defaultProvider?.id, defaultRevision: defaultProvider?.livenessRevision,
            expiresAt: brokerLease.expires_at,
          };
        } else {
          canAdoptLegacyDefault = !!brokerProvider && isProviderLive(brokerProvider)
            && (!defaultProvider || !isProviderLive(defaultProvider));
        }
      }
      if (legacyDefaultClaim && canAdoptLegacyDefault) {
        legacyDefaultAdoptions.add(item.name);
      } else {
        rejection = codedError(
          `Agent "${item.name}" belongs to provider "${existing.providerName}"`,
          'agent_provider_conflict',
          409,
        );
      }
    }
    if (!rejection && existing.status === 'active') {
      const [boundNode] = await db
        .select()
        .from(nodes)
        .where(and(
          eq(nodes.workspaceId, workspaceId),
          eq(nodes.id, existing.locationNodeId ?? ''),
        ));
      const boundNodeLive = !!boundNode && await nodeMayOwn(db, boundNode);
      if (boundNode && boundNode.id !== nodeId && !boundNodeLive && nodeLivenessAuthority(db)) incumbentRevisions.set(item.name, { id: boundNode.id, revision: boundNode.livenessRevision });
      const conflict = existing.locationType !== 'via_node'
        || !existing.locationNodeId
        || (existing.locationNodeId !== nodeId && boundNodeLive && !isImplicitDirectLocation(existing));
      if (conflict) {
        console.warn('[node.inventory] rejected active-name claim', {
          workspace_id: workspaceId,
          node_id: nodeId,
          provider_name: providerName,
          agent_id: existing.id,
          agent_name: existing.name,
          existing_location_type: existing.locationType,
          existing_location_node_id: existing.locationNodeId,
        });
        rejection = codedError(
          `Agent "${item.name}" is already active on another live location`,
          'agent_location_conflict',
          409,
        );
      }
    }
    if (!rejection && nodeId.startsWith(IMPLICIT_DIRECT_NODE_ID_PREFIX) && nodeId !== directNodeIdForAgent(existing.id)) {
      rejection = codedError(
        `Agent "${item.name}" cannot be placed on another agent's direct node`,
        'agent_location_conflict',
        409,
      );
    }
    if (!rejection && existing.id !== item.agent_id) {
      rejection = codedError(
        `Inventory identity for agent "${item.name}" does not match its registered agent_id`,
        'agent_identity_mismatch',
        409,
      );
    }
    if (rejection) {
      console.warn('[node.inventory] isolated rejected member', {
        workspace_id: workspaceId,
        node_id: nodeId,
        provider_name: providerName,
        agent_id: item.agent_id,
        agent_name: item.name,
        code: rejection.code,
      });
      rejectedInventoryErrors.push(rejection);
      continue;
    }
    acceptedInventoryAgents.push(item);
    acceptedExistingAgentCount++;
    existingByName.set(item.name, existing);
  }

  // Preserve the existing all-or-nothing error contract when the snapshot has
  // no trustworthy member to apply. Mixed snapshots instead renew the valid
  // subset and report how many members were rejected.
  if (acceptedExistingAgentCount === 0 && rejectedInventoryErrors.length > 0) {
    throw rejectedInventoryErrors[0];
  }

  // A rejected member is still PRESENT on the node — its process reported the
  // inventory; only its identity claim is stale or conflicting. The missing
  // sweep below must therefore run against every REPORTED name, not the
  // accepted subset: excluding a rejected-but-present member there would take
  // its real live row offline and emit a false `agent.exited`, exactly the
  // outage shape the isolation change was meant to prevent. Rejected members
  // stay excluded from reconciliation and delivery readiness via
  // `acceptedInventoryAgents` / `liveInvocationIds`.
  const reportedNames = new Set(inventoryAgents.map((agent) => agent.name));
  const liveInvocationIds = new Set(acceptedInventoryAgents.flatMap((agent) => (
    agent.invocation_id ? [agent.invocation_id] : []
  )));

  // Inventory lists agents, so it is evidence only about the spawns that
  // create them. Any other action dispatched to this provider (`task.run`,
  // native-session delivery) is absent from every snapshot while it runs;
  // its loss is recovered by provider disconnect and the dispatch-timeout
  // sweep, never by inventory.
  const openSpawns = await db
    .select({
      id: actionInvocations.id,
      workspaceId: actionInvocations.workspaceId,
      actionId: actionInvocations.actionId,
      invocationOrigin: actionInvocations.invocationOrigin,
      actionName: actionInvocations.actionName,
      callerId: actionInvocations.callerId,
      input: actionInvocations.input,
      status: actionInvocations.status,
      dispatchedNodeId: actionInvocations.dispatchedNodeId,
      dispatchedAt: actionInvocations.dispatchedAt,
      spawnDispatchGeneration: actionInvocations.spawnDispatchGeneration,
      dispatchedProvider: actionInvocations.dispatchedProvider,
      providerAcceptedAttempt: actionInvocations.providerAcceptedAttempt,
      spawnReservedAt: actionInvocations.spawnReservedAt,
      attemptedNodeIds: actionInvocations.attemptedNodeIds,
      dispatchAttempts: actionInvocations.dispatchAttempts,
      retryAfterAt: actionInvocations.retryAfterAt,
    })
    .from(actionInvocations)
    .where(and(
      eq(actionInvocations.workspaceId, workspaceId),
      eq(actionInvocations.dispatchedNodeId, nodeId),
      eq(actionInvocations.dispatchedProvider, providerName),
      inArray(actionInvocations.status, ['pending', 'dispatched']),
      or(eq(actionInvocations.actionName, 'spawn'), like(actionInvocations.actionName, 'spawn:%')),
    ));
  const providerInvocationIds = new Set(openSpawns
    .filter((invocation) => !requiresSpawnReadiness(invocation.input))
    .map((invocation) => invocation.id));

  const reconciledAgentIds: string[] = [];
  const newlyRoutedAgentIds: string[] = [];
  let rescheduledInvocations = 0;
  try {
    for (const item of acceptedInventoryAgents) {
      const existing = existingByName.get(item.name);
      if (existing) {
        const activeNodeIds = await activeBindingNodeIdsForAgent(db, workspaceId, existing.id);
        const targetWasActive = activeNodeIds.includes(nodeId);
        const wasRoutableThroughProvider = existing.locationType === 'via_node'
          && existing.locationNodeId === nodeId
          && existing.providerName === providerName
          && targetWasActive;
        let reservedTargetSlot = false;
        try {
          if (!targetWasActive) {
            await reserveNodeAgentSlot(db, workspaceId, node, {
              invocationId: item.invocation_id,
              providerName,
              agentName: item.name,
            });
            reservedTargetSlot = true;
          }
          const adoptingLegacyDefault = legacyDefaultAdoptions.has(item.name);
          // The earlier liveness check is for a useful error decision. This
          // compare-and-set fences broker liveness loss, a default provider
          // reconnecting, and concurrent ownership changes during the apply pass.
          const adoptionNow = Date.now();
          let noLiveDefaultProvider = notExists(db
            .select({ id: nodeProviders.id })
            .from(nodeProviders)
            .where(and(
              eq(nodeProviders.workspaceId, workspaceId),
              eq(nodeProviders.nodeId, nodeId),
              eq(nodeProviders.name, DEFAULT_PROVIDER_NAME),
              eq(nodeProviders.status, 'online'),
              eq(nodeProviders.handlersLive, true),
              gte(nodeProviders.lastHeartbeatAt, new Date(adoptionNow - NODE_LIVENESS_TTL_MS)),
              lte(nodeProviders.lastHeartbeatAt, new Date(adoptionNow)),
            )));
          let liveBrokerProvider = exists(db
            .select({ id: nodeProviders.id })
            .from(nodeProviders)
            .where(and(
              eq(nodeProviders.workspaceId, workspaceId),
              eq(nodeProviders.nodeId, nodeId),
              eq(nodeProviders.name, 'broker'),
              eq(nodeProviders.status, 'online'),
              eq(nodeProviders.handlersLive, true),
              gte(nodeProviders.lastHeartbeatAt, new Date(adoptionNow - NODE_LIVENESS_TTL_MS)),
              lte(nodeProviders.lastHeartbeatAt, new Date(adoptionNow)),
            )));
          if (authorityAdoption) {
            // Every accepted register/reconnect advances the provider revision
            // before renewing its owner lease. Fence those generations in the
            // same SQL update, and reject if the observed broker lease expires.
            const proof = authorityAdoption;
            noLiveDefaultProvider = proof.defaultId
              ? exists(db.select({ id: nodeProviders.id }).from(nodeProviders).where(and(
                eq(nodeProviders.workspaceId, workspaceId), eq(nodeProviders.nodeId, nodeId),
                eq(nodeProviders.name, DEFAULT_PROVIDER_NAME), eq(nodeProviders.id, proof.defaultId),
                eq(nodeProviders.livenessRevision, proof.defaultRevision!),
              )))
              : notExists(db.select({ id: nodeProviders.id }).from(nodeProviders).where(and(
                eq(nodeProviders.workspaceId, workspaceId), eq(nodeProviders.nodeId, nodeId), eq(nodeProviders.name, DEFAULT_PROVIDER_NAME),
              )));
            liveBrokerProvider = exists(db.select({ id: nodeProviders.id }).from(nodeProviders).where(and(
              eq(nodeProviders.workspaceId, workspaceId), eq(nodeProviders.nodeId, nodeId),
              eq(nodeProviders.name, 'broker'), eq(nodeProviders.id, proof.brokerId),
              eq(nodeProviders.livenessRevision, proof.brokerRevision),
              sql`${sqlx.now(db)} * 1000 < ${proof.expiresAt}`,
            )));
          }
          const [updated] = await db
            .update(agents)
            .set({
              ...(adoptingLegacyDefault ? { providerName } : {}),
              status: 'active',
              lastSeen: new Date(),
              locationType: 'via_node',
              locationNodeId: nodeId,
              // Inventory was read before this UPDATE; takeover may have
              // fenced origin recovery meanwhile. Preserve the live value.
              originNodeId: sql`COALESCE(${agents.originNodeId}, ${nodeId})`,
              sessionRef: item.session_ref ?? existing.sessionRef,
            })
            .where(and(
              eq(agents.workspaceId, workspaceId),
              eq(agents.id, existing.id),
              ...(incumbentRevisions.has(item.name) ? [notExists(db.select({ id: nodes.id }).from(nodes).where(and(
                eq(nodes.workspaceId, workspaceId), eq(nodes.id, incumbentRevisions.get(item.name)!.id),
                ne(nodes.livenessRevision, incumbentRevisions.get(item.name)!.revision),
              )))] : []),
              ...(adoptingLegacyDefault ? [
                eq(agents.providerName, DEFAULT_PROVIDER_NAME),
                eq(agents.locationType, 'via_node'),
                eq(agents.locationNodeId, nodeId),
                noLiveDefaultProvider,
                liveBrokerProvider,
              ] : []),
            ))
            .returning({ id: agents.id });
          if (!updated) {
            throw codedError(`Agent "${item.name}" changed ownership during inventory reconciliation`, 'agent_provider_conflict', 409);
          }
          // Recorded once the location write lands: a later failure must still
          // invalidate it, and a retry sees it as already routed.
          if (!wasRoutableThroughProvider) newlyRoutedAgentIds.push(existing.id);
          await upsertAgentNodeBinding(db, workspaceId, existing, nodeId, {
            sessionRef: item.session_ref ?? existing.sessionRef,
            deactivateExisting: true,
          });
          await releaseNodeAgentSlots(db, workspaceId, activeNodeIds.filter((activeNodeId) => activeNodeId !== nodeId));
          reconciledAgentIds.push(existing.id);
        } catch (err) {
          if (reservedTargetSlot) {
            await releaseNodeAgentSlots(db, workspaceId, [nodeId]);
          }
          throw err;
        }
      }

      if (!item.invocation_id || !providerInvocationIds.has(item.invocation_id)) continue;
      const completed = await completeNodeInvocation(db, registry, workspaceId, nodeId, providerName, item.invocation_id, {
        output: {
          agent_id: item.agent_id,
          name: item.name,
          invocation_id: item.invocation_id ?? null,
          session_ref: item.session_ref ?? null,
        },
      }, completionDeps);
      if (completed) {
        completedInvocations++;
        if (completionDeps) {
          await emitInvocationCompletionEffects(completionDeps, workspaceId, completed);
        }
      }
    }

    // Pinned to the node FK index for the same reason as the delivery roster:
    // without stats SQLite picks idx_agents_roster and reads the workspace.
    const nodeAgents = await db
      .select({
        id: sql`${agents.id}`.mapWith(agents.id),
        name: sql`${agents.name}`.mapWith(agents.name),
        metadata: sql`${agents.metadata}`.mapWith(agents.metadata),
      })
      .from(sql`${agents} ${sqlx.indexedBy(db, 'idx_agents_location_node_fk')}`)
      .where(and(
        eq(agents.workspaceId, workspaceId),
        eq(agents.locationType, 'via_node'),
        eq(agents.locationNodeId, nodeId),
        eq(agents.providerName, providerName),
        ne(agents.status, RELEASED_AGENT_STATUS),
      ));
    const unreported = nodeAgents.filter((agent) => !reportedNames.has(agent.name));
    const releasing = unreported.length > 0
      ? await releasingAgentIds(db, workspaceId, nodeId, providerName, unreported)
      : new Set<string>();
    const missingAgents = unreported.filter((agent) => !releasing.has(agent.id));
    const missing = missingAgents.map((agent) => agent.id);
    if (missing.length > 0) {
      const missingAt = new Date();
      // A node can drop hundreds of agents at once; one statement per D1-safe
      // chunk keeps every IN list under the bound-parameter cap, and the single
      // batch keeps binding and agent invalidation atomic.
      const invalidationResults = await runAtomicWrites(db, chunkValues(missing).flatMap((chunk) => [
        db
          .update(agentNodeBindings)
          .set({ status: 'inactive', updatedAt: missingAt })
          .where(and(
            eq(agentNodeBindings.workspaceId, workspaceId),
            eq(agentNodeBindings.nodeId, nodeId),
            inArray(agentNodeBindings.agentId, chunk),
            eq(agentNodeBindings.status, 'active'),
          )),
        db
          .update(agents)
          .set({
            status: 'offline',
            lastSeen: missingAt,
            locationNodeId: null,
            sessionRef: null,
          })
          .where(and(
            eq(agents.workspaceId, workspaceId),
            inArray(agents.id, chunk),
            eq(agents.locationType, 'via_node'),
            eq(agents.locationNodeId, nodeId),
            eq(agents.providerName, providerName),
            ne(agents.status, RELEASED_AGENT_STATUS),
          ))
          .returning({ id: agents.id }),
      ]));
      // Each chunk contributes [bindings update, agents update RETURNING].
      const invalidatedIds = new Set(invalidationResults
        .filter((_, index) => index % 2 === 1)
        .flatMap((rows) => rows as Array<{ id: string }>)
        .map((row) => row.id));
      if (completionDeps) {
        for (const agent of missingAgents.filter((candidate) => invalidatedIds.has(candidate.id))) {
          await emitAgentExitedEffects(completionDeps, workspaceId, {
            agentId: agent.id,
            agentName: agent.name,
            nodeId,
            invocationId: fleetInvocationId(agent.metadata),
            reason: 'missing_from_inventory',
          });
        }
      }
    }

    for (const invocation of openSpawns) {
      // A live broker owns the bounded readiness wait and cleanup. A transient
      // empty inventory during launch/teardown must not redispatch this spawn.
      // Actual provider disconnect and invocation expiry retain their own recovery.
      if (
        liveInvocationIds.has(invocation.id)
        || requiresSpawnReadiness(invocation.input)
        || isStrictBuiltinSpawnInvocation(invocation)
      ) continue;
      try {
        if (await rescheduleNodeInvocation(db, registry, invocation, { completionDeps })) {
          rescheduledInvocations++;
        }
      } catch {
        await db
          .update(actionInvocations)
          .set({
            status: 'pending',
            dispatchedNodeId: null,
            dispatchedProvider: null,
            dispatchedAt: null,
            retryAfterAt: new Date(Date.now() + 5_000),
          })
          .where(eq(actionInvocations.id, invocation.id));
      }
    }
  } finally {
    // An agent this snapshot newly routed may have been answering presence
    // from its direct node; that node must stop acknowledging it from memory,
    // including when a later member fails after this one committed.
    await invalidateDirectPresence(db, workspaceId, newlyRoutedAgentIds);
  }
  return {
    reply: {
      rebound_agents: reconciledAgentIds.length,
      rejected_agents: rejectedInventoryErrors.length,
      open_invocations: openSpawns.length,
      completed_invocations: completedInvocations,
      rescheduled_invocations: rescheduledInvocations,
    },
    reconciledAgentIds,
    newlyRoutedAgentIds,
  };
}

/** Default page size for the explicit, bounded node-history cursor contract. */
export const NODE_LIST_HISTORY_DEFAULT_LIMIT = 100;
/** Hard cap on a single history page, regardless of caller-requested `limit`. */
export const NODE_LIST_HISTORY_MAX_LIMIT = 500;

export interface ListNodesFilters {
  capability?: string;
  name?: string;
  /**
   * Selects on computed liveness. Without a liveness authority: persisted
   * `status` plus a fresh heartbeat within `NODE_LIVENESS_TTL_MS`, in SQL.
   * Under an authority: the authority's answer per node, with `online`
   * candidates bounded in SQL by {@link NODE_ONLINE_CANDIDATE_RECENCY_MS};
   * `offline` rows outside that bound are offline without a probe.
   * Omitted: no liveness selection (legacy behavior).
   */
  status?: 'online' | 'offline';
  /**
   * Switches the response to the bounded, paginated history contract:
   * `{ nodes, nextCursor }` instead of a bare array, ordered by `id` so a
   * caller can page through every historical row exactly once with no gaps
   * or silent truncation, however many rows the workspace has retained.
   */
  history?: boolean;
  /** Resume point for `history`: the `id` of the last row already consumed. */
  cursor?: string | null;
  /**
   * Page size for `history`, clamped to [1, NODE_LIST_HISTORY_MAX_LIMIT].
   * Without `history`, caps a `status` selection: rows are taken in `id`
   * order and the first `limit` matches are returned. Ignored without either.
   */
  limit?: number;
  /**
   * Restricts the result to nodes with at least one active binding to one of
   * these agent ids — the SQL-pushed form of an observer token's `agent_ids`
   * filter. Applied as a WHERE condition alongside `name`/`capability`/`status`,
   * *before* the cursor/limit page is computed, so:
   *   - a hidden node's id is never selected into the page, let alone into
   *     `nextCursor` — an observer can't learn a hidden node's id or presence
   *     by watching the cursor advance past it;
   *   - the page-then-filter ordering can't shrink a page's visible count
   *     below `limit` while still reporting more rows exist, and can't stop
   *     paging while an authorized row beyond the current page is unvisited —
   *     the authorization predicate is part of what "the next row" means.
   * An empty array (as opposed to undefined) is a real, deliberate filter
   * that authorizes nothing.
   */
  observerAgentIds?: string[];
}

export interface ListNodesHistoryPage {
  nodes: ReturnType<typeof publicNode>[];
  nextCursor: string | null;
}

/**
 * Pushes a capability match (string or `{ name }` shape) into a SQL EXISTS
 * clause. `cap.value` is only a valid `json_extract` target when the array
 * element is itself a JSON object; a legacy/primitive string element (the
 * common shape) is not valid JSON on its own (e.g. `read` vs `"read"`), and
 * `json_extract` raises `malformed JSON` if evaluated against it. Gate the
 * object-shape branch behind `json_valid` so `AND` short-circuits before
 * `json_extract` ever sees a bare string, leaving the string-equality branch
 * to match primitive capabilities exactly as before.
 */
function capabilityMatchCondition(db: object, capability: string) {
  // jsonb_array_elements refuses a scalar; json_each yields it as one row.
  const list = sqlx.dialectOf(db) === 'pg'
    ? sql`CASE WHEN jsonb_typeof(${nodes.capabilities}) = 'array' THEN ${nodes.capabilities} ELSE jsonb_build_array(${nodes.capabilities}) END`
    : sql`CASE WHEN ${sqlx.jsonValid(db, nodes.capabilities)} THEN ${nodes.capabilities} ELSE '[]' END`;
  return sql`EXISTS (SELECT 1 FROM ${sqlx.jsonEach(db, list, { alias: ' AS cap', elements: 'text' })}
    WHERE cap.value = ${capability}
       OR (${sqlx.jsonValid(db, sql.raw('cap.value'))} AND ${sqlx.jsonGet(db, sql.raw('cap.value'), '$.name')} = ${capability}))`;
}

/**
 * Pushes an observer token's `agent_ids` filter into a SQL EXISTS clause: a
 * node is visible only if it has at least one *active* binding to one of the
 * authorized agent ids. `agentIds: []` (filter present but empty) matches no
 * node, mirroring `observerAllowsAgent`'s fail-closed behavior for an empty
 * allow-list rather than falling open.
 */
function observerNodeVisibilityCondition(db: object, agentIds: string[]) {
  if (agentIds.length === 0) return sqlx.bool(db, false);
  return sql`EXISTS (
    SELECT 1 FROM ${agentNodeBindings} AS b
    JOIN ${sqlx.jsonEach(db, JSON.stringify(agentIds), { alias: ' AS allowed', elements: 'text' })}
      ON allowed.value = b.agent_id
    WHERE b.node_id = ${nodes.id}
      AND b.status = 'active'
  )`;
}

/**
 * Active-agent counts for a page of nodes, scoped to an observer's
 * authorized agent ids, in one query — not one `listNodeAgents` query per
 * node. Used to override each visible node's `active_agents` with the count
 * the observer is actually authorized to see (mirrors the prior per-node
 * `filterNodeAgentsForObserver(...).length` behavior).
 */
async function visibleActiveAgentCounts(
  db: Db,
  workspaceId: string,
  nodeIds: string[],
  agentIds: string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (nodeIds.length === 0 || agentIds.length === 0) return counts;
  // Both `nodeIds` and `agentIds` are bound as single JSON-array parameters
  // (via `json_each`) rather than expanded through `inArray`/`IN (...)`,
  // which would otherwise emit one bind parameter per id. A history page or
  // a high-cardinality legacy (unpaginated) observer request can carry
  // hundreds of node ids, and D1 caps a statement at 100 bound parameters —
  // two JSON binds keep this query's parameter count constant regardless of
  // how many nodes or agents are being counted.
  const rows = await db
    .select({ nodeId: agentNodeBindings.nodeId, count: sql<number>`count(*)` })
    .from(agentNodeBindings)
    .where(and(
      eq(agentNodeBindings.workspaceId, workspaceId),
      eq(agentNodeBindings.status, 'active'),
      sqlx.inJsonArray(db, agentNodeBindings.nodeId, nodeIds),
      sqlx.inJsonArray(db, agentNodeBindings.agentId, agentIds),
    ))
    .groupBy(agentNodeBindings.nodeId);
  for (const row of rows) counts.set(row.nodeId, Number(row.count));
  return counts;
}

/**
 * Margin for an online node's durable checkpoint to land after it is due. The
 * hosted authority sheds a checkpoint whose write is refused under database
 * pressure and does not retry it: the next heartbeat (at most 30 s later) is
 * the next attempt, and each attempt holds the owner's 5 s D1 deadline first.
 * Overload episodes run for minutes, so this covers a three-minute run of shed
 * or timed-out checkpoints (six attempts at the 30 s cadence), the 30 s wait
 * for the attempt that lands and its 5 s deadline, and 25 s of clock skew
 * between the owner and this reader. A node shed for longer than that drops
 * out of `status=online` until a checkpoint lands, while the authority may
 * still report it online.
 */
const NODE_CHECKPOINT_LANDING_SLACK_MS = 240_000;

/**
 * How recent a node row's checkpoint must be for a liveness authority to be
 * able to report the node online. An authority reports online only from a
 * receipt within the lease (`NODE_LIVENESS_TTL_MS`), and it checkpoints a node
 * whose receipts keep arriving at least every
 * `NODE_LIVENESS_CHECKPOINT_INTERVAL_MS`, anchored at a receipt time no later
 * than the stamp. So an online node's row holds a `last_heartbeat_at` no older
 * than interval + lease, plus landing slack. Rows outside it are left unprobed
 * for `status=online`. The stored `status` is not part of the bound: it is a
 * projection the authority overrides.
 */
export const NODE_ONLINE_CANDIDATE_RECENCY_MS =
  NODE_LIVENESS_TTL_MS + NODE_LIVENESS_CHECKPOINT_INTERVAL_MS + NODE_CHECKPOINT_LANDING_SLACK_MS;

/** SQL upper bound on the rows an authority can report online. */
function onlineCandidateCondition(now: Date) {
  return gte(nodes.lastHeartbeatAt, new Date(now.getTime() - NODE_ONLINE_CANDIDATE_RECENCY_MS));
}

/** {@link onlineCandidateCondition} over a fetched row. */
export function isOnlineCandidate(row: Pick<NodeRow, 'lastHeartbeatAt'>, now: number): boolean {
  return row.lastHeartbeatAt !== null && row.lastHeartbeatAt.getTime() >= now - NODE_ONLINE_CANDIDATE_RECENCY_MS;
}

/** Liveness predicate mirroring {@link isNodeLive}, pushed into SQL. */
function livenessCondition(status: 'online' | 'offline', now: Date) {
  const staleBefore = new Date(now.getTime() - NODE_LIVENESS_TTL_MS);
  const live = and(
    eq(nodes.status, 'online'),
    isNotNull(nodes.lastHeartbeatAt),
    lte(nodes.lastHeartbeatAt, now),
    gte(nodes.lastHeartbeatAt, staleBefore),
  )!;
  return status === 'online' ? live : or(
    ne(nodes.status, 'online'),
    isNull(nodes.lastHeartbeatAt),
    lt(nodes.lastHeartbeatAt, staleBefore),
    // A heartbeat clock skewed into the future never counts as live either.
    gt(nodes.lastHeartbeatAt, now),
  )!;
}

export async function listNodes(
  db: Db,
  workspaceId: string,
  filters: ListNodesFilters = {},
): Promise<ListNodesHistoryPage> {
  const now = new Date();
  const conditions = [eq(nodes.workspaceId, workspaceId)];
  if (filters.name) conditions.push(eq(nodes.name, filters.name));
  if (filters.capability) conditions.push(capabilityMatchCondition(db, filters.capability));
  if (filters.status && !nodeLivenessAuthority(db)) conditions.push(livenessCondition(filters.status, now));
  else if (filters.status === 'online') conditions.push(onlineCandidateCondition(now));
  // Observer authorization is a WHERE condition, evaluated in the same query
  // as every other filter and therefore before pagination/cursor computation
  // below — a hidden node is excluded from row selection entirely, so it can
  // never land in `nextCursor`, and cursor advancement always tracks "the
  // next authorized row" rather than "the next row, authorized or not".
  if (filters.observerAgentIds) conditions.push(observerNodeVisibilityCondition(db, filters.observerAgentIds));

  if (!filters.history) {
    // Legacy/default shape: a bare array, matching every caller that predates
    // the history/status selector. `name`/`capability`/`status` are still
    // evaluated in SQL instead of after a full-table fetch. A `status`
    // selection honors `limit` over rows in `id` order.
    const limit = filters.status && filters.limit !== undefined ? Math.max(1, filters.limit) : undefined;
    // Without an authority the SQL predicate is the whole selection, so the
    // limit goes into SQL too; under one, probing stops at `limit` matches.
    const query = db.select().from(nodes).where(and(...conditions));
    const rows = !filters.status ? await query
      : limit !== undefined && !nodeLivenessAuthority(db) ? await query.orderBy(asc(nodes.id)).limit(limit)
      : await query.orderBy(asc(nodes.id));
    const page = await publicNodes(db, rows, now.getTime(), filters.status, limit);
    if (!filters.observerAgentIds) return { nodes: page, nextCursor: null };
    const counts = await visibleActiveAgentCounts(db, workspaceId, page.map((node) => node.id), filters.observerAgentIds);
    return {
      nodes: page.map((node) => ({ ...node, active_agents: counts.get(node.id) ?? 0 })),
      nextCursor: null,
    };
  }

  if (filters.cursor) conditions.push(gt(nodes.id, filters.cursor));
  const limit = Math.min(
    Math.max(1, filters.limit ?? NODE_LIST_HISTORY_DEFAULT_LIMIT),
    NODE_LIST_HISTORY_MAX_LIMIT,
  );
  const rows = await db
    .select()
    .from(nodes)
    .where(and(...conditions))
    .orderBy(asc(nodes.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? page[page.length - 1].id : null;
  const publicPage = await publicNodes(db, page, now.getTime(), filters.status);
  if (!filters.observerAgentIds) return { nodes: publicPage, nextCursor };
  const counts = await visibleActiveAgentCounts(db, workspaceId, page.map((row) => row.id), filters.observerAgentIds);
  return {
    nodes: publicPage.map((node) => ({ ...node, active_agents: counts.get(node.id) ?? 0 })),
    nextCursor,
  };
}

export async function getPublicNode(db: Db, workspaceId: string, name: string) {
  const node = await getNodeByName(db, workspaceId, name);
  return node ? (await publicNodes(db, [node], Date.now()))[0] : null;
}

/** The node's persisted `status` column, or undefined when the node is gone. */
async function readNodeStatus(db: Db, workspaceId: string, nodeId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ status: nodes.status })
    .from(nodes)
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));
  return row?.status;
}

async function readHeartbeatDrainState(
  db: Db,
  workspaceId: string,
  nodeId: string,
  providerName: string,
) {
  const [row] = await db
    .select({
      status: nodes.status,
      role: nodes.role,
      handlersLive: nodes.handlersLive,
      maxAgents: nodes.maxAgents,
      activeAgents: nodes.activeAgents,
      reservedAgents: nodes.reservedAgents,
      lastHeartbeatAt: nodes.lastHeartbeatAt,
      providerId: nodeProviders.id,
      providerStatus: nodeProviders.status,
      providerHandlersLive: nodeProviders.handlersLive,
      providerLastHeartbeatAt: nodeProviders.lastHeartbeatAt,
      // The row's binding, for hosts that do not track per-socket bindings.
      deviceTokenHash: nodes.deviceTokenHash,
      boundDeviceId: agentDeviceTokens.id,
      boundDeviceExpiresAt: agentDeviceTokens.expiresAt,
    })
    .from(nodes)
    .leftJoin(nodeProviders, and(
      eq(nodeProviders.workspaceId, nodes.workspaceId),
      eq(nodeProviders.nodeId, nodes.id),
      eq(nodeProviders.name, providerName),
    ))
    .leftJoin(agentDeviceTokens, nodeDeviceJoin())
    .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.id, nodeId)));
  if (!row) return { node: undefined, provider: undefined, rowBindingDead: false };
  const {
    providerId, providerStatus, providerHandlersLive, providerLastHeartbeatAt,
    deviceTokenHash, boundDeviceId, boundDeviceExpiresAt, ...node
  } = row;
  const rowBindingDead = deviceTokenHash !== null && (boundDeviceId === null
    || (boundDeviceExpiresAt !== null && boundDeviceExpiresAt.getTime() <= Date.now()));
  return {
    rowBindingDead,
    node,
    provider: providerId === null ? undefined : {
      status: providerStatus!,
      handlersLive: providerHandlersLive!,
      lastHeartbeatAt: providerLastHeartbeatAt,
    },
  };
}

/**
 * A steady heartbeat only refreshes liveness metadata; draining every such
 * frame turns node cadence into a workspace-wide pending-invocation scan. A
 * drain is needed only when the heartbeat makes queued work dispatchable.
 */
function shouldDrainAfterHeartbeat(
  prior: Awaited<ReturnType<typeof readHeartbeatDrainState>>,
  current: ReturnType<typeof publicNode> | null,
  message: FleetNodeHeartbeatMessage,
): boolean {
  if (!current?.live) return false;
  if (!prior.node || !isNodeLive(prior.node)) return true;
  if (!prior.node.handlersLive && current.handlers_live) return true;

  // A provider can become dispatchable while another provider kept the node's
  // aggregate handlers_live flag true, so preserve the provider transition too.
  if (
    message.handlers_live
    && (!prior.provider || !isProviderLive(prior.provider) || !prior.provider.handlersLive)
  ) {
    return true;
  }

  const currentHasCapacity = current.max_agents === 0
    || current.active_agents + prior.node.reservedAgents < current.max_agents;
  return !nodeHasCapacity(prior.node) && currentHasCapacity;
}

/**
 * Emit a durable `node.status.online` only on a real offline -> online
 * transition: the node was not `online` before the register/heartbeat and the
 * resulting descriptor reports online. A steady heartbeat (already online) or a
 * register that leaves the node offline (no live provider) emits nothing.
 */
async function emitNodeOnlineTransition(
  deps: InvocationCompletionDeps | undefined,
  workspaceId: string,
  priorStatus: string | undefined,
  node: { id: string; name: string; status: string } | null,
): Promise<void> {
  if (!deps || !node || priorStatus === 'online' || node.status !== 'online') return;
  await emitNodeStatusEffects(deps, workspaceId, {
    status: 'online',
    nodeId: node.id,
    nodeName: node.name,
  });
}

function sendControl(socket: NodeSocketLike | undefined, payload: Record<string, unknown>): boolean {
  if (!socket) return false;
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    // The close handler will clean up the socket.
    return false;
  }
}

/** Validate and serialize an authenticated node frame, replying only after its effects. */
/**
 * A node socket authenticates once, at upgrade. A workspace deleted (or past
 * its deadline) afterwards keeps that socket, and a large workspace is drained
 * in steps with its nodes last, so frames that create identity must re-check:
 * otherwise a connected node registers agents into a workspace being deleted.
 */
/** Control frames still admitted after the workspace expires (see the gate below). */
/** Frames that only settle work already dispatched to the socket; a superseded socket may still finish those. */
const IN_FLIGHT_SETTLING_FRAMES: ReadonlySet<string> = new Set(['action.accept', 'action.result', 'delivery.ack', 'delivery.accepted']);

const SETTLING_CONTROL_FRAMES: ReadonlySet<string> = new Set([
  'action.accept',
  'action.result',
  'delivery.ack',
  'delivery.accepted',
  'node.deregister',
  'agent.deregister',
]);

async function assertWorkspaceUnexpired(
  db: EngineDb,
  workspaceId: string,
  deadline: WorkspaceDeadlineHolder | undefined,
  useHeld: boolean,
): Promise<void> {
  let held = useHeld ? deadline?.get() : undefined;
  if (!held) {
    const [row] = await db
      .select({ expiresAt: workspaces.expiresAt })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);
    if (!row) throw codedError(WORKSPACE_EXPIRED_MESSAGE, WORKSPACE_EXPIRED_CODE, 401);
    held = { expiresAt: row.expiresAt };
    deadline?.set(row.expiresAt);
  }
  if (isWorkspaceExpired(held)) {
    throw codedError(WORKSPACE_EXPIRED_MESSAGE, WORKSPACE_EXPIRED_CODE, 401);
  }
}

/**
 * Tell senders `delivery.replied` for rows whose pending reply link a node's
 * `delivery.accepted` / `delivery.ack` applied. Best-effort after commit.
 */
async function notifyNodeRepliesApplied(
  args: HandleNodeControlMessageArgs,
  repliedIds: readonly string[] | undefined,
): Promise<void> {
  if (!repliedIds || repliedIds.length === 0 || !args.completionDeps) return;
  await notifySenderDeliveryReceipts(
    { db: args.db, engine: args.completionDeps },
    args.workspaceId,
    repliedIds,
    'replied',
  ).catch((err: unknown) => {
    console.warn('[node.control] sender delivery.replied notify failed', {
      workspaceId: args.workspaceId,
      nodeId: args.nodeId,
      message: err instanceof Error ? err.message : String(err),
    });
  });
}

export async function handleNodeControlMessage(args: HandleNodeControlMessageArgs) {
  let message: FleetBrokerToRelaycastMessage;
  try {
    message = parseFleetBrokerToRelaycastMessage(JSON.parse(args.raw));
  } catch (err) {
    sendControl(args.socket, {
      v: 1,
      id: generateId(),
      type: 'error',
      ok: false,
      code: 'invalid_message',
      message: err instanceof Error ? err.message : 'Invalid node control message',
    });
    return;
  }

  // A provider binds its name to the connection at node.register; later frames
  // (heartbeat, deregister, agent.register, results) resolve it from the
  // connection. Absent a bound provider (or when driven without a registry
  // connection), fall back to the synthetic `default` provider.
  //
  // Resolve this at frame ARRIVAL, before entering the per-node queue: if the
  // socket closes while this frame is queued, `onNodeConnectionClose` clears the
  // connection's provider binding synchronously, and a lookup inside the callback
  // would then fall back to `default` and act on the wrong provider.
  const boundProviderName = args.connectionId
    ? (args.registry.providerNameForConnection?.(args.connectionId) ?? args.supersededProviderName)
    : undefined;
  // The connection's registered identity is authoritative — a provider can't act
  // on another provider by putting a different name in the frame. The frame's
  // provider is only a hint for unbound/back-compat traffic.
  const frameProviderName = boundProviderName
    ?? ('provider' in message && message.provider ? message.provider.name : undefined)
    ?? DEFAULT_PROVIDER_NAME;

  const cumulativeSubject = message.type === 'delivery.ack' && message.delivery_id === undefined
    ? cumulativeFrameSubject(args, frameProviderName, message.agent)
    : undefined;

  // Deferred socket teardowns and pending delivery replays scheduled during
  // `agent.recover`. Running teardown AFTER `serializeNodeOp` releases avoids a
  // self-deadlock when an unbound socket on an agent's direct node recovers
  // that agent while a registered device-bound socket is still open on the same
  // node (its close handler also takes `serializeNodeOp` for the same nodeId).
  // Replaying pending deliveries AFTER teardown ensures revoked device sockets
  // never receive private messages before closing.
  let postLockDeviceDisconnect: { nodeId: string; revokedDevices: string[] } | null = null;
  let postLockPendingDelivery: { providerName: string; agentIds: string[] } | null = null;
  // Serialize all control operations for a node so a concurrent register and
  // teardown (or two providers attaching at once) can't race the duplicate
  // check, the provider-row upsert, or the aggregate recompute.
  await serializeNodeOp(args.workspaceId, args.nodeId, async () => {
  try {
    // Decided under the node lock: a frame queued on a socket that a
    // reconnect's `node.register` has since superseded would act on the live
    // socket's provider (its own binding is gone, and the fallback is the
    // same `default`). Only frames that settle work already in flight pass.
    if (
      args.connectionId
      && !IN_FLIGHT_SETTLING_FRAMES.has(message.type)
      && (args.connectionSuperseded?.() || args.registry.isConnectionSuperseded?.(args.connectionId))
    ) {
      sendControl(args.socket, {
        v: 1,
        id: requestId(message),
        type: 'error',
        ok: false,
        code: 'connection_superseded',
        message: 'A newer socket registered this provider; this socket is closed',
      });
      return;
    }
    // A socket outlives its workspace's deletion, and every other frame writes
    // durable state (a heartbeat can insert provider and action rows). Only
    // frames that settle work already in flight or tear identity down pass.
    // A heartbeat may use the host's held deadline (see WorkspaceDeadlineHolder);
    // frames that create identity always read it.
    if (!SETTLING_CONTROL_FRAMES.has(message.type)) {
      await assertWorkspaceUnexpired(
        args.db,
        args.workspaceId,
        args.workspaceDeadline,
        message.type === 'node.heartbeat',
      );
    }
    switch (message.type) {
      case 'node.register': {
        // A socket opened with a device-bound node token registers only while
        // that device token is live (fresh read: register is rare).
        // Untracked host (`undefined`) falls back to the node row's binding
        // with a fresh read; tracked unbound (`null`) stays exempt.
        if (args.connectionDeviceTokenHash === undefined
          ? await nodeBindingDead(args.db, args.workspaceId, args.nodeId)
          : args.connectionDeviceTokenHash !== null && !await deviceTokenLive(args.db, args.connectionDeviceTokenHash)) {
          closeSocket(args.socket, 'device token revoked');
          throw codedError('Node token is no longer valid', 'node_token_invalid', 401);
        }
        const provider = resolveProviderIdentity(message, args.nodeId, args.connectionId);
        if (args.connectionId && args.registry.providerAttachConflict) {
          const conflict = args.registry.providerAttachConflict(
            args.workspaceId,
            args.nodeId,
            provider.name,
            provider.instance_id,
            args.connectionId,
          );
          if (conflict) {
            throw codedError(conflict.message, conflict.code, 409);
          }
        }
        const priorStatus = await readNodeStatus(args.db, args.workspaceId, args.nodeId);
        const registered = await registerNode(args.db, args.workspaceId, args.nodeId, message, provider);
        const readinessSupported = supportsProviderDeliveryReadiness(args.registry);
        const acceptance = registered.acceptance.map((capability) => (
          capability.name === FLEET_REPLY_INTENT_CAPABILITY && !args.registry.setProviderReplyIntent
            ? { ...capability, accepted: false, reason: 'reply_intent_unsupported' }
            : capability.name === FLEET_DELIVERY_CURSOR_CAPABILITY && !readinessSupported
            ? { ...capability, accepted: false, reason: 'delivery_readiness_unsupported' }
            : capability
        ));
        const cursorHandshake = acceptance.some(
          (capability) => capability.accepted && capability.name === FLEET_DELIVERY_CURSOR_CAPABILITY,
        );
        if (args.connectionId && args.registry.attachProvider) {
          const acceptedActions = new Set(
            acceptance
              .filter((capability) => capability.accepted && capability.kind === 'action')
              .map((capability) => capability.name),
          );
          const callerAwareActions = message.capabilities
            .filter((capability) => (
              acceptedActions.has(capability.name)
              && capability.metadata?.[FLEET_ACTION_CALLER_METADATA_KEY]
                === FLEET_ACTION_CALLER_METADATA_VERSION
            ))
            .map((capability) => capability.name);
          args.registry.attachProvider(
            args.workspaceId,
            args.nodeId,
            provider.name,
            provider.instance_id,
            args.connectionId,
            callerAwareActions,
          );
        }
        args.registry.setProviderReplyIntent?.(args.workspaceId, args.nodeId, provider.name, args.connectionId,
          acceptance.some(capability => capability.name === FLEET_REPLY_INTENT_CAPABILITY && capability.accepted));
        args.registry.setProviderDeliveryReadiness?.(
          args.workspaceId,
          args.nodeId,
          provider.name,
          args.connectionId,
          cursorHandshake ? 'agent_scoped' : 'immediate',
        );
        sendControl(args.socket, {
          v: 1,
          id: requestId(message),
          type: 'reply',
          ok: true,
          data: {
            ...registered.node,
            provider: registered.provider,
            accepted_capabilities: acceptance,
            // Inbound frames this engine understands beyond the baseline, so a
            // node sends e.g. `delivery.accepted` without parsing versions.
            capabilities: [...NODE_CAPABILITIES],
            // Only claim authenticated provider registration when this adapter
            // actually bound the connection. Echoed client capabilities are not
            // evidence of a server contract; legacy adapters omit the field.
            ...(args.connectionId
              && args.registry.providerNameForConnection?.(args.connectionId) === provider.name
              && args.registry.isProviderAttached?.(args.workspaceId, args.nodeId, provider.name)
              ? { registration_contract: NODE_REGISTRATION_CONTRACT_V1 }
              : {}),
          },
        });
        // The node row is already persisted online, so emit the durable
        // transition before draining: a drainNode rejection must not skip the
        // node.status.online event. Isolated so its own failure can't either.
        await emitNodeOnlineTransition(args.completionDeps, args.workspaceId, priorStatus, registered.node)
          .catch((err) => console.error('[node.status] online event emission failed', err));
        // Node is now marked online: flush any queued action.invoke frames so
        // spawns queued while it was offline can reserve capacity and dispatch.
        // Reconnect makes deferred work dispatchable too; bypass a retry delay
        // that may have been armed only because the prior socket was unavailable.
        await args.registry.drainNode(args.workspaceId, args.nodeId, { includeDeferred: true });
        // The success reply was already sent above; keep the pending flush
        // best-effort so a delivery error cannot trigger a second error reply
        // for the same request id from the outer catch.
        // Cursor-aware providers seed each resumed identity through
        // `agent.register`; replaying here would race every cursor reply. Legacy
        // providers retain immediate reconnect replay, scoped to their socket so
        // one provider cannot flush another provider's mailbox.
        if (!cursorHandshake) {
          await deliverPendingToNode(
            args.db,
            args.registry,
            args.workspaceId,
            args.nodeId,
            { providerName: provider.name },
            args.completionDeps,
          ).catch(() => {});
        }
        return;
      }
      case 'node.heartbeat': {
        // A checkpoint repeats a heartbeat the engine already accepted in this
        // liveness generation: every transition it could reveal was handled
        // when that heartbeat was, so it needs neither the prior state nor a
        // drain. It only renews the durable projection.
        const checkpoint = args.heartbeatCheckpoint;
        const prior = checkpoint ? undefined : await readHeartbeatDrainState(
          args.db,
          args.workspaceId,
          args.nodeId,
          frameProviderName,
        );
        // A socket opened with a device-bound node token outlives no device:
        // once that device token is gone (explicit revocations already closed
        // the socket; this catches expiry), its heartbeat is refused and this
        // socket alone is closed. Checked against the token that opened it,
        // never the row's current binding.
        if (args.connectionDeviceTokenHash === undefined
          // Untracked socket: the row's binding, from the drain read, or (on a
          // checkpoint heartbeat, which skips that read) a per-node cached check.
          // Only a direct node can be device-bound; a broker checkpoint stays read-free.
          ? (prior
            ? prior.rowBindingDead
            : args.heartbeatCheckpoint?.role === 'direct' && await nodeBindingDeadCached(args.db, args.workspaceId, args.nodeId))
          : args.connectionDeviceTokenHash !== null && !await deviceTokenLiveCached(args.db, args.connectionDeviceTokenHash)) {
          closeSocket(args.socket, 'device token revoked');
          throw codedError('Node token is no longer valid', 'node_token_invalid', 401);
        }
        const beat = await heartbeatNode(
          args.db,
          args.workspaceId,
          args.nodeId,
          frameProviderName,
          message,
          checkpoint ? { role: checkpoint.role } : prior!.node ?? null,
        );
        // The node row is already persisted, so emit the durable online
        // transition before draining: a drainNode rejection must not skip the
        // node.status.online event. Isolated so its own failure can't either.
        if (prior) {
          await emitNodeOnlineTransition(args.completionDeps, args.workspaceId, prior.node?.status, beat)
            .catch((err) => console.error('[node.status] online event emission failed', err));
        }
        if (prior && shouldDrainAfterHeartbeat(prior, beat, message)) {
          // A readiness transition invalidates the old backoff condition. Include
          // retry-delayed rows in this one bounded pass so a transition just
          // before retryAfterAt cannot strand work until another reconnect.
          await args.registry.drainNode(args.workspaceId, args.nodeId, { includeDeferred: true });
        }
        // Node liveness alone says nothing about agent presence. Refresh only
        // the active identity actually bound to this authenticated implicit
        // direct node, never an agent named by the client or a broker roster.
        // A closed/unregistered registry connection cannot certify presence.
        if (args.presence && beat?.role === 'direct' && args.nodeId.startsWith('node_direct_') && (
          !args.connectionId
          || args.registry.providerNameForConnection?.(args.connectionId) === frameProviderName
        )) {
          // Renew the durable roster as well as the ephemeral presence port.
          // A single conditional write prevents a released/moved identity from
          // being revived between a binding check and its last_seen update.
          const [agent] = await args.db
            .update(agents)
            .set(agentLivenessRefresh())
            .where(and(
              eq(agents.id, args.nodeId.slice('node_direct_'.length)),
              eq(agents.workspaceId, args.workspaceId),
              eq(agents.locationNodeId, args.nodeId),
              ne(agents.status, RELEASED_AGENT_STATUS),
              eq(agents.providerName, frameProviderName),
              exists(args.db.select({ id: agentNodeBindings.id }).from(agentNodeBindings).where(and(
                eq(agentNodeBindings.workspaceId, args.workspaceId),
                eq(agentNodeBindings.agentId, agents.id),
                eq(agentNodeBindings.nodeId, args.nodeId),
                eq(agentNodeBindings.status, 'active'),
              ))),
            ))
            .returning({ id: agents.id, name: agents.name });
          if (agent) {
            await args.presence.heartbeat(args.workspaceId, agent.id, agent.name);
            if (message.id) {
              sendControl(args.socket, {
                v: 1, id: message.id, type: 'reply', ok: true,
                data: { agent_presence: true, agent_id: agent.id },
              });
            }
          }
        }
        return;
      }
      case 'node.deregister':
        await deregisterProvider(args.db, args.registry, args.workspaceId, args.nodeId, frameProviderName, args.completionDeps);
        return;
      case 'node.spawn': {
        // Handler-context `ctx.spawnAgent`: capacity-direct delegation to this
        // connection's own node capacity executor (the broker provider).
        // Bypasses action dispatch so a `spawn:<harness>` shadow handler cannot
        // re-enter itself. The target is always the connection's node — a node
        // credential cannot direct a spawn at another node.
        const result = await dispatchCapacitySpawn(
          args.db,
          args.workspaceId,
          {
            input: message.input,
            target_node_id: args.nodeId,
          },
          { nodeConnections: args.registry },
        );
        sendControl(args.socket, {
          v: 1,
          id: requestId(message),
          type: 'reply',
          ok: true,
          data: result as Record<string, unknown>,
        });
        return;
      }
      case 'agent.register': {
        // A socket opened with a device-bound node token never creates an
        // agent: its token would outlive the device that asked for it.
        if (args.connectionDeviceTokenHash
          || (args.connectionDeviceTokenHash === undefined && await nodeIsDeviceBound(args.db, args.workspaceId, args.nodeId))) {
          throw codedError('A device token cannot manage agent credentials', 'device_token_forbidden', 403);
        }
        const registered = await registerAgentViaNode(
          args.db,
          args.workspaceId,
          args.nodeId,
          frameProviderName,
          message,
          {
            deliveryCursorSupported: supportsProviderDeliveryReadiness(args.registry),
            admitRegistration: args.admitRegistration,
          },
        );
        // The relay broker's node_control client awaits a `reply` frame keyed by
        // the request id (it matches `pending_agent_registrations` by `reply.id`
        // and parses `data` as {agent_id, token, name} with deny_unknown_fields).
        // A bare `agent.registered` frame leaves the token-authority handshake
        // hanging until the 30s timeout, so spawn never completes. Reply in the
        // shape the shipped broker consumes. Cursor-aware brokers advertise a
        // node capability and receive the authoritative cumulative cursor before
        // the pending-delivery drain below; legacy strict parsers receive the
        // original three-field shape.
        const replySent = sendControl(args.socket, {
          v: 1,
          id: requestId(message),
          type: 'reply',
          ok: true,
          data: registered,
        });
        if (!replySent) return;
        args.registry.markProviderAgentsDeliveryReady?.(
          args.workspaceId,
          args.nodeId,
          frameProviderName,
          args.connectionId,
          [registered.agent_id],
        );
        // Only this identity is cursor-ready. A node-wide drain here could send
        // another resumed agent's pending frame before its own reply.
        await deliverPendingToNode(
          args.db,
          args.registry,
          args.workspaceId,
          args.nodeId,
          { providerName: frameProviderName, agentIds: [registered.agent_id] },
          args.completionDeps,
        );
        return;
      }
      case 'agent.recover': {
        let revokedDevices: string[] = [];
        const recovered = await recoverAgentViaNode(
          args.db,
          args.workspaceId,
          args.nodeId,
          frameProviderName,
          message,
          {
            deliveryCursorSupported: supportsProviderDeliveryReadiness(args.registry),
            connectionDeviceTokenHash: args.connectionDeviceTokenHash,
            connectionNodeTokenHash: args.connectionNodeTokenHash,
            onRevokedDeviceTokens: (hashes) => { revokedDevices = hashes; },
          },
        );
        // Recovery deletes all device tokens of the recovered agent: close any
        // open sockets on its direct node bound to those invalidated devices
        // once this node's `serializeNodeOp` lock has been released.
        postLockDeviceDisconnect = {
          nodeId: directNodeIdForAgent(recovered.agent_id),
          revokedDevices,
        };
        // Inventory only clears a hold for an agent it newly routes. A
        // presence-only disconnect leaves the binding active, so the next
        // sync would keep the hold. Recovery is the node putting that agent
        // back, and node liveness should count them without an HTTP heartbeat.
        await args.presence?.clearExplicitDisconnect?.(args.workspaceId, recovered.agent_id);
        const replySent = sendControl(args.socket, {
          v: 1,
          id: requestId(message),
          type: 'reply',
          ok: true,
          data: recovered,
        });
        if (!replySent) return;
        args.registry.markProviderAgentsDeliveryReady?.(
          args.workspaceId,
          args.nodeId,
          frameProviderName,
          args.connectionId,
          [recovered.agent_id],
        );
        postLockPendingDelivery = {
          providerName: frameProviderName,
          agentIds: [recovered.agent_id],
        };
        return;
      }
      case 'agent.deregister':
        await deregisterAgentViaNode(args.db, args.workspaceId, args.nodeId, message, args.completionDeps);
        // A caller deleting an owned identity must know the live binding is gone
        // before invoking release. Older fire-and-forget callers omit the id.
        if (message.id) {
          sendControl(args.socket, { v: 1, id: message.id, type: 'reply', ok: true, data: { deregistered: true } });
        }
        return;
      case 'inventory.sync': {
        const result = await reconcileInventory(
          args.db,
          args.registry,
          args.workspaceId,
          args.nodeId,
          frameProviderName,
          message.agents,
          args.completionDeps,
        );
        // An agent the node had dropped and is routing again is a new hosting
        // episode. Clear a presence-only disconnect so node liveness can count
        // them without an HTTP heartbeat. An agent the snapshot already
        // routed keeps the hold: still being listed is not recovery.
        if (args.presence?.clearExplicitDisconnect && result.newlyRoutedAgentIds.length > 0) {
          await Promise.all(result.newlyRoutedAgentIds.map((agentId) =>
            args.presence!.clearExplicitDisconnect!(args.workspaceId, agentId)));
        }
        const replySent = sendControl(args.socket, {
          v: 1,
          id: requestId(message),
          type: 'reply',
          ok: true,
          data: result.reply,
        });
        if (!replySent) return;
        args.registry.markProviderAgentsDeliveryReady?.(
          args.workspaceId,
          args.nodeId,
          frameProviderName,
          args.connectionId,
          result.reconciledAgentIds,
        );
        // Inventory represents sessions that survived a transport reconnect and
        // therefore retain their in-memory cursors. Restarted sessions not in
        // the inventory stay excluded either way — they become ready
        // individually through `agent.register`.
        //
        // A cursor-negotiated connection receives NO replay at `node.register`
        // (each identity is seeded by its own cursor-bearing reply), so this
        // certification is the whole node's only reconnect-replay trigger and
        // must cover every certified identity. Scoping it to a readiness/routing
        // TRANSITION instead stranded a reconnecting node's entire outage
        // backlog whenever the socket owner already reported those identities as
        // delivery-ready — an out-of-process owner whose ready-set is keyed per
        // node+provider rather than per connection. The diff came back empty,
        // the drain ran with an empty scope, and rows queued during the outage
        // sat unsent until their mailbox TTL.
        //
        // A legacy immediate-delivery connection already had the whole node
        // flushed to it at `node.register` and gates nothing afterwards, so only
        // identities this sync newly routed here still need a push; re-sending
        // the rest would duplicate that flush.
        //
        // Either way replay stays bounded, ordered oldest-first, gated per
        // identity on delivery readiness inside the drain, and deduped by the
        // cumulative delivery cursor, so an identity that is already drained and
        // acked re-sends nothing.
        // The mode is the CONNECTION's, recovered from the registry that
        // `node.register` configured it on — not re-derived from roster state
        // that a heartbeat can rewrite between registration and certification.
        const cursorGated = await connectionNegotiatedDeliveryCursor(
          args.db,
          args.registry,
          args.workspaceId,
          args.nodeId,
          frameProviderName,
          args.connectionId,
        );
        await deliverPendingToNode(
          args.db,
          args.registry,
          args.workspaceId,
          args.nodeId,
          {
            providerName: frameProviderName,
            agentIds: cursorGated ? result.reconciledAgentIds : result.newlyRoutedAgentIds,
          },
          args.completionDeps,
        );
        return;
      }
      case 'action.accept': {
        const accepted = await acceptTaskInvocation(args.db, args.workspaceId, args.nodeId, frameProviderName, message);
        sendControl(args.socket, { v: 1, id: message.id, type: 'reply', ok: true, data: accepted });
        return;
      }
      case 'action.result': {
        const task = await completeTaskInvocation(args.db, args.workspaceId, args.nodeId, frameProviderName, message);
        if (task) {
          // The state CAS has committed before this reply. A lost reply is
          // reconciled by replaying the same fenced result or acceptance.
          sendControl(args.socket, { v: 1, id: message.id, type: 'reply', ok: true, data: task.receipt });
          if (task.completed && args.completionDeps) {
            const row = task.completed;
            await emitInvocationCompletionEffects(args.completionDeps, args.workspaceId, {
              invocation_id: row.id, action_name: row.actionName, caller_id: row.callerId,
              status: row.status, output: row.output, error: row.error,
            });
          }
          return;
        }
        const completed = await completeNodeInvocation(
          args.db,
          args.registry,
          args.workspaceId,
          args.nodeId,
          frameProviderName,
          message.invocation_id,
          {
            ...(Object.prototype.hasOwnProperty.call(message, 'output') ? { output: message.output } : {}),
            ...(message.error ? { error: message.error } : {}),
          },
          args.completionDeps,
        );
        if (completed && args.completionDeps) {
          await emitInvocationCompletionEffects(args.completionDeps, args.workspaceId, completed);
        }
        return;
      }
      case 'delivery.accepted': {
        // The receiving software durably holds the rows: the authoritative
        // `delivered`. Senders learn it with `accepted: true`; a send parked on
        // one of these rows (`wait_ms`) is answered. Best-effort after commit.
        const accepted = await acceptDeliveries(
          args.db,
          args.workspaceId,
          args.nodeId,
          frameProviderName,
          message.agent,
          { upToSeq: message.up_to_seq, deliveryId: message.delivery_id },
        );
        if (accepted && accepted.accepted_delivery_ids.length > 0 && args.completionDeps) {
          await notifySenderDeliveryReceipts(
            { db: args.db, engine: args.completionDeps },
            args.workspaceId,
            accepted.accepted_delivery_ids,
            'delivered',
            { accepted: true },
          ).catch((err: unknown) => {
            console.warn('[node.control] sender delivery.delivered (accepted) notify failed', {
              workspaceId: args.workspaceId,
              nodeId: args.nodeId,
              message: err instanceof Error ? err.message : String(err),
            });
          });
        }
        // A reply sent while a row was still queued lands after its `delivered`.
        await notifyNodeRepliesApplied(args, accepted?.replied_delivery_ids);
        return;
      }
      case 'delivery.ack': {
        const subject = cumulativeSubject ? await cumulativeSubject : undefined;
        if (subject?.error !== undefined) throw subject.error;
        // A named row is consumed on its own (`up_to_seq` ignored, cursor
        // untouched); only a bare `up_to_seq` moves the cumulative cursor.
        const result = await Promise.resolve(message.delivery_id !== undefined
          ? ackNodeDelivery(
            args.db,
            args.workspaceId,
            args.nodeId,
            frameProviderName,
            message.agent,
            message.delivery_id,
          )
          : subject?.id ? ackDeliveriesUpToSeq(
            args.db,
            args.workspaceId,
            args.nodeId,
            frameProviderName,
            message.agent,
            message.up_to_seq ?? 0,
            args.connectionId ? () =>
              !args.connectionSuperseded?.()
              && !args.registry.isConnectionSuperseded?.(args.connectionId!)
              && args.registry.providerConnectionId?.(args.workspaceId, args.nodeId, frameProviderName) === args.connectionId
              : undefined,
            subject.id,
          ) : null).catch((failure: unknown) => {
            if (!(failure instanceof CumulativeAckCommittedError)) throw failure;
            return failure;
          });
        const acked = result instanceof CumulativeAckCommittedError ? result.committed : result;
        // The senders of every row this cumulative ack settled learn of it in
        // one batch read. Best-effort: the ack itself has committed.
        if (acked && acked.acked_delivery_ids.length > 0 && args.completionDeps) {
          await notifySenderDeliveryReceipts(
            { db: args.db, engine: args.completionDeps },
            args.workspaceId,
            acked.acked_delivery_ids,
            'acked',
          ).catch((err: unknown) => {
            console.warn('[node.control] sender delivery.acked notify failed', {
              workspaceId: args.workspaceId,
              nodeId: args.nodeId,
              message: err instanceof Error ? err.message : String(err),
            });
          });
        }
        // A reply sent while a row was still queued lands after its `acked`.
        await notifyNodeRepliesApplied(args, acked?.replied_delivery_ids);
        // Notification remains best-effort; the database failure is still
        // returned through the existing error frame/log path, not success.
        if (result instanceof CumulativeAckCommittedError) throw result.originalFailure;
        return;
      }
    }
  } catch (err) {
    const error = err as Error & { code?: string };
    const denial = err instanceof AdmissionDeniedError ? err.denial : null;
    const code = denial?.code ?? error.code ?? 'node_control_failed';
    // The rejection reaches the client only as the error frame below. Log it so
    // it is not invisible server-side: a rejected node.register/node.heartbeat
    // (e.g. node_name_conflict, a UNIQUE violation) otherwise leaves a node
    // running half-registered with no signal to operators. Warn, not error —
    // these are client/protocol rejections, not server faults.
    console.warn('[node.control] rejected message', {
      type: message.type,
      code,
      workspaceId: args.workspaceId,
      nodeId: args.nodeId,
      provider: frameProviderName,
      message: error.message,
    });
    // An admission denial carries the host's details, as on the HTTP error;
    // the frame's own fields always win over them.
    sendControl(args.socket, {
      ...(denial?.details ?? {}),
      v: 1,
      id: requestId(message),
      type: 'error',
      ok: false,
      code,
      message: error.message,
    });
  }
  });
  if (postLockDeviceDisconnect !== null) {
    const { nodeId, revokedDevices } = postLockDeviceDisconnect;
    await disconnectDeadNodeDeviceSockets(
      args.db,
      args.registry,
      args.workspaceId,
      nodeId,
      revokedDevices,
    );
  }
  if (postLockPendingDelivery !== null) {
    // Recovery reply was already sent; keep post-teardown replay best-effort so
    // a transient read failure never rejects `handleMessage` unhandled.
    await deliverPendingToNode(
      args.db,
      args.registry,
      args.workspaceId,
      args.nodeId,
      postLockPendingDelivery,
      args.completionDeps,
    ).catch((err: unknown) => {
      console.warn('[node.control] post-recover pending delivery replay failed', {
        workspaceId: args.workspaceId,
        nodeId: args.nodeId,
        provider: postLockPendingDelivery!.providerName,
        message: err instanceof Error ? err.message : String(err),
      });
    });
  }
}

async function publicNodes(db: Db, rows: NodeRow[], now: number, status?: 'online' | 'offline', limit?: number) {
  if (!nodeLivenessAuthority(db)) return rows.map(row => publicNode(row, now));
  // At most eight probes in flight, issued in row order. Once `limit` rows
  // match, no new probe starts; every row before the last one taken has been
  // decided, so the result is exactly the first matches in row order. A `status=offline` row outside the online
  // candidate bound cannot be reported online, so it is offline unprobed.
  const items: Array<ReturnType<typeof publicNode> | undefined> = new Array(rows.length);
  let next = 0;
  let matched = 0;
  const worker = async () => {
    while (next < rows.length && (limit === undefined || matched < limit)) {
      const index = next++;
      const row = rows[index];
      if (status === 'offline' && !isOnlineCandidate(row, now)) {
        items[index] = publicNode(row, now, false, 'offline');
        matched += 1;
        continue;
      }
      const snapshot = await inspectNodeLiveness(db, row.workspaceId, row.id);
      const live = !!snapshot && snapshotOnline(snapshot);
      const item = publicNode(row, now, live, snapshot?.status ?? 'unknown');
      // Readiness is owned by the fresh lease, independently of checkpointed
      // catalog metadata in nodes.handlers_live.
      const receivedAt = Date.now();
      item.handlers_live = live && !!snapshot?.providers.some(p =>
        p.live && p.handlers_live && p.expires_at > receivedAt && p.last_received_at <= receivedAt);
      if (!status || item.status === status) {
        items[index] = item;
        matched += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, rows.length) }, worker));
  const result = items.filter((item): item is ReturnType<typeof publicNode> => item !== undefined);
  return limit === undefined ? result : result.slice(0, limit);
}

async function reusableMachineNode(db: Db, node: NodeRow): Promise<boolean> {
  const authority = await inspectNodeLiveness(db, node.workspaceId, node.id);
  return authority ? authority.status === 'offline' : isReusableForMachineMatch(node);
}

/** Close a node socket from a frame handler (best-effort; the transport's close handler cleans up). */
function closeSocket(socket: NodeSocketLike | undefined, reason: string): void {
  const closable = socket as (NodeSocketLike & { close?: (code?: number, reason?: string) => void }) | undefined;
  try {
    closable?.close?.(1008, reason);
  } catch {
    // already closed
  }
}
