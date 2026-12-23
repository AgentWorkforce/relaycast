import { describe, expect, it, vi } from 'vitest';
import { CheckoutQueue } from '../checkoutQueue.js';
import { checkoutWorkspace, withCheckoutWorkspace } from '../../../lib/workspaceAdmission.js';

describe('PostgreSQL checkout fairness', () => {
  it('rotates across workspaces, keeps FIFO within a workspace, and restores each caller context', async () => {
    const queue = new CheckoutQueue(1, 500);
    const order: string[] = [];
    const fail = vi.fn();
    for (const id of ['a1', 'a2', 'a3', 'b1', 'c1', 'b2']) {
      withCheckoutWorkspace(id[0]!, () => queue.submit(() => {
        expect(checkoutWorkspace()).toBe(id[0]);
        order.push(id);
      }, fail));
    }
    expect(order).toEqual(['a1']);
    for (let i = 0; i < 5; i++) {
      queue.release();
      await Promise.resolve();
    }
    expect(order).toEqual(['a1', 'a2', 'b1', 'c1', 'a3', 'b2']);
    expect(fail).not.toHaveBeenCalled();
    queue.release();
  });

  it('removes expired tickets and rejects the rest on shutdown only once', () => {
    vi.useFakeTimers();
    try {
      const queue = new CheckoutQueue(1, 50);
      const run = vi.fn();
      const fail = vi.fn();
      queue.submit(run, fail);
      queue.submit(run, fail);
      vi.advanceTimersByTime(51);
      expect(fail).toHaveBeenCalledTimes(1);
      queue.submit(run, fail);
      queue.close();
      queue.release();
      queue.submit(run, fail);
      vi.advanceTimersByTime(100);
      expect(fail).toHaveBeenCalledTimes(3);
      expect(run).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});
