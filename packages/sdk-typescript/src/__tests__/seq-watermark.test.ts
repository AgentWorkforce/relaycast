import { describe, expect, it } from 'vitest';
import { SeqWatermark } from './legacy-seq-watermark.js';

// Independent finite specification: bit i means sequence i+1 is covered.
const width = 6;
const sequences = Array.from({ length: width }, (_, i) => i + 1);
const bit = (seq: number) => 2 ** (seq - 1);

function prefix(covered: number): number {
  const firstMissing = sequences.find((seq) => (covered & bit(seq)) === 0);
  return firstMissing === undefined ? width : firstMissing - 1;
}

function replay(mask: number, anchor: number): SeqWatermark {
  const tracker = new SeqWatermark(anchor);
  for (let seq = width; seq >= 1; seq--) {
    if (mask & bit(seq)) tracker.record(seq);
  }
  return tracker;
}

describe('legacy cumulative acknowledgement', () => {
  it('agrees with the prefix specification for every anchor, mask and next success on [1,6]', () => {
    for (const anchor of sequences) {
      for (let mask = 0; mask < 2 ** width; mask++) {
        for (const next of sequences) {
          const tracker = replay(mask, anchor);
          let covered = (bit(anchor) - 1) | mask;
          // The ascending suffix observes the resulting state: each original
          // hole advances when filled and every already-covered position is silent.
          const expected = [];
          const observed = [];
          for (const seq of [next, ...sequences]) {
            const before = prefix(covered);
            covered |= bit(seq);
            const after = prefix(covered);
            expected.push(after === before ? null : after);
            observed.push(tracker.record(seq));
          }
          expect(observed, JSON.stringify({ anchor, mask, next })).toEqual(expected);
        }
      }
    }
  });

  it('distinguishes all 65 states using two wire-output experiments', () => {
    // Run each suffix from a fresh copy of the same history. The probe at 2
    // distinguishes an unanchored tracker from an anchored empty mask.
    const signatures = new Set<string>();
    for (const mask of [null, ...Array.from({ length: 2 ** width }, (_, i) => i)]) {
      const signature = [[2], sequences].map((suffix) => {
        const tracker = mask === null ? new SeqWatermark(suffix[0]!) : replay(mask, 1);
        return suffix.map((seq) => tracker.record(seq));
      });
      signatures.add(JSON.stringify(signature));
    }
    expect(signatures.size).toBe(2 ** width + 1);
  });

  it('closes a gap at the largest safe sequence without wrapping', () => {
    const end = Number.MAX_SAFE_INTEGER;
    const tracker = new SeqWatermark(end - 1);
    expect(tracker.record(end)).toBeNull();
    expect(tracker.record(end - 1)).toBe(end);
    expect(tracker.record(end)).toBeNull();
  });
});
