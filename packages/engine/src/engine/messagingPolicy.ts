import { and, eq, gt, isNull, lt, ne, sql } from 'drizzle-orm';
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
import { sha256Hex } from '../lib/crypto.js';
import { codedError } from '../lib/httpError.js';
import { rootHandleOf, runAtomicWrites, type AtomicWrite } from '../ports/database.js';
import { canonicalJson } from './messageMetadata.js';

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

export const MESSAGING_POLICY_LIMITS = Object.freeze({
  people: 10_000,
  allowPerPerson: 50,
  teamsPerPerson: 100,
  guestGrants: 50_000,
  agents: 50_000,
  idLength: 256,
});

/** How long a stored generation is trusted before it is read again. */
export const POLICY_RECHECK_MS = 5_000;
/** A reply grant is ignored this long after the message that created it. */
export const REPLY_GRANT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A grant refreshed this recently by this process is not written again. */
const REPLY_GRANT_REFRESH_MS = 60 * 60 * 1000;
const MAX_CACHED_WORKSPACES = 1_000;
const MAX_REPLY_WRITE_MEMO = 10_000;

// ---------------------------------------------------------------------------
// Wire contract
// ---------------------------------------------------------------------------

// Printable ASCII without spaces: ids are opaque to the engine.
const policyId = z.string().min(1).max(MESSAGING_POLICY_LIMITS.idLength).regex(/^[\x21-\x7e]+$/, 'ids are 1-256 printable ASCII characters');

const personSchema = z.object({
  personId: policyId,
  scope: z.enum(MESSAGING_SCOPES),
  allow: z.array(policyId).max(MESSAGING_POLICY_LIMITS.allowPerPerson),
  teams: z.array(policyId).max(MESSAGING_POLICY_LIMITS.teamsPerPerson),
  admin: z.boolean(),
  guest: z.boolean(),
}).strict();

