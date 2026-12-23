import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { FleetNodeTagSchema } from '@relaycast/types';
import type { AppEnv } from '../env.js';
import { requireAuth, requireNodeToken, requireWorkspaceRead, requireWorkspaceKey } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { parseIdempotencyKey } from '../middleware/idempotency.js';
import { registrationAdmission } from '../middleware/admission.js';
import { asCodedError, errorResponse } from '../lib/httpError.js';
import { isSafeExternalUrl } from '../lib/ssrf.js';
import { sha256Hex } from '../lib/crypto.js';
import { isValidStandardWebhookSecret } from '../lib/standardWebhook.js';
import {
  jsonCreated,
  jsonError,
  jsonNotFound,
  jsonNoContent,
  jsonOk,
  parseJsonBody,
  parseOptionalJsonBody,
} from '../lib/httpResponse.js';
import * as nodeEngine from '../engine/node.js';
import { serializeNodeOp, serializeMachineEnroll } from '../engine/nodeLock.js';
import * as actionEngine from '../engine/action.js';
import { sendNodeDeliveriesToAgents } from '../engine/nodeDeliver.js';
import { fanoutToWorkspace } from './fanout.js';
import { runInBackground } from './background.js';
import { sendWebhookEvent } from './webhookOutbox.js';
import { emitServerEvent } from '../lib/serverTelemetry.js';
import { canonicalJson } from '../engine/messageMetadata.js';
import {
  getObserverTokenFromContext,
  normalizeObserverFilters,
  observerAllowsAgent,
} from '../engine/observerToken.js';
import { derivationFamilies, credentialFromHex } from '../auth/credentials.js';
import { ephemeralEventFetch } from '../ports/index.js';

export const nodeRoutes = new Hono<AppEnv>();

const nodeKindSchema = z.enum(['ws', 'http_push', 'poll']);
const nodeRoleSchema = z.enum(['direct', 'broker']);
const deliveryAckModeSchema = z.enum(['on_2xx', 'manual', 'response']);
const headerNameSchema = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/);
const headerValueSchema = z.string().refine((value) => !/[\r\n]/.test(value), 'header values cannot contain CR/LF');
const deliveryAuthSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  z.object({ type: z.literal('bearer'), token: z.string().min(1) }),
  z.object({ type: z.literal('static_headers'), headers: z.record(headerNameSchema, headerValueSchema) }),
  z.object({
    type: z.literal('hmac_sha256'),
    secret: z.string().min(1),
    signature_header: headerNameSchema.default('X-Relaycast-Signature'),
    timestamp_header: headerNameSchema.default('X-Relaycast-Timestamp'),
    signed_payload: z.enum(['body', 'timestamp.body']).default('timestamp.body'),
    encoding: z.literal('hex').default('hex'),
    prefix: z.string().default('sha256='),
    signature_scheme: z.literal('standard-webhooks').optional(),
  }),
]);

const httpDeliverySchema = z.object({
  url: z.url(),
  ack_mode: deliveryAckModeSchema.default('manual'),
  auth: deliveryAuthSchema.default({ type: 'none' }),
  // Opt this node's webhook delivery into the deployment-configured egress proxy
  // (EngineConfig.httpPushProxy). `url` stays the real destination; the engine
  // forwards through the proxy at dispatch time. See dispatchHttpPush.
  use_proxy: z.boolean().optional(),
  /** Explicit receiver opt-in to additive immutable sender intent. */
  reply_intent_v1: z.boolean().optional(),
}).superRefine((delivery, ctx) => {
  if (
    delivery.auth.type === 'hmac_sha256'
    && delivery.auth.signature_scheme === 'standard-webhooks'
    && !isValidStandardWebhookSecret(delivery.auth.secret)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['auth', 'secret'],
      message: 'standard-webhooks requires a whsec_ secret that decodes to 24-64 bytes',
    });
  }
});

