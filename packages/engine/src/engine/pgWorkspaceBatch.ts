import type { EngineDb } from '../ports/database.js';

/** Coalesce concurrent work only within a single database and workspace.
 * A duplicate key starts a new group, so only one caller owns each result.
 * Callers retain their node locks until the shared database operation settles.
 */
export function workspaceBatch<Input, Output>(
  limit: number, delayMs: number,
  apply: (db: EngineDb, workspace: string, inputs: Input[]) => Promise<Map<string, Output>>,
) {
  interface Slot {
    inputs: Map<string, Input>;
    result: Promise<Map<string, Output>>;
  }
  interface Queue {
    slots: Map<string, Slot>;
    pending: Map<string, number>;
    total: number;
  }
  const queues = new WeakMap<EngineDb, Queue>();
  return async (db: EngineDb, workspace: string, key: string, input: Input) => {
    let queue = queues.get(db);
    if (!queue) {
      queue = { slots: new Map(), pending: new Map(), total: 0 };
      queues.set(db, queue);
    }
    const byWorkspace = queue.slots;
    const count = queue.pending.get(workspace) ?? 0;
    // Bound timer and batch storage even with repeated keys. Excess callers
    // run individually under the normal pool timeout and owner barrier.
    if (count >= 16 * limit || queue.total >= 256 * limit) {
      return (await apply(db, workspace, [input])).get(key);
    }
    queue.pending.set(workspace, count + 1);
    queue.total++;
    let slot = byWorkspace.get(workspace);
    if (!slot || slot.inputs.size >= limit || slot.inputs.has(key)) {
      const inputs = new Map<string, Input>();
      const result = new Promise<void>(resolve => setTimeout(resolve, delayMs)).then(async () => {
        if (byWorkspace.get(workspace)?.inputs === inputs) byWorkspace.delete(workspace);
        try {
          return await apply(db, workspace, [...inputs.values()]);
        } catch (cause) {
          // Node control forwards error.message to the peer. Database errors
          // can embed every recipient's parameters in that string.
          if (inputs.size === 1) throw cause;
          throw new Error('Grouped delivery operation failed', { cause });
        }
      });
      slot = { inputs, result };
      byWorkspace.set(workspace, slot);
    }
    slot.inputs.set(key, input);
    try {
      return (await slot.result).get(key);
    } finally {
      queue.total--;
      const remaining = queue.pending.get(workspace)! - 1;
      if (remaining === 0) queue.pending.delete(workspace);
      else queue.pending.set(workspace, remaining);
    }
  };
}
