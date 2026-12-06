import { z } from 'zod';
import { createEngine } from '../../engine.js';
import { safeTelemetrySink } from '../../ports/telemetry.js';
import type { EngineConfig, EngineDeps } from '../../ports/index.js';
import type { AuthProvider } from '../../ports/auth.js';
import type { TelemetrySink } from '../../ports/telemetry.js';
import { SqliteApiKeyAuthProvider } from '../../auth/index.js';
import { NoopTelemetrySink } from '../../providers/noop-telemetry.js';
import { InProcessPresence } from '../node/presence.js';
import { InProcessRateLimiter } from '../node/rate-limit.js';
import { createDeliveryMaintenanceRunner } from '../node/delivery-maintenance.js';
import { sweepOfflineNodes } from '../../engine/node.js';
import { AGENT_LIVENESS_TTL_MS, sweepStaleAgents } from '../../engine/agent.js';
import {
  ACTION_DISPATCH_TIMEOUT_MS,
  ACTION_HANDLER_UNREACHABLE_TTL_MS,
  PENDING_INVOCATION_MAX_AGE_MS,
  sweepTimedOutInvocations,
} from '../../engine/action.js';
import { A2A_EGRESS_RETRY_WINDOW_MS, sweepPendingA2aEgress } from '../../engine/a2aEgress.js';
import { reapExpiredWorkspaces } from '../../engine/workspace.js';
import { createActorEngineDb, type ActorDatabase, type ActorSql } from './database.js';
import { ActorCredentialTag } from './credential-tag.js';
import { fixedCredentialTagger } from '../../auth/credentialTags.js';
import { parseArCredential } from '../../auth/credentials.js';
import { restrictToArCredentials } from '../../auth/credentials.js';
import { isArWorkspaceId } from '@relaycast/types';
import { ensureActorSchema } from './schema.js';
import { ActorKeyValueStore } from './kv.js';
import { ActorEventQueue } from './event-queue.js';
import { FILE_STORED_TTL_SECONDS, SignedUrlFileStorage } from './files.js';
import { isContainedStorageKey } from '../../lib/fileTokens.js';
import { ActorEphemeralOutbox } from './ephemeral-outbox.js';
import { isSafeExternalUrl } from '../../lib/ssrf.js';
import { assertInternalSecretStrength } from '../../engine/internalAdmin.js';
import { ConfigError } from '../../bin/secretEnv.js';
import { ActorRealtime, type ActorSocketLike, type ActorSocketSource } from './realtime.js';
import { ActorImport } from './import.js';
import { ImportRequestSchema, WORKSPACE_IMPORTING_CODE } from '../migration/protocol.js';

/** Minimum `fileSigningSecret` length: it signs file URLs and socket grants (the gateway enforces the same). */
export const MIN_FILE_SIGNING_SECRET_LENGTH = 32;

export type { ActorDatabase, ActorSql, SqliteValue } from './database.js';
export { ensureActorSchema } from './schema.js';
export { ACTOR_SOCKETS_TABLE, ActorSocketTable, type ActorSocketRow } from './socket-table.js';
export type { ActorHttpRequest, ActorHttpResponse } from './http.js';
export { actorConfigFromEnv, DEFAULT_ACTOR_MAX_UPLOAD_BYTES, type ActorEngineConfig } from './config.js';
export { ConfigError } from '../../bin/secretEnv.js';
export {
  ActorRealtime,
  ACTOR_RESTARTED_CLOSE_CODE,
  INVALID_PRINCIPAL_CLOSE_CODE,
  UNAUTHORIZED_CLOSE_CODE,
  connectionTag,
  toActorCloseCode,
  toActorCloseReason,
  type ActorBroadcastOptionsLike,
  type ActorSocketLike,
  type ActorSocketSource,
} from './realtime.js';
export {
  SOCKET_GRANT_HEADER,
  SocketGrantSchema,
  SocketPrincipalSchema,
  isSocketGrant,
  type SocketGrant,
  type SocketPrincipal,
} from './socket-grant.js';
import type { ActorHttpRequest, ActorHttpResponse } from './http.js';

