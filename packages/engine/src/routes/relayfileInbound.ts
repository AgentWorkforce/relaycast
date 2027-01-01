import { errorResponse } from '../lib/httpError.js';
import { WorkspaceDeliveryCapacityError } from '../engine/workspaceDeliveryPolicy.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import type { AppEnv } from '../env.js';
import { channels } from '../db/tables.js';
import { requireWorkspaceKey } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { jsonCreated, jsonError, jsonNotFound, jsonOk, parseJsonBody } from '../lib/httpResponse.js';
import { getRequestLogger } from '../lib/logger.js';
import { runIdempotent } from '../middleware/idempotency.js';
import * as inboundWebhookEngine from '../engine/inboundWebhook.js';
import { fanoutToChannel } from './fanout.js';
import { routeDeliveryOutcomes } from './deliveryRouting.js';
import { resolveMailboxConfig } from '../engine/mailboxConfig.js';
import { resolveWorkspaceDeliveryPolicyById } from '../engine/workspaceDeliveryPolicy.js';
import { runInBackground } from './background.js';
import { sendWebhookEvent } from './webhookOutbox.js';
import { emitServerEvent } from '../lib/serverTelemetry.js';
import { eventMatchesRelayfileGlob } from './relayfilePathGlob.js';

export const relayfileInboundRoutes = new Hono<AppEnv>();

const MAX_SKEW_MS = 5 * 60 * 1000;
const MAX_RELAYFILE_BODY_BYTES = 1024 * 1024;
const SECRET_LABEL = 'relayfile-inbound:v1';
const IDEMPOTENCY_TTL_SECONDS = 60 * 60 * 24 * 30;
/** Default cap on the provider record stored in relayfile message metadata. */
export const DEFAULT_RELAYFILE_RECORD_METADATA_MAX_BYTES = 8 * 1024;

