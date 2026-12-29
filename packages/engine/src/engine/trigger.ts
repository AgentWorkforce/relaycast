import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import type { getDb } from '../db/index.js';
import { triggers } from '../db/tables.js';
import * as sqlx from '../db/sqlx.js';
import { codedError } from '../lib/httpError.js';
import { requireTransactionCapability, runAtomic } from '../ports/database.js';
import type { NodeConnectionRegistry } from '../ports/realtime.js';
import { generateId } from './snowflake.js';
import { invokeAction } from './action.js';

type Db = ReturnType<typeof getDb>;
type TriggerRow = typeof triggers.$inferSelect;

const TRIGGER_RATE_LIMIT_MS = 5_000;
export const MAX_TRIGGER_PATTERN_LENGTH = 256;
export const MAX_TRIGGERS_PER_WORKSPACE = 100;
const MAX_QUANTIFIER_BOUND = 100;

export interface TriggerMessageInput {
  id: string;
  channel_id: string;
  channel_name: string;
  agent_id: string;
  agent_name?: string;
  text: string;
  mentions?: string[];
  metadata?: Record<string, unknown> | null;
  created_at: string;
}

function normalizeChannelName(name: string | null): string | null {
  if (!name) return null;
  return name.startsWith('#') ? name.slice(1) : name;
}

type QuantifierInfo = {
  /** Can repeat more than once (`+`, `*`, `{m,}`, `{m,n}` with n > 1, `{m}` with m > 1). */
  repeats: boolean;
  /** Unbounded upper bound (`+`, `*`, `{m,}`). */
  unbounded: boolean;
  /** Variable repetition count (`*`, `+`, `?`, `{m,}`, `{m,n}` with n > m). */
  variable: boolean;
};

function readQuantifier(pattern: string, start: number): { info: QuantifierInfo; end: number } | null {
  const ch = pattern[start];
  if (ch === '*') {
    return { info: { repeats: true, unbounded: true, variable: true }, end: start + 1 };
  }
  if (ch === '+') {
    return { info: { repeats: true, unbounded: true, variable: true }, end: start + 1 };
  }
  if (ch === '?') {
    return { info: { repeats: false, unbounded: false, variable: true }, end: start + 1 };
  }
  if (ch === '{') {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(start));
    if (!match) return null;
    const min = Number.parseInt(match[1]!, 10);
    const hasComma = match[0]!.includes(',');
    const maxRaw = match[2];
    const hasMax = hasComma && maxRaw !== undefined && maxRaw !== '';
    const max = hasMax ? Number.parseInt(maxRaw, 10) : hasComma ? null : min;
    if (min > MAX_QUANTIFIER_BOUND || (max !== null && max > MAX_QUANTIFIER_BOUND)) {
      throw codedError(
        `pattern quantifier bound must be at most ${MAX_QUANTIFIER_BOUND}`,
        'invalid_pattern',
        400,
      );
    }
    return {
      info: {
        repeats: max === null || max > 1,
        unbounded: max === null,
        variable: max === null || max !== min,
      },
      end: start + match[0]!.length,
    };
  }
  return null;
}

function skipCharClass(pattern: string, start: number): { end: number; isWildcard: boolean } {
  let i = start + 1;
  if (pattern[i] === '^') i += 1;
  while (i < pattern.length) {
    if (pattern[i] === '\\') {
      i += 2;
      continue;
    }
    if (pattern[i] === ']') {
      const body = pattern.slice(start + 1, i);
      const isWildcard = body.startsWith('^')
        || body === '\\s\\S'
        || body === '\\S\\s'
        || body === '\\d\\D'
        || body === '\\D\\d'
        || body === '\\w\\W'
        || body === '\\W\\w';
      return { end: i + 1, isWildcard };
    }
    i += 1;
  }
  return { end: pattern.length, isWildcard: false };
}

const OVERLAP_PROBE_CHARS: string[] = [
  ...Array.from({ length: 128 }, (_, code) => String.fromCharCode(code)),
  '\u00A0',
  '\u00E9',
  '\u2028',
  '\u2603',
  '\u4E2D',
];

