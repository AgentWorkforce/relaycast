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
const IV_BYTES = 12;
const TAG_BYTES = 16;
const INT64_MAX = 9_223_372_036_854_775_807n;
/** Reader release that understands the `disposed` status; the floor must reach it before any write. */
const DISPOSITION_READER_VERSION = 2;
const HEARTBEAT_LIVENESS_MS = 60_000;
const DAY_MS = 86_400_000;
/** Engine default `deliveryTtlDays` (engine/boundedRetention.ts, engine/rowidRetention.ts). */
const DELIVERY_TTL_DAYS = 90;

type Status = 'queued' | 'delivered' | 'acked' | 'failed' | 'dead_lettered' | 'disposed';
const ACTIVE: readonly Status[] = ['queued', 'delivered'];
/**
 * One status list for the settled retention partial index and for both the
 * candidate and delete predicates. Release A widens all of them together.
 */
const SETTLED: readonly Status[] = ['acked', 'failed', 'dead_lettered', 'disposed'];

interface Row {
  id: string;
  workspaceId: string;
  recipientId: string;
  dmId: string;
  messageId: string;
  rootId: string | null;
  status: Status;
  disposition: { priorStatus: 'queued' | 'delivered'; disposedAt: number } | null;
  /** Unix seconds, like `deliveries.created_at`; the retention key with `id`. */
  createdAt: number;
  expiresAt: number | null;
  acceptedAt: number | null;
  ackedAt: number | null;
  deadLetteredAt: number | null;
  settlement: string | null;
  explicitConsume: string | null;
  replyMessageId: string | null;
  repliedAt: number | null;
}

