import { isArWorkspaceId, parseCredential } from '@relaycast/types';
import { AR_WORKSPACE_ID_REQUIRED, acceptsOnlyAr, credentialFormat } from '../auth/credentials.js';
import { Hono, type Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import { WorkspaceMetadataSchema } from '@relaycast/types';
import type { AppEnv } from '../env.js';
import { constantTimeEqual } from '../lib/crypto.js';
import { errorResponse } from '../lib/httpError.js';
import {
  jsonCreated,
  jsonError,
  jsonNotFound,
  jsonOk,
  parseJsonBody,
  parseOptionalJsonBody,
  parseQueryParams,
} from '../lib/httpResponse.js';
import { emitServerEvent } from '../lib/serverTelemetry.js';
import * as workspaceEngine from '../engine/workspace.js';
import {
  beginInternalWorkspaceDeletion,
  INTERNAL_CAPABILITIES,
  MAX_WORKSPACE_EXPIRY_SECONDS,
  pushWorkspaceKey,
  setWorkspaceExpiry,
} from '../engine/internalAdmin.js';
import { WORKSPACE_KEY_MAX_GRACE_MS } from '../engine/tokenRotate.js';
import { redactPrivateExcerpt } from '../engine/privateEvidence.js';
import { redactOwnerApprovalQuote } from '../engine/ownerApproval.js';
import { sendPrivateNotice } from './privateNotice.js';
import { sendApprovalDecisionNotice } from './approvalDecisionNotice.js';
import { bindAgentOwner, readOwnerBinding } from '../engine/agentIdentity.js';
import * as agentEngine from '../engine/agent.js';
import {
  getMessagingPolicyStatus,
  messagingPolicySnapshotSchema,
  putMessagingPolicy,
  visibleToAgent,
} from '../engine/messagingPolicy.js';

/**
 * Internal admin API for a trusted control plane (self-host).
 *
 * Mounted at `/internal`. Enabled only when `config.internalSecret` is set
 * (RELAYCAST_INTERNAL_SECRET). Except for separately authorized private notices,
 * an unconfigured route answers the generic 404
 * so the surface is indistinguishable from an engine that has none. Callers
 * authenticate with `Authorization: Bearer <secret>`, compared in constant
 * time. Request and response shapes match the hosted gateway's
 * `/internal/capabilities` and `/internal/workspaces/:id/api-key`.
 */
export const internalRoutes = new Hono<AppEnv>();

const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const WORKSPACE_KEY_PATTERN = /^rk_live_[A-Za-z0-9_-]{32,256}$/;

const requireInternalSecret = createMiddleware<AppEnv>(async (c, next) => {
  const expected = c.get('engine').config.internalSecret;
  if (!expected) {
    return jsonNotFound(c, 'not_found', 'Route not found');
  }
  const header = c.req.header('Authorization') ?? '';
  const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!(await constantTimeEqual(presented, expected))) {
    return jsonError(c, 'unauthorized', 'Invalid internal token', 401);
  }
  await next();
});

// Deliberately separate the narrowly scoped notice endpoint from admin auth.
// It always terminates the request, including when notice delivery is disabled.
internalRoutes.post('/workspaces/:id/notices', c => sendPrivateNotice(c, c.req.param('id')));
internalRoutes.use('*', requireInternalSecret);

/**
 * A single-workspace host (`config.workspaceId`: one workspace per durable
 * actor) holds exactly that workspace. Its control plane creates workspaces
 * by picking the actor, so `POST /internal/workspaces` is not served here,
 * and a workspace-scoped route naming another id is a 404 rather than an
 * action on a workspace this host never held.
 */
function singleWorkspaceId(c: Context<AppEnv>): string | undefined {
  return c.get('engine').config.workspaceId;
}

function foreignWorkspace(c: Context<AppEnv>, workspaceId: string): boolean {
  const own = singleWorkspaceId(c);
  return own !== undefined && own !== workspaceId;
}

internalRoutes.post('/workspaces/:id/owner-approval-decisions', async c => {
  const workspaceId = c.req.param('id');
  if (!WORKSPACE_ID_PATTERN.test(workspaceId)) return jsonError(c, 'invalid_request', 'Invalid workspace id', 400);
  if (foreignWorkspace(c, workspaceId)) return jsonNotFound(c, 'not_found', 'Workspace not found');
  return sendApprovalDecisionNotice(c, workspaceId);
});

