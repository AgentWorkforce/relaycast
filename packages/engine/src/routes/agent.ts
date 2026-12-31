import { visibleToAgent } from '../engine/messagingPolicy.js';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import {
  AGENT_TOKEN_HASH_PATTERN,
  AgentMetadataInputSchema,
  AgentSkillsInputSchema,
  AgentTypeSchema,
  canonicalizeAgentName,
  CliTypeSchema,
} from '@relaycast/types';
import type { AppEnv } from '../env.js';
import { refuseAgentDeviceToken, requireWorkspaceKey, requireAuth, requireAgentToken, requireSender, requireWorkspaceRead } from '../middleware/auth.js';
import {
  authenticateUnexpired,
  isWorkspaceExpired,
  WORKSPACE_EXPIRED_CODE,
  WORKSPACE_EXPIRED_MESSAGE,
} from '../auth/workspaceExpiry.js';
import { getWorkspaceExpiry } from '../engine/workspace.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { registrationAdmission } from '../middleware/admission.js';
import * as agentEngine from '../engine/agent.js';
import { agentRetentionSchema, retainAgents } from '../engine/agentRetention.js';
import {
  hostedRestoreManifestSchema, planHostedIdentityRestore, prepareHostedIdentityRestore,
  activateHostedIdentityRestore, cancelHostedIdentityRestore, getHostedIdentityRestore,
} from '../engine/hostedIdentityRestore.js';
import * as agentIdentityEngine from '../engine/agentIdentity.js';
import * as agentDeviceEngine from '../engine/agentDevice.js';
import * as nodeEngine from '../engine/node.js';
import * as actionEngine from '../engine/action.js';
import * as directoryEngine from '../engine/directory.js';
import { buildAgentCard } from '../engine/agentCard.js';
import * as sessionEventEngine from '../engine/sessionEvent.js';
import {
  getObserverTokenFromContext,
  observerAllowsAgent,
  observerAllowsCreatedAt,
} from '../engine/observerToken.js';
import { fanoutPresence, fanoutToAgents, fanoutToWorkspace } from './fanout.js';
import { runInBackground } from './background.js';
import { sendWebhookEvent } from './webhookOutbox.js';
import { emitServerEvent } from '../lib/serverTelemetry.js';
import { jsonIdempotentOk, parseIdempotencyKey } from '../middleware/idempotency.js';
import { errorResponse } from '../lib/httpError.js';
import { sha256Hex } from '../lib/crypto.js';
import { D1WriteRetryExhaustedError } from '../lib/d1Retry.js';
import {
  jsonCreated,
  jsonError,
  jsonInvalidRequest,
  jsonNoContent,
  jsonNotFound,
  jsonOk,
  parseJsonBody,
  parseQueryParams,
} from '../lib/httpResponse.js';
import { positiveIntQueryParam } from '../lib/httpQuery.js';
import { agents } from '../db/tables.js';
import { APPROVAL_NOTICE_AGENT_NAME, isEngineOwnedSenderName, WEBHOOK_AGENT_NAME } from '../engine/messageMetadata.js';
import type { EngineDb } from '../ports/database.js';


// The engine owns its sender identities. Editing, deleting or releasing one
// would let a workspace caller change a notice sender's state or identity
// between notices, so these routes refuse the names, as rotate-token does.
function reservedSenderName(c: Context<AppEnv>, name: string) {
  return jsonError(c, 'invalid_agent_name', `Agent name "${name}" is reserved`, 400);
}
export const agentRoutes = new Hono<AppEnv>();