/** `_actor_kv` key prefix of the gateway's stored-size records (`fileStored`). */
export const FILE_STORED_KV_PREFIX = 'file-stored:';

/** `fileStored` arguments: a contained storage key and the positive byte count stored under it. */
const FileStoredArgsSchema = z.object({
  key: z.string().refine(isContainedStorageKey, 'not a <workspace>/<file>/<name> storage key'),
  size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

/** Liveness sweeps for connected nodes run on the self-host sweep cadence. */
const MAINTENANCE_INTERVAL_MS = 15_000;
const DEFAULT_BLOB_DELETE_BUDGET_MS = 15_000;
/** Work already due is retried no sooner than this, so a stuck row cannot spin the alarm. */
const MIN_RETRY_MS = 5_000;

export interface ActorRuntimeOptions {
  /** The actor's database (`this.db`, durable-actors >= 0.14.5). */
  sql: ActorDatabase;
  /** The actor id, which is the workspace id. */
  workspaceId: string;
  /** Public origin clients reach this deployment on; file URLs point at its `/_relayfiles`. */
  baseUrl: string;
  /** HMAC secret shared with the gateway that serves `/_relayfiles`. */
  fileSigningSecret: string;
  /**
   * Outbound HTTP. Called only from {@link ActorRuntime.maintain}. Webhooks,
   * http_push nodes, ephemeral events and A2A egress reach it only for HTTPS
   * URLs whose host is a public name or global IP literal, with redirects off;
   * the host's transport owns DNS-level SSRF protection (resolved-address
   * checks). Blob deletes go to `baseUrl`.
   */
  outboundFetch: typeof globalThis.fetch;
  /**
   * The actor's alarm (`this.alarm`). The runtime arms it after calls and
   * when outbound work is queued, never pushing an earlier pending alarm back.
   */
  alarm: { get(): number | null; set(timestampMs: number): void };
  /**
   * The actor's sockets, bound to `this.getConnections` / `this.broadcast`.
   * They answer only while an actor call runs; the runtime touches them
   * inside its own calls and settles its background work before returning.
   * Absent, the actor serves no sockets: upgrades still answer with a grant,
   * but nothing connects.
   */
  sockets?: ActorSocketSource;
  /**
   * Total time one maintenance pass may spend deleting blobs through the
   * gateway; the rest wait for the next pass. Positive; default 15s.
   */
  blobDeleteBudgetMs?: number;
  /**
   * Settle coalescing: a node's `delivery.ack` / `delivery.accepted` frames
   * are applied together by a call at most this many milliseconds later
   * instead of each committing as its own call. Unset or 0: off. A frame
   * held when the actor's memory is lost is dropped, as an ack lost in flight
   * is (the node's reconnect replays its rows).
   */
  settleFlushMs?: number;
  /**
   * Engine config. The runtime sets `workspaceId` (the actor id),
   * `credentialFormat: 'ar'` with the tag the gateway handed {@link
   * ActorRuntime.create} (a gateway routes by credential), and the outbound
   * transports.
   */
  config?: Omit<EngineConfig, 'workspaceId' | 'credentialFormat' | 'credentialTagger' | 'outboundWebhookFetch' | 'ephemeralEventFetch'>;
  auth?: AuthProvider;
  telemetry?: TelemetrySink;
}

/** The engine running inside one workspace actor. */
export interface ActorRuntime {
  readonly deps: EngineDeps;
  /**
   * Serve one HTTP request inside an actor call. Engine background
   * work is awaited, so it commits with the call. Each engine write group is
   * a nested actor transaction: a failed group rolls back alone and the
   * request goes on, as on the Node adapter.
   */
  handle(request: ActorHttpRequest): Promise<ActorHttpResponse>;
  /**
   * Create this actor's workspace (`POST /v1/workspaces`) inside an actor
   * call. `credentialTag` is the routing tag the gateway signed for the
   * workspace id (`createCredentialTagSigner(keyring).tag(id)`); the actor
   * keeps it and every `ar_` credential it mints carries it.
   */
  create(request: ActorHttpRequest, credentialTag: string): Promise<ActorHttpResponse>;
  /**
   * One step of importing this workspace from another backend
   * (`POST /internal/workspaces/:id/import`, `migration/protocol.ts`). The
   * gateway has checked the internal secret and hands over the routing tag
   * its keyring signs for this id, as for `create`. Until the import
   * finishes (or is aborted), every other request answers 503
   * `workspace_importing` and maintenance does nothing.
   */
  importData(body: unknown, credentialTag: string): Promise<ActorHttpResponse>;
  /**
   * The gateway stored `size` bytes under `key` for a signed upload (`PUT
   * /_relayfiles`, which already enforced the signed size). The actor keeps
   * the size so upload completion verifies it without calling the gateway
   * back (an actor pod may be unable to reach the public origin). The
   * gateway acknowledges the PUT only once this succeeds; a retried PUT calls
   * it again and refreshes the record. Records
   * only for a pending upload of this workspace: a key of another workspace
   * or an invalid size throws; a key with no pending file answers
   * `{ recorded: false }`.
   */
  fileStored(key: string, size: number): Promise<{ recorded: boolean }>;
  /**
   * Run maintenance from the actor alarm: deliver the webhook outbox and
   * queued ephemeral events, redrive node deliveries and A2A egress, delete
   * blobs, run liveness and presence sweeps, expiry and retention. Re-arms the
   * alarm for the nearest outstanding deadline (see {@link nextMaintenanceAt}).
   * Each step runs in its own nested transaction: a step or write group that
   * fails rolls back alone, raises a `maintenance_rolled_back` alert, and the
   * rest of the pass commits.
   */
  maintain(): Promise<void>;
  /**
   * A socket the gateway opened with the grant an upgrade answered. Its
   * metadata is the grant's principal; a stale or foreign one is rejected
   * (4400 malformed, 4401 no longer authenticates).
   */
  onConnect(socket: ActorSocketLike): Promise<void>;
  /** A JSON frame from a connected node or observer. */
  onMessage(socket: ActorSocketLike, message: unknown): Promise<void>;
  onDisconnect(socket: ActorSocketLike): Promise<void>;
}

/** No sockets: the runtime of an actor that is never connected to. */
const NO_SOCKETS: ActorSocketSource = {
  getConnections: async () => [],
  broadcast() {},
};

class ExternalIoOutsideMaintenance extends Error {
  constructor() {
    super('Outbound HTTP is deferred to actor maintenance');
    this.name = 'ExternalIoOutsideMaintenance';
  }
}

export function createActorRuntime(options: ActorRuntimeOptions): ActorRuntime {
  if (!isActorSql(options.sql)) throw new Error('the relaycast actor adapter requires durable-actors >= 0.14.5');
  const sql = options.sql;
  const blobDeleteBudgetMs = positiveDuration('blobDeleteBudgetMs', options.blobDeleteBudgetMs, DEFAULT_BLOB_DELETE_BUDGET_MS, 1);
  // `ar_` credentials carry the workspace as a 64-bit snowflake.
  if (!isArWorkspaceId(options.workspaceId)) {
    throw new Error(`Workspace actor id ${JSON.stringify(options.workspaceId)} must be a 64-bit snowflake`);
  }
  // A weak admin secret is refused at construction, as the self-host server does.
  assertInternalSecretStrength(options.config?.internalSecret);
  if (options.fileSigningSecret.length < MIN_FILE_SIGNING_SECRET_LENGTH) {
    throw new ConfigError(`fileSigningSecret must be at least ${MIN_FILE_SIGNING_SECRET_LENGTH} characters: it signs file URLs and socket grants`);
  }
  let maintaining = false;
  // Work started without being awaited during the running call (engine
  // `waitUntil`, the registry's early node drain). It is settled before the
  // call returns, so it commits with the call and the sockets it writes to
  // are still reachable.
  const background: Promise<unknown>[] = [];
  const schedule = (promise: Promise<unknown>): void => { background.push(promise); };
  const settleBackground = async (): Promise<void> => {
    // Background work can schedule more background work; settle all of it.
    for (let settled = 0; settled < background.length; settled = background.length) {
      await Promise.allSettled(background.slice(settled));
    }
    background.length = 0;
  };
  // Write groups of the running maintenance step: how many opened, and the failures.
  let stepGroups = 0;
  let stepFailures: { index: number; error: unknown }[] = [];

  // The schema is applied inside the first actor call, never here: the
  // constructor's statements would each commit on their own (durable-actors
  // 0.14.6), and a failed first call could not roll them back. Once a call
  // has found the schema current (a read-only check), the activation skips it.
  let schemaCurrent = false;
  const ensureSchema = (): void => {
    if (schemaCurrent) return;
    schemaCurrent = ensureActorSchema(sql);
  };
  const credentialTag = new ActorCredentialTag(sql);
  const importer = new ActorImport(sql, credentialTag);
  const IMPORTING: ActorHttpResponse = {
    status: 503,
    headers: [['content-type', 'application/json'], ['retry-after', '30']],
    body: JSON.stringify({ ok: false, error: { code: WORKSPACE_IMPORTING_CODE, message: 'This workspace is being migrated' } }),
  };

  const db = createActorEngineDb(sql, {
    onGroupStart: () => { stepGroups += 1; },
    onGroupFailure: (error) => { if (maintaining) stepFailures.push({ index: stepGroups - 1, error }); },
  });

  const armAlarm = (atMs: number): void => {
    const current = options.alarm.get();
    // A past timestamp is an alarm that already fired (or is firing now).
    if (current !== null && current > Date.now() && current <= atMs) return;
    options.alarm.set(atMs);
  };
  /**
   * When maintenance itself is next due, as this activation last computed it
   * (`null`: unknown, so an alarm runs the full pass). An alarm armed earlier
   * only to apply held settle frames runs no maintenance steps.
   */
  let maintenanceDueAt: number | null = null;
  const requestMaintenance = (atMs: number = Date.now()): void => {
    // A past value is an alarm that already fired (as armAlarm reads it): replace it.
    maintenanceDueAt = maintenanceDueAt === null || maintenanceDueAt <= Date.now() ? atMs : Math.min(maintenanceDueAt, atMs);
    armAlarm(atMs);
  };
  /** Whether the pending alarm was armed (moved earlier) only to apply held settle frames. */
  let settleAlarmArmed = false;
  const requestSettleFlush = (atMs: number): void => {
    const current = options.alarm.get();
    if (current !== null && current > Date.now() && current <= atMs) return;
    options.alarm.set(atMs);
    settleAlarmArmed = true;
  };
  const settleFlushMs = options.settleFlushMs ?? 0;
  if (!Number.isFinite(settleFlushMs) || settleFlushMs < 0) throw new Error('settleFlushMs must be a finite number of milliseconds, at least 0');

  // Outbound HTTP holds the actor's mailbox for its whole duration, so it runs
  // only from maintenance. In a request it fails fast; durable work (webhook
  // outbox, http_push deliveries, A2A egress, blob cleanup) records a
  // retryable attempt, and maintenance redrives it.
  const maintenanceOnly = (fetchImpl: typeof globalThis.fetch): typeof globalThis.fetch => (input, init) => {
    if (!maintaining) {
      requestMaintenance();
      return Promise.reject(new ExternalIoOutsideMaintenance());
    }
    return fetchImpl(input, init);
  };
  const guardedFetch: typeof globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!isSafeExternalUrl(url, { strict: true, requireHttps: true })) {
      return Promise.reject(new Error('Outbound HTTP destination is not a public HTTPS URL'));
    }
    return options.outboundFetch(input, { ...init, redirect: 'manual' });
  };
  const outboundFetch = maintenanceOnly(guardedFetch);
  // Ephemeral events have no delivery row to retry from, so a request queues
  // them in the actor database (they commit or roll back with the call) and
  // maintenance sends them.
  const ephemeralOutbox = new ActorEphemeralOutbox(sql, guardedFetch);
  const ephemeralEventFetch: typeof globalThis.fetch = async (input, init) => {
    if (maintaining) return guardedFetch(input, init);
    await ephemeralOutbox.enqueue(new Request(input, init));
    requestMaintenance();
    return new Response(null, { status: 202 });
  };

  const telemetry = safeTelemetrySink(options.telemetry ?? new NoopTelemetrySink());
  const realtime = new ActorRealtime(db, {
    workspaceId: options.workspaceId,
    grantSecret: options.fileSigningSecret,
    sockets: options.sockets ?? NO_SOCKETS,
    sql,
    background: schedule,
    ...(settleFlushMs > 0 ? { settleCoalescing: { flushMs: settleFlushMs, requestFlush: requestSettleFlush } } : {}),
  });
  const presence = new InProcessPresence(realtime, { db, sweepIntervalMs: 0 });
  realtime.setPresenceTracker(presence);
  const kv = new ActorKeyValueStore(sql);
  // The gateway's stored-size records (`fileStored`). A current gateway
  // answers a PUT only after recording it, so completion reads the record;
  // the signed HTTP stat behind it is kept only for gateways that predate
  // `fileStored` during a rolling deploy. Trust and freshness:
  // - Only the gateway writes them: actor methods are invoked through the
  //   control plane with the gateway's credential, and the gateway records
  //   only after its blob store accepted a PUT whose signed size it verified,
  //   with the byte count it stored. Nothing a client sends reaches here.
  // - A record exists only for a key of this workspace with a `pending` file
  //   row, and is read only by upload completion of a `pending` file.
  // - Relaycast deletes a blob only after its file row is gone (the
  //   `files_enqueue_object_cleanup` trigger queues it on row delete), and a
  //   file without a pending row never completes, so a record cannot vouch for
  //   bytes relaycast deleted. Bytes removed outside relaycast (a bucket
  //   lifecycle rule, an operator) could be vouched for until the record
  //   expires; the TTL bounds that window to the upload URL's lifetime plus a
  //   margin, after which completion asks the gateway again. A re-PUT within
  //   the URL's lifetime stores the same signed size and refreshes the record.
  const storedSize = async (storageKey: string): Promise<number | null> => {
    const value = await kv.get(`${FILE_STORED_KV_PREFIX}${storageKey}`);
    const size = value === null ? NaN : Number(value);
    return Number.isSafeInteger(size) && size > 0 ? size : null;
  };
  // Blob deletes share one time budget per maintenance pass, so a gateway that
  // hangs can hold the mailbox for at most that long.
  let blobDeadline = 0;
  const blobDeleteFetch: typeof globalThis.fetch = (input, init) => {
    const remaining = blobDeadline - Date.now();
    if (remaining <= 0) return Promise.reject(new Error('Blob delete budget for this maintenance pass is spent'));
    const budget = AbortSignal.timeout(remaining);
    return options.outboundFetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, budget]) : budget });
  };
  // Completion's size check runs in the request: a short, bounded call to our
  // own gateway (not an outside destination).
  const statFetch: typeof globalThis.fetch = (input, init) => options.outboundFetch(input, init);
  const files = new SignedUrlFileStorage({
    baseUrl: options.baseUrl,
    secret: options.fileSigningSecret,
    fetch: maintenanceOnly(blobDeleteFetch),
    statFetch,
    storedSize,
  });
  const messageTtlDays = options.config?.retention?.messageTtlDays ?? null;
  const webhookQueue = new ActorEventQueue(
    db,
    () => requestMaintenance(),
    (err, ctx) => telemetry.captureException(err, ctx),
    { fetch: outboundFetch, retention: { defaults: { messageTtlDays } } },
  );

  const config: EngineConfig = {
    ...options.config,
    workspaceId: options.workspaceId,
    credentialFormat: 'ar',
    credentialTagger: fixedCredentialTagger(options.workspaceId, () => credentialTag.get()),
    outboundWebhookFetch: outboundFetch,
    ephemeralEventFetch,
    retention: { messageTtlDays },
  };

  const deps: EngineDeps = {
    db,
    realtime,
    connections: realtime,
    nodeConnections: realtime,
    presence,
    rateLimiter: new InProcessRateLimiter(),
    // No deliveryWaiters: a wait inside an actor call holds the mailbox, so
    // the write that would wake it could never run. `wait` answers at once
    // here; a host that long-polls parks outside the actor call.
    files,
    kv,
    webhookQueue,
    auth: options.auth ?? new SqliteApiKeyAuthProvider(),
    telemetry,
    config,
  };
  realtime.setNodeCompletionDeps(deps);
  // A workspace actor's deployment never issued legacy credentials.
  restrictToArCredentials(db);
  const app = createEngine(deps);
  const runDeliveryMaintenance = createDeliveryMaintenanceRunner(deps);

  const alert = (step: string, writeGroup: number | null, error: unknown): void => {
    telemetry.captureException(error, {
      source: 'actor.maintenance',
      alert: 'maintenance_rolled_back',
      workspace_id: options.workspaceId,
      step,
      write_group: writeGroup,
      error_code: errorCode(error),
    });
  };

  /** Run one maintenance step in its own transaction; a failure rolls back that step (or group) alone. */
  const runStep = async (step: string, work: () => Promise<unknown>): Promise<void> => {
    stepGroups = 0;
    stepFailures = [];
    try {
      await sql.transaction(work);
    } catch (error) {
      // A group whose error the step rethrew is the step's failure, reported once.
      const failed = stepFailures.find((failure) => failure.error === error);
      stepFailures = stepFailures.filter((failure) => failure !== failed);
      alert(step, failed?.index ?? null, error);
    }
    // Groups that rolled back while the step went on.
    for (const failure of stepFailures) alert(step, failure.index, failure.error);
  };

  /**
   * One actor call: the schema, registry reconciliation with the control
   * plane, the work, then its background work and the alarm. `rehydrate`
   * runs before the work so a request sees the sockets as they are, and
   * inside `finish` so a failed reconciliation still settles the drains it
   * scheduled and re-arms the alarm (else maintenance would wait for the
   * next call).
   */
  const call = async <T>(work: () => Promise<T>): Promise<T> => {
    ensureSchema();
    return finish(async () => {
      await realtime.rehydrate();
      return work();
    });
  };

  const finish = async <T>(work: () => Promise<T>): Promise<T> => {
    let succeeded = false;
    try {
      const result = await work();
      succeeded = true;
      return result;
    } finally {
      realtime.settleCallEnded(succeeded);
      await settleBackground();
      const next = nextMaintenanceAt(sql);
      if (next !== null) requestMaintenance(next);
    }
  };

  /**
   * A key push that created this workspace (`POST /internal/workspaces/:id/api-key`
   * with an `ar_ws_` key, answered 201) is the one create that does not go
   * through `create`: the pushed key's routing tag is the workspace's tag,
   * or the actor could mint no credential afterwards. The gateway admits
   * only tags its keyring signed to this route.
   */
  const keepPushedTag = (request: ActorHttpRequest, status: number): void => {
    if (status !== 201 || request.method !== 'POST' || credentialTag.get() !== undefined) return;
    const match = /^\/internal\/workspaces\/([^/]+)\/api-key$/.exec(new URL(request.url).pathname);
    if (!match) return;
    let pushedTo: string;
    try {
      pushedTo = decodeURIComponent(match[1]);
    } catch {
      return;
    }
    if (pushedTo !== options.workspaceId) return;
    let apiKey: unknown;
    try {
      apiKey = (JSON.parse(request.body ?? 'null') as { api_key?: unknown } | null)?.api_key;
    } catch {
      return;
    }
    const key = typeof apiKey === 'string' ? parseArCredential(apiKey) : undefined;
    if (key?.kind === 'workspace' && key.workspaceId === options.workspaceId) credentialTag.set(key.tag);
  };

  return {
    deps,

    async create(request, tag) {
      const { pathname } = new URL(request.url);
      if (request.method !== 'POST' || pathname !== '/v1/workspaces') {
        throw new Error('create serves POST /v1/workspaces only');
      }
      ensureSchema();
      // A keyed create's retry reaches the actor that already created the
      // workspace, possibly after a keyring rotation, with the now-current
      // tag: the workspace's tag never changes (its key version stays in the
      // keyring), so an existing one stands and the replay is answered.
      if (credentialTag.get() === undefined) credentialTag.set(tag);
      return this.handle(request);
    },

    importData(body, tag) {
      ensureSchema();
      return finish(async () => {
        const parsed = ImportRequestSchema.safeParse(body);
        const result = parsed.success
          ? await importer.run(parsed.data, tag)
          : { status: 400, body: { ok: false, error: { code: 'invalid_request', message: parsed.error.issues[0]?.message ?? 'Invalid import request' } } };
        return { status: result.status, headers: [['content-type', 'application/json']], body: JSON.stringify(result.body) };
      });
    },

    fileStored(key, size) {
      const args = FileStoredArgsSchema.safeParse({ key, size });
      if (!args.success) return Promise.reject(new Error(`fileStored: ${args.error.issues[0]?.message ?? 'invalid arguments'}`));
      const [keyWorkspace, fileId] = args.data.key.split('/');
      if (keyWorkspace !== options.workspaceId) {
        return Promise.reject(new Error('fileStored: the storage key belongs to another workspace'));
      }
      ensureSchema();
      return finish(async () => {
        const [pending] = sql.exec(
          "SELECT 1 AS found FROM files WHERE id = ? AND workspace_id = ? AND storage_key = ? AND status = 'pending'",
          fileId,
          options.workspaceId,
          args.data.key,
        );
        if (!pending) return { recorded: false };
        await kv.put(`${FILE_STORED_KV_PREFIX}${args.data.key}`, String(args.data.size), { expirationTtl: FILE_STORED_TTL_SECONDS });
        return { recorded: true };
      });
    },

    handle(request) {
      ensureSchema();
      if (importer.importing()) return Promise.resolve(IMPORTING);
      return call(async () => {
        const executionCtx = {
          waitUntil: schedule,
          passThroughOnException() {},
          props: {},
        };
        const response = await app.fetch(
          new Request(request.url, {
            method: request.method,
            headers: request.headers,
            body: request.body,
          }),
          {},
          executionCtx,
        );
        const body = await response.text();
        keepPushedTag(request, response.status);
        return { status: response.status, headers: [...response.headers], body };
      });
    },

    maintain() {
      ensureSchema();
      if (importer.importing()) return Promise.resolve();
      return call(async () => {
        // An alarm armed only for held settle frames: rehydrate applied them.
        const settleOnly = settleAlarmArmed && maintenanceDueAt !== null && maintenanceDueAt > Date.now();
        settleAlarmArmed = false;
        if (settleOnly) {
          // Keep the maintenance deadline the settle alarm displaced.
          options.alarm.set(maintenanceDueAt!);
          return;
        }
        maintenanceDueAt = null;
        maintaining = true;
        blobDeadline = Date.now() + blobDeleteBudgetMs;
        try {
          const steps: [string, () => Promise<unknown>][] = [
            ['kv_expiry', async () => kv.prune()],
            ['presence', () => presence.sweep()],
            ['stale_agents', () => sweepStaleAgents(db)],
            ['offline_nodes', () => sweepOfflineNodes(db, realtime, deps)],
            ['invocations', () => sweepTimedOutInvocations(db, realtime, { completionDeps: deps })],
            ['workspace_expiry', () => reapExpiredWorkspaces(db, files)],
            ['deliveries', () => runDeliveryMaintenance()],
            ['a2a_egress', () => sweepPendingA2aEgress(db, undefined, outboundFetch)],
            ['webhooks', () => webhookQueue.drain()],
            ['ephemeral_events', () => ephemeralOutbox.drain()],
          ];
          for (const [step, work] of steps) await runStep(step, work);
        } finally {
          maintaining = false;
        }
      });
    },

    // The lifecycle hooks reconcile with the control plane themselves: the
    // event's socket is the one connection rehydrate must not act on.
    onConnect(socket) {
      ensureSchema();
      return finish(() => realtime.onConnect(socket));
    },

    onMessage(socket, message) {
      ensureSchema();
      return finish(() => realtime.onMessage(socket, message));
    },

    onDisconnect(socket) {
      ensureSchema();
      return finish(() => realtime.onDisconnect(socket));
    },
  };
}

