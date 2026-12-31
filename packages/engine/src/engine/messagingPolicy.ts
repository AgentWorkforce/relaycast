import { and, eq, gt, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { getDb } from '../db/index.js';
import * as sqlx from '../db/sqlx.js';
import {
  agents,
  dmConversations,
  dmParticipants,
  messages,
  messagingPolicies,
  messagingPolicyAgents,
  messagingPolicyGuestGrants,
  messagingPolicyPeople,
  messagingReplyGrants,
  workspaces,
} from '../db/tables.js';
import { randomHex, sha256Hex } from '../lib/crypto.js';
import { codedError } from '../lib/httpError.js';
import { rootHandleOf, runAtomicWrites, type AtomicWrite } from '../ports/database.js';
import { canonicalJson } from './messageMetadata.js';
import { MESSAGING_POLICY_LIMITS } from './messagingPolicyLimits.js';

/**
 * Who may message whose agents (docs/messaging-policy.md).
 *
 * Control pushes a full per-workspace snapshot (PUT
 * /internal/workspaces/:id/messaging-policy). The engine enforces it inside
 * the engine functions that admit a message, so every caller is covered:
 * DMs (and the A2A routes over them), group DMs, DM thread replies, action
 * invokes and release.
 *
 * Dark by default: a workspace with no stored policy, or mode `off`, costs one
 * cached mode read every {@link POLICY_RECHECK_MS} and changes nothing.
 */

type Db = ReturnType<typeof getDb>;

export const MESSAGING_POLICY_MODES = ['off', 'audit', 'enforce'] as const;
export type MessagingPolicyMode = (typeof MESSAGING_POLICY_MODES)[number];
export const MESSAGING_DEFAULT_SCOPES = ['everyone', 'teams'] as const;
export type MessagingDefaultScope = (typeof MESSAGING_DEFAULT_SCOPES)[number];
export const MESSAGING_SCOPES = ['everyone', 'teams', 'only'] as const;
export type MessagingScope = (typeof MESSAGING_SCOPES)[number];

export { MESSAGING_POLICY_LIMITS, MESSAGING_POLICY_MAX_BODY_BYTES } from './messagingPolicyLimits.js';

/** How long a stored generation is trusted before it is read again. */
export const POLICY_RECHECK_MS = 5_000;
/** After a failed policy read, how long the cached policy is used before the next try. */
export const POLICY_READ_RETRY_MS = 1_000;
/** A reply grant is ignored this long after the message that created it. */
export const REPLY_GRANT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A grant refreshed this recently by this process is not written again. */
const REPLY_GRANT_REFRESH_MS = 60 * 60 * 1000;
/** Workspaces whose policy one process keeps; see {@link evictionVictim}. */
export const MAX_CACHED_WORKSPACES = 1_000;
/** Policy reads per refresh before an unstable answer is used uncached. */
export const POLICY_READ_ATTEMPTS = 3;
const MAX_REPLY_WRITE_MEMO = 10_000;

// ---------------------------------------------------------------------------
// Wire contract
// ---------------------------------------------------------------------------

// Printable ASCII without spaces, quotes or backslashes (one JSON byte per
// character, which keeps the size bound exact): ids are opaque to the engine.
const policyId = z.string().min(1).max(MESSAGING_POLICY_LIMITS.idLength)
  .regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/, `ids are 1-${MESSAGING_POLICY_LIMITS.idLength} printable ASCII characters, without '"' or '\\'`);

const personSchema = z.object({
  personId: policyId,
  scope: z.enum(MESSAGING_SCOPES),
  allow: z.array(policyId).max(MESSAGING_POLICY_LIMITS.allowPerPerson),
  teams: z.array(policyId).max(MESSAGING_POLICY_LIMITS.teamsPerPerson),
  admin: z.boolean(),
  guest: z.boolean(),
}).strict();