/**
 * Matches any backslash escape followed by an ASCII letter or digit other than
 * the known ASCII-only / control escapes (`\d`, `\w`, `\n`, `\r`, `\t`, `\f`,
 * `\v`, `\b`). This catches `\D`, `\W`, `\S`, `\s`, `\p`, `\P`, `\u`, `\x`,
 * `\c`, and octal escapes like `\240` without falsely flagging `\]`, `\-`, or `\.`.
 */
const UNPROBED_NON_ASCII_ESCAPE_RE = /\\(?![dwntrfvb])[A-Za-z0-9]/;

function escapeRegexLiteral(ch: string): string {
  return /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch;
}

/**
 * True when an atom can match non-ASCII code points that are NOT exhaustively
 * enumerated by ASCII probing plus the atom's own literal characters.
 */
function hasUnprobedNonAscii(atom: string): boolean {
  if (atom === '.') return true;
  if (atom.startsWith('[')) {
    const body = atom.slice(1, -1);
    if (body.startsWith('^')) return true;
    if (UNPROBED_NON_ASCII_ESCAPE_RE.test(body)) return true;
    for (let i = 0; i < body.length; i += 1) {
      if (body[i] === '\\') {
        i += 1;
        continue;
      }
      if (body[i + 1] === '-' && i + 2 < body.length) {
        const lo = body.charCodeAt(i);
        const hi = body.charCodeAt(i + 2);
        if (lo > 0x7f || hi > 0x7f) return true;
        i += 2;
      }
    }
    return false;
  }
  if (atom.startsWith('\\')) {
    if (/^\\x[0-9A-Fa-f]{2}$/.test(atom) || /^\\u[0-9A-Fa-f]{4}$/.test(atom)) {
      return Number.parseInt(atom.slice(2), 16) > 0x7f;
    }
    return UNPROBED_NON_ASCII_ESCAPE_RE.test(atom);
  }
  return false;
}

function atomsOverlap(atomA: string, atomB: string): boolean {
  if (atomA === '[]' || atomB === '[]') return false;
  if (atomA === '.' || atomB === '.' || atomA === '[^]' || atomB === '[^]') return true;
  if (atomA === atomB) return true;
  let reA: RegExp;
  let reB: RegExp;
  try {
    reA = new RegExp(`^(?:${atomA})$`);
    reB = new RegExp(`^(?:${atomB})$`);
  } catch {
    return true;
  }
  for (const ch of OVERLAP_PROBE_CHARS) {
    if (reA.test(ch) && reB.test(ch)) {
      return true;
    }
  }
  // Probe every explicit literal character (including decoded \xHH/\uHHHH and non-ASCII) in either atom.
  const explicitChars = new Set<string>();
  for (const atom of [atomA, atomB]) {
    if (/^\\x[0-9A-Fa-f]{2}$/.test(atom) || /^\\u[0-9A-Fa-f]{4}$/.test(atom)) {
      const code = Number.parseInt(atom.slice(2), 16);
      if (code > 0x7f) explicitChars.add(String.fromCharCode(code));
      continue;
    }
    for (const ch of atom) {
      if (ch.charCodeAt(0) > 0x7f) explicitChars.add(ch);
    }
  }
  for (const ch of explicitChars) {
    if (reA.test(ch) && reB.test(ch)) {
      return true;
    }
  }
  // Conservatively reject when both sides can match unprobed non-ASCII ranges/classes.
  if (hasUnprobedNonAscii(atomA) && hasUnprobedNonAscii(atomB)) {
    return true;
  }
  return false;
}

const TRIGGER_REGEX_CACHE_LIMIT = 512;
const safeTriggerRegexCache = new Map<string, RegExp | null>();

function isPureLiteralBranch(branch: string): boolean {
  return branch.length > 0 && !/[\\[.()^$?*+{}]/.test(branch);
}

function escapeCharClassLiteral(ch: string): string {
  return /[\\\]^-]/.test(ch) ? `\\${ch}` : ch;
}

