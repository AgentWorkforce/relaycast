import { trackDelivery } from './deliveryDrain.js';
import type { EventQueue, QueuedEvent } from '../../ports/event-queue.js';
import type { EngineDb } from '../../ports/database.js';
import { deliverEvent } from '../../engine/eventDelivery.js';
import {
  enqueueEvent,
  claimDueEvents,
  completeEvent,
  failEvent,
  failExhaustedDueEvents,
  rescheduleEvent,
  cleanupOldEvents,
  type ClaimedEvent,
} from '../../engine/eventQueue.js';
import { pruneExpired, type PruneOptions } from '../../engine/retention.js';
import { asCodedError } from '../../lib/httpError.js';

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_BASE_BACKOFF_MS = 30_000;
const DEFAULT_MAX_BACKOFF_MS = 15 * 60_000;
const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_CLEANUP_INTERVAL_MS = 60 * 60_000;

export interface DurableEventQueueOptions {
  /** Read the API rollout flag at dispatch, including retries. Omission skips signals. */
  subscriptionSignalsEnabled?: boolean | (() => boolean);
  /** Poll cadence for due rows. 0 disables the timer (tests drive `poll()` directly). Default 5s. */
  pollIntervalMs?: number;
  /** Delay before the first retry; doubles per attempt. Default 30s. */
  baseBackoffMs?: number;
  /** Retry backoff ceiling. Default 15 min. */
  maxBackoffMs?: number;
  /** How long a claimed row stays invisible before a crashed worker's claim expires. Default 60s. */
  leaseMs?: number;
  /** Max rows claimed per poll pass. Default 25. */
  batchSize?: number;
  /** How often settled rows older than 24h are pruned. Default 1h. */
  cleanupIntervalMs?: number;
  /**
   * Retention pruning (`pruneExpired`) options, run on the same cleanup
   * cadence. `false` disables it. Defaults are conservative: only operational
   * tables (settled deliveries, message logs) are pruned; message retention is
   * opt-in per workspace via `workspaces.retention` or a deployment-wide
   * `defaults.messageTtlDays` (self-host: `RELAYCAST_MESSAGE_TTL_DAYS`).
   */
  retention?: PruneOptions | false;
  /** Platform fetch hardened for outbound webhooks (Node pins validated DNS answers). */
  fetch?: typeof globalThis.fetch;
}

/**
 * Durable webhook delivery for self-host, replacing the Cloudflare Queue + DLQ.
 * `send` persists a `pending_events` outbox row first, then a background poller
 * claims due rows and fans them out via `deliverEvent` (HMAC signing and
 * retryable-vs-terminal classification unchanged). Success settles the row as
 * `completed`; terminal failures settle it as `failed`; retryable failures back off
 * exponentially and survive process restarts — `start()` resumes whatever is due.
 * A platform SSRF-safe `fetch` is mandatory; `createNodeRuntime` supplies the
 * DNS-pinning Node implementation.
 */
export class DurableEventQueue implements EventQueue {
  private readonly pollIntervalMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly leaseMs: number;
  private readonly batchSize: number;
  private readonly cleanupIntervalMs: number;
  private readonly retention: PruneOptions | false;
  private readonly subscriptionSignalsEnabled: () => boolean;
  private readonly fetchImpl: typeof globalThis.fetch;
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling = false;
  private stopped = false;
  private lastCleanupAt = 0;

  constructor(
    private readonly db: EngineDb,
    private readonly onError: (err: unknown, ctx: Record<string, unknown>) => void = () => {},
    options: DurableEventQueueOptions = {},
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.cleanupIntervalMs = options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
    this.retention = options.retention ?? {};
    if (!options.fetch) {
      throw new Error('DurableEventQueue requires an SSRF-safe fetch implementation');
    }
    const enabled = options.subscriptionSignalsEnabled;
    this.subscriptionSignalsEnabled = typeof enabled === 'function' ? enabled : () => enabled === true;
    this.fetchImpl = options.fetch;
  }

  /**
   * Persist the outbox row first (awaited — the event is durable once `send`
   * resolves), then kick an immediate poll so delivery is prompt. The poll path
   * claims rows atomically, so the kick and the interval timer never double-deliver.
   *
   * When the engine send path already inserted the row (`message.outboxId` set,
   * see routes/webhookOutbox.ts), skip the insert — the poller picks the existing
   * row up; inserting again would deliver the event twice.
   */
  async send(message: QueuedEvent): Promise<void> {
    if (!message.outboxId) {
      await enqueueEvent(this.db, message.workspaceId, message.type, message.data);
    }
    void this.poll();
  }