export const messagingPolicySnapshotSchema = z.object({
  /** The Relaycast workspace this snapshot is for; when present it must be the path's. */
  relaycastWorkspaceId: z.string().min(1).max(MESSAGING_POLICY_LIMITS.idLength).optional(),
  /** Control's own workspace id: accepted for its logs, never read. */
  workspaceId: z.string().min(1).max(MESSAGING_POLICY_LIMITS.idLength).optional(),
  generation: z.number().int().min(1, 'generation must be a positive integer').max(Number.MAX_SAFE_INTEGER),
  /**
   * Compare-and-set: apply only if the stored generation is exactly this (0:
   * no policy stored yet). A precondition, not part of the policy.
   */
  expectedGeneration: z.number().int().min(0, 'expectedGeneration must be a non-negative integer').max(Number.MAX_SAFE_INTEGER).optional(),
  mode: z.enum(MESSAGING_POLICY_MODES),
  defaultScope: z.enum(MESSAGING_DEFAULT_SCOPES),
  people: z.array(personSchema).max(MESSAGING_POLICY_LIMITS.people),
  guestGrants: z.array(z.object({ guestId: policyId, personId: policyId }).strict()).max(MESSAGING_POLICY_LIMITS.guestGrants),
  // Absent means no agent has a known owner. Any change to it needs a new generation.
  agents: z.array(z.object({ agentId: policyId, personId: policyId }).strict()).max(MESSAGING_POLICY_LIMITS.agents).optional(),
}).strict().superRefine((body, ctx) => {
  if (body.expectedGeneration !== undefined && body.expectedGeneration >= body.generation) {
    ctx.addIssue({ code: 'custom', path: ['expectedGeneration'], message: 'expectedGeneration must be less than generation' });
  }
  const people = new Map<string, z.infer<typeof personSchema>>();
  body.people.forEach((person, index) => {
    if (people.has(person.personId)) {
      ctx.addIssue({ code: 'custom', path: ['people', index, 'personId'], message: `duplicate personId "${person.personId}"` });
    }
    if (person.admin && person.guest) {
      ctx.addIssue({ code: 'custom', path: ['people', index], message: 'a person cannot be both admin and guest' });
    }
    people.set(person.personId, person);
  });
  const allowTotal = body.people.reduce((sum, person) => sum + person.allow.length, 0);
  if (allowTotal > MESSAGING_POLICY_LIMITS.allowTotal) {
    ctx.addIssue({ code: 'custom', path: ['people'], message: `at most ${MESSAGING_POLICY_LIMITS.allowTotal} allow entries in all` });
  }
  const teamsTotal = body.people.reduce((sum, person) => sum + person.teams.length, 0);
  if (teamsTotal > MESSAGING_POLICY_LIMITS.teamsTotal) {
    ctx.addIssue({ code: 'custom', path: ['people'], message: `at most ${MESSAGING_POLICY_LIMITS.teamsTotal} teams entries in all` });
  }
  body.people.forEach((person, index) => {
    if (new Set(person.allow).size !== person.allow.length) {
      ctx.addIssue({ code: 'custom', path: ['people', index, 'allow'], message: 'allow has duplicate entries' });
    }
    if (new Set(person.teams).size !== person.teams.length) {
      ctx.addIssue({ code: 'custom', path: ['people', index, 'teams'], message: 'teams has duplicate entries' });
    }
    for (const allowed of person.allow) {
      if (!people.has(allowed)) ctx.addIssue({ code: 'custom', path: ['people', index, 'allow'], message: `allow names unknown person "${allowed}"` });
    }
  });
  const grants = new Set<string>();
  body.guestGrants.forEach((grant, index) => {
    const key = pairKey(grant.guestId, grant.personId);
    if (grants.has(key)) ctx.addIssue({ code: 'custom', path: ['guestGrants', index], message: 'duplicate guest grant' });
    grants.add(key);
    if (people.get(grant.guestId)?.guest !== true) {
      ctx.addIssue({ code: 'custom', path: ['guestGrants', index, 'guestId'], message: `guestId "${grant.guestId}" is not a guest in people` });
    }
    if (!people.has(grant.personId)) {
      ctx.addIssue({ code: 'custom', path: ['guestGrants', index, 'personId'], message: `personId "${grant.personId}" is not in people` });
    }
  });
  const agentIds = new Set<string>();
  body.agents?.forEach((agent, index) => {
    if (agentIds.has(agent.agentId)) ctx.addIssue({ code: 'custom', path: ['agents', index, 'agentId'], message: `duplicate agentId "${agent.agentId}"` });
    agentIds.add(agent.agentId);
    if (!people.has(agent.personId)) {
      ctx.addIssue({ code: 'custom', path: ['agents', index, 'personId'], message: `personId "${agent.personId}" is not in people` });
    }
  });
});

export type MessagingPolicySnapshotInput = z.infer<typeof messagingPolicySnapshotSchema>;

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

export interface PersonPolicy {
  scope: MessagingScope;
  allow: ReadonlySet<string>;
  teams: ReadonlySet<string>;
  admin: boolean;
  guest: boolean;
}

export interface MessagingPolicySnapshot {
  generation: number;
  mode: MessagingPolicyMode;
  defaultScope: MessagingDefaultScope;
  people: ReadonlyMap<string, PersonPolicy>;
  /** `guestId` + NUL + `personId`. */
  guestGrants: ReadonlySet<string>;
  agentOwners: ReadonlyMap<string, string>;
}

export type MessagingDecisionReason =
  | 'mode_off'
  | 'self'
  | 'recipient_unowned'
  | 'own_agent'
  | 'reply'
  | 'admin'
  | 'guest_grant'
  | 'guest_without_grant'
  | 'scope_everyone'
  | 'shared_team'
  | 'no_shared_team'
  | 'allow_list'
  | 'not_in_allow_list';

export interface MessagingDecision {
  allow: boolean;
  reason: MessagingDecisionReason;
}

export interface DecideContext {
  /** The recipient started this conversation: a reply grant or a verified reply_to. */
  replyGranted?: boolean;
}

function pairKey(a: string, b: string): string {
  return `${a}\u0000${b}`;
}

/** Builds the in-memory snapshot from the wire (or stored) form. */
export function buildMessagingPolicySnapshot(input: MessagingPolicySnapshotInput): MessagingPolicySnapshot {
  return {
    generation: input.generation,
    mode: input.mode,
    defaultScope: input.defaultScope,
    people: new Map(input.people.map((person) => [person.personId, {
      scope: person.scope,
      allow: new Set(person.allow),
      teams: new Set(person.teams),
      admin: person.admin,
      guest: person.guest,
    }])),
    guestGrants: new Set(input.guestGrants.map((grant) => pairKey(grant.guestId, grant.personId))),
    agentOwners: new Map((input.agents ?? []).map((agent) => [agent.agentId, agent.personId])),
  };
}

const allow = (reason: MessagingDecisionReason): MessagingDecision => ({ allow: true, reason });
const deny = (reason: MessagingDecisionReason): MessagingDecision => ({ allow: false, reason });

/**
 * May `fromAgentId` message `toAgentId`? Pure: the caller supplies whether a
 * reply exception applies. The order is the product rule's:
 *
 * 1. mode `off`, a self-message, or a recipient with no known owner: allowed;
 * 2. always allowed: own agents, a reply, admin to admin;
 * 3. a guest needs a guest grant to the recipient's owner, whatever its scope;
 * 4. otherwise the recipient owner's effective scope: `everyone` admits any
 *    non-guest sender (an unowned one too), `teams` a sender sharing a team,
 *    `only` a sender in the owner's allow list.
 */
