/**
 * `/internal/*`: the admin API a trusted control plane calls (self-host).
 *
 * Enabled only when `RELAYCAST_INTERNAL_SECRET` is set; otherwise every route
 * answers the generic 404 so the surface is indistinguishable from a gateway
 * that has none. Callers authenticate with `Authorization: Bearer <secret>`,
 * compared in constant time. The gateway owns the routes a workspace id does
 * not yet exist for (create: it mints the id and tag); the rest go to that
 * workspace's actor, which validates the same secret itself.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  INTERNAL_CAPABILITIES,
  MESSAGING_POLICY_MAX_BODY_BYTES,
  deriveInternalWorkspaceCreateKey,
  deriveKeyedWorkspaceId,
  generateWorkspaceId,
  internalCapabilities,
  parseArCredential,
  parseIdempotencyKey,
} from '@relaycast/engine/gateway';
import { WorkspaceMetadataSchema, isArWorkspaceId } from '@relaycast/types';
import type { GatewayContext } from './context.js';
import { REQUEST_ID_HEADER, bearerToken, constantTimeEqual, readBody, sendActorResponse, sendError, sendJson, toActorRequest } from './http.js';
import { MAX_IMPORT_BODY_BYTES } from '@relaycast/engine/gateway';
import { BOOTSTRAP_PROOF_HEADER, IDEMPOTENCY_KEY_HEADER, isWorkspaceIdTaken } from './workspaceId.js';

/**
 * The engine's own capability document, which the gateway serves with
 * `create_idempotency` set when a workspace bootstrap secret is configured
 * (keyed internal creates derive from it; without it they are 503).
 */
export { INTERNAL_CAPABILITIES };

const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const WORKSPACE_ROUTE = /^\/internal\/workspaces\/([^/]+)(\/api-key|\/expiry|\/messaging-policy|\/agents|\/messages\/[^/]+\/owner-approval\/redact-quote)?$/;
const IMPORT_ROUTE = /^\/internal\/workspaces\/([^/]+)\/import$/;
/** Admin bodies are small; this is not the upload cap. */
const MAX_INTERNAL_BODY_BYTES = 64 * 1024;
/** The engine's cap: every valid messaging policy snapshot fits (MESSAGING_POLICY_LIMITS). */
const MAX_MESSAGING_POLICY_BODY_BYTES = MESSAGING_POLICY_MAX_BODY_BYTES;

const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(128),
  metadata: WorkspaceMetadataSchema.optional(),
}).strict();

/** A path segment percent-decoded, or undefined when the encoding is malformed (a 400, not a 500). */
function decodePathSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/** The `api_key` string of a key-push body, when the body is JSON with one; the actor validates the rest. */
function pushedWorkspaceKey(body: Buffer): string | undefined {
  try {
    const json = JSON.parse(body.toString('utf8')) as { api_key?: unknown } | null;
    return typeof json?.api_key === 'string' ? json.api_key : undefined;
  } catch {
    return undefined;
  }
}

export interface InternalRequest {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  requestId: string;
  signal: AbortSignal;
  /** Reports the workspace the request turned out to concern, for the access log. */
  setWorkspace: (workspaceId: string) => void;
}

