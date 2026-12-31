import { z } from 'zod';
import { eventMatchesRelayfileGlob } from './pathGlob.js';

const MAX_SKEW_MS = 5 * 60 * 1000;
const MAX_RELAYFILE_BODY_BYTES = 1024 * 1024;
const SECRET_LABEL = 'relayfile-inbound:v1';
/** Default cap on the provider record stored in relayfile message metadata. */
export const DEFAULT_RELAYFILE_RECORD_METADATA_MAX_BYTES = 8 * 1024;

export const createTargetSchema = z.object({
  channel: z.string().min(1),
  provider: z.string().min(1),
  path_glob: z.string().trim().min(1),
});

const providerRecordEnvelopeSchema = z.object({
  provider: z.string(), objectType: z.string(), objectId: z.string(),
  deleted: z.boolean(), connectionId: z.string(),
  payload: z.record(z.string(), z.unknown()),
});

const relayfileSnapshotSchema = z.object({
  path: z.string().optional(),
  contentType: z.string().optional(),
  encoding: z.string().optional(),
  content: z.string().optional(),
  truncated: z.boolean().optional(),
}).passthrough();

const relayfileEventSchema = z.object({
  eventId: z.string().optional(),
  type: z.string().optional(),
  path: z.string().optional(),
  revision: z.string().optional(),
  origin: z.string().optional(),
  provider: z.string().optional(),
  providerEventType: z.string().optional(),
  resourceRef: z.string().optional(),
  correlationId: z.string().optional(),
  timestamp: z.string().optional(),
  contentHash: z.string().optional(),
  snapshot: relayfileSnapshotSchema.optional(),
}).passthrough();

type RelayfileEvent = z.infer<typeof relayfileEventSchema>;

interface RelayfileSnapshot {
  path?: string;
  contentType?: string;
  encoding?: string;
  content?: string;
  truncated?: boolean;
}

interface RelayfileEventPublic {
  eventId?: string;
  type?: string;
  path?: string;
  revision?: string;
  origin?: string;
  provider?: string;
  providerEventType?: string;
  resourceRef?: string;
  correlationId?: string;
  timestamp?: string;
  contentHash?: string;
  snapshot?: RelayfileSnapshot;
}