export function decide(
  snapshot: MessagingPolicySnapshot,
  fromAgentId: string,
  toAgentId: string,
  ctx: DecideContext = {},
): MessagingDecision {
  if (snapshot.mode === 'off') return allow('mode_off');
  if (fromAgentId === toAgentId) return allow('self');
  const toOwner = snapshot.agentOwners.get(toAgentId);
  if (toOwner === undefined) return allow('recipient_unowned');
  const fromOwner = snapshot.agentOwners.get(fromAgentId);
  if (fromOwner === toOwner) return allow('own_agent');
  if (ctx.replyGranted) return allow('reply');

  // An unowned sender, or an owner Control did not list, is a non-member
  // with no teams.
  const sender = fromOwner === undefined ? undefined : snapshot.people.get(fromOwner);
  const recipient = snapshot.people.get(toOwner);
  if (sender?.admin && recipient?.admin) return allow('admin');
  if (sender?.guest) {
    return snapshot.guestGrants.has(pairKey(fromOwner!, toOwner)) ? allow('guest_grant') : deny('guest_without_grant');
  }

  const scope: MessagingScope = recipient?.scope ?? snapshot.defaultScope;
  if (scope === 'everyone') return allow('scope_everyone');
  if (scope === 'teams') {
    if (sender && recipient) {
      for (const team of sender.teams) if (recipient.teams.has(team)) return allow('shared_team');
    }
    return deny('no_shared_team');
  }
  return fromOwner !== undefined && sender && recipient?.allow.has(fromOwner) ? allow('allow_list') : deny('not_in_allow_list');
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

interface PolicyCacheEntry {
  generation: number;
  mode: MessagingPolicyMode;
  checkedAt: number;
  snapshot: MessagingPolicySnapshot | null;
}

const OFF_ENTRY = (checkedAt: number): PolicyCacheEntry => ({ generation: 0, mode: 'off', checkedAt, snapshot: null });

/** Per database handle, so two engines in one process never share a policy. */
const policyCaches = new WeakMap<object, Map<string, PolicyCacheEntry>>();
const replyWriteMemo = new WeakMap<object, Map<string, number>>();
const policyLoads = new WeakMap<object, Map<string, Promise<PolicyCacheEntry>>>();
/** Per workspace, a counter bumped by every invalidation (see refreshPolicy). */
const policyInvalidations = new WeakMap<object, Map<string, number>>();

function invalidationsFor(db: Db): Map<string, number> {
  const root = rootHandleOf(db);
  let map = policyInvalidations.get(root);
  if (!map) {
    map = new Map();
    policyInvalidations.set(root, map);
  }
  return map;
}

function cacheFor(db: Db): Map<string, PolicyCacheEntry> {
  const root = rootHandleOf(db);
  let cache = policyCaches.get(root);
  if (!cache) {
    cache = new Map();
    policyCaches.set(root, cache);
  }
  return cache;
}

/**
 * After a push this process served: a read already in flight may predate it,
 * so it must not repopulate the cache, and the next caller starts a fresh one.
 * The cached entry itself is kept but due for a recheck, so a failed reread
 * still has a policy to fall back on (see {@link policyReadFailed}).
 */
export function invalidateMessagingPolicyCache(db: Db, workspaceId: string): void {
  const cache = policyCaches.get(rootHandleOf(db));
  const cached = cache?.get(workspaceId);
  if (cache && cached) cache.set(workspaceId, { ...cached, checkedAt: Number.NEGATIVE_INFINITY });
  const invalidations = invalidationsFor(db);
  invalidations.set(workspaceId, (invalidations.get(workspaceId) ?? 0) + 1);
  policyLoads.get(rootHandleOf(db))?.delete(workspaceId);
}

/**
 * The workspace to drop when the cache is full: the least recently used one
 * in mode `off` (losing it costs nothing if a later read fails), else the
 * least recently used of all. `cache` is in least recently used order.
 */
export function evictionVictim(cache: ReadonlyMap<string, { mode: MessagingPolicyMode }>): string | undefined {
  for (const [workspaceId, entry] of cache) if (entry.mode === 'off') return workspaceId;
  return cache.keys().next().value;
}

/** Stores `entry` as the most recently used, evicting per {@link evictionVictim} when full. */
function cacheStore(cache: Map<string, PolicyCacheEntry>, workspaceId: string, entry: PolicyCacheEntry): void {
  if (!cache.has(workspaceId) && cache.size >= MAX_CACHED_WORKSPACES) {
    const victim = evictionVictim(cache);
    if (victim !== undefined) cache.delete(victim);
  }
  cache.delete(workspaceId);
  cache.set(workspaceId, entry);
}

/** Test hook: the entry this process holds for a workspace, without reading or reordering. */
export function peekMessagingPolicyCache(db: Db, workspaceId: string): PolicyCacheEntry | undefined {
  return policyCaches.get(rootHandleOf(db))?.get(workspaceId);
}

/** Test hook: forget every cached policy and reply-grant write for a handle. */
export function resetMessagingPolicyCache(db: Db): void {
  policyCaches.delete(rootHandleOf(db));
  replyWriteMemo.delete(rootHandleOf(db));
  policyLoads.delete(rootHandleOf(db));
  policyInvalidations.delete(rootHandleOf(db));
}

function isMode(value: string): value is MessagingPolicyMode {
  return (MESSAGING_POLICY_MODES as readonly string[]).includes(value);
}

async function readPolicyRow(db: Db, workspaceId: string) {
  const [row] = await db
    .select({ generation: messagingPolicies.generation, mode: messagingPolicies.mode, defaultScope: messagingPolicies.defaultScope })
    .from(messagingPolicies)
    .where(eq(messagingPolicies.workspaceId, workspaceId));
  return row;
}

async function loadSnapshot(db: Db, workspaceId: string, generation: number, mode: MessagingPolicyMode, defaultScope: string): Promise<MessagingPolicySnapshot> {
  const [people, grants, owners] = await Promise.all([
    db.select().from(messagingPolicyPeople).where(eq(messagingPolicyPeople.workspaceId, workspaceId)),
    db.select().from(messagingPolicyGuestGrants).where(eq(messagingPolicyGuestGrants.workspaceId, workspaceId)),
    db.select().from(messagingPolicyAgents).where(eq(messagingPolicyAgents.workspaceId, workspaceId)),
  ]);
  return buildMessagingPolicySnapshot({
    generation,
    mode,
    defaultScope: defaultScope === 'teams' ? 'teams' : 'everyone',
    people: people.map((person) => ({
      personId: person.personId,
      scope: (MESSAGING_SCOPES as readonly string[]).includes(person.scope) ? person.scope as MessagingScope : 'only',
      allow: person.allow ?? [],
      teams: person.teams ?? [],
      admin: Boolean(person.admin),
      guest: Boolean(person.guest),
    })),
    guestGrants: grants.map((grant) => ({ guestId: grant.guestId, personId: grant.personId })),
    agents: owners.map((owner) => ({ agentId: owner.agentId, personId: owner.personId })),
  });
}

/**
 * The workspace's policy as this process last saw it. One indexed read of the
 * policy row at most every {@link POLICY_RECHECK_MS}; the full snapshot is
 * read only when the stored generation changed and the mode is not `off`.
 */
export async function loadMessagingPolicy(db: Db, workspaceId: string, now = Date.now()): Promise<PolicyCacheEntry> {
  const cache = cacheFor(db);
  const cached = cache.get(workspaceId);
  if (cached && now - cached.checkedAt < POLICY_RECHECK_MS) {
    // Most recently used last, for eviction.
    cache.delete(workspaceId);
    cache.set(workspaceId, cached);
    return cached;
  }
  // Concurrent requests at a recheck (or after a push) share one read.
  const root = rootHandleOf(db);
  let inflight = policyLoads.get(root);
  if (!inflight) {
    inflight = new Map();
    policyLoads.set(root, inflight);
  }
  const pending = inflight.get(workspaceId);
  if (pending) return pending;
  const load: Promise<PolicyCacheEntry> = refreshPolicy(db, cache, workspaceId, cached, now)
    .catch((error: unknown) => policyReadFailed(cache, workspaceId, cached, now, error))
    .finally(() => {
    if (inflight.get(workspaceId) === load) inflight.delete(workspaceId);
  });
  inflight.set(workspaceId, load);
  return load;
}

/**
 * A failed policy read never fails the send it was for. With a cached
 * policy, keep using it (in `enforce` too) and retry after
 * {@link POLICY_READ_RETRY_MS}; with none, answer `off` without caching it, so
 * the dark rollout cannot break messaging.
 *
 * `cached` is the entry the read started from. A push this process served
 * while the read ran may have written a newer one through: use whichever is
 * newer, so a failed read never puts an older policy back.
 */
function policyReadFailed(
  cache: Map<string, PolicyCacheEntry>,
  workspaceId: string,
  cached: PolicyCacheEntry | undefined,
  now: number,
  error: unknown,
): PolicyCacheEntry {
  const current = cache.get(workspaceId);
  const fallback = current && (!cached || current.generation >= cached.generation) ? current : cached;
  logPolicyLine('messaging_policy.read_failed', {
    workspace_id: workspaceId,
    using: fallback ? `cached_${fallback.mode}` : 'off',
    error: errorName(error),
  });
  if (!fallback) return OFF_ENTRY(now);
  const retained = { ...fallback, checkedAt: now - POLICY_RECHECK_MS + POLICY_READ_RETRY_MS };
  cacheStore(cache, workspaceId, retained);
  return retained;
}

function errorName(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code.length <= 64) return code;
  return error instanceof Error ? error.name : 'unknown';
}

