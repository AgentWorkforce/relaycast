import { Hono } from 'hono';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import {
  ApiSuccessSchema,
  CreateWorkspaceRequestSchema,
  RotateWorkspaceKeyRequestSchema,
  UpdateWorkspaceRequestSchema,
  WorkspaceDmConversationSchema,
} from '@relaycast/types';
import type { AppEnv } from '../env.js';
import { refuseAgentDeviceToken, requireAgentToken, requireWorkspaceKey, requireWorkspaceRead } from '../middleware/auth.js';
import { authenticateUnexpired } from '../auth/workspaceExpiry.js';
import { noteAuthenticatedCredential } from '../lib/credentialNotice.js';
import { parseIdempotencyKey } from '../middleware/idempotency.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { RATE_LIMIT_WINDOW_MS, rateLimitWindow, rateLimitWindowResetAt, setRetryContract } from '../lib/throttle.js';
import * as workspaceEngine from '../engine/workspace.js';
import { INTERNAL_WORKSPACE_CREATE, internalWorkspaceBindingKey } from '../engine/internalCapabilities.js';
import * as activityEngine from '../engine/activity.js';
import * as dmAllEngine from '../engine/dmAll.js';
import * as tokenRotateEngine from '../engine/tokenRotate.js';
import { isEngineOwnedSenderName } from '../engine/messageMetadata.js';
import {
  filterObserverSearchResults,
  getObserverTokenFromContext,
  observerAllowsConversation,
  getMessageObserverEventContexts,
  isSenderDeliveryReceipt,
  observerAllowsEvent,
  observerAllowsMessage,
  normalizeObserverFilters,
  OBSERVER_SCOPES,
} from '../engine/observerToken.js';
import {
  listWorkspaceEvents,
  WORKSPACE_EVENT_LIST_DEFAULT_LIMIT,
  WORKSPACE_EVENT_LIST_MAX_LIMIT,
  type WorkspaceEventRecord,
} from '../engine/workspaceEvents.js';
import { channels, type WorkspaceProvenanceRecord } from '../db/tables.js';
import { and, eq, inArray } from 'drizzle-orm';
import { emitServerEvent } from '../lib/serverTelemetry.js';
import { asCodedError, errorResponse, safeErrorDiagnostics } from '../lib/httpError.js';
import { getRequestLogger } from '../lib/logger.js';
import { buildWorkspaceProvenance } from '../lib/workspaceProvenance.js';
import {
  jsonCreated,
  jsonError,
  jsonNoContent,
  jsonNotFound,
  jsonOk,
  parseJsonBody,
  parseOptionalJsonBody,
  parseQueryParams,
} from '../lib/httpResponse.js';
import { parsePaginationQuery, positiveIntQueryParam } from '../lib/httpQuery.js';
import { runInBackground } from './background.js';
import { credentialKind } from '@relaycast/types';

export const workspaceRoutes = new Hono<AppEnv>();

const createWorkspaceSchema = CreateWorkspaceRequestSchema.extend({ name: z.string().min(1) });
const updateWorkspaceSchema = UpdateWorkspaceRequestSchema;

const activityQuerySchema = z.object({
  limit: positiveIntQueryParam({ defaultValue: 20, max: 500 }),
});

const dmConversationListQuerySchema = z.object({
  limit: positiveIntQueryParam({ max: dmAllEngine.DM_CONVERSATION_PAGE_MAX_LIMIT }),
  cursor: z.string().min(1).optional(),
});
const dmConversationPageResponseSchema = ApiSuccessSchema(z.array(WorkspaceDmConversationSchema));

const workspaceEventsQuerySchema = z.object({
  since: z.preprocess(
    (value) => {
      if (value === undefined || (typeof value === 'string' && value.trim() === '')) {
        return undefined;
      }
      return Number(value);
    },
    z.number().int().min(0).default(0),
  ),
  limit: positiveIntQueryParam({
    defaultValue: WORKSPACE_EVENT_LIST_DEFAULT_LIMIT,
    max: WORKSPACE_EVENT_LIST_MAX_LIMIT,
  }),
});

function workspaceNotFound(c: Context<AppEnv>) {
  return jsonNotFound(c, 'workspace_not_found', 'Workspace not found');
}