interface Binding { w: string; p: string; c: string; m: string; d: string; s: string | null; iat: number; exp: number }
type Scope = Omit<Binding, 'iat' | 'exp'>;
interface Tombstone { binding: Scope; disposedAt: number; replayUntil: number }
interface Message { id: string; dmId: string; senderId: string; rootId: string | null; page: number }
type PageItem = { id: string; delivery_handles?: string[] };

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

  /**
   * Boot and every heartbeat: read the floor first and refuse below it; only an
   * admitted reader then records its heartbeat (one conditional write).
   */
  heartbeat(replica: string, readerVersion: number): void {
    if (readerVersion < this.state.floor.readerVersion) throw new Error('reader below floor: refuse to start');
    this.state.replicas.set(replica, { readerVersion, heartbeatAt: this.now });
  }

  raiseFloor(target: number): void {
    const live = [...this.state.replicas.values()].filter((r) => this.now - r.heartbeatAt <= HEARTBEAT_LIVENESS_MS);
    if (live.length === 0 || live.some((r) => r.readerVersion < target)) throw new Error('mixed-version readers live');
    this.state.floor.readerVersion = Math.max(this.state.floor.readerVersion, target);
  }

  lowerFloor(target: number): void {
    // Never raises: only raiseFloor, with its heartbeat check, may move the floor up.
    if (target >= this.state.floor.readerVersion) return;
    if (target < DISPOSITION_READER_VERSION) {
      const hasDispositions = [...this.state.rows.values()].some((r) => r.status === 'disposed' || r.disposition);
      if (hasDispositions || this.state.tombstones.size > 0) throw new Error('dispositions retained: floor is monotonic');
    }
    this.state.floor.readerVersion = target;
  }

  setDispositionWrites(mode: 'enabled' | 'disabled'): void {
    if (mode === 'enabled' && this.state.floor.readerVersion < DISPOSITION_READER_VERSION) throw new Error('floor too low');
    this.state.floor.dispositionWrites = mode;
  }

  // ---- Dedicated key ring with replica-acknowledged rotation ----------------------------

  addVerifyKey(kid: string, secret = randomBytes(32)): void {
    // A kid names one secret for life; replacing it would void outstanding handles unacknowledged.
    if (this.keys.has(kid)) throw new Error('kid already in the key ring');
    this.keys.set(kid, { kid, secret, retiredAt: null });
    this.keyAcks.set(kid, new Set());
  }

  ackKey(replica: string, kid: string): void { this.keyAcks.get(kid)!.add(replica); }

  promoteSigning(kid: string): void {
    const acks = this.keyAcks.get(kid) ?? new Set();
    // Live means inside the heartbeat liveness window, the same test the floor raise uses.
    const live = [...this.state.replicas].filter(([, r]) => this.now - r.heartbeatAt <= HEARTBEAT_LIVENESS_MS);
    if (live.some(([replica]) => !acks.has(replica))) throw new Error('key not on every replica');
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

  /** Step 5 of the check order and the issuance gate: backend, key ring and floor. */
  capable(): boolean {
    return this.backendQualified && this.signingKid !== null
      && this.state.floor.readerVersion >= DISPOSITION_READER_VERSION
      && this.state.floor.dispositionWrites === 'enabled';
  }

  seal(binding: Binding, key = this.keys.get(this.signingKid!)!): string {
    const kid = Buffer.from(key.kid, 'ascii');
    const aad = Buffer.concat([Buffer.from([HANDLE_VERSION, kid.length]), kid]);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key.secret, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(JSON.stringify(binding), 'utf8'), cipher.final()]);
    return b64u(Buffer.concat([aad, iv, cipher.getAuthTag(), ct]));
  }

  /**
   * Strict layout `version | kid_len | kid | iv(12) | tag(16) | ciphertext(>=1)`:
   * canonical base64url, a non-empty base64url-alphabet kid, exactly 16 tag bytes.
   */
  open(handle: string): Binding | null {
    try {
      const raw = Buffer.from(handle, 'base64url');
      if (b64u(raw) !== handle || raw.length < 2 || raw[0] !== HANDLE_VERSION) return null;
      const kidLen = raw[1]!;
      const ivAt = 2 + kidLen;
      const tagAt = ivAt + IV_BYTES;
      const ctAt = tagAt + TAG_BYTES;
      if (kidLen === 0 || raw.length <= ctAt) return null;
      const kidText = raw.subarray(2, ivAt).toString('latin1');
      if (!/^[A-Za-z0-9_-]+$/.test(kidText)) return null;
      const key = this.keys.get(kidText);
      if (!key) return null;
      const decipher = createDecipheriv('aes-256-gcm', key.secret, raw.subarray(ivAt, tagAt), { authTagLength: TAG_BYTES });
      decipher.setAAD(raw.subarray(0, ivAt));
      decipher.setAuthTag(raw.subarray(tagAt, ctAt));
      const text = Buffer.concat([decipher.update(raw.subarray(ctAt)), decipher.final()]).toString('utf8');
      return JSON.parse(text) as Binding;
    } catch {
      return null;
    }
  }

  // ---- Zero-write GET issuance ----------------------------------------------------------

  /** GET P/roots (scope null) or GET P/threads/{root}: never writes; handles only for eligible inbound rows. */
  getPage(ctx: RequestContext, scope: string | null, page = 1): PageItem[] {
    const rows = this.messages.filter((m) => m.dmId === ctx.dmId && m.page === page
      && (scope === null ? m.rootId === null : m.rootId === scope));
    return rows.map((m) => {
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
      const scope: Scope = { w: binding.w, p: binding.p, c: binding.c, m: binding.m, d: binding.d, s: binding.s };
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
      // Disposition writes only status and the disposition record: never ackedAt, acceptedAt,
      // deadLetteredAt, repliedAt, settlement, explicitConsume or created_at.
      row.disposition = { priorStatus: row.status as 'queued' | 'delivered', disposedAt: this.now };
      row.status = 'disposed';
      tx.tombstones.set(row.id, { binding: scope, disposedAt: this.now, replayUntil: this.now + REPLAY_WINDOW_MS });
      return ok(1);
    });
  }

  /**
   * Serialized, all-or-nothing unit with conditional transition on a private copy.
   * Snapshot, checks and commit are one step with no yield between them, so a write from
   * another path (legacy ACK, expiry sweep, writer shutdown) lands wholly before or wholly
   * after and is never overwritten by the commit.
   */
  private chain: Promise<unknown> = Promise.resolve();
  private transaction(fn: (tx: State) => Reply): Promise<Reply> {
    const run = this.chain.then(() => {
      const tx = cloneState(this.state);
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
        row.deadLetteredAt = this.now;
      }
    }
  }

  /**
   * Settled history retention, as the engine runs it: walk the partial index in
   * (created_at, id) order and delete a row only when `created_at * 1000 < now - ttl`.
   * A disposed row ages exactly like any other settled row; disposedAt is never a key.
   * Returns the deleted ids in index order.
   */
  pruneSettledRows(ttlDays = DELIVERY_TTL_DAYS): string[] {
    const cutoff = this.now - ttlDays * DAY_MS;
    const candidates = [...this.state.rows.values()]
      .filter((r) => SETTLED.includes(r.status))
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const deleted: string[] = [];
    for (const r of candidates) {
      if (r.createdAt * 1000 < cutoff && SETTLED.includes(r.status)) {
        this.state.rows.delete(r.id);
        deleted.push(r.id);
      }
    }
    return deleted;
  }

  pruneTombstones(): void {
    for (const [id, t] of this.state.tombstones) if (this.now > t.replayUntil) this.state.tombstones.delete(id);
  }

  snapshot() { return cloneState(this.state); }
}

function ok(changed: 0 | 1): Reply { return { status: 200, body: { changed, unchanged: 1 - changed } }; }

function sameScope(a: Scope, b: Scope): boolean {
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

/** `thread_id` is null or a canonical positive signed int64 in decimal. */
function isRootId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= INT64_MAX;
}

function isAckBody(body: unknown): body is { thread_id: string | null; handles: [string] } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const keys = Object.keys(body).sort();
  if (keys.length !== 2 || keys[0] !== 'handles' || keys[1] !== 'thread_id') return false;
  const { thread_id: threadId, handles } = body as Record<string, unknown>;
  if (threadId !== null && !isRootId(threadId)) return false;
  return Array.isArray(handles) && handles.length === 1
    && typeof handles[0] === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(handles[0]);
}

// ---- Client model (the documented client rules) ---------------------------------------------

type Outcome = 'no_action' | 'done' | 'refetch' | 'gave_up';

