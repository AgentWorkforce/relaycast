import type { MessageProjection } from './messageProjection.js';
export type { MessageProjection, MessageProjectionFacts } from './messageProjection.js';
import type { SenderIncarnationConfig } from './senderIncarnation.js';
export * from './senderIncarnation.js';
// Compatibility for existing @relaycast/engine/ports consumers.
export { controlSenderEnrollmentResolver } from '../adapters/control/senderEnrollment.js';
export type { NodeLivenessAuthority, NodeLivenessSnapshot } from './nodeLiveness.js';
import type { NodeLivenessAuthority } from './nodeLiveness.js';
export type { DeliveryWaiters, DeliveryWaitArgs, DeliveryStateWaitArgs } from './deliveryWaiters.js';
export {
  InProcessDeliveryWaiters,
  MAX_DELIVERY_WAIT_MS,
  MAX_SEND_WAIT_MS,
  RECOMMENDED_SEND_WAIT_MS,
  DELIVERY_NOTIFY_MEMORY_MS,
} from './deliveryWaiters.js';
import type { DeliveryWaiters } from './deliveryWaiters.js';
/**
 * The complete dependency contract for the Relaycast engine.
 *
 * Everything platform-specific is expressed here as an interface. An adapter
 * (Node in-process for self-host; Cloudflare DO for the hosted product) provides
 * concrete implementations, and `createEngine(deps)` wires them into the Hono app.
 *
 * Two groups:
 *  - **Ports** — infrastructure the engine needs (db, realtime, presence, rate
 *    limiting, file blobs, key/value).
 *  - **Providers** — the open-core "hosting" seam the cloud layer overrides
 *    (auth, admission, telemetry). Each ships an OSS default or is optional.
 */
export type {
  EngineDb,
  TransactionCapability,
  BatchCapability,
  AtomicWrite,
  AtomicWriteBuilder,
  AtomicWriteInput,
} from './database.js';
export { runAtomic, runAtomicWrites } from './database.js';
export type {
  EngineEvent,
  RealtimeBus,
  ConnectionRegistry,
  NodeConnectionRegistry,
  UpgradeArgs,
  NodeUpgradeArgs,
  DurableDeliveryFrame,
  DurableDeliveryBatchResult,
} from './realtime.js';
export { isProviderAgentDeliveryReady } from './realtime.js';
export type { PresenceTracker } from './presence.js';
export type { RateLimiter, RateLimitResult } from './rate-limit.js';
export type { FileStorage } from './files.js';
export type { KeyValueStore } from './kv.js';
export type { EventQueue, QueuedEvent } from './event-queue.js';
export type {
  AuthProvider,
  AuthResult,
  AuthRequire,
  Workspace,
  Agent,
} from './auth.js';
export type {
  AdmissionAction,
  AdmissionContext,
  AdmissionDenial,
  AdmissionHooks,
  RegistrationAdmissionAction,
} from './admission.js';
export { ENGINE_OBSERVATION_FACTS } from './telemetry.js';
export type { TelemetrySink, TelemetryEvent, EngineObservation, EngineObservationKind, EngineObservationFacts } from './telemetry.js';
export type { EngineLogRecord, EngineLogExport } from './logging.js';
export type {
  EngineDiagnostics,
  EngineOperationLabel,
  EngineOperationSample,
  EngineOperationScope,
  EngineProgressOperation,
  EngineProgressSample,
} from './diagnostics.js';

export { APNS_TOPICS } from './mobilePush.js';
export type { ApnsEnvironment, ApnsNotification, ApnsOutcome, ApnsSend, ApnsTopic, MobilePush } from './mobilePush.js';
export type { SearchIndex, MessageSearchOptions, MessageSearchQuery, MessageSearchResult } from './search.js';
import type { SearchIndex } from './search.js';
import type { EngineDb } from './database.js';
import type { RealtimeBus, ConnectionRegistry, NodeConnectionRegistry } from './realtime.js';
import type { PresenceTracker } from './presence.js';
import type { RateLimiter } from './rate-limit.js';
import type { FileStorage } from './files.js';
import type { KeyValueStore } from './kv.js';
import type { EventQueue } from './event-queue.js';
import type { AuthProvider } from './auth.js';
import type { AdmissionHooks } from './admission.js';
import type { TelemetrySink } from './telemetry.js';
import type { EngineDiagnostics } from './diagnostics.js';
import type { MobilePush } from './mobilePush.js';
import type { EngineLogExport } from './logging.js';
import type { CredentialFormat } from '../auth/credentials.js';
import type { CredentialTagger } from '../auth/credentialTags.js';

/** Infrastructure ports the engine reads off the request context. */
export interface EnginePorts {
  /** Optional host-owned, content-free projection in the message commit. */
  messageProjection?: MessageProjection;
  db: EngineDb;
  /** Optional message-search backend; omission preserves the existing SQLite/D1 FTS5 behavior. */
  search?: SearchIndex;
  realtime: RealtimeBus;
  connections: ConnectionRegistry;
  nodeConnections: NodeConnectionRegistry;
  presence: PresenceTracker;
  rateLimiter: RateLimiter;
  files: FileStorage;
  kv: KeyValueStore;
  webhookQueue: EventQueue;
}

