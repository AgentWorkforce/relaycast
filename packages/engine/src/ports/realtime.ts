/**
 * Realtime coordination ports.
 *
 * These replace the Cloudflare Durable Objects that own live streams. The
 * engine expresses *intent* ("publish this observer event" or "send this node
 * frame"); an adapter decides how that happens:
 *
 *  - Node in-process adapter (OSS self-host): in-memory workspace observer
 *    sockets and node-control sockets, all in one process.
 *  - Cloudflare DO adapter (cloud, lives in the cloud repo): translates each
 *    call back into `env.X_DO.idFromName(...).fetch(...)`.
 *
 * `RealtimeBus`, `ConnectionRegistry`, and `NodeConnectionRegistry` are
 * intentionally separate interfaces with different callers: routes publish
 * observer events through the bus, `/v1/ws` drives observer socket upgrades
 * through the connection registry, and `/v1/node/ws` drives node transport.
 */

import type { FleetRelaycastToBrokerMessage } from '@relaycast/types';
import type { ObserverToken } from './auth.js';
import type { ObserverEventMessage } from '../engine/observerToken.js';

/** A client-facing event payload, already passed through `transformForClient`. */
export type EngineEvent = Record<string, unknown>;

export interface RealtimeBus {
  /**
   * Publish to the workspace-level stream consumed by workspace-key (`rk_live_`)
   * subscribers. Replaces `publishToWorkspaceStream` + WorkspaceStreamDO `/deliver`.
   */
  publishToWorkspaceStream(args: {
    workspaceId: string;
    event: EngineEvent;
    /**
     * The message a sender delivery receipt describes, which observer filters
     * match it by. Filter-only: never sent to subscribers.
     */
    observerMessage?: ObserverEventMessage;
  }): Promise<void>;

}

export interface UpgradeArgs {
  request: Request;
  workspaceId: string;
  origin: { client: string; version: string };
  /** Cloud-only origin-actor path (`{app}/{type}[/{name}]`); defaults to `'unknown'`. */
  originActor?: string;
  /** Scoped observer principal for workspace stream sockets. */
  observerToken?: ObserverToken;
}

export interface ConnectionRegistry {
  /**
   * Upgrade an incoming request to a workspace observer stream. Returns the
   * `Response` (status 101 + the socket). Agent runtime traffic uses
   * {@link NodeConnectionRegistry} over `/v1/node/ws`.
   */
  upgrade(args: UpgradeArgs): Promise<Response>;
}

export interface NodeUpgradeArgs {
  request: Request;
  workspaceId: string;
  nodeId: string;
  nodeName: string;
  /** The device-token binding of the node token that authenticated this upgrade; null when unbound. */
  deviceTokenHash?: string | null;
  origin: { client: string; version: string };
  originActor?: string;
}

/**
 * Serializable proof inputs for an agent-hosted action dispatch. Remote socket
 * owners (for example a Cloudflare Durable Object) must re-read these durable
 * identities immediately before accepting the frame; a closure created in the
 * engine process cannot cross that transport boundary.
 */
export interface AgentActionProviderAuthorization {
  kind: 'agent-action-v1';
  invocationId: string;
  actionId: string;
  handlerAgentId: string;
  /** False when a queued attempt was already counted before this delivery. */
  recordAttempt: boolean;
  /** Queue the claim as pending. Absent means a live dispatched attempt. */
  pending?: boolean;
  /**
   * Deadline to store. An unset deadline stays unset when this claim changes
   * the attempt count or the status, so a queued row stays due for drain.
   */
  retryAfterAt?: Date | null;
  /**
   * Status the caller observed. A timeout or `handler_unavailable` retry passes
   * `dispatched` or `invoked`. Absent means a fresh `pending` row.
   */
  claimStatus?: 'pending' | 'dispatched' | 'invoked';
  /** `retry_after_at` the caller observed. Absent means it was unset. */
  observedRetryAfterAt?: Date | null;
  /** `dispatch_attempts` the caller observed. Absent means zero. */
  observedDispatchAttempts?: number;
  /** Stamp `spawn_reserved_at` when this caller holds a capacity reservation. */
  reservationHeld?: boolean;
  /** Optional lost-node retry generation; the socket owner must CAS it. */
  expectedNodeLivenessRevision?: number;
}

