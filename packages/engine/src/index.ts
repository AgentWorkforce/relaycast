export { configureNodeLiveness, inspectNodeLiveness } from './engine/nodeLiveness.js';
export type { NodeLivenessAuthority, NodeLivenessSnapshot } from './ports/nodeLiveness.js';
export {
  InProcessDeliveryWaiters,
  MAX_DELIVERY_WAIT_MS,
  MAX_SEND_WAIT_MS,
  RECOMMENDED_SEND_WAIT_MS,
  DELIVERY_NOTIFY_MEMORY_MS,
  type DeliveryWaiters,
  type DeliveryWaitArgs,
  type DeliveryStateWaitArgs,
} from './ports/deliveryWaiters.js';
export const SERVER_VERSION = '0.1.0' as const;

// The engine factory + the Hono Env type consumers extend.
export { createEngine } from './engine.js';
export type { AppEnv, AppVariables, EngineRuntime } from './env.js';

// The full dependency contract: ports + providers + config.
export type {
  EngineDeps,
  EnginePorts,
  EngineProviders,
  EngineConfig,
  EngineLogRecord,
  EngineLogExport,
  EngineDb,
  EngineEvent,
  RealtimeBus,
  ConnectionRegistry,
  UpgradeArgs,
  PresenceTracker,
  RateLimiter,
  RateLimitResult,
  FileStorage,
  KeyValueStore,
  EventQueue,
  QueuedEvent,
  AuthProvider,
  AuthResult,
  AuthRequire,
  Workspace,
  Agent,
  AdmissionAction,
  AdmissionContext,
  AdmissionDenial,
  AdmissionHooks,
  RegistrationAdmissionAction,
  TelemetrySink,
  TelemetryEvent,
} from './ports/index.js';

// The one filter that decides what a scoped observer token may see on the
// workspace stream. A realtime adapter that fans events out to observer sockets
// must apply it per socket — the Cloudflare stream lives outside this package.
export { observerAllowsEvent, type ObserverToken } from './engine/observerToken.js';

// Registration admission a host wires into its own node-control transport so
// `agent.register` frames are admitted like the HTTP registration routes.
export {
  createRegistrationAdmission,
  type RegistrationAdmission,
} from './engine/registrationAdmission.js';

// OSS default providers (self-host). Cloud injects its own.
export { SqliteApiKeyAuthProvider, hashToken } from './auth/index.js';
export { createCredentialTagSigner, parseCredentialKeyring } from './auth/credentialTags.js';
export type { CredentialKeyring, CredentialTagSigner, CredentialTagger } from './auth/credentialTags.js';
export { NoopTelemetrySink } from './providers/noop-telemetry.js';
export {
  CollectorTelemetrySink,
  createCollectorTelemetrySink,
  COLLECTOR_TELEMETRY_DEFAULTS,
  CollectorConfigError,
  validateCollectorIdentity,
  resolveTelemetryDestination,
  TELEMETRY_DESTINATIONS,
  BEARER_TOKEN_PATTERN,
  type CollectorConfigErrorCode,
  type CollectorTelemetrySinkOptions,
  type CollectorTelemetryStats,
  type TelemetryDestination,
} from './providers/collector-telemetry.js';
export {
  EXPORT_ENVELOPE_VERSION,
  ANALYTICS_FIELD_RULES,
  ANALYTICS_EVENT_FIELDS,
  ANALYTICS_DROPPED_FIELDS,
  REGISTERED_ORIGIN_APPS,
  REGISTERED_ORIGIN_ACTOR_TYPES,
  REGISTERED_ORIGIN_CLIENTS,
  REGISTERED_ERROR_NAMES,
  REGISTERED_ERROR_CODES,
  isOpaqueId,
  projectObservation,
  projectException,
  validateExportEvent,
  workspaceIdOf,
  exportProperties,
  EXPORT_EVENT_SCOPES,
  type AnalyticsFieldRule,
  type ExportEvent,
  type ExportEventScope,
  type ExportEventInvalidReason,
  type ExportIdentity,
  type ExportOrigin,
} from './telemetry/exportEnvelope.js';
export { utf8Bytes, wireEventBytes, WIRE_BATCH_FRAME_BYTES } from './telemetry/httpTransport.js';
export {
  configureEngineDiagnostics,
  currentEngineOperation,
  engineOperationOf,
  runWithEngineDiagnostics,
} from './lib/engineDiagnostics.js';
export {
  isValidStandardWebhookSecret,
  signStandardWebhook,
  verifyStandardWebhook,
} from './lib/standardWebhook.js';

