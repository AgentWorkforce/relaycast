import { AsyncLocalStorage } from 'node:async_hooks';

// Scheduling only. Authorization and SQL scope must never use this value.
const workspace = new AsyncLocalStorage<string>();
export const checkoutWorkspace = () => workspace.getStore();
export function withCheckoutWorkspace<T>(id: string, fn: () => T): T {
  return workspace.run(id, fn);
}
