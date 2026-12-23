import { AsyncResource } from 'node:async_hooks';
import { checkoutWorkspace } from '../../lib/workspaceAdmission.js';

type Ticket = { run: () => void; cancel: (error: Error) => void };

// The unscheduled lane is shared by authentication, maintenance and work
// outside requests. Only an authenticated principal gets its own lane.
export class CheckoutQueue {
  private readonly pending = new Map<string | undefined, Set<Ticket>>();
  private active = 0;
  private waiting = 0;
  private closed = false;

  constructor(private readonly max: number, private readonly timeout: number) {}

  submit(run: () => void, fail: (error: Error) => void) {
    if (this.closed) return fail(new Error('PostgreSQL pool is closing'));
    if (this.active < this.max && !this.waiting) {
      this.active++;
      return run();
    }
    if (this.waiting >= 4096) return fail(new Error('PostgreSQL checkout queue is full'));
    const key = checkoutWorkspace();
    const lane = this.pending.get(key) ?? new Set<Ticket>();
    const ticket: Ticket = {
      run: AsyncResource.bind(() => { clearTimeout(timer); run(); }),
      cancel: AsyncResource.bind((err: Error) => { clearTimeout(timer); fail(err); }),
    };
    const timer = setTimeout(() => {
      if (!lane.delete(ticket)) return;
      this.waiting--;
      if (!lane.size) this.pending.delete(key);
      ticket.cancel(new Error('timeout exceeded when waiting for a PostgreSQL connection'));
    }, this.timeout);
    lane.add(ticket);
    this.waiting++;
    this.pending.set(key, lane);
  }

  release() {
    this.active--;
    if (this.waiting && !this.closed) queueMicrotask(() => this.pump());
  }

  private pump() {
    while (!this.closed && this.active < this.max && this.waiting) {
      const [key, lane] = this.pending.entries().next().value!;
      const ticket = lane.values().next().value!;
      this.pending.delete(key);
      lane.delete(ticket);
      if (lane.size) this.pending.set(key, lane);
      this.waiting--;
      this.active++;
      ticket.run();
    }
  }

  close() {
    this.closed = true;
    const lanes = [...this.pending.values()];
    this.pending.clear();
    this.waiting = 0;
    for (const lane of lanes) {
      for (const ticket of lane) ticket.cancel(new Error('PostgreSQL pool is closing'));
    }
  }
}
