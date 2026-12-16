// Synthetic, test-only model of the proposed queue-only person delivery
// disposition contract (docs/person-queue-contract.md). It imports no engine
// code, touches no database and uses only throwaway in-process keys. It pins
// the contract's observable rules so a later implementation can be reviewed
// against them; it qualifies no backend.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';

const MAX_HANDLE_TTL_MS = 15 * 60_000;
const CLOCK_SKEW_MS = 30_000;
const MAX_REPLICA_LAG_MS = 5_000;
const REPLAY_WINDOW_MS = MAX_HANDLE_TTL_MS + CLOCK_SKEW_MS + MAX_REPLICA_LAG_MS;
const MAX_BODY_BYTES = 32 * 1024;
const HANDLE_VERSION = 1;
/** Reader release that understands the `disposed` status; the floor must reach it before any write. */
const DISPOSITION_READER_VERSION = 2;
const SETTLED_RETENTION_MS = 24 * 60 * 60_000;

type Status = 'queued' | 'delivered' | 'acked' | 'failed' | 'dead_lettered' | 'disposed';
const ACTIVE: readonly Status[] = ['queued', 'delivered'];

interface Row {
  id: string;
  workspaceId: string;
  recipientId: string;
  dmId: string;
  messageId: string;
  rootId: string | null;
  status: Status;
  disposition: { priorStatus: 'queued' | 'delivered'; disposedAt: number } | null;
  expiresAt: number | null;
  acceptedAt: number | null;
  ackedAt: number | null;
  settlement: string | null;
  explicitConsume: string | null;
  replyMessageId: string | null;
  repliedAt: number | null;
  settledAt: number | null;
}

interface Binding { w: string; p: string; c: string; m: string; d: string; s: string | null; iat: number; exp: number }
interface Tombstone { binding: Omit<Binding, 'iat' | 'exp'>; disposedAt: number; replayUntil: number }
interface Message { id: string; dmId: string; senderId: string; rootId: string | null; page: number }

interface State {
  rows: Map<string, Row>;
  tombstones: Map<string, Tombstone>;
  readReceipts: Set<string>;
  cumulativeCursor: Map<string, number>;
  presence: Map<string, number>;
  floor: { readerVersion: number; dispositionWrites: 'enabled' | 'disabled' };
  replicas: Map<string, { readerVersion: number; heartbeatAt: number }>;
}

interface Key { kid: string; secret: Buffer; retiredAt: number | null }

interface RequestContext {
  authenticated: boolean;
  browserChecksOk: boolean;
  personId: string;
  workspaceId: string;
  dmId: string;
}

type Reply = { status: number; body: Record<string, unknown> };

const b64u = (buf: Buffer) => buf.toString('base64url');

class SyntheticQueue {
  now = 1_800_000_000_000;
  writes = 0;
  backendQualified = true;
  failBeforeCommit = false;
  state: State;
  keys = new Map<string, Key>();
  signingKid: string | null = null;
  keyAcks = new Map<string, Set<string>>();
  members = new Map<string, Set<string>>();
  dms = new Map<string, { workspaceId: string; participants: [string, string]; active: boolean }>();
  messages: Message[] = [];

  constructor() {
    this.state = {
      rows: new Map(),
      tombstones: new Map(),
      readReceipts: new Set(),
      cumulativeCursor: new Map(),
      presence: new Map(),
      floor: { readerVersion: 1, dispositionWrites: 'disabled' },
      replicas: new Map(),
    };
  }

  // ---- Reader floor and replica fencing -------------------------------------------------

  heartbeat(replica: string, readerVersion: number): void {
    // A floor-aware binary below the persisted floor refuses to serve.
    if (readerVersion < this.state.floor.readerVersion) throw new Error('reader below floor: refuse to start');
    this.state.replicas.set(replica, { readerVersion, heartbeatAt: this.now });
  }

  raiseFloor(target: number): void {
    const live = [...this.state.replicas.values()].filter((r) => this.now - r.heartbeatAt <= 60_000);
    if (live.length === 0 || live.some((r) => r.readerVersion < target)) throw new Error('mixed-version readers live');
    this.state.floor.readerVersion = Math.max(this.state.floor.readerVersion, target);
  }

  lowerFloor(target: number): void {
    if (target >= DISPOSITION_READER_VERSION) return void (this.state.floor.readerVersion = target);
    const hasDispositions = [...this.state.rows.values()].some((r) => r.status === 'disposed' || r.disposition);
    if (hasDispositions || this.state.tombstones.size > 0) throw new Error('dispositions retained: floor is monotonic');
    this.state.floor.readerVersion = target;
  }

  setDispositionWrites(mode: 'enabled' | 'disabled'): void {
    if (mode === 'enabled' && this.state.floor.readerVersion < DISPOSITION_READER_VERSION) throw new Error('floor too low');
    this.state.floor.dispositionWrites = mode;
  }

  // ---- Dedicated key ring with replica-acknowledged rotation ----------------------------

  addVerifyKey(kid: string, secret = randomBytes(32)): void {
    this.keys.set(kid, { kid, secret, retiredAt: null });
    this.keyAcks.set(kid, new Set());
  }

  ackKey(replica: string, kid: string): void { this.keyAcks.get(kid)!.add(replica); }