/** Serve one `/internal/*` request. Actor failures propagate to the caller's 502 handling. */
export async function handleInternal(ctx: GatewayContext, { req, res, url, requestId, signal, setWorkspace }: InternalRequest): Promise<void> {
  const expected = ctx.config.internalSecret;
  if (!expected) return sendError(res, 404, 'not_found', 'Route not found');
  const presented = bearerToken(req) ?? '';
  if (!constantTimeEqual(presented, expected)) return sendError(res, 401, 'unauthorized', 'Invalid internal token');

  const path = url.pathname;
  if (req.method === 'GET' && path === '/internal/capabilities') {
    return sendJson(res, 200, {
      ok: true,
      data: internalCapabilities({ create: true, createIdempotency: Boolean(ctx.config.workspaceBootstrapSecret) }),
    });
  }

  if (req.method === 'POST' && path === '/internal/workspaces') {
    const raw = await readBody(req, MAX_INTERNAL_BODY_BYTES);
    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      return sendError(res, 400, 'invalid_json', 'Malformed JSON in request body');
    }
    const parsed = createWorkspaceSchema.safeParse(json);
    if (!parsed.success) return sendError(res, 400, 'invalid_request', 'name is required (1-128 characters)');
    // Older gateways sent the raw key to a public anonymous binding.
    // It has no origin marker, so falling back to it could return a public
    // workspace to the control plane. Always use the internal scope here.
    const header = req.headers[IDEMPOTENCY_KEY_HEADER];
    const { key: callerKey, error: keyError } = parseIdempotencyKey(Array.isArray(header) ? header.join(', ') : header);
    if (keyError !== undefined) return sendError(res, 400, 'invalid_idempotency_key', keyError);
    const bootstrapSecret = ctx.config.workspaceBootstrapSecret;
    let idempotencyKey: string | undefined;
    let workspaceId: string;
    if (callerKey === undefined) {
      workspaceId = generateWorkspaceId();
    } else {
      if (!bootstrapSecret) {
        return sendError(res, 503, 'workspace_create_idempotency_unavailable', 'Workspace create idempotency is not configured on this deployment');
      }
      const { bindingKey, actorKey } = await deriveInternalWorkspaceCreateKey(bootstrapSecret, callerKey);
      idempotencyKey = actorKey;
      workspaceId = await deriveKeyedWorkspaceId(bootstrapSecret, bindingKey);
    }
    const keyed = idempotencyKey !== undefined;
    setWorkspace(workspaceId);
    const body = JSON.stringify({
      name: parsed.data.name,
      ...(parsed.data.metadata === undefined ? {} : { metadata: parsed.data.metadata }),
    });
    // The actor serves the synthesized create on its public route, whose
    // engine asks an anonymous keyed create for proof when the deployment
    // requires it; the gateway holds the same secret and proves it itself.
    const proof = keyed && ctx.config.workspaceBootstrapProofRequired ? bootstrapSecret : undefined;
    const request = {
      method: 'POST',
      url: `${url.origin}/v1/workspaces`,
      headers: [
        ['host', url.host],
        ['content-type', 'application/json'],
        [REQUEST_ID_HEADER, requestId],
        ...(idempotencyKey === undefined ? [] : [[IDEMPOTENCY_KEY_HEADER, idempotencyKey] as [string, string]]),
        ...(proof === undefined ? [] : [[BOOTSTRAP_PROOF_HEADER, proof] as [string, string]]),
      ] as [string, string][],
      body,
    };
    let response = await ctx.actors.create(workspaceId, request, await ctx.credentialTags.tag(workspaceId), { signal });
    if (!keyed && isWorkspaceIdTaken(response)) {
      // Two replicas minted the same snowflake in one millisecond: once more under a fresh one.
      workspaceId = generateWorkspaceId();
      setWorkspace(workspaceId);
      response = await ctx.actors.create(workspaceId, request, await ctx.credentialTags.tag(workspaceId), { signal });
    }
    return sendActorResponse(res, response);
  }

  // A migration import step (relaycast-migrate import): the actor for an
  // existing workspace id, empty until the import fills it. The gateway signs
  // the id's routing tag, as for a create; the actor validates the body.
  const importMatch = req.method === 'POST' ? IMPORT_ROUTE.exec(path) : null;
  if (importMatch) {
    const workspaceId = decodePathSegment(importMatch[1]);
    if (workspaceId === undefined || !isArWorkspaceId(workspaceId)) {
      return sendError(res, 400, 'invalid_request', 'Workspace ids on this deployment are 64-bit snowflakes');
    }
    setWorkspace(workspaceId);
    const raw = await readBody(req, MAX_IMPORT_BODY_BYTES);
    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      return sendError(res, 400, 'invalid_json', 'Malformed JSON in request body');
    }
    const response = await ctx.actors.importData(workspaceId, body, await ctx.credentialTags.tag(workspaceId), { signal });
    return sendActorResponse(res, response);
  }

  const match = WORKSPACE_ROUTE.exec(path);
  if (match) {
    const isDelete = req.method === 'DELETE' && match[2] === undefined;
    const isKeyPush = req.method === 'POST' && match[2] === '/api-key';
    const isExpiry = req.method === 'POST' && match[2] === '/expiry';
    // Cloud's owner-approval quote redaction; the actor validates the message id.
    const isRedaction = req.method === 'POST' && match[2]?.startsWith('/messages/') === true;
    // Control's messaging policy push and health read, and the roster it asks
    // for one agent (`?visible_to=`); the actor validates them.
    const isMessagingPolicy = (req.method === 'PUT' || req.method === 'GET') && match[2] === '/messaging-policy';
    const isRoster = req.method === 'GET' && match[2] === '/agents';
    if (isDelete || isKeyPush || isExpiry || isRedaction || isMessagingPolicy || isRoster) {
      const workspaceId = decodePathSegment(match[1]);
      if (workspaceId === undefined || !WORKSPACE_ID_PATTERN.test(workspaceId)) return sendError(res, 400, 'invalid_request', 'Invalid workspace id');
      // A workspace actor's id is a 64-bit snowflake (the engine refuses any
      // other), so no actor is spawned for a malformed id.
      if (!isArWorkspaceId(workspaceId)) {
        return sendError(res, 400, 'invalid_request', 'Workspace ids on this deployment are 64-bit snowflakes');
      }
      setWorkspace(workspaceId);
      const body = req.method === 'POST' || req.method === 'PUT'
        ? await readBody(req, isMessagingPolicy ? MAX_MESSAGING_POLICY_BODY_BYTES : MAX_INTERNAL_BODY_BYTES)
        : null;
      if (isKeyPush && body) {
        // A pushed `ar_ws_` key becomes the workspace's credential, and the
        // actor keeps its tag as the workspace's routing tag when the push
        // creates the workspace: only a tag this keyring signed may get there,
        // or every later credential the actor mints would be refused here.
        const pushed = pushedWorkspaceKey(body);
        if (pushed !== undefined) {
          const key = parseArCredential(pushed);
          if (key && key.workspaceId === workspaceId && !(await ctx.credentialTags.verify(pushed))) {
            return sendError(res, 400, 'invalid_request', 'api_key carries a routing tag this deployment did not issue');
          }
        }
      }
      // The Authorization header travels with the request: the actor checks the same secret.
      const response = await ctx.actors.handle(workspaceId, toActorRequest(req, url, body, requestId), { signal });
      return sendActorResponse(res, response);
    }
  }

  return sendError(res, 404, 'not_found', 'Route not found');
}