/**
 * A client following the contract: submit only a displayed row's own handle,
 * retry only the identical request after transport loss (bounded), re-fetch on
 * `delivery_unavailable`, and otherwise do nothing. It has no fallback path.
 */
class Client {
  sent: string[] = [];
  refetches = 0;
  constructor(private transport: (request: string) => Promise<Reply>, private maxAttempts = 3) {}

  async onDisplayed(item: PageItem, scope: string | null): Promise<Outcome> {
    const handle = item.delivery_handles?.[0];
    if (!handle) return 'no_action';
    const request = body([handle], scope);
    let reply: Reply | null = null;
    for (let attempt = 0; attempt < this.maxAttempts && reply === null; attempt += 1) {
      this.sent.push(request);
      try { reply = await this.transport(request); } catch { /* bounded backoff elided */ }
    }
    if (reply === null) return 'gave_up';
    if (reply.status === 200) return 'done';
    if (reply.status === 404 && reply.body.error === 'delivery_unavailable') {
      this.refetches += 1;
      return 'refetch';
    }
    return 'no_action';
  }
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
const FIXTURE_NOW = 1_800_000_000_000;

function row(id: string, messageId: string, rootId: string | null, extra: Partial<Row> = {}): Row {
  return {
    id, workspaceId: W, recipientId: P, dmId: DM, messageId, rootId, status: 'delivered', disposition: null,
    createdAt: FIXTURE_NOW / 1000 - 60, expiresAt: null, acceptedAt: 1, ackedAt: null, deadLetteredAt: null,
    settlement: null, explicitConsume: null, replyMessageId: null, repliedAt: null, ...extra,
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
const handleFor = (page: PageItem[], id: string) => page.find((m) => m.id === id)?.delivery_handles?.[0];
const UNAVAILABLE = { status: 404, body: { error: 'delivery_unavailable', message: 'delivery_unavailable' } };
const INVALID = { status: 400, body: { error: 'invalid_ack', message: 'invalid_ack' } };

function untouched(q: SyntheticQueue, before: State, except: string[] = []) {
  for (const [id, r] of before.rows) if (!except.includes(id)) expect(q.state.rows.get(id)).toEqual(r);
  expect(q.state.readReceipts).toEqual(before.readReceipts);
  expect(q.state.cumulativeCursor).toEqual(before.cumulativeCursor);
  expect(q.state.presence).toEqual(before.presence);
}

describe('person queue disposition contract (synthetic)', () => {
  it('issues handles from GET with zero writes, only for eligible inbound rows on the loaded page', () => {
    const { q, ctx } = fixture();
    const before = q.snapshot();
    const roots = q.getPage(ctx, null);
    expect(roots.map((m) => m.id)).toEqual([ROOT1, ROOT2, ORDINARY, '1004']);
    expect(roots.filter((m) => m.delivery_handles).map((m) => m.id)).toEqual([ROOT1, ROOT2, ORDINARY]);
    expect(handleFor(roots, ORDINARY)).toMatch(/^[A-Za-z0-9_-]{1,512}$/);
    expect(handleFor(roots, '1004')).toBeUndefined();
    const thread = q.getPage(ctx, ROOT1);
    expect(thread.map((m) => m.id)).toEqual([REPLY1, REPLY2]);
    expect(thread.every((m) => m.delivery_handles?.length === 1)).toBe(true);
    expect(q.getPage(ctx, ROOT2)).toEqual([]);
    // The unloaded row has an active delivery but gets a handle only on its own page.
    expect(handleFor(q.getPage(ctx, null, 2), UNLOADED)).toBeDefined();
    expect(q.snapshot()).toEqual(before);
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
    const before = q.snapshot();
    const roots = q.getPage(ctx, null);
    expect(handleFor(roots, ORDINARY)).toBeUndefined();
    expect(handleFor(roots, ROOT1)).toBeUndefined();
    expect(handleFor(roots, ROOT2)).toBeDefined();
    const thread = q.getPage(ctx, ROOT1);
    expect(handleFor(thread, REPLY1)).toBeUndefined();
    expect(handleFor(thread, REPLY2)).toBeDefined();
    expect(q.snapshot()).toEqual(before);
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
    // Only status and the disposition record change; every real evidence column and created_at stay.
    expect(q.state.rows.get('d-ord')).toEqual({
      ...before.rows.get('d-ord')!, status: 'disposed', disposition: { priorStatus: 'delivered', disposedAt: q.now },
    });
    expect(q.state.rows.get('d-r1')).toEqual({
      ...before.rows.get('d-r1')!, status: 'disposed', disposition: { priorStatus: 'delivered', disposedAt: q.now },
    });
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
      JSON.stringify({ handles: [h] }), JSON.stringify({ thread_id: 1001, handles: [h] }),
      JSON.stringify({ thread_id: null, handles: ['a'.repeat(513)] }), JSON.stringify({ thread_id: null, handles: [''] }),
      JSON.stringify({ thread_id: null, handles: ['not base64url!'] }), JSON.stringify({ thread_id: null, handles: [`${h}=`] }),
      JSON.stringify({ threadId: null, handles: [h] }), 'nope',
    ];
    for (const b of bad) expect(await q.dispose(ctx, b)).toEqual(INVALID);
    expect((await q.dispose(ctx, ' '.repeat(MAX_BODY_BYTES) + body([h]))).status).toBe(413);
    expect(q.snapshot()).toEqual(before);
  });

  it('bounds thread_id to a canonical positive signed int64', async () => {
    const { q, ctx } = fixture();
    const before = q.snapshot();
    const h = handleFor(q.getPage(ctx, null), ORDINARY)!;
    const max = INT64_MAX.toString();
    expect(max).toBe('9223372036854775807');
    for (const id of ['0', '01', '-1', '+1', '1.0', ' 1', '1e3', (INT64_MAX + 1n).toString(), '9'.repeat(19), '1'.repeat(20)]) {
      expect(await q.dispose(ctx, body([h], id))).toEqual(INVALID);
    }
    // In-range ids pass shape checks and then fail only on binding (top-level handle, thread scope).
    for (const id of ['1', max]) expect(await q.dispose(ctx, body([h], id))).toEqual(UNAVAILABLE);
    expect(q.snapshot()).toEqual(before);
    // A root at the int64 ceiling is fully usable end to end.
    q.messages.push({ id: '1013', dmId: DM, senderId: PEER, rootId: max, page: 1 });
    q.state.rows.set('d-max', row('d-max', '1013', max));
    const top = handleFor(q.getPage(ctx, max), '1013')!;
    expect(await q.dispose(ctx, body([top], max))).toEqual({ status: 200, body: { changed: 1, unchanged: 0 } });
  });

  it('evaluates checks in the documented order: 401, 413, 400, 403, 503, then 404', async () => {
    const { q, ctx } = fixture();
    const before = q.snapshot();
    const oversized = ' '.repeat(MAX_BODY_BYTES + 1);
    const garbage = body([b64u(randomBytes(48))]);
    expect((await q.dispose({ ...ctx, authenticated: false, browserChecksOk: false }, oversized)).status).toBe(401);
    expect((await q.dispose({ ...ctx, browserChecksOk: false }, oversized)).status).toBe(413);
    expect((await q.dispose({ ...ctx, browserChecksOk: false }, body([])))).toEqual(INVALID);
    q.setDispositionWrites('disabled');
    expect((await q.dispose({ ...ctx, browserChecksOk: false }, garbage)).status).toBe(403);
    // The capability gate (floor included) answers before any handle is opened.
    expect((await q.dispose(ctx, garbage)).status).toBe(503);
    q.setDispositionWrites('enabled');
    q.backendQualified = false;
    expect((await q.dispose(ctx, garbage)).status).toBe(503);
    q.backendQualified = true;
    expect(await q.dispose(ctx, garbage)).toEqual(UNAVAILABLE);
    expect(q.snapshot()).toEqual(before);
  });

  it('enforces exact scope: foreign workspace, DM, root and mixed scope fail without disclosure', async () => {
    const { q, ctx } = fixture();
    const before = q.snapshot();
    const top = handleFor(q.getPage(ctx, null), ORDINARY)!;
    const rep = handleFor(q.getPage(ctx, ROOT1), REPLY1)!;
    expect(await q.dispose(ctx, body([top], ROOT1))).toEqual(UNAVAILABLE);
    expect(await q.dispose(ctx, body([rep]))).toEqual(UNAVAILABLE);
    expect(await q.dispose(ctx, body([rep], ROOT2))).toEqual(UNAVAILABLE);
    expect(await q.dispose({ ...ctx, dmId: 'dm-2' }, body([top]))).toEqual(UNAVAILABLE);
    q.dms.set('dm-x', { workspaceId: 'ws-2', participants: [P, 'agent-9'], active: true });
    expect(await q.dispose({ ...ctx, workspaceId: 'ws-2', dmId: 'dm-x' }, body([top]))).toEqual(UNAVAILABLE);
    expect(q.snapshot()).toEqual(before);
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
    const future = q.seal({ w: W, p: P, c: DM, m: ORDINARY, d: 'd-ord', s: null, iat: q.now + CLOCK_SKEW_MS + 1, exp: q.now + CLOCK_SKEW_MS + 2 });
    for (const bad of [b64u(randomBytes(64)), b64u(raw), forged, unknownKid, overlong, future]) {
      expect(await q.dispose(ctx, body([bad]))).toEqual(UNAVAILABLE);
    }
    q.now += MAX_HANDLE_TTL_MS;
    expect(await q.dispose(ctx, body([h]))).toEqual(UNAVAILABLE);
    expect(q.state.rows.get('d-ord')!.status).toBe('delivered');
    const fresh = handleFor(q.getPage(ctx, null), ORDINARY)!;
    expect((await q.dispose(ctx, body([fresh]))).body).toEqual({ changed: 1, unchanged: 0 });
  });

  it('parses the handle layout strictly: truncation, extension, tag length, kid and encoding', async () => {
    const { q, ctx } = fixture();
    const before = q.snapshot();
    const h = handleFor(q.getPage(ctx, null), ORDINARY)!;
    const raw = Buffer.from(h, 'base64url');
    const kidLen = raw[1]!;
    const ctAt = 2 + kidLen + IV_BYTES + TAG_BYTES;
    expect(raw.length).toBeGreaterThan(ctAt);
    const rejected = (bytes: Buffer) => q.open(b64u(bytes)) === null;
    // Every strict prefix fails, including one that ends inside the 16-byte tag.
    for (let n = 1; n < raw.length; n += 1) expect(rejected(raw.subarray(0, n))).toBe(true);
    expect(rejected(Buffer.concat([raw, Buffer.from([0])]))).toBe(true);
    // The same tag bytes reinterpreted as a shorter tag (Node accepts 4..16 by default) fail.
    const shortTag = Buffer.concat([raw.subarray(0, ctAt - 4), raw.subarray(ctAt)]);
    expect(rejected(shortTag)).toBe(true);
    // Version, kid length and kid alphabet.
    for (const [at, value] of [[0, 2], [1, 0], [1, 255], [2, 0x2e]] as const) {
      const copy = Buffer.from(raw);
      copy[at] = value;
      expect(rejected(copy)).toBe(true);
    }
    // A handle sealed with a 12-byte tag never verifies under the 16-byte layout.
    const key = q.keys.get('k1')!;
    const aad = raw.subarray(0, 2 + kidLen);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key.secret, iv, { authTagLength: 12 });
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(JSON.stringify({ w: W, p: P, c: DM, m: ORDINARY, d: 'd-ord', s: null, iat: q.now, exp: q.now + 1000 })), cipher.final()]);
    expect(rejected(Buffer.concat([aad, iv, cipher.getAuthTag(), ct]))).toBe(true);
    // Non-canonical base64url spellings of the same bytes fail; kid length varies the
    // byte length so at least one handle has spare trailing bits to flip.
    let variants = 0;
    for (const kid of ['k2', 'k12', 'k123']) {
      q.addVerifyKey(kid);
      const sealed = q.seal({ w: W, p: P, c: DM, m: ORDINARY, d: 'd-ord', s: null, iat: q.now, exp: q.now + 1000 }, q.keys.get(kid)!);
      expect(q.open(sealed)).not.toBeNull();
      const bytes = Buffer.from(sealed, 'base64url');
      for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_') {
        const alt = sealed.slice(0, -1) + c;
        if (alt !== sealed && Buffer.from(alt, 'base64url').equals(bytes)) {
          variants += 1;
          expect(q.open(alt)).toBeNull();
          expect(await q.dispose(ctx, body([alt]))).toEqual(UNAVAILABLE);
        }
      }
    }
    expect(variants).toBeGreaterThan(0);
    expect(q.snapshot()).toEqual(before);
  });

  it('rechecks authority: revoked membership, ended DM, browser checks and authentication', async () => {
    const { q, ctx } = fixture();
    const before = q.snapshot();
    const h = handleFor(q.getPage(ctx, null), ORDINARY)!;
    expect((await q.dispose({ ...ctx, authenticated: false }, body([h]))).status).toBe(401);
    expect((await q.dispose({ ...ctx, browserChecksOk: false }, body([h]))).status).toBe(403);
    q.members.get(W)!.delete(P);
    expect((await q.dispose(ctx, body([h]))).status).toBe(403);
    q.members.get(W)!.add(P);
    q.dms.get(DM)!.active = false;
    expect((await q.dispose(ctx, body([h]))).status).toBe(403);
    expect(q.snapshot()).toEqual(before);
  });

  it('rechecks the fence, engine scope, active DM, recipient and expiry inside the serialized transition', async () => {
    const { q, ctx } = fixture();
    const page = q.getPage(ctx, null);
    const h = handleFor(page, ORDINARY)!;
    const before = q.snapshot();
    const forbidden = { status: 403, body: { error: 'forbidden', message: 'forbidden' } };
    // Each request passes preflight synchronously and is then queued on the serialized
    // transaction chain; the revocation lands while it waits.
    const whileQueued = async (revoke: () => void, restore: () => void) => {
      const pending = q.dispose(ctx, body([h]));
      revoke();
      const reply = await pending;
      restore();
      return reply;
    };
    expect(await whileQueued(() => q.setDispositionWrites('disabled'), () => q.setDispositionWrites('enabled')))
      .toEqual({ status: 503, body: { error: 'queue_ack_unavailable', message: 'queue_ack_unavailable' } });
    expect(await whileQueued(() => q.members.get(W)!.delete(P), () => q.members.get(W)!.add(P))).toEqual(forbidden);
    expect(await whileQueued(() => { q.dms.get(DM)!.active = false; }, () => { q.dms.get(DM)!.active = true; })).toEqual(forbidden);
    const dm = q.dms.get(DM)!;
    expect(await whileQueued(() => { dm.participants = [PEER, 'agent-3']; }, () => { dm.participants = [P, PEER]; })).toEqual(forbidden);
    expect(await whileQueued(() => { dm.workspaceId = 'ws-2'; }, () => { dm.workspaceId = W; })).toEqual(forbidden);
    const issuedAt = q.now;
    expect(await whileQueued(() => { q.now = issuedAt + MAX_HANDLE_TTL_MS; }, () => { q.now = issuedAt; })).toEqual(UNAVAILABLE);
    // The delivery's own expiry passing while queued leaves the row to the expiry sweep.
    expect(await whileQueued(() => { q.state.rows.get('d-ord')!.expiresAt = q.now; }, () => { q.state.rows.get('d-ord')!.expiresAt = null; }))
      .toEqual({ status: 409, body: { error: 'delivery_conflict', message: 'delivery_conflict' } });
    expect(q.snapshot()).toEqual(before);
    expect((await q.dispose(ctx, body([h]))).body).toEqual({ changed: 1, unchanged: 0 });
  });

  it('loses no concurrent write: an ACK or writer shutdown landing at any point around the transition survives it', async () => {
    // The other write lands `ticks` microtasks after submission: before the transition
    // starts (0) or at successive points after it has started.
    const racing = async (ticks: number, write: (q: SyntheticQueue) => void) => {
      const { q, ctx } = fixture();
      const pending = q.dispose(ctx, body([handleFor(q.getPage(ctx, null), ORDINARY)!]));
      for (let i = 0; i < ticks; i += 1) await Promise.resolve();
      write(q);
      return { q, reply: await pending };
    };
    const ackRace: number[] = [];
    const fenceRace: number[] = [];
    for (const ticks of [0, 1, 2, 3]) {
      const ack = await racing(ticks, (q) => q.legacyAck(P, 'd-ord'));
      ackRace.push(ack.reply.status);
      // The genuine ACK and its read receipt are never erased by the disposition commit.
      expect(ack.q.state.rows.get('d-ord')).toMatchObject({ status: 'acked', ackedAt: ack.q.now });
      expect(ack.q.state.readReceipts.has(`${ORDINARY}:${P}`)).toBe(true);
      expect(ack.q.state.rows.get('d-ord')!.disposition !== null).toBe(ack.reply.status === 200);
      expect(ack.q.writes).toBe(ack.reply.status === 200 ? 2 : 1);

      const fence = await racing(ticks, (q) => q.setDispositionWrites('disabled'));
      fenceRace.push(fence.reply.status);
      // The shutdown is never reverted, and a 503 means nothing was written.
      expect(fence.q.state.floor.dispositionWrites).toBe('disabled');
      expect(fence.q.state.rows.get('d-ord')!.status).toBe(fence.reply.status === 200 ? 'disposed' : 'delivered');
      expect(fence.q.writes).toBe(fence.reply.status === 200 ? 1 : 0);
    }
    // Both orders occurred: the other write first (409 or 503), and the disposition first (200).
    expect(new Set(ackRace)).toEqual(new Set([409, 200]));
    expect(new Set(fenceRace)).toEqual(new Set([503, 200]));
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
    expect(q.state.rows.get('d-root1')).toMatchObject({ status: 'dead_lettered', deadLetteredAt: q.now });
    const before = q.snapshot();
    expect(await q.dispose(ctx, body([handleFor(page, ROOT1)!]))).toEqual({ status: 409, body: { error: 'delivery_conflict', message: 'delivery_conflict' } });
    untouched(q, before);
    await q.dispose(ctx, body([handleFor(page, ORDINARY)!]));
    q.state.rows.get('d-ord')!.expiresAt = q.now;
    q.expireDue();
    expect(q.state.rows.get('d-ord')).toMatchObject({ status: 'disposed', deadLetteredAt: null });
    q.legacyAck(P, 'd-ord');
    expect(q.state.rows.get('d-ord')).toMatchObject({ status: 'acked', ackedAt: q.now, disposition: { priorStatus: 'delivered' } });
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
    // The replay proof is binding-exact: the same handle under another scope still fails.
    expect(await q.dispose(ctx, body([h], ROOT1))).toEqual(UNAVAILABLE);
  });

  it('ages every settled row, disposed included, by (created_at, id) at the engine retention boundary', async () => {
    const { q, ctx } = fixture();
    const cutoffSeconds = (q.now - DELIVERY_TTL_DAYS * DAY_MS) / 1000;
    expect(Number.isInteger(cutoffSeconds)).toBe(true);
    const set = (id: string, patch: Partial<Row>) => Object.assign(q.state.rows.get(id)!, patch);
    set('d-ord', { createdAt: cutoffSeconds });                 // exactly at the cutoff: retained
    set('d-r1', { createdAt: cutoffSeconds - 1 });              // one second older: pruned
    set('d-r2', { createdAt: cutoffSeconds - 1, status: 'acked', ackedAt: 1 });
    set('d-root1', { createdAt: cutoffSeconds - 2, status: 'dead_lettered', deadLetteredAt: 1 });
    set('d-root2', { createdAt: 1 });                           // active rows are never settled history
    const page = q.getPage(ctx, null);
    const thread = q.getPage(ctx, ROOT1);
    // Disposed just now: disposedAt is fresh, yet created_at alone decides retention.
    expect((await q.dispose(ctx, body([handleFor(page, ORDINARY)!]))).body.changed).toBe(1);
    expect((await q.dispose(ctx, body([handleFor(thread, REPLY1)!], ROOT1))).body.changed).toBe(1);
    expect(q.pruneSettledRows()).toEqual(['d-root1', 'd-r1', 'd-r2']);
    expect(q.state.rows.has('d-ord')).toBe(true);
    expect(q.state.rows.get('d-root2')!.status).toBe('queued');
    q.now += 1000;
    expect(q.pruneSettledRows()).toEqual(['d-ord']);
    expect(q.state.rows.has('d-root2')).toBe(true);
  });

  it('keeps the replay tombstone for an immediately prunable old delivery, independent of row retention', async () => {
    const { q, ctx } = fixture();
    q.state.rows.get('d-ord')!.createdAt = 1;
    const issuedAt = q.now;
    const h = handleFor(q.getPage(ctx, null), ORDINARY)!;
    expect((await q.dispose(ctx, body([h]))).body).toEqual({ changed: 1, unchanged: 0 });
    // The same maintenance run that sees the disposition prunes the row; the tombstone stays.
    expect(q.pruneSettledRows()).toEqual(['d-ord']);
    q.pruneTombstones();
    const tombstone = q.state.tombstones.get('d-ord')!;
    expect(tombstone).toMatchObject({ disposedAt: issuedAt, replayUntil: issuedAt + REPLAY_WINDOW_MS });
    // A lost response is answered from the tombstone up to the handle's last valid instant.
    q.now = issuedAt + MAX_HANDLE_TTL_MS - 1;
    expect(await q.dispose(ctx, body([h]))).toEqual({ status: 200, body: { changed: 0, unchanged: 1 } });
    expect(await q.dispose(ctx, body([h], ROOT1))).toEqual(UNAVAILABLE);
    q.now = issuedAt + MAX_HANDLE_TTL_MS;
    expect(await q.dispose(ctx, body([h]))).toEqual(UNAVAILABLE);
    // Tombstones expire only after replay_until, never with the row.
    q.now = tombstone.replayUntil;
    q.pruneTombstones();
    expect(q.state.tombstones.has('d-ord')).toBe(true);
    q.now += 1;
    q.pruneTombstones();
    expect(q.state.tombstones.has('d-ord')).toBe(false);
    expect(q.writes).toBe(1);

    // The reverse: replay proof expiring never removes a retained disposition record.
    const { q: q2, ctx: ctx2 } = fixture();
    await q2.dispose(ctx2, body([handleFor(q2.getPage(ctx2, null), ORDINARY)!]));
    q2.now += REPLAY_WINDOW_MS + 1;
    q2.pruneTombstones();
    expect(q2.pruneSettledRows()).toEqual([]);
    expect(q2.state.tombstones.size).toBe(0);
    expect(q2.state.rows.get('d-ord')!.disposition).not.toBeNull();
  });

  it('fences mixed-version readers before any write and keeps the floor monotonic', async () => {
    const q = new SyntheticQueue();
    q.heartbeat('replica-a', DISPOSITION_READER_VERSION);
    q.heartbeat('replica-old', 1);
    expect(() => q.raiseFloor(DISPOSITION_READER_VERSION)).toThrow('mixed-version');
    // The lowering path cannot be used to raise past the heartbeat check.
    q.lowerFloor(DISPOSITION_READER_VERSION);
    expect(q.state.floor.readerVersion).toBe(1);
    expect(() => q.setDispositionWrites('enabled')).toThrow('floor too low');
    q.now += HEARTBEAT_LIVENESS_MS + 1;
    q.heartbeat('replica-a', DISPOSITION_READER_VERSION);
    q.raiseFloor(DISPOSITION_READER_VERSION);
    // A below-floor reader is refused before it records a heartbeat.
    const stale = q.state.replicas.get('replica-old');
    expect(() => q.heartbeat('replica-old', 1)).toThrow('refuse to start');
    expect(() => q.heartbeat('replica-new-old', 1)).toThrow('refuse to start');
    expect(q.state.replicas.get('replica-old')).toEqual(stale);
    expect(q.state.replicas.has('replica-new-old')).toBe(false);

    const { q: f, ctx } = fixture();
    await f.dispose(ctx, body([handleFor(f.getPage(ctx, null), ORDINARY)!]));
    expect(() => f.lowerFloor(1)).toThrow('monotonic');
    expect(f.state.floor.readerVersion).toBe(DISPOSITION_READER_VERSION);
  });

  it('rolls back writers safely through outstanding handles', async () => {
    const { q, ctx } = fixture();
    const page = q.getPage(ctx, null);
    const committed = handleFor(page, ORDINARY)!;
    const pending = handleFor(page, ROOT2)!;
    await q.dispose(ctx, body([committed])); // response lost
    q.setDispositionWrites('disabled');
    const before = q.snapshot();
    expect(q.getPage(ctx, null).some((m) => m.delivery_handles)).toBe(false);
    expect((await q.dispose(ctx, body([pending]))).status).toBe(503);
    expect((await q.dispose(ctx, body([committed]))).status).toBe(503);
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

  it('gates signing on live replicas only: one outside the heartbeat liveness window does not block rotation', () => {
    const { q } = fixture();
    q.addVerifyKey('k2');
    q.ackKey('replica-a', 'k2');
    expect(() => q.promoteSigning('k2')).toThrow('every replica');
    // replica-b stops heartbeating and ages out of the liveness window; replica-a stays live.
    q.now += HEARTBEAT_LIVENESS_MS + 1;
    q.heartbeat('replica-a', DISPOSITION_READER_VERSION);
    q.heartbeat('replica-c', DISPOSITION_READER_VERSION);
    // A live replica that has not acknowledged the key still blocks.
    expect(() => q.promoteSigning('k2')).toThrow('every replica');
    q.ackKey('replica-c', 'k2');
    q.promoteSigning('k2');
    expect(q.keys.get('k1')!.retiredAt).toBe(q.now);
  });

  it('closes unsupported servers: no handles and a 503 the client takes no action on', async () => {
    const { q, ctx } = fixture();
    const item = q.getPage(ctx, null).find((m) => m.id === ORDINARY)!;
    q.backendQualified = false;
    expect(q.getPage(ctx, null).some((m) => m.delivery_handles)).toBe(false);
    const before = q.snapshot();
    const client = new Client((r) => q.dispose(ctx, r));
    expect(await client.onDisplayed(item, null)).toBe('no_action');
    expect(client.sent).toEqual([body(item.delivery_handles!)]);
    expect(client.refetches).toBe(0);
    expect(q.snapshot()).toEqual(before);
  });

  it('client: missing handles send nothing; an old server 404 gets no retry, re-fetch or fallback', async () => {
    const { q, ctx } = fixture();
    const before = q.snapshot();
    let calls = 0;
    const oldServer = async (): Promise<Reply> => { calls += 1; return { status: 404, body: { error: 'not_found', message: 'not_found' } }; };
    const client = new Client(oldServer);
    expect(await client.onDisplayed({ id: ORDINARY }, null)).toBe('no_action');
    expect(await client.onDisplayed({ id: ORDINARY, delivery_handles: [] }, null)).toBe('no_action');
    expect(calls).toBe(0);
    const h = handleFor(q.getPage(ctx, null), ORDINARY)!;
    expect(await client.onDisplayed({ id: ORDINARY, delivery_handles: [h] }, null)).toBe('no_action');
    expect(calls).toBe(1);
    expect(client.refetches).toBe(0);
    expect(q.snapshot()).toEqual(before);
  });

  it('client: after transport loss retries only the identical request, bounded, then re-fetches on expiry', async () => {
    const { q, ctx } = fixture();
    const item = q.getPage(ctx, null).find((m) => m.id === ORDINARY)!;
    const request = body(item.delivery_handles!);
    let drop = true;
    const lossy = new Client(async (r) => {
      const reply = await q.dispose(ctx, r);
      if (drop) { drop = false; throw new Error('response lost'); }
      return reply;
    });
    expect(await lossy.onDisplayed(item, null)).toBe('done');
    expect(lossy.sent).toEqual([request, request]);
    expect(q.writes).toBe(1);
    expect(q.state.rows.get('d-ord')).toMatchObject({ status: 'disposed', ackedAt: null });
    expect(q.state.readReceipts.size).toBe(0);

    // A transport that never answers is abandoned after the bound, with no other request.
    const down = new Client(async () => { throw new Error('offline'); });
    const other = q.getPage(ctx, null).find((m) => m.id === ROOT2)!;
    const before = q.snapshot();
    expect(await down.onDisplayed(other, null)).toBe('gave_up');
    expect(down.sent).toEqual(Array(3).fill(body(other.delivery_handles!)));
    expect(q.snapshot()).toEqual(before);

    // An expired handle is not retried: the client re-fetches and the fresh page carries a new handle.
    q.now += MAX_HANDLE_TTL_MS;
    const expired = new Client((r) => q.dispose(ctx, r));
    expect(await expired.onDisplayed(other, null)).toBe('refetch');
    expect(expired.sent).toHaveLength(1);
    expect(expired.refetches).toBe(1);
    expect(q.snapshot()).toEqual(before);
    const refreshed = q.getPage(ctx, null).find((m) => m.id === ROOT2)!;
    expect(refreshed.delivery_handles![0]).not.toBe(other.delivery_handles![0]);
    expect(await expired.onDisplayed(refreshed, null)).toBe('done');
    expect(q.state.rows.get('d-root2')!.status).toBe('disposed');
  });

  it('old clients that ignore delivery_handles leave the queue intact and keep legacy behaviour', () => {
    const { q, ctx } = fixture();
    const activeBefore = q.activeQueue(P);
    expect(q.getPage(ctx, null).some((m) => m.delivery_handles)).toBe(true);
    expect(q.activeQueue(P)).toEqual(activeBefore);
    expect(q.state.tombstones.size).toBe(0);
    q.legacyAck(P, 'd-root1');
    expect(q.state.rows.get('d-root1')).toMatchObject({ status: 'acked', ackedAt: q.now, disposition: null });
    expect(q.senderStatus('d-root1')).toBe('acked');
    expect(q.state.readReceipts.has(`${ROOT1}:${P}`)).toBe(true);
    expect(q.activeQueue(P)).toEqual(activeBefore.filter((id) => id !== 'd-root1'));
  });
});
