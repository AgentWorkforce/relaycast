/**
 * Cumulative acknowledgements for one agent on one connection. The first
 * arrival sets the floor, even if its handler subsequently fails. Only
 * successes beyond the first gap need storage.
 */
export class SeqWatermark {
  private high: number;
  private held?: Set<number>;

  constructor(firstArrival: number) {
    this.high = firstArrival - 1;
  }

  /** The new contiguous prefix if it advanced, otherwise no cumulative ack. */
  record(seq: number): number | null {
    if (seq <= this.high) return null;
    if (seq !== this.high + 1) {
      (this.held ??= new Set()).add(seq);
      return null;
    }

    this.high = seq;
    if (this.held) {
      while (this.held.delete(this.high + 1)) this.high += 1;
      if (this.held.size === 0) this.held = undefined;
    }
    return this.high;
  }
}