// GET /internal/capabilities — non-mutating capability advertisement. A
// single-workspace host creates no workspaces (its gateway does), so it does
// not advertise `create`.
internalRoutes.get('/capabilities', (c) => {
  const id = singleWorkspaceId(c);
  const notices = c.get('engine').config.noticeSenders?.some(entry => id === undefined || entry.workspaceId === id);
  return jsonOk(c, {
    ...INTERNAL_CAPABILITIES,
    ...(notices ? { private_notices: { version: 1 } } : {}),
    ...(id === undefined ? {} : { workspace_admin: { ...INTERNAL_CAPABILITIES.workspace_admin, create: false } }),
  });
});

const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(128),
  metadata: WorkspaceMetadataSchema.optional(),
}).strict();

// POST /internal/workspaces — create a workspace and reveal its key once.
// Self-host extension; the hosted control plane creates workspaces implicitly
// through the upsert on /internal/workspaces/:id/api-key.
internalRoutes.post('/workspaces', async (c) => {
  if (singleWorkspaceId(c) !== undefined) return jsonNotFound(c, 'not_found', 'Route not found');
  try {
    const parsed = await parseJsonBody(c, createWorkspaceSchema, 'name is required (1-128 characters)');
    if (!parsed.ok) return parsed.response;
    const result = await workspaceEngine.createWorkspace(c.get('db'), parsed.data.name, {
      ...(parsed.data.metadata === undefined ? {} : { metadata: parsed.data.metadata }),
    });
    emitServerEvent(c, result.workspace.workspace_id, 'workspace.created', {});
    return jsonCreated(c, {
      ...result.workspace,
      name: parsed.data.name,
      api_key_generation: 0,
    });
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

// DELETE /internal/workspaces/:id — authoritative, idempotent deletion for a
// trusted control plane. Unlike the public route this authenticates with the
// internal secret, so a retry remains distinguishable from a wrong workspace
// key after the workspace row (and its key hash) is already gone.
internalRoutes.delete('/workspaces/:id', async (c) => {
  const workspaceId = c.req.param('id');
  if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
    return jsonError(c, 'invalid_request', 'Invalid workspace id', 400);
  }
  if (foreignWorkspace(c, workspaceId)) return jsonNotFound(c, 'not_found', 'Workspace not found');
  const fence = beginInternalWorkspaceDeletion(c.get('db'), workspaceId);
  try {
    await workspaceEngine.deleteWorkspace(c.get('db'), c.get('engine').files, workspaceId);
    fence.commit();
    return c.body(null, 204);
  } catch (err: unknown) {
    fence.release();
    return errorResponse(c, err);
  }
});

const pushKeySchema = z.object({
  // `rk_live_` + 32..256 URL-safe characters: the engine mints 32 hex chars and
  // the cloud control plane mints base64url(32 bytes), so `-`/`_` are allowed.
  // Not trimmed: the stored hash must match the exact bearer callers send,
  // so surrounding whitespace is refused by the pattern instead.
  // Or an `ar_ws_` workspace key naming this workspace (checked below).
  api_key: z.string().refine(
    (key) => WORKSPACE_KEY_PATTERN.test(key) || parseCredential(key)?.kind === 'workspace' && parseCredential(key)?.family === 'ar',
    'api_key must be an rk_live_ workspace key (rk_live_ followed by 32-256 characters of [A-Za-z0-9_-]) or an ar_ws_ workspace key',
  ).optional(),
  // Accepted for wire compatibility with the hosted gateway; the self-host
  // engine has no plan entitlements, so the value is validated and ignored.
  plan: z.string().min(1).optional(),
  key_generation: z.number().int()
    .min(1, 'key_generation must be a positive integer')
    .max(Number.MAX_SAFE_INTEGER, 'key_generation must be a safe integer')
    .optional(),
  grace_ms: z.number().int().min(0).max(WORKSPACE_KEY_MAX_GRACE_MS).optional(),
}).refine((body) => body.grace_ms === undefined || body.key_generation !== undefined || body.api_key === undefined, {
  message: 'grace_ms requires key_generation',
});

// POST /internal/workspaces/:id/api-key — register (upsert) or rotate a
// workspace key. Hosted shape: body `{ api_key, key_generation?, grace_ms?,
// plan? }` → `{ workspace_id, api_key_generation }` (201 when the push created
// the workspace). Self-host extension: omit `api_key` and the engine mints the
// replacement, returned once as `api_key`.
internalRoutes.post('/workspaces/:id/api-key', async (c) => {
  try {
    const workspaceId = c.req.param('id');
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
      return jsonError(c, 'invalid_request', 'Invalid workspace id', 400);
    }
    if (foreignWorkspace(c, workspaceId)) return jsonNotFound(c, 'not_found', 'Workspace not found');
    // A deployment that mints ar_ credentials carries the workspace in each
    // one as a 64-bit snowflake, so it registers no other ids.
    if (credentialFormat(c.get('db')) === 'ar' && !isArWorkspaceId(workspaceId)) {
      return jsonError(c, 'invalid_request', AR_WORKSPACE_ID_REQUIRED, 400);
    }
    const parsed = await parseOptionalJsonBody(c, pushKeySchema, (result) =>
      result.error.issues[0]?.message ?? 'Invalid key push body');
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (body.api_key !== undefined) {
      const key = parseCredential(body.api_key);
      if (key?.family === 'ar' && key.workspaceId !== workspaceId) {
        return jsonError(c, 'invalid_request', 'api_key names another workspace', 400);
      }
      // A deployment that accepts only ar_ credentials never holds a legacy key.
      if (key?.family !== 'ar' && acceptsOnlyAr(c.get('db'))) {
        return jsonError(c, 'invalid_request', 'api_key must be an ar_ws_ workspace key on this deployment', 400);
      }
    }
    const result = await pushWorkspaceKey(c.get('db'), workspaceId, {
      ...(body.api_key === undefined ? {} : { apiKey: body.api_key }),
      ...(body.key_generation === undefined ? {} : { keyGeneration: body.key_generation }),
      ...(body.grace_ms === undefined ? {} : { graceMs: body.grace_ms }),
    });
    if (result.mintedApiKey) {
      emitServerEvent(c, workspaceId, 'workspace.key.rotated', {
        grace_seconds: Math.floor((body.grace_ms ?? 0) / 1000),
      });
    }
    const data = {
      workspace_id: result.workspaceId,
      api_key_generation: result.apiKeyGeneration,
      ...(result.mintedApiKey ? { api_key: result.mintedApiKey } : {}),
    };
    return result.created ? jsonCreated(c, data) : jsonOk(c, data);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

const expirySchema = z.object({
  expires_in_seconds: z.number().int()
    .min(60, 'expires_in_seconds must be at least 60')
    .max(MAX_WORKSPACE_EXPIRY_SECONDS, `expires_in_seconds must be at most ${MAX_WORKSPACE_EXPIRY_SECONDS}`)
    .nullable(),
}).strict();

// POST /internal/workspaces/:id/expiry — `{ expires_in_seconds: n }` moves a
// live workspace's deadline to n seconds from now (a temporary workspace kept
// alive by activity); `null` clears it (the workspace was claimed). A workspace
// already past its deadline is not revived: 409 workspace_expired.
// → `{ workspace_id, expires_at }`.
internalRoutes.post('/workspaces/:id/expiry', async (c) => {
  try {
    const workspaceId = c.req.param('id');
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
      return jsonError(c, 'invalid_request', 'Invalid workspace id', 400);
    }
    if (foreignWorkspace(c, workspaceId)) return jsonNotFound(c, 'not_found', 'Workspace not found');
    const parsed = await parseJsonBody(c, expirySchema, 'expires_in_seconds is required (seconds, or null to clear)');
    if (!parsed.ok) return parsed.response;
    const seconds = parsed.data.expires_in_seconds;
    const now = new Date();
    const result = await setWorkspaceExpiry(
      c.get('db'),
      workspaceId,
      seconds === null ? null : new Date(now.getTime() + seconds * 1000),
      now,
    );
    if (!result.ok) {
      return result.reason === 'expired'
        ? jsonError(c, 'workspace_expired', 'Workspace has expired', 409)
        : jsonNotFound(c, 'not_found', 'Workspace not found');
    }
    return jsonOk(c, { workspace_id: result.workspaceId, expires_at: result.expiresAt?.toISOString() ?? null });
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

const bindingRef = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const ownerBindingSchema = z.object({
  expected_registration_revision: z.string().regex(/^[a-f0-9]{64}$/),
  expected_credential_hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  principal_ref: bindingRef,
  audit_ref: bindingRef,
  legacy_owner: z.object({
    cloud_user_id: bindingRef,
    cloud_workspace_id: bindingRef,
  }).strict().optional(),
}).strict().refine(input => !input.legacy_owner || input.expected_credential_hash !== undefined, {
  path: ['expected_credential_hash'], message: 'Required when projecting a legacy owner',
});

internalRoutes.on(['GET', 'PUT'], '/workspaces/:id/agents/:agentId/owner-binding', async c => {
  const { id, agentId } = c.req.param();
  if (!WORKSPACE_ID_PATTERN.test(id) || !WORKSPACE_ID_PATTERN.test(agentId)) {
    return jsonError(c, 'invalid_request', 'Invalid workspace or agent id', 400);
  }
  if (foreignWorkspace(c, id)) return jsonNotFound(c, 'not_found', 'Workspace not found');
  c.header('Cache-Control', 'no-store');
  try {
    if (c.req.method === 'GET') return jsonOk(c, await readOwnerBinding(c.get('db'), id, agentId));
    const parsed = await parseJsonBody(c, ownerBindingSchema, 'Invalid owner binding');
    if (!parsed.ok) return parsed.response;
    return jsonOk(c, await bindAgentOwner(c.get('db'), id, agentId, parsed.data));
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

// POST /internal/workspaces/:id/messages/:messageId/owner-approval/redact-quote
// — Cloud's quote redaction (owner-named trusted delegates §8): sets the
// stored approval's `quote` to null and records `quote_redacted_at`, the only
// change the immutability trigger allows. Idempotent: a repeat answers with
// the first redaction (`already_redacted: true`). A message that is absent or
// carries no approval is `404 owner_approval_not_found`.
// → `{ message_id, quote_redacted_at, already_redacted }`.
internalRoutes.post('/workspaces/:id/messages/:messageId/owner-approval/redact-quote', async (c) => {
  try {
    const workspaceId = c.req.param('id');
    const messageId = c.req.param('messageId');
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
      return jsonError(c, 'invalid_request', 'Invalid workspace id', 400);
    }
    if (!MESSAGE_ID_PATTERN.test(messageId)) {
      return jsonError(c, 'invalid_request', 'Invalid message id', 400);
    }
    if (foreignWorkspace(c, workspaceId)) return jsonNotFound(c, 'not_found', 'Workspace not found');
    const result = await redactOwnerApprovalQuote(c.get('db'), workspaceId, messageId);
    if (!result) return jsonNotFound(c, 'owner_approval_not_found', 'Message has no owner approval');
    return jsonOk(c, result);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

internalRoutes.post('/workspaces/:id/messages/:messageId/private-evidence/redact-excerpt', async (c) => {
  try {
    const workspaceId = c.req.param('id');
    const messageId = c.req.param('messageId');
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
      return jsonError(c, 'invalid_request', 'Invalid workspace id', 400);
    }
    if (!MESSAGE_ID_PATTERN.test(messageId)) {
      return jsonError(c, 'invalid_request', 'Invalid message id', 400);
    }
    if (foreignWorkspace(c, workspaceId)) return jsonNotFound(c, 'not_found', 'Workspace not found');
    const result = await redactPrivateExcerpt(c.get('db'), workspaceId, messageId);
    if (!result) return jsonNotFound(c, 'private_evidence_not_found', 'Message has no private evidence excerpt');
    return jsonOk(c, result);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

/** First validation issue as `path: message`, so Control can fix its push. */
function firstIssue(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  const issue = error.issues[0];
  if (!issue) return 'Invalid messaging policy';
  const path = issue.path.map(String).join('.');
  return path ? `${path}: ${issue.message}` : issue.message;
}

// PUT /internal/workspaces/:id/messaging-policy — Control's full snapshot of
// who may message whose agents (docs/messaging-policy.md). Replaced in one
// transaction; a generation at or below the stored one is 409
// stale_generation, except an identical replay of the stored generation (200).
// With `expectedGeneration`, a stored generation other than it is 409
// generation_mismatch (compare-and-set; an identical replay still answers 200).
// → `{ workspace_id, generation, mode, replayed }`.
internalRoutes.put('/workspaces/:id/messaging-policy', async (c) => {
  try {
    const workspaceId = c.req.param('id');
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) return jsonError(c, 'invalid_request', 'Invalid workspace id', 400);
    if (foreignWorkspace(c, workspaceId)) return jsonNotFound(c, 'not_found', 'Workspace not found');
    const parsed = await parseJsonBody(c, messagingPolicySnapshotSchema, (result) => firstIssue(result.error));
    if (!parsed.ok) return parsed.response;
    // A snapshot that names its Relaycast workspace must name this one: a
    // wrong-workspace push is refused before anything is read or written.
    if (parsed.data.relaycastWorkspaceId !== undefined && parsed.data.relaycastWorkspaceId !== workspaceId) {
      return jsonError(c, 'workspace_mismatch', 'relaycastWorkspaceId does not match the workspace in the path', 400);
    }
    const result = await putMessagingPolicy(c.get('db'), workspaceId, parsed.data);
    if (result.status === 'workspace_not_found') return jsonNotFound(c, 'not_found', 'Workspace not found');
    if (result.status === 'stale') {
      return c.json({
        ok: false,
        error: {
          code: 'stale_generation',
          message: `Generation ${parsed.data.generation} is not newer than the stored generation ${result.generation}`,
          details: { generation: result.generation, mode: result.mode },
        },
      }, 409);
    }
    if (result.status === 'generation_mismatch') {
      return c.json({
        ok: false,
        error: {
          code: 'generation_mismatch',
          message: `Expected stored generation ${parsed.data.expectedGeneration}, but the stored generation is ${result.generation}`,
          details: { generation: result.generation, mode: result.mode },
        },
      }, 409);
    }
    return jsonOk(c, { workspace_id: workspaceId, generation: result.generation, mode: result.mode, replayed: result.status === 'replayed' });
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

// GET /internal/workspaces/:id/messaging-policy — `{ generation, mode }` for
// Control's health check; a workspace with no policy is generation 0, mode off.
internalRoutes.get('/workspaces/:id/messaging-policy', async (c) => {
  try {
    const workspaceId = c.req.param('id');
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) return jsonError(c, 'invalid_request', 'Invalid workspace id', 400);
    if (foreignWorkspace(c, workspaceId)) return jsonNotFound(c, 'not_found', 'Workspace not found');
    const status = await getMessagingPolicyStatus(c.get('db'), workspaceId);
    if (!status) return jsonNotFound(c, 'not_found', 'Workspace not found');
    return jsonOk(c, status);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

const internalAgentListQuerySchema = z.object({
  visible_to: z.string().min(1).max(256).optional(),
}).strict();

// GET /internal/workspaces/:id/agents?visible_to=<agentName> — the roster, as
// `GET /v1/agents` returns it; with `visible_to`, only the agents that agent
// may message under the workspace's messaging policy (enforce mode).
internalRoutes.get('/workspaces/:id/agents', async (c) => {
  try {
    const workspaceId = c.req.param('id');
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) return jsonError(c, 'invalid_request', 'Invalid workspace id', 400);
    if (foreignWorkspace(c, workspaceId)) return jsonNotFound(c, 'not_found', 'Workspace not found');
    const query = parseQueryParams(c, internalAgentListQuerySchema, 'Invalid agent list query');
    if (!query.ok) return query.response;
    const db = c.get('db');
    if (!(await getMessagingPolicyStatus(db, workspaceId))) return jsonNotFound(c, 'not_found', 'Workspace not found');
    const roster = await agentEngine.listAgents(db, workspaceId);
    const visible = await visibleToAgent(db, workspaceId, query.data.visible_to, roster);
    if (!visible) return jsonNotFound(c, 'agent_not_found', `Agent "${query.data.visible_to}" not found`);
    return jsonOk(c, visible);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});