function groupBoundaryAtoms(branches: string[]): { leadingAtom: string; trailingAtom: string } {
  if (branches.length === 0 || branches.some((branch) => !isPureLiteralBranch(branch))) {
    return { leadingAtom: '.', trailingAtom: '.' };
  }
  const leading = [...new Set(branches.map((branch) => branch[0]!))];
  const trailing = [...new Set(branches.map((branch) => branch[branch.length - 1]!))];
  const leadingAtom = leading.length === 1
    ? escapeRegexLiteral(leading[0]!)
    : `[${leading.map(escapeCharClassLiteral).join('')}]`;
  const trailingAtom = trailing.length === 1
    ? escapeRegexLiteral(trailing[0]!)
    : `[${trailing.map(escapeCharClassLiteral).join('')}]`;
  return { leadingAtom, trailingAtom };
}

function hasOverlappingAlternation(branches: string[]): boolean {
  if (branches.length < 2) return false;
  for (const branch of branches) {
    // Conservatively treat any empty branch or branch containing regex
    // metacharacters as potentially overlapping under repetition.
    if (!isPureLiteralBranch(branch)) {
      return true;
    }
  }
  // A finite set of non-empty pure literals is uniquely decodable (zero
  // ambiguous backtracking) when no branch is a prefix of another.
  for (let i = 0; i < branches.length; i += 1) {
    for (let j = i + 1; j < branches.length; j += 1) {
      if (branches[i]!.startsWith(branches[j]!) || branches[j]!.startsWith(branches[i]!)) {
        return true;
      }
    }
  }
  return false;
}

interface GroupFrame {
  branchStart: number;
  branches: string[];
  /** True when the group contains any variable quantifier (`?`, `*`, `+`, `{m,}`, `{m,n}` with m !== n). */
  hasVariableQuantifier: boolean;
  /** True when this group or an enclosed group contains an overlapping alternation. */
  hasOverlappingAlternation: boolean;
  lastAtomWasUnbounded: boolean;
  lastUnboundedAtom: string | null;
  unboundedWildcards: number;
}

function createFrame(branchStart: number): GroupFrame {
  return {
    branchStart,
    branches: [],
    hasVariableQuantifier: false,
    hasOverlappingAlternation: false,
    lastAtomWasUnbounded: false,
    lastUnboundedAtom: null,
    unboundedWildcards: 0,
  };
}