// Database helpers + schema for adapters and migrations.
export { getDb, healthCheck as dbHealthCheck } from './db/index.js';
export type { Db } from './db/index.js';
export * as schema from './db/schema.js';
// Every adapter must brand its drizzle SQLite handle (the cloud D1 adapter included).
export { brandSqliteEngineDb } from './adapters/sqlite-handle.js';
// Binds engine table references (db/tables.ts) to a dialect, once per process.
// brandSqliteEngineDb already binds 'sqlite'; an adapter that does not brand
// through it (the cloud D1 adapter included) must call bindSchema itself before
// the engine touches any table.
export { bindSchema, currentSchemaDialect } from './db/tables.js';

// Webhook delivery + scheduled-task helpers adapters wire to their queue/cron.
export { deliverEvent } from './engine/eventDelivery.js';
export {
  resolveWorkspaceDeliveryPolicy,
  resolveWorkspaceDeliveryPolicyFor,
  workspaceGrowthLimit,
  workspaceActiveDepthSql,
  WorkspaceDeliveryCapacityError,
} from './engine/workspaceDeliveryPolicy.js';
export type {
  WorkspaceDeliveryPolicy,
  WorkspaceDeliveryPolicyConfig,
  DeliveryAudience,
} from './engine/workspaceDeliveryPolicy.js';
export { runA2aHealthChecks } from './engine/a2a-health.js';

// Node delivery redrive: queue/cron-backed deployments call this from a
// scheduled handler to retry queued node deliveries (http_push and ws-node)
// whose `next_attempt_at` is due (or was never stamped). The Node adapter wires
// the same helper to its local maintenance interval for self-hosted runtimes.
// `sweepDueHttpPushDeliveries` is a deprecated alias kept for hosts (relaycast-
// cloud) that still import the old name.
export { sweepDueNodeDeliveries, sweepDueHttpPushDeliveries } from './routes/deliveryRouting.js';
export { sweepExpiredDeliveries, sweepUnreachableDeliveries } from './routes/deliveryRouting.js';
// Mention-index catch-up for 0075. `sweepExpiredDeliveries` advances it one
// batch per call; hosts whose rotation reaches that sweep rarely can drive it
// directly (bounded, idempotent, returns rows copied; 0 once complete).
export { backfillMessageMentionFts, MESSAGE_MENTION_BACKFILL_BATCH } from './engine/inbox.js';
export { deliverPendingToNode } from './engine/delivery.js';
export { handleNodeReconnect } from './node-reconnect.js';
export { handleAgentDisconnect } from './agent-disconnect.js';
export { drainNodeInvocations, sweepTimedOutInvocations } from './node-invocations.js';
// Message-trigger coalescing: hosts run the sweep on a timer and when the
// `triggerWake` port asks, so a burst's trailing batch is delivered.
export {
  sweepDueTriggerBuffers,
  nextTriggerFlushAt,
  TRIGGER_COALESCE_DEFAULTS,
  type TriggerWake,
  type TriggerActionInput,
  type TriggerBatchInfo,
  type TriggerMessageInput,
  type SweepTriggerBuffersOptions,
  type SweepTriggerBuffersReport,
} from './engine/trigger.js';
export {
  AGENT_LIVENESS_TTL_MS,
  AGENT_NAME_MAX_LENGTH,
  AGENT_NAME_PATTERN,
  assertRegistrableAgentName,
  canonicalizeAgentName,
  effectiveAgentStatus,
  sweepStaleAgents,
  validateAgentName,
} from './engine/agent.js';
export type { SweepTimedOutInvocationsOptions } from './node-invocations.js';
export { handleNodeControlMessage } from './engine/node.js';
export type { HandleNodeControlMessageArgs, NodeSocketLike } from './engine/node.js';

