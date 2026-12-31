import { DeliveryCapabilitiesSchema, RecordedDeliveryEvidenceSchema } from '@relaycast/types';
import type {
  PostMessageRequest,
  OwnerApproval,
  PrivateEvidence,
  MessageListQuery,
  MessageWithMeta,
  SearchMessageResult,
  MessageBlock,
  ThreadReplyRequest,
  SendDmRequest,
  SendDmResponse,
  DmMessage,
  DmThreadReadState,
  CreateGroupDmRequest,
  CreateGroupDmResponse,
  GroupDmMessageResponse,
  GroupDmParticipantResponse,
  DmConversationSummary,
  CreateChannelRequest,
  UpdateChannelRequest,
  Channel,
  ChannelMemberInfo,
  JoinChannelResponse,
  InviteChannelResponse,
  AddedReaction,
  ReadReceipt,
  ReactionGroup,
  InboxResponse,
  ReaderInfo,
  ChannelReadStatus,
  UploadRequest,
  UploadResponse,
  CompleteUploadResponse,
  FileInfo,
  Agent,
  AgentPresenceQuery,
  TokenRotateResponse,
  InvokeActionResult,
  InvokeActionOptions,
  CompleteInvocationRequest,
  ActionInvocation,
  WsClientEvent,
  MessageCreatedEvent,
  MessageUpdatedEvent,
  ThreadReplyEvent,
  MessageReadEvent,
  MessageReactedEvent,
  DmReceivedEvent,
  GroupDmReceivedEvent,
  RelaycastMessageEvent,
  AgentExitedEvent,
  AgentStatusActiveEvent,
  AgentStatusChangedEvent,
  AgentStatusOfflineEvent,
  ChannelCreatedEvent,
  ChannelUpdatedEvent,
  ChannelArchivedEvent,
  MemberJoinedEvent,
  MemberLeftEvent,
  ChannelMutedEvent,
  ChannelUnmutedEvent,
  FileUploadedEvent,
  WebhookReceivedEvent,
  ActionInvokedEvent,
  ActionCompletedEvent,
  ActionDeniedEvent,
  ActionFailedEvent,
  Delivery,
  DeliveryItem,
  DeliveryStatus,
  DeliveryCapabilities,
  SettleDeliveryEvidence,
  ConsumeDeliveryEvidence,
  RecordedSettlement,
  RecordedConsume,
  FailDeliveryRequest,
  DeferDeliveryRequest,
  DeliveryAcceptedEvent,
  DeliveryDeliveredEvent,
  DeliveryAckedEvent,
  DeliveryRepliedEvent,
  DeliveryDeferredEvent,
  DeliveryFailedEvent,
  MessageDeliveriesResponse,
  PostMessageResponse,
  WsReconnectingEvent,
  WsPermanentlyDisconnectedEvent,
  WsRegistrationRejectedEvent,
  WsResyncedEvent,
} from './types.js';
import { HttpClient, type RequestOptions } from './client.js';
import { SKIP_DELIVERY, WsClient, type WsClientOptions, withInternalWsOrigin } from './ws.js';
import { listPresence } from './presence.js';
import type { Subscription } from './subscription.js';
import { stableRelaycastEventId } from './event-id.js';
import { SDK_VERSION } from './version.js';
import type { EnrollRecoveryCredentialInput } from './identity.js';

function stripHash(channel: string): string {
  return channel.startsWith('#') ? channel.slice(1) : channel;
}

interface IdempotencyOption {
  idempotencyKey?: string;
}

/** Options shared by sends that create delivery rows. */
interface DeliveryConfirmationOption {
  /**
   * Confirmation budget in ms (0–2000; 1000 recommended). The server parks
   * the response until the receiving software accepts the delivery (or it
   * settles), then answers with the current `state`. `0` / unset answers at
   * once with `queued`; hosts that cannot park answer at once too.
   */
  waitMs?: number;
}

export interface SendDmOptions extends IdempotencyOption, DeliveryConfirmationOption {
  /** Refuse delivery if the name or address no longer resolves to this agent ID. Requires idempotencyKey. */
  expectedRecipientId?: string;
  /** Explicit sender intent; omitted means unknown, not false. */
  replyRequired?: boolean;
  mode?: 'wait' | 'steer';
  attachments?: string[];
  data?: Record<string, unknown> | null;
  /**
   * The recipient's message this DM answers (must be theirs, in this
   * conversation). Marks that message's delivery `replied` for its sender.
   */
  replyTo?: string;
  /** Attach a delegate's owner approval claim; stored immutably, attested by Cloud. */
  ownerApproval?: OwnerApproval;
  /** Requires an evidence-capable server. Never combined with ownerApproval. */
  privateEvidence?: PrivateEvidence;
}

export interface SendMessageOptions extends IdempotencyOption, DeliveryConfirmationOption {
  /** Explicit sender intent; omitted means unknown, not false. */
  replyRequired?: boolean;
  attachments?: string[];
  blocks?: MessageBlock[];
  data?: Record<string, unknown> | null;
  mode?: 'wait' | 'steer';
  /** Attach a delegate's owner approval claim; stored immutably, attested by Cloud. */
  ownerApproval?: OwnerApproval;
  /** Requires an evidence-capable server. Never combined with ownerApproval. */
  privateEvidence?: PrivateEvidence;
}

interface ChannelListOptions {
  includeArchived?: boolean;
}

interface FileListOptions {
  uploadedBy?: string;
  limit?: number;
}

const recordedSettlementSchema = RecordedDeliveryEvidenceSchema.refine((record) => record.kind === 'native_accepted');
const recordedConsumeSchema = RecordedDeliveryEvidenceSchema.refine((record) => record.kind === 'explicit_consume');

/**
 * Bound on the SDK's own background presence requests (auto heartbeat and the
 * `disconnect()` POST), so a request that never gets a response cannot wedge
 * `disconnect()`. Matches the setup client's default `requestTimeoutMs`.
 */