function assertSafePattern(pattern: string): void {
  const stack: GroupFrame[] = [createFrame(0)];
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i]!;
    const frame = stack[stack.length - 1]!;

    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === undefined) break;
      // Reject numeric and named backreferences (exponential backtracking risk).
      if ((next >= '1' && next <= '9') || next === 'k') {
        throw codedError('pattern must not contain backreferences', 'invalid_pattern', 400);
      }
      // Without the `u` flag, only \xHH and \uHHHH are hex character escapes;
      // \u{...} matches literal `u{...}` and must not skip past nested groups.
      let atomEnd = i + 2;
      if (next === 'x' && /^[0-9A-Fa-f]{2}/.test(pattern.slice(i + 2))) {
        atomEnd = i + 4;
      } else if (next === 'u' && /^[0-9A-Fa-f]{4}/.test(pattern.slice(i + 2))) {
        atomEnd = i + 6;
      }
      const atom = pattern.slice(i, atomEnd);
      i = atomEnd;
      const q = readQuantifier(pattern, i);
      if (q) {
        i = q.end;
        // Consume optional lazy/possessive marker
        if (pattern[i] === '?') i += 1;
        if (q.info.variable) {
          frame.hasVariableQuantifier = true;
        }
        if (q.info.unbounded) {
          if (frame.lastAtomWasUnbounded && frame.lastUnboundedAtom !== null && atomsOverlap(frame.lastUnboundedAtom, atom)) {
            throw codedError('pattern contains unsafe overlapping repetition', 'invalid_pattern', 400);
          }
          frame.lastAtomWasUnbounded = true;
          frame.lastUnboundedAtom = atom;
          continue;
        }
      }
      frame.lastAtomWasUnbounded = false;
      frame.lastUnboundedAtom = null;
      continue;
    }

    if (ch === '[') {
      const cls = skipCharClass(pattern, i);
      const atom = pattern.slice(i, cls.end);
      i = cls.end;
      const q = readQuantifier(pattern, i);
      if (q) {
        i = q.end;
        if (pattern[i] === '?') i += 1;
        if (q.info.variable) {
          frame.hasVariableQuantifier = true;
        }
        if (q.info.unbounded) {
          if (frame.lastAtomWasUnbounded && frame.lastUnboundedAtom !== null && atomsOverlap(frame.lastUnboundedAtom, atom)) {
            throw codedError('pattern contains unsafe overlapping repetition', 'invalid_pattern', 400);
          }
          frame.lastAtomWasUnbounded = true;
          frame.lastUnboundedAtom = atom;
          if (cls.isWildcard) {
            frame.unboundedWildcards += 1;
            if (frame.unboundedWildcards >= 3) {
              throw codedError('pattern contains too many unbounded wildcard repetitions', 'invalid_pattern', 400);
            }
          }
          continue;
        }
      }
      frame.lastAtomWasUnbounded = false;
      frame.lastUnboundedAtom = null;
      continue;
    }

    if (ch === '(') {
      let bodyStart = i + 1;
      if (pattern[bodyStart] === '?') {
        if (pattern[bodyStart + 1] === ':' || pattern[bodyStart + 1] === '=' || pattern[bodyStart + 1] === '!') {
          bodyStart += 2;
        } else if (pattern[bodyStart + 1] === '<') {
          if (pattern[bodyStart + 2] === '=' || pattern[bodyStart + 2] === '!') {
            bodyStart += 3;
          } else {
            const close = pattern.indexOf('>', bodyStart + 2);
            bodyStart = close === -1 ? pattern.length : close + 1;
          }
        }
      }
      stack.push(createFrame(bodyStart));
      i = bodyStart;
      continue;
    }

    if (ch === '|') {
      frame.branches.push(pattern.slice(frame.branchStart, i));
      frame.branchStart = i + 1;
      frame.lastAtomWasUnbounded = false;
      frame.lastUnboundedAtom = null;
      frame.unboundedWildcards = 0;
      i += 1;
      continue;
    }

    if (ch === ')') {
      if (stack.length === 1) {
        i += 1;
        continue;
      }
      const closed = stack.pop()!;
      closed.branches.push(pattern.slice(closed.branchStart, i));
      const closedHasOverlappingAlternation =
        closed.hasOverlappingAlternation
        || (closed.branches.length > 1 && hasOverlappingAlternation(closed.branches));
      const parent = stack[stack.length - 1]!;
      i += 1;
      const q = readQuantifier(pattern, i);
      if (q) {
        i = q.end;
        if (pattern[i] === '?') i += 1;
        if (q.info.repeats) {
          if (closed.hasVariableQuantifier) {
            throw codedError('pattern contains unsafe nested quantifiers', 'invalid_pattern', 400);
          }
          if (closedHasOverlappingAlternation) {
            throw codedError('pattern contains unsafe repeated alternation', 'invalid_pattern', 400);
          }
        }
        if (q.info.variable) {
          parent.hasVariableQuantifier = true;
        }
        if (q.info.unbounded) {
          const { leadingAtom, trailingAtom } = closed.unboundedWildcards > 0
            ? { leadingAtom: '.', trailingAtom: '.' }
            : groupBoundaryAtoms(closed.branches);
          if (
            parent.lastAtomWasUnbounded
            && (
              (parent.lastUnboundedAtom !== null && atomsOverlap(parent.lastUnboundedAtom, leadingAtom))
              || closed.unboundedWildcards > 0
            )
          ) {
            throw codedError('pattern contains unsafe overlapping repetition', 'invalid_pattern', 400);
          }
          parent.lastAtomWasUnbounded = true;
          parent.lastUnboundedAtom = trailingAtom;
          if (closed.unboundedWildcards > 0) {
            parent.unboundedWildcards += 1;
            if (parent.unboundedWildcards >= 3) {
              throw codedError('pattern contains too many unbounded wildcard repetitions', 'invalid_pattern', 400);
            }
          }
          continue;
        }
      }
      if (closed.hasVariableQuantifier) {
        parent.hasVariableQuantifier = true;
      }
      if (closedHasOverlappingAlternation) {
        parent.hasOverlappingAlternation = true;
      }
      if (closed.unboundedWildcards > 0 && closed.lastAtomWasUnbounded) {
        if (parent.lastAtomWasUnbounded && parent.lastUnboundedAtom !== null && atomsOverlap(parent.lastUnboundedAtom, '.')) {
          throw codedError('pattern contains unsafe overlapping repetition', 'invalid_pattern', 400);
        }
        parent.lastAtomWasUnbounded = true;
        parent.lastUnboundedAtom = '.';
        parent.unboundedWildcards += closed.unboundedWildcards;
        if (parent.unboundedWildcards >= 3) {
          throw codedError('pattern contains too many unbounded wildcard repetitions', 'invalid_pattern', 400);
        }
      } else {
        parent.lastAtomWasUnbounded = false;
        parent.lastUnboundedAtom = null;
      }
      continue;
    }

    const isWildcard = ch === '.';
    const atom = isWildcard ? '.' : escapeRegexLiteral(ch);
    i += 1;
    const q = readQuantifier(pattern, i);
    if (q) {
      i = q.end;
      if (pattern[i] === '?') i += 1;
      if (q.info.variable) {
        frame.hasVariableQuantifier = true;
      }
      if (q.info.unbounded) {
        if (frame.lastAtomWasUnbounded && frame.lastUnboundedAtom !== null && atomsOverlap(frame.lastUnboundedAtom, atom)) {
          throw codedError('pattern contains unsafe overlapping repetition', 'invalid_pattern', 400);
        }
        frame.lastAtomWasUnbounded = true;
        frame.lastUnboundedAtom = atom;
        if (isWildcard) {
          frame.unboundedWildcards += 1;
          if (frame.unboundedWildcards >= 3) {
            throw codedError('pattern contains too many unbounded wildcard repetitions', 'invalid_pattern', 400);
          }
        }
        continue;
      }
    }
    if (ch !== '^' && ch !== '$') {
      frame.lastAtomWasUnbounded = false;
      frame.lastUnboundedAtom = null;
    }
  }
}

