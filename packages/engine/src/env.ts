import type { WorkloadPrincipal } from './auth/workload.js';
import type { workspaces, agents, nodes, observerTokens } from './db/tables.js';
import type { Logger } from './lib/logger.js';
import type { AdmissionDenial } from './ports/admission.js';
import type { SubscriptionMatcher } from './engine/eventSubscription.js';
import type { AgentDeviceStamp } from './ports/auth.js';
import type {
  EngineDb,
  EnginePorts,
  EngineProviders,
  EngineConfig,
} from './ports/index.js';

/**
 * The runtime dependency bundle injected into every request. An adapter
 * constructs this once (Node in-process for self-host; Cloudflare DO for the
 * hosted product) and `createEngine` stashes it on the Hono context so engine
 * code reads infrastructure off `c.get('engine')` instead of `c.env.*` bindings.
 */
export interface EngineRuntime extends EnginePorts, EngineProviders {
  telemetry: NonNullable<EngineProviders["telemetry"]>;
  config: EngineConfig;
}

/** Hono context variables set by middleware. */
export interface AppVariables {
  workloadSender?: WorkloadPrincipal;
  /** Exact validated signed UTF-8 JSON, captured before admission parsing. */
  senderRawBody?: string;
  workspace: typeof workspaces.$inferSelect;
  agent: typeof agents.$inferSelect | undefined;
  /**
   * The device `agent` authenticated as, when it presented one of its
   * per-device tokens (engine/agentDevice.ts); undefined for its shared token
   * and every other principal. Server-owned: sends stamp it, never a caller.
   */
  agentDevice: AgentDeviceStamp | undefined;
  /** Hash of the credential actually presented and accepted for this request.
   * May differ from agent.tokenHash during a previous-token grace window. */
  agentCredentialHash: string | undefined;
  node: typeof nodes.$inferSelect | undefined;
  /** The device a device-bound node token (`node`) was minted with; undefined for unbound node tokens. */
  nodeDevice: AgentDeviceStamp | undefined;
  observerToken: typeof observerTokens.$inferSelect | undefined;
  db: EngineDb;
  logger: Logger;
  requestId: string;
  /**
   * Origin-actor path derived from the `X-Relaycast-Origin-Actor` request header
   * (`{app}/{type}[/{name}]`). Always set (defaults to `'unknown'`). Stamped on
   * every server-side telemetry event for the request via `emitServerEvent`.
   */
  originActor: string;
  /**
   * Per-request memo of the workspace's active subscriptions' `events` and
   * `filter` (set lazily by `sendWebhookEvent`, which may fire several times
   * per request); `null` means unknown, so every event is enqueued. Unset until
   * the first webhook-eligible mutation.
   */
  webhookSubscriptionMatchers?: SubscriptionMatcher[] | null;
  /**
   * Set by `admitMessage` when the host denied a send that carries an
   * `Idempotency-Key`: the route still replays a stored receipt, and refuses
   * only a fresh send with this denial.
   */
  messageAdmissionDenial?: AdmissionDenial;
  /** The family of the credential that authenticated this request, once one has. */
  authenticatedCredentialFamily?: 'legacy' | 'ar';
  /** The injected ports + providers + config for this deployment. */
  engine: EngineRuntime;
}

/**
 * The Hono Env used throughout the app. `Bindings` is empty — the engine is
 * platform-agnostic and takes no Cloudflare bindings; everything platform
 * specific arrives through {@link EngineRuntime} on `Variables.engine`.
 */
export type AppEnv = {
  Bindings: Record<string, never>;
  Variables: AppVariables;
};
