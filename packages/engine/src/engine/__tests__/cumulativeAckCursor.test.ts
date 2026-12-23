import { describe, expect, it } from 'vitest';
import { cumulativeAckCursor } from '../delivery.js';

describe('cumulativeAckCursor', () => {
  it('consumes a contiguous prefix of rows the socket already wrote', () => {
    expect(cumulativeAckCursor(0, [
      { seq: 1, status: 'delivered' },
      { seq: 2, status: 'delivered' },
    ])).toBe(2);
  });

  it('stops at a queued hole and does not jump the cursor over it', () => {
    expect(cumulativeAckCursor(0, [
      { seq: 1, status: 'queued' },
      { seq: 2, status: 'delivered' },
    ])).toBe(0);
    expect(cumulativeAckCursor(0, [
      { seq: 1, status: 'delivered' },
      { seq: 2, status: 'queued' },
      { seq: 3, status: 'delivered' },
    ])).toBe(1);
  });

  it('stops at a failed row and at a missing seq', () => {
    expect(cumulativeAckCursor(0, [
      { seq: 1, status: 'delivered' },
      { seq: 2, status: 'failed' },
    ])).toBe(1);
    expect(cumulativeAckCursor(0, [
      { seq: 1, status: 'delivered' },
      { seq: 3, status: 'delivered' },
    ])).toBe(1);
  });

  it('crosses rows already acked or dead-lettered', () => {
    expect(cumulativeAckCursor(0, [
      { seq: 1, status: 'acked' },
      { seq: 2, status: 'dead_lettered' },
      { seq: 3, status: 'delivered' },
    ])).toBe(3);
  });
});