export function relayfileTarget(rawProvider: string, rawGlob: string) {
  const provider = normalizeProvider(rawProvider);
  const pathGlob = normalizePathGlob(rawGlob);
  const githubPrIdentityAuthorized = provider === 'github' && /^\/github\/repos\/([^/*]+)\/([^/*]+)\/pulls\/[1-9]\d*\/\*\*$/.test(pathGlob);
  return { provider, pathGlob, githubPrIdentityAuthorized };
}

type RelayfileDelivery =
  | { outcome: 'too_large' }
  | { outcome: 'unauthorized'; reason: string }
  | { outcome: 'malformed' }
  | { outcome: 'skipped'; reason: 'missing_event_id' | 'missing_event_fields' | 'provider_mismatch' |
      'path_mismatch' | 'agent_write' | 'ignored_event_type' }
  | { outcome: 'accepted'; event: RelayfileEvent; deliveryEventId: string; fingerprint: string };

/** Authenticate the exact bounded bytes before decoding, parsing or matching an event. */
export async function readRelayfileDelivery(
  request: Request,
  master: string,
  target: { workspaceId: string; channelId: string; provider: string; pathGlob: string; githubPrIdentityAuthorized: boolean },
): Promise<RelayfileDelivery> {
  const { provider, pathGlob, githubPrIdentityAuthorized } = target;
  const rawBodyResult = await readRequestBodyWithLimit(request, MAX_RELAYFILE_BODY_BYTES);
  if (!rawBodyResult.ok) {
    return { outcome: 'too_large' };
  }
  const rawBody = rawBodyResult.body;
  const secret = await deriveRelayfileInboundSecret(master, target);
  const verified = await verifyRelayfileSignature(request.headers, rawBody, secret, Date.now());
  if (!verified.ok) {
    return { outcome: 'unauthorized', reason: verified.reason };
  }

  let parsedEvent: unknown;
  try {
    parsedEvent = JSON.parse(new TextDecoder().decode(rawBody)) as unknown;
  } catch {
    return { outcome: 'malformed' };
  }
  const eventResult = relayfileEventSchema.safeParse(parsedEvent);
  if (!eventResult.success) {
    return { outcome: 'malformed' };
  }
  const event = eventResult.data;
  const deliveryEventId = request.headers.get('X-Relay-Event-Id')?.trim() || event.eventId;

  // Without a stable dedupe key we cannot make delivery idempotent, so a
  // relayfile-cloud retry/redelivery would inject the message twice. Skip
  // cleanly (2xx) rather than inject un-deduplicated. relayfile-cloud always
  // sends X-Relay-Event-Id, so this only trips on malformed deliveries.
  if (!deliveryEventId) {
    return { outcome: 'skipped', reason: 'missing_event_id' };
  }

  if (!event.path || !event.type) {
    return { outcome: 'skipped', reason: 'missing_event_fields' };
  }
  if (event.provider && normalizeProvider(event.provider) !== provider) {
    return { outcome: 'skipped', reason: 'provider_mismatch' };
  }
  if (!eventMatchesSubscription(event, pathGlob, githubPrIdentityAuthorized, provider)) {
    return { outcome: 'skipped', reason: 'path_mismatch' };
  }
  if (event.origin === 'agent_write') {
    return { outcome: 'skipped', reason: 'agent_write' };
  }
  if (event.type !== 'file.created' && event.type !== 'file.updated' && event.type !== 'file.deleted') {
    return { outcome: 'skipped', reason: 'ignored_event_type' };
  }

  return {
    outcome: 'accepted', event, deliveryEventId,
    fingerprint: JSON.stringify({ path: event.path, revision: event.revision, contentHash: event.contentHash, providerEventType: event.providerEventType, resourceRef: event.resourceRef }),
  };
}

export function relayfileMessage(
  delivery: Extract<RelayfileDelivery, { outcome: 'accepted' }>,
  provider: string,
  message: NonNullable<ReturnType<typeof formatRelayfileEventMessage>>,
  recordLimit: number,
) {
  const { event, deliveryEventId } = delivery;
  return {
    text: message.text,
    source: `relayfile:${provider}`,
    author: message.author,
    webhookId: `relayfile:${provider}`,
    webhookName: `Relayfile ${provider}`,
    payload: {
      relayfile: {
        workspaceId: eventWorkspaceId(event),
        path: event.path,
        revision: event.revision,
        eventId: deliveryEventId,
        provider,
        ...(event.providerEventType ? { provider_event_type: event.providerEventType } : {}),
        ...(event.resourceRef ? { resource_ref: event.resourceRef } : {}),
        contentHash: event.contentHash,
      },
      provider,
      path: event.path,
      event: event.type,
      ...(event.providerEventType ? { provider_event_type: event.providerEventType } : {}),
      ...(event.resourceRef ? { resource_ref: event.resourceRef } : {}),
      ...boundRelayfileRecord(message.record, recordLimit),
    },
  };
}

/**
 * Derive a target-specific HMAC secret binding workspace, channel, provider and glob.
 * Authorized PR targets use a versioned JSON tuple so field boundaries and the
 * semantic opt-in cannot collide with legacy literal-target labels.
 */
export async function deriveRelayfileInboundSecret(
  master: string,
  input: { workspaceId: string; channelId: string; provider: string; pathGlob: string; githubPrIdentityAuthorized?: boolean },
): Promise<string> {
  // New targets use a disjoint, structured domain. Appending a marker to the
  // legacy glob would collide with a literal glob ending in that same marker.
  const label = input.githubPrIdentityAuthorized
    ? JSON.stringify([`${SECRET_LABEL}:github-pr-identity-v1`, input.workspaceId, input.channelId, normalizeProvider(input.provider), normalizePathGlob(input.pathGlob)])
    : `${SECRET_LABEL}:${input.workspaceId}:${input.channelId}:${normalizeProvider(input.provider)}:${normalizePathGlob(input.pathGlob)}`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(master), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signed = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(label));
  return bytesToHex(new Uint8Array(signed));
}

export async function verifyRelayfileSignature(
  headers: Headers,
  body: ArrayBuffer,
  secret: string,
  nowMs = Date.now(),
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const timestamp = headers.get('X-Relay-Timestamp')?.trim() ?? '';
  const signature = headers.get('X-Relay-Signature')?.trim().toLowerCase() ?? '';
  if (!timestamp || !signature) return { ok: false, reason: 'missing_headers' };
  const timestampMs = parseRelayTimestamp(timestamp);
  if (!Number.isFinite(timestampMs)) return { ok: false, reason: 'invalid_timestamp' };
  if (Math.abs(nowMs - timestampMs) > MAX_SKEW_MS) return { ok: false, reason: 'timestamp_skew' };

  const providedHex = signature.startsWith('sha256=') ? signature.slice('sha256='.length) : signature;
  const provided = hexToBytes(providedHex);
  if (!provided) return { ok: false, reason: 'invalid_signature_encoding' };
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const prefix = new TextEncoder().encode(`${timestamp}.`);
  const data = new Uint8Array(prefix.length + body.byteLength);
  data.set(prefix);
  data.set(new Uint8Array(body), prefix.length);
  const signed = await crypto.subtle.sign('HMAC', key, data);
  if (!constantTimeEqual(provided, new Uint8Array(signed))) return { ok: false, reason: 'signature_mismatch' };
  return { ok: true };
}

/** Render authenticated event semantics and optional record content without reconstructing deleted snapshots. */
export function formatRelayfileEventMessage(event: RelayfileEventPublic, provider: string): { text: string; author: string; record: unknown } | null {
  const stored = parseSnapshotRecord(event.snapshot);
  const envelope = providerRecordEnvelopeSchema.safeParse(stored);
  // Cloud's sync writer stores canonical records in a provider envelope.
  // Unwrap only that complete shape; an ordinary record's payload property
  // is data. Authenticated event semantics still come exclusively from event.
  const record = envelope.success && envelope.data.provider === provider ? envelope.data.payload : stored;
  const author = recordAuthor(record) ?? provider;
  const title = recordTitle(record);
  const body = recordBody(record);
  const providerLabel = provider.charAt(0).toUpperCase() + provider.slice(1);
  const eventLabel = event.providerEventType || (event.type === 'file.deleted' ? 'file.deleted' : 'update');
  const lines = [`${providerLabel} ${eventLabel}`];
  if (event.type === 'file.deleted' && record === null) lines.push('Deleted file content is unavailable.');
  if (title) lines.push(title);
  if (body && body !== title) lines.push(body);
  lines.push(`Relayfile path: ${event.path}`);
  return { text: lines.filter(Boolean).join('\n'), author, record };
}

export interface RelayfileRecordOmitted {
  reason: 'too_large';
  bytes: number;
  limit: number;
}

/**
 * Bound the provider record stored in message metadata. The metadata is copied
 * into the message row, the webhook outbox and stream events, so an unbounded
 * record drives storage growth. A record over `limit` UTF-8 bytes of JSON is
 * replaced by `null` plus `record_omitted`; the full record stays retrievable
 * from relayfile by path and revision. `null` is never omitted.
 */
export function boundRelayfileRecord(
  record: unknown,
  limit: number,
): { record: unknown; record_omitted?: RelayfileRecordOmitted } {
  if (record === null || record === undefined) return { record };
  const bytes = new TextEncoder().encode(JSON.stringify(record)).byteLength;
  if (bytes <= limit) return { record };
  return { record: null, record_omitted: { reason: 'too_large', bytes, limit } };
}

/** Configured record cap; anything but a finite non-negative number uses the default. */
export function relayfileRecordMetadataMaxBytes(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : DEFAULT_RELAYFILE_RECORD_METADATA_MAX_BYTES;
}

function parseSnapshotRecord(snapshot: RelayfileSnapshot | undefined): unknown {
  if (!snapshot?.content) return null;
  if (snapshot.encoding === 'base64') return null;
  const content = snapshot.content.trim();
  if (!content) return null;
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return content.slice(0, 500);
  }
}

function recordAuthor(record: unknown): string | null {
  const r = asRecord(record);
  if (!r) return null;
  return firstString(
    r.author,
    r.author_name,
    r.user_name,
    r.username,
    asRecord(r.user)?.name,
    asRecord(r.user)?.login,
    asRecord(r.assignee)?.name,
  );
}

function recordTitle(record: unknown): string | null {
  if (typeof record === 'string') return record;
  const r = asRecord(record);
  if (!r) return null;
  const title = firstString(r.title, r.name, r.identifier, r.subject);
  return title && title.length > 300 ? `${title.slice(0, 300)}...` : title;
}

function recordBody(record: unknown): string | null {
  const r = asRecord(record);
  if (!r) return null;
  const text = firstString(r.text, r.body, r.description, r.message, r.content);
  if (text && text.length > 1200) return `${text.slice(0, 1200)}...`;
  return text;
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function normalizeProvider(provider: string): string {
  return provider.trim().toLowerCase();
}

export function normalizePathGlob(pathGlob: string): string {
  const trimmed = pathGlob.trim();
  if (!trimmed || trimmed === '*') return '/**';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

/**
 * Match provider path globs first, then authorized GitHub PR identities within one repo.
 * The provider comes from the authenticated target; only provider-sync events may
 * use titled pull paths or stable PR references to match sibling event layouts.
 */
function eventMatchesSubscription(event: RelayfileEvent, glob: string, githubPrIdentityAuthorized: boolean, provider: string): boolean {
  if (eventMatchesRelayfileGlob(event.path ?? '', glob)) return true;
  // The route provider is normalized and authenticated by the target HMAC;
  // the caller already rejected any conflicting event provider above.
  if (!githubPrIdentityAuthorized || provider !== 'github' || event.origin !== 'provider_sync') return false;

  // Keep aligned with relayfile-cloud eventMatchesWebhookSubscription. Only
  // whole numeric PR subtrees gain identity semantics; generic globs match paths.
  const match = /^\/github\/repos\/([^/*]+)\/([^/*]+)\/pulls\/([1-9]\d*)\/\*\*$/.exec(normalizePathGlob(glob));
  if (!match) return false;
  const [, owner, repo, number] = match;
  const repoPath = `/github/repos/${owner}/${repo}`;
  const eventPath = normalizePathGlob(event.path ?? '');
  if (eventPath.split('/').some(segment => segment === '.' || segment === '..')) return false;
  if (!eventPath.startsWith(`${repoPath}/`)) return false;
  const pullSegment = eventPath.slice(`${repoPath}/pulls/`.length).split('/')[0];
  if (eventPath.startsWith(`${repoPath}/pulls/`) && pullSegment.startsWith(`${number}__`) && pullSegment.length > `${number}__`.length) return true;
  return event.resourceRef === `/github/repos/${owner}__${repo}/pulls/by-id/${number}.json`;
}

function eventWorkspaceId(event: RelayfileEvent): string | undefined {
  const correlation = event.correlationId ?? '';
  return correlation.startsWith('workspace:') ? correlation.slice('workspace:'.length) : undefined;
}

async function readRequestBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; body: ArrayBuffer } | { ok: false }> {
  const contentLength = request.headers.get('content-length')?.trim();
  if (contentLength && /^\d+$/.test(contentLength) && Number.parseInt(contentLength, 10) > maxBytes) {
    return { ok: false };
  }

  if (!request.body) return { ok: true, body: new ArrayBuffer(0) };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { ok: false };
    }
    chunks.push(value);
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, body: out.buffer };
}

function parseRelayTimestamp(timestamp: string): number {
  if (/^\d+$/.test(timestamp)) {
    const seconds = Number.parseInt(timestamp, 10);
    return seconds * 1000;
  }
  return Date.parse(timestamp);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!hex || hex.length % 2 !== 0 || /[^0-9a-f]/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