function validatePattern(pattern?: string | null) {
  if (!pattern) return;
  if (pattern.length > MAX_TRIGGER_PATTERN_LENGTH) {
    throw codedError(
      `pattern must be at most ${MAX_TRIGGER_PATTERN_LENGTH} characters`,
      'invalid_pattern',
      400,
    );
  }
  try {
    new RegExp(pattern);
  } catch {
    throw codedError('pattern must be a valid regular expression', 'invalid_pattern', 400);
  }
  assertSafePattern(pattern);
}

function publicTrigger(row: TriggerRow) {
  return {
    id: row.id,
    channel: row.channel,
    pattern: row.pattern,
    mention: row.mention,
    action_name: row.actionName,
    enabled: row.enabled,
    last_triggered_at: row.lastTriggeredAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt?.toISOString() ?? null,
  };
}

function isActionGeneratedMessage(message: TriggerMessageInput): boolean {
  const metadata = message.metadata ?? {};
  return (
    metadata.action_generated === true ||
    metadata.relaycast_action === true ||
    metadata.source === 'action' ||
    typeof metadata.action_invocation_id === 'string' ||
    typeof metadata.trigger_id === 'string'
  );
}

function compileSafeStoredPattern(pattern: string): RegExp | null {
  if (safeTriggerRegexCache.has(pattern)) {
    return safeTriggerRegexCache.get(pattern) ?? null;
  }
  let compiled: RegExp | null = null;
  try {
    validatePattern(pattern);
    compiled = new RegExp(pattern);
  } catch {
    compiled = null;
  }
  if (safeTriggerRegexCache.size >= TRIGGER_REGEX_CACHE_LIMIT) {
    safeTriggerRegexCache.clear();
  }
  safeTriggerRegexCache.set(pattern, compiled);
  return compiled;
}

