import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { getDb } from '../db/index.js';
import type { TriggerCoalesceSettings } from '../db/schema.js';
import { triggerBufferEvents, triggerBuffers, triggers } from '../db/tables.js';
import * as sqlx from '../db/sqlx.js';
import { codedError } from '../lib/httpError.js';
import { chunkValues } from '../lib/queryChunks.js';
import { requireTransactionCapability, runAtomic, runAtomicWrites, type AtomicWrite } from '../ports/database.js';
import type { NodeConnectionRegistry } from '../ports/realtime.js';
import { generateId } from './snowflake.js';
import { fetchAction, invokeAction } from './action.js';

type Db = ReturnType<typeof getDb>;
type TriggerRow = typeof triggers.$inferSelect;
type BufferRow = typeof triggerBuffers.$inferSelect;

export const MAX_TRIGGER_PATTERN_LENGTH = 256;
export const MAX_TRIGGERS_PER_WORKSPACE = 100;
const MAX_QUANTIFIER_BOUND = 100;

/**
 * Message triggers coalesce instead of rate-limiting.
 *
 * A matching message is written to a durable buffer keyed by (trigger, key).
 * An idle key fires at once; while it is inside `min_interval_ms` of its last
 * firing, later messages wait and reach the action in batches when the buffer
 * comes due. A match is given up only at the two stated limits: a full buffer
 * counts further messages instead of storing them, and a message that could
 * not be dispatched for {@link TRIGGER_BATCH_MAX_AGE_MS} is dropped with a warning. A wake (see
 * {@link TriggerWake}) or {@link sweepDueTriggerBuffers} delivers the trailing
 * batch.
 */
export const TRIGGER_COALESCE_DEFAULTS: Required<TriggerCoalesceSettings> = {
  key_by: 'thread',
  min_interval_ms: 5_000,
  debounce_ms: 0,
  max_wait_ms: 30_000,
  max_count: 25,
};
const COALESCE_KEYS = ['thread', 'channel', 'trigger', 'sender'] as const;
const COALESCE_LIMITS = {
  min_interval_ms: [1_000, 3_600_000],
  debounce_ms: [0, 600_000],
  max_wait_ms: [0, 3_600_000],
  max_count: [1, 100],
} as const;

/** Open buffers one trigger may hold; past it, each sender's further keys share one {@link TRIGGER_OVERFLOW_KEY} buffer. */
export const TRIGGER_MAX_OPEN_KEYS = 500;
export const TRIGGER_OVERFLOW_KEY = '__overflow__';
/** Messages one buffer stores; further ones are counted in `batch.overflow_count`. */
export const TRIGGER_BUFFER_MAX_EVENTS = 500;
/** Stored message text beyond this is cut and flagged `text_truncated`. */
export const TRIGGER_MESSAGE_TEXT_LIMIT = 16_000;
/** A batch whose action cannot be dispatched for this long is dropped, loudly. */
export const TRIGGER_BATCH_MAX_AGE_MS = 60 * 60_000;
const TRIGGER_FLUSH_LEASE_MS = 60_000;
const TRIGGER_RETRY_BASE_MS = 5_000;
const TRIGGER_RETRY_MAX_MS = 60_000;
const TRIGGER_IDLE_BUFFER_TTL_MS = 60 * 60_000;

/** Asks the host to run {@link sweepDueTriggerBuffers} at about `dueAtMs`. */
export interface TriggerWake {
  schedule(workspaceId: string, dueAtMs: number): void | Promise<void>;
}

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
  /** Root message of the thread this message replies in, if any. */
  thread_id?: string | null;
  /** Set when the stored text was cut at {@link TRIGGER_MESSAGE_TEXT_LIMIT}. */
  text_truncated?: true;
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

