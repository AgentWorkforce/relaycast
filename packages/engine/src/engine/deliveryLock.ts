/**
 * The socket owner's send/mark barrier. Distinct from the node-control queue:
 * registration can replay while holding that queue, and an owner callback must
 * never wait for node-control admission while holding this barrier.
 *
 * Remote adapters must enter this barrier in the isolate that writes the socket
 * and handles its ACK, not in the worker that calls their transport port.
 */
const pending = new Map<string, Promise<void>>();

export function serializeNodeDeliveryOp<T>(workspaceId: string, nodeId: string, fn: () => Promise<T>): Promise<T> {
  const key = JSON.stringify([workspaceId, nodeId]);
  const previous = pending.get(key) ?? Promise.resolve();
  const result = previous.then(fn, fn);
  const tail = result.then(() => undefined, () => undefined);
  pending.set(key, tail);
  void tail.then(() => {
    if (pending.get(key) === tail) pending.delete(key);
  });
  return result;
}