/** Exact token-generation proof for a release accepted by the socket owner. */
export type ReleaseActionProviderAuthorization = {
  kind: 'release-generation-v1';
  invocationId: string;
  agentName: string;
} & (
  | { expectedTokenHash: string; expectedAgentId?: string }
  | { expectedTokenHash?: string; expectedAgentId: string }
);

/** Legacy registered action proof, retained only so current owners fail it closed. */
export interface LegacyRegisteredNodeActionProviderAuthorization {
  kind: 'registered-node-action-v1';
  invocationId: string;
  actionId: string;
  /** Immutable API-level name persisted on the invocation (for example `spawn`). */
  invocationActionName: string;
  /** Exact provider capability being dispatched (for example `spawn:claude`). */
  actionName: string;
}

/** Exact registered node-action identity and attempt accepted by the socket owner. */
export interface RegisteredNodeActionProviderAuthorization {
  kind: 'registered-node-action-v2';
  invocationId: string;
  actionId: string;
  /** Exact dispatch-attempt generation claimed before entering the socket owner. */
  dispatchAttempt: number;
  /** Immutable API-level name persisted on the invocation (for example `spawn`). */
  invocationActionName: string;
  /** Exact provider capability being dispatched (for example `spawn:claude`). */
  actionName: string;
}

export type ActionProviderAuthorization =
  | AgentActionProviderAuthorization
  | ReleaseActionProviderAuthorization
  | LegacyRegisteredNodeActionProviderAuthorization
  | RegisteredNodeActionProviderAuthorization;

export interface NodeDrainOptions {
  /** Include pending rows whose prior retry deadline has not elapsed yet. */
  includeDeferred?: boolean;
}

/** One durable frame and the server-side projection used for its socket. */
export interface DurableDeliveryFrame {
  frame: Extract<FleetRelaycastToBrokerMessage, { type: 'deliver' }>;
  projection?: { replyRequired?: boolean | null };
  /** Live fanout may use the exact route_node_id recorded on this durable row. */
  route?: 'recorded';
  /** Replay skips exact owned rows ACKed or expired after hydration; live resends do not. */
  replay?: true;
}

export interface DurableDeliveryBatchResult {
  /** Socket writes that returned successfully, in input order. */
  sent: string[];
  /** Actual queued-to-delivered database transitions, not inferred writes. */
  delivered: string[];
  replied: string[];
  /** A refused/failed frame stopped the remainder of this finite page. */
  interrupted: boolean;
}

export interface NodeConnectionRegistry {
  /**
   * Upgrade an incoming node-control request. Cloudflare adapters own the 101
   * response; the Node adapter handles upgrades in the HTTP server and exposes
   * attachNodeSocket instead.
   */
  upgradeNode(args: NodeUpgradeArgs): Promise<Response>;

  /**
   * Push a typed node protocol message to a node's default provider (or its sole
   * connected provider). Provider-addressed callers use {@link sendToProvider}.
   */
  sendToNode(
    workspaceId: string,
    nodeId: string,
    message: FleetRelaycastToBrokerMessage,
  ): Promise<boolean>;

  /** Negotiate on this exact registered socket; absent adapter support means no new fields. */
  setProviderReplyIntent?(workspaceId: string, nodeId: string, providerName: string, connectionId: string | undefined, enabled: boolean): void;

  /** Push a typed node protocol message to a specific provider's socket. */
  sendToProvider(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    message: FleetRelaycastToBrokerMessage,
    projection?: { replyRequired?: boolean | null },
  ): Promise<boolean>;