async function refreshPolicy(
  db: Db,
  cache: Map<string, PolicyCacheEntry>,
  workspaceId: string,
  cached: PolicyCacheEntry | undefined,
  now: number,
): Promise<PolicyCacheEntry> {
  const invalidations = invalidationsFor(db);
  const inflightEpoch = invalidations.get(workspaceId);
  let entry: PolicyCacheEntry = OFF_ENTRY(now);
  let stable = false;
  // A push between the row read and the table reads would mix generations:
  // read until the generation is stable (a push is rare; bounded retries).
  for (let attempt = 0; attempt < POLICY_READ_ATTEMPTS && !stable; attempt += 1) {
    const row = await readPolicyRow(db, workspaceId);
    if (!row || !isMode(row.mode) || row.mode === 'off') {
      entry = row && isMode(row.mode) ? { generation: row.generation, mode: 'off', checkedAt: now, snapshot: null } : OFF_ENTRY(now);
      stable = true;
    } else if (cached?.snapshot && cached.generation === row.generation && cached.mode === row.mode) {
      entry = { ...cached, checkedAt: now };
      stable = true;
    } else {
      const snapshot = await loadSnapshot(db, workspaceId, row.generation, row.mode, row.defaultScope);
      const after = await readPolicyRow(db, workspaceId);
      entry = { generation: row.generation, mode: row.mode, checkedAt: now, snapshot };
      stable = after !== undefined && after.generation === row.generation && after.mode === row.mode;
    }
  }
  // Still moving after every attempt: answer from the last read, but never
  // cache a snapshot that may mix two generations. A push this process served
  // while the read ran invalidated it: leave the cache to a fresh read too.
  if (!stable || inflightEpoch !== invalidations.get(workspaceId)) return entry;
  cacheStore(cache, workspaceId, entry);
  return entry;
}

/** True when the workspace's policy is in `audit` or `enforce` (cached; see {@link loadMessagingPolicy}). */
export async function messagingPolicyActive(db: Db, workspaceId: string): Promise<boolean> {
  const policy = await loadMessagingPolicy(db, workspaceId);
  return policy.mode !== 'off' && policy.snapshot !== null;
}

/**
 * {@link assertMayMessage} for each recipient of one message. Mode `off`
 * returns before `recipients` is called, so a caller's recipient query
 * costs nothing while the policy is dark.
 */