  /** Start the interval poller and immediately resume any rows left over from a previous run. */
  start(): void {
    this.stopped = false;
    if (this.pollIntervalMs > 0 && !this.timer) {
      this.timer = setInterval(() => {
        void this.poll();
      }, this.pollIntervalMs);
      // Don't keep the Node process alive solely for the outbox poller.
      (this.timer as { unref?: () => void }).unref?.();
    }
    void this.poll();
  }

  /** Stop the interval poller (server shutdown / test teardown). */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Claim and deliver every currently-due row, then prune old settled rows on
   * the cleanup cadence. Serialized per instance: overlapping calls coalesce
   * into the in-flight pass.
   */
  async poll(): Promise<void> {
    if (this.polling || this.stopped) return;
    // Finish already claimed rows before the PostgreSQL pool closes.
    await trackDelivery(this.db, this.runPoll());
  }

  private async runPoll(): Promise<void> {
    this.polling = true;
    try {
      while (!this.stopped) {
        await failExhaustedDueEvents(this.db);
        if (this.stopped) break;
        const claimed = await claimDueEvents(this.db, {
          limit: this.batchSize,
          leaseMs: this.leaseMs,
        });
        if (claimed.length === 0) break;
        // A failed status write must not release the drain while sibling
        // webhook attempts still need the pool to record their outcomes.
        const outcomes = await Promise.allSettled(claimed.map((event) => this.process(event)));
        for (const outcome of outcomes) {
          if (outcome.status === 'rejected') throw outcome.reason;
        }
        if (claimed.length < this.batchSize) break;
      }
      await this.maybeCleanup();
    } catch (err) {
      this.onError(err, { source: 'node.event_queue', op: 'poll' });
    } finally {
      this.polling = false;
    }
  }

  private async process(event: ClaimedEvent): Promise<void> {
    try {
      const summary = await deliverEvent(this.db, event.workspaceId, event.eventType, event.payload, {
        eventId: event.id,
        eventTimestamp: event.createdAt,
        fetch: this.fetchImpl,
        subscriptionSignalsEnabled: this.subscriptionSignalsEnabled(),
      });
      if (summary.failed > 0) {
        // deliverEvent resolved with failures and no retryables — terminal
        // (non-408/429 4xx). Settle the row; retrying won't change the outcome.
        await failEvent(
          this.db,
          event.id,
          `terminal delivery failure: ${summary.failed} of ${summary.attempted} subscriber(s)`,
        );
      } else {
        await completeEvent(this.db, event.id);
      }
    } catch (err) {
      // deliverEvent throws only for retryable conditions (coded 503 on
      // retryable webhook failures, or a transient subscription-lookup error).
      const message = err instanceof Error ? err.message : String(err);
      if (event.attempts >= event.maxAttempts) {
        await failEvent(this.db, event.id, `${message} (attempts exhausted)`);
        this.onError(err, {
          source: 'node.event_queue',
          op: 'deliver',
          event_type: event.eventType,
          attempts: event.attempts,
          settled: 'failed',
        });
      } else {
        const diagnosticBackoff = asCodedError(err).diagnostics?.retry_after_ms;
        const backoff = typeof diagnosticBackoff === 'number'
          ? diagnosticBackoff
          : Math.min(this.baseBackoffMs * 2 ** (event.attempts - 1), this.maxBackoffMs);
        await rescheduleEvent(this.db, event.id, message, backoff);
      }
    }
  }

  private async maybeCleanup(): Promise<void> {
    // Skip after stop(): the DB connection may already be closed at shutdown.
    if (this.stopped) return;
    const now = Date.now();
    if (now - this.lastCleanupAt < this.cleanupIntervalMs) return;
    this.lastCleanupAt = now;
    await cleanupOldEvents(this.db);
    if (this.retention !== false && !this.stopped) {
      try {
        await pruneExpired(this.db, this.retention);
      } catch (err) {
        this.onError(err, { source: 'node.event_queue', op: 'retention_prune' });
      }
    }
  }
}

export { DurableEventQueue as InProcessEventQueue };
export type InProcessEventQueueOptions = DurableEventQueueOptions;