  /**
   * Write a page of at most 50 durable frames and commit their delivered state
   * in the actual socket owner's ACK barrier. Larger pages are rejected, not
   * partially written; callers must chunk them. The owner revalidates each exact row and
   * current agent route after waiting. Remote adapters implement this on their
   * socket owner; an engine-worker lock cannot provide this guarantee.
   *
   * Optional for source compatibility. Its absence leaves durable WS work
   * queued; callers must not fall back to split sendToProvider + mark writes.
   */
  sendDurableDeliveryBatchToProvider?(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    frames: readonly DurableDeliveryFrame[],
  ): Promise<DurableDeliveryBatchResult>;

  /**
   * Send an `action.invoke` only after the socket owner verifies that the
   * durable invocation is open and the exact action or release generation
   * still owns the route. The owner also records acceptance before resolving
   * when the selected authorization kind requires it.
   *
   * Before the final synchronous socket write, the owner must discard any
   * caller fields already present on the supplied frame, re-read the
   * invocation's live caller FK, and add caller_id/caller_name only when the
   * exact provider action advertises `relay.action-caller: v1`. This must also
   * hold for queued/reconnected dispatch so deleted callers and stale frame
   * snapshots never retain authentication authority.
   *
   * Optional for adapter source compatibility, but agent-hosted dispatch fails
   * closed when it is absent. This prevents an older remote adapter from
   * silently accepting a callback or option that it cannot enforce.
   */
  sendAuthorizedActionToProvider?(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    message: Extract<FleetRelaycastToBrokerMessage, { type: 'action.invoke' }>,
    authorization: ActionProviderAuthorization,
  ): Promise<boolean>;

  /** True when the node currently has at least one connected provider. */
  isNodeConnected(workspaceId: string, nodeId: string): boolean;

  /** True when a specific provider currently has a connected socket. */
  isProviderConnected(workspaceId: string, nodeId: string, providerName: string): boolean;

  /**
   * True when the socket is explicitly bound to this provider. Unlike
   * isProviderConnected, this stays false for the synthetic default provider's
   * reconnect-before-reregister compatibility socket.
   */
  isProviderAttached?(workspaceId: string, nodeId: string, providerName: string): boolean;

  /** The provider name bound to a registry connection, once it has registered. */
  providerNameForConnection?(connectionId: string): string | undefined;
  /**
   * True when a reconnect's `node.register` moved this connection's provider
   * binding to a newer socket. The engine refuses the frames such a socket
   * still had queued (other than those settling work already in flight), so
   * a stale `node.deregister` cannot remove the live socket's provider.
   *
   * Optional only for a registry that never re-binds a provider to a newer
   * connection. Every registry that does (the in-process one, and an
   * out-of-process socket owner such as the cloud NodeDO) MUST implement it,
   * or pass `connectionSuperseded` with each frame: without either, a frame
   * the old socket had queued is applied to the live socket's provider.
   */
  isConnectionSuperseded?(connectionId: string): boolean;

  /**
   * Exact currently bound socket, required for connection-scoped bare cumulative
   * ACKs. Optional only for source compatibility: absence keeps those ACKs
   * closed. Supersession flags alone do not prove the current provider owner.
   * Named delivery-ID ACKs retain their independent in-flight settlement rules.
   */
  providerConnectionId?(workspaceId: string, nodeId: string, providerName: string): string | undefined;

  /**
   * Read-only pre-check for a provider registration: returns a conflict when the
   * name's current instance is a different, still-live connection (duplicate
   * process). A dropped/stale instance is replaced on {@link attachProvider}.
   */
  providerAttachConflict?(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    instanceId: string,
    connectionId: string,
  ): { code: string; message: string } | null;

  /**
   * Bind a provider name to a connection, superseding a stale prior attachment.
   * When the connection was already bound to a DIFFERENT provider identity —
   * another provider name, or another instance id (a same-socket re-register by
   * a restarted provider whose broker-side cursors are gone) — reset its
   * delivery ready-set so the following {@link setProviderDeliveryReadiness}
   * `agent_scoped` call starts empty and every identity must re-announce, and
   * drop the old name's index entry if it still points at this connection. Only
   * a same-name, same-instance re-register keeps the ready-set.
   */
  attachProvider?(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    instanceId: string,
    connectionId: string,
    callerAwareActions?: readonly string[],
  ): void;