// `pending_events` outbox primitives for queue-backed deployments: the queue
// consumer settles rows (`completeEvent` / `failEvent` / `rescheduleEvent`)
// and a scheduled sweep re-enqueues lost ones (`sweepPendingEvents`) and
// prunes settled ones (`cleanupOldEvents`).
export {
  enqueueEvent,
  claimDueEvents,
  completeEvent,
  failEvent,
  rescheduleEvent,
  sweepPendingEvents,
  cleanupOldEvents,
} from './engine/eventQueue.js';
export type { ClaimedEvent, SweptEvent } from './engine/eventQueue.js';

// Retention pruning: bounded-batch deletion of expired messages, settled
// deliveries, message logs, and orphaned read receipts. The Node adapter runs
// it on the outbox cleanup cadence; queue-backed deployments call it from a
// scheduled handler.
export {
  pruneExpired,
  resolveEffectiveMessageRetention,
  DEFAULT_DELIVERY_TTL_DAYS,
  DEFAULT_MESSAGE_LOG_TTL_DAYS,
  DEFAULT_WORKSPACE_EVENT_TTL_DAYS,
} from './engine/retention.js';
export type { PruneOptions, PruneResult, RetentionDefaults } from './engine/retention.js';
export type { RetentionCursorStore, RowidRetentionState } from './engine/rowidRetention.js';
export type { WorkspaceRetentionSettings } from './db/schema.js';

// Whole-workspace expiry is opt-in at creation and uses only the stored,
// non-null deadline as its deletion predicate. Hosts may call this from cron;
// the Node adapter also runs it on its local maintenance interval. Blob cleanup
// is a durable post-commit outbox: hosts must drain it from the same schedule.
export {
  reapExpiredWorkspaces,
  reapWorkspace,
  drainFileCleanup,
  getWorkspaceExpiry,
  DEFAULT_WORKSPACE_REAP_LIMIT,
  DEFAULT_FILE_CLEANUP_LIMIT,
} from './engine/workspace.js';

// Expiry is enforced at authentication, not just by the reap. Hosts that
// compose their own credential paths reuse these so an expired workspace stays
// rejected whatever provider resolved it.
export {
  isWorkspaceExpired,
  authenticateUnexpired,
  workspaceExpiredAuthResult,
  WORKSPACE_EXPIRED_CODE,
  WORKSPACE_EXPIRED_MESSAGE,
} from './auth/workspaceExpiry.js';

// Durable workspace event log (observer plane): append + cursor reads over
// `workspace_events`, and the shared append+stamp+publish helper used by every
// workspace stream call site.
export {
  appendWorkspaceEvent,
  appendAndPublishWorkspaceEvent,
  listWorkspaceEvents,
  WORKSPACE_EVENT_LIST_DEFAULT_LIMIT,
  WORKSPACE_EVENT_LIST_MAX_LIMIT,
} from './engine/workspaceEvents.js';
export type { WorkspaceEventInput, WorkspaceEventRecord } from './engine/workspaceEvents.js';

// ID generation.
export {
  generateId,
  getSnowflakeGenerator,
  snowflakeIdLowerBound,
  SnowflakeGenerator,
} from './engine/snowflake.js';

export {
  dispatchA2aEgress,
  sweepPendingA2aEgress,
  cleanupA2aEgress,
  cleanupDirectDmIdempotency,
  A2A_EGRESS_RETRY_WINDOW_MS,
} from './engine/a2aEgress.js';