export async function assertMayMessageEach(
  db: Db,
  workspaceId: string,
  fromAgentId: string,
  recipients: () => Promise<Array<{ id: string; name: string }>>,
  ctx: Omit<MessagingCheckContext, 'recipientName'>,
): Promise<{ gate: MessagingGate | null; recipientIds: string[] }> {
  const policy = await loadMessagingPolicy(db, workspaceId);
  if (policy.mode === 'off' || !policy.snapshot) return { gate: null, recipientIds: [] };
  let rows: Array<{ id: string; name: string }>;
  try {
    rows = await recipients();
  } catch (error) {
    // Audit never fails a send over its own reads.
    if (policy.mode === 'enforce') throw error;
    logPolicyLine('messaging_policy.check_failed', { workspace_id: workspaceId, from_agent_id: fromAgentId, surface: ctx.surface, error: errorName(error) });
    return { gate: null, recipientIds: [] };
  }
  let gate: MessagingGate | null = null;
  for (const recipient of rows) {
    if (recipient.id === fromAgentId) continue;
    gate = await assertMayMessage(db, workspaceId, fromAgentId, recipient.id, { ...ctx, recipientName: recipient.name });
  }
  return { gate: gate ?? { mode: policy.mode, recordReplies: false }, recipientIds: rows.map((row) => row.id) };
}

/** The agents still in a DM or group DM (`left_at` unset). */
export async function activeConversationParticipants(db: Db, conversationId: string): Promise<Array<{ id: string; name: string }>> {
  return db
    .select({ id: agents.id, name: agents.name })
    .from(dmParticipants)
    .innerJoin(agents, eq(agents.id, dmParticipants.agentId))
    .where(and(eq(dmParticipants.conversationId, conversationId), isNull(dmParticipants.leftAt)));
}

/**
 * Messaging policy for a post into a channel by id. A channel that backs a DM
 * or group DM (a `dm_conversations` row names it) is checked like that
 * conversation: every other active participant is a recipient, and one denial
 * refuses the whole post. An ordinary channel is out of scope and passes. Mode
 * `off` skips the lookup unless a host projection needs conversation facts.
 */
export async function assertMayPostToChannel(
  db: Db,
  workspaceId: string,
  channelId: string,
  fromAgentId: string,
  ctx: Omit<MessagingCheckContext, 'recipientName' | 'conversationId'> & { resolveConversation?: boolean },
) {
  const active = await messagingPolicyActive(db, workspaceId);
  const ungated = { gate: null, recipientIds: [] as string[], conversation: undefined };
  if (!active && !ctx.resolveConversation) return ungated;
  const [conversation] = await db
    .select({ id: dmConversations.id, dmType: dmConversations.dmType })
    .from(dmConversations)
    .where(and(eq(dmConversations.channelId, channelId), eq(dmConversations.workspaceId, workspaceId)));
  if (!conversation || !active) return { ...ungated, conversation };
  const result = await assertMayMessageEach(db, workspaceId, fromAgentId, () => activeConversationParticipants(db, conversation.id), {
    ...ctx,
    conversationId: conversation.id,
  });
  return { ...result, conversation };
}

// ---------------------------------------------------------------------------
// Enforcement
// ---------------------------------------------------------------------------

export interface MessagingCheckContext {
  /** Which admission path asked, for the log line (`dm`, `group_dm.post`, ...). */
  surface: string;
  /**
   * The DM or group DM (dm_conversations.id) this message goes into. Replies
   * are recognised only inside it: a reply grant written in it, or
   * `replyToMessageId` naming a message posted in it. None (an action, a new
   * group) means no reply exception.
   */
  conversationId?: string;
  /** A message the sender says it answers; honoured when the recipient posted it in this conversation within the grant TTL. */
  replyToMessageId?: string;
  /** The error a denial throws in enforce mode. Defaults to 404 agent_not_found. */
  notFound?: () => Error;
  /** The name the default 404 uses. */
  recipientName?: string;
}

export interface MessagingGate {
  mode: MessagingPolicyMode;
  /** Record reply grants for accepted messages (the mode is not `off`). */
  recordReplies: boolean;
}

const GATE_OFF: MessagingGate = Object.freeze({ mode: 'off', recordReplies: false });

function logPolicyLine(event: string, fields: Record<string, unknown>): void {
  // One structured line; never message content.
  console.warn(JSON.stringify({ event, ...fields }));
}

async function hasReplyGrant(
  db: Db,
  workspaceId: string,
  fromAgentId: string,
  toAgentId: string,
  conversationId: string,
  now: number,
): Promise<boolean> {
  const [row] = await db
    .select({ toAgentId: messagingReplyGrants.toAgentId })
    .from(messagingReplyGrants)
    .where(and(
      eq(messagingReplyGrants.workspaceId, workspaceId),
      eq(messagingReplyGrants.fromAgentId, fromAgentId),
      eq(messagingReplyGrants.toAgentId, toAgentId),
      eq(messagingReplyGrants.conversationId, conversationId),
      gt(messagingReplyGrants.grantedAt, new Date(now - REPLY_GRANT_TTL_MS)),
    ));
  return Boolean(row);
}

/**
 * `messageId` was posted by `toAgentId`, within the grant TTL, into
 * conversation `conversationId`, which `fromAgentId` is still in.
 */
async function answersRecipientMessage(
  db: Db,
  workspaceId: string,
  fromAgentId: string,
  toAgentId: string,
  messageId: string,
  conversationId: string,
  now: number,
): Promise<boolean> {
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(dmConversations, and(eq(dmConversations.channelId, messages.channelId), eq(dmConversations.id, conversationId)))
    .innerJoin(dmParticipants, and(
      eq(dmParticipants.conversationId, dmConversations.id),
      eq(dmParticipants.agentId, fromAgentId),
      isNull(dmParticipants.leftAt),
    ))
    .where(and(
      eq(messages.id, messageId),
      eq(messages.workspaceId, workspaceId),
      eq(messages.agentId, toAgentId),
      gt(messages.createdAt, new Date(now - REPLY_GRANT_TTL_MS)),
    ));
  return Boolean(row);
}