export const messagingPolicySnapshotSchema = z.object({
  generation: z.number().int().min(1, 'generation must be a positive integer').max(Number.MAX_SAFE_INTEGER),
  mode: z.enum(MESSAGING_POLICY_MODES),
  defaultScope: z.enum(MESSAGING_DEFAULT_SCOPES),
  people: z.array(personSchema).max(MESSAGING_POLICY_LIMITS.people),
  guestGrants: z.array(z.object({ guestId: policyId, personId: policyId }).strict()).max(MESSAGING_POLICY_LIMITS.guestGrants),
  // Control adds `agents` in a follow-up; until then no agent has an owner.
  agents: z.array(z.object({ agentId: policyId, personId: policyId }).strict()).max(MESSAGING_POLICY_LIMITS.agents).optional(),
}).strict().superRefine((body, ctx) => {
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

/** Drops this process's cached policy for a workspace (after a push). */
export function invalidateMessagingPolicyCache(db: Db, workspaceId: string): void {
  policyCaches.get(rootHandleOf(db))?.delete(workspaceId);
  // A read already in flight may predate the push: it must not repopulate the
  // cache, and the next caller starts a fresh one.
  const invalidations = invalidationsFor(db);
  invalidations.set(workspaceId, (invalidations.get(workspaceId) ?? 0) + 1);
  policyLoads.get(rootHandleOf(db))?.delete(workspaceId);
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
  if (cached && now - cached.checkedAt < POLICY_RECHECK_MS) return cached;
  // Concurrent requests at a recheck (or after a push) share one read.
  const root = rootHandleOf(db);
  let inflight = policyLoads.get(root);
  if (!inflight) {
    inflight = new Map();
    policyLoads.set(root, inflight);
  }
  const pending = inflight.get(workspaceId);
  if (pending) return pending;
  const load: Promise<PolicyCacheEntry> = refreshPolicy(db, cache, workspaceId, cached, now).finally(() => {
    if (inflight.get(workspaceId) === load) inflight.delete(workspaceId);
  });
  inflight.set(workspaceId, load);
  return load;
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
  // A push between the row read and the table reads would mix generations:
  // read until the generation is stable (a push is rare; bounded retries).
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await readPolicyRow(db, workspaceId);
    if (!row || !isMode(row.mode) || row.mode === 'off') {
      entry = row && isMode(row.mode) ? { generation: row.generation, mode: 'off', checkedAt: now, snapshot: null } : OFF_ENTRY(now);
      break;
    }
    if (cached?.snapshot && cached.generation === row.generation && cached.mode === row.mode) {
      entry = { ...cached, checkedAt: now };
      break;
    }
    const snapshot = await loadSnapshot(db, workspaceId, row.generation, row.mode, row.defaultScope);
    const after = await readPolicyRow(db, workspaceId);
    entry = { generation: row.generation, mode: row.mode, checkedAt: now, snapshot };
    if (after && after.generation === row.generation) break;
  }
  // A push this process served while the read ran invalidated it: answer,
  // but leave the cache to the next caller's fresh read.
  if (inflightEpoch !== invalidations.get(workspaceId)) return entry;
  if (cache.size >= MAX_CACHED_WORKSPACES && !cache.has(workspaceId)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.delete(workspaceId);
  cache.set(workspaceId, entry);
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
  if (!(await messagingPolicyActive(db, workspaceId))) return { gate: null, recipientIds: [] };
  const rows = await recipients();
  let gate: MessagingGate | null = null;
  for (const recipient of rows) {
    if (recipient.id === fromAgentId) continue;
    gate = await assertMayMessage(db, workspaceId, fromAgentId, recipient.id, { ...ctx, recipientName: recipient.name });
  }
  return { gate: gate ?? { mode: 'audit', recordReplies: false }, recipientIds: rows.map((row) => row.id) };
}

/**
 * Messaging policy for a post into a channel by id. A channel that backs a DM
 * or group DM (a `dm_conversations` row names it) is checked like that
 * conversation: every other active participant is a recipient, and one denial
 * refuses the whole post. An ordinary channel is out of scope and passes. Mode
 * `off` returns before any query.
 */
export async function assertMayPostToChannel(
  db: Db,
  workspaceId: string,
  channelId: string,
  fromAgentId: string,
  ctx: Omit<MessagingCheckContext, 'recipientName'>,
): Promise<{ gate: MessagingGate | null; recipientIds: string[] }> {
  return assertMayMessageEach(db, workspaceId, fromAgentId, async () => db
    .select({ id: agents.id, name: agents.name })
    .from(dmConversations)
    .innerJoin(dmParticipants, and(eq(dmParticipants.conversationId, dmConversations.id), isNull(dmParticipants.leftAt)))
    .innerJoin(agents, eq(agents.id, dmParticipants.agentId))
    .where(and(eq(dmConversations.channelId, channelId), eq(dmConversations.workspaceId, workspaceId))), ctx);
}

// ---------------------------------------------------------------------------
// Enforcement
// ---------------------------------------------------------------------------

export interface MessagingCheckContext {
  /** Which admission path asked, for the log line (`dm`, `group_dm.post`, ...). */
  surface: string;
  /** A message the sender says it answers; honoured when the recipient sent it to the sender. */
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

async function hasReplyGrant(db: Db, workspaceId: string, fromAgentId: string, toAgentId: string, now: number): Promise<boolean> {
  const [row] = await db
    .select({ toAgentId: messagingReplyGrants.toAgentId })
    .from(messagingReplyGrants)
    .where(and(
      eq(messagingReplyGrants.workspaceId, workspaceId),
      eq(messagingReplyGrants.fromAgentId, fromAgentId),
      eq(messagingReplyGrants.toAgentId, toAgentId),
      gt(messagingReplyGrants.grantedAt, new Date(now - REPLY_GRANT_TTL_MS)),
    ));
  return Boolean(row);
}

/** `messageId` was sent by `toAgentId` into a DM conversation `fromAgentId` is in. */
async function answersRecipientMessage(db: Db, workspaceId: string, fromAgentId: string, toAgentId: string, messageId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(dmConversations, eq(dmConversations.channelId, messages.channelId))
    .innerJoin(dmParticipants, and(
      eq(dmParticipants.conversationId, dmConversations.id),
      eq(dmParticipants.agentId, fromAgentId),
      isNull(dmParticipants.leftAt),
    ))
    .where(and(eq(messages.id, messageId), eq(messages.workspaceId, workspaceId), eq(messages.agentId, toAgentId)));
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
  options: { replyToMessageId?: string; now?: number } = {},
): Promise<{ mode: MessagingPolicyMode; decision: MessagingDecision }> {
  const now = options.now ?? Date.now();
  const policy = await loadMessagingPolicy(db, workspaceId, now);
  if (policy.mode === 'off' || !policy.snapshot) return { mode: 'off', decision: allow('mode_off') };
  let decision = decide(policy.snapshot, fromAgentId, toAgentId);
  if (!decision.allow) {
    const replied = await hasReplyGrant(db, workspaceId, fromAgentId, toAgentId, now)
      || (options.replyToMessageId !== undefined
        && await answersRecipientMessage(db, workspaceId, fromAgentId, toAgentId, options.replyToMessageId));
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
  const { mode, decision } = await evaluateMessaging(db, workspaceId, fromAgentId, toAgentId, { replyToMessageId: ctx.replyToMessageId });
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

const replyMemoKey = (workspaceId: string, fromAgentId: string, toAgentId: string) =>
  `${workspaceId}\u0000${fromAgentId}\u0000${toAgentId}`;

/**
 * The writes recording that each recipient may answer `senderAgentId`, for
 * the admission batch of a message from the sender to them. None in mode
 * `off`, for a self-message, or for a pair this process refreshed within the
 * hour. Call {@link noteReplyGrants} once the batch commits.
 */
export function replyGrantWrites(
  writeDb: Db,
  workspaceId: string,
  gate: MessagingGate | null,
  senderAgentId: string,
  recipientAgentIds: readonly string[],
): AtomicWrite[] {
  if (!gate?.recordReplies) return [];
  const now = Date.now();
  const memo = replyMemo(writeDb);
  const due = [...new Set(recipientAgentIds)].filter((recipient) => {
    if (recipient === senderAgentId) return false;
    const last = memo.get(replyMemoKey(workspaceId, recipient, senderAgentId));
    return last === undefined || now - last >= REPLY_GRANT_REFRESH_MS;
  });
  const grantedAt = new Date(now);
  return chunk(due, rowsPerStatement(writeDb, 4)).map((recipients) => writeDb
    .insert(messagingReplyGrants)
    .values(recipients.map((recipient) => ({ workspaceId, fromAgentId: recipient, toAgentId: senderAgentId, grantedAt })))
    .onConflictDoUpdate({
      target: [messagingReplyGrants.workspaceId, messagingReplyGrants.fromAgentId, messagingReplyGrants.toAgentId],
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
): void {
  if (!gate?.recordReplies) return;
  const memo = replyMemo(db);
  if (memo.size >= MAX_REPLY_WRITE_MEMO) memo.clear();
  const now = Date.now();
  for (const recipient of recipientAgentIds) {
    if (recipient !== senderAgentId) memo.set(replyMemoKey(workspaceId, recipient, senderAgentId), now);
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
  | { status: 'stale'; generation: number; mode: MessagingPolicyMode }
  | { status: 'workspace_not_found' };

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

function storedOutcome(row: { generation: number; mode: string; fingerprint: string }, generation: number, fingerprint: string): PutMessagingPolicyResult | null {
  const mode = isMode(row.mode) ? row.mode : 'off';
  if (row.generation > generation) return { status: 'stale', generation: row.generation, mode };
  if (row.generation === generation) {
    return row.fingerprint === fingerprint
      ? { status: 'replayed', generation: row.generation, mode }
      : { status: 'stale', generation: row.generation, mode };
  }
  return null;
}

/**
 * Replace a workspace's whole policy in one transaction. A generation at or
 * below the stored one is stale, except an identical replay of the stored
 * generation, which answers as applied without writing.
 */
export async function putMessagingPolicy(
  db: Db,
  workspaceId: string,
  snapshot: MessagingPolicySnapshotInput,
): Promise<PutMessagingPolicyResult> {
  const [workspace] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!workspace) return { status: 'workspace_not_found' };
  const normalized = { ...snapshot, agents: snapshot.agents ?? [] };
  const fingerprint = await sha256Hex(canonicalJson(normalized));
  const generation = snapshot.generation;

  const before = await storedPolicy(db, workspaceId);
  const earlier = before ? storedOutcome(before, generation, fingerprint) : null;
  if (earlier) return earlier;

  const updatedAt = new Date();
  const expiredBefore = new Date(updatedAt.getTime() - REPLY_GRANT_TTL_MS);
  try {
    await runAtomicWrites(db, (writeDb) => {
      const writes: AtomicWrite[] = [
        writeDb.insert(messagingPolicies)
          .values({ workspaceId, generation, mode: snapshot.mode, defaultScope: snapshot.defaultScope, fingerprint, updatedAt })
          .onConflictDoUpdate({
            target: messagingPolicies.workspaceId,
            set: { generation, mode: snapshot.mode, defaultScope: snapshot.defaultScope, fingerprint, updatedAt },
            setWhere: lt(messagingPolicies.generation, generation),
          }),
        // Fence: a concurrent push that stored a newer generation first
        // leaves the row on another generation, and this NOT NULL violation
        // rolls the whole replacement back (a D1 batch cannot branch).
        writeDb.update(messagingPolicies)
          .set({ mode: sql`NULL` })
          .where(and(eq(messagingPolicies.workspaceId, workspaceId), ne(messagingPolicies.generation, generation))),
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
    // Lost a race to a concurrent push: answer from what it stored.
    const after = await storedPolicy(db, workspaceId);
    const raced = after ? storedOutcome(after, generation, fingerprint) : null;
    if (raced) return raced;
    throw error;
  } finally {
    invalidateMessagingPolicyCache(db, workspaceId);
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