  /**
   * Configure durable-delivery readiness for the active provider connection.
   * Cursor-negotiated connections start agent-scoped with no ready identities;
   * legacy connections are immediately ready for every hosted agent.
   *
   * `agent_scoped` must PRESERVE any identities already marked ready on the
   * resolved connection, but ONLY for a same-connection, same-name,
   * SAME-instance re-register: that is a reconnect and does not invalidate
   * broker-side cursors, so wiping the ready-set would silently gate every
   * in-flight delivery until each agent is re-announced. A re-register with a
   * NEW provider name or instance id is a different/restarted provider —
   * {@link attachProvider} clears the ready-set first, so this call starts a
   * fresh empty agent-scoped set. A genuinely new
   * connection has no ready-set yet, so it also starts empty; a transition from
   * `immediate` resets to an empty agent-scoped set. Out-of-process implementers
   * (relaycast-cloud NodeDO) must mirror this.
   */
  setProviderDeliveryReadiness?(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    connectionId: string | undefined,
    mode: 'immediate' | 'agent_scoped',
  ): void;

  /**
   * The mode {@link setProviderDeliveryReadiness} last configured for the
   * provider's CURRENT connection, or `undefined` when no connection is bound
   * (or the registry does not track it). This is the negotiated handshake of
   * the live connection, so a later frame on that connection can recover what
   * `node.register` agreed to instead of re-deriving it from roster state a
   * heartbeat may have rewritten since. Implementations must resolve the
   * connection exactly as {@link setProviderDeliveryReadiness} does, and return
   * `undefined` for a `connectionId` that is no longer the provider's current
   * connection.
   */
  providerDeliveryReadinessMode?(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    connectionId?: string | undefined,
  ): 'immediate' | 'agent_scoped' | undefined;

  /** Mark identities ready after their cursor-bearing reply is on the socket. */
  markProviderAgentsDeliveryReady?(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    connectionId: string | undefined,
    agentIds: readonly string[],
  ): void;

  /** Whether the current provider connection may receive durable frames for an identity. */
  isProviderAgentDeliveryReady?(
    workspaceId: string,
    nodeId: string,
    providerName: string,
    agentId: string,
  ): boolean;

  /** Drop a provider's attachment (provider-scoped deregister / prune). */
  detachProvider(workspaceId: string, nodeId: string, providerName: string): void;

  /** Force-close all sockets for a node. */
  disconnectNode(workspaceId: string, nodeId: string): Promise<void>;

  /**
   * The device-token bindings (engine/agentDevice.ts) of the node token each
   * open socket of this node was opened with; unbound sockets excluded. Only
   * a host that tracks its sockets in memory offers it (to sweep expired
   * devices); others rely on the hashes each revocation names.
   */
  nodeConnectionDeviceTokenHashes?(workspaceId: string, nodeId: string): string[];

  /**
   * Close only this node's sockets opened with one of these device-token
   * bindings. Optional: without per-socket selective close, callers fall back
   * to `disconnectNode` (disconnecting the whole node) whenever a mutation
   * reports any killed device-token hash — even if the node row's current
   * binding is still live — or when the node row's binding is dead.
   */
  disconnectNodeDeviceSockets?(workspaceId: string, nodeId: string, deviceTokenHashes: readonly string[]): Promise<void>;

  /**
   * Flush any queued `action.invoke` frames to the node's live connection.
   * Must be invoked once the node is marked online (post node.register) and
   * when heartbeat liveness/capacity transitions make queued work dispatchable.
   * Implementations serialize concurrent drains per node.
   */
  drainNode(
    workspaceId: string,
    nodeId: string,
    options?: NodeDrainOptions,
  ): Promise<void>;
}

/** Registries without cursor-readiness support retain legacy immediate delivery. */
export function isProviderAgentDeliveryReady(
  registry: NodeConnectionRegistry,
  workspaceId: string,
  nodeId: string,
  providerName: string,
  agentId: string,
): boolean {
  return registry.isProviderAgentDeliveryReady?.(workspaceId, nodeId, providerName, agentId) ?? true;
}