const createNodeSchema = z.object({
  node_id: z.string().min(1).optional(),
  name: z.string().min(1),
  // Dedupe key for re-enrollment: a host that keeps no node_id gets a fresh
  // name each boot, and without this every boot minted another roster row.
  machine_id: z.string().min(1).optional(),
  kind: nodeKindSchema.optional(),
  role: nodeRoleSchema.optional(),
  delivery_adapter: z.string().min(1).optional(),
  delivery: z.record(z.string(), z.unknown()).nullable().optional(),
  capabilities: z.array(z.string().min(1)).optional(),
  max_agents: z.number().int().nonnegative().optional(),
  tags: z.array(FleetNodeTagSchema).optional(),
  version: z.string().optional(),
});

const bindAgentSchema = z.object({
  agent_name: z.string().min(1),
  session_ref: z.string().nullable().optional(),
  priority: z.number().int().optional(),
});

const invokeNodeActionSchema = z.object({
  input: z.record(z.string(), z.unknown()).optional(),
});

function normalizeDelivery(kind: z.infer<typeof nodeKindSchema>, delivery: Record<string, unknown> | null | undefined) {
  if (kind !== 'http_push') return delivery ?? null;
  const parsed = httpDeliverySchema.safeParse(delivery ?? {});
  if (!parsed.success) {
    return parsed;
  }
  return parsed.data;
}

function strictExternalUrl(c: Parameters<typeof jsonError>[0]): boolean {
  const environment = c.get('engine').config.environment;
  return environment !== 'test';
}

type NodeAgentBinding = NonNullable<Awaited<ReturnType<typeof nodeEngine.listNodeAgents>>>[number];
type ObserverContext = ReturnType<typeof getObserverTokenFromContext>;

function observerHasAgentFilter(observer: ObserverContext): boolean {
  return Boolean(observer && normalizeObserverFilters(observer.filters).agent_ids?.length);
}

function filterNodeAgentsForObserver(observer: ObserverContext, bindings: NodeAgentBinding[]): NodeAgentBinding[] {
  return bindings.filter((binding) => observerAllowsAgent(observer, binding.agent_id));
}

/** The observer's authorized agent ids, or `undefined` when unfiltered/absent. */
function observerAgentIdsFilter(observer: ObserverContext): string[] | undefined {
  if (!observer) return undefined;
  return normalizeObserverFilters(observer.filters).agent_ids;
}

