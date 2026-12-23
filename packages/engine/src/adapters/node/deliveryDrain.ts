import type { EngineDb } from '../../ports/database.js';

interface Activity {
  count: number;
  empty?: () => void;
}
const closing = new WeakSet<EngineDb>();

export function deliveriesClosing(db: EngineDb): boolean {
  return closing.has(db);
}

const active = new WeakMap<EngineDb, Activity>();

// Include the gap between ACK commit and receipt dispatch. Tracking only
// SQL statements misses the batching timers and the async work between them.
export function trackDelivery<T>(db: EngineDb, task: Promise<T>): Promise<T> {
  return db.engineDialect === 'pg' ? trackPending(db, task) : task;
}

/** Socket close handlers must finish before either database is released. */
export function trackPending<T>(db: EngineDb, task: Promise<T>): Promise<T> {
  let activity = active.get(db);
  if (!activity) {
    activity = { count: 0 };
    active.set(db, activity);
  }
  const state = activity;
  state.count++;
  return task.finally(() => {
    if (--state.count === 0) {
      active.delete(db);
      state.empty?.();
    }
  });
}

/** Called once after closing ingress. Keep the existing overall shutdown budget. */
export async function drainDeliveries(db: EngineDb, timeoutMs: number): Promise<void> {
  closing.add(db);
  const state = active.get(db);
  if (!state) return;
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      console.warn('[node.realtime] delivery drain timed out', { pending: state.count });
      resolve();
    }, timeoutMs);
    state.empty = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}