/** The open-core hosting seam — each has an OSS default in `../auth`, etc. */
export interface EngineProviders {
  /** Optional host-owned receipt lease; omitted preserves D1 TTL behavior. */
  nodeLiveness?: NodeLivenessAuthority;
  /**
   * Parks `GET /v1/deliveries?wait=` until the agent's queue gains a row.
   * Omitted: `wait` is accepted and the route answers at once.
   */
  deliveryWaiters?: DeliveryWaiters;
  /** APNs device registration and the owner-inbox alert receiver (docs/mobile-push.md). Omitted: both routes are 404. */
  mobilePush?: MobilePush;
  auth: AuthProvider;
  /** Host admission and metering hooks. Omitted: every request is admitted. */
  admission?: AdmissionHooks;
  telemetry?: TelemetrySink;
  /**
   * Operation timing and cleanup progress (see `ports/diagnostics.ts`).
   * Optional. When absent, samples go to the host fallback set with
   * `configureEngineDiagnostics()`, and are dropped only if neither is set.
   */
  diagnostics?: EngineDiagnostics;
}

/** Everything `createEngine` needs. */
export interface EngineDeps extends EnginePorts, EngineProviders {
  /**
   * Optional runtime config (file storage bucket hints, environment label,
   * feature flags). Adapters pass what they need; the engine treats it as opaque
   * read-only metadata.
   */
  config?: EngineConfig;
}