// Explicit operator operation: normal recover/takeover still refuse tombstones.
// Never log request bodies, credential handoffs, before-images or driver errors.
const restoreHandoffSchema = z.object({
  manifest: hostedRestoreManifestSchema,
  manifest_digest: z.string().regex(/^[a-f0-9]{64}$/),
  handoff_secret: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

function restoreError(c: Context<AppEnv>, error: unknown) {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && code.startsWith('restore_')) {
    return jsonError(c, code, 'Hosted identity restore precondition failed', 409);
  }
  return jsonError(c, 'restore_failed', 'Hosted identity restore failed; inspect operation status before retrying', 500);
}

agentRoutes.post('/agents/hosted-restore/plan', requireWorkspaceKey, rateLimit, async c => {
  try {
    const parsed = await parseJsonBody(c, hostedRestoreManifestSchema, 'Invalid restore manifest');
    if (!parsed.ok) return parsed.response;
    const plan = await planHostedIdentityRestore(c.get('db'), c.get('workspace').id, parsed.data);
    return jsonOk(c, plan.preview);
  } catch (error) { return restoreError(c, error); }
});

agentRoutes.post('/agents/hosted-restore/prepare', requireWorkspaceKey, rateLimit, async c => {
  try {
    const parsed = await parseJsonBody(c, restoreHandoffSchema, 'Invalid restore handoff');
    if (!parsed.ok) return parsed.response;
    const input = parsed.data;
    const result = await prepareHostedIdentityRestore(c.get('db'), c.get('workspace').id,
      input.manifest, input.manifest_digest, input.handoff_secret,
      c.req.header('x-relaycast-origin-actor') ?? 'workspace-admin');
    c.header('Cache-Control', 'no-store');
    return jsonOk(c, result);
  } catch (error) { return restoreError(c, error); }
});

agentRoutes.post('/agents/hosted-restore/activate', requireWorkspaceKey, rateLimit, async c => {
  try {
    const parsed = await parseJsonBody(c, restoreHandoffSchema, 'Invalid restore handoff');
    if (!parsed.ok) return parsed.response;
    const input = parsed.data;
    return jsonOk(c, await activateHostedIdentityRestore(c.get('db'), c.get('workspace').id,
      input.manifest, input.manifest_digest, input.handoff_secret));
  } catch (error) { return restoreError(c, error); }
});

agentRoutes.post('/agents/hosted-restore/cancel', requireWorkspaceKey, rateLimit, async c => {
  try {
    const parsed = await parseJsonBody(c, z.object({ operation_id: z.string().uuid(),
      manifest_digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(), 'Invalid restore cancellation');
    if (!parsed.ok) return parsed.response;
    return jsonOk(c, await cancelHostedIdentityRestore(c.get('db'), c.get('workspace').id,
      parsed.data.operation_id, parsed.data.manifest_digest));
  } catch (error) { return restoreError(c, error); }
});

agentRoutes.get('/agents/hosted-restore/:operation_id', requireWorkspaceKey, rateLimit, async c => {
  const operationId = z.string().uuid().safeParse(c.req.param('operation_id'));
  if (!operationId.success) return jsonError(c, 'invalid_request', 'Invalid restore operation ID', 400);
  try {
    c.header('Cache-Control', 'no-store');
    return jsonOk(c, await getHostedIdentityRestore(c.get('db'), c.get('workspace').id, operationId.data));
  } catch (error) { return restoreError(c, error); }
});

// Explicit workspace-admin maintenance; never run implicitly on roster reads.
agentRoutes.post('/agents/retention', requireWorkspaceKey, rateLimit, async (c) => {
  try {
    const parsed = await parseJsonBody(c, agentRetentionSchema, 'invalid agent retention body');
    if (!parsed.ok) return parsed.response;
    const cursor = parsed.data.cursor;
    if (cursor && (cursor.workspace_id !== c.get('workspace').id
      || cursor.cutoff > Math.max(0, Math.floor(Date.now() / 1000) - parsed.data.retention_days * 86400))) {
      return jsonError(c, 'invalid_request', 'Retention cursor does not match workspace or policy', 400);
    }
    return jsonOk(c, await retainAgents(c.get('db'), c.get('workspace').id, parsed.data));
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

const capabilitiesSchema = z.record(z.string(), z.unknown());

const registerAgentSchema = z.object({
  auto_join_general: z.boolean().optional(),
  name: z.string().min(1),
  direct_machine_prefix: z.string().max(40).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
  type: AgentTypeSchema.optional(),
  persona: z.string().optional(),
  metadata: AgentMetadataInputSchema.optional(),
  skills: AgentSkillsInputSchema.optional(),
  capabilities: capabilitiesSchema.optional(),
  recovery_proof_hash: z.string().regex(agentEngine.AGENT_RECOVERY_PROOF_HASH_PATTERN).optional(),
  work_unit_id: z.string().min(1).optional(),
});

const recoverAgentSchema = z.object({
  expected_agent_id: z.string().min(1),
  recovery_proof: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
  session_ref: z.string().min(1).optional(),
  node_id: z.string().min(1).optional(),
});

const recoverDesktopOwnerSchema = z.object({
  expected_agent_id: z.string().min(1).max(128),
  expected_address: z.string().min(1).max(256),
  expected_session_id: z.string().min(1).max(128),
  expected_session_kind: z.string().min(1).max(64).optional(),
  expected_workspace_id: z.string().min(1).max(128),
  cloud_user_id: z.string().min(1).max(128),
  cloud_workspace_id: z.string().min(1).max(128),
});

const takeoverAgentSchema = z.object({
  expected_agent_id: z.string().min(1),
  actor: z.string().min(1),
  reason: z.string().min(1),
  session_ref: z.string().min(1),
  node_id: z.string().min(1),
});

const issueDeviceTokenSchema = z.object({
  agent_id: z.string().min(1),
  device: z.object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(400),
    kind: z.string().min(1),
  }).strict(),
  ttl_seconds: z.number().int().optional(),
}).strict();

const revokeAgentTokenSchema = z.object({
  expected_agent_id: z.string().min(1),
  actor: z.string().min(1),
  reason: z.string().min(1),
  session_ref: z.string().min(1).optional(),
  node_id: z.string().min(1).optional(),
});

const recoveryCredentialSchema = z.object({
  recovery_proof_hash: z.string().regex(agentEngine.AGENT_RECOVERY_PROOF_HASH_PATTERN),
  work_unit_id: z.string().min(1).optional(),
});

const AGENT_STATUSES = ['active', 'idle', 'blocked', 'waiting', 'offline', 'online'] as const;

const updateAgentSchema = z.object({
  status: z.enum(AGENT_STATUSES).optional(),
  persona: z.string().nullable().optional(),
  metadata: AgentMetadataInputSchema.optional(),
  skills: AgentSkillsInputSchema.optional(),
  capabilities: capabilitiesSchema.nullable().optional(),
  /** Write only if the name still belongs to this agent id (a renamed or re-registered name 409s). */
  expected_agent_id: z.string().min(1).optional(),
});

const legacyIdentityClaimSchema = z.object({
  identity_key_hash: z.string().regex(agentEngine.AGENT_IDENTITY_HASH_PATTERN),
});

const RESERVED_AGENT_METADATA_KEYS = new Set([
  agentEngine.AGENT_IDENTITY_METADATA_KEY,
  agentEngine.DESKTOP_OWNER_RECOVERY_AUDIT_KEY,
]);

const sessionEventSchema = z.object({
  type: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).default({}),
});

const spawnAgentSchema = z.object({
  name: z.string().min(1),
  cli: CliTypeSchema,
  task: z.string().min(1),
  channel: z.string().nullable().optional(),
  persona: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const releaseAgentSchema = z.object({
  name: z.string().min(1),
  reason: z.string().nullable().optional(),
  delete_agent: z.boolean().optional(),
  expected_token_hash: z.string().regex(AGENT_TOKEN_HASH_PATTERN).optional(),
});

const exactReleaseAgentSchema = releaseAgentSchema.extend({
  expected_agent_id: z.string().min(1),
});

const listSessionEventsQuerySchema = z.object({
  type: z.string().optional(),
  limit: positiveIntQueryParam({ defaultValue: 100, max: 500 }),
});

function canonicalStatus(status: string): 'active' | 'idle' | 'blocked' | 'waiting' | 'offline' | null {
  if (status === 'online') return 'active';
  if (status === 'active' || status === 'idle' || status === 'blocked' || status === 'waiting' || status === 'offline') {
    return status;
  }
  return null;
}

function bearerToken(header: string | undefined): string | null {
  return header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null;
}

async function identityTargetByName(db: EngineDb, workspaceId: string, name: string) {
  const [target] = await db
    .select({
      id: agents.id,
      name: agents.name,
      workspaceId: agents.workspaceId,
      originNodeId: agents.originNodeId,
      sessionRef: agents.sessionRef,
      tokenHash: agents.tokenHash,
    })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.name, name)));
  return target ?? null;
}

function agentNotFound(c: Parameters<typeof jsonNotFound>[0], name: string) {
  return jsonNotFound(c, 'agent_not_found', `Agent "${name}" not found`);
}

/** Fan an agent status change out to the workspace stream, presence-observing nodes, and webhooks. */
async function fanoutAgentStatus(c: Parameters<typeof runInBackground>[0], agent: { id: string; name: string }, status: string, eventId?: string): Promise<void> {
  const nextStatus = canonicalStatus(status);
  if (!nextStatus) return;
  const eventType = `agent.status.${nextStatus}`;
  const eventData = {
    agent_id: agent.id,
    agent_name: agent.name,
    status: nextStatus,
    ...(eventId ? { event_id: eventId } : {}),
  };
  runInBackground(c, fanoutPresence(c, agent.id, eventType, eventData), `fanout ${eventType}`);
  await sendWebhookEvent(c, {
    type: eventType,
    workspaceId: c.get('workspace').id,
    data: eventData,
  });
}

// GET /v1/agent - resolve the authenticated agent token to its identity
agentRoutes.get(
  '/agent',
  requireAgentToken,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const authAgent = c.get('agent');
      const agent = await agentEngine.getAgentByName(db, workspace.id, authAgent!.name);
      if (!agent) {
        return jsonNotFound(c, 'agent_not_found', 'Authenticated agent not found');
      }
      return jsonOk(c, agent);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// POST /v1/agent/node-token - mint the authenticated agent's direct node token
agentRoutes.post(
  '/agent/node-token',
  requireAgentToken,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const authAgent = c.get('agent')!;
      // Never mint an unbound node token for a device token (fail closed).
      const deviceTokenHash = c.get('agentDevice') ? c.get('agentCredentialHash') : undefined;
      if (c.get('agentDevice') && !deviceTokenHash) {
        return jsonError(c, 'internal_error', 'Could not bind the node token to this device', 500);
      }
      const directNode = await nodeEngine.ensureDirectNodeForAgent(db, workspace.id, authAgent, { online: false });
      if (!directNode) {
        return jsonError(c, 'agent_bound_to_node', 'Agent is explicitly bound to another node', 409);
      }

      const nodeWithToken = await nodeEngine.createNodeToken(db, workspace.id, {
        node_id: directNode.id,
        name: directNode.name,
        kind: 'ws',
        role: 'direct',
        delivery_adapter: 'ws.node.v1',
        delivery: {
          implicit: true,
          agent_id: authAgent.id,
          agent_name: authAgent.name,
        },
        capabilities: [],
        max_agents: 1,
        tags: ['implicit', 'direct'],
        version: 'implicit',
      }, {
        directAgentId: authAgent.id,
        directAgentTokenHash: authAgent.tokenHash,
        // Minted with a device token: bound to it, so it dies with the device.
        ...(deviceTokenHash ? { deviceTokenHash } : {}),
      });

      return jsonOk(c, {
        node_id: nodeWithToken.id,
        node_name: nodeWithToken.name,
        token: nodeWithToken.token,
      });
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// POST /v1/agents - register agent (workspace key required)
agentRoutes.post(
  '/agents',
  requireWorkspaceKey,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const parsed = await parseJsonBody(c, registerAgentSchema, 'name is required');
      if (!parsed.ok) {
        return parsed.response;
      }
      const {
        name,
        direct_machine_prefix: directMachinePrefix,
        type,
        persona,
        metadata,
        skills,
        capabilities,
        auto_join_general: autoJoinGeneral,
        recovery_proof_hash: recoveryProofHash,
        work_unit_id: workUnitId,
      } = parsed.data;
      const nextMetadata = {
        ...(metadata || {}),
        ...(skills ? { skills } : {}),
      };
      if (Object.hasOwn(nextMetadata, agentEngine.DESKTOP_OWNER_RECOVERY_AUDIT_KEY)) {
        return jsonError(c, 'reserved_agent_metadata_key', 'Desktop owner recovery is managed by Relaycast', 400);
      }

      const result = await agentEngine.registerAgent(db, workspace.id, {
        name,
        directMachinePrefix,
        type,
        persona,
        metadata: nextMetadata,
        capabilities,
        autoJoinGeneral,
        recoveryProofHash,
        workUnitId,
        admitRegistration: registrationAdmission(c),
      });
      if (skills?.length) {
        await directoryEngine.syncSourceAgentDirectoryEntry(db, workspace.id, {
          id: result.id,
          name: result.name,
          status: result.status,
          metadata: nextMetadata,
        });
      }
      emitServerEvent(c, workspace.id, 'agent.registered', {
        agent_id: result.id,
        agent_name: result.name,
        agent_type: type ?? 'agent',
      });
      return jsonCreated(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// POST /v1/agent/recovery-credential - enroll/rotate a server-owned verifier
agentRoutes.post(
  '/agent/recovery-credential',
  requireAgentToken,
  rateLimit,
  async (c) => {
    try {
      const parsed = await parseJsonBody(
        c,
        recoveryCredentialSchema,
        'invalid recovery credential body',
      );
      if (!parsed.ok) return parsed.response;
      const deviceRefusal = refuseAgentDeviceToken(c);
      if (deviceRefusal) return deviceRefusal;
      const workspace = c.get('workspace');
      const agent = c.get('agent')!;
      await agentIdentityEngine.enrollRecoveryCredential(c.get('db'), {
        workspaceId: workspace.id,
        agentId: agent.id,
        expectedTokenHash: agent.tokenHash,
      }, {
        verifierHash: parsed.data.recovery_proof_hash,
        workUnitId: parsed.data.work_unit_id,
      });
      return jsonOk(c, { agent_id: agent.id, enrolled: true });
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// POST /v1/agents/:name/recover - explicit self-service identity recovery
agentRoutes.post(
  '/agents/:name/recover',
  rateLimit,
  async (c) => {
    try {
      const parsed = await parseJsonBody(c, recoverAgentSchema, 'invalid agent recovery body');
      if (!parsed.ok) return parsed.response;
      const db = c.get('db');
      const name = c.req.param('name');
      const token = bearerToken(c.req.header('Authorization'));

      let target: Awaited<ReturnType<typeof identityTargetByName>> | null = null;
      let authority: agentIdentityEngine.AgentIdentityAuthority | null = null;
      let actor = '';
      let nodeId: string | null = parsed.data.node_id ?? null;
      let expectedTokenHash: string | null = null;
      let originNodeTokenHash: string | undefined;

      if (parsed.data.recovery_proof) {
        const credential = await agentIdentityEngine.getRecoveryCredentialByProof(
          db,
          parsed.data.recovery_proof,
        );
        if (
          credential
          && credential.agentId === parsed.data.expected_agent_id
          && credential.agentName === name
        ) {
          // A recovery proof is a credential like any other: it must not keep
          // identity recovery available past the workspace deadline (#464).
          const workspace = await getWorkspaceExpiry(db, credential.workspaceId);
          if (workspace && isWorkspaceExpired(workspace)) {
            return jsonError(c, WORKSPACE_EXPIRED_CODE, WORKSPACE_EXPIRED_MESSAGE, 401);
          }
          target = await identityTargetByName(db, credential.workspaceId, name);
          authority = 'work_unit_proof';
          actor = `work_unit:${credential.workUnitId ?? 'proof'}`;
          expectedTokenHash = credential.tokenHash;
        }
      } else if (token) {
        // `sender` is the narrow existing requirement that admits node tokens
        // alongside agent/workspace credentials. Workspace credentials still
        // fail below because they establish neither agent nor origin-node
        // authority; this only makes the explicit origin-node branch reachable.
        const auth = await authenticateUnexpired(c.get('engine').auth, { token, require: 'sender', db });
        if (!auth.ok) {
          if (auth.code === WORKSPACE_EXPIRED_CODE) {
            return jsonError(c, WORKSPACE_EXPIRED_CODE, WORKSPACE_EXPIRED_MESSAGE, 401);
          }
          return jsonError(c, 'agent_recovery_not_authorized', 'Recovery credential was not accepted', 403);
        }
        if (auth.agentDevice) {
          // A device token never recovers (and so never obtains) the shared token.
          return jsonError(c, 'device_token_forbidden', 'A device token cannot manage agent credentials', 403);
        }
        target = await identityTargetByName(db, auth.workspace.id, name);
        if (auth.agent && target?.id === auth.agent.id) {
          authority = 'current_agent_token';
          actor = `agent:${auth.agent.name}`;
          expectedTokenHash = auth.agent.tokenHash;
        } else if (auth.node?.deviceTokenHash) {
          // A device-bound node token never recovers the shared token either.
          return jsonError(c, 'device_token_forbidden', 'A device token cannot manage agent credentials', 403);
        } else if (
          auth.node
          && target?.originNodeId === auth.node.id
          && (!parsed.data.node_id || parsed.data.node_id === auth.node.id)
        ) {
          authority = 'origin_node';
          actor = `node:${auth.node.name}`;
          nodeId = auth.node.id;
          expectedTokenHash = target.tokenHash;
          originNodeTokenHash = auth.node.tokenHash;
        }
      }

      if (
        !target
        || !authority
        || !expectedTokenHash
        || target.id !== parsed.data.expected_agent_id
        || target.name !== name
      ) {
        return jsonError(
          c,
          'agent_recovery_not_authorized',
          'Recovery authority does not match the expected agent identity',
          403,
        );
      }

      let droppedDevices: string[] = [];
      const result = await agentIdentityEngine.rotateAgentIdentity(db, {
        workspaceId: target.workspaceId,
        agentId: target.id,
        agentName: target.name,
      }, {
        authority,
        actor,
        reason: parsed.data.reason ?? 'self-service identity recovery',
        sessionRef: parsed.data.session_ref ?? target.sessionRef,
        nodeId,
        originActor: c.get('originActor'),
      }, 'recover', {
        expectedTokenHash,
        originNodeTokenHash,
        recoveryProofHash: authority === 'work_unit_proof' && parsed.data.recovery_proof
          ? await sha256Hex(parsed.data.recovery_proof)
          : undefined,
        onRevokedDeviceTokens: (hashes) => { droppedDevices = hashes; },
      });
      // Recovery drops the agent's device tokens, and with them any bound node token.
      await disconnectIfBindingDead(c, target.workspaceId, target.id, droppedDevices);
      return jsonOk(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// Restore a historically established owner without rotating the agent's token.
agentRoutes.post('/agents/:name/desktop-owner-recovery', requireWorkspaceKey, rateLimit, async (c) => {
  try {
    const parsed = await parseJsonBody(c, recoverDesktopOwnerSchema, 'invalid Desktop owner recovery body');
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    const workspaceId = c.get('workspace').id;
    if (workspaceId !== body.expected_workspace_id) {
      return jsonError(c, 'desktop_owner_conflict', 'The Desktop registration workspace has changed', 409);
    }
    const result = await agentIdentityEngine.recoverDesktopAgentOwner(c.get('db'), {
      workspaceId,
      agentId: body.expected_agent_id,
      agentName: c.req.param('name'),
    }, {
      address: body.expected_address,
      sessionId: body.expected_session_id,
      // Only an omitted kind means a legacy Codex caller; a stored kind is never defaulted.
      sessionKind: body.expected_session_kind ?? 'codex',
      cloudUserId: body.cloud_user_id,
      cloudWorkspaceId: body.cloud_workspace_id,
    }, c.get('originActor'));
    return jsonOk(c, result);
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});

// POST /v1/agents/:name/takeover - explicit, audited workspace-admin escape hatch
agentRoutes.post(
  '/agents/:name/takeover',
  requireWorkspaceKey,
  rateLimit,
  async (c) => {
    try {
      const parsed = await parseJsonBody(c, takeoverAgentSchema, 'invalid agent takeover body');
      if (!parsed.ok) return parsed.response;
      const db = c.get('db');
      const workspace = c.get('workspace');
      const name = c.req.param('name');
      const canonical = canonicalizeAgentName(name);
      if (canonical === APPROVAL_NOTICE_AGENT_NAME || canonical === WEBHOOK_AGENT_NAME) {
        return jsonError(c, 'invalid_agent_name', `Agent name "${name}" is reserved`, 400);
      }
      const target = await identityTargetByName(db, workspace.id, name);
      if (!target) return agentNotFound(c, name);
      if (target.id !== parsed.data.expected_agent_id) {
        return jsonError(
          c,
          'agent_identity_conflict',
          `Agent "${name}" no longer has expected id "${parsed.data.expected_agent_id}"`,
          409,
        );
      }

      let takenDevices: string[] = [];
      let failedReleases: agentIdentityEngine.FailedReleases = [];
      let failLateReleases = async (): Promise<agentIdentityEngine.FailedReleases> => [];
      const result = await agentIdentityEngine.takeOverAgentIdentity(db, {
        workspaceId: workspace.id,
        agentId: target.id,
        agentName: target.name,
      }, {
        actor: parsed.data.actor,
        reason: parsed.data.reason,
        sessionRef: parsed.data.session_ref,
        nodeId: parsed.data.node_id,
        originActor: c.get('originActor'),
      }, {
        onRevokedDeviceTokens: (hashes) => { takenDevices = hashes; },
        onFailedReleases: (rows, failLate) => { failedReleases = rows; failLateReleases = failLate; },
      });
      await disconnectIfBindingDead(c, workspace.id, target.id, takenDevices);
      try {
        // The last frame the former holder's direct node socket gets.
        await fanoutToAgents(c, [target.id], 'agent.identity_taken_over', {
          agent_id: target.id,
          agent_name: target.name,
          actor: parsed.data.actor,
          reason: parsed.data.reason,
          session_ref: parsed.data.session_ref,
          node_id: parsed.data.node_id,
          audit_id: result.audit_id,
        });
      } finally {
        await disconnectDirectNode(c, workspace.id, target.id);
      }
      await reportFailedReleases(c, workspace.id, failedReleases, failLateReleases);
      emitServerEvent(c, workspace.id, 'agent.identity.taken.over', {
        agent_id: target.id,
        agent_name: target.name,
        audit_id: result.audit_id,
      });
      return jsonOk(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

/**
 * Close the person's direct-node sockets that were opened with a device token
 * that is no longer live, so that device loses node transport at once, not at
 * its next heartbeat. `killed` are the device-token hashes this operation
 * revoked, replaced or deleted. A host that tracks open sockets in memory also
 * sweeps the others it holds whose device is gone (expired). Each socket is
 * judged by the token that opened it, never by the node row's current
 * binding; the person's other devices and unbound sockets stay. A host with
 * no per-socket binding cannot tell which socket belonged to the revoked
 * device, so any device-invalidating mutation (or a dead row binding) closes
 * the whole direct node. Best-effort: node auth already refuses those tokens.
 */
async function disconnectIfBindingDead(
  c: Context<AppEnv>,
  workspaceId: string,
  agentId: string,
  killed: readonly string[] = [],
): Promise<void> {
  await agentDeviceEngine.disconnectDeadNodeDeviceSockets(
    c.get('db'),
    c.get('engine').nodeConnections,
    workspaceId,
    nodeEngine.directNodeIdForAgent(agentId),
    killed,
  );
}

/** Close every socket of an agent's direct node: its token was fenced or its row deleted. */
async function disconnectDirectNode(c: Context<AppEnv>, workspaceId: string, agentId: string): Promise<void> {
  await agentDeviceEngine.disconnectFencedNode(
    c.get('engine').nodeConnections, workspaceId, nodeEngine.directNodeIdForAgent(agentId));
}

/**
 * After an identity change closed the direct node's sockets: fail a release
 * sent to them in between, then notify every failed release's caller. The
 * identity change has committed, so a failure here must not hide its result.
 */
async function reportFailedReleases(
  c: Context<AppEnv>,
  workspaceId: string,
  failed: agentIdentityEngine.FailedReleases,
  failLate: () => Promise<agentIdentityEngine.FailedReleases>,
): Promise<void> {
  const late = await failLate().catch((err) => {
    console.warn('[agent.identity] late release settlement failed', { workspaceId, error: String(err) });
    return [];
  });
  await actionEngine.emitFailedInvocationEffects(c.get('engine'), workspaceId, [...failed, ...late]);
}

// POST /v1/agents/:name/device-tokens - mint (or re-mint) one device's token
// for a person agent. Workspace key only; the token is shown once.
agentRoutes.post(
  '/agents/:name/device-tokens',
  requireWorkspaceKey,
  rateLimit,
  async (c) => {
    try {
      const parsed = await parseJsonBody(c, issueDeviceTokenSchema, 'invalid device token body');
      if (!parsed.ok) return parsed.response;
      const workspace = c.get('workspace');
      const result = await agentDeviceEngine.issueAgentDeviceToken(c.get('db'), workspace.id, c.req.param('name'), {
        expectedAgentId: parsed.data.agent_id,
        device: parsed.data.device,
        ttlSeconds: parsed.data.ttl_seconds,
      });
      // A re-mint replaces the device's token, and with it any node token it bound.
      const { replacedTokenHash, ...minted } = result;
      await disconnectIfBindingDead(c, workspace.id, result.agent_id, replacedTokenHash ? [replacedTokenHash] : []);
      return jsonCreated(c, minted);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// DELETE /v1/agents/:name/device-tokens/:device_id - revoke one device's token
// at once. Workspace key only; revoking an absent device is a no-op.
agentRoutes.delete(
  '/agents/:name/device-tokens/:device_id',
  requireWorkspaceKey,
  rateLimit,
  async (c) => {
    try {
      const workspace = c.get('workspace');
      const revoked = await agentDeviceEngine.revokeAgentDeviceToken(
        c.get('db'), workspace.id, c.req.param('name'), c.req.param('device_id'));
      if (revoked) await disconnectIfBindingDead(c, workspace.id, revoked.agentId, [revoked.tokenHash]);
      return jsonOk(c, { revoked: Boolean(revoked) });
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// POST /v1/agents/:name/revoke-token - immediate compromise response
agentRoutes.post(
  '/agents/:name/revoke-token',
  requireWorkspaceKey,
  rateLimit,
  async (c) => {
    try {
      const parsed = await parseJsonBody(c, revokeAgentTokenSchema, 'invalid token revocation body');
      if (!parsed.ok) return parsed.response;
      const db = c.get('db');
      const workspace = c.get('workspace');
      const name = c.req.param('name');
      const target = await identityTargetByName(db, workspace.id, name);
      if (!target) return agentNotFound(c, name);
      if (target.id !== parsed.data.expected_agent_id) {
        return jsonError(
          c,
          'agent_identity_conflict',
          `Agent "${name}" no longer has expected id "${parsed.data.expected_agent_id}"`,
          409,
        );
      }
      let failedReleases: agentIdentityEngine.FailedReleases = [];
      let failLateReleases = async (): Promise<agentIdentityEngine.FailedReleases> => [];
      const result = await agentIdentityEngine.revokeAgentIdentityTokens(db, {
        workspaceId: workspace.id,
        agentId: target.id,
        agentName: target.name,
      }, {
        actor: parsed.data.actor,
        reason: parsed.data.reason,
        sessionRef: parsed.data.session_ref,
        nodeId: parsed.data.node_id,
        originActor: c.get('originActor'),
      }, {
        onRevokedDeviceTokens: agentDeviceEngine.forgetDeviceLiveness,
        onFailedReleases: (rows, failLate) => { failedReleases = rows; failLateReleases = failLate; },
      });
      await disconnectDirectNode(c, workspace.id, target.id);
      await reportFailedReleases(c, workspace.id, failedReleases, failLateReleases);
      emitServerEvent(c, workspace.id, 'agent.token.revoked', {
        agent_id: target.id,
        agent_name: target.name,
        audit_id: result.audit_id,
      });
      return jsonOk(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// GET /v1/agents - list agents
const AGENT_NAME_LOOKUP_MAX = 100;

/**
 * Answer with a weak validator so a client polling an unchanged roster gets a
 * bodiless 304. The roster is still read; only its transfer and decode are
 * skipped.
 */
async function jsonOkWithEtag<T>(c: Context, data: T) {
  const body = JSON.stringify({ ok: true, data });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  const etag = `W/"${[...new Uint8Array(digest).slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('')}"`;
  c.header('ETag', etag);
  c.header('Cache-Control', 'private, no-cache');
  const presented = c.req.header('If-None-Match');
  if (presented && presented.split(',').some(tag => tag.trim() === etag || tag.trim() === '*')) {
    return c.body(null, 304);
  }
  return c.body(body, 200, { 'Content-Type': 'application/json' });
}

const agentListQuerySchema = z.object({
  status: z.string().optional(),
  include_stale: z.enum(['0', '1']).transform(value => value === '1').optional(),
  include_metadata: z.enum(['0', '1']).transform(value => value === '1').optional(),
  // Only the agents this agent may message (messaging policy, enforce mode).
  visible_to: z.string().min(1).max(256).optional(),
});

agentRoutes.get(
  '/agents',
  requireWorkspaceRead('agents:read', { allowAgent: false, allowNode: false }),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const query = parseQueryParams(c, agentListQuerySchema, 'Invalid agent list query');
      if (!query.ok) return query.response;
      // `?names=a&names=b` looks up those agents in one read, instead of one
      // `GET /v1/agents/:name` each. Repeated, not comma-separated: agent
      // names may contain commas.
      const names = c.req.queries('names');
      if (names !== undefined) {
        if (query.data.status !== undefined || query.data.include_stale !== undefined) {
          return jsonInvalidRequest(c, 'names cannot be combined with status or include_stale');
        }
        if (names.length > AGENT_NAME_LOOKUP_MAX || names.some(name => name.length === 0)) {
          return jsonInvalidRequest(c, `names takes 1 to ${AGENT_NAME_LOOKUP_MAX} non-empty names`);
        }
      }
      const observer = getObserverTokenFromContext(c);
      const agents = (await agentEngine.listAgents(db, workspace.id, query.data.status, {
        includeStale: query.data.include_stale,
        includeMetadata: query.data.include_metadata,
        names: names && [...new Set(names)],
      }))
        .filter((agent) => observerAllowsAgent(observer, agent.id));
      const visible = await visibleToAgent(db, workspace.id, query.data.visible_to, agents);
      if (!visible) return agentNotFound(c, query.data.visible_to!);
      return jsonOkWithEtag(c, visible);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// GET /v1/agents/:name - get agent by name
agentRoutes.get(
  '/agents/:name',
  requireWorkspaceRead('agents:read', { allowAgent: false, allowNode: false }),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const name = c.req.param('name');
      const agent = await agentEngine.getAgentByName(db, workspace.id, name);
      if (!agent) {
        return agentNotFound(c, name);
      }
      if (!observerAllowsAgent(getObserverTokenFromContext(c), agent.id)) {
        return agentNotFound(c, name);
      }
      return jsonOk(c, agent);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// GET /v1/agents/:name/card - the agent's A2A agent card (camelCase, per the A2A spec)
agentRoutes.get(
  '/agents/:name/card',
  requireWorkspaceRead('agents:read', { allowAgent: false, allowNode: false }),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const name = c.req.param('name');
      const agent = await agentEngine.getAgentByName(db, workspace.id, name);
      if (
        !agent
        || agent.status === agentEngine.RELEASED_AGENT_STATUS
        || !observerAllowsAgent(getObserverTokenFromContext(c), agent.id)
      ) {
        return agentNotFound(c, name);
      }
      return jsonOk(c, buildAgentCard(agent, workspace.name, new URL(c.req.url).origin));
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// PATCH /v1/agents/:name - update agent
agentRoutes.patch(
  '/agents/:name',
  requireWorkspaceKey,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const name = c.req.param('name');
      if (isEngineOwnedSenderName(name)) return reservedSenderName(c, name);
      const parsed = await parseJsonBody(c, updateAgentSchema, 'invalid agent update body');
      if (!parsed.ok) {
        return parsed.response;
      }
      const existing = await agentEngine.getAgentByName(db, workspace.id, name);
      if (!existing) {
        return agentNotFound(c, name);
      }

      const body = parsed.data;
      if (body.expected_agent_id !== undefined && existing.id !== body.expected_agent_id) {
        return jsonError(
          c,
          'agent_identity_changed',
          `Agent "${name}" no longer has expected id "${body.expected_agent_id}"`,
          409,
        );
      }
      const reservedMetadataKey = body.metadata
        ? Object.keys(body.metadata).find((key) => RESERVED_AGENT_METADATA_KEYS.has(key))
        : undefined;
      if (reservedMetadataKey) {
        return jsonError(
          c,
          'reserved_agent_metadata_key',
          `Agent metadata key "${reservedMetadataKey}" is managed by Relaycast and cannot be updated through the generic agent endpoint`,
          400,
        );
      }
      const nextMetadata = body.metadata !== undefined || body.skills !== undefined
        ? {
          ...(existing.metadata || {}),
          ...(body.metadata || {}),
          ...(body.skills ? { skills: body.skills } : body.skills === undefined ? {} : { skills: [] }),
        }
        : undefined;

      // By id: the merged metadata above was built from this exact row, so a
      // delete-and-recreate under the same name must not receive it.
      const updated = await agentEngine.updateAgentById(db, workspace.id, existing.id, {
        status: body.status,
        persona: body.persona,
        metadata: nextMetadata,
        metadataPatch: body.metadata ?? {},
        capabilities: body.capabilities,
      });
      if (!updated) {
        return agentNotFound(c, name);
      }
      if (body.metadata !== undefined || body.skills !== undefined || body.status !== undefined) {
        await directoryEngine.syncSourceAgentDirectoryEntry(db, workspace.id, {
          id: updated.id,
          name: updated.name,
          status: updated.status,
          metadata: updated.metadata ?? {},
        });
      }
      if (body.status !== undefined) {
        // `updated.status` is derived presence. A stale `last_seen` reports
        // offline even when the caller wrote `active`; the event must match.
        await fanoutAgentStatus(c, updated, updated.status);
      }
      emitServerEvent(c, workspace.id, 'agent.updated', {
        agent_name: name,
        changed_status: typeof body?.status === 'string',
        changed_persona: typeof body?.persona === 'string',
      });
      return jsonOk(c, updated);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// PATCH /v1/agents/:name/legacy-identity - atomically claim a pre-gate identity
agentRoutes.patch(
  '/agents/:name/legacy-identity',
  requireWorkspaceKey,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const name = c.req.param('name');
      if (isEngineOwnedSenderName(name)) return reservedSenderName(c, name);
      const parsed = await parseJsonBody(
        c,
        legacyIdentityClaimSchema,
        'invalid legacy identity claim body',
      );
      if (!parsed.ok) {
        return parsed.response;
      }

      const updated = await agentEngine.claimLegacyAgentIdentity(
        db,
        workspace.id,
        name,
        parsed.data.identity_key_hash,
      );
      if (!updated) {
        const existing = await agentEngine.getAgentByName(db, workspace.id, name);
        if (!existing) {
          return agentNotFound(c, name);
        }
        if (Object.prototype.hasOwnProperty.call(
          existing.metadata ?? {},
          agentEngine.AGENT_IDENTITY_METADATA_KEY,
        )) {
          return jsonError(
            c,
            'agent_identity_already_claimed',
            `Agent "${name}" already has an identity_key and cannot be reclaimed through the legacy path`,
            409,
          );
        }
        if (existing.status !== 'offline') {
          return jsonError(
            c,
            'agent_not_offline',
            `Agent "${name}" is not offline and cannot be reclaimed through the legacy path`,
            409,
          );
        }
        return jsonError(
          c,
          'agent_identity_claim_conflict',
          `Agent "${name}" changed while its legacy identity was being claimed; retry only after verifying its current state`,
          409,
        );
      }

      await directoryEngine.syncSourceAgentDirectoryEntry(db, workspace.id, {
        id: updated.id,
        name: updated.name,
        status: updated.status,
        metadata: updated.metadata ?? {},
      });
      emitServerEvent(c, workspace.id, 'legacy.identity.claimed', {
        agent_name: name,
      });
      return jsonOk(c, updated);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// DELETE /v1/agents/:name - delete agent
agentRoutes.delete(
  '/agents/:name',
  requireWorkspaceKey,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const name = c.req.param('name');
      if (isEngineOwnedSenderName(name)) return reservedSenderName(c, name);
      const deleted = await agentEngine.deleteAgent(db, workspace.id, name, {
        // Its direct node row is gone with its device tokens; close the exact
        // tombstoned agent's direct-node sockets as soon as deletion commits.
        onDeleted: (agentId) => disconnectDirectNode(c, workspace.id, agentId),
      });
      if (!deleted) {
        return agentNotFound(c, name);
      }
      emitServerEvent(c, workspace.id, 'agent.deleted', {
        agent_name: name,
      });
      return jsonNoContent(c);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// POST /v1/agents/spawn - request a node to spawn an agent
agentRoutes.post(
  '/agents/spawn',
  requireAuth,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const callerAgent = c.get('agent');
      const callerNode = c.get('node');
      const parsed = await parseJsonBody(c, spawnAgentSchema, (failure) => {
        const hasNameIssue = failure.error.issues.some((issue) => issue.path[0] === 'name');
        const hasCliIssue = failure.error.issues.some((issue) => issue.path[0] === 'cli');
        const hasTaskIssue = failure.error.issues.some((issue) => issue.path[0] === 'task');
        return hasNameIssue
          ? 'name is required'
          : hasCliIssue
            ? `cli must be one of: ${CliTypeSchema.options.join(', ')}`
            : hasTaskIssue
              ? 'task is required'
              : 'invalid spawn request';
      });
      if (!parsed.ok) {
        return parsed.response;
      }
      const { name, cli, task, channel, persona, model, metadata } = parsed.data;

      const input = {
        name,
        cli,
        task,
        channel: channel ?? null,
        persona: persona ?? null,
        model: model ?? null,
        metadata: model ? { ...(metadata ?? {}), model } : metadata ?? {},
      };
      const result = await actionEngine.invokeAction(
        db,
        workspace.id,
        'spawn',
        {
          input,
          caller_id: callerAgent?.id,
          caller_name: callerAgent?.name ?? callerNode?.name ?? 'workspace',
        },
        { nodeConnections: c.get('engine').nodeConnections },
      );

      const eventData = {
        invocation_id: result.invocation_id,
        action_name: result.action_name,
        caller_name: callerAgent?.name ?? callerNode?.name ?? 'workspace',
        handler_agent_id: result.handler_agent_id,
        handler_node_id: result.handler_node_id,
      };

      await sendWebhookEvent(c, {
        type: 'action.invoked',
        workspaceId: workspace.id,
        data: eventData,
      });
      emitServerEvent(c, workspace.id, 'action.invoked', {
        action_name: result.action_name,
        invocation_id: result.invocation_id,
        caller_agent_id: callerAgent?.id ?? null,
      });

      return jsonCreated(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// POST /v1/agents/:name/events - harness emits a session event
agentRoutes.post(
  '/agents/:name/events',
  requireAuth,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const name = c.req.param('name');

      const parsed = await parseJsonBody(c, sessionEventSchema, 'type is required');
      if (!parsed.ok) {
        return parsed.response;
      }

      const { type, payload } = parsed.data;

      const { key: idempotencyKey, error: idempotencyError } = parseIdempotencyKey(c.req.header('Idempotency-Key'));
      if (idempotencyError) return jsonError(c, 'invalid_idempotency_key', idempotencyError, 400);

      if (!sessionEventEngine.isValidEventType(type)) {
        return jsonError(c, 'invalid_event_type', `Unknown event type: ${type}`, 400);
      }

      const agentRecord = await agentEngine.getAgentByName(db, workspace.id, name);
      if (!agentRecord) {
        return agentNotFound(c, name);
      }

      // Agent tokens may only post events for themselves
      const callerAgent = c.get('agent');
      if (callerAgent && callerAgent.id !== agentRecord.id) {
        return jsonError(c, 'forbidden', 'Agent token can only post events for itself', 403);
      }

      // Validate status events before writing — reject early so no orphan row is created
      const VALID_STATUSES = new Set(['active', 'idle', 'blocked', 'waiting', 'offline', 'online']);
      if (type.startsWith('status.')) {
        const resolved = sessionEventEngine.resolveStatusFromEvent(type);
        const fromPayload = typeof payload.status === 'string' ? payload.status : undefined;
        const newStatus = resolved ?? fromPayload;

        if (!newStatus) {
          return jsonError(c, 'invalid_request', 'status.changed event requires payload.status', 400);
        }
        if (!VALID_STATUSES.has(newStatus)) {
          return jsonError(c, 'invalid_request', `Invalid status value: "${newStatus}". Must be one of: ${[...VALID_STATUSES].join(', ')}`, 400);
        }
      }

      const recorded = idempotencyKey
        ? await sessionEventEngine.recordSessionEventWithIdempotency(
          db,
          workspace.id,
          agentRecord.id,
          { type, payload },
          idempotencyKey,
        )
        : await sessionEventEngine.recordSessionEvent(db, workspace.id, agentRecord.id, { type, payload });
      const { event, replayed, pendingStatusApplication } = recorded;

      // Apply the agent status mutation and durably mark it complete as one
      // atomic unit (see `applyStatusEventEffect`). `pendingStatusApplication`
      // is true both for a fresh event and for a replay whose status write
      // never completed (crash between the durable event claim and the agent
      // update) — either way this finishes the interrupted mutation instead
      // of returning 201 against a stale agent row.
      let statusApplied = false;
      if (pendingStatusApplication && type.startsWith('status.')) {
        const resolved = sessionEventEngine.resolveStatusFromEvent(type);
        const newStatus = resolved ?? (payload.status as string);
        const effect = await sessionEventEngine.applyStatusEventEffect(
          db,
          workspace.id,
          agentRecord.id,
          event.id,
          newStatus,
        );
        statusApplied = effect.mutated;
      }
      if (statusApplied) {
        const resolved = sessionEventEngine.resolveStatusFromEvent(type);
        const newStatus = resolved ?? (payload.status as string);
        const eventType = type === 'status.changed' ? 'agent.status.changed' : `agent.status.${canonicalStatus(newStatus) ?? newStatus}`;
        const eventData = {
          agent_id: agentRecord.id,
          agent_name: name,
          status: canonicalStatus(newStatus) ?? newStatus,
          event_id: event.id,
          payload,
        };
        runInBackground(c, fanoutPresence(c, agentRecord.id, eventType, eventData), `fanout ${eventType}`);
        await sendWebhookEvent(c, {
          type: eventType,
          workspaceId: workspace.id,
          data: eventData,
        });
      }

      if (!replayed && !type.startsWith('status.')) {
        const { type: _sessionEventType, ...eventWithoutType } = event;
        const eventData = { agent_name: name, ...eventWithoutType };
        runInBackground(c, fanoutToWorkspace(c, `harness.${type}`, eventData), `fanout harness.${type}`);
        await sendWebhookEvent(c, {
          type: `harness.${type}`,
          workspaceId: workspace.id,
          data: eventData,
        });
      }

      return jsonIdempotentOk(c, { status: 201, data: event, replayed });
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// GET /v1/agents/:name/events - list session events for an agent
agentRoutes.get(
  '/agents/:name/events',
  requireWorkspaceRead('activity:read', { allowAgent: false, allowNode: false }),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const name = c.req.param('name');
      const parsed = parseQueryParams(c, listSessionEventsQuerySchema, 'Invalid agent event query');
      if (!parsed.ok) {
        return parsed.response;
      }
      const { type, limit } = parsed.data;

      const agent = await agentEngine.getAgentByName(db, workspace.id, name);
      if (!agent) {
        return agentNotFound(c, name);
      }
      const observer = getObserverTokenFromContext(c);
      if (!observerAllowsAgent(observer, agent.id)) {
        return agentNotFound(c, name);
      }

      const events = await sessionEventEngine.listSessionEvents(db, workspace.id, agent.id, {
        type,
        limit,
      });

      return jsonOk(c, events.filter((event) => observerAllowsCreatedAt(observer, event.created_at)));
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// POST /v1/agents/release - request a node to release an agent
agentRoutes.post(
  '/agents/release',
  requireAuth,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const callerAgent = c.get('agent');
      const callerNode = c.get('node');
      const parsed = await parseJsonBody(c, releaseAgentSchema, 'name is required');
      if (!parsed.ok) {
        return parsed.response;
      }
      const { name, reason, delete_agent, expected_token_hash } = parsed.data;
      if (isEngineOwnedSenderName(name)) return reservedSenderName(c, name);

      const input = {
        name,
        reason: reason ?? null,
        delete_agent: delete_agent === true,
        ...(expected_token_hash ? { expected_token_hash } : {}),
      };
      const result = await actionEngine.dispatchAgentRelease(
        db,
        workspace.id,
        {
          input,
          caller_id: callerAgent?.id,
          caller_name: callerAgent?.name ?? callerNode?.name ?? 'workspace',
        },
        {
          nodeConnections: c.get('engine').nodeConnections,
          completionDeps: c.get('engine'),
        },
      );

      const eventData = {
        invocation_id: result.invocation_id,
        action_name: result.action_name,
        caller_name: callerAgent?.name ?? callerNode?.name ?? 'workspace',
        handler_agent_id: result.handler_agent_id,
        handler_node_id: result.handler_node_id,
      };

      await sendWebhookEvent(c, {
        type: 'action.invoked',
        workspaceId: workspace.id,
        data: eventData,
      });
      emitServerEvent(c, workspace.id, 'action.invoked', {
        action_name: result.action_name,
        invocation_id: result.invocation_id,
        caller_agent_id: callerAgent?.id ?? null,
      });

      return jsonCreated(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// POST /v1/agents/release-exact - durable, immutable-identity release reconciliation.
//
// This intentionally does not alter the legacy name-only route. A broker that
// has lost its local process handle must opt into the stricter contract and
// persist this idempotency key before it starts retrying.
agentRoutes.post(
  '/agents/release-exact',
  requireSender,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const callerAgent = c.get('agent');
      const callerNode = c.get('node');
      const parsed = await parseJsonBody(c, exactReleaseAgentSchema, 'name and expected_agent_id are required');
      if (!parsed.ok) return parsed.response;
      if (isEngineOwnedSenderName(parsed.data.name)) return reservedSenderName(c, parsed.data.name);

      const { key: idempotencyKey, error: idempotencyError } = parseIdempotencyKey(c.req.header('Idempotency-Key'));
      if (idempotencyError) return jsonError(c, 'invalid_idempotency_key', idempotencyError, 400);
      if (!idempotencyKey) return jsonError(c, 'idempotency_key_required', 'Idempotency-Key is required for exact agent release', 400);
      if (callerAgent?.id === parsed.data.expected_agent_id && parsed.data.delete_agent === true) {
        return jsonError(c, 'agent_self_release_requires_workspace_key', 'Self-release with delete_agent requires a workspace or node credential', 400);
      }

      const result = await actionEngine.dispatchAgentRelease(
        db,
        workspace.id,
        {
          input: {
            name: parsed.data.name,
            reason: parsed.data.reason ?? null,
            delete_agent: parsed.data.delete_agent === true,
            expected_agent_id: parsed.data.expected_agent_id,
            ...(parsed.data.expected_token_hash ? { expected_token_hash: parsed.data.expected_token_hash } : {}),
          },
          // A workspace key has no agent FK. Keep the audit caller null while
          // the separate durable scope below owns its idempotency namespace.
          caller_id: callerAgent?.id,
          caller_name: callerAgent?.name ?? callerNode?.name ?? 'workspace',
        },
        {
          nodeConnections: c.get('engine').nodeConnections,
          completionDeps: c.get('engine'),
          idempotencyKey,
          idempotencyActorId: callerAgent?.id ?? callerNode?.id ?? 'workspace-key',
        },
      );
      const replayed = actionEngine.wasInvocationReplayed(result);
      if (!replayed) {
        await sendWebhookEvent(c, {
          type: 'action.invoked',
          workspaceId: workspace.id,
          data: {
            invocation_id: result.invocation_id,
            action_name: result.action_name,
            caller_name: callerAgent?.name ?? callerNode?.name ?? 'workspace',
            handler_agent_id: result.handler_agent_id,
            handler_node_id: result.handler_node_id,
          },
        });
      }
      return jsonIdempotentOk(c, { status: 201, data: result, replayed });
    } catch (err: unknown) {
      if (err instanceof D1WriteRetryExhaustedError) {
        // The storage layer has already spent its bounded retry budget. An
        // exact keyed operation is safe to retry only after this delay.
        c.header('Retry-After', '1');
        return jsonError(c, 'database_overloaded', 'Release database is temporarily overloaded', 503);
      }
      return errorResponse(c, err);
    }
  },
);