/**
 * The decision for one sender/recipient pair, reply exception included. Mode
 * `off` (or no stored policy) returns from the cached mode check alone.
 */
export async function evaluateMessaging(
  db: Db,
  workspaceId: string,
  fromAgentId: string,
  toAgentId: string,
  options: { conversationId?: string; replyToMessageId?: string; now?: number } = {},
): Promise<{ mode: MessagingPolicyMode; decision: MessagingDecision }> {
  const now = options.now ?? Date.now();
  const policy = await loadMessagingPolicy(db, workspaceId, now);
  if (policy.mode === 'off' || !policy.snapshot) return { mode: 'off', decision: allow('mode_off') };
  let decision = decide(policy.snapshot, fromAgentId, toAgentId);
  const conversationId = options.conversationId;
  if (!decision.allow && conversationId !== undefined) {
    const replied = await hasReplyGrant(db, workspaceId, fromAgentId, toAgentId, conversationId, now)
      || (options.replyToMessageId !== undefined
        && await answersRecipientMessage(db, workspaceId, fromAgentId, toAgentId, options.replyToMessageId, conversationId, now));
    if (replied) decision = decide(policy.snapshot, fromAgentId, toAgentId, { replyGranted: true });
  }
  return { mode: policy.mode, decision };
}

/**
 * Admission check. `audit` logs `messaging_policy.would_deny` and admits;
 * `enforce` refuses with the 404 a missing agent gets, so a denial does not
 * reveal that the agent exists.
 */
export async function assertMayMessage(
  db: Db,
  workspaceId: string,
  fromAgentId: string,
  toAgentId: string,
  ctx: MessagingCheckContext,
): Promise<MessagingGate> {
  const policy = await loadMessagingPolicy(db, workspaceId);
  if (policy.mode === 'off' || !policy.snapshot) return GATE_OFF;
  let evaluated: Awaited<ReturnType<typeof evaluateMessaging>>;
  try {
    evaluated = await evaluateMessaging(db, workspaceId, fromAgentId, toAgentId, {
      conversationId: ctx.conversationId,
      replyToMessageId: ctx.replyToMessageId,
    });
  } catch (error) {
    // Audit never fails a send over its own reads; enforce cannot decide.
    if (policy.mode === 'enforce') throw error;
    logPolicyLine('messaging_policy.check_failed', {
      workspace_id: workspaceId, from_agent_id: fromAgentId, to_agent_id: toAgentId, surface: ctx.surface, error: errorName(error),
    });
    return { mode: policy.mode, recordReplies: false };
  }
  const { mode, decision } = evaluated;
  const fields = { workspace_id: workspaceId, from_agent_id: fromAgentId, to_agent_id: toAgentId, reason: decision.reason, surface: ctx.surface };
  if (!decision.allow) {
    if (mode === 'enforce') {
      logPolicyLine('messaging_policy.denied', fields);
      throw ctx.notFound?.() ?? codedError(`Agent "${ctx.recipientName ?? toAgentId}" not found`, 'agent_not_found', 404);
    }
    logPolicyLine('messaging_policy.would_deny', fields);
  } else if (decision.reason === 'recipient_unowned' && mode === 'audit') {
    logPolicyLine('messaging_policy.unowned_recipient', fields);
  }
  return { mode, recordReplies: true };
}

function replyMemo(db: Db): Map<string, number> {
  const root = rootHandleOf(db);
  let memo = replyWriteMemo.get(root);
  if (!memo) {
    memo = new Map();
    replyWriteMemo.set(root, memo);
  }
  return memo;
}

const replyMemoKey = (workspaceId: string, fromAgentId: string, toAgentId: string, conversationId: string) =>
  `${workspaceId}\u0000${fromAgentId}\u0000${toAgentId}\u0000${conversationId}`;

/**
 * The writes recording that each recipient may answer `senderAgentId` in
 * `conversationId`, the DM or group DM the sender's message went into, for
 * that message's admission batch. None in mode `off`, without a
 * conversation, for a self-message, or for a grant this process refreshed
 * within the hour. Call {@link noteReplyGrants} once the batch commits.
 */
export function replyGrantWrites(
  writeDb: Db,
  workspaceId: string,
  gate: MessagingGate | null,
  senderAgentId: string,
  recipientAgentIds: readonly string[],
  conversationId: string | null | undefined,
): AtomicWrite[] {
  if (!gate?.recordReplies || !conversationId) return [];
  const now = Date.now();
  const memo = replyMemo(writeDb);
  const due = [...new Set(recipientAgentIds)].filter((recipient) => {
    if (recipient === senderAgentId) return false;
    const last = memo.get(replyMemoKey(workspaceId, recipient, senderAgentId, conversationId));
    return last === undefined || now - last >= REPLY_GRANT_REFRESH_MS;
  });
  const grantedAt = new Date(now);
  return chunk(due, rowsPerStatement(writeDb, 5)).map((recipients) => writeDb
    .insert(messagingReplyGrants)
    .values(recipients.map((recipient) => ({ workspaceId, fromAgentId: recipient, toAgentId: senderAgentId, conversationId, grantedAt })))
    .onConflictDoUpdate({
      target: [messagingReplyGrants.workspaceId, messagingReplyGrants.fromAgentId, messagingReplyGrants.toAgentId, messagingReplyGrants.conversationId],
      set: { grantedAt: sql`excluded.granted_at` },
    }));
}