/**
 * When maintenance next has something to do, from the workspace's own
 * outstanding work: the nearest due time of the webhook outbox, unfinished
 * deliveries (redrive and expiry), A2A egress, the invocation timeouts the
 * invocation sweep acts on, including task deadlines (a plain queue waiting
 * for its node to reconnect has none: the reconnect is a request, which
 * re-arms), agent
 * liveness, blob cleanup, workspace expiry, idempotency-record expiry, A2A
 * retention, and queued ephemeral events, and
 * the sweep cadence while nodes are connected. `null` when nothing is
 * outstanding, so an idle workspace's actor goes dormant.
 */
export function nextMaintenanceAt(sql: ActorSql): number | null {
  const [row] = sql.exec(
    `SELECT MIN(due) AS due FROM (
      SELECT MIN(process_after) AS due FROM pending_events WHERE status = 'pending'
      UNION ALL SELECT MIN(next_attempt_at) FROM deliveries WHERE status NOT IN ('acked', 'dead_lettered', 'failed')
      UNION ALL SELECT MIN(expires_at) FROM deliveries WHERE status NOT IN ('acked', 'dead_lettered', 'failed')
      UNION ALL SELECT MIN(COALESCE(lease_until, 0)) FROM a2a_egress WHERE status IN ('pending', 'sending')
      UNION ALL SELECT MIN(dispatched_at + ?) FROM action_invocations WHERE status = 'dispatched'
      UNION ALL SELECT MIN(retry_after_at) FROM action_invocations WHERE status = 'pending'
      UNION ALL SELECT MIN(created_at + ?) FROM action_invocations WHERE status = 'pending' AND dispatch_attempts = 0
      UNION ALL SELECT MIN(handler_unreachable_since + ?) FROM action_invocations WHERE status IN ('pending', 'dispatched')
      UNION ALL SELECT MIN(unixepoch(json_extract(task_state, '$.deadline'))) FROM action_invocations
        WHERE task_state IS NOT NULL AND status IN ('pending', 'dispatched', 'running')
      UNION ALL SELECT MIN(last_seen + ?) FROM agents WHERE status IN ('active', 'online')
      UNION ALL SELECT MIN(unixepoch() + ?) FROM nodes WHERE status != 'offline'
      UNION ALL SELECT MIN(process_after) FROM file_cleanup_queue
      UNION ALL SELECT MIN(expires_at) FROM workspaces
      UNION ALL SELECT MIN(expires_at) / 1000 FROM _actor_kv
      UNION ALL SELECT MIN(created_at + ?) FROM a2a_egress WHERE status NOT IN ('pending', 'sending')
      UNION ALL SELECT MIN(created_at + ?) FROM a2a_inbound
      UNION ALL SELECT MIN(created_at + ?) FROM direct_dm_idempotency WHERE sender_binding IS NULL
      UNION ALL SELECT MIN(0) FROM _actor_outbound
    )`,
    Math.ceil(ACTION_DISPATCH_TIMEOUT_MS / 1000),
    Math.ceil(PENDING_INVOCATION_MAX_AGE_MS / 1000),
    Math.ceil(ACTION_HANDLER_UNREACHABLE_TTL_MS / 1000),
    Math.ceil(AGENT_LIVENESS_TTL_MS / 1000),
    Math.ceil(MAINTENANCE_INTERVAL_MS / 1000),
    Math.ceil(A2A_EGRESS_RETRY_WINDOW_MS / 1000),
    Math.ceil(A2A_EGRESS_RETRY_WINDOW_MS / 1000),
    Math.ceil(A2A_EGRESS_RETRY_WINDOW_MS / 1000),
  ) as { due: number | bigint | null }[];
  if (row?.due === null || row?.due === undefined) return null;
  return Math.max(Number(row.due) * 1000, Date.now() + MIN_RETRY_MS);
}

function isActorSql(db: ActorDatabase): db is ActorSql {
  return typeof (db as Partial<ActorSql> | undefined)?.query === 'function' && typeof db.transaction === 'function';
}

/** The first string `code` along an error's cause chain (drizzle wraps driver errors). */
function errorCode(error: unknown): string | null {
  const seen = new Set<unknown>();
  for (let link = error; link !== null && typeof link === 'object' && !seen.has(link); link = (link as { cause?: unknown }).cause) {
    seen.add(link);
    const code = (link as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

function positiveDuration(name: string, value: number | undefined, fallback: number, minimum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < minimum) {
    throw new Error(`${name} must be a finite number of milliseconds, at least ${minimum}`);
  }
  return value;
}