function redactProvenanceForObserver(
  provenance: WorkspaceProvenanceRecord | null,
): WorkspaceProvenanceRecord | null {
  if (!provenance) return null;
  return {
    source: provenance.source,
    ...(provenance.origin_id ? { origin_id: provenance.origin_id } : {}),
    classification: provenance.classification,
    source_basis: provenance.source_basis,
  };
}

async function deleteAuthenticatedWorkspace(c: Context<AppEnv>, expectedId?: string) {
  try {
    const db = c.get('db');
    const workspace = c.get('workspace');
    if (expectedId !== undefined && expectedId !== workspace.id) {
      return workspaceNotFound(c);
    }
    const { deferred } = await workspaceEngine.deleteWorkspace(db, c.get('engine').files, workspace.id);
    emitServerEvent(c, workspace.id, 'workspace.deleted', {
      deleted_via: 'api',
    });
    if (deferred) {
      // Too large to delete atomically: it already stops authenticating.
      // Start removing its data now, within a bounded budget; whatever is
      // left is drained by the reaper.
      runInBackground(
        c,
        workspaceEngine.reapWorkspace(db, c.get('engine').files, workspace.id),
        'workspace delete drain',
      );
    }
    return jsonNoContent(c);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
}

const PUBLIC_WORKSPACE_LOOKUP_LIMIT = 30;
const publicWorkspaceLookupBuckets = new Map<string, { count: number; lastSeen: number }>();
let lastPublicWorkspaceLookupCleanup = Date.now();

function getPublicLookupClientId(c: Context<AppEnv>) {
  const forwardedFor = c.req.header('X-Forwarded-For');
  const clientIp = c.req.header('CF-Connecting-IP')
    ?? forwardedFor?.split(',')[0]?.trim()
    ?? 'unknown';
  return clientIp;
}

function inMemoryPublicLookupRateCheck(clientId: string, limit: number) {
  const now = Date.now();

  if (now - lastPublicWorkspaceLookupCleanup > 60_000) {
    lastPublicWorkspaceLookupCleanup = now;
    for (const [key, bucket] of publicWorkspaceLookupBuckets) {
      if (now - bucket.lastSeen > 120_000) {
        publicWorkspaceLookupBuckets.delete(key);
      }
    }
  }

  const bucketKey = `${clientId}:${rateLimitWindow(now)}`;
  const bucket = publicWorkspaceLookupBuckets.get(bucketKey) ?? { count: 0, lastSeen: now };
  // Matches the limiter port: a rejected request does not consume the bucket.
  const allowed = bucket.count < limit;
  if (allowed) bucket.count += 1;
  bucket.lastSeen = now;
  publicWorkspaceLookupBuckets.set(bucketKey, bucket);

  return {
    allowed,
    remaining: Math.max(0, limit - bucket.count),
  };
}

type OwnerAuthorization =
  | { kind: 'absent' }
  | { kind: 'invalid' }
  | { kind: 'workspace'; token: string };

function parseOwnerAuthorization(authHeader: string | undefined): OwnerAuthorization {
  if (authHeader === undefined) return { kind: 'absent' };
  if (!authHeader.startsWith('Bearer ')) return { kind: 'invalid' };
  const token = authHeader.slice(7);
  const isWorkspaceKey = token.startsWith('rk_') || credentialKind(token) === 'workspace';
  return isWorkspaceKey
    ? { kind: 'workspace', token }
    : { kind: 'invalid' };
}

const publicWorkspaceLookupRateLimit = createMiddleware<AppEnv>(async (c, next) => {
  const clientId = getPublicLookupClientId(c);
  const limit = PUBLIC_WORKSPACE_LOOKUP_LIMIT;
  const now = Date.now();
  const resetAt = rateLimitWindowResetAt(now);
  const bucketKey = `public-workspace-lookup:${clientId}:${rateLimitWindow(now)}`;

  const throttled = (remaining: number) => {
    c.header('X-RateLimit-Limit', String(limit));
    c.header('X-RateLimit-Remaining', String(remaining));
    c.header('X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)));
  };

  let allowed: boolean;
  try {
    const result = await c.get('engine').rateLimiter.check({ bucketKey, limit, windowMs: RATE_LIMIT_WINDOW_MS });
    allowed = result.allowed;
    throttled(Math.max(0, limit - result.count));
  } catch {
    const fallback = inMemoryPublicLookupRateCheck(clientId, limit);
    allowed = fallback.allowed;
    throttled(fallback.remaining);
  }

  if (!allowed) {
    setRetryContract(c, resetAt, now);
    return jsonError(c, 'rate_limit_exceeded', `Rate limit exceeded. ${limit} requests per minute allowed for public workspace lookups.`, 429);
  }

  await next();
});

// POST /workspaces - create workspace (no auth required, workspace key optional).
// An anonymous create carrying a high-entropy Idempotency-Key uses that key as
// its recovery capability. Self-hosts may additionally opt into requiring
// X-Workspace-Bootstrap-Secret before any binding lookup or recovery runs.
workspaceRoutes.post('/workspaces', async (c) => {
  // A control-plane-managed deployment can turn the public create off
  // (RELAYCAST_PUBLIC_WORKSPACE_CREATE=false); it then looks like any other
  // absent route.
  if (c.get('engine').config.publicWorkspaceCreate === false) {
    return jsonNotFound(c, 'not_found', 'Route not found');
  }
  try {
    const parsed = await parseJsonBody(c, createWorkspaceSchema, 'name is required');
    if (!parsed.ok) {
      return parsed.response;
    }
    const {
      name,
      expires_in_seconds: expiresInSeconds,
      provenance: declaredProvenance,
      metadata,
    } = parsed.data;
    const { key: idempotencyKey, error: idempotencyError } = parseIdempotencyKey(c.req.header('Idempotency-Key'));
    if (idempotencyError) {
      return jsonError(c, 'invalid_idempotency_key', idempotencyError, 400);
    }
    const db = c.get('db');
    const ownerAuthorization = parseOwnerAuthorization(c.req.header('Authorization'));
    if (idempotencyKey && ownerAuthorization.kind === 'invalid') {
      return jsonError(c, 'unauthorized', 'Missing or invalid Authorization header', 401);
    }
    const ownerApiKey = ownerAuthorization.kind === 'workspace'
      ? ownerAuthorization.token
      : undefined;
    if (idempotencyKey && ownerApiKey) {
      const ownerAuth = await authenticateUnexpired(c.get('engine').auth, { token: ownerApiKey, require: 'workspace', db });
      if (!ownerAuth.ok) {
        return jsonError(c, ownerAuth.code, ownerAuth.message, ownerAuth.status as ContentfulStatusCode);
      }
      noteAuthenticatedCredential(c, ownerApiKey);
    }
    const requestDigest = idempotencyKey
      ? await workspaceEngine.workspaceCreateRequestDigest({
        name,
        ...(metadata === undefined ? {} : { metadata }),
        ...(expiresInSeconds === undefined ? {} : { expiresInSeconds }),
        ...(declaredProvenance === undefined ? {} : { provenance: declaredProvenance }),
      })
      : undefined;
    const attribution = buildWorkspaceProvenance(c.req.raw, declaredProvenance);
    const result = await workspaceEngine.createWorkspace(
      db,
      name,
      {
        ...(ownerApiKey ? { ownerApiKey } : {}),
        ...(c.get('engine').config.workspaceId ? { workspaceId: c.get('engine').config.workspaceId } : {}),
        ...(idempotencyKey && !ownerApiKey
          ? {
            bootstrapSecret: c.get('engine').config.workspaceBootstrapSecret,
            bootstrapSecretProof: c.req.header('X-Workspace-Bootstrap-Secret'),
            bootstrapProofRequired: c.get('engine').config.workspaceBootstrapProofRequired,
          }
          : {}),
        // Restore the same non-HTTP binding and credential derivation used
        // by the standalone admin route, including for imported workspaces.
        ...(idempotencyKey ? {
          idempotencyKey: INTERNAL_WORKSPACE_CREATE in c.req.raw ? internalWorkspaceBindingKey(idempotencyKey) : idempotencyKey,
        } : {}),
        ...(requestDigest ? { requestDigest } : {}),
        ...(expiresInSeconds
          ? { expiresAt: new Date(Date.now() + expiresInSeconds * 1_000) }
          : {}),
        ...(metadata === undefined ? {} : { metadata }),
        ...attribution,
      },
    );
    if (result.created) {
      emitServerEvent(c, result.workspace.workspace_id, 'workspace.created', {
        created_via: 'api',
      });
    }
    if (result.created) {
      // Opportunistic and tightly bounded: a creation burst must not turn into
      // a burst of tenant drains. The scheduled reaper does the bulk of it.
      runInBackground(
        c,
        workspaceEngine.reapExpiredWorkspaces(db, c.get('engine').files, { maxDurationMs: 250 }),
        'workspace expiry reap',
      );
    }
    return result.created ? jsonCreated(c, result.workspace) : jsonOk(c, result.workspace);
  } catch (err: unknown) {
    const error = asCodedError(err);
    // An uncoded 5xx is re-thrown by errorResponse to app.onError, which logs
    // and captures it; recording it here too would count it twice.
    if (error.code && (error.status ?? 500) >= 500) {
      const diagnostics = safeErrorDiagnostics(error);
      getRequestLogger(c, 'workspace.create').error('Workspace creation failed', {
        error_code: error.code ?? 'internal_error',
        error_status: error.status ?? 500,
        ...diagnostics,
      });
      c.get('engine').telemetry.captureException(
        new Error(error.code ?? 'internal_error'),
        {
          path: c.req.path,
          method: c.req.method,
          status_code: error.status ?? 500,
          error_code: error.code ?? 'internal_error',
          request_id: c.get('requestId'),
          ...diagnostics,
        },
      );
    }
    return errorResponse(c, err);
  }
});

// DELETE /workspaces/:id - delete the authenticated workspace by explicit id
workspaceRoutes.delete('/workspaces/:id', requireWorkspaceKey, rateLimit, async (c) => {
  return deleteAuthenticatedWorkspace(c, c.req.param('id'));
});

// GET /workspaces/by-name/:name - lookup public workspace metadata by name
workspaceRoutes.get('/workspaces/by-name/:name', publicWorkspaceLookupRateLimit, async (c) => {
  try {
    const db = c.get('db');
    const workspace = await workspaceEngine.getWorkspaceByName(db, c.req.param('name'));
    if (!workspace) {
      return workspaceNotFound(c);
    }
    return jsonOk(c, workspace);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

// GET /workspace - get current workspace metadata plus the live effective
// message-retention boundary (no payload or raw retention config) — accepts an observer token
// (any scope; this endpoint predates per-scope enforcement and there's no
// narrower scope that fits "read workspace metadata") in addition to a
// workspace key, so `selectEngineForKey`-style credential probes succeed for
// observer-token logins, not just full workspace keys. Agent/node tokens are
// still rejected, matching prior behavior.
workspaceRoutes.get(
  '/workspace',
  requireWorkspaceRead([...OBSERVER_SCOPES], { allowAgent: false, allowNode: false }),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = await workspaceEngine.getWorkspace(
        db,
        c.get('workspace').id,
        c.get('engine').config.retention?.messageTtlDays,
      );
      if (!workspace) {
        return workspaceNotFound(c);
      }
      const observer = getObserverTokenFromContext(c);
      return jsonOk(c, observer
        ? {
          ...workspace,
          observer_token_id: observer.id,
          provenance: redactProvenanceForObserver(workspace.provenance),
        }
        : workspace);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

/**
 * Observer scoping for the durable event log, kept in lockstep with the live
 * stream: each row is checked with the same `observerAllowsEvent` the realtime
 * adapters apply per frame, so a scoped token can never read via backfill what
 * it would not have seen live (per-event-type scopes, `event_types`,
 * `created_after`, channel and DM filters). Channel names are looked up so
 * `channel_names` filters apply; rows without channel or conversation context
 * pass the channel leg but still face the scope checks. A sender delivery
 * receipt is matched against the message it describes, looked up by
 * `message_id` within the workspace: its author and creation time drive
 * `agent_ids` and `created_after`, and a receipt logged before receipts
 * carried their message's channel or DM takes that context from the lookup.
 * When the message cannot be resolved, `agent_ids` and `created_after` reject
 * the receipt; channel and DM filters still apply to any channel or
 * conversation context the receipt itself carries, and a receipt with none
 * reaches only observers admitted to every channel and DM.
 */
async function filterObserverWorkspaceEvents(
  c: Context<AppEnv>,
  workspaceId: string,
  events: WorkspaceEventRecord[],
): Promise<WorkspaceEventRecord[]> {
  const observer = getObserverTokenFromContext(c);
  if (!observer || events.length === 0) return events;

  const channelIds = [...new Set(events.flatMap((event) => (event.channel_id ? [event.channel_id] : [])))];
  const channelsById = new Map<string, { name: string; channel_type: number }>();
  if (channelIds.length > 0) {
    const rows = await c.get('db')
      .select({ id: channels.id, name: channels.name, channel_type: channels.channelType })
      .from(channels)
      .where(and(eq(channels.workspaceId, workspaceId), inArray(channels.id, channelIds)));
    for (const row of rows) channelsById.set(row.id, { name: row.name, channel_type: row.channel_type });
  }

  const payloadOf = (event: WorkspaceEventRecord) => (event.payload && typeof event.payload === 'object' ? event.payload : {}) as Record<string, unknown>;
  const receiptMessageId = (event: WorkspaceEventRecord, payload: Record<string, unknown>) => (
    typeof payload.message_id === 'string' && isSenderDeliveryReceipt({ ...payload, type: event.type })
      ? payload.message_id
      : null
  );
  const lacksMessageContext = (event: WorkspaceEventRecord, payload: Record<string, unknown>) => !event.channel_id
    && ![payload.channel_id, payload.channel, payload.conversation_id].some((value) => typeof value === 'string');
  const receiptMessages = await getMessageObserverEventContexts(c.get('db'), workspaceId, events.flatMap((event) => {
    const messageId = receiptMessageId(event, payloadOf(event));
    return messageId ? [messageId] : [];
  }));

  return events.filter((event) => {
    const payload = payloadOf(event);
    const channel = event.channel_id ? channelsById.get(event.channel_id) : undefined;
    const messageId = receiptMessageId(event, payload);
    const receipt = messageId ? receiptMessages.get(messageId) : undefined;
    return observerAllowsEvent(observer, {
      ...payload,
      ...(receipt && lacksMessageContext(event, payload) ? receipt.context : {}),
      type: event.type,
      ...(event.channel_id ? { channel_id: event.channel_id } : {}),
      ...(channel?.name && typeof payload.channel !== 'string' ? { channel: channel.name } : {}),
    }, receipt?.message);
  });
}

// GET /workspace/events — durable, cursor-based workspace event log
workspaceRoutes.get(
  '/workspace/events',
  requireWorkspaceRead('stream:read', { allowAgent: false, allowNode: false }),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const parsed = parseQueryParams(c, workspaceEventsQuerySchema, 'Invalid workspace events query');
      if (!parsed.ok) {
        return parsed.response;
      }
      const since = parsed.data.since;
      const limit = parsed.data.limit ?? WORKSPACE_EVENT_LIST_DEFAULT_LIMIT;

      // Scoped observer tokens can hide most of a raw page, so keep scanning
      // forward (bounded) until `limit` visible rows are collected or the log
      // is exhausted. `next_since` is the resume cursor: the seq of the last
      // row the scan CONSUMED (visible or hidden) — clients advance by it so
      // an all-hidden window can never stall pagination, and no visible row
      // beyond the returned page is ever skipped.
      const SCAN_CAP_ROWS = 2_000;
      const visible: Awaited<ReturnType<typeof listWorkspaceEvents>>['events'] = [];
      let cursor = since;
      let latestSeq = 0;
      let scanned = 0;
      while (visible.length < limit && scanned < SCAN_CAP_ROWS) {
        const page = await listWorkspaceEvents(db, workspace.id, { since: cursor, limit });
        latestSeq = page.latestSeq;
        if (page.events.length === 0) break;
        scanned += page.events.length;
        const allowed = await filterObserverWorkspaceEvents(c, workspace.id, page.events);
        for (const event of allowed) {
          if (visible.length >= limit) break;
          visible.push(event);
        }
        cursor = visible.length >= limit
          ? visible[visible.length - 1].seq
          : page.events[page.events.length - 1].seq;
        if (visible.length >= limit || cursor >= page.latestSeq) break;
      }
      return jsonOk(c, { events: visible, latest_seq: latestSeq, next_since: cursor });
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// PATCH /workspace - update workspace
workspaceRoutes.patch('/workspace', requireWorkspaceKey, rateLimit, async (c) => {
  try {
    const db = c.get('db');
    const workspace = c.get('workspace');
    const parsed = await parseJsonBody(c, updateWorkspaceSchema, 'invalid workspace update body');
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = parsed.data;
    const updated = await workspaceEngine.updateWorkspace(
      db,
      workspace.id,
      body,
      c.get('engine').config.retention?.messageTtlDays,
    );
    if (!updated) {
      return workspaceNotFound(c);
    }
    emitServerEvent(c, workspace.id, 'workspace.updated', {
      changed_name: typeof body?.name === 'string',
      changed_system_prompt: typeof body?.system_prompt === 'string',
      changed_metadata: body.metadata !== undefined,
    });
    return jsonOk(c, updated);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

// DELETE /workspace - delete workspace
workspaceRoutes.delete('/workspace', requireWorkspaceKey, rateLimit, async (c) => {
  return deleteAuthenticatedWorkspace(c);
});

// GET /activity — recent activity feed
workspaceRoutes.get('/activity', requireWorkspaceRead('activity:read', { allowAgent: false, allowNode: false }), rateLimit, async (c) => {
  try {
    const db = c.get('db');
    const workspace = c.get('workspace');
    const parsed = parseQueryParams(c, activityQuerySchema, 'Invalid activity query');
    if (!parsed.ok) {
      return parsed.response;
    }
    const { limit } = parsed.data;

    const items = await activityEngine.getActivityFeed(db, workspace.id, limit);
    const visibleItems = await filterObserverSearchResults(
      db,
      workspace.id,
      getObserverTokenFromContext(c),
      items,
      {
        eventTypes: (item) => (item.conversation_id
          ? ['dm.received', 'group_dm.received']
          : ['message.created']),
      },
    );
    const responseItems = visibleItems.map(({ channel_type: _channelType, ...item }) => item);
    return jsonOk(c, responseItems);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

// GET /dm/conversations/all — workspace-wide DM list
workspaceRoutes.get('/dm/conversations/all', requireWorkspaceRead('dms:read', { allowAgent: false, allowNode: false }), rateLimit, async (c) => {
  try {
    const db = c.get('db');
    const workspace = c.get('workspace');
    const observer = getObserverTokenFromContext(c);
    let pagination: z.infer<typeof dmConversationListQuerySchema> = { limit: undefined };
    if (!observer) {
      const parsed = parseQueryParams(c, dmConversationListQuerySchema, 'Invalid DM conversation list query');
      if (!parsed.ok) {
        return parsed.response;
      }
      pagination = parsed.data;
    }
    const filters = observer ? normalizeObserverFilters(observer.filters) : null;
    const scopedConversationIds = observer
      ? (filters?.include_dms ? filters.dm_conversation_ids : [])
      : undefined;
    // Raw key presence opts workspace callers into pagination. In particular,
    // `?limit=` is the existing query helper's spelling for "use the default";
    // it must not fall through to the legacy unbounded response.
    const paginated = !observer
      && (c.req.query('limit') !== undefined || c.req.query('cursor') !== undefined);
    const page = paginated
      ? await dmAllEngine.listDmConversationsPage(db, workspace.id, pagination)
      : null;
    const listedConversations = page?.conversations ?? await dmAllEngine.listAllDmConversations(
      db, workspace.id, { conversationIds: scopedConversationIds },
    );
    const allowedConversations = listedConversations
      .filter((conversation) => observerAllowsConversation(observer, conversation.id));
    const filtersMessages = Boolean(filters?.agent_ids?.length || filters?.created_after);
    const filteredCounts = observer && filtersMessages
      ? await dmAllEngine.countDmMessagesForWorkspaceConversations(
        db,
        workspace.id,
        allowedConversations.map((conversation) => conversation.id),
        { agentIds: filters?.agent_ids, createdAfter: filters?.created_after },
      )
      : null;
    const conversations = allowedConversations.map((conversation) => {
      const visibleLastMessage = conversation.last_message && !observerAllowsMessage(observer, conversation.last_message)
        ? null
        : conversation.last_message;
      if (!filteredCounts) {
        return { ...conversation, last_message: visibleLastMessage };
      }
      return {
        ...conversation,
        last_message: visibleLastMessage,
        message_count: filteredCounts.get(conversation.id) ?? 0,
      };
    });
    if (page) {
      return c.json(dmConversationPageResponseSchema.parse({
        ok: true as const,
        data: conversations,
        cursor: {
          next: page.nextCursor,
          has_more: page.nextCursor !== null,
        },
      }));
    }
    return jsonOk(c, conversations);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

// GET /dm/conversations/:conversation_id/messages — DM messages by conversation
workspaceRoutes.get('/dm/conversations/:conversation_id/messages', requireWorkspaceRead('dms:read', { allowAgent: false, allowNode: false }), rateLimit, async (c) => {
  try {
    const db = c.get('db');
    const workspace = c.get('workspace');
    const conversationId = c.req.param('conversation_id');
    if (!observerAllowsConversation(getObserverTokenFromContext(c), conversationId)) {
      return jsonNotFound(c, 'dm_conversation_not_found', 'Conversation not found');
    }
    const query = parsePaginationQuery(c);
    if (!query.ok) {
      return query.response;
    }
    const { limit, before, after } = query.data;

    const msgs = await dmAllEngine.getDmMessagesForWorkspace(
      db, workspace.id, conversationId, { limit, before, after },
    );
    const visible = msgs.filter((message) => observerAllowsMessage(getObserverTokenFromContext(c), message));
    if (c.req.query('page') === '1') {
      const effectiveLimit = dmAllEngine.dmMessagePageLimit(limit);
      return jsonOk(c, {
        messages: visible,
        // Advance over the raw page, not the filtered result. An observer's
        // agent filter may hide every row in this page while older allowed
        // rows still exist.
        next_before: msgs.at(-1)?.id ?? null,
        exhausted: msgs.length < effectiveLimit,
      });
    }
    return jsonOk(c, visible);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

// POST /agents/:name/rotate-token — authenticated self-rollover only. Workspace
// owners use the explicit, audited /takeover or /revoke-token operations.
workspaceRoutes.post('/agents/:name/rotate-token', requireAgentToken, rateLimit, async (c) => {
  try {
    const db = c.get('db');
    const workspace = c.get('workspace');
    const authAgent = c.get('agent');
    if (!authAgent) {
      return jsonError(c, 'unauthorized', 'Agent token required', 401);
    }
    const deviceRefusal = refuseAgentDeviceToken(c);
    if (deviceRefusal) return deviceRefusal;
    if (authAgent.name !== c.req.param('name')) {
      return jsonError(
        c,
        'agent_recovery_not_authorized',
        'An agent token may rotate only its own identity',
        403,
      );
    }
    if (isEngineOwnedSenderName(c.req.param('name'))) {
      return jsonError(c, 'invalid_agent_name', `Agent name "${c.req.param('name')}" is reserved`, 400);
    }
    const result = await tokenRotateEngine.rotateAgentToken(
      db,
      workspace.id,
      c.req.param('name'),
    );
    emitServerEvent(c, workspace.id, 'agent.token.rotated', {
      agent_name: c.req.param('name'),
    });
    return jsonOk(c, result);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

// POST /workspace/rotate-key — workspace-key self-rollover. The superseded key
// keeps authenticating for `grace_seconds` (default 60) so peers and in-flight
// callers survive the cutover; `grace_seconds: 0` is the compromise mode.
// The route is opt-in (`config.allowWorkspaceKeyRotation`) and stays disabled
// on deployments where the canonical key is owned by an external control
// plane (hosted): a key minted here would be invisible to that plane and its
// repair path would clobber or resurrect the replacement.
workspaceRoutes.post('/workspace/rotate-key', requireWorkspaceKey, rateLimit, async (c) => {
  try {
    if (!c.get('engine').config.allowWorkspaceKeyRotation) {
      return jsonError(
        c,
        'workspace_key_rotation_disabled',
        'Workspace key rotation is disabled on this deployment; rotate through the managing control plane',
        403,
      );
    }
    const parsed = await parseOptionalJsonBody(
      c,
      RotateWorkspaceKeyRequestSchema,
      'invalid workspace key rotation body',
      { emptyBodyValue: {} },
    );
    if (!parsed.ok) {
      return parsed.response;
    }
    const result = await tokenRotateEngine.rotateWorkspaceKey(
      c.get('db'),
      c.get('workspace').id,
      parsed.data.grace_seconds === undefined
        ? undefined
        : { graceMs: parsed.data.grace_seconds * 1000 },
    );
    emitServerEvent(c, result.workspaceId, 'workspace.key.rotated', {
      grace_seconds: parsed.data.grace_seconds ?? 60,
    });
    return jsonOk(c, {
      workspace_id: result.workspaceId,
      api_key: result.apiKey,
      previous_key_expires_at: result.previousKeyExpiresAt?.toISOString() ?? null,
    });
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});