// POST /v1/nodes - workspace-key enrollment; established rows also require
// proof of the current node token.
nodeRoutes.post('/nodes', requireWorkspaceKey, rateLimit, async (c) => {
  try {
    const parsed = await parseJsonBody(c, createNodeSchema, 'invalid node body');
    if (!parsed.ok) {
      return parsed.response;
    }
    // Machine-keyed enrollment resolves then writes, so concurrent first
    // enrollments of one machine must not interleave between those steps. Only
    // broker requests key on the machine, so only they need the queue: direct
    // hosts stay independent rather than queueing behind each other on a box
    // running many of them.
    const machineId = parsed.data.machine_id;
    const machineKeyed = machineId !== undefined && nodeEngine.requestedNodeRole(parsed.data) === 'broker';
    return machineKeyed
      ? serializeMachineEnroll(c.get('workspace').id, machineId, () => enrollNode(c, parsed.data))
      : enrollNode(c, parsed.data);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

async function enrollNode(c: Context<AppEnv>, data: z.infer<typeof createNodeSchema>): Promise<Response> {
  try {
    const currentNodeToken = c.req.header('X-Relaycast-Node-Token');
    const { key: idempotencyKey, error: idempotencyError } = parseIdempotencyKey(c.req.header('Idempotency-Key'));
    if (idempotencyError) {
      return jsonError(c, 'invalid_idempotency_key', idempotencyError, 400);
    }
    // The key is the only secret a first enrollment's recovery rests on (a
    // rotation also folds in the current token), so both demand real entropy.
    if (idempotencyKey && idempotencyKey.length < 32) {
      return jsonError(
        c,
        'node_rotation_idempotency_key_too_weak',
        'Node enrollment Idempotency-Key must be at least 32 characters and generated with a CSPRNG',
        400,
      );
    }
    const expectedTokenHash = currentNodeToken
      ? await c.get('engine').auth.hashToken(currentNodeToken)
      : undefined;
    const existing = await nodeEngine.resolveNodeForEnroll(
      c.get('db'),
      c.get('workspace').id,
      data,
      expectedTokenHash,
    );
    const kind = data.kind ?? (existing?.kind as z.infer<typeof nodeKindSchema> | undefined) ?? 'ws';
    const role = data.role
      ?? (existing?.role as z.infer<typeof nodeRoleSchema> | undefined)
      ?? (kind === 'ws' || (data.max_agents !== undefined && data.max_agents > 1) ? 'broker' : 'direct');
    const deliveryInput = data.delivery === undefined
      ? existing?.deliveryConfig ?? null
      : data.delivery;
    const delivery = normalizeDelivery(kind, deliveryInput);
    if (delivery && 'success' in delivery && !delivery.success) {
      return jsonError(c, 'invalid_node_delivery', 'invalid node delivery body', 400);
    }
    if (kind === 'http_push') {
      const url = (delivery as { url?: string } | null)?.url;
      if (!url) {
        return jsonError(c, 'invalid_node_delivery', 'http_push nodes require delivery.url', 400);
      }
      const strict = strictExternalUrl(c);
      if (!isSafeExternalUrl(url, { strict, requireHttps: strict })) {
        return jsonError(c, 'unsafe_node_delivery_url', 'delivery.url is not allowed', 400);
      }
    }
    if (role === 'direct' && (data.max_agents ?? existing?.maxAgents ?? 1) !== 1) {
      return jsonError(c, 'direct_node_capacity_exceeded', 'direct nodes can bind at most one agent', 400);
    }
    // A keyed rotation of an established row recovers its replacement; a
    // keyed request without proof is a first enrollment whose minted token is
    // recoverable the same way, seeded by the key alone. A keyed rotation that
    // resolves no row stays an ordinary (unkeyed) create, as before.
    const keyedRecovery = idempotencyKey && (currentNodeToken ? existing !== null : true)
      ? await (async () => {
          const requestDigest = await sha256Hex(canonicalJson(data));
          const replacementDigest = await sha256Hex(canonicalJson(currentNodeToken
            ? ['node-token-rotation-v1', c.get('workspace').id, currentNodeToken, idempotencyKey, requestDigest]
            : ['node-token-enroll-v1', c.get('workspace').id, idempotencyKey, requestDigest]));
          // The token is derived in every family the first attempt may have
          // committed it in, so a retry after a family switch or a keyring
          // rotation still recovers it.
          const db = c.get('db');
          const workspaceId = c.get('workspace').id;
          const families = await derivationFamilies(db, workspaceId);
          return {
            replacementTokens: await Promise.all(families.map((family) =>
              credentialFromHex(db, family.format, 'node', workspaceId, replacementDigest, family.format === 'ar' ? family.tag : undefined))),
            idempotencyKeyHash: await sha256Hex(idempotencyKey),
            requestDigest,
          };
        })()
      : undefined;
    const result = await nodeEngine.createNodeToken(c.get('db'), c.get('workspace').id, {
      ...data,
      kind,
      role,
      delivery: delivery && !('success' in delivery) ? delivery : null,
    }, { expectedTokenHash, keyedRecovery, admitRegistration: registrationAdmission(c) });
    return jsonCreated(c, result);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
}

const nodeStatusSchema = z.enum(['online', 'offline']);

// GET /v1/nodes?capability=&name=&status=&history=&cursor=&limit= - node roster
//
// Default (no `history`): a bare array, matching every caller written before
// this selector existed. `status` selects on liveness in SQL; under a
// liveness authority only checkpoint-recent candidates are probed
// (`status=online` bounds them in SQL; `offline` lists the rest unprobed).
// `status=online` is the server-filtered live-Fleet path a default
// `fleet nodes` call should use. With `status`, `limit` caps the matches.
//
// `history=true`: switches to the bounded, paginated contract
// (`{ nodes, next_cursor }`) for an explicit full-roster read (`--all`).
// `cursor`/`limit` page through it without silent truncation, however many
// historical rows the workspace has retained.
nodeRoutes.get('/nodes', requireWorkspaceRead('nodes:read'), rateLimit, async (c) => {
  try {
    const db = c.get('db');
    const workspace = c.get('workspace');
    const statusRaw = c.req.query('status');
    if (statusRaw !== undefined && !nodeStatusSchema.safeParse(statusRaw).success) {
      return jsonError(c, 'invalid_request', "status must be 'online' or 'offline'", 400);
    }
    const history = c.req.query('history') === 'true';
    const limitRaw = c.req.query('limit');
    const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      return jsonError(c, 'invalid_request', 'limit must be a positive integer', 400);
    }
    const page = await nodeEngine.listNodes(db, workspace.id, {
      capability: c.req.query('capability'),
      name: c.req.query('name'),
      status: statusRaw as 'online' | 'offline' | undefined,
      history,
      cursor: c.req.query('cursor') ?? null,
      limit,
      // Pushed into the same SQL query as every other filter, so hidden nodes
      // are excluded from row selection before the page/cursor is computed —
      // see `observerNodeVisibilityCondition` — instead of one
      // `listNodeAgents` query per roster row followed by an app-side filter.
      observerAgentIds: observerAgentIdsFilter(getObserverTokenFromContext(c)),
    });
    return jsonOk(c, history ? { nodes: page.nodes, next_cursor: page.nextCursor } : page.nodes);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

// GET /v1/nodes/:name/agents - active agent bindings for a node
nodeRoutes.get('/nodes/:name/agents', requireWorkspaceRead('nodes:read'), rateLimit, async (c) => {
  try {
    const result = await nodeEngine.listNodeAgents(c.get('db'), c.get('workspace').id, c.req.param('name'));
    if (!result) {
      return jsonNotFound(c, 'node_not_found', 'Node not found');
    }
    const observer = getObserverTokenFromContext(c);
    const visibleBindings = filterNodeAgentsForObserver(observer, result);
    // Mirror the single-node endpoint: an observer scoped to specific agents
    // must not be able to probe node existence, so hide nodes with no visible
    // bindings behind the same not-found response.
    if (observerHasAgentFilter(observer) && visibleBindings.length === 0) {
      return jsonNotFound(c, 'node_not_found', 'Node not found');
    }
    return jsonOk(c, visibleBindings);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

// POST /v1/nodes/:name/agents - bind an agent to a node delivery host
nodeRoutes.post('/nodes/:name/agents', requireWorkspaceKey, rateLimit, async (c) => {
  try {
    const parsed = await parseJsonBody(c, bindAgentSchema, (failure) => {
      const hasAgentIssue = failure.error.issues.some((issue) => issue.path[0] === 'agent_name');
      return hasAgentIssue ? 'agent_name is required' : 'invalid node agent binding body';
    });
    if (!parsed.ok) {
      return parsed.response;
    }
    const { binding, move } = await nodeEngine.bindAgentToNode(
      c.get('db'),
      c.get('workspace').id,
      c.req.param('name'),
      parsed.data.agent_name,
      {
        session_ref: parsed.data.session_ref,
        priority: parsed.data.priority,
      },
    );
    const response = jsonCreated(c, binding);
    // The response — which carries delivery_ack_seq — must be on the wire
    // before any deliver frame reaches the provider socket: agent.register and
    // agent.recover order their cursor-bearing reply ahead of the ready mark
    // and replay, and a bound agent's drain honors the same ordering.
    runInBackground(
      c,
      Promise.resolve().then(() =>
        nodeEngine.completeBoundAgentDelivery(
          c.get('db'),
          c.get('engine').nodeConnections,
          c.get('workspace').id,
          move,
          c.get('engine'),
        )),
      'bind delivery readiness+replay',
    );
    return response;
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

// DELETE /v1/nodes/:name/agents/:agentName - remove an active node binding
nodeRoutes.delete('/nodes/:name/agents/:agentName', requireWorkspaceKey, rateLimit, async (c) => {
  try {
    const deleted = await nodeEngine.unbindAgentFromNode(
      c.get('db'),
      c.get('workspace').id,
      c.req.param('name'),
      c.req.param('agentName'),
    );
    if (!deleted) {
      return jsonNotFound(c, 'node_agent_binding_not_found', 'Node agent binding not found');
    }
    return jsonNoContent(c);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

// POST /v1/nodes/:node/actions/:name/invoke - node-addressed action invoke
nodeRoutes.post('/nodes/:node/actions/:name/invoke', requireAuth, rateLimit, async (c) => {
  try {
    const db = c.get('db');
    const workspace = c.get('workspace');
    const agent = c.get('agent');
    if (!agent) {
      return jsonError(c, 'agent_token_required', 'Agent token required to invoke actions', 403);
    }
    const node = await nodeEngine.getNodeByName(db, workspace.id, c.req.param('node'));
    if (!node) {
      return jsonNotFound(c, 'node_not_found', 'Node not found');
    }
    const parsed = await parseOptionalJsonBody(c, invokeNodeActionSchema, 'invalid invocation body');
    if (!parsed.ok) {
      return parsed.response;
    }

    const { nodeConnections } = c.get('engine');
    const actionName = c.req.param('name');
    const result = await actionEngine.invokeNodeAction(
      db,
      workspace.id,
      node.id,
      actionName,
      { input: parsed.data.input, caller_id: agent.id, caller_name: agent.name },
      { nodeConnections },
    );

    const eventData = {
      invocation_id: result.invocation_id,
      action_name: result.action_name,
      caller_name: agent.name,
      handler_agent_id: result.handler_agent_id,
      handler_node_id: result.handler_node_id,
    };
    await sendWebhookEvent(c, { type: 'action.invoked', workspaceId: workspace.id, data: eventData });
    emitServerEvent(c, workspace.id, 'action.invoked', {
      action_name: result.action_name,
      invocation_id: result.invocation_id,
      caller_agent_id: agent.id,
    });
    runInBackground(c, fanoutToWorkspace(c, 'action.invoked', eventData), 'fanout action.invoked');
    return jsonCreated(c, result);
  } catch (err: unknown) {
    const error = asCodedError(err);
    if (error.code === 'action_denied') {
      const workspace = c.get('workspace');
      const agent = c.get('agent')!;
      const eventData = { action_name: c.req.param('name'), caller_name: agent.name, error: error.message };
      runInBackground(
        c,
        sendNodeDeliveriesToAgents(
          {
            db: c.get('db'),
            nodeConnections: c.get('engine').nodeConnections,
            environment: c.get('engine').config?.environment,
            httpPushProxy: c.get('engine').config?.httpPushProxy,
            ephemeralEventFetch: ephemeralEventFetch(c.get('engine').config),
            workspaceId: workspace.id,
          },
          {
            agentIds: [agent.id],
            event: 'action.denied',
            eventKey: `${c.req.param('name')}:${agent.id}`,
            data: eventData,
            messageId: c.req.param('name'),
          },
        ),
        'node deliver action.denied',
      );
      await sendWebhookEvent(c, { type: 'action.denied', workspaceId: workspace.id, data: eventData });
      runInBackground(c, fanoutToWorkspace(c, 'action.denied', eventData), 'fanout action.denied');
    }
    return errorResponse(c, error);
  }
});

// DELETE /v1/nodes/:node/providers/:name - remove a provider's attachment + manifest
nodeRoutes.delete('/nodes/:node/providers/:name', requireWorkspaceKey, rateLimit, async (c) => {
  try {
    const db = c.get('db');
    const workspace = c.get('workspace');
    const node = await nodeEngine.getNodeByName(db, workspace.id, c.req.param('node'));
    if (!node) {
      return jsonNotFound(c, 'node_not_found', 'Node not found');
    }
    // Serialize with node-control operations so removal can't race a concurrent
    // register/heartbeat's aggregate recompute.
    const engine = c.get('engine');
    await serializeNodeOp(workspace.id, node.id, () =>
      nodeEngine.deregisterProvider(db, engine.nodeConnections, workspace.id, node.id, c.req.param('name'), engine),
    );
    return jsonNoContent(c);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

const NODE_DELETE_CONFLICTS = {
  node_online: 'Node is online; pass force=true to delete it anyway',
  node_has_actions: 'Node hosts registered actions; pass force=true to delete them with it',
  node_delete_conflict: 'Node changed during deletion; retry',
} as const;

// DELETE /v1/nodes/:name?force= - delete a node by id or name
nodeRoutes.delete('/nodes/:name', requireWorkspaceKey, rateLimit, async (c) => {
  try {
    const db = c.get('db');
    const workspace = c.get('workspace');
    const idOrName = c.req.param('name');
    const node = await nodeEngine.getNodeById(db, workspace.id, idOrName)
      ?? await nodeEngine.getNodeByName(db, workspace.id, idOrName);
    if (!node) {
      return jsonNotFound(c, 'node_not_found', 'Node not found');
    }
    // Serialize with node-control operations so a register/heartbeat in this
    // isolate cannot interleave; the engine's guarded DELETE covers the rest.
    // Only the resolved id crosses the lock: re-resolving the path inside it
    // could pick a different node after a concurrent delete.
    const result = await serializeNodeOp(workspace.id, node.id, () =>
      nodeEngine.deleteNode(db, c.get('engine'), workspace.id, node.id, {
        force: c.req.query('force') === 'true',
      }),
    );
    if (!result.ok) {
      return result.code === 'node_not_found'
        ? jsonNotFound(c, 'node_not_found', 'Node not found')
        : jsonError(c, result.code, NODE_DELETE_CONFLICTS[result.code], 409);
    }
    return jsonOk(c, { id: result.id, name: result.name, deleted: true, cascaded_actions: result.cascadedActions });
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

// GET /v1/nodes/:name - single node roster entry
// GET /v1/node/me - the node a node token belongs to. A service handed the
// token (Cloud, recording who owns a node) proves which node it is without
// holding the workspace key.
nodeRoutes.get('/node/me', requireNodeToken, rateLimit, async (c) => {
  const node = c.get('node')!;
  return jsonOk(c, { id: node.id, name: node.name, workspace_id: c.get('workspace').id });
});

nodeRoutes.get('/nodes/:name', requireWorkspaceRead('nodes:read'), rateLimit, async (c) => {
  try {
    const db = c.get('db');
    const workspace = c.get('workspace');
    const name = c.req.param('name');
    const result = await nodeEngine.getPublicNode(db, workspace.id, name);
    if (!result) {
      return jsonNotFound(c, 'node_not_found', 'Node not found');
    }
    const observer = getObserverTokenFromContext(c);
    if (observerHasAgentFilter(observer)) {
      const bindings = await nodeEngine.listNodeAgents(db, workspace.id, name);
      const visibleBindings = bindings ? filterNodeAgentsForObserver(observer, bindings) : [];
      if (visibleBindings.length === 0) {
        return jsonNotFound(c, 'node_not_found', 'Node not found');
      }
      return jsonOk(c, { ...result, active_agents: visibleBindings.length });
    }
    return jsonOk(c, result);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});