const createTargetSchema = z.object({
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

relayfileInboundRoutes.post('/integrations/relayfile/inbound-target', requireWorkspaceKey, rateLimit,
/**
 * Provision a channel callback using workspace-key authority.
 * Numeric GitHub PR targets receive an HMAC-bound semantic opt-in; other targets
 * retain literal matching. The response returns the callback and signing secret.
 */
async (c) => {
  const parsed = await parseJsonBody(c, createTargetSchema, 'invalid relayfile inbound target body');
  if (!parsed.ok) return parsed.response;

  const workspace = c.get('workspace');
  const db = c.get('db');
  const channel = await getChannelByName(db, workspace.id, parsed.data.channel);
  if (!channel) {
    return jsonNotFound(c, 'channel_not_found', `Channel "${parsed.data.channel}" not found`);
  }

  const master = c.get('engine').config?.relayfileInboundSecret?.trim();
  if (!master) {
    return jsonError(c, 'relayfile_inbound_unavailable', 'Relayfile inbound bridge is not configured', 503);
  }

  const provider = normalizeProvider(parsed.data.provider);
  const pathGlob = normalizePathGlob(parsed.data.path_glob);
  // This route requires a workspace key. Seal its authorization into the
  // callback URL/secret; legacy target secrets cannot opt themselves in.
  const githubPrIdentityAuthorized = provider === 'github' && /^\/github\/repos\/([^/*]+)\/([^/*]+)\/pulls\/[1-9]\d*\/\*\*$/.test(pathGlob);
  const secret = await deriveRelayfileInboundSecret(master, {
    workspaceId: workspace.id,
    channelId: channel.id,
    provider,
    pathGlob,
    githubPrIdentityAuthorized,
  });
  const url = new URL(`/v1/integrations/relayfile/inbound/${encodeURIComponent(workspace.id)}/${encodeURIComponent(channel.id)}`, c.req.url);
  url.searchParams.set('provider', provider);
  url.searchParams.set('path_glob', pathGlob);
  if (githubPrIdentityAuthorized) url.searchParams.set('github_pr_identity', '1');

  return jsonCreated(c, {
    url: url.toString(),
    secret,
    workspace_id: workspace.id,
    channel_id: channel.id,
    channel: channel.name,
    provider,
    path_glob: pathGlob,
  });
});

relayfileInboundRoutes.post('/integrations/relayfile/inbound/:workspaceId/:channelId',
/**
 * Verify a Relayfile delivery before matching it against its authenticated target.
 * Accepted events become channel messages and subscriber deliveries; replayed
 * events are deduplicated and nonmatching events receive an explicit skip result.
 */
async (c) => {
  const logger = getRequestLogger(c, 'relayfile.inbound');
  const workspaceId = c.req.param('workspaceId');
  const channelId = c.req.param('channelId');
  const provider = normalizeProvider(c.req.query('provider') ?? '');
  const rawPathGlob = c.req.query('path_glob')?.trim();
  if (!workspaceId || !channelId || !provider || !rawPathGlob) {
    return jsonError(c, 'bad_request', 'missing relayfile inbound route parameters', 400);
  }
  const pathGlob = normalizePathGlob(rawPathGlob);
  const githubPrIdentityAuthorized = c.req.query('github_pr_identity') === '1';

  const master = c.get('engine').config?.relayfileInboundSecret?.trim();
  if (!master) {
    return jsonError(c, 'relayfile_inbound_unavailable', 'Relayfile inbound bridge is not configured', 503);
  }

  const rawBodyResult = await readRequestBodyWithLimit(c.req.raw, MAX_RELAYFILE_BODY_BYTES);
  if (!rawBodyResult.ok) {
    return jsonError(c, 'payload_too_large', 'relayfile event body exceeds maximum size', 413);
  }
  const rawBody = rawBodyResult.body;
  const secret = await deriveRelayfileInboundSecret(master, { workspaceId, channelId, provider, pathGlob, githubPrIdentityAuthorized });
  const verified = await verifyRelayfileSignature(c.req.raw.headers, rawBody, secret, Date.now());
  if (!verified.ok) {
    logger.warn('relayfile inbound signature rejected', { workspace_id: workspaceId, channel_id: channelId, reason: verified.reason });
    return jsonError(c, 'unauthorized', 'invalid relayfile signature', 401);
  }

  let parsedEvent: unknown;
  try {
    parsedEvent = JSON.parse(new TextDecoder().decode(rawBody)) as unknown;
  } catch {
    return jsonError(c, 'bad_request', 'invalid relayfile event body', 400);
  }
  const eventResult = relayfileEventSchema.safeParse(parsedEvent);
  if (!eventResult.success) {
    return jsonError(c, 'bad_request', 'invalid relayfile event body', 400);
  }
  const event = eventResult.data;
  const deliveryEventId = c.req.header('X-Relay-Event-Id')?.trim() || event.eventId;

  // Without a stable dedupe key we cannot make delivery idempotent, so a
  // relayfile-cloud retry/redelivery would inject the message twice. Skip
  // cleanly (2xx) rather than inject un-deduplicated. relayfile-cloud always
  // sends X-Relay-Event-Id, so this only trips on malformed deliveries.
  if (!deliveryEventId) {
    logger.warn('relayfile inbound missing event id', { workspace_id: workspaceId, channel_id: channelId });
    return jsonOk(c, { skipped: 'missing_event_id' });
  }

  if (!event.path || !event.type) {
    return jsonOk(c, { skipped: 'missing_event_fields' });
  }
  if (event.provider && normalizeProvider(event.provider) !== provider) {
    return jsonOk(c, { skipped: 'provider_mismatch' });
  }
  if (!eventMatchesSubscription(event, pathGlob, githubPrIdentityAuthorized, provider)) {
    return jsonOk(c, { skipped: 'path_mismatch' });
  }
  if (event.origin === 'agent_write') {
    return jsonOk(c, { skipped: 'agent_write' });
  }
  if (event.type !== 'file.created' && event.type !== 'file.updated' && event.type !== 'file.deleted') {
    return jsonOk(c, { skipped: 'ignored_event_type' });
  }

  const channel = await getChannelById(c.get('db'), workspaceId, channelId);
  if (!channel) {
    return jsonOk(c, { skipped: 'channel_not_found' });
  }

  const message = formatRelayfileEventMessage(event, provider);
  if (!message) {
    return jsonOk(c, { skipped: 'unformatted_event' });
  }

  const mailbox = resolveMailboxConfig(c.get('engine').config, workspaceId);
  const recordLimit = relayfileRecordMetadataMaxBytes(c.get('engine').config?.relayfileRecordMetadataMaxBytes);
  try {
    const result = await runIdempotent({
      workspaceId,
      actorId: 'relayfile-inbound',
      scope: `relayfile-inbound:${channelId}`,
      key: deliveryEventId,
      fingerprint: JSON.stringify({ path: event.path, revision: event.revision, contentHash: event.contentHash, providerEventType: event.providerEventType, resourceRef: event.resourceRef }),
      kv: c.get('engine').kv,
      requireKv: true,
      ttlSeconds: IDEMPOTENCY_TTL_SECONDS,
      operation: async () => inboundWebhookEngine.triggerIntegrationMessage(c.get('db'), workspaceId, channelId, {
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
      }, { mailbox, workspaceDeliveryPolicy: await resolveWorkspaceDeliveryPolicyById(c.get('db'), c.get('engine').config, workspaceId) }),
    });

    if (!result.replayed) {
      const eventData = {
        id: result.data.message_id,
        channel: result.data.channel,
        channel_name: result.data.channel,
        channel_id: result.data.channel_id,
        text: result.data.text,
        created_at: result.data.created_at,
        from_name: result.data.author,
        metadata: result.data.metadata,
        ...(result.data._conversation ? { conversation: result.data._conversation } : {}),
      };
      try {
        await sendWebhookEvent(c, { type: 'message.created', workspaceId, data: eventData }, result.data._deliveries);
      } catch (err) {
        logger.error('relayfile inbound outbox enqueue failed', {
          workspace_id: workspaceId,
          channel_id: channelId,
          provider,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      // Fan out to workspace-stream subscribers (dashboard/websocket) and
      // dispatch the computed mailbox deliveries to node-connected (broker)
      // agents. Without routeDeliveryOutcomes, fanoutToChannel alone reaches only
      // workspace-stream subscribers and node agents get nothing. Both run in the
      // background so a delivery-routing hiccup never fails the ingress — it must
      // return 2xx fast, since the transport retries (and eventually DLQs) non-2xx.
      runInBackground(
        c,
        fanoutToChannel(c, channelId, 'message.created', eventData, workspaceId),
        'relayfile inbound fanout',
      );
      const deliveries = result.data._deliveries;
      if (deliveries && deliveries.length > 0) {
        runInBackground(
          c,
          routeDeliveryOutcomes(c, deliveries, 'message.created', eventData, { workspaceId }),
          'relayfile inbound deliveries',
        );
      }
      runInBackground(
        c,
        (async () => {
          emitServerEvent(c, workspaceId, 'relayfile.inbound.delivered', {
            channel_id: channelId,
            message_id: result.data.message_id,
            provider,
          }, {});
        })(),
        'emit relayfile inbound telemetry',
      );
    }

    return jsonCreated(c, { replayed: result.replayed, message_id: result.data.message_id });
  } catch (err) {
    const code = (err as Error & { code?: string }).code;
    // A messaging policy denial into a DM-backed channel skips like a missing channel.
    if (code === 'channel_not_found') return jsonOk(c, { skipped: 'channel_not_found' });
    if (code === 'mailbox_full') {
      c.header('Retry-After', '30');
      return jsonError(c, 'mailbox_full', 'A recipient mailbox is full; retry this event', 503);
    }
    if (err instanceof WorkspaceDeliveryCapacityError) return errorResponse(c, err);
    if (code === 'idempotency_in_progress') {
      c.header('Retry-After', '1');
      return jsonError(c, code, 'Event is still processing; retry to confirm acceptance', 409);
    }
    if (code === 'idempotency_key_reused') {
      logger.warn('relayfile inbound event id reused with different payload', { workspace_id: workspaceId, event_id: deliveryEventId });
      return jsonOk(c, { skipped: 'event_id_reused' });
    }
    if (code === 'idempotency_unavailable') {
      logger.error('relayfile inbound idempotency storage unavailable', { workspace_id: workspaceId, event_id: deliveryEventId });
      return jsonError(c, 'idempotency_unavailable', 'idempotency storage unavailable', 503);
    }
    logger.error('relayfile inbound delivery failed', {
      workspace_id: workspaceId,
      channel_id: channelId,
      provider,
      error: err instanceof Error ? err.message : String(err),
    });
    // Unknown failures here mean the message insert / delivery-row write itself
    // failed — most likely transient (DB/infra), not a poison payload. Return 5xx
    // so relayfile-cloud's queue consumer retries (and eventually DLQs) instead of
    // recording the drop as a successful 2xx and silently losing the message.
    return jsonError(c, 'delivery_failed', 'inbound delivery failed', 500);
  }
});

async function getChannelByName(db: AppEnv['Variables']['db'], workspaceId: string, name: string) {
  const [row] = await db
    .select({ id: channels.id, name: channels.name })
    .from(channels)
    .where(and(eq(channels.workspaceId, workspaceId), eq(channels.name, name)));
  return row ?? null;
}

async function getChannelById(db: AppEnv['Variables']['db'], workspaceId: string, channelId: string) {
  const [row] = await db
    .select({ id: channels.id, name: channels.name })
    .from(channels)
    .where(and(eq(channels.workspaceId, workspaceId), eq(channels.id, channelId)));
  return row ?? null;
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
function relayfileRecordMetadataMaxBytes(value: unknown): number {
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

function normalizeProvider(provider: string): string {
  return provider.trim().toLowerCase();
}

function normalizePathGlob(pathGlob: string): string {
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