const PRESENCE_REQUEST_TIMEOUT_MS = 30_000;

function normalizeAutoHeartbeatMs(value?: number | false): number | false {
  if (value === false) return false;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return 30_000;
}

/**
 * A provider instance id for this client's direct-node attachment. One per
 * client object, kept across its reconnects: the engine reads a reconnect of
 * the same client as the same instance (the new socket supersedes the old),
 * and another process attaching to the same agent's direct node as a
 * different instance (refused while this one is live) instead of the two
 * superseding each other forever.
 */
function generateProviderInstanceId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (typeof randomUuid === 'string' && randomUuid.length > 0) {
    return `sdk-${randomUuid}`;
  }
  return `sdk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}

/** The engine's synthetic provider name for a node client that names none. */
const DIRECT_NODE_PROVIDER_NAME = 'default';

function generateIdempotencyKey(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (typeof randomUuid === 'string' && randomUuid.length > 0) {
    return randomUuid;
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
}

function idempotencyHeaders(opts?: IdempotencyOption): RequestOptions {
  const key = opts?.idempotencyKey?.trim() || generateIdempotencyKey();
  return {
    headers: {
      'Idempotency-Key': key,
      'X-Idempotency-Key': key,
    },
  };
}

export interface AgentClientOptions {
  autoHeartbeatMs?: number | false;
  ws?: Omit<WsClientOptions, 'token' | 'baseUrl' | 'path' | 'nodeRegistration' | 'autoAckDeliveries'>;
}

type RelaycastMessageHandler = (event: RelaycastMessageEvent) => void | Promise<void>;
type ManagedSubscription = {
  channels: Set<string>;
  handler: RelaycastMessageHandler;
  stops: Array<() => void>;
};

type DirectNodeToken = {
  nodeId: string;
  nodeName: string;
  token: string;
};

// Consecutive connect attempts a cached node token may serve before it is re-minted.
// The counter resets whenever a connection actually opens, so a healthy client mints
// once per session while a client that can never connect still recovers a stale token.
const DIRECT_NODE_TOKEN_MAX_USES = 3;

function normalizeSubscriptionChannel(channel: string): string {
  const trimmed = channel.trim();
  if (trimmed === '@self') return trimmed;
  return stripHash(trimmed);
}

function ensureRelaycastMessageEventId(event: RelaycastMessageEvent): RelaycastMessageEvent {
  if (typeof event.id === 'string' && event.id.length > 0) {
    return event;
  }
  return {
    ...event,
    id: stableRelaycastEventId(event.message.id),
  } as RelaycastMessageEvent;
}

export class AgentClient {
  public readonly client: HttpClient;
  private ws: WsClient | null = null;
  /** True after `connect()` has started the current transport. Reset by `disconnect()`. */
  private wsConnectStarted = false;
  private autoHeartbeatMs: number | false;
  private autoHeartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingHeartbeat: Promise<void> | null = null;
  private wsOptions: Omit<WsClientOptions, 'token' | 'baseUrl' | 'path' | 'nodeRegistration' | 'autoAckDeliveries'>;
  private directNodeToken: DirectNodeToken | null = null;
  private directNodeTokenUses = 0;
  /** Provider instance id sent on every direct-node `node.register` of this client. */
  private readonly providerInstanceId = generateProviderInstanceId();
  private manualSubscriptions = new Set<string>();
  private managedSubscriptions = new Map<symbol, ManagedSubscription>();
  private activeWsChannels = new Set<string>();

  constructor(client: HttpClient, options: AgentClientOptions = {}) {
    this.client = client;
    this.autoHeartbeatMs = normalizeAutoHeartbeatMs(options.autoHeartbeatMs);
    this.wsOptions = options.ws ?? {};
  }

  /**
   * Presence lifecycle ownership:
   * - worker identities should call `markOnline`/`heartbeat`/`markOffline`.
   * - broker identities should signal presence only when they directly own worker lifecycle.
   * - reader identities should not publish presence.
   */
  presence = {
    /** Find teammates visible to this agent. Use agentName as a DM target. */
    list: (query?: AgentPresenceQuery) => listPresence(this.client, query),
    markOnline: async (): Promise<void> => {
      await this.client.post('/v1/agents/heartbeat', {});
    },
    heartbeat: async (): Promise<void> => {
      await this.client.post('/v1/agents/heartbeat', {});
    },
    /**
     * Mark this agent offline.
     *
     * By default this is a presence-only signal: a node-hosted (broker) agent
     * keeps its node binding, so a session still running on its node keeps
     * receiving deliveries through that node and the binding stays usable for
     * later reconnection. Pass `{ deregister: true }` to also tear down the
     * node binding and re-home the agent to its implicit direct node.
     */
    markOffline: async (options?: { deregister?: boolean }): Promise<void> => {
      this.stopAutoHeartbeat();
      // Wait for any in-flight auto heartbeat to settle so the HTTP disconnect
      // below is guaranteed to be the last presence mutation.
      if (this.pendingHeartbeat) {
        await this.pendingHeartbeat;
        this.pendingHeartbeat = null;
      }
      await this.client.post('/v1/agents/disconnect', options?.deregister ? { deregister: true } : {});
    },
  };

  private startAutoHeartbeat(): void {
    this.stopAutoHeartbeat();
    if (this.autoHeartbeatMs === false) return;
    const interval = this.autoHeartbeatMs;
    const schedule = (delay: number): void => {
      this.autoHeartbeatTimer = setTimeout(() => {
        const remaining = this.ws?.confirmedPresenceRemainingMs() ?? 0;
        if (remaining > 0) {
          // Recheck at lease expiry rather than adding another whole HTTP interval.
          schedule(Math.min(interval, remaining));
          return;
        }
        if (!this.pendingHeartbeat) {
          this.pendingHeartbeat = this.client
            .post<void>('/v1/agents/heartbeat', {}, { timeoutMs: PRESENCE_REQUEST_TIMEOUT_MS })
            .then(() => {})
            .catch(() => {})
            .finally(() => { this.pendingHeartbeat = null; });
        }
        schedule(interval);
      }, delay);
    };
    schedule(interval);
  }

  private stopAutoHeartbeat(): void {
    if (this.autoHeartbeatTimer) {
      clearTimeout(this.autoHeartbeatTimer);
      this.autoHeartbeatTimer = null;
    }
  }

  private async fetchDirectNodeToken(): Promise<string> {
    // A node token is a long-lived credential, so reuse it across reconnects rather
    // than minting one per attempt. Minting rotates the node's token through the
    // workspace's shared write lane, so a reconnect loop that mints every attempt
    // turns write backpressure into more write load. Reuse is bounded so a token the
    // server no longer accepts still gets replaced instead of wedging the client.
    if (this.directNodeToken && this.directNodeTokenUses < DIRECT_NODE_TOKEN_MAX_USES) {
      this.directNodeTokenUses += 1;
      return this.directNodeToken.token;
    }
    const token = await this.client.post<DirectNodeToken>('/v1/agent/node-token', {});
    this.directNodeToken = token;
    this.directNodeTokenUses = 1;
    return token.token;
  }

  private directNodeRegistration(): Record<string, unknown> {
    if (!this.directNodeToken) {
      throw new Error('Direct node token has not been initialized');
    }
    return {
      v: 1,
      id: `sdk-direct-${Date.now()}`,
      type: 'node.register',
      node_id: this.directNodeToken.nodeId,
      name: this.directNodeToken.nodeName,
      provider: { name: DIRECT_NODE_PROVIDER_NAME, instance_id: this.providerInstanceId },
      capabilities: [],
      max_agents: 1,
      tags: ['implicit', 'direct', 'sdk'],
      version: `sdk-typescript/${SDK_VERSION}`,
    };
  }

  // === WebSocket ===

  /**
   * Lazily create the underlying WsClient. Constructing it does not open a
   * socket, so handlers registered via `on.*` before `connect()` attach to
   * the same instance `connect()` later opens — no queueing needed.
   */
  private ensureWs(): WsClient {
    if (!this.ws) {
      this.ws = new WsClient(withInternalWsOrigin(
        {
          ...this.wsOptions,
          token: () => this.fetchDirectNodeToken(),
          baseUrl: this.client.baseUrl,
          path: '/v1/node/ws',
          nodeRegistration: () => this.directNodeRegistration(),
          autoAckDeliveries: true,
        },
        this.client.internalOrigin,
      ));
      // 'open' follows an accepted node.register, not the socket upgrade.
      this.ws.on('open', () => {
        this.directNodeTokenUses = 0;
        void this.presence.markOnline().catch(() => {});
        this.startAutoHeartbeat();
        this.syncDesiredSubscriptions({ resetRemoteState: true });
      });
      this.ws.on('close', () => {
        this.stopAutoHeartbeat();
        this.activeWsChannels.clear();
      });
      // A refused register still proves the token authenticates (the upgrade
      // succeeded): keep reusing it rather than minting while we wait.
      this.ws.on('registration_rejected', () => {
        this.directNodeTokenUses = 0;
      });
      this.ws.on('permanently_disconnected', () => {
        this.stopAutoHeartbeat();
        this.activeWsChannels.clear();
      });
    }
    return this.ws;
  }

  connect(): void {
    // Handlers may construct the client early via ensureWs(). Starting it is
    // still once per transport: a second connect(), including after the
    // circuit breaker trips, must not open another socket. disconnect()
    // clears this so an explicit teardown can connect again.
    if (this.wsConnectStarted) return;
    this.wsConnectStarted = true;
    this.ensureWs().connect();
  }

  /** Send a REST heartbeat to keep this agent online in PresenceDO without a WebSocket. */
  async heartbeat(): Promise<void> {
    await this.presence.heartbeat();
  }

  /** Authenticated self-rollover for this agent identity. */
  async rotateToken(name: string): Promise<TokenRotateResponse> {
    return this.client.post(`/v1/agents/${encodeURIComponent(name)}/rotate-token`, {});
  }

  /** Enroll or rotate this agent's server-owned recovery verifier. */
  async enrollRecoveryCredential(
    data: EnrollRecoveryCredentialInput,
  ): Promise<{ agentId: string; enrolled: boolean }> {
    return this.client.post('/v1/agent/recovery-credential', data);
  }

  /**
   * Tear down this client's WebSocket and mark the agent offline.
   *
   * By default the HTTP disconnect is presence-only for node-hosted (broker)
   * agents: the node binding is preserved, so an agent process still running
   * on its node keeps receiving deliveries through that node, and the binding
   * remains usable for later reconnection. Pass `{ deregister: true }` to also
   * deregister the node binding and re-home the agent to its implicit direct
   * node.
   */
  async disconnect(options?: { deregister?: boolean }): Promise<void> {
    this.stopAutoHeartbeat();
    // Wait for any in-flight auto heartbeat to settle at PresenceDO so the
    // HTTP disconnect below is guaranteed to be the last presence mutation.
    if (this.pendingHeartbeat) {
      await this.pendingHeartbeat;
      this.pendingHeartbeat = null;
    }
    for (const subscription of this.managedSubscriptions.values()) {
      for (const stop of subscription.stops) {
        stop();
      }
    }
    this.managedSubscriptions.clear();
    this.manualSubscriptions.clear();
    if (this.ws) {
      this.ws.disconnect();
      this.ws = null;
    }
    this.wsConnectStarted = false;
    this.activeWsChannels.clear();
    // Always send the HTTP disconnect — it works even without a WS and
    // serves as the authoritative presence update.
    await this.client
      .post('/v1/agents/disconnect', options?.deregister ? { deregister: true } : {}, {
        timeoutMs: PRESENCE_REQUEST_TIMEOUT_MS,
      })
      .catch(() => {});
  }

  subscribe(channels: string[]): void;
  subscribe(channels: string[], onMessage: RelaycastMessageHandler): Subscription;
  subscribe(channels: string[], onMessage?: RelaycastMessageHandler): void | Subscription {
    const normalized = [...new Set(channels.map(normalizeSubscriptionChannel).filter(Boolean))];
    if (normalized.length === 0) {
      if (onMessage) {
        return { channels: [], unsubscribe() {} };
      }
      return;
    }

    if (!onMessage) {
      for (const channel of normalized) {
        this.manualSubscriptions.add(channel);
      }
      this.syncDesiredSubscriptions();
      return;
    }

    this.connect();
    const key = Symbol('relaycast.subscription');
    const channelSet = new Set(normalized);
    // The callback's outcome is handed back to the transport: on the node
    // transport the `delivery.ack` waits for it, and a throw or rejection
    // leaves the delivery unacked for re-delivery; on the workspace stream
    // the transport logs it. Swallowing it here would ack while the
    // application is still working, or after it failed.
    const invoke = (event: RelaycastMessageEvent): Promise<void> | typeof SKIP_DELIVERY => {
      if (!this.matchesSubscription(channelSet, event)) {
        return SKIP_DELIVERY;
      }
      return Promise.resolve().then(() => onMessage(ensureRelaycastMessageEventId(event)));
    };

    const stops = [
      this.on.messageCreated((event) => invoke(event)),
      this.on.threadReply((event) => invoke(event)),
      this.on.dmReceived((event) => invoke(event)),
      this.on.groupDmReceived((event) => invoke(event)),
    ];

    this.managedSubscriptions.set(key, {
      channels: channelSet,
      handler: onMessage,
      stops,
    });
    this.syncDesiredSubscriptions();

    return {
      channels: Object.freeze([...normalized]),
      unsubscribe: () => {
        const current = this.managedSubscriptions.get(key);
        if (!current) return;
        this.managedSubscriptions.delete(key);
        for (const stop of current.stops) {
          stop();
        }
        this.syncDesiredSubscriptions();
      },
    };
  }

  unsubscribe(channels: string[]): void {
    const normalized = [...new Set(channels.map(normalizeSubscriptionChannel).filter(Boolean))];
    for (const channel of normalized) {
      this.manualSubscriptions.delete(channel);
    }
    this.syncDesiredSubscriptions();
  }

  private onEvent<T extends WsClientEvent>(eventType: string, handler: (e: T) => void): () => void {
    return this.ensureWs().on(eventType, handler as (e: WsClientEvent) => void);
  }

  on = {
    messageCreated:  (handler: (e: MessageCreatedEvent) => void): (() => void)  => this.onEvent('message.created', handler),
    messageUpdated:  (handler: (e: MessageUpdatedEvent) => void): (() => void)  => this.onEvent('message.updated', handler),
    threadReply:     (handler: (e: ThreadReplyEvent) => void): (() => void)     => this.onEvent('thread.reply', handler),
    messageRead:     (handler: (e: MessageReadEvent) => void): (() => void)     => this.onEvent('message.read', handler),
    messageReacted:  (handler: (e: MessageReactedEvent) => void): (() => void)  => this.onEvent('message.reacted', handler),
    dmReceived:      (handler: (e: DmReceivedEvent) => void): (() => void)      => this.onEvent('dm.received', handler),
    groupDmReceived: (handler: (e: GroupDmReceivedEvent) => void): (() => void) => this.onEvent('group_dm.received', handler),
    agentStatusChanged: (handler: (e: AgentStatusChangedEvent) => void): (() => void) => this.onEvent('agent.status.changed', handler),
    agentActive:     (handler: (e: AgentStatusActiveEvent) => void): (() => void)  => this.onEvent('agent.status.active', handler),
    agentOffline:    (handler: (e: AgentStatusOfflineEvent) => void): (() => void) => this.onEvent('agent.status.offline', handler),
    // The spawn caller receives `agent.exited` on this socket as a `deliver`
    // frame. Node liveness has no agent mailbox — `emitNodeStatusEffects`
    // publishes `node.status.*` only to the workspace stream and webhooks —
    // so those handlers live on `RelayCast`, which connects to `/v1/ws`.
    agentExited:     (handler: (e: AgentExitedEvent) => void): (() => void)     => this.onEvent('agent.exited', handler),
    channelCreated:  (handler: (e: ChannelCreatedEvent) => void): (() => void)  => this.onEvent('channel.created', handler),
    channelUpdated:  (handler: (e: ChannelUpdatedEvent) => void): (() => void)  => this.onEvent('channel.updated', handler),
    channelArchived: (handler: (e: ChannelArchivedEvent) => void): (() => void) => this.onEvent('channel.archived', handler),
    memberJoined:    (handler: (e: MemberJoinedEvent) => void): (() => void)    => this.onEvent('member.joined', handler),
    memberLeft:      (handler: (e: MemberLeftEvent) => void): (() => void)      => this.onEvent('member.left', handler),
    channelMuted:    (handler: (e: ChannelMutedEvent) => void): (() => void)    => this.onEvent('member.channel_muted', handler),
    channelUnmuted:  (handler: (e: ChannelUnmutedEvent) => void): (() => void)  => this.onEvent('member.channel_unmuted', handler),
    fileUploaded:    (handler: (e: FileUploadedEvent) => void): (() => void)    => this.onEvent('file.uploaded', handler),
    webhookReceived: (handler: (e: WebhookReceivedEvent) => void): (() => void) => this.onEvent('webhook.received', handler),
    // Actions (agent-to-agent RPC)
    actionInvoked:   (handler: (e: ActionInvokedEvent) => void): (() => void)   => this.onEvent('action.invoked', handler),
    actionCompleted: (handler: (e: ActionCompletedEvent) => void): (() => void) => this.onEvent('action.completed', handler),
    actionFailed:    (handler: (e: ActionFailedEvent) => void): (() => void)    => this.onEvent('action.failed', handler),
    actionDenied:    (handler: (e: ActionDeniedEvent) => void): (() => void)    => this.onEvent('action.denied', handler),
    // Durable delivery lifecycle
    deliveryAccepted:  (handler: (e: DeliveryAcceptedEvent) => void): (() => void)  => this.onEvent('delivery.accepted', handler),
    deliveryDelivered: (handler: (e: DeliveryDeliveredEvent) => void): (() => void) => this.onEvent('delivery.delivered', handler),
    // Sender-side: a recipient acknowledged one of this agent's messages.
    deliveryAcked:     (handler: (e: DeliveryAckedEvent) => void): (() => void)     => this.onEvent('delivery.acked', handler),
    deliveryReplied:   (handler: (e: DeliveryRepliedEvent) => void): (() => void)   => this.onEvent('delivery.replied', handler),
    deliveryDeferred:  (handler: (e: DeliveryDeferredEvent) => void): (() => void)  => this.onEvent('delivery.deferred', handler),
    deliveryFailed:    (handler: (e: DeliveryFailedEvent) => void): (() => void)    => this.onEvent('delivery.failed', handler),
    // Lifecycle
    connected:    (handler: () => void): (() => void) => this.onEvent('open', handler as (e: never) => void),
    disconnected: (handler: () => void): (() => void) => this.onEvent('close', handler as (e: never) => void),
    error:        (handler: () => void): (() => void) => this.onEvent('error', handler as (e: never) => void),
    reconnecting: (handler: (attempt: number) => void): (() => void) =>
      this.ensureWs().on('reconnecting', (e: WsClientEvent) => handler((e as WsReconnectingEvent).attempt)),
    permanentlyDisconnected: (handler: (attempt: number) => void): (() => void) =>
      this.ensureWs().on('permanently_disconnected', (e: WsClientEvent) =>
        handler((e as WsPermanentlyDisconnectedEvent).attempt)),
    /**
     * Direct-node registration failed. A missing required capability gives
     * `unsupported_engine_capability` and stops automatic retries. For
     * `provider_instance_conflict` (another live client holds this agent's
     * direct node) `retryAfterMs` is the wait before the next attach (>= 30 s);
     * no `connected` event fires for a refused attach.
     */
    registrationRejected: (
      handler: (info: { code: string; message: string; retryAfterMs: number | null }) => void,
    ): (() => void) =>
      this.ensureWs().on('registration_rejected', (e: WsClientEvent) => {
        const event = e as WsRegistrationRejectedEvent;
        handler({ code: event.code, message: event.message, retryAfterMs: event.retryAfterMs });
      }),
    resynced: (handler: (info: { replayed: number; gapDetected: boolean }) => void): (() => void) =>
      this.ensureWs().on('resynced', (e: WsClientEvent) => {
        const event = e as WsResyncedEvent;
        handler({ replayed: event.replayed, gapDetected: event.gapDetected });
      }),
    // Wildcard
    any: (handler: (e: WsClientEvent) => void): (() => void) => this.ensureWs().on('*', handler),
  };

  // === Messages ===

  async me(): Promise<Agent> {
    return this.client.get('/v1/agent');
  }

  /**
   * Post to a channel. `waitMs` (0–2000; 1000 recommended) parks the response
   * for the recipients' acceptance: each returned delivery then carries its
   * current `state` (`delivered` once the receiving software accepted it, or
   * still `queued` while delivery continues).
   */
  async send(
    channel: string,
    text: string,
    opts?: SendMessageOptions,
  ): Promise<PostMessageResponse> {
    const name = stripHash(channel);
    const body: PostMessageRequest = {
      text,
      ...(opts?.attachments ? { attachments: opts.attachments } : {}),
      ...(opts?.blocks ? { blocks: opts.blocks } : {}),
      ...(opts?.data !== undefined ? { data: opts.data } : {}),
      ...(opts?.privateEvidence !== undefined ? { privateEvidence: opts.privateEvidence } : {}),
      ...(opts?.ownerApproval ? { ownerApproval: opts.ownerApproval } : {}),
      ...(opts?.replyRequired !== undefined ? { replyRequired: opts.replyRequired } : {}),
      mode: opts?.mode ?? 'wait',
      ...(opts?.waitMs != null ? { waitMs: opts.waitMs } : {}),
    };
    return this.client.post(
      opts?.privateEvidence !== undefined
        ? `/v1/channels/${encodeURIComponent(name)}/messages/with-evidence`
        : `/v1/channels/${encodeURIComponent(name)}/messages`,
      body,
      idempotencyHeaders(opts),
    );
  }

  post(
    channel: string,
    text: string,
    opts?: SendMessageOptions,
  ): Promise<PostMessageResponse> {
    return this.send(channel, text, opts);
  }

  async messages(
    channel: string,
    opts?: MessageListQuery,
  ): Promise<MessageWithMeta[]> {
    const name = stripHash(channel);
    const query: Record<string, string> = {};
    if (opts?.limit) query.limit = String(opts.limit);
    if (opts?.before) query.before = opts.before;
    if (opts?.after) query.after = opts.after;
    return this.client.get(
      `/v1/channels/${encodeURIComponent(name)}/messages`,
      query,
    );
  }

  async message(id: string): Promise<MessageWithMeta> {
    return this.client.get(`/v1/messages/${encodeURIComponent(id)}`);
  }

  async reply(
    id: string,
    text: string,
    opts?: {
      blocks?: MessageBlock[];
      data?: Record<string, unknown> | null;
      idempotencyKey?: string;
    },
  ): Promise<MessageWithMeta> {
    const body: ThreadReplyRequest = {
      text,
      ...(opts?.blocks ? { blocks: opts.blocks } : {}),
      ...(opts?.data !== undefined ? { data: opts.data } : {}),
    };
    return this.client.post(
      `/v1/messages/${encodeURIComponent(id)}/replies`,
      body,
      idempotencyHeaders(opts),
    );
  }

  async thread(
    id: string,
    opts?: MessageListQuery,
  ): Promise<{ parent: MessageWithMeta; replies: MessageWithMeta[] }> {
    const query: Record<string, string> = {};
    if (opts?.limit) query.limit = String(opts.limit);
    if (opts?.before) query.before = opts.before;
    if (opts?.after) query.after = opts.after;
    return this.client.get(
      `/v1/messages/${encodeURIComponent(id)}/replies`,
      query,
    );
  }

  // === DMs ===

  /**
   * Send a DM. `waitMs` (0–2000; 1000 recommended) parks the response for the
   * recipient's acceptance: `delivery.state` is then `delivered` once the
   * receiving software accepted it, or still `queued` while delivery
   * continues (follow `on.deliveryDelivered` or `messageDeliveries(id)`).
   */
  async dm(
    agent: string,
    text: string,
    opts?: SendDmOptions,
  ): Promise<SendDmResponse> {
    const body: SendDmRequest = {
      to: agent,
      text,
      ...(opts?.expectedRecipientId !== undefined ? { expectedRecipientId: opts.expectedRecipientId } : {}),
      ...(opts?.attachments ? { attachments: opts.attachments } : {}),
      ...(opts?.data !== undefined ? { data: opts.data } : {}),
      ...(opts?.privateEvidence !== undefined ? { privateEvidence: opts.privateEvidence } : {}),
      ...(opts?.ownerApproval ? { ownerApproval: opts.ownerApproval } : {}),
      ...(opts?.replyRequired !== undefined ? { replyRequired: opts.replyRequired } : {}),
      mode: opts?.mode ?? 'wait',
      ...(opts?.replyTo ? { replyToMessageId: opts.replyTo } : {}),
      ...(opts?.waitMs != null ? { waitMs: opts.waitMs } : {}),
    };
    return this.client.post(opts?.privateEvidence !== undefined ? '/v1/dm/with-evidence' : opts?.expectedRecipientId === undefined ? '/v1/dm' : '/v1/dm/guarded', body, idempotencyHeaders(opts));
  }

  /** DM an `agent@machine` address; fails if the agent is no longer on that machine. */
  async sendTo(
    address: string,
    text: string,
    opts?: SendDmOptions,
  ): Promise<SendDmResponse> {
    const body: SendDmRequest = {
      address,
      text,
      ...(opts?.expectedRecipientId !== undefined ? { expectedRecipientId: opts.expectedRecipientId } : {}),
      ...(opts?.attachments ? { attachments: opts.attachments } : {}),
      ...(opts?.data !== undefined ? { data: opts.data } : {}),
      ...(opts?.privateEvidence !== undefined ? { privateEvidence: opts.privateEvidence } : {}),
      ...(opts?.ownerApproval ? { ownerApproval: opts.ownerApproval } : {}),
      ...(opts?.replyRequired !== undefined ? { replyRequired: opts.replyRequired } : {}),
      mode: opts?.mode ?? 'wait',
      ...(opts?.replyTo ? { replyToMessageId: opts.replyTo } : {}),
      ...(opts?.waitMs != null ? { waitMs: opts.waitMs } : {}),
    };
    return this.client.post(opts?.privateEvidence !== undefined ? '/v1/dm/with-evidence' : opts?.expectedRecipientId === undefined ? '/v1/dm' : '/v1/dm/guarded', body, idempotencyHeaders(opts));
  }

  dms = {
    conversations: (opts?: Pick<MessageListQuery, 'limit'>): Promise<DmConversationSummary[]> => {
      const query: Record<string, string> = {};
      if (opts?.limit != null) query.limit = String(opts.limit);
      return this.client.get('/v1/dm/conversations', query);
    },

    messages: (
      conversationId: string,
      opts?: MessageListQuery,
    ): Promise<DmMessage[]> => {
      const query: Record<string, string> = {};
      if (opts?.limit) query.limit = String(opts.limit);
      if (opts?.before) query.before = opts.before;
      if (opts?.after) query.after = opts.after;
      return this.client.get(
        `/v1/dm/${encodeURIComponent(conversationId)}/messages`,
        query,
      );
    },

    /**
     * Move this agent's cursor in one DM thread forward to `messageId`, the
     * newest reply it has read. Acknowledges nothing and sends no receipt.
     */
    markThreadRead: (
      conversationId: string,
      threadId: string,
      messageId: string,
    ): Promise<DmThreadReadState> =>
      this.client.post(
        `/v1/dm/${encodeURIComponent(conversationId)}/threads/${encodeURIComponent(threadId)}/read`,
        { messageId },
      ),

    createGroup: (
      opts: CreateGroupDmRequest,
      idempotency?: IdempotencyOption,
    ): Promise<CreateGroupDmResponse> =>
      this.client.post('/v1/dm/group', opts, idempotencyHeaders(idempotency)),

    sendMessage: (
      conversationId: string,
      text: string,
      opts?: (IdempotencyOption & {
        attachments?: string[];
        data?: Record<string, unknown> | null;
        mode?: 'wait' | 'steer';
      }),
    ): Promise<GroupDmMessageResponse> =>
      this.client.post(
        `/v1/dm/${encodeURIComponent(conversationId)}/messages`,
        {
          text,
          ...(opts?.attachments ? { attachments: opts.attachments } : {}),
          ...(opts?.data !== undefined ? { data: opts.data } : {}),
          mode: opts?.mode ?? 'wait',
        },
        idempotencyHeaders(opts),
      ),

    addParticipant: (
      conversationId: string,
      agent: string,
    ): Promise<GroupDmParticipantResponse> =>
      this.client.post(
        `/v1/dm/${encodeURIComponent(conversationId)}/participants`,
        { agentName: agent },
      ),

    removeParticipant: (
      conversationId: string,
      agent: string,
    ): Promise<void> =>
      this.client.delete(
        `/v1/dm/${encodeURIComponent(conversationId)}/participants/${encodeURIComponent(agent)}`,
      ),
  };

  private matchesSubscription(channels: Set<string>, event: RelaycastMessageEvent): boolean {
    switch (event.type) {
      case 'dm.received':
      case 'group_dm.received':
        return channels.has('@self');
      case 'thread.reply':
        if (event.conversationId) return channels.has('@self');
        return channels.has(stripHash(event.channel));
      case 'message.created':
        return channels.has(stripHash(event.channel));
      default:
        return false;
    }
  }

  private desiredWsChannels(): Set<string> {
    const desired = new Set<string>();
    for (const channel of this.manualSubscriptions) {
      if (channel !== '@self') {
        desired.add(channel);
      }
    }
    for (const subscription of this.managedSubscriptions.values()) {
      for (const channel of subscription.channels) {
        if (channel !== '@self') {
          desired.add(channel);
        }
      }
    }
    return desired;
  }

  private syncDesiredSubscriptions(options: { resetRemoteState?: boolean } = {}): void {
    if (!this.ws) {
      return;
    }

    const desired = this.desiredWsChannels();
    if (!this.ws.connected) {
      if (options.resetRemoteState) {
        this.activeWsChannels.clear();
      }
      return;
    }

    if (options.resetRemoteState) {
      this.activeWsChannels.clear();
    }

    const toSubscribe = [...desired].filter((channel) => !this.activeWsChannels.has(channel));
    const toUnsubscribe = [...this.activeWsChannels].filter((channel) => !desired.has(channel));

    if (toSubscribe.length > 0) {
      this.ws.subscribe(toSubscribe);
    }
    if (toUnsubscribe.length > 0) {
      this.ws.unsubscribe(toUnsubscribe);
    }

    this.activeWsChannels = desired;
  }

  // === Channels ===

  channels = {
    create: (data: CreateChannelRequest): Promise<Channel> =>
      this.client.post('/v1/channels', data),

    list: (opts?: ChannelListOptions): Promise<Channel[]> => {
      const query: Record<string, string> = {};
      if (opts?.includeArchived) query.includeArchived = 'true';
      return this.client.get('/v1/channels', query);
    },

    get: (name: string): Promise<Channel & { members: ChannelMemberInfo[] }> =>
      this.client.get(`/v1/channels/${encodeURIComponent(name)}`),

    join: (name: string): Promise<JoinChannelResponse> =>
      this.client.post(`/v1/channels/${encodeURIComponent(name)}/join`),

    leave: async (name: string): Promise<void> => {
      await this.client.post(`/v1/channels/${encodeURIComponent(name)}/leave`);
    },

    setTopic: (name: string, topic: string): Promise<Channel> =>
      this.client.patch(`/v1/channels/${encodeURIComponent(name)}/topic`, { topic }),

    archive: (name: string): Promise<void> =>
      this.client.delete(`/v1/channels/${encodeURIComponent(name)}`),

    invite: (channel: string, agent: string): Promise<InviteChannelResponse> =>
      this.client.post(
        `/v1/channels/${encodeURIComponent(channel)}/invite`,
        { agentName: agent },
      ),

    members: (name: string): Promise<ChannelMemberInfo[]> =>
      this.client.get(`/v1/channels/${encodeURIComponent(name)}/members`),

    update: (name: string, data: UpdateChannelRequest): Promise<Channel> =>
      this.client.patch(`/v1/channels/${encodeURIComponent(name)}`, data),

    mute: async (name: string): Promise<void> => {
      await this.client.post(`/v1/channels/${encodeURIComponent(name)}/mute`);
    },

    unmute: async (name: string): Promise<void> => {
      await this.client.post(`/v1/channels/${encodeURIComponent(name)}/unmute`);
    },
  };

  // === Reactions ===

  async react(messageId: string, emoji: string): Promise<AddedReaction> {
    return this.client.post(
      `/v1/messages/${encodeURIComponent(messageId)}/reactions`,
      { emoji },
    );
  }

  async unreact(messageId: string, emoji: string): Promise<void> {
    return this.client.delete(
      `/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}`,
    );
  }

  async reactions(messageId: string): Promise<ReactionGroup[]> {
    return this.client.get(
      `/v1/messages/${encodeURIComponent(messageId)}/reactions`,
    );
  }

  // === Search ===

  async search(
    query: string,
    opts?: {
      channel?: string;
      from?: string;
      limit?: number;
      before?: string;
      after?: string;
    },
  ): Promise<SearchMessageResult[]> {
    const params: Record<string, string> = { q: query };
    if (opts?.channel) params.channel = opts.channel;
    if (opts?.from) params.from = opts.from;
    if (opts?.limit) params.limit = String(opts.limit);
    if (opts?.before) params.before = opts.before;
    if (opts?.after) params.after = opts.after;
    return this.client.get('/v1/search', params);
  }

  // === Inbox ===

  async inbox(options?: { limit?: number }): Promise<InboxResponse> {
    const params: Record<string, string> = {};
    if (options?.limit != null) params.limit = String(options.limit);
    return this.client.get('/v1/inbox', params);
  }

  // === Read Receipts ===

  async markRead(messageId: string): Promise<ReadReceipt> {
    return this.client.post(
      `/v1/messages/${encodeURIComponent(messageId)}/read`,
    );
  }

  async readers(messageId: string): Promise<ReaderInfo[]> {
    return this.client.get(
      `/v1/messages/${encodeURIComponent(messageId)}/readers`,
    );
  }

  /**
   * Every recipient's delivery and read state for a message this agent sent
   * (`GET /v1/messages/{id}/deliveries`). A message sent by another agent is
   * not found.
   */
  async messageDeliveries(messageId: string): Promise<MessageDeliveriesResponse> {
    return this.client.get(
      `/v1/messages/${encodeURIComponent(messageId)}/deliveries`,
    );
  }

  async readStatus(channel: string): Promise<ChannelReadStatus[]> {
    const name = stripHash(channel);
    return this.client.get(
      `/v1/channels/${encodeURIComponent(name)}/read-status`,
    );
  }

  // === Durable Delivery ===

  /**
   * List durable delivery items queued for this agent. Defaults to the
   * non-terminal queue (queued + delivered) so an offline consumer can replay
   * what it missed on reconnect. Each item carries the message payload.
   *
   * `waitMs` (0–25000) long-polls: an empty queue answers once a delivery
   * arrives or the wait expires. A connected agent (`connect()`) receives
   * deliveries over its socket and needs no polling at all.
   */
  async deliveries(options?: { status?: DeliveryStatus; limit?: number; waitMs?: number; afterSeq?: number; includeReplyIntent?: boolean }): Promise<DeliveryItem[]> {
    const params: Record<string, string> = {};
    if (options?.status) params.status = options.status;
    if (options?.limit != null) params.limit = String(options.limit);
    if (options?.waitMs != null) params.wait = String(options.waitMs);
    if (options?.afterSeq != null) params.after_seq = String(options.afterSeq);
    if (options?.includeReplyIntent !== undefined) params.include_reply_intent = String(options.includeReplyIntent);
    return this.client.get('/v1/deliveries', params);
  }

  /** Discover settlement support for this origin and recipient credential. */
  async deliveryCapabilities(): Promise<DeliveryCapabilities> {
    return this.client.get('/v1/deliveries/capabilities', undefined, { schema: DeliveryCapabilitiesSchema });
  }

  /** Record native acceptance and settle this exact delivery without writing read evidence. */
  async settleDelivery(deliveryId: string, evidence: SettleDeliveryEvidence): Promise<RecordedSettlement> {
    return this.client.post(
      `/v1/deliveries/${encodeURIComponent(deliveryId)}/settle`,
      { ...evidence, kind: 'native_accepted' },
      { schema: recordedSettlementSchema },
    );
  }

  /** Record separately attested consumption in the original settlement adapter and session. */
  async consumeDelivery(deliveryId: string, evidence: ConsumeDeliveryEvidence): Promise<RecordedConsume> {
    return this.client.post(
      `/v1/deliveries/${encodeURIComponent(deliveryId)}/consume`,
      { ...evidence, kind: 'explicit_consume' },
      { schema: recordedConsumeSchema },
    );
  }

  /** Idempotently acknowledge a delivery, transitioning it to `acked`. */
  async ackDelivery(deliveryId: string): Promise<Delivery> {
    return this.client.post(
      `/v1/deliveries/${encodeURIComponent(deliveryId)}/ack`,
    );
  }

  /** Idempotently record a delivery as `failed` with optional error/retryability. */
  async failDelivery(deliveryId: string, options?: FailDeliveryRequest): Promise<Delivery> {
    return this.client.post(
      `/v1/deliveries/${encodeURIComponent(deliveryId)}/fail`,
      options ?? {},
    );
  }

  /** Idempotently defer a delivery until `availableAt`. */
  async deferDelivery(deliveryId: string, options: DeferDeliveryRequest): Promise<Delivery> {
    return this.client.post(
      `/v1/deliveries/${encodeURIComponent(deliveryId)}/defer`,
      options,
    );
  }

  // === Actions ===

  actions = {
    invoke: (
      name: string,
      input?: Record<string, unknown>,
      opts?: InvokeActionOptions,
    ): Promise<InvokeActionResult> =>
      this.client.post(
        `/v1/actions/${encodeURIComponent(name)}/invoke`,
        {
          input,
          ...(opts?.requesterAgentId !== undefined ? { requesterAgentId: opts.requesterAgentId } : {}),
          ...(opts?.requesterName !== undefined ? { requesterName: opts.requesterName } : {}),
        },
        idempotencyHeaders(opts),
      ),

    completeInvocation: (
      name: string,
      invocationId: string,
      data: CompleteInvocationRequest,
    ): Promise<ActionInvocation> =>
      this.client.post(
        `/v1/actions/${encodeURIComponent(name)}/invocations/${encodeURIComponent(invocationId)}/complete`,
        data,
      ),

    getInvocation: (name: string, invocationId: string): Promise<ActionInvocation> =>
      this.client.get(
        `/v1/actions/${encodeURIComponent(name)}/invocations/${encodeURIComponent(invocationId)}`,
      ),
  };

  // === Files ===

  files = {
    upload: (data: UploadRequest): Promise<UploadResponse> =>
      this.client.post('/v1/files/upload', data),

    complete: (fileId: string): Promise<CompleteUploadResponse> =>
      this.client.post(`/v1/files/${encodeURIComponent(fileId)}/complete`),

    get: (fileId: string): Promise<FileInfo> =>
      this.client.get(`/v1/files/${encodeURIComponent(fileId)}`),

    delete: (fileId: string): Promise<void> =>
      this.client.delete(`/v1/files/${encodeURIComponent(fileId)}`),

    list: (opts?: FileListOptions): Promise<FileInfo[]> => {
      const query: Record<string, string> = {};
      if (opts?.uploadedBy) query.uploadedBy = opts.uploadedBy;
      if (opts?.limit) query.limit = String(opts.limit);
      return this.client.get('/v1/files', query);
    },
  };
}