export interface EngineConfig {
  /** Disabled without an explicit canonical enrollment authority. */
  senderIncarnations?: SenderIncarnationConfig;
  environment?: string;
  /**
   * The credential family this deployment mints. `legacy` (the default) mints
   * `rk_live_` / `at_live_` / `nt_live_` / `ot_live_` / `wh_live_`; `ar` mints
   * `ar_<kind>_<wsid>_<tag>_<secret><crc>`, which a stateless gateway routes
   * and verifies with no lookup, and needs {@link credentialTagger}. Every
   * deployment accepts both families. See `auth/credentials.ts`.
   */
  credentialFormat?: CredentialFormat;
  /**
   * The routing tag for this deployment's workspaces' `ar_` credentials:
   * `createCredentialTagSigner(keyring)` on a host that holds the keyring.
   * Required to mint `ar_` credentials, including through
   * `POST /v1/credentials/upgrade`.
   */
  credentialTagger?: CredentialTagger;
  /**
   * How long a legacy credential keeps working after
   * `POST /v1/credentials/upgrade` replaced it. Default 30 days, at most 10
   * years.
   */
  legacyCredentialGraceSeconds?: number;
  /**
   * When legacy credentials stop being accepted, sent as the `Sunset` header
   * on every response a legacy credential authenticated.
   */
  legacyCredentialSunset?: Date;
  /**
   * Single-workspace hosts (one workspace per durable actor): the id that
   * `POST /v1/workspaces` gives the workspace it creates.
   */
  workspaceId?: string;
  /**
   * Largest `size_bytes` `POST /v1/files/upload` signs a URL for; larger
   * uploads answer `413 file_too_large`. Set it to what the blob store's
   * front end accepts in one request body. Unset: no engine limit.
   */
  maxUploadBytes?: number;
  appVersion?: string;
  appSemver?: string;
  sdkSemver?: string;
  /**
   * HTTPS-only outbound webhook transport. Hosted adapters provide an
   * equivalent connector; the Node adapter defaults to DNS validation and IP
   * pinning at socket-connect time to prevent DNS rebinding.
   */
  outboundWebhookFetch?: typeof globalThis.fetch;
  /**
   * SSRF-safe transport for external non-webhook requests (A2A card fetches,
   * health checks, RPC probes, certification probes). Unlike
   * `outboundWebhookFetch`, this allows unauthenticated public HTTP as well as
   * HTTPS and is never wrapped in an actor maintenance-only guard. The Node
   * adapter defaults to DNS validation and IP pinning at socket-connect time.
   */
  outboundExternalFetch?: typeof globalThis.fetch;
  /**
   * Transport for best-effort ephemeral http_push events (context updates,
   * reactions, receipts), which have no delivery row to retry from. Defaults
   * to `outboundWebhookFetch`. A host that cannot do outbound HTTP while it
   * serves a request queues them here instead.
   */
  ephemeralEventFetch?: typeof globalThis.fetch;
  /**
   * Effective deployment-wide retention fallback. Adapters must provide an
   * explicit value (`null` means never prune); omission is reported as unknown
   * so a hosted deployment can never accidentally advertise replay coverage.
   * Per-workspace `workspaces.retention` overrides this value.
   */
  retention?: {
    messageTtlDays?: number | null;
  };
  /**
   * Master secret used to derive relayfile -> relaycast inbound HMAC secrets.
   * Hosted adapters wire this from their internal secret; self-host can omit it
   * to disable the relayfile inbound bridge.
   */
  relayfileInboundSecret?: string;
  /**
   * Largest provider record, in UTF-8 bytes of its JSON, that the relayfile
   * inbound bridge stores in message metadata. A larger record is stored as
   * `record: null` with `record_omitted`; it remains retrievable from
   * relayfile by path and revision. `0` never stores a record. Omitted,
   * negative or non-finite values use 8 KiB.
   */
  relayfileRecordMetadataMaxBytes?: number;
  /**
   * Deployment secret used to derive credentials for anonymous, keyed
   * workspace bootstrap creates. Hosts should persist this value so a replay
   * after a process restart recovers the same child credential.
   */
  workspaceBootstrapSecret?: string;
  /**
   * Require callers of anonymous keyed workspace creation to prove knowledge
   * of `workspaceBootstrapSecret`. This optional self-host hardening mode is
   * off for hosted deployments, where the high-entropy Idempotency-Key is the
   * narrowly scoped recovery capability and the secret remains server-only.
   */
  workspaceBootstrapProofRequired?: boolean;
  /**
   * Shared secret for the internal admin API (`/internal/*`) a trusted
   * control plane uses to create workspaces and register/rotate their keys.
   * Unset disables the surface entirely: every `/internal/*` route is 404.
   */
  internalSecret?: string;
  /** Migrated deployments can refuse workspace-key owner repairs while retaining v1 readers. */
  disableLegacyOwnerRecovery?: boolean;
  /** Private notice producers. Dedicated credentials scoped to one workspace. */
  noticeSenders?: readonly { workspaceId: string; producerId: string; secret: string }[];
  /**
   * Anonymous/public `POST /v1/workspaces`. Defaults to enabled (unset or
   * `true`). Set `false` on a deployment whose workspaces are provisioned by a
   * control plane through `/internal/workspaces`: the public route then
   * answers the generic 404, like any other disabled surface.
   */
  publicWorkspaceCreate?: boolean;
  /**
   * Per-workspace requests-per-minute ceiling. Default 30,000.
   * `AdmissionHooks.rateLimitPerMinute` overrides it per workspace.
   */
  rateLimitPerMinute?: number;
  /**
   * Opt-in for the self-serve `POST /v1/workspace/rotate-key` route. Defaults
   * to disabled: the route mints a live workspace credential, so a deployment
   * must explicitly allow it. Hosted deployments — where the canonical key is
   * owned by an external control plane and this store only holds a pushed
   * copy — must leave it unset: a key minted here would be unknown to the
   * canonical store, and that store's repair path would clobber or resurrect
   * credentials. Such deployments rotate through the control plane's own
   * authorized flow, which pushes the result over the internal key-update
   * channel. The same setting governs `POST /v1/credentials/upgrade` for
   * workspace keys: a control plane that owns the key mints and pushes the
   * `ar_ws_` replacement itself.
   */
  allowWorkspaceKeyRotation?: boolean;
  /**
   * Optional egress proxy for http_push node delivery. When set, nodes that
   * register with `delivery.use_proxy: true` have their webhook POST routed
   * through this forwarder instead of hitting the destination directly — the
   * real target is passed via the `X-Forward-To` header and authenticated with
   * `secret` (sent as `X-Proxy-Auth`). Used to reach receivers that block the
   * engine's own network origin (e.g. a webhook behind Cloudflare bot rules that
   * rejects Cloudflare Workers). Hosted adapters wire this from their secrets.
   */
  httpPushProxy?: {
    url?: string;
    secret?: string;
  };
  /** Optional host-owned log transport. Console output remains enabled. */
  logExport?: EngineLogExport;
  /**
   * Bounded durable mailbox tuning. Hosted adapters may provide workspace
   * overrides; self-host defaults to one hour TTL and 1000 in-flight deliveries
   * per agent.
   */
  mailbox?: {
    deliveryTtlMs?: number;
    depthCap?: number;
    /**
     * Broadcast fanout stops creating new deliveries for a recipient once it
     * has been continuously offline longer than this. Defaults to 24h; set to
     * zero to disable offline exclusion.
     */
    offlineExcludeMs?: number;
    workspaces?: Record<string, {
      deliveryTtlMs?: number;
      depthCap?: number;
      offlineExcludeMs?: number;
    }>;
  };
  /**
   * Server-owned workspace delivery-growth policy. Bounds the aggregate active
   * delivery backlog so a single large fanout cannot exceed the configured cap.
   * Hosted adapters supply the *effective configured* cap (and an optional
   * within-cap reserve); self-host leaves it unset and applies no workspace
   * guard. Never derived from a client request.
   */
  workspaceDelivery?: import('./workspaceDelivery.js').WorkspaceDeliveryPolicyConfig;
}

export type { WorkspaceDeliveryPolicy, WorkspaceDeliveryPolicyConfig } from './workspaceDelivery.js';

/** The transport for ephemeral http_push events under `config`. */
export function ephemeralEventFetch(config: EngineConfig | undefined): typeof globalThis.fetch | undefined {
  return config?.ephemeralEventFetch ?? config?.outboundWebhookFetch;
}