/** After a committed admission: skip rewriting these grants for an hour. */
export function noteReplyGrants(
  db: Db,
  workspaceId: string,
  gate: MessagingGate | null,
  senderAgentId: string,
  recipientAgentIds: readonly string[],
  conversationId: string | null | undefined,
): void {
  if (!gate?.recordReplies || !conversationId) return;
  const memo = replyMemo(db);
  if (memo.size >= MAX_REPLY_WRITE_MEMO) memo.clear();
  const now = Date.now();
  for (const recipient of recipientAgentIds) {
    if (recipient !== senderAgentId) memo.set(replyMemoKey(workspaceId, recipient, senderAgentId, conversationId), now);
  }
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/**
 * Drops the agents `viewerAgentId` may not message from a discovery list.
 * `enforce` filters; `audit` logs one `messaging_policy.would_hide` line and
 * returns the list unchanged; `off` returns it without another query.
 */
export async function filterMessageableAgents<T>(
  db: Db,
  workspaceId: string,
  viewerAgentId: string,
  items: T[],
  agentIdOf: (item: T) => string | null | undefined,
  surface: string,
): Promise<T[]> {
  if (items.length === 0) return items;
  const policy = await loadMessagingPolicy(db, workspaceId);
  if (policy.mode === 'off' || !policy.snapshot) return items;
  const snapshot = policy.snapshot;
  const denied = new Set<string>();
  for (const item of items) {
    const agentId = agentIdOf(item);
    if (agentId && !decide(snapshot, viewerAgentId, agentId).allow) denied.add(agentId);
  }
  if (denied.size > 0) {
    // One read for every agent the viewer may answer.
    const grants = await db
      .select({ toAgentId: messagingReplyGrants.toAgentId })
      .from(messagingReplyGrants)
      .where(and(
        eq(messagingReplyGrants.workspaceId, workspaceId),
        eq(messagingReplyGrants.fromAgentId, viewerAgentId),
        gt(messagingReplyGrants.grantedAt, new Date(Date.now() - REPLY_GRANT_TTL_MS)),
      ));
    for (const grant of grants) denied.delete(grant.toAgentId);
  }
  if (denied.size === 0) return items;
  const fields = { workspace_id: workspaceId, viewer_agent_id: viewerAgentId, hidden_count: denied.size, surface };
  if (policy.mode === 'audit') {
    logPolicyLine('messaging_policy.would_hide', fields);
    return items;
  }
  return items.filter((item) => {
    const agentId = agentIdOf(item);
    return !agentId || !denied.has(agentId);
  });
}

/**
 * `?visible_to=<agentName>` on a roster: without a name, the roster as is;
 * with one, the agents that agent may message (see
 * {@link filterMessageableAgents}); `null` when no such agent exists.
 */
export async function visibleToAgent<T extends { id: string }>(
  db: Db,
  workspaceId: string,
  viewerName: string | undefined,
  roster: T[],
): Promise<T[] | null> {
  if (viewerName === undefined) return roster;
  const [viewer] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.name, viewerName)));
  if (!viewer) return null;
  return filterMessageableAgents(db, workspaceId, viewer.id, roster, (agent) => agent.id, 'agents.visible_to');
}

// ---------------------------------------------------------------------------
// Control push
// ---------------------------------------------------------------------------

export type PutMessagingPolicyResult =
  | { status: 'applied' | 'replayed'; generation: number; mode: MessagingPolicyMode }
  /** `generation` and `mode` are the stored ones. */
  | { status: 'stale' | 'generation_mismatch'; generation: number; mode: MessagingPolicyMode }
  | { status: 'workspace_not_found' };

/**
 * The fingerprint a compare-and-set push expecting a stored row inserts: never
 * a sha256, so a row that vanished before the write (a workspace drain) and was
 * inserted afresh fails the fence instead of applying.
 */
const ROW_EXPECTED_FINGERPRINT = 'expected-generation-row-missing';

function rowsPerStatement(db: Db, columns: number): number {
  // D1 binds at most 100 parameters per statement; PostgreSQL has no such cap.
  return sqlx.dialectOf(db) === 'pg' ? 2_000 : Math.max(1, Math.floor(90 / columns));
}

function chunk<T>(values: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < values.length; index += size) out.push(values.slice(index, index + size));
  return out;
}

async function storedPolicy(db: Db, workspaceId: string) {
  const [row] = await db
    .select({ generation: messagingPolicies.generation, mode: messagingPolicies.mode, fingerprint: messagingPolicies.fingerprint })
    .from(messagingPolicies)
    .where(eq(messagingPolicies.workspaceId, workspaceId));
  return row;
}

/**
 * What a push answers given the stored row (none: generation 0, mode off), or
 * null when it may write. In order: an identical replay of the stored
 * generation (whatever `expectedGeneration` says: it would overwrite nothing);
 * an `expectedGeneration` other than the stored one; a generation not newer.
 */
function storedOutcome(
  row: { generation: number; mode: string; fingerprint: string } | undefined,
  generation: number,
  fingerprint: string,
  expectedGeneration: number | undefined,
): PutMessagingPolicyResult | null {
  const stored = row?.generation ?? 0;
  const mode = row && isMode(row.mode) ? row.mode : 'off';
  if (row && stored === generation && row.fingerprint === fingerprint) return { status: 'replayed', generation: stored, mode };
  if (expectedGeneration !== undefined && stored !== expectedGeneration) return { status: 'generation_mismatch', generation: stored, mode };
  if (stored >= generation) return { status: 'stale', generation: stored, mode };
  return null;
}

/**
 * Replace a workspace's whole policy in one transaction. A generation at or
 * below the stored one is stale, except an identical replay of the stored
 * generation, which answers as applied without writing. With
 * `expectedGeneration`, the write applies only while the stored generation is
 * exactly that (compare-and-set), checked inside the same transaction.
 */