  promoteSigning(kid: string): void {
    const acks = this.keyAcks.get(kid) ?? new Set();
    if ([...this.state.replicas.keys()].some((replica) => !acks.has(replica))) throw new Error('key not on every replica');
    if (this.signingKid) this.keys.get(this.signingKid)!.retiredAt = this.now;
    this.signingKid = kid;
  }

  removeKey(kid: string): void {
    const key = this.keys.get(kid)!;
    if (kid === this.signingKid || key.retiredAt === null || this.now < key.retiredAt + MAX_HANDLE_TTL_MS + CLOCK_SKEW_MS) {
      throw new Error('key may still verify an outstanding handle');
    }
    this.keys.delete(kid);
  }

  capable(): boolean {
    return this.backendQualified && this.signingKid !== null
      && this.state.floor.readerVersion >= DISPOSITION_READER_VERSION
      && this.state.floor.dispositionWrites === 'enabled';
  }

  seal(binding: Binding, key = this.keys.get(this.signingKid!)!): string {
    const kid = Buffer.from(key.kid, 'utf8');
    const aad = Buffer.concat([Buffer.from([HANDLE_VERSION, kid.length]), kid]);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key.secret, iv);
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(JSON.stringify(binding), 'utf8'), cipher.final()]);
    return b64u(Buffer.concat([aad, iv, cipher.getAuthTag(), ct]));
  }

  open(handle: string): Binding | null {
    try {
      const raw = Buffer.from(handle, 'base64url');
      if (b64u(raw) !== handle || raw.length < 2 || raw[0] !== HANDLE_VERSION) return null;
      const kidLen = raw[1]!;
      const aad = raw.subarray(0, 2 + kidLen);
      const key = this.keys.get(aad.subarray(2).toString('utf8'));
      if (!key) return null;
      const iv = raw.subarray(2 + kidLen, 14 + kidLen);
      const tag = raw.subarray(14 + kidLen, 30 + kidLen);
      const decipher = createDecipheriv('aes-256-gcm', key.secret, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const text = Buffer.concat([decipher.update(raw.subarray(30 + kidLen)), decipher.final()]).toString('utf8');
      return JSON.parse(text) as Binding;
    } catch {
      return null;
    }
  }

  // ---- Zero-write GET issuance ----------------------------------------------------------

  /** GET P/roots (scope null) or GET P/threads/{root}: never writes; handles only for eligible inbound rows. */
  getPage(ctx: RequestContext, scope: string | null, page = 1) {
    const before = this.snapshot();
    const rows = this.messages.filter((m) => m.dmId === ctx.dmId && m.page === page
      && (scope === null ? m.rootId === null : m.rootId === scope));
    const result = rows.map((m) => {
      // Lookup is scoped by workspace, recipient, conversation and root, never by message id alone.
      const row = [...this.state.rows.values()].find((r) => r.messageId === m.id && r.recipientId === ctx.personId
        && r.workspaceId === ctx.workspaceId && r.dmId === ctx.dmId && r.rootId === scope);
      const eligible = this.capable() && m.senderId !== ctx.personId && row && ACTIVE.includes(row.status)
        && row.settlement === null && (row.expiresAt === null || row.expiresAt > this.now);
      if (!eligible) return { id: m.id };
      const binding: Binding = {
        w: ctx.workspaceId, p: ctx.personId, c: ctx.dmId, m: m.id, d: row.id, s: scope,
        iat: this.now, exp: this.now + MAX_HANDLE_TTL_MS,
      };
      return { id: m.id, delivery_handles: [this.seal(binding)] };
    });
    expect(this.snapshot()).toEqual(before);
    return result;
  }

  // ---- POST P/acks ----------------------------------------------------------------------

  async dispose(ctx: RequestContext, rawBody: string): Promise<Reply> {
    const err = (status: number, error: string): Reply => ({ status, body: { error, message: error } });
    if (!ctx.authenticated) return err(401, 'unauthenticated');
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) return err(413, 'payload_too_large');
    let body: unknown;
    try { body = JSON.parse(rawBody); } catch { return err(400, 'invalid_ack'); }
    if (!isAckBody(body)) return err(400, 'invalid_ack');
    const dm = this.dms.get(ctx.dmId);
    const member = this.members.get(ctx.workspaceId)?.has(ctx.personId) ?? false;
    if (!ctx.browserChecksOk || !member || !dm || dm.workspaceId !== ctx.workspaceId
        || !dm.active || !dm.participants.includes(ctx.personId)) {
      return err(403, 'forbidden');
    }
    // Capability preflight covers backend, key ring and floor, before any handle is opened.
    if (!this.capable()) return err(503, 'queue_ack_unavailable');
    const binding = this.open(body.handles[0]!);
    if (!binding || binding.exp <= this.now || binding.iat > this.now + CLOCK_SKEW_MS
        || binding.exp - binding.iat > MAX_HANDLE_TTL_MS
        || binding.w !== ctx.workspaceId || binding.p !== ctx.personId || binding.c !== ctx.dmId
        || binding.s !== body.thread_id) {
      return err(404, 'delivery_unavailable');
    }
    return this.transaction((tx) => {
      // The fence is evaluated inside the write transaction, never only at preflight.
      if (tx.floor.readerVersion < DISPOSITION_READER_VERSION || tx.floor.dispositionWrites !== 'enabled') {
        return err(503, 'queue_ack_unavailable');
      }
      // Engine-owned authority is re-read inside the serialized transition: a revocation that
      // lands while the request is queued wins. Membership and DM rows live in the engine
      // database; Control's session and browser checks do not, and get no atomic guarantee.
      const txDm = this.dms.get(binding.c);
      if (!(this.members.get(binding.w)?.has(binding.p) ?? false) || !txDm || txDm.workspaceId !== binding.w
          || !txDm.active || !txDm.participants.includes(binding.p)) {
        return err(403, 'forbidden');
      }
      if (binding.exp <= this.now) return err(404, 'delivery_unavailable');
      const row = tx.rows.get(binding.d);
      const scope = { w: binding.w, p: binding.p, c: binding.c, m: binding.m, d: binding.d, s: binding.s };
      if (!row) {
        const t = tx.tombstones.get(binding.d);
        if (t && this.now <= t.replayUntil && sameScope(t.binding, scope)) return ok(0);
        return err(404, 'delivery_unavailable');
      }
      if (row.workspaceId !== binding.w || row.recipientId !== binding.p || row.dmId !== binding.c
          || row.messageId !== binding.m || row.rootId !== binding.s) {
        return err(404, 'delivery_unavailable');
      }
      // Disposition proof answers an authorized replay even after later genuine evidence
      // (for example a legacy ACK) moved the row on; the reply never touches that evidence.
      if (row.disposition !== null) return ok(0);
      if (!ACTIVE.includes(row.status) || row.settlement !== null) return err(409, 'delivery_conflict');
      // A delivery past its own expiry is left for the expiry sweep, which owns that outcome.
      if (row.expiresAt !== null && row.expiresAt <= this.now) return err(409, 'delivery_conflict');
      // Disposition writes only status and the disposition record: never settledAt, ackedAt,
      // acceptedAt, settlement or any other evidence timestamp.
      row.disposition = { priorStatus: row.status as 'queued' | 'delivered', disposedAt: this.now };
      row.status = 'disposed';
      tx.tombstones.set(row.id, { binding: scope, disposedAt: this.now, replayUntil: this.now + REPLAY_WINDOW_MS });
      return ok(1);
    });
  }

  /** Serialized, all-or-nothing unit with conditional transition on a private copy. */
  private chain: Promise<unknown> = Promise.resolve();
  private transaction(fn: (tx: State) => Reply): Promise<Reply> {
    const run = this.chain.then(async () => {
      const tx = cloneState(this.state);
      await Promise.resolve();
      const reply = fn(tx);
      const changed = reply.status === 200 && reply.body.changed === 1;
      if (changed && this.failBeforeCommit) throw new Error('injected failure before commit');
      if (changed) { this.state = tx; this.writes += 1; }
      return reply;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  // ---- Existing paths the disposition must not disturb ----------------------------------

  activeQueue(recipientId: string): string[] {
    return [...this.state.rows.values()].filter((r) => r.recipientId === recipientId && ACTIVE.includes(r.status)).map((r) => r.id);
  }

  /** Sender projection: a disposition is invisible; the prior status is shown. */
  senderStatus(id: string): string {
    const row = this.state.rows.get(id)!;
    if (row.status === 'disposed') return row.disposition!.priorStatus;
    return row.settlement ? 'delivered' : row.status;
  }

  /** Legacy per-delivery ACK stays genuine evidence, including after a disposition. */
  legacyAck(recipientId: string, id: string): void {
    const row = this.state.rows.get(id)!;
    if (row.recipientId !== recipientId || row.status === 'acked' || row.status === 'dead_lettered') return;
    row.status = 'acked';
    row.ackedAt = this.now;
    row.acceptedAt ??= this.now;
    this.state.readReceipts.add(`${row.messageId}:${recipientId}`);
    this.writes += 1;
  }

  expireDue(): void {
    for (const row of this.state.rows.values()) {
      if (ACTIVE.includes(row.status) && row.expiresAt !== null && row.expiresAt <= this.now) {
        row.status = 'dead_lettered';
        row.settledAt = this.now;
      }
    }
  }

  /** Settled history retention; a disposed row ages from disposition.disposedAt, never from settledAt. */
  pruneSettledRows(): void {
    for (const [id, row] of this.state.rows) {
      const retainedFrom = row.status === 'disposed' ? row.disposition!.disposedAt : row.settledAt;
      if (retainedFrom !== null && !ACTIVE.includes(row.status) && this.now - retainedFrom > SETTLED_RETENTION_MS) {
        this.state.rows.delete(id);
      }
    }
  }

  pruneTombstones(): void {
    for (const [id, t] of this.state.tombstones) if (this.now > t.replayUntil) this.state.tombstones.delete(id);
  }

  snapshot() { return cloneState(this.state); }
}

function ok(changed: 0 | 1): Reply { return { status: 200, body: { changed, unchanged: 1 - changed } }; }

function sameScope(a: Omit<Binding, 'iat' | 'exp'>, b: Omit<Binding, 'iat' | 'exp'>): boolean {
  return a.w === b.w && a.p === b.p && a.c === b.c && a.m === b.m && a.d === b.d && a.s === b.s;
}

function cloneState(s: State): State {
  return {
    rows: new Map([...s.rows].map(([k, v]) => [k, structuredClone(v)])),
    tombstones: new Map([...s.tombstones].map(([k, v]) => [k, structuredClone(v)])),
    readReceipts: new Set(s.readReceipts),
    cumulativeCursor: new Map(s.cumulativeCursor),
    presence: new Map(s.presence),
    floor: { ...s.floor },
    replicas: new Map([...s.replicas].map(([k, v]) => [k, { ...v }])),
  };
}

function isAckBody(body: unknown): body is { thread_id: string | null; handles: [string] } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const keys = Object.keys(body).sort();
  if (keys.length !== 2 || keys[0] !== 'handles' || keys[1] !== 'thread_id') return false;
  const { thread_id: threadId, handles } = body as Record<string, unknown>;
  if (threadId !== null && !(typeof threadId === 'string' && /^[1-9][0-9]{0,19}$/.test(threadId))) return false;
  return Array.isArray(handles) && handles.length === 1
    && typeof handles[0] === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(handles[0]);
}

// ---- Fixture ------------------------------------------------------------------------------

const P = 'person-1';
const PEER = 'agent-1';
const W = 'ws-1';
const DM = 'dm-1';
const ROOT1 = '1001';
const ROOT2 = '1002';
const ORDINARY = '1003';
const REPLY1 = '1011';
const REPLY2 = '1012';
const UNLOADED = '900';

function row(id: string, messageId: string, rootId: string | null, extra: Partial<Row> = {}): Row {
  return {
    id, workspaceId: W, recipientId: P, dmId: DM, messageId, rootId, status: 'delivered', disposition: null,
    expiresAt: null, acceptedAt: 1, ackedAt: null, settlement: null, explicitConsume: null,
    replyMessageId: null, repliedAt: null, settledAt: null, ...extra,
  };
}

function fixture(): { q: SyntheticQueue; ctx: RequestContext } {
  const q = new SyntheticQueue();
  q.members.set(W, new Set([P, PEER]));
  q.members.set('ws-2', new Set([P]));
  q.dms.set(DM, { workspaceId: W, participants: [P, PEER], active: true });
  q.dms.set('dm-2', { workspaceId: W, participants: [P, 'agent-2'], active: true });
  q.messages.push(
    { id: ROOT1, dmId: DM, senderId: PEER, rootId: null, page: 1 },
    { id: ROOT2, dmId: DM, senderId: PEER, rootId: null, page: 1 },
    { id: ORDINARY, dmId: DM, senderId: PEER, rootId: null, page: 1 },
    { id: REPLY1, dmId: DM, senderId: PEER, rootId: ROOT1, page: 1 },
    { id: REPLY2, dmId: DM, senderId: PEER, rootId: ROOT1, page: 1 },
    { id: UNLOADED, dmId: DM, senderId: PEER, rootId: null, page: 2 },
    { id: '1004', dmId: DM, senderId: P, rootId: null, page: 1 },
  );
  for (const r of [
    row('d-root1', ROOT1, null), row('d-root2', ROOT2, null, { status: 'queued' }), row('d-ord', ORDINARY, null, { replyMessageId: '77' }),
    row('d-r1', REPLY1, ROOT1), row('d-r2', REPLY2, ROOT1), row('d-old', UNLOADED, null),
    row('d-peer', '1004', null, { recipientId: PEER }),
  ]) q.state.rows.set(r.id, r);
  q.state.cumulativeCursor.set(P, 3);
  q.state.presence.set(P, 42);
  q.heartbeat('replica-a', DISPOSITION_READER_VERSION);
  q.heartbeat('replica-b', DISPOSITION_READER_VERSION);
  q.raiseFloor(DISPOSITION_READER_VERSION);
  q.addVerifyKey('k1');
  q.ackKey('replica-a', 'k1');
  q.ackKey('replica-b', 'k1');
  q.promoteSigning('k1');
  q.setDispositionWrites('enabled');
  q.writes = 0;
  return { q, ctx: { authenticated: true, browserChecksOk: true, personId: P, workspaceId: W, dmId: DM } };
}

const body = (handles: string[], threadId: string | null = null) => JSON.stringify({ thread_id: threadId, handles });
const handleFor = (page: { id: string; delivery_handles?: string[] }[], id: string) => page.find((m) => m.id === id)?.delivery_handles?.[0];

function untouched(q: SyntheticQueue, before: State, except: string[] = []) {
  for (const [id, r] of before.rows) if (!except.includes(id)) expect(q.state.rows.get(id)).toEqual(r);
  expect(q.state.readReceipts).toEqual(before.readReceipts);
  expect(q.state.cumulativeCursor).toEqual(before.cumulativeCursor);
  expect(q.state.presence).toEqual(before.presence);
}

describe('person queue disposition contract (synthetic)', () => {
  it('issues handles from GET with zero writes, only for eligible inbound rows on the loaded page', () => {
    const { q, ctx } = fixture();
    const roots = q.getPage(ctx, null);
    expect(roots.map((m) => m.id)).toEqual([ROOT1, ROOT2, ORDINARY, '1004']);
    expect(handleFor(roots, ORDINARY)).toMatch(/^[A-Za-z0-9_-]{1,512}$/);
    expect(handleFor(roots, '1004')).toBeUndefined();
    expect(roots.some((m) => m.id === UNLOADED)).toBe(false);
    const thread = q.getPage(ctx, ROOT1);
    expect(thread.map((m) => m.id)).toEqual([REPLY1, REPLY2]);
    expect(handleFor(q.getPage(ctx, ROOT2), REPLY1)).toBeUndefined();
    expect(q.writes).toBe(0);
    for (const m of [...roots, ...thread]) {
      for (const h of m.delivery_handles ?? []) {
        const raw = Buffer.from(h, 'base64url').toString('latin1');
        for (const id of [W, DM, P, 'd-ord', 'd-root1', 'd-r1', ORDINARY, ROOT1]) expect(raw).not.toContain(id);
      }
    }
  });

  it('scopes GET row lookup by conversation and root, not by message id alone', () => {
    const { q, ctx } = fixture();
    // A delivery row for the same message id but another conversation or root is never handled.
    q.state.rows.get('d-ord')!.dmId = 'dm-2';
    q.state.rows.get('d-r1')!.rootId = ROOT2;
    q.state.rows.get('d-root1')!.expiresAt = q.now;
    const roots = q.getPage(ctx, null);
    expect(handleFor(roots, ORDINARY)).toBeUndefined();
    expect(handleFor(roots, ROOT1)).toBeUndefined();
    expect(handleFor(roots, ROOT2)).toBeDefined();
    const thread = q.getPage(ctx, ROOT1);
    expect(handleFor(thread, REPLY1)).toBeUndefined();
    expect(handleFor(thread, REPLY2)).toBeDefined();
    expect(q.writes).toBe(0);
  });

  it('disposes only the returned ordinary row, then one reply, changing only queue eligibility', async () => {
    const { q, ctx } = fixture();
    const before = q.snapshot();
    const ord = handleFor(q.getPage(ctx, null), ORDINARY)!;
    expect(await q.dispose(ctx, body([ord]))).toEqual({ status: 200, body: { changed: 1, unchanged: 0 } });
    const reply = handleFor(q.getPage(ctx, ROOT1), REPLY1)!;
    expect(await q.dispose(ctx, body([reply], ROOT1))).toEqual({ status: 200, body: { changed: 1, unchanged: 0 } });
    expect(q.activeQueue(P)).toEqual(['d-root1', 'd-root2', 'd-r2', 'd-old']);
    untouched(q, before, ['d-ord', 'd-r1']);
    const ordRow = q.state.rows.get('d-ord')!;
    expect(ordRow).toMatchObject({
      status: 'disposed', disposition: { priorStatus: 'delivered', disposedAt: q.now },
      acceptedAt: 1, ackedAt: null, settlement: null, explicitConsume: null, replyMessageId: '77', repliedAt: null, settledAt: null,
    });
    expect(q.state.rows.get('d-r1')).toMatchObject({ ackedAt: null, settledAt: null, settlement: null });
    expect(q.senderStatus('d-ord')).toBe('delivered');
    expect(q.senderStatus('d-r1')).toBe('delivered');
  });

  it('never reissues after disposition; identical replay and lost response return unchanged', async () => {
    const { q, ctx } = fixture();
    const ord = handleFor(q.getPage(ctx, null), ORDINARY)!;
    await q.dispose(ctx, body([ord]));
    expect(handleFor(q.getPage(ctx, null), ORDINARY)).toBeUndefined();
    expect(await q.dispose(ctx, body([ord]))).toEqual({ status: 200, body: { changed: 0, unchanged: 1 } });
    expect(q.writes).toBe(1);
  });

  it('serializes concurrent devices: two valid handles for one row yield one change total', async () => {
    const { q, ctx } = fixture();
    const a = handleFor(q.getPage(ctx, null), ROOT2)!;
    const b = handleFor(q.getPage(ctx, null), ROOT2)!;
    expect(a).not.toBe(b);
    const results = await Promise.all([q.dispose(ctx, body([a])), q.dispose(ctx, body([b])), q.dispose(ctx, body([a]))]);
    expect(results.map((r) => r.body.changed).sort()).toEqual([0, 0, 1]);
    expect(q.writes).toBe(1);
    expect(q.state.rows.get('d-root2')!.disposition).toEqual({ priorStatus: 'queued', disposedAt: q.now });
  });

  it('rejects zero, two and malformed handle bodies before any write', async () => {
    const { q, ctx } = fixture();
    const before = q.snapshot();
    const h = handleFor(q.getPage(ctx, null), ORDINARY)!;
    const bad = [
      body([]), body([h, h]), JSON.stringify({ thread_id: null, handles: [h], extra: 1 }),
      JSON.stringify({ handles: [h] }), JSON.stringify({ thread_id: '01', handles: [h] }),
      JSON.stringify({ thread_id: 1001, handles: [h] }), JSON.stringify({ thread_id: null, handles: ['a'.repeat(513)] }),
      JSON.stringify({ thread_id: null, handles: ['not base64url!'] }), JSON.stringify({ threadId: null, handles: [h] }), 'nope',
    ];
    for (const b of bad) expect(await q.dispose(ctx, b)).toEqual({ status: 400, body: { error: 'invalid_ack', message: 'invalid_ack' } });
    expect((await q.dispose(ctx, ' '.repeat(MAX_BODY_BYTES) + body([h]))).status).toBe(413);
    expect(q.writes).toBe(0);
    expect(q.snapshot()).toEqual(before);
  });

  it('enforces exact scope: foreign workspace, DM, root and mixed scope fail without disclosure', async () => {
    const { q, ctx } = fixture();
    const top = handleFor(q.getPage(ctx, null), ORDINARY)!;
    const rep = handleFor(q.getPage(ctx, ROOT1), REPLY1)!;
    const unavailable = { status: 404, body: { error: 'delivery_unavailable', message: 'delivery_unavailable' } };
    expect(await q.dispose(ctx, body([top], ROOT1))).toEqual(unavailable);
    expect(await q.dispose(ctx, body([rep]))).toEqual(unavailable);
    expect(await q.dispose(ctx, body([rep], ROOT2))).toEqual(unavailable);
    expect(await q.dispose({ ...ctx, dmId: 'dm-2' }, body([top]))).toEqual(unavailable);
    q.dms.set('dm-x', { workspaceId: 'ws-2', participants: [P, 'agent-9'], active: true });
    expect(await q.dispose({ ...ctx, workspaceId: 'ws-2', dmId: 'dm-x' }, body([top]))).toEqual(unavailable);
    expect(q.writes).toBe(0);
  });

  it('rejects forged, tampered, unknown-key and expired handles; expiry never expires the delivery', async () => {
    const { q, ctx } = fixture();
    const h = handleFor(q.getPage(ctx, null), ORDINARY)!;
    const raw = Buffer.from(h, 'base64url');
    raw[raw.length - 1]! ^= 1;
    const foreign = new SyntheticQueue();
    foreign.addVerifyKey('k1');
    foreign.promoteSigning('k1');
    const forged = foreign.seal({ w: W, p: P, c: DM, m: ORDINARY, d: 'd-ord', s: null, iat: q.now, exp: q.now + 1000 });
    const unknownKid = foreign.seal({ w: W, p: P, c: DM, m: ORDINARY, d: 'd-ord', s: null, iat: q.now, exp: q.now + 1000 }, { kid: 'k9', secret: randomBytes(32), retiredAt: null });
    const overlong = q.seal({ w: W, p: P, c: DM, m: ORDINARY, d: 'd-ord', s: null, iat: q.now, exp: q.now + MAX_HANDLE_TTL_MS + 1 });
    for (const bad of [b64u(randomBytes(64)), b64u(raw), forged, unknownKid, overlong]) {
      expect((await q.dispose(ctx, body([bad]))).status).toBe(404);
    }
    q.now += MAX_HANDLE_TTL_MS;
    expect((await q.dispose(ctx, body([h]))).status).toBe(404);
    expect(q.state.rows.get('d-ord')!.status).toBe('delivered');
    const fresh = handleFor(q.getPage(ctx, null), ORDINARY)!;
    expect((await q.dispose(ctx, body([fresh]))).body).toEqual({ changed: 1, unchanged: 0 });
  });

  it('rechecks authority: revoked membership, ended DM, browser checks and authentication', async () => {
    const { q, ctx } = fixture();
    const h = handleFor(q.getPage(ctx, null), ORDINARY)!;
    expect((await q.dispose({ ...ctx, authenticated: false }, body([h]))).status).toBe(401);
    expect((await q.dispose({ ...ctx, browserChecksOk: false }, body([h]))).status).toBe(403);
    q.members.get(W)!.delete(P);
    expect((await q.dispose(ctx, body([h]))).status).toBe(403);
    q.members.get(W)!.add(P);
    q.dms.get(DM)!.active = false;
    expect((await q.dispose(ctx, body([h]))).status).toBe(403);
    expect(q.writes).toBe(0);
  });

  it('rechecks the fence, engine scope, active DM, recipient and expiry inside the serialized transition', async () => {
    const { q, ctx } = fixture();
    const page = q.getPage(ctx, null);
    const h = handleFor(page, ORDINARY)!;
    const before = q.snapshot();
    const forbidden = { status: 403, body: { error: 'forbidden', message: 'forbidden' } };
    const unavailable = { status: 404, body: { error: 'delivery_unavailable', message: 'delivery_unavailable' } };
    // Each request passes preflight synchronously and is then queued on the serialized
    // transaction chain; the revocation lands while it waits.
    const whileQueued = async (revoke: () => void, restore: () => void) => {
      const pending = q.dispose(ctx, body([h]));
      revoke();
      const reply = await pending;
      restore();
      return reply;
    };
    expect(await whileQueued(() => q.members.get(W)!.delete(P), () => q.members.get(W)!.add(P))).toEqual(forbidden);
    expect(await whileQueued(() => { q.dms.get(DM)!.active = false; }, () => { q.dms.get(DM)!.active = true; })).toEqual(forbidden);
    const dm = q.dms.get(DM)!;
    expect(await whileQueued(() => { dm.participants = [PEER, 'agent-3']; }, () => { dm.participants = [P, PEER]; })).toEqual(forbidden);
    expect(await whileQueued(() => { dm.workspaceId = 'ws-2'; }, () => { dm.workspaceId = W; })).toEqual(forbidden);
    // Writes disabled after preflight: the fence inside the transaction refuses the transition.
    expect(await whileQueued(() => q.setDispositionWrites('disabled'), () => q.setDispositionWrites('enabled')))
      .toEqual({ status: 503, body: { error: 'queue_ack_unavailable', message: 'queue_ack_unavailable' } });
    const issuedAt = q.now;
    expect(await whileQueued(() => { q.now = issuedAt + MAX_HANDLE_TTL_MS; }, () => { q.now = issuedAt; })).toEqual(unavailable);
    // The delivery's own expiry passing while queued leaves the row to the expiry sweep.
    expect(await whileQueued(() => { q.state.rows.get('d-ord')!.expiresAt = q.now; }, () => { q.state.rows.get('d-ord')!.expiresAt = null; }))
      .toEqual({ status: 409, body: { error: 'delivery_conflict', message: 'delivery_conflict' } });
    expect(q.writes).toBe(0);
    expect(q.snapshot()).toEqual(before);
    expect((await q.dispose(ctx, body([h]))).body).toEqual({ changed: 1, unchanged: 0 });
  });

  it('rolls back completely on failure before commit and a retry then applies once', async () => {
    const { q, ctx } = fixture();
    const h = handleFor(q.getPage(ctx, null), ORDINARY)!;
    const before = q.snapshot();
    q.failBeforeCommit = true;
    await expect(q.dispose(ctx, body([h]))).rejects.toThrow('injected');
    expect(q.snapshot()).toEqual(before);
    q.failBeforeCommit = false;
    expect((await q.dispose(ctx, body([h]))).body).toEqual({ changed: 1, unchanged: 0 });
  });

  it('keeps terminal evidence: conflicts return 409 and later genuine evidence still lands', async () => {
    const { q, ctx } = fixture();
    q.state.rows.get('d-root1')!.expiresAt = q.now + 1;
    const page = q.getPage(ctx, null);
    q.now += 2;
    q.expireDue();
    const before = q.snapshot();
    expect(await q.dispose(ctx, body([handleFor(page, ROOT1)!]))).toEqual({ status: 409, body: { error: 'delivery_conflict', message: 'delivery_conflict' } });
    untouched(q, before);
    // The disposed row's own expiry passes afterwards; the expiry sweep must leave it alone.
    q.state.rows.get('d-ord')!.expiresAt = q.now + 1;
    await q.dispose(ctx, body([handleFor(page, ORDINARY)!]));
    q.now += 2;
    q.expireDue();
    expect(q.state.rows.get('d-ord')).toMatchObject({ status: 'disposed', settledAt: null });
    q.legacyAck(P, 'd-ord');
    expect(q.state.rows.get('d-ord')).toMatchObject({ status: 'acked', disposition: { priorStatus: 'delivered' } });
    expect(q.state.readReceipts.has(`${ORDINARY}:${P}`)).toBe(true);
  });

  it('answers an authorized matching replay after a later genuine ACK as unchanged without overwriting it', async () => {
    const { q, ctx } = fixture();
    const h = handleFor(q.getPage(ctx, null), ORDINARY)!;
    expect((await q.dispose(ctx, body([h]))).body).toEqual({ changed: 1, unchanged: 0 });
    q.now += 1_000;
    q.legacyAck(P, 'd-ord');
    const terminal = q.snapshot();
    const writes = q.writes;
    q.now += 1_000;
    expect(await q.dispose(ctx, body([h]))).toEqual({ status: 200, body: { changed: 0, unchanged: 1 } });
    expect(q.writes).toBe(writes);
    expect(q.snapshot()).toEqual(terminal);
    expect(q.state.rows.get('d-ord')).toMatchObject({
      status: 'acked', ackedAt: terminal.rows.get('d-ord')!.ackedAt,
      disposition: { priorStatus: 'delivered', disposedAt: terminal.rows.get('d-ord')!.disposition!.disposedAt },
    });
    // The replay proof is binding-exact: the same handle under another scope still fails.
    expect((await q.dispose(ctx, body([h], ROOT1))).status).toBe(404);
  });

  it('answers replay after queue-row pruning until the replay window, independent of disposition retention', async () => {
    const { q, ctx } = fixture();
    const h = handleFor(q.getPage(ctx, null), ORDINARY)!;
    await q.dispose(ctx, body([h]));
    expect(q.state.rows.get('d-ord')!.settledAt).toBeNull();
    // Disposition retention ages from disposition.disposedAt. A retention shorter than the
    // replay window must not lose replay proof.
    q.pruneSettledRows();
    expect(q.state.rows.has('d-ord')).toBe(true);
    q.state.rows.get('d-ord')!.disposition!.disposedAt = q.now - SETTLED_RETENTION_MS - 1;
    q.pruneSettledRows();
    expect(q.state.rows.has('d-ord')).toBe(false);
    expect((await q.dispose(ctx, body([h]))).body).toEqual({ changed: 0, unchanged: 1 });
    q.pruneTombstones();
    expect(q.state.tombstones.has('d-ord')).toBe(true);
    // Replay proof expiring never removes a retained disposition record.
    const { q: q2, ctx: ctx2 } = fixture();
    await q2.dispose(ctx2, body([handleFor(q2.getPage(ctx2, null), ORDINARY)!]));
    q2.now += REPLAY_WINDOW_MS + 1;
    q2.pruneTombstones();
    expect(q2.state.tombstones.size).toBe(0);
    expect(q2.state.rows.get('d-ord')!.disposition).not.toBeNull();
  });

  it('fences mixed-version readers before any write and keeps the floor monotonic', async () => {
    const q = new SyntheticQueue();
    q.heartbeat('replica-a', DISPOSITION_READER_VERSION);
    q.heartbeat('replica-old', 1);
    expect(() => q.raiseFloor(DISPOSITION_READER_VERSION)).toThrow('mixed-version');
    expect(() => q.setDispositionWrites('enabled')).toThrow('floor too low');
    q.now += 61_000;
    q.heartbeat('replica-a', DISPOSITION_READER_VERSION);
    q.raiseFloor(DISPOSITION_READER_VERSION);
    expect(() => q.heartbeat('replica-old', 1)).toThrow('refuse to start');

    const { q: f, ctx } = fixture();
    await f.dispose(ctx, body([handleFor(f.getPage(ctx, null), ORDINARY)!]));
    expect(() => f.lowerFloor(1)).toThrow('monotonic');
  });

  it('rolls back writers safely through outstanding handles', async () => {
    const { q, ctx } = fixture();
    const page = q.getPage(ctx, null);
    const committed = handleFor(page, ORDINARY)!;
    const pending = handleFor(page, ROOT2)!;
    await q.dispose(ctx, body([committed])); // response lost
    q.setDispositionWrites('disabled');
    const before = q.snapshot();
    expect(handleFor(q.getPage(ctx, null), ROOT1)).toBeUndefined();
    expect((await q.dispose(ctx, body([pending]))).status).toBe(503);
    expect((await q.dispose(ctx, body([committed]))).status).toBe(503);
    // Capability is refused before any handle is opened: a closed server never answers 404,
    // which would tell the client to re-fetch.
    expect((await q.dispose(ctx, body([b64u(randomBytes(64))]))).status).toBe(503);
    expect((await q.dispose(ctx, body([committed], ROOT1))).status).toBe(503);
    expect(q.snapshot()).toEqual(before);
    expect(q.senderStatus('d-ord')).toBe('delivered');
    q.setDispositionWrites('enabled');
    expect((await q.dispose(ctx, body([committed]))).body).toEqual({ changed: 0, unchanged: 1 });
    expect((await q.dispose(ctx, body([pending]))).body).toEqual({ changed: 1, unchanged: 0 });
  });

  it('rotates keys with replica-acknowledged overlap and refuses early removal', async () => {
    const { q, ctx } = fixture();
    const old = handleFor(q.getPage(ctx, null), ORDINARY)!;
    q.addVerifyKey('k2');
    q.ackKey('replica-a', 'k2');
    expect(() => q.promoteSigning('k2')).toThrow('every replica');
    q.ackKey('replica-b', 'k2');
    q.promoteSigning('k2');
    expect(() => q.removeKey('k1')).toThrow('outstanding');
    const fresh = handleFor(q.getPage(ctx, null), ROOT2)!;
    expect((await q.dispose(ctx, body([old]))).body.changed).toBe(1);
    expect((await q.dispose(ctx, body([fresh]))).body.changed).toBe(1);
    q.now += MAX_HANDLE_TTL_MS + CLOCK_SKEW_MS;
    q.removeKey('k1');
    expect((await q.dispose(ctx, body([old]))).status).toBe(404);
  });

  it('closes unsupported servers: no handles, 503 refusal, and clients never fall back', async () => {
    const { q, ctx } = fixture();
    const h = handleFor(q.getPage(ctx, null), ORDINARY)!;
    q.backendQualified = false;
    expect(q.getPage(ctx, null).every((m) => !('delivery_handles' in m))).toBe(true);
    expect(await q.dispose(ctx, body([h]))).toEqual({ status: 503, body: { error: 'queue_ack_unavailable', message: 'queue_ack_unavailable' } });

    // Client model: retry only the identical single-handle request after transport loss; never a legacy ACK.
    const sent: string[] = [];
    let legacyAcks = 0;
    const submit = async (transport: (b: string) => Promise<Reply>, handle: string) => {
      const request = body([handle]);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          sent.push(request);
          return await transport(request);
        } catch { /* bounded backoff elided */ }
      }
      return null;
    };
    const oldServer = async () => ({ status: 404, body: { error: 'not_found', message: 'not_found' } });
    expect((await submit(oldServer, h))?.status).toBe(404);
    q.backendQualified = true;
    let drop = true;
    const lossy = async (b: string) => {
      const reply = await q.dispose(ctx, b);
      if (drop) { drop = false; throw new Error('response lost'); }
      return reply;
    };
    expect((await submit(lossy, h))?.body).toEqual({ changed: 0, unchanged: 1 });
    expect(new Set(sent.slice(1)).size).toBe(1);
    expect(legacyAcks).toBe(0);
    expect(q.writes).toBe(1);
  });

  it('old clients that ignore delivery_handles change nothing and keep legacy behaviour', () => {
    const { q, ctx } = fixture();
    const before = q.snapshot();
    q.getPage(ctx, null).map(({ id }) => id);
    expect(q.snapshot()).toEqual(before);
    q.legacyAck(P, 'd-root1');
    expect(q.state.rows.get('d-root1')!.status).toBe('acked');
    expect(q.state.rows.get('d-root1')!.disposition).toBeNull();
  });
});