function matchesTrigger(row: TriggerRow, message: TriggerMessageInput): boolean {
  const triggerChannel = normalizeChannelName(row.channel);
  if (triggerChannel && triggerChannel !== message.channel_name) return false;
  if (row.mention && (!message.mentions || message.mentions.length === 0)) return false;
  if (row.pattern) {
    const regex = compileSafeStoredPattern(row.pattern);
    if (!regex) return false;
    try {
      if (!regex.test(message.text)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function rateLimited(row: TriggerRow, now: number): boolean {
  return !!row.lastTriggeredAt && now - row.lastTriggeredAt.getTime() < TRIGGER_RATE_LIMIT_MS;
}

export async function createTrigger(
  db: Db,
  workspaceId: string,
  data: {
    channel?: string | null;
    pattern?: string | null;
    mention?: boolean | null;
    action_name: string;
    enabled?: boolean;
  },
) {
  validatePattern(data.pattern);
  const id = `trg_${generateId()}`;
  const channel = normalizeChannelName(data.channel ?? null);
  const pattern = data.pattern ?? null;
  const mention = data.mention ?? null;
  const enabled = data.enabled ?? true;
  if (!sqlx.isNoopLock(db)) {
    requireTransactionCapability(db);
  }
  const created = await runAtomic(db, async (tx) => {
    // On PostgreSQL, serialize concurrent creates per workspace so the count
    // check and insert cannot overshoot the cap under READ COMMITTED.
    if (!sqlx.isNoopLock(tx)) {
      await sqlx.run(tx, sql`SELECT pg_advisory_xact_lock(hashtextextended(${'trg:' + workspaceId}, 0))`);
      const existing = await tx
        .select({ id: triggers.id })
        .from(triggers)
        .where(eq(triggers.workspaceId, workspaceId))
        .limit(MAX_TRIGGERS_PER_WORKSPACE);
      if (existing.length >= MAX_TRIGGERS_PER_WORKSPACE) {
        return null;
      }
      const [row] = await tx
        .insert(triggers)
        .values({
          id,
          workspaceId,
          channel,
          pattern,
          mention,
          actionName: data.action_name,
          enabled,
        })
        .returning();
      return row ?? null;
    }
    // On SQLite / D1 (including handles without interactive transactions), a
    // single conditional INSERT ... SELECT enforces the cap atomically.
    const channelSql = channel === null ? sql`NULL` : channel;
    const patternSql = pattern === null ? sql`NULL` : pattern;
    const mentionSql = mention === null ? sql`NULL` : sqlx.bool(tx, mention);
    const enabledSql = sqlx.bool(tx, enabled);
    await sqlx.run(
      tx,
      sql`INSERT INTO triggers (id, workspace_id, channel, pattern, mention, action_name, enabled)
          SELECT ${id}, ${workspaceId}, ${channelSql}, ${patternSql}, ${mentionSql}, ${data.action_name}, ${enabledSql}
          WHERE (SELECT COUNT(*) FROM triggers WHERE workspace_id = ${workspaceId}) < ${MAX_TRIGGERS_PER_WORKSPACE}`,
    );
    const [row] = await tx
      .select()
      .from(triggers)
      .where(and(eq(triggers.workspaceId, workspaceId), eq(triggers.id, id)));
    return row ?? null;
  });
  if (!created) {
    throw codedError(
      `Workspace trigger limit (${MAX_TRIGGERS_PER_WORKSPACE}) reached`,
      'trigger_limit_exceeded',
      429,
    );
  }
  return publicTrigger(created);
}

export async function listTriggers(db: Db, workspaceId: string) {
  const rows = await db.select().from(triggers).where(eq(triggers.workspaceId, workspaceId));
  return rows.map(publicTrigger);
}

export async function getTrigger(db: Db, workspaceId: string, id: string) {
  const [row] = await db.select().from(triggers).where(and(eq(triggers.workspaceId, workspaceId), eq(triggers.id, id)));
  return row ? publicTrigger(row) : null;
}

export async function updateTrigger(
  db: Db,
  workspaceId: string,
  id: string,
  data: {
    channel?: string | null;
    pattern?: string | null;
    mention?: boolean | null;
    action_name?: string;
    enabled?: boolean;
  },
) {
  validatePattern(data.pattern);
  const setClause: Record<string, unknown> = { updatedAt: new Date() };
  if ('channel' in data) setClause.channel = normalizeChannelName(data.channel ?? null);
  if ('pattern' in data) setClause.pattern = data.pattern ?? null;
  if ('mention' in data) setClause.mention = data.mention ?? null;
  if (data.action_name !== undefined) setClause.actionName = data.action_name;
  if (data.enabled !== undefined) setClause.enabled = data.enabled;

  const [updated] = await db
    .update(triggers)
    .set(setClause)
    .where(and(eq(triggers.workspaceId, workspaceId), eq(triggers.id, id)))
    .returning();
  return updated ? publicTrigger(updated) : null;
}

export async function deleteTrigger(db: Db, workspaceId: string, id: string) {
  const deleted = await db
    .delete(triggers)
    .where(and(eq(triggers.workspaceId, workspaceId), eq(triggers.id, id)))
    .returning({ id: triggers.id });
  return deleted.length > 0;
}

export async function fireMessageTriggers(args: {
  db: Db;
  nodeConnections: NodeConnectionRegistry;
  workspaceId: string;
  message: TriggerMessageInput;
}) {
  if (isActionGeneratedMessage(args.message)) return [];
  const rows = await args.db
    .select()
    .from(triggers)
    .where(and(eq(triggers.workspaceId, args.workspaceId), eq(triggers.enabled, true)));

  const now = Date.now();
  const cutoff = new Date(now - TRIGGER_RATE_LIMIT_MS);
  const invoked: string[] = [];

  for (const row of rows) {
    if (!matchesTrigger(row, args.message) || rateLimited(row, now)) continue;

    const [claimed] = await args.db
      .update(triggers)
      .set({ lastTriggeredAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(triggers.workspaceId, args.workspaceId),
        eq(triggers.id, row.id),
        eq(triggers.enabled, true),
        or(
          isNull(triggers.lastTriggeredAt),
          lt(triggers.lastTriggeredAt, cutoff),
        ),
      ))
      .returning({ id: triggers.id });

    if (!claimed) continue;

    try {
      await invokeAction(args.db, args.workspaceId, row.actionName, {
        caller_id: args.message.agent_id,
        caller_name: args.message.agent_name,
        input: {
          trigger_id: row.id,
          message: args.message,
        },
        // A trigger binds to an action name without a node, so it must reach
        // node-scoped (fleet-provider) actions too, not only agent-hosted and
        // workspace-global ones.
      }, { nodeConnections: args.nodeConnections, includeNodeScoped: true });
      invoked.push(row.id);
    } catch (err) {
      // Trigger delivery is best-effort — the message posting already succeeded
      // — but swallowing the failure silently hides a broken trigger (its
      // action is missing, has no handler, or the handling node is offline).
      // Log it with trigger/action context so a dead trigger is diagnosable.
      const error = err as Error & { code?: string };
      console.warn('[trigger] action dispatch failed', {
        triggerId: row.id,
        actionName: row.actionName,
        code: error.code ?? 'trigger_dispatch_failed',
        workspaceId: args.workspaceId,
        message: error.message,
      });
    }
  }

  return invoked;
}
