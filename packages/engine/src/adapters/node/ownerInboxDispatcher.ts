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
    private readonly send: ApnsSend,
    private readonly log: OwnerInboxLog,
    private readonly onError: (err: unknown, ctx: Record<string, unknown>) => void,
    private readonly options: OwnerInboxDispatcherOptions = {},
  ) {}

  start(): void {
    const interval = this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    if (interval > 0) {
      this.timer = setInterval(() => { void this.poll(); }, interval);
      (this.timer as { unref?: () => void }).unref?.();
      void this.poll();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Deliver everything due now. A call during a pass extends it, so an alert accepted meanwhile is not left to the timer. */
  poll(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.again = true;
    this.running ??= trackDelivery(this.db, this.run()).finally(() => { this.running = undefined; });
    return this.running;
  }

  private async run(): Promise<void> {
    try {
      while (this.again && !this.stopped) {
        this.again = false;
        while (!this.stopped) {
          const due = await dueOwnerInboxAlerts(this.db, ALERT_BATCH);
          const outcomes = await Promise.allSettled(due.map((id) => deliverOwnerInboxAlert(this.db, id, this.send, this.log)));
          // A database error leaves the alert due; the timer retries it rather than this loop.
          for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
          if (due.length < ALERT_BATCH) break;
        }
      }
      if (!this.stopped && Date.now() - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
        this.lastPruneAt = Date.now();
        while (!this.stopped && await pruneOwnerInboxAlerts(this.db)) { /* next batch */ }
      }
    } catch (error) {
      this.again = false;
      this.onError(error, { source: 'node.owner_inbox', op: 'poll' });
    }
  }
}
