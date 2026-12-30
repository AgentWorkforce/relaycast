import { withReplyIntentPayload } from '../../engine/replyIntent.js';
import type {
  RealtimeBus,
  ConnectionRegistry,
  NodeConnectionRegistry,
  ActionProviderAuthorization,
  NodeDrainOptions,
  EngineEvent,
  UpgradeArgs,
  NodeUpgradeArgs,
  DurableDeliveryFrame,
  DurableDeliveryBatchResult,
} from '../../ports/realtime.js';
import type { PresenceTracker } from '../../ports/presence.js';
import type { ObserverToken } from '../../ports/auth.js';
import { and, eq, exists, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { exclusiveClaimWrite, retryAfterAtMatches } from '../../engine/invocationClaim.js';
import type { EngineDb } from '../../ports/database.js';
import {
  actions,
  actionInvocations,
  agentNodeBindings,
  agents,
  observerTokens,
} from '../../db/tables.js';
import { handleNodeControlMessage, handleProviderDisconnect, IMPLICIT_DIRECT_NODE_ID_PREFIX, markNodeOffline, nodeHoldsTokenHash } from '../../engine/node.js';
import { deviceTokenLive } from '../../engine/agentDevice.js';
import { agentLivenessRefresh, RELEASED_AGENT_STATUS } from '../../engine/agent.js';
import { serializeNodeOp } from '../../engine/nodeLock.js';
import { deliveriesClosing, trackDelivery } from './deliveryDrain.js';
import { sendDurableDeliveryBatch } from '../../engine/deliverySocket.js';
import { DEFAULT_PROVIDER_NAME } from '../../engine/nodeProvider.js';
import { providerAttachDecision } from '../../engine/placement.js';
import { drainNodeInvocations } from '../../engine/action.js';
import { observerAllowsEvent, type ObserverEventMessage } from '../../engine/observerToken.js';
import type { InvocationCompletionDeps } from '../../engine/invocationCompletion.js';
import type { AdmissionHooks } from '../../ports/admission.js';
import { createRegistrationAdmission } from '../../engine/registrationAdmission.js';
import type { FleetRelaycastToBrokerMessage } from '@relaycast/types';
import * as sqlx from '../../db/sqlx.js';

/**
 * Transport-agnostic socket the adapter writes to. The Node entrypoint adapts a
 * `ws` WebSocket to this shape; tests can pass a plain stub. Keeping the adapter
 * off any concrete socket type makes the realtime semantics unit-testable
 * without a network.
 */
export interface EngineSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** Returned by attach helpers; the transport drives these on socket events. */
export interface SocketHandle {
  /** Registry connection epoch, exposed for adapters that own provider binding. */
  connectionId?: string;
  handleMessage(raw: string): Promise<void>;
  handleClose(): Promise<void>;
}

/**
 * One node control connection. A provider binds its name at `node.register`;
 * `lastSeen` bounds how long a still-open-but-silent instance is treated as live
 * for duplicate-vs-reconnect arbitration.
 */
interface NodeConn {
  socket: EngineSocket;
  workspaceId: string;
  nodeId: string;
  /**
   * The device-token binding of the node token that opened this socket
   * (engine/agentDevice.ts); null for an unbound token. Kept per socket: a
   * later mint changes the node row, never what opened this socket.
   */
  deviceTokenHash: string | null;
  providerName?: string;
  instanceId?: string;
  /** Null means legacy/immediate; a set means cursor-gated ready identities. */
  deliveryReadyAgentIds?: Set<string> | null;
  /** Exact actions that negotiated authenticated caller provenance on this socket. */
  callerAwareActions?: ReadonlySet<string>;
  replyIntent?: boolean;
  lastSeen: number;
  /** Accepted `node.register` frames on this socket (each binds the provider). */
  attaches: number;
  /**
   * Set when a reconnect's `node.register` moved this connection's provider
   * to a newer socket. Lives on the object the socket's handle holds, so a
   * frame that reaches the node lock after this connection's close was
   * processed still knows (the registry forgets the connection at close).
   */
  superseded: boolean;
  /** The hash of the node token that opened this socket, when the host passed it. */
  nodeTokenHash?: string;
  /** The opening token is still being re-checked after attach: nothing is sent to this socket yet. */
  tokenPending?: boolean;
  /** Force-disconnected: frames that still arrive on the closing socket are dropped. */
  disconnected?: boolean;
  /** The provider this connection held before a reconnect superseded it; settling frames resolve to it. */
  supersededProviderName?: string;
}

/** See {@link InProcessRealtime.nodeConnectionState}. */
export interface NodeConnectionState {
  readonly providerName?: string;
  readonly instanceId?: string;
  readonly deliveryReadyAgentIds: readonly string[] | null | undefined;
  readonly callerAwareActions: readonly string[];
  readonly replyIntent?: boolean;
  readonly lastSeen: number;
}

interface WorkspaceConn {
  socket: EngineSocket;
  observerToken?: ObserverToken;
  /** Epoch ms of the last DB revalidation of {@link observerToken}. */
  observerCheckedAt?: number;
}

/**
 * How long a cached observer token snapshot is trusted before its live state
 * (revoked / narrowed / expired / deleted) is re-read from the DB on the next
 * publish. Bounds the window in which a revoked dashboard can keep receiving
 * events without forcing a DB read on every fanned-out event.
 */
const OBSERVER_TOKEN_REVALIDATE_MS = 5_000;

interface QueuedNodeMessage {
  key: string;
  message: Extract<FleetRelaycastToBrokerMessage, { type: 'action.invoke' }>;
}

interface ActionCallerSnapshot {
  callerId: string | null;
  callerName: string | null;
}

/**
 * Load the current, still-active observer token row by id, mirroring the
 * active/expiry checks the auth provider applies at connect time. Returns
 * `undefined` when the token has been revoked, has expired, or no longer
 * exists, so callers can fail closed.
 */
export async function loadActiveObserverToken(
  db: EngineDb,
  workspaceId: string,
  tokenId: string,
): Promise<ObserverToken | undefined> {
  const now = new Date();
  const [row] = await db
    .select()
    .from(observerTokens)
    .where(and(
      eq(observerTokens.workspaceId, workspaceId),
      eq(observerTokens.id, tokenId),
      eq(observerTokens.status, 'active'),
      or(isNull(observerTokens.expiresAt), gt(observerTokens.expiresAt, now)),
    ));
  return row;
}

/**
 * Single-process, in-memory implementation of the workspace observer stream and
 * node-control stream. Agent runtime traffic is intentionally node-only:
 * direct agents and broker-hosted agents both connect through `/v1/node/ws`.
 */
export class InProcessRealtime implements RealtimeBus, ConnectionRegistry, NodeConnectionRegistry {
  private readonly workspaceSockets = new Map<string, Set<WorkspaceConn>>();
  /** Every attached node control connection, keyed by its registry connection id. */
  private readonly nodeConnections = new Map<string, NodeConn>();
  /** All connection ids attached to a node (bound to a provider or not yet). */
  private readonly nodeConnIndex = new Map<string, Set<string>>();
  /** Per node, the connection id currently bound to each provider name. */
  private readonly providerIndex = new Map<string, Map<string, string>>();
  /** Connections a reconnect's `node.register` superseded, until their socket's close is processed. */
  private readonly supersededConnections = new Set<string>();
  /** Per-provider queued `action.invoke` frames (`workspace:node::provider`). */
  private readonly nodeQueues = new Map<string, QueuedNodeMessage[]>();
  /** Serializes drains per node so concurrent triggers never overlap. */
  private readonly nodeDrainChains = new Map<string, Promise<void>>();
  private nodeCompletionDeps: InvocationCompletionDeps | undefined;
  private admission: AdmissionHooks | undefined;
  private connectionSeq = 0;

  constructor(private readonly db: EngineDb) {}

  private presence: PresenceTracker | undefined;

  /** Wire the HTTP presence tracker into direct-node heartbeat acknowledgements. */
  setPresenceTracker(presence: PresenceTracker): void {
    this.presence = presence;
  }

  setNodeCompletionDeps(deps: InvocationCompletionDeps): void {
    this.nodeCompletionDeps = deps;
  }

  /** Admit `agent.register` frames through the host's admission hooks. */
  setAdmission(admission: AdmissionHooks | undefined): void {
    this.admission = admission;
  }

  /**
   * Receive every fire-and-forget promise the adapter starts (the early drain
   * after {@link attachNodeSocket}). A host whose sockets are usable only
   * while its call runs (a durable actor) awaits them before returning;
   * unset, they run detached as on the Node server.
   */
  setBackgroundScheduler(schedule: ((promise: Promise<unknown>) => void) | undefined): void {
    this.scheduleBackground = schedule;
  }

  private scheduleBackground: ((promise: Promise<unknown>) => void) | undefined;

  private background(promise: Promise<unknown>): void {
    if (this.scheduleBackground) this.scheduleBackground(promise);
    else void promise;
  }

  private nodeKey(workspaceId: string, nodeId: string): string {
    return `${workspaceId}:${nodeId}`;
  }

  private providerQueueKey(nodeKey: string, providerName: string): string {
    return `${nodeKey}::${providerName}`;
  }

  private providerConnId(nodeKey: string, providerName: string): string | undefined {
    return this.providerIndex.get(nodeKey)?.get(providerName);
  }

  private providerConnection(nodeKey: string, providerName: string): NodeConn | undefined {
    const connId = this.providerConnId(nodeKey, providerName);
    return connId ? this.nodeConnections.get(connId) : undefined;
  }

  private providerSocket(nodeKey: string, providerName: string): EngineSocket | undefined {
    const connId = this.providerConnId(nodeKey, providerName);
    if (connId) return this.nodeConnections.get(connId)?.socket;
    // Reconnect-before-reregister applies only to the synthetic `default`
    // provider (the legacy single-socket broker): its sole live connection is
    // addressable even before it re-registers, so queued frames drain to it. A
    // named provider's queue never drains to an unbound connection whose
    // identity isn't yet established — that could misroute to a different
    // provider that happens to be reconnecting.
    if (providerName !== DEFAULT_PROVIDER_NAME) return undefined;
    const conns = this.nodeConnIndex.get(nodeKey);
    if (conns && conns.size === 1) {
      const [only] = [...conns];
      const conn = this.nodeConnections.get(only);
      if (conn && !conn.providerName && !conn.tokenPending) return conn.socket;
    }
    return undefined;
  }

  /**
   * The provider a node-addressed message targets when none is specified: the
   * `default` provider if attached, otherwise any currently-attached provider.
   * Never returns a name that is not in the index, so node-level sends do not
   * silently target a phantom provider. `undefined` means nothing is attached.
   */
  private defaultProviderName(nodeKey: string): string | undefined {
    const providers = this.providerIndex.get(nodeKey);
    if (!providers || providers.size === 0) return undefined;
    if (providers.has(DEFAULT_PROVIDER_NAME)) return DEFAULT_PROVIDER_NAME;
    return [...providers.keys()][0];
  }

  async publishToWorkspaceStream(args: { workspaceId: string; event: EngineEvent; observerMessage?: ObserverEventMessage }): Promise<void> {
    const set = this.workspaceSockets.get(args.workspaceId);
    if (!set || set.size === 0) return;
    const data = JSON.stringify(args.event);
    const now = Date.now();
    for (const conn of set) {
      // Re-read the observer token's live state periodically so a revoked,
      // narrowed, or expired token stops receiving events without waiting for a
      // reconnect. Without this the snapshot taken at attach time would be
      // authoritative forever.
      if (conn.observerToken && (conn.observerCheckedAt === undefined || now - conn.observerCheckedAt >= OBSERVER_TOKEN_REVALIDATE_MS)) {
        try {
          const fresh = await loadActiveObserverToken(this.db, args.workspaceId, conn.observerToken.id);
          if (!fresh) {
            set.delete(conn);
            try {
              conn.socket.close(1008, 'observer token revoked');
            } catch {
              // already closed
            }
            continue;
          }
          conn.observerToken = fresh;
          conn.observerCheckedAt = now;
        } catch {
          // Transient DB error: keep using the cached snapshot and retry on the
          // next event rather than dropping a legitimate observer.
        }
      }
      if (!observerAllowsEvent(conn.observerToken, args.event, args.observerMessage)) continue;
      try {
        conn.socket.send(data);
      } catch {
        // Socket may have closed between enumeration and send.
      }
    }
  }

  /* ------------------------- ConnectionRegistry ------------------------ */

  async upgrade(_args: UpgradeArgs): Promise<Response> {
    // In Node the WebSocket upgrade is handled at the HTTP-server level by the
    // entrypoint (see entrypoints/node.ts), which calls attachWorkspaceSocket
    // directly. This method exists for interface parity.
    return new Response('WebSocket upgrade is handled by the Node server', { status: 426 });
  }

  /* ---------------------- NodeConnectionRegistry ---------------------- */

  async upgradeNode(_args: NodeUpgradeArgs): Promise<Response> {
    return new Response('WebSocket upgrade is handled by the Node server', { status: 426 });
  }

  async sendToNode(
    workspaceId: string,
    nodeId: string,
    message: FleetRelaycastToBrokerMessage,
  ): Promise<boolean> {
    const nodeKey = this.nodeKey(workspaceId, nodeId);
    const providerName = this.defaultProviderName(nodeKey) ?? DEFAULT_PROVIDER_NAME;
    return this.sendToProvider(workspaceId, nodeId, providerName, message);
  }

  async sendToProvider(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    message: FleetRelaycastToBrokerMessage,
    projection?: { replyRequired?: boolean | null },
  ): Promise<boolean> {
    return this.sendToProviderUnchecked(workspaceId, nodeId, providerName, message, projection);
  }

  sendDurableDeliveryBatchToProvider(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    frames: readonly DurableDeliveryFrame[],
  ): Promise<DurableDeliveryBatchResult> {
    if (deliveriesClosing(this.db)) {
      return Promise.resolve({ sent: [], delivered: [], replied: [], interrupted: true });
    }
    let owner: string | undefined;
    return trackDelivery(this.db, sendDurableDeliveryBatch(this.db, workspaceId, nodeId, providerName, frames, async ({ frame, projection }) => {
      // The ownership query may have yielded while stop() closed the socket.
      // ws.send during the closing handshake can silently discard the frame.
      if (deliveriesClosing(this.db)) return false;
      const current = this.providerConnectionId(workspaceId, nodeId, providerName);
      if (!current || (owner !== undefined && owner !== current)) return false;
      owner = current;
      return this.sendToProviderUnchecked(workspaceId, nodeId, providerName, frame, projection);
    }));
  }

  async sendAuthorizedActionToProvider(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    message: Extract<FleetRelaycastToBrokerMessage, { type: 'action.invoke' }>,
    authorization: ActionProviderAuthorization,
  ): Promise<boolean> {
    if (authorization.kind === 'release-generation-v1') {
      const releaseInput = message.input;
      const inputMatches = !!releaseInput
        && typeof releaseInput === 'object'
        && !Array.isArray(releaseInput)
        && releaseInput.name === authorization.agentName
        && (authorization.expectedTokenHash === undefined
          || releaseInput.expected_token_hash === authorization.expectedTokenHash)
        && (authorization.expectedAgentId === undefined
          || releaseInput.expected_agent_id === authorization.expectedAgentId);
      if (
        message.invocation_id !== authorization.invocationId
        || message.action !== 'release'
        || !inputMatches
      ) {
        return false;
      }
      const [authorized] = await this.db
        .select({
          id: actionInvocations.id,
          callerId: actionInvocations.callerId,
          callerName: actionInvocations.callerName,
        })
        .from(actionInvocations)
        .innerJoin(agents, and(
          eq(agents.workspaceId, workspaceId),
          eq(agents.name, authorization.agentName),
          ...(authorization.expectedTokenHash ? [eq(agents.tokenHash, authorization.expectedTokenHash)] : []),
          ...(authorization.expectedAgentId ? [eq(agents.id, authorization.expectedAgentId)] : []),
          eq(agents.providerName, providerName),
        ))
        .innerJoin(agentNodeBindings, and(
          eq(agentNodeBindings.workspaceId, workspaceId),
          eq(agentNodeBindings.agentId, agents.id),
          eq(agentNodeBindings.nodeId, nodeId),
          eq(agentNodeBindings.status, 'active'),
        ))
        .where(and(
          eq(actionInvocations.workspaceId, workspaceId),
          eq(actionInvocations.id, authorization.invocationId),
          eq(actionInvocations.actionName, 'release'),
          eq(actionInvocations.invocationOrigin, 'builtin'),
          inArray(actionInvocations.status, ['pending', 'dispatched', 'invoked']),
          or(
            and(
              isNull(actionInvocations.dispatchedNodeId),
              eq(actionInvocations.handlerNodeId, nodeId),
            ),
            and(
              eq(actionInvocations.dispatchedNodeId, nodeId),
              eq(actionInvocations.dispatchedProvider, providerName),
            ),
          ),
          ...(authorization.expectedTokenHash !== undefined
            ? [sql`${sqlx.jsonGet(this.db, actionInvocations.input, '$.expected_token_hash')} = ${authorization.expectedTokenHash}`]
            : []),
          ...(authorization.expectedAgentId !== undefined
            ? [sql`${sqlx.jsonGet(this.db, actionInvocations.input, '$.expected_agent_id')} = ${authorization.expectedAgentId}`]
            : []),
        ));
      if (!authorized) {
        await this.db
          .update(actionInvocations)
          .set({
            status: 'failed',
            error: authorization.expectedAgentId
              ? 'agent_identity_mismatch'
              : 'agent_release_generation_conflict',
            completedAt: new Date(),
          })
          .where(and(
            eq(actionInvocations.workspaceId, workspaceId),
            eq(actionInvocations.id, authorization.invocationId),
            inArray(actionInvocations.status, ['pending', 'dispatched', 'invoked']),
          ));
        return false;
      }

      // The authorization query resumes in the same in-process socket owner
      // that performs this synchronous send. With no await in between, a token
      // rotation cannot interleave after acceptance but before the frame is
      // handed to the provider. Remote owners implement this proof inside
      // their own serialized send boundary.
      return this.sendToProviderUnchecked(
        workspaceId,
        nodeId,
        providerName,
        this.actionInvokeWithCaller(workspaceId, nodeId, providerName, message, authorized),
      );
    }

    // V1 carried no dispatch-attempt generation. Reject it explicitly so an
    // engine upgraded ahead of a remote socket owner cannot mistake the old
    // proof contract for generation-safe acceptance during a rolling deploy.
    if (authorization.kind === 'registered-node-action-v1') return false;

    if (authorization.kind === 'registered-node-action-v2') {
      if (
        message.invocation_id !== authorization.invocationId
        || message.action !== authorization.actionName
      ) {
        return false;
      }
      const [accepted] = await this.db
        .update(actionInvocations)
        // Commit an immutable acceptance marker before the synchronous handoff
        // below so a stale dispatcher cannot mistake a later FK-null prune for
        // work that never reached the provider. Keep the public lifecycle state
        // `dispatched` until the provider reports progress or completion.
        .set({ providerAcceptedAttempt: authorization.dispatchAttempt })
        .where(and(
          eq(actionInvocations.workspaceId, workspaceId),
          eq(actionInvocations.id, authorization.invocationId),
          eq(actionInvocations.invocationOrigin, 'registered_action'),
          eq(actionInvocations.actionId, authorization.actionId),
          eq(actionInvocations.actionName, authorization.invocationActionName),
          eq(actionInvocations.dispatchedNodeId, nodeId),
          eq(actionInvocations.dispatchedProvider, providerName),
          eq(actionInvocations.dispatchAttempts, authorization.dispatchAttempt),
          or(
            isNull(actionInvocations.providerAcceptedAttempt),
            sql`${actionInvocations.providerAcceptedAttempt} <> ${authorization.dispatchAttempt}`,
          ),
          eq(actionInvocations.status, 'dispatched'),
          sql`EXISTS (
            SELECT 1 FROM ${actions}
            WHERE ${actions.workspaceId} = ${workspaceId}
              AND ${actions.id} = ${authorization.actionId}
              AND ${actions.name} = ${authorization.actionName}
              AND ${actions.handlerNodeId} = ${nodeId}
              AND COALESCE(${actions.handlerProvider}, ${DEFAULT_PROVIDER_NAME}) = ${providerName}
              AND ${actions.isActive} = ${sqlx.bool(this.db, true)}
          )`,
        ))
        .returning({
          id: actionInvocations.id,
          callerId: actionInvocations.callerId,
          callerName: actionInvocations.callerName,
        });
      if (!accepted) return false;

      // No await occurs after the exact identity update resumes and before the
      // synchronous socket handoff. A prune/replacement must therefore win
      // before authorization or after this frame has already been accepted.
      return this.sendToProviderUnchecked(
        workspaceId,
        nodeId,
        providerName,
        this.actionInvokeWithCaller(workspaceId, nodeId, providerName, message, accepted),
      );
    }

    if (
      message.invocation_id !== authorization.invocationId
      || message.agent_id !== authorization.handlerAgentId
    ) {
      return false;
    }
    // The socket owner commits the exact action generation, delivery route,
    // and accepted attempt in one CAS before handing off the frame. The claim
    // matches the observed status, deadline, and attempt count, so a
    // dispatched timeout retry can win and a second scheduler cannot. Deleting
    // the action immediately after this point may clear action_id via the FK,
    // but cannot make cleanup fail or reroute work that the handler owns.
    const claimStatus = authorization.claimStatus ?? 'pending';
    const observedRetryAfterAt = authorization.observedRetryAfterAt ?? null;
    const observedDispatchAttempts = authorization.observedDispatchAttempts ?? 0;
    const pendingClaim = authorization.pending === true;
    const claimWrite = exclusiveClaimWrite({
      observedStatus: claimStatus,
      observedRetryAfterAt,
      observedDispatchAttempts,
      nextStatus: pendingClaim ? 'pending' : 'dispatched',
      nextRetryAfterAt: authorization.retryAfterAt ?? null,
      incrementAttempts: authorization.recordAttempt,
    });
    const acceptedAttempt = authorization.recordAttempt
      ? sql`COALESCE(${actionInvocations.dispatchAttempts}, 0) + 1`
      : actionInvocations.dispatchAttempts;
    const [accepted] = await this.db
      .update(actionInvocations)
      .set({
        ...(pendingClaim
          ? { status: 'pending' as const, dispatchedAt: null, retryAfterAt: claimWrite.retryAfterAt }
          : {
            status: 'dispatched' as const,
            dispatchedAt: new Date(),
            retryAfterAt: claimWrite.retryAfterAt,
          }),
        handlerNodeId: sql`COALESCE(${actionInvocations.handlerNodeId}, ${nodeId})`,
        dispatchedNodeId: nodeId,
        dispatchedProvider: providerName,
        providerAcceptedAttempt: acceptedAttempt,
        spawnReservedAt: authorization.reservationHeld ? new Date() : null,
        ...(authorization.recordAttempt ? {
          attemptedNodeIds: sqlx.jsonAppend(this.db, sql`COALESCE(${actionInvocations.attemptedNodeIds}, '[]')`, sql`${nodeId}`, 'text'),
          dispatchAttempts: acceptedAttempt,
        } : {}),
      })
      .where(and(
        eq(actionInvocations.workspaceId, workspaceId),
        eq(actionInvocations.id, authorization.invocationId),
        eq(actionInvocations.invocationOrigin, 'registered_action'),
        eq(actionInvocations.actionId, authorization.actionId),
        eq(actionInvocations.actionName, message.action),
        eq(actionInvocations.status, claimStatus),
        retryAfterAtMatches(observedRetryAfterAt),
        eq(actionInvocations.dispatchAttempts, observedDispatchAttempts),
        eq(actionInvocations.handlerAgentId, authorization.handlerAgentId),
        eq(actionInvocations.handlerNodeId, nodeId),
        ...(authorization.expectedNodeLivenessRevision !== undefined
          ? [eq(actionInvocations.nodeLivenessRevision, authorization.expectedNodeLivenessRevision)]
          : []),
        sql`EXISTS (
          SELECT 1 FROM ${actions}
          INNER JOIN ${agents}
            ON ${agents.workspaceId} = ${workspaceId}
           AND ${agents.id} = ${authorization.handlerAgentId}
           AND ${agents.status} = 'active'
           AND ${agents.locationType} = 'via_node'
           AND ${agents.locationNodeId} = ${nodeId}
           AND ${agents.providerName} = ${providerName}
          WHERE ${actions.workspaceId} = ${workspaceId}
            AND ${actions.id} = ${authorization.actionId}
            AND ${actions.name} = ${message.action}
            AND ${actions.handlerAgentId} = ${authorization.handlerAgentId}
            AND ${actions.handlerNodeId} IS NULL
            AND ${actions.isActive} = ${sqlx.bool(this.db, true)}
        )`,
      ))
      .returning({
        id: actionInvocations.id,
        callerId: actionInvocations.callerId,
        callerName: actionInvocations.callerName,
      });
    if (!accepted) return false;

    // No await occurs between the acceptance CAS above resuming and
    // this in-process socket owner accepting the frame. Remote owners
    // implement the same serializable contract inside their own send boundary.
    // `action.invoke` is never rejected by the send itself here (an
    // unreachable provider queues it), so a recorded attempt always has a
    // frame behind it.
    return this.sendToProviderUnchecked(
      workspaceId,
      nodeId,
      providerName,
      this.actionInvokeWithCaller(workspaceId, nodeId, providerName, message, accepted),
    );
  }

  private actionInvokeWithCaller(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    message: Extract<FleetRelaycastToBrokerMessage, { type: 'action.invoke' }>,
    snapshot: ActionCallerSnapshot,
  ): Extract<FleetRelaycastToBrokerMessage, { type: 'action.invoke' }> {
    // Discard fields supplied by earlier layers. Only the snapshot returned by
    // the final authorization statement is allowed to authenticate a caller.
    const { caller_id: _callerId, caller_name: _callerName, ...base } = message;
    const connection = this.providerConnection(this.nodeKey(workspaceId, nodeId), providerName);
    if (!connection?.callerAwareActions?.has(message.action) || !snapshot.callerId) return base;
    return {
      ...base,
      caller_id: snapshot.callerId,
      ...(snapshot.callerName ? { caller_name: snapshot.callerName } : {}),
    };
  }

  private async sendToProviderUnchecked(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    message: FleetRelaycastToBrokerMessage,
    projection?: { replyRequired?: boolean | null },
  ): Promise<boolean> {
    const nodeKey = this.nodeKey(workspaceId, nodeId);
    if (
      message.type === 'deliver'
      && !this.isProviderAgentDeliveryReady(workspaceId, nodeId, providerName, message.agent_id)
    ) {
      return false;
    }
    const socket = this.providerSocket(nodeKey, providerName);
    if (socket) {
      let socketAccepted = false;
      try {
        const conn = this.providerConnection(nodeKey, providerName);
        const projected = message.type === 'deliver' ? { ...message, payload: withReplyIntentPayload(message.payload, projection?.replyRequired, conn?.replyIntent === true) } : message;
        socket.send(JSON.stringify(projected));
        socketAccepted = true;
      } catch {
        this.detachProvider(workspaceId, nodeId, providerName);
        if (message.type !== 'action.invoke') return false;
      }
      if (socketAccepted) {
        return true;
      }
    }

    if (message.type !== 'action.invoke') {
      return false;
    }

    const queueKey = this.providerQueueKey(nodeKey, providerName);
    const queue = this.nodeQueues.get(queueKey) ?? [];
    const dedupKey = `${message.type}:${message.invocation_id}`;
    if (!queue.some((item) => item.key === dedupKey)) {
      queue.push({ key: dedupKey, message });
    }
    while (queue.length > 100) queue.shift();
    this.nodeQueues.set(queueKey, queue);
    return true;
  }

  isNodeConnected(workspaceId: string, nodeId: string): boolean {
    const conns = this.nodeConnIndex.get(this.nodeKey(workspaceId, nodeId));
    return !!conns && conns.size > 0;
  }

  isProviderConnected(workspaceId: string, nodeId: string, providerName: string): boolean {
    return !!this.providerSocket(this.nodeKey(workspaceId, nodeId), providerName);
  }

  isProviderAttached(workspaceId: string, nodeId: string, providerName: string): boolean {
    const connId = this.providerConnId(this.nodeKey(workspaceId, nodeId), providerName);
    return !!connId && this.nodeConnections.has(connId);
  }

  providerNameForConnection(connectionId: string): string | undefined {
    return this.nodeConnections.get(connectionId)?.providerName;
  }

  /** The connection currently bound to a node's provider. */
  providerConnectionId(workspaceId: string, nodeId: string, providerName: string): string | undefined {
    return this.providerConnId(this.nodeKey(workspaceId, nodeId), providerName);
  }

  /** Whether a reconnect's `node.register` moved this connection's provider to a newer socket (its close may still be in flight). */
  isConnectionSuperseded(connectionId: string): boolean {
    return this.supersededConnections.has(connectionId);
  }

  /**
   * The registry's state for one node connection, for a host that persists
   * it across its own restarts (the actor adapter). `deliveryReadyAgentIds`
   * is undefined before `node.register` negotiated a mode, null for
   * immediate readiness, and the ready identities when agent-scoped.
   */
  nodeConnectionState(connectionId: string): NodeConnectionState | undefined {
    const conn = this.nodeConnections.get(connectionId);
    if (!conn) return undefined;
    return {
      providerName: conn.providerName,
      instanceId: conn.instanceId,
      deliveryReadyAgentIds: conn.deliveryReadyAgentIds instanceof Set ? [...conn.deliveryReadyAgentIds] : conn.deliveryReadyAgentIds,
      callerAwareActions: conn.callerAwareActions ? [...conn.callerAwareActions] : [],
      replyIntent: conn.replyIntent === true,
      lastSeen: conn.lastSeen,
    };
  }

  /**
   * Re-apply a state {@link nodeConnectionState} returned to an attached
   * connection: the provider binding and readiness `node.register` made, and
   * the liveness timestamp as it was (a rebuild is not activity).
   */
  restoreNodeConnectionState(connectionId: string, state: NodeConnectionState): void {
    const conn = this.nodeConnections.get(connectionId);
    if (!conn) return;
    const { workspaceId, nodeId } = conn;
    if (state.providerName) {
      this.attachProvider(workspaceId, nodeId, state.providerName, state.instanceId ?? '', connectionId, state.callerAwareActions);
      if (state.deliveryReadyAgentIds !== undefined) {
        this.setProviderDeliveryReadiness(workspaceId, nodeId, state.providerName, connectionId, state.deliveryReadyAgentIds === null ? 'immediate' : 'agent_scoped');
      }
      if (state.deliveryReadyAgentIds) {
        this.markProviderAgentsDeliveryReady(workspaceId, nodeId, state.providerName, connectionId, state.deliveryReadyAgentIds);
      }
    }
    conn.replyIntent = state.replyIntent === true;
    conn.lastSeen = state.lastSeen;
  }

  providerAttachConflict(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    instanceId: string,
    connectionId: string,
  ): { code: string; message: string } | null {
    const nodeKey = this.nodeKey(workspaceId, nodeId);
    const existingConnId = this.providerConnId(nodeKey, providerName);
    if (!existingConnId || existingConnId === connectionId) return null;
    const existing = this.nodeConnections.get(existingConnId);
    if (!existing) return null;
    // Spec §3.1 arbitration lives in the shared `providerAttachDecision` policy so
    // this in-process adapter and out-of-process socket owners (the
    // relaycast-cloud NodeDO) stay in lockstep: a same-instance re-register is a
    // reconnect, a different instance still framing within
    // PROVIDER_ATTACH_LIVENESS_MS is a live duplicate, and otherwise the incumbent
    // is stale and the restart supersedes it.
    const decision = providerAttachDecision({
      existingInstanceId: existing.instanceId,
      existingLastSeen: existing.lastSeen,
      incomingInstanceId: instanceId,
    });
    if (!decision.conflict) return null;
    return {
      code: decision.code,
      message: `Provider "${providerName}" is already connected on this node`,
    };
  }

  attachProvider(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    instanceId: string,
    connectionId: string,
    callerAwareActions: readonly string[] = [],
  ): void {
    const conn = this.nodeConnections.get(connectionId);
    if (!conn) return;
    const nodeKey = this.nodeKey(workspaceId, nodeId);
    let providers = this.providerIndex.get(nodeKey);
    if (!providers) {
      providers = new Map();
      this.providerIndex.set(nodeKey, providers);
    }
    const existingConnId = providers.get(providerName);
    if (existingConnId && existingConnId !== connectionId) {
      const superseded = this.nodeConnections.get(existingConnId);
      this.nodeConnections.delete(existingConnId);
      this.supersededConnections.add(existingConnId);
      const conns = this.nodeConnIndex.get(nodeKey);
      if (conns) {
        conns.delete(existingConnId);
        if (conns.size === 0) this.nodeConnIndex.delete(nodeKey);
      }
      if (superseded) {
        superseded.superseded = true;
        superseded.supersededProviderName = superseded.providerName;
        superseded.providerName = undefined;
        try {
          superseded.socket.close(1000, 'superseded');
        } catch {
          // already closed
        }
      }
    }
    // A re-register on the SAME live connection but with a NEW provider
    // identity (a different provider name, or a different instance id — a
    // restarted provider whose broker-side cursors are gone) must not inherit
    // the previous identity's ready-set. Reset it (back to undefined) so the
    // immediately-following `setProviderDeliveryReadiness('agent_scoped')`
    // starts a fresh empty Set and every identity must re-announce before
    // deliver frames flow — preservation applies only to a same-name,
    // same-instance reconnect.
    const previousProviderName = conn.providerName;
    const providerNameChanged = previousProviderName !== undefined && previousProviderName !== providerName;
    if (providerNameChanged || (conn.instanceId !== undefined && conn.instanceId !== instanceId)) {
      conn.deliveryReadyAgentIds = undefined;
    }
    // A rename would otherwise leave the old name's index entry pointing at
    // this socket forever (close cleanup only removes the current name).
    if (providerNameChanged && providers.get(previousProviderName) === connectionId) {
      providers.delete(previousProviderName);
    }
    conn.providerName = providerName;
    conn.attaches += 1;
    conn.instanceId = instanceId;
    conn.callerAwareActions = new Set(callerAwareActions);
    // Re-register always renegotiates; a new connection never inherits database capabilities.
    conn.replyIntent = false;
    conn.lastSeen = Date.now();
    providers.set(providerName, connectionId);
  }

  setProviderReplyIntent(workspaceId: string, nodeId: string, providerName: string,
    connectionId: string | undefined, enabled: boolean): void {
    if (!connectionId) return;
    const conn = this.providerConnection(this.nodeKey(workspaceId, nodeId), providerName);
    if (conn && this.providerConnectionId(workspaceId, nodeId, providerName) === connectionId
        && conn.providerName === providerName) conn.replyIntent = enabled === true;
  }

  setProviderDeliveryReadiness(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    connectionId: string | undefined,
    mode: 'immediate' | 'agent_scoped',
  ): void {
    const nodeKey = this.nodeKey(workspaceId, nodeId);
    const currentConnectionId = this.providerConnId(nodeKey, providerName);
    if (!currentConnectionId || (connectionId && currentConnectionId !== connectionId)) return;
    const conn = this.nodeConnections.get(currentConnectionId);
    if (!conn || conn.workspaceId !== workspaceId || conn.nodeId !== nodeId || conn.providerName !== providerName) return;
    if (mode === 'immediate') {
      conn.deliveryReadyAgentIds = null;
      return;
    }
    // agent_scoped: a re-register on the SAME live connection by the same
    // provider instance is a reconnect that does not invalidate broker-side
    // cursors, so keep the identities already marked ready — replacing the set
    // here would silently gate every in-flight delivery until each agent is
    // re-announced. A genuinely new connection starts with
    // `deliveryReadyAgentIds` undefined (a fresh NodeConn), so preservation
    // never carries across reconnects; a transition from immediate (null) still
    // resets to an empty set.
    if (!(conn.deliveryReadyAgentIds instanceof Set)) {
      conn.deliveryReadyAgentIds = new Set();
    }
  }

  providerDeliveryReadinessMode(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    connectionId?: string | undefined,
  ): 'immediate' | 'agent_scoped' | undefined {
    const nodeKey = this.nodeKey(workspaceId, nodeId);
    const currentConnectionId = this.providerConnId(nodeKey, providerName);
    if (!currentConnectionId || (connectionId && currentConnectionId !== connectionId)) return undefined;
    const conn = this.nodeConnections.get(currentConnectionId);
    if (!conn || conn.workspaceId !== workspaceId || conn.nodeId !== nodeId || conn.providerName !== providerName) {
      return undefined;
    }
    // `undefined` is "never configured on this connection" (no node.register
    // yet), which is not a negotiated mode; null is immediate, a Set is
    // agent-scoped — the same encoding isProviderAgentDeliveryReady reads.
    if (conn.deliveryReadyAgentIds === undefined) return undefined;
    return conn.deliveryReadyAgentIds === null ? 'immediate' : 'agent_scoped';
  }

  markProviderAgentsDeliveryReady(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    connectionId: string | undefined,
    agentIds: readonly string[],
  ): void {
    const nodeKey = this.nodeKey(workspaceId, nodeId);
    const currentConnectionId = this.providerConnId(nodeKey, providerName);
    if (!currentConnectionId || (connectionId && currentConnectionId !== connectionId)) return;
    const conn = this.nodeConnections.get(currentConnectionId);
    if (!(conn?.deliveryReadyAgentIds instanceof Set)) return;
    for (const agentId of agentIds) conn.deliveryReadyAgentIds.add(agentId);
  }

  isProviderAgentDeliveryReady(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    agentId: string,
  ): boolean {
    const conn = this.providerConnection(this.nodeKey(workspaceId, nodeId), providerName);
    if (!conn || conn.deliveryReadyAgentIds === undefined) return false;
    return conn.deliveryReadyAgentIds === null || conn.deliveryReadyAgentIds.has(agentId);
  }

  detachProvider(workspaceId: string, nodeId: string, providerName: string): void {
    const nodeKey = this.nodeKey(workspaceId, nodeId);
    const providers = this.providerIndex.get(nodeKey);
    const connId = providers?.get(providerName);
    if (providers) {
      providers.delete(providerName);
      if (providers.size === 0) this.providerIndex.delete(nodeKey);
    }
    if (connId) {
      const conn = this.nodeConnections.get(connId);
      if (conn) {
        conn.providerName = undefined;
        conn.deliveryReadyAgentIds = undefined;
        conn.callerAwareActions = undefined;
      }
    }
    this.nodeQueues.delete(this.providerQueueKey(nodeKey, providerName));
  }

  /** The distinct device-token bindings of this node's open sockets (unbound sockets excluded). */
  nodeConnectionDeviceTokenHashes(workspaceId: string, nodeId: string): string[] {
    const hashes = new Set<string>();
    for (const conn of this.nodeConnections.values()) {
      if (conn.workspaceId === workspaceId && conn.nodeId === nodeId && conn.deviceTokenHash) hashes.add(conn.deviceTokenHash);
    }
    return [...hashes];
  }

  /**
   * Close only this node's sockets that were opened with one of these
   * device-token bindings: a revoked device's socket goes, the person's other
   * devices (and unbound sockets) stay.
   */
  async disconnectNodeDeviceSockets(workspaceId: string, nodeId: string, deviceTokenHashes: readonly string[]): Promise<void> {
    const dead = new Set(deviceTokenHashes);
    for (const [connId, conn] of [...this.nodeConnections]) {
      if (conn.workspaceId !== workspaceId || conn.nodeId !== nodeId || !conn.deviceTokenHash || !dead.has(conn.deviceTokenHash)) continue;
      conn.disconnected = true;
      try {
        conn.socket.close(1008, 'device token revoked');
      } catch {
        // already closed
      }
      await this.onNodeConnectionClose(connId);
    }
  }

  async disconnectNode(workspaceId: string, nodeId: string): Promise<void> {
    const nodeKey = this.nodeKey(workspaceId, nodeId);
    const providers = this.providerIndex.get(nodeKey);
    const connIds = new Set<string>(providers ? providers.values() : []);
    // Also close any connections bound to this node that never registered.
    for (const [connId, conn] of this.nodeConnections) {
      if (conn.nodeId === nodeId && conn.workspaceId === workspaceId) connIds.add(connId);
    }
    // Close every socket before the first teardown yields.
    for (const connId of connIds) {
      const conn = this.nodeConnections.get(connId);
      if (!conn) continue;
      conn.disconnected = true;
      try {
        conn.socket.close(1000, 'force-disconnect');
      } catch {
        // already closed
      }
    }
    // The same teardown as a socket that dropped: provider, agents and node go
    // offline, and dispatched work is rescheduled. The socket's own close event
    // then finds the connection gone.
    for (const connId of connIds) await this.onNodeConnectionClose(connId);
  }

  /* --------------------- Node transport attach helpers ----------------- */

  /** Register a live workspace-stream socket; returns handlers the transport drives. */
  attachWorkspaceSocket(workspaceId: string, socket: EngineSocket, observerToken?: ObserverToken): SocketHandle {
    let set = this.workspaceSockets.get(workspaceId);
    if (!set) {
      set = new Set();
      this.workspaceSockets.set(workspaceId, set);
    }
    const conn: WorkspaceConn = {
      socket,
      observerToken,
      // Trust the freshly authenticated snapshot until the first revalidation.
      observerCheckedAt: observerToken ? Date.now() : undefined,
    };
    set.add(conn);
    return {
      handleMessage: async (raw) => this.onWorkspaceMessage(socket, raw),
      handleClose: async () => {
        set!.delete(conn);
      },
    };
  }

  /**
   * Register a live fleet node control socket; returns handlers the transport drives.
   *
   * `options.connectionId` names the connection instead of the next
   * `nconn_N`: a host whose sockets outlive its memory (a durable actor)
   * rebuilds the registry under the ids the provider bindings were made with
   * (see {@link restoreNodeConnectionState}). `options.earlyDrain: false`
   * skips the best-effort drain after attach (for a connection attached only
   * to be torn down).
   */
  attachNodeSocket(
    workspaceId: string,
    nodeId: string,
    socket: EngineSocket,
    options: { connectionId?: string; earlyDrain?: boolean; deviceTokenHash?: string | null; nodeTokenHash?: string } = {},
  ): SocketHandle {
    const connectionId = options.connectionId ?? `nconn_${++this.connectionSeq}`;
    const nodeKey = this.nodeKey(workspaceId, nodeId);
    const conn: NodeConn = {
      socket,
      workspaceId,
      nodeId,
      deviceTokenHash: options.deviceTokenHash ?? null,
      nodeTokenHash: options.nodeTokenHash,
      lastSeen: Date.now(),
      attaches: 0,
      superseded: false,
    };
    this.nodeConnections.set(connectionId, conn);
    let conns = this.nodeConnIndex.get(nodeKey);
    if (!conns) {
      conns = new Set();
      this.nodeConnIndex.set(nodeKey, conns);
    }
    conns.add(connectionId);
    // Re-check a device-bound socket's opening token AFTER it is registered in
    // `nodeConnections`: any revocation that ran before registration is caught
    // here, and any revocation after finds this socket in the sweep. Gate both
    // the early drain and incoming frames on this check. An agent's own direct
    // node is checked the same way for the node token itself, which a takeover
    // or revocation of the agent ends.
    const directTokenHash = nodeId.startsWith(IMPLICIT_DIRECT_NODE_ID_PREFIX) ? conn.nodeTokenHash : undefined;
    const tokenVerified: Promise<boolean> | null = (conn.deviceTokenHash || directTokenHash) && options.earlyDrain !== false
      ? (async () => {
        try {
          if ((!conn.deviceTokenHash || await deviceTokenLive(this.db, conn.deviceTokenHash))
            && (!directTokenHash || await nodeHoldsTokenHash(this.db, workspaceId, nodeId, directTokenHash))) {
            conn.tokenPending = false;
            return true;
          }
        } catch (err) {
          console.warn('[node.realtime] post-attach token check failed; closing socket', {
            workspaceId, nodeId, error: String(err),
          });
          try { socket.close(1011, 'token check failed'); } catch { /* already closed */ }
          await this.onNodeConnectionClose(connectionId);
          return false;
        }
        try { socket.close(1008, conn.deviceTokenHash ? 'device token revoked' : 'node token revoked'); } catch { /* already closed */ }
        await this.onNodeConnectionClose(connectionId);
        return false;
      })()
      : null;
    conn.tokenPending = tokenVerified !== null && conn.tokenPending !== false;
    const handle: SocketHandle = {
      connectionId,
      handleMessage: async (raw) => {
        if (tokenVerified && !(await tokenVerified)) return;
        // The peer can keep sending until its side of the close completes.
        if (conn.disconnected) return;
        conn.lastSeen = Date.now();
        if (deliveriesClosing(this.db)) {
          try { socket.close(1012, 'server restarting'); } catch { /* already closed */ }
          return;
        }
        const attachesBefore = conn.attaches;
        await trackDelivery(this.db, handleNodeControlMessage({
          db: this.db,
          registry: this,
          completionDeps: this.nodeCompletionDeps,
          presence: this.presence,
          workspaceId,
          nodeId,
          socket,
          connectionId,
          connectionDeviceTokenHash: conn.deviceTokenHash,
          connectionNodeTokenHash: conn.nodeTokenHash,
          // Read under the node lock from the handle's own connection object:
          // outlives the registry's marker, which goes with the close.
          connectionSuperseded: () => conn.superseded,
          supersededProviderName: conn.supersededProviderName,
          admitRegistration: createRegistrationAdmission({ db: this.db, admission: this.admission, workspace: workspaceId }),
          raw,
        }));
        // An accepted `node.register` on an implicit direct node certifies its
        // bound agent's presence the way the node's heartbeat does: the
        // teardown of the previous socket marked the agent offline with the
        // node, and the reconnect would otherwise leave it offline (and its
        // actions `handler_unavailable`) until the first heartbeat, ~30 s later.
        // Only an accepted register (one that bound the provider): a refused
        // one answered an error and must not certify anything.
        const after = this.nodeConnections.get(connectionId);
        if (after?.providerName && after.attaches > attachesBefore && nodeId.startsWith(IMPLICIT_DIRECT_NODE_ID_PREFIX)) {
          await this.refreshDirectAgentLiveness(workspaceId, nodeId, after.providerName);
        }
      },
      handleClose: async () => this.onNodeConnectionClose(connectionId),
    };
    // Best-effort early flush (covers non-spawn frames that need no capacity);
    // the authoritative drain fires after node.register and after heartbeat
    // liveness/capacity transitions once the node is dispatchable. See drainNode.
    if (options.earlyDrain !== false) {
      this.background(tokenVerified
        ? tokenVerified.then((live) => (live ? this.drainNode(workspaceId, nodeId) : undefined))
        : this.drainNode(workspaceId, nodeId));
    }
    return handle;
  }

  /**
   * Renew the durable liveness of the one agent bound to an implicit direct
   * node, as the node's heartbeat does (same conditional write: the active
   * binding to this authenticated node, the bound provider, never a released
   * identity). The presence port is left alone: a direct agent's presence
   * rides its node's liveness, which the register just established.
   */
  private async refreshDirectAgentLiveness(workspaceId: string, nodeId: string, providerName: string): Promise<void> {
    await serializeNodeOp(workspaceId, nodeId, async () => {
      await this.db
        .update(agents)
        .set(agentLivenessRefresh())
        .where(and(
          eq(agents.id, nodeId.slice(IMPLICIT_DIRECT_NODE_ID_PREFIX.length)),
          eq(agents.workspaceId, workspaceId),
          eq(agents.locationNodeId, nodeId),
          ne(agents.status, RELEASED_AGENT_STATUS),
          eq(agents.providerName, providerName),
          exists(this.db.select({ id: agentNodeBindings.id }).from(agentNodeBindings).where(and(
            eq(agentNodeBindings.workspaceId, workspaceId),
            eq(agentNodeBindings.agentId, agents.id),
            eq(agentNodeBindings.nodeId, nodeId),
            eq(agentNodeBindings.status, 'active'),
          ))),
        ));
    }).catch((err) => {
      console.error('[node.register] direct agent liveness refresh failed', { workspace_id: workspaceId, node_id: nodeId }, err);
    });
  }

  private async onNodeConnectionClose(connectionId: string): Promise<void> {
    this.supersededConnections.delete(connectionId);
    const conn = this.nodeConnections.get(connectionId);
    if (!conn) return;
    this.nodeConnections.delete(connectionId);
    const { workspaceId, nodeId, providerName } = conn;
    const nodeKey = this.nodeKey(workspaceId, nodeId);
    const conns = this.nodeConnIndex.get(nodeKey);
    if (conns) {
      conns.delete(connectionId);
      if (conns.size === 0) this.nodeConnIndex.delete(nodeKey);
    }
    const providers = this.providerIndex.get(nodeKey);
    // The provider is this connection's to take offline only while the index
    // still names it. A reconnect's `node.register` moves the binding to the
    // newer socket (`attachProvider`), so a close that finds its provider
    // bound elsewhere is stale: the presence it carried has been re-certified
    // on the live socket, and it must not touch that binding, the provider's
    // rows, its agents or the node.
    const heldBinding = providerName !== undefined && providers?.get(providerName) === connectionId;
    if (heldBinding) {
      providers!.delete(providerName);
      if (providers!.size === 0) this.providerIndex.delete(nodeKey);
      this.nodeQueues.delete(this.providerQueueKey(nodeKey, providerName));
    }
    const hasRemaining = this.isNodeConnected(workspaceId, nodeId);
    // A teardown failure (e.g. SQLITE_BUSY) must be loud, not swallowed: if it
    // silently dropped the provider-offline / aggregate recompute the node roster
    // would keep stale capabilities with no signal. Log it; a close still must
    // not throw.
    if (heldBinding) {
      await handleProviderDisconnect(this.db, this, workspaceId, nodeId, providerName, hasRemaining, this.nodeCompletionDeps, {
        // Decided under the node lock: a reconnect whose register was queued
        // ahead of this teardown found the provider free (unbound just above)
        // and bound its own socket; this close is then stale.
        superseded: () => this.isProviderAttached(workspaceId, nodeId, providerName),
      }).catch((err) => {
        // Pass the error object so the runtime logs its stack, not just the message.
        console.error('[node.teardown] provider disconnect failed', { workspace_id: workspaceId, node_id: nodeId, provider: providerName }, err);
      });
    } else if (!hasRemaining) {
      // Connection dropped without holding a provider binding and it was the
      // node's last. Serialize with node-control ops (register/heartbeat) and
      // re-check connectivity under the lock: a reconnect racing this close may
      // have bound a fresh socket, in which case the node must stay online.
      // Without this a stale close could append node.status.offline after the
      // reconnect's online event and leave the node marked offline despite a
      // live socket.
      await serializeNodeOp(workspaceId, nodeId, async () => {
        if (this.isNodeConnected(workspaceId, nodeId)) return;
        await markNodeOffline(this.db, this, workspaceId, nodeId, { deps: this.nodeCompletionDeps, reason: 'disconnected' });
      }).catch((err) => {
        console.error('[node.teardown] mark node offline failed', { workspace_id: workspaceId, node_id: nodeId }, err);
      });
    }
  }

  /**
   * Public, serialized drain entrypoint. Concurrent calls for the same node are
   * chained so two drains never run at once (which could double-reserve spawn
   * capacity); each caller's promise resolves after its own drain pass runs.
   */
  drainNode(
    workspaceId: string,
    nodeId: string,
    options?: NodeDrainOptions,
  ): Promise<void> {
    const key = this.nodeKey(workspaceId, nodeId);
    const prior = this.nodeDrainChains.get(key) ?? Promise.resolve();
    const next = prior.catch(() => {}).then(() => this.drainNodeQueue(workspaceId, nodeId, options));
    this.nodeDrainChains.set(key, next);
    void next.finally(() => {
      if (this.nodeDrainChains.get(key) === next) this.nodeDrainChains.delete(key);
    });
    return next;
  }

  private async drainNodeQueue(
    workspaceId: string,
    nodeId: string,
    options?: NodeDrainOptions,
  ): Promise<void> {
    if (!this.isNodeConnected(workspaceId, nodeId)) return;
    await drainNodeInvocations(this.db, this, workspaceId, nodeId, options);
    // The authoritative re-dispatch is DB-driven; clear the per-provider
    // in-memory buffers now that their frames have been re-sent.
    const nodeKey = this.nodeKey(workspaceId, nodeId);
    for (const queueKey of [...this.nodeQueues.keys()]) {
      if (queueKey.startsWith(`${nodeKey}::`)) this.nodeQueues.delete(queueKey);
    }
  }

  private async onWorkspaceMessage(socket: EngineSocket, raw: string): Promise<void> {
    try {
      const parsed = JSON.parse(raw) as { type?: string };
      if (parsed.type === 'ping') socket.send(JSON.stringify({ type: 'pong' }));
    } catch {
      // ignore malformed frames
    }
  }
}