function normalizeCoalesce(input: unknown): TriggerCoalesceSettings | null {
  if (input === null || input === undefined) return null;
  const invalid = (message: string) => codedError(message, 'invalid_coalesce', 400);
  if (typeof input !== 'object' || Array.isArray(input)) throw invalid('coalesce must be an object');
  const raw = input as Record<string, unknown>;
  const out: TriggerCoalesceSettings = {};
  for (const [field, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (field === 'key_by') {
      if (!COALESCE_KEYS.some((key) => key === value)) throw invalid(`coalesce.key_by must be one of ${COALESCE_KEYS.join(', ')}`);
      out.key_by = value as TriggerCoalesceSettings['key_by'];
      continue;
    }
    const limits = COALESCE_LIMITS[field as keyof typeof COALESCE_LIMITS];
    if (!limits) throw invalid(`coalesce.${field} is not a known setting`);
    if (typeof value !== 'number' || !Number.isInteger(value) || value < limits[0] || value > limits[1]) {
      throw invalid(`coalesce.${field} must be an integer from ${limits[0]} to ${limits[1]}`);
    }
    out[field as keyof typeof COALESCE_LIMITS] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function coalesceSettings(row: Pick<TriggerRow, 'coalesce'>): Required<TriggerCoalesceSettings> {
  return { ...TRIGGER_COALESCE_DEFAULTS, ...(row.coalesce ?? {}) };
}

/**
 * The buffer key for `message`. Every key ends in the sender: a batch is
 * invoked as one caller, and the action's access checks (`availableTo`, the
 * messaging policy) run against that caller, so a batch never mixes senders.
 */
function coalesceKey(keyBy: TriggerCoalesceSettings['key_by'], message: TriggerMessageInput): string {
  const sender = `agent:${message.agent_id}`;
  if (keyBy === 'sender') return sender;
  if (keyBy === 'trigger') return `*|${sender}`;
  if (keyBy === 'channel') return `${message.channel_id}|${sender}`;
  return `${message.channel_id}:${message.thread_id ?? ''}|${sender}`;
}

function publicTrigger(row: TriggerRow) {
  return {
    id: row.id,
    channel: row.channel,
    pattern: row.pattern,
    mention: row.mention,
    action_name: row.actionName,
    enabled: row.enabled,
    coalesce: row.coalesce ?? null,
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

export async function createTrigger(
  db: Db,
  workspaceId: string,
  data: {
    channel?: string | null;
    pattern?: string | null;
    mention?: boolean | null;
    action_name: string;
    enabled?: boolean;
    coalesce?: TriggerCoalesceSettings | null;
  },
) {
  validatePattern(data.pattern);
  const id = `trg_${generateId()}`;
  const channel = normalizeChannelName(data.channel ?? null);
  const pattern = data.pattern ?? null;
  const mention = data.mention ?? null;
  const enabled = data.enabled ?? true;
  const coalesce = normalizeCoalesce(data.coalesce);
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
          coalesce,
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
    const coalesceSql = coalesce === null ? sql`NULL` : JSON.stringify(coalesce);
    await sqlx.run(
      tx,
      sql`INSERT INTO triggers (id, workspace_id, channel, pattern, mention, action_name, enabled, coalesce)
          SELECT ${id}, ${workspaceId}, ${channelSql}, ${patternSql}, ${mentionSql}, ${data.action_name}, ${enabledSql}, ${coalesceSql}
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
    coalesce?: TriggerCoalesceSettings | null;
  },
) {
  validatePattern(data.pattern);
  const coalesce = 'coalesce' in data ? normalizeCoalesce(data.coalesce) : undefined;
  const setClause: Record<string, unknown> = { updatedAt: new Date() };
  if ('channel' in data) setClause.channel = normalizeChannelName(data.channel ?? null);
  if ('pattern' in data) setClause.pattern = data.pattern ?? null;
  if ('mention' in data) setClause.mention = data.mention ?? null;
  if (data.action_name !== undefined) setClause.actionName = data.action_name;
  if (data.enabled !== undefined) setClause.enabled = data.enabled;
  if (coalesce !== undefined) setClause.coalesce = coalesce;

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

export interface TriggerBatchInfo {
  key: string;
  count: number;
  first_message_id: string;
  last_message_id: string;
  first_at: string;
  last_at: string;
  /** Matching messages that were counted but not stored (buffer was full). */
  overflow_count: number;
}

/** The `input` a trigger hands its action. `message` is the newest of `messages`. */
export interface TriggerActionInput {
  trigger_id: string;
  message: TriggerMessageInput;
  messages: TriggerMessageInput[];
  batch: TriggerBatchInfo;
}

export interface TriggerFlushDeps {
  nodeConnections: NodeConnectionRegistry;
  triggerWake?: TriggerWake;
}

type FlushOutcome = 'fired' | 'failed' | 'skipped';

function storedMessage(message: TriggerMessageInput): TriggerMessageInput {
  if (message.text.length <= TRIGGER_MESSAGE_TEXT_LIMIT) return message;
  return { ...message, text: message.text.slice(0, TRIGGER_MESSAGE_TEXT_LIMIT), text_truncated: true };
}

const unstampedEventsOf = (bufferId: string) => and(
  eq(triggerBufferEvents.bufferId, bufferId),
  isNull(triggerBufferEvents.batchSeq),
);

/** `MIN(created_at)` of the buffer row's events that are in no batch yet. */
function firstUnstampedAt() {
  return sql<number | null>`(SELECT MIN(${triggerBufferEvents.createdAt}) FROM ${triggerBufferEvents}
    WHERE ${triggerBufferEvents.bufferId} = ${triggerBuffers.id} AND ${triggerBufferEvents.batchSeq} IS NULL)`;
}

function lastUnstampedAt() {
  return sql<number | null>`(SELECT MAX(${triggerBufferEvents.createdAt}) FROM ${triggerBufferEvents}
    WHERE ${triggerBufferEvents.bufferId} = ${triggerBuffers.id} AND ${triggerBufferEvents.batchSeq} IS NULL)`;
}

async function countEvents(db: Db, where: ReturnType<typeof and>): Promise<number> {
  const [row] = await db.select({ n: sql<number>`COUNT(*)` }).from(triggerBufferEvents).where(where);
  return Number(row?.n ?? 0);
}

async function scheduleWake(wake: TriggerWake | undefined, workspaceId: string, dueAtMs: number): Promise<void> {
  if (!wake) return;
  try {
    await wake.schedule(workspaceId, dueAtMs);
  } catch (err) {
    // The sweep delivers the batch anyway; a lost wake only delays it.
    console.warn('[trigger] wake schedule failed', { workspaceId, message: (err as Error).message });
  }
}

/** The buffer for (trigger, key), created if absent; past the open-key cap, the sender's overflow buffer. */
async function ensureBuffer(db: Db, row: TriggerRow, key: string, overflowKey: string, now: number): Promise<BufferRow> {
  const find = async (coalesceKeyValue: string) => {
    const [found] = await db
      .select()
      .from(triggerBuffers)
      .where(and(eq(triggerBuffers.triggerId, row.id), eq(triggerBuffers.coalesceKey, coalesceKeyValue)));
    return found;
  };
  let target = key;
  let existing = await find(target);
  if (!existing) {
    const [open] = await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(triggerBuffers)
      .where(and(eq(triggerBuffers.triggerId, row.id), isNotNull(triggerBuffers.firstPendingAt)));
    if (Number(open?.n ?? 0) >= TRIGGER_MAX_OPEN_KEYS) {
      target = overflowKey;
      existing = await find(target);
    }
  }
  if (existing) return existing;
  await db
    .insert(triggerBuffers)
    .values({
      id: `tbuf_${generateId()}`,
      workspaceId: row.workspaceId,
      triggerId: row.id,
      coalesceKey: target,
      createdAt: now,
    })
    .onConflictDoNothing();
  const created = await find(target);
  if (!created) throw new Error('trigger buffer could not be created');
  return created;
}

/**
 * Durably record `message` in the trigger's buffer and set when the buffer is
 * due. Returns the buffer id; the caller decides whether to flush now.
 */
async function bufferMessage(db: Db, row: TriggerRow, message: TriggerMessageInput, now: number): Promise<string> {
  const settings = coalesceSettings(row);
  const buffer = await ensureBuffer(
    db, row, coalesceKey(settings.key_by, message), `${TRIGGER_OVERFLOW_KEY}|agent:${message.agent_id}`, now,
  );
  const dueAt = sqlx.greatest<number>(
    db,
    sql`COALESCE(${triggerBuffers.lastFiredAt}, 0) + ${settings.min_interval_ms}`,
    sqlx.least(
      db,
      sql`${now + settings.debounce_ms}`,
      sql`COALESCE(${triggerBuffers.firstPendingAt}, ${now}) + ${settings.max_wait_ms}`,
    ),
  );

  if (await countEvents(db, eq(triggerBufferEvents.bufferId, buffer.id)) >= TRIGGER_BUFFER_MAX_EVENTS) {
    // Full: count the message instead of storing it. The next batch reports
    // the count, so the consumer knows to page channel history.
    await db
      .update(triggerBuffers)
      .set({
        overflowCount: sql`${triggerBuffers.overflowCount} + 1`,
        flushAt: sql`COALESCE(${triggerBuffers.flushAt}, ${now})`,
      })
      .where(eq(triggerBuffers.id, buffer.id));
    console.warn('[trigger] buffer full, message counted as overflow', {
      triggerId: row.id,
      workspaceId: row.workspaceId,
      messageId: message.id,
    });
    return buffer.id;
  }

  await runAtomicWrites(db, (tx) => [
    tx
      .insert(triggerBufferEvents)
      .values({
        id: `tevt_${generateId()}`,
        workspaceId: row.workspaceId,
        bufferId: buffer.id,
        triggerId: row.id,
        messageId: message.id,
        payload: storedMessage(message) as unknown as Record<string, unknown>,
        createdAt: now,
      })
      // The same message reaching the same trigger twice is buffered once.
      .onConflictDoNothing(),
    tx
      .update(triggerBuffers)
      .set({
        firstPendingAt: sql`COALESCE(${triggerBuffers.firstPendingAt}, ${now})`,
        // A buffer backing off after a failed dispatch keeps its retry time:
        // new messages must not turn the backoff into a retry per message.
        flushAt: sql`CASE WHEN ${triggerBuffers.attempts} > 0 AND ${triggerBuffers.flushAt} IS NOT NULL
          THEN ${triggerBuffers.flushAt} ELSE ${dueAt} END`,
      })
      .where(eq(triggerBuffers.id, buffer.id)),
  ]);

  if (await countEvents(db, unstampedEventsOf(buffer.id)) >= settings.max_count) {
    await db
      .update(triggerBuffers)
      .set({ flushAt: sqlx.least(db, sql`COALESCE(${triggerBuffers.flushAt}, ${now})`, sql`${now}`) })
      .where(and(eq(triggerBuffers.id, buffer.id), eq(triggerBuffers.attempts, 0)));
  }
  return buffer.id;
}

function batchInput(triggerId: string, key: string, messages: TriggerMessageInput[], overflowCount: number): TriggerActionInput {
  const first = messages[0];
  const last = messages[messages.length - 1];
  return {
    trigger_id: triggerId,
    message: last,
    messages,
    batch: {
      key,
      count: messages.length,
      first_message_id: first.id,
      last_message_id: last.id,
      first_at: first.created_at,
      last_at: last.created_at,
      overflow_count: overflowCount,
    },
  };
}

/**
 * True while the flusher that set `lease` still owns the buffer. Every write a
 * flush makes carries it, in the same atomic group, so a flusher that stalled
 * past its lease cannot undo the work of the one that took over.
 */
function leaseHeld(bufferId: string, lease: number) {
  return sql`EXISTS (SELECT 1 FROM ${triggerBuffers}
    WHERE ${triggerBuffers.id} = ${bufferId} AND ${triggerBuffers.leaseUntil} = ${lease})`;
}

/** Empty a buffer whose trigger no longer fires. */
async function discardBuffer(db: Db, bufferId: string, lease: number): Promise<void> {
  await runAtomicWrites(db, (tx) => [
    tx.delete(triggerBufferEvents).where(and(eq(triggerBufferEvents.bufferId, bufferId), leaseHeld(bufferId, lease))),
    tx
      .update(triggerBuffers)
      .set({
        firstPendingAt: null,
        flushAt: null,
        batchSeq: null,
        overflowCount: 0,
        batchOverflowCount: 0,
        attempts: 0,
        leaseUntil: null,
      })
      .where(and(eq(triggerBuffers.id, bufferId), eq(triggerBuffers.leaseUntil, lease))),
  ]);
}

/**
 * Deliver one due buffer as a batch. Claims the buffer with a lease, stamps
 * the batch's events with a sequence number, and invokes the action under an
 * idempotency key derived from that number: a flusher that dies after the
 * invoke leaves the stamp behind, and whoever takes the expired lease replays
 * the same invocation instead of creating a second one.
 */
async function flushBuffer(db: Db, deps: TriggerFlushDeps, bufferId: string, now: number): Promise<FlushOutcome> {
  const lease = now + TRIGGER_FLUSH_LEASE_MS;
  const owned = and(eq(triggerBuffers.id, bufferId), eq(triggerBuffers.leaseUntil, lease));
  const [claimed] = await db
    .update(triggerBuffers)
    .set({ leaseUntil: lease })
    .where(and(
      eq(triggerBuffers.id, bufferId),
      lte(triggerBuffers.flushAt, now),
      or(isNull(triggerBuffers.leaseUntil), lt(triggerBuffers.leaseUntil, now)),
    ))
    .returning();
  if (!claimed) return 'skipped';

  const [row] = await db.select().from(triggers).where(eq(triggers.id, claimed.triggerId));
  if (!row || !row.enabled) {
    await discardBuffer(db, bufferId, lease);
    return 'skipped';
  }
  const settings = coalesceSettings(row);

  let seq = claimed.batchSeq;
  let events = seq === null ? [] : await db
    .select()
    .from(triggerBufferEvents)
    .where(and(eq(triggerBufferEvents.bufferId, bufferId), eq(triggerBufferEvents.batchSeq, seq)))
    .orderBy(asc(triggerBufferEvents.createdAt), asc(triggerBufferEvents.id));
  let overflowCount = claimed.batchOverflowCount;

  if (events.length === 0) {
    events = await db
      .select()
      .from(triggerBufferEvents)
      .where(unstampedEventsOf(bufferId))
      .orderBy(asc(triggerBufferEvents.createdAt), asc(triggerBufferEvents.id))
      .limit(settings.max_count);
    if (events.length === 0) {
      // Nothing waiting (a duplicate message re-armed an empty buffer).
      await db
        .update(triggerBuffers)
        .set({ leaseUntil: null, batchSeq: null, firstPendingAt: firstUnstampedAt(), flushAt: sql`CASE WHEN ${firstUnstampedAt()} IS NULL THEN NULL ELSE ${now} END` })
        .where(owned);
      return 'skipped';
    }
    seq = claimed.flushSeq + 1;
    const stamp = seq;
    const eventIdChunks = chunkValues(events.map((event) => event.id));
    await runAtomicWrites(db, (tx) => [
      ...eventIdChunks.map((ids): AtomicWrite => tx
        .update(triggerBufferEvents)
        .set({ batchSeq: stamp })
        .where(and(inArray(triggerBufferEvents.id, ids), leaseHeld(bufferId, lease)))),
      tx
        .update(triggerBuffers)
        .set({
          batchSeq: stamp,
          flushSeq: stamp,
          batchOverflowCount: sql`${triggerBuffers.overflowCount}`,
          overflowCount: 0,
        })
        .where(owned),
    ]);
    const [stamped] = await db
      .select({ batchOverflowCount: triggerBuffers.batchOverflowCount })
      .from(triggerBuffers)
      .where(owned);
    // Another flusher took the buffer over while this one was stamping.
    if (!stamped) return 'skipped';
    overflowCount = stamped.batchOverflowCount;
  }
  const batchSeq = seq as number;
  const messages = events.map((event) => event.payload as unknown as TriggerMessageInput);
  const newest = messages[messages.length - 1];

  try {
    // Task actions need a caller-chosen Idempotency-Key; the engine's own batch
    // key does not make a trigger eligible to start one. Judge the action the
    // invoke would resolve, not every action that shares its name.
    const resolved = await fetchAction(db, row.workspaceId, row.actionName, true);
    if (resolved?.executionMode === 'task') {
      throw codedError('Task actions require a node handler and Idempotency-Key', 'task_idempotency_required', 400);
    }

    await invokeAction(db, row.workspaceId, row.actionName, {
      caller_id: newest.agent_id,
      caller_name: newest.agent_name,
      input: batchInput(row.id, claimed.coalesceKey, messages, overflowCount) as unknown as Record<string, unknown>,
      // A trigger binds to an action name without a node, so it must reach
      // node-scoped (fleet-provider) actions too, not only agent-hosted and
      // workspace-global ones.
    }, {
      nodeConnections: deps.nodeConnections,
      includeNodeScoped: true,
      idempotencyKey: `trigger:${bufferId}:${batchSeq}`,
    });
  } catch (err) {
    // The message posting already succeeded, so the batch stays buffered and
    // is retried. Log with trigger/action context so a dead trigger (missing
    // action, no handler, offline node) is diagnosable.
    const error = err as Error & { code?: string };
    console.warn('[trigger] action dispatch failed', {
      triggerId: row.id,
      actionName: row.actionName,
      code: error.code ?? 'trigger_dispatch_failed',
      workspaceId: row.workspaceId,
      message: error.message,
    });
    // Only messages that have waited the full age are given up on; younger
    // ones, in this batch or behind it, keep their own retry window.
    const expiredAt = now - TRIGGER_BATCH_MAX_AGE_MS;
    const expired = and(eq(triggerBufferEvents.bufferId, bufferId), lte(triggerBufferEvents.createdAt, expiredAt));
    const dropped = await db
      .select({ messageId: triggerBufferEvents.messageId })
      .from(triggerBufferEvents)
      .where(expired)
      .orderBy(asc(triggerBufferEvents.createdAt), asc(triggerBufferEvents.id));
    if (dropped.length > 0) {
      console.warn('[trigger] batch dropped', {
        triggerId: row.id,
        actionName: row.actionName,
        code: 'trigger_batch_expired',
        workspaceId: row.workspaceId,
        dropped: dropped.length,
        first_message_id: dropped[0].messageId,
        last_message_id: dropped[dropped.length - 1].messageId,
      });
    }
    const retryAt = now + Math.min(TRIGGER_RETRY_BASE_MS * 2 ** claimed.attempts, TRIGGER_RETRY_MAX_MS);
    // The retry is a new batch with a new key: a thrown invoke may or may not
    // have reached the handler, and replaying the old key could only return
    // the failed claim. Delivery is therefore at least once; the batch carries
    // message ids for a handler that must dedupe. The batch's events (and its
    // overflow count) go back to the buffer.
    await runAtomicWrites(db, (tx) => [
      tx.delete(triggerBufferEvents).where(and(expired, leaseHeld(bufferId, lease))),
      tx
        .update(triggerBufferEvents)
        .set({ batchSeq: null })
        .where(and(
          eq(triggerBufferEvents.bufferId, bufferId),
          eq(triggerBufferEvents.batchSeq, batchSeq),
          leaseHeld(bufferId, lease),
        )),
      tx
        .update(triggerBuffers)
        .set({
          batchSeq: null,
          overflowCount: sql`CASE WHEN ${firstUnstampedAt()} IS NULL THEN 0
            ELSE ${triggerBuffers.overflowCount} + ${triggerBuffers.batchOverflowCount} END`,
          batchOverflowCount: 0,
          attempts: sql`CASE WHEN ${firstUnstampedAt()} IS NULL THEN 0 ELSE ${triggerBuffers.attempts} + 1 END`,
          leaseUntil: null,
          firstPendingAt: firstUnstampedAt(),
          flushAt: sql`CASE WHEN ${firstUnstampedAt()} IS NULL THEN NULL ELSE ${retryAt} END`,
        })
        .where(owned),
    ]);
    await scheduleWake(deps.triggerWake, row.workspaceId, retryAt);
    return 'failed';
  }

  const nextDue = sqlx.greatest<number>(
    db,
    sql`${now + settings.min_interval_ms}`,
    sqlx.least(
      db,
      sql`${lastUnstampedAt()} + ${settings.debounce_ms}`,
      sql`${firstUnstampedAt()} + ${settings.max_wait_ms}`,
    ),
  );
  await runAtomicWrites(db, (tx) => [
    tx
      .delete(triggerBufferEvents)
      .where(and(
        eq(triggerBufferEvents.bufferId, bufferId),
        eq(triggerBufferEvents.batchSeq, batchSeq),
        leaseHeld(bufferId, lease),
      )),
    // Before the buffer update, which releases the lease this write checks.
    tx
      .update(triggers)
      .set({ lastTriggeredAt: new Date(now), updatedAt: new Date(now) })
      .where(and(eq(triggers.id, row.id), leaseHeld(bufferId, lease))),
    tx
      .update(triggerBuffers)
      .set({
        lastFiredAt: now,
        batchSeq: null,
        batchOverflowCount: 0,
        attempts: 0,
        leaseUntil: null,
        firstPendingAt: firstUnstampedAt(),
        flushAt: sql`CASE WHEN ${firstUnstampedAt()} IS NULL THEN NULL ELSE ${nextDue} END`,
      })
      .where(owned),
  ]);
  return 'fired';
}

/**
 * Buffer `message` for every enabled trigger it matches and deliver whatever
 * is due now. Returns the ids of the triggers whose action was invoked in
 * this call; a trigger that matched inside its window is delivered later, by
 * the wake or the sweep, and is not in the list.
 */
export async function fireMessageTriggers(args: {
  db: Db;
  nodeConnections: NodeConnectionRegistry;
  workspaceId: string;
  message: TriggerMessageInput;
  triggerWake?: TriggerWake;
  /** Clock override for tests. */
  now?: number;
}) {
  if (isActionGeneratedMessage(args.message)) return [];
  const rows = await args.db
    .select()
    .from(triggers)
    .where(and(eq(triggers.workspaceId, args.workspaceId), eq(triggers.enabled, true)));

  const now = args.now ?? Date.now();
  const deps: TriggerFlushDeps = { nodeConnections: args.nodeConnections, triggerWake: args.triggerWake };
  const invoked: string[] = [];

  for (const row of rows) {
    if (!matchesTrigger(row, args.message)) continue;
    let bufferId: string;
    try {
      bufferId = await bufferMessage(args.db, row, args.message, now);
    } catch {
      // An idle buffer can be collected between the lookup and the insert.
      bufferId = await bufferMessage(args.db, row, args.message, now);
    }
    if (await flushBuffer(args.db, deps, bufferId, now) === 'fired') invoked.push(row.id);

    const [buffer] = await args.db
      .select({ flushAt: triggerBuffers.flushAt })
      .from(triggerBuffers)
      .where(eq(triggerBuffers.id, bufferId));
    if (buffer?.flushAt != null) await scheduleWake(args.triggerWake, args.workspaceId, buffer.flushAt);
  }

  return invoked;
}

export interface SweepTriggerBuffersOptions {
  /** Restrict the pass to one workspace. */
  workspaceId?: string;
  /** Buffers flushed per pass, most overdue first. Default 50. */
  limit?: number;
  /** Clock override for tests. */
  now?: number;
}

export interface SweepTriggerBuffersReport {
  fired: number;
  failed: number;
  /** Earliest time a buffer is next due (epoch ms), or null when none waits. */
  nextDueAt: number | null;
}

/**
 * Deliver every buffer that is due. This is what fires the trailing batch
 * after a burst, retries a batch whose dispatch failed, and takes over from a
 * flusher that died mid-batch. Safe to run concurrently and from any instance:
 * each buffer is claimed by a conditional update.
 */
export async function sweepDueTriggerBuffers(
  db: Db,
  deps: TriggerFlushDeps,
  options: SweepTriggerBuffersOptions = {},
): Promise<SweepTriggerBuffersReport> {
  const now = options.now ?? Date.now();
  const inScope = options.workspaceId ? eq(triggerBuffers.workspaceId, options.workspaceId) : undefined;

  // A flush that finished while a message was being buffered can leave that
  // message waiting with no due time; give it one.
  await db
    .update(triggerBuffers)
    .set({ firstPendingAt: firstUnstampedAt(), flushAt: now })
    .where(and(
      inScope,
      isNull(triggerBuffers.flushAt),
      isNull(triggerBuffers.batchSeq),
      sql`${firstUnstampedAt()} IS NOT NULL`,
    ));

  const due = await db
    .select({ id: triggerBuffers.id })
    .from(triggerBuffers)
    .where(and(
      inScope,
      lte(triggerBuffers.flushAt, now),
      or(isNull(triggerBuffers.leaseUntil), lt(triggerBuffers.leaseUntil, now)),
    ))
    .orderBy(asc(triggerBuffers.flushAt))
    .limit(options.limit ?? 50);

  let fired = 0;
  let failed = 0;
  for (const buffer of due) {
    const outcome = await flushBuffer(db, deps, buffer.id, now);
    if (outcome === 'fired') fired += 1;
    if (outcome === 'failed') failed += 1;
  }

  // Idle buffers only remember when their key last fired; forget old ones.
  const idleBefore = now - TRIGGER_IDLE_BUFFER_TTL_MS;
  await db
    .delete(triggerBuffers)
    .where(and(
      inScope,
      isNull(triggerBuffers.flushAt),
      isNull(triggerBuffers.firstPendingAt),
      isNull(triggerBuffers.batchSeq),
      lt(sql`COALESCE(${triggerBuffers.lastFiredAt}, ${triggerBuffers.createdAt})`, idleBefore),
      sql`NOT EXISTS (SELECT 1 FROM ${triggerBufferEvents} WHERE ${triggerBufferEvents.bufferId} = ${triggerBuffers.id})`,
    ));

  return { fired, failed, nextDueAt: await nextTriggerFlushAt(db, options.workspaceId) };
}

/** Earliest `flush_at` (epoch ms) of any waiting buffer, or null. */
export async function nextTriggerFlushAt(db: Db, workspaceId?: string): Promise<number | null> {
  const [row] = await db
    .select({ due: sql<number | null>`MIN(${triggerBuffers.flushAt})` })
    .from(triggerBuffers)
    .where(workspaceId ? eq(triggerBuffers.workspaceId, workspaceId) : undefined);
  return row?.due === null || row?.due === undefined ? null : Number(row.due);
}
