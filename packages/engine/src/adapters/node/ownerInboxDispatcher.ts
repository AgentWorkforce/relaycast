import type { EngineDb } from '../../ports/database.js';
import type { ApnsSend } from '../../ports/mobilePush.js';
import { deliverOwnerInboxAlert, dueOwnerInboxAlerts, pruneOwnerInboxAlerts, type OwnerInboxLog } from '../../engine/ownerInboxAlert.js';
import { trackDelivery } from './deliveryDrain.js';

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const PRUNE_INTERVAL_MS = 10 * 60_000;
/** Alerts delivered at once; each sends to at most four devices at a time. */
const ALERT_BATCH = 5;

export interface OwnerInboxDispatcherOptions {
  /** Poll cadence for retries and alerts another process left. 0 disables the timer (tests call `poll()`). Default 5 s. */
  pollIntervalMs?: number;
}

/** Delivers accepted owner-inbox alerts from their rows: at once when woken, and on a timer for retries. */
export class OwnerInboxDispatcher {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  private again = false;
  private stopped = false;
  private lastPruneAt = 0;

  constructor(
    private readonly db: EngineDb,
    private readonly send: ApnsSend | undefined,
    private readonly log: OwnerInboxLog,
    private readonly onError: (err: unknown, ctx: Record<string, unknown>) => void,
    private readonly options: OwnerInboxDispatcherOptions = {},
  ) {}

  start(): void {
    const interval = this.options.pollIntervalMs ?? (this.send ? DEFAULT_POLL_INTERVAL_MS : PRUNE_INTERVAL_MS);
    if (interval > 0) {
      this.timer = setInterval(() => { void this.poll(); }, interval);
      (this.timer as { unref?: () => void }).unref?.();
      if (this.send) void this.poll();
    }
  }

  stop(): Promise<void> | undefined {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    return this.running;
  }

  /** Deliver everything due now. A call during a pass extends it, so an alert accepted meanwhile is not left to the timer. */
  poll(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.again = true;
    this.running ??= trackDelivery(this.db, this.run()).finally(() => {
      this.running = undefined;
      if (this.again && !this.stopped) return this.poll();
    });
    return this.running;
  }

  private async run(): Promise<void> {
    try {
      const send = this.send;
      while (this.again && !this.stopped) {
        this.again = false;
        while (send && !this.stopped) {
          const due = await dueOwnerInboxAlerts(this.db, ALERT_BATCH);
          const outcomes = await Promise.allSettled(due.map((id) => deliverOwnerInboxAlert(this.db, id, send, this.log, () => this.stopped)));
          // A database error leaves the alert due; the timer retries it rather than this loop.
          for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
          if (due.length < ALERT_BATCH) break;
        }
        if (!this.stopped && Date.now() - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
          this.lastPruneAt = Date.now();
          while (!this.stopped && await pruneOwnerInboxAlerts(this.db)) { /* next batch */ }
        }
      }
    } catch {
      this.again = false;
      // Driver errors may include device tokens in query parameters or causes.
      this.onError(new Error('Owner inbox dispatch failed'), { source: 'node.owner_inbox', op: 'poll' });
    }
  }
}