export async function putMessagingPolicy(
  db: Db,
  workspaceId: string,
  snapshot: MessagingPolicySnapshotInput,
): Promise<PutMessagingPolicyResult> {
  const [workspace] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!workspace) return { status: 'workspace_not_found' };
  // The fingerprint covers the policy only: Control's own ids are labels.
  // `expectedGeneration` is a precondition, not policy: a replay may carry any.
  const { relaycastWorkspaceId: _relaycastWorkspaceId, workspaceId: _controlWorkspaceId, expectedGeneration, ...policy } = snapshot;
  const normalized = { ...policy, agents: policy.agents ?? [] };
  const fingerprint = await sha256Hex(canonicalJson(normalized));
  const generation = snapshot.generation;

  // A fast answer only: the transaction below decides a race.
  const earlier = storedOutcome(await storedPolicy(db, workspaceId), generation, fingerprint, expectedGeneration);
  if (earlier) return earlier;

  const updatedAt = new Date();
  const expiredBefore = new Date(updatedAt.getTime() - REPLY_GRANT_TTL_MS);
  // This push's own mark on the row, inside its transaction only: the fence
  // passes only for the write this transaction made, never for an identical
  // push another request committed (that one is a replay).
  const written = `${fingerprint}:${randomHex(16)}`;
  try {
    await runAtomicWrites(db, (writeDb) => {
      const writes: AtomicWrite[] = [
        writeDb.insert(messagingPolicies)
          .values({
            workspaceId,
            generation,
            mode: snapshot.mode,
            defaultScope: snapshot.defaultScope,
            // Expecting a stored row (expectedGeneration > 0): a fresh insert
            // means it is gone, and the fence below rolls this back.
            fingerprint: expectedGeneration ? ROW_EXPECTED_FINGERPRINT : written,
            updatedAt,
          })
          .onConflictDoUpdate({
            target: messagingPolicies.workspaceId,
            set: { generation, mode: snapshot.mode, defaultScope: snapshot.defaultScope, fingerprint: written, updatedAt },
            // Compare-and-set in the same statement: an existing row is
            // replaced only while it holds the expected generation. With 0
            // (nothing stored) only the insert can apply; with more, only
            // this update.
            setWhere: and(
              lt(messagingPolicies.generation, generation),
              expectedGeneration === undefined ? undefined : eq(messagingPolicies.generation, expectedGeneration),
            ),
          }),
        // Fence: unless this transaction's upsert wrote the row (this
        // generation, this push's mark), a concurrent push won (a newer
        // generation, the same generation with another body or the same body,
        // or any write that moved the stored generation off
        // `expectedGeneration`), and this NOT NULL violation rolls the whole
        // replacement back (a D1 batch cannot branch).
        writeDb.update(messagingPolicies)
          .set({ mode: sql`NULL` })
          .where(and(
            eq(messagingPolicies.workspaceId, workspaceId),
            or(ne(messagingPolicies.generation, generation), ne(messagingPolicies.fingerprint, written)),
          )),
        // The stored fingerprint is the body's alone, before anything commits.
        writeDb.update(messagingPolicies)
          .set({ fingerprint })
          .where(and(eq(messagingPolicies.workspaceId, workspaceId), eq(messagingPolicies.fingerprint, written))),
        writeDb.delete(messagingPolicyPeople).where(eq(messagingPolicyPeople.workspaceId, workspaceId)),
        writeDb.delete(messagingPolicyGuestGrants).where(eq(messagingPolicyGuestGrants.workspaceId, workspaceId)),
        writeDb.delete(messagingPolicyAgents).where(eq(messagingPolicyAgents.workspaceId, workspaceId)),
        writeDb.delete(messagingReplyGrants).where(and(
          eq(messagingReplyGrants.workspaceId, workspaceId),
          lt(messagingReplyGrants.grantedAt, expiredBefore),
        )),
      ];
      for (const rows of chunk(normalized.people, rowsPerStatement(writeDb, 7))) {
        writes.push(writeDb.insert(messagingPolicyPeople).values(rows.map((person) => ({
          workspaceId,
          personId: person.personId,
          scope: person.scope,
          allow: person.allow,
          teams: person.teams,
          admin: person.admin,
          guest: person.guest,
        }))));
      }
      for (const rows of chunk(normalized.guestGrants, rowsPerStatement(writeDb, 3))) {
        writes.push(writeDb.insert(messagingPolicyGuestGrants).values(rows.map((grant) => ({ workspaceId, ...grant }))));
      }
      for (const rows of chunk(normalized.agents, rowsPerStatement(writeDb, 3))) {
        writes.push(writeDb.insert(messagingPolicyAgents).values(rows.map((agent) => ({ workspaceId, ...agent }))));
      }
      return writes;
    }, { requireAtomic: true });
  } catch (error) {
    // Lost a race to a concurrent push: answer from what it stored
    // (replayed when it stored this very body, else a generation mismatch
    // or stale). Nothing is written, nor written through.
    // With expectedGeneration > 0 and no row left, that is a mismatch at 0.
    const raced = storedOutcome(await storedPolicy(db, workspaceId), generation, fingerprint, expectedGeneration);
    if (raced) return raced;
    throw error;
  } finally {
    invalidateMessagingPolicyCache(db, workspaceId);
  }
  // Write through, only once the write committed: this process holds the
  // policy it just stored, so a failed read right after the push still
  // enforces it. Every refused push (stale, mismatch, a lost race) returned
  // above and leaves the cached policy alone. Other processes follow on
  // their own recheck. A newer generation already cached here stays.
  const cache = cacheFor(db);
  const held = cache.get(workspaceId);
  if (!held || held.generation <= generation) {
    cacheStore(cache, workspaceId, {
      generation,
      mode: snapshot.mode,
      checkedAt: Date.now(),
      snapshot: snapshot.mode === 'off' ? null : buildMessagingPolicySnapshot(normalized),
    });
  }
  return { status: 'applied', generation, mode: snapshot.mode };
}

/** `{ generation, mode }` for Control's health check; no stored policy is generation 0, mode off. */
export async function getMessagingPolicyStatus(
  db: Db,
  workspaceId: string,
): Promise<{ generation: number; mode: MessagingPolicyMode } | null> {
  const [workspace] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!workspace) return null;
  const row = await storedPolicy(db, workspaceId);
  return row ? { generation: row.generation, mode: isMode(row.mode) ? row.mode : 'off' } : { generation: 0, mode: 'off' };
}
