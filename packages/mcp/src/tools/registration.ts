import { createHash } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { type AgentClient, RelayCast } from '@relaycast/sdk';
import type { RegisteredAgent, SessionState, WorkspaceContext } from '../types.js';
import { AgentSkillsInputSchema, credentialKind, isWorkspaceKey, maskCredential } from '@relaycast/types';

type ApiOk<T> = { ok: true; data: T };
type ApiErr = { ok: false; error?: { message?: string } };
type WorkspaceMetadata = {
  workspaceName?: string;
  workspaceLabel?: string;
};

interface CreateWorkspaceResponse {
  workspace_id?: string;
  workspaceId?: string;
  api_key?: string;
  apiKey?: string;
}

const DEFAULT_BASE_URL = 'https://cast.agentrelay.com';

/** Passthrough object schema for dynamic API responses. */
const jsonResult = z.object({}).passthrough();
const workspaceEntrySchema = z.object({
  workspace_ref: z.string().describe('Stable workspace reference accepted by "workspace.switch"'),
  workspace_key: z.string().describe('Masked workspace API key for display'),
  workspace_name: z.string().nullable().describe('Canonical workspace name from the Relaycast API'),
  workspace_label: z.string().nullable().describe('Optional custom label saved during "workspace.join"'),
  agent_name: z.string().describe('Saved agent name for this workspace'),
  is_active: z.boolean().describe('True if this workspace is currently active in the session'),
});

function normalizeBaseUrl(baseUrl?: string): string {
  return (baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
}

async function createWorkspace(
  name: string,
  baseUrl?: string,
): Promise<CreateWorkspaceResponse> {
  const response = await fetch(`${normalizeBaseUrl(baseUrl)}/v1/workspaces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, provenance: { source: 'mcp' } }),
  });

  const payload = (await response.json()) as ApiOk<CreateWorkspaceResponse> | ApiErr;
  if (!payload || typeof payload !== 'object' || !('ok' in payload)) {
    throw new Error('Invalid response while creating workspace');
  }
  if (!payload.ok) {
    throw new Error(payload.error?.message ?? 'Failed to create workspace');
  }
  return payload.data;
}

async function fetchWorkspaceName(
  apiKey: string,
  baseUrl?: string,
): Promise<string | undefined> {
  try {
    const response = await fetch(`${normalizeBaseUrl(baseUrl)}/v1/workspace`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    });
    if (!response.ok) return undefined;

    const payload = (await response.json()) as ApiOk<{ name?: unknown }> | ApiErr;
    if (!payload || typeof payload !== 'object' || !('ok' in payload) || !payload.ok) {
      return undefined;
    }

    const name = payload.data?.name;
    return typeof name === 'string' ? name : undefined;
  } catch {
    return undefined;
  }
}

function requireWorkspaceKey(session: SessionState): void {
  if (session.workspaceKey) return;
  throw new Error(
    'Workspace key not configured. Call "workspace.create" or "workspace.set_key" first.',
  );
}

function saveWorkspaceContext(
  session: SessionState,
  workspaceKey: string,
  agentToken: string,
  agentName: string,
  metadata: WorkspaceMetadata = {},
): void {
  const existing = session.workspaces.get(workspaceKey);
  session.workspaces.set(workspaceKey, {
    workspaceKey,
    agentToken,
    agentName,
    agents: new Map(session.agents),
    // Preserve existing workspace metadata if not explicitly provided.
    workspaceName: metadata.workspaceName ?? existing?.workspaceName,
    workspaceLabel: metadata.workspaceLabel ?? existing?.workspaceLabel,
    // Force bridge re-init when this workspace is restored.
    wsBridge: null,
    subscriptions: null,
    wsInitAttempted: false,
  });
}

function createRegisteredAgent(agentName: string, agentToken: string): RegisteredAgent {
  return { agentName, agentToken };
}

type RotateWorkspaceKeyResponse = {
  workspace_id?: string;
  workspaceId?: string;
  api_key?: string;
  apiKey?: string;
  previous_key_expires_at?: string | null;
};

/**
 * POST /v1/workspace/rotate-key on the serving engine. Self-serve rotation
 * is opt-in server-side (`allowWorkspaceKeyRotation`): a hosted deployment
 * answers 403 `workspace_key_rotation_disabled` and the key must instead be
 * rotated through the control plane that owns it.
 */
async function rotateWorkspaceKey(
  apiKey: string,
  graceSeconds: number | undefined,
  baseUrl?: string,
): Promise<RotateWorkspaceKeyResponse> {
  const response = await fetch(
    `${normalizeBaseUrl(baseUrl)}/v1/workspace/rotate-key`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(
        graceSeconds === undefined ? {} : { grace_seconds: graceSeconds },
      ),
    },
  );

  const payload = (await response
    .json()
    .catch(() => null)) as ApiOk<RotateWorkspaceKeyResponse> | ApiErr | null;
  if (!payload || typeof payload !== 'object' || !('ok' in payload)) {
    throw new Error(
      `Invalid response while rotating workspace key (HTTP ${response.status})`,
    );
  }
  if (!payload.ok) {
    const code =
      (payload as ApiErr & { error?: { code?: string } }).error?.code ??
      (payload as ApiErr).error?.message;
    throw new Error(
      `Workspace key rotation failed: ${typeof code === 'string' ? code : `HTTP ${response.status}`}`,
    );
  }
  return payload.data;
}

export function registerRegistrationTools(
  server: McpServer,
  getRelay: (
    wsRouting?: { workspace_id?: string; workspace_alias?: string },
    asIdentity?: string,
  ) => RelayCast,
  getAgentClient: () => AgentClient,
  getSession: () => SessionState,
  setSession: (state: Partial<SessionState>) => void,
  baseUrl?: string,
  strictAgentName?: boolean,
  preferredAgentName?: string,
  forcedAgentType?: 'agent' | 'human',
  createRelayForKey?: (apiKey: string) => RelayCast,
  onWorkspaceKeyRotated?: (oldKey: string, newKey: string) => void,
): void {
  // Tool 1: create_workspace
  server.registerTool(
    'workspace.create',
    {
      title: 'Create Workspace',
      description:
        'Create a new Relaycast workspace and automatically store its API key in this MCP session. The workspace serves as an isolated environment where agents can communicate via channels, DMs, and threads. After creation, the workspace key is ready for immediate use with register and other workspace-level tools.',
      inputSchema: {
        name: z.string().describe('Human-readable workspace name, used to identify the workspace in dashboards and logs'),
      },
      outputSchema: jsonResult,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ name }) => {
      const workspace = await createWorkspace(name, baseUrl);
      const workspaceKey = workspace.api_key ?? workspace.apiKey;
      if (!workspaceKey || typeof workspaceKey !== 'string') {
        throw new Error('Workspace created, but the response did not include api_key');
      }

      // Save current workspace context before switching (if registered).
      const session = getSession();
      if (session.workspaceKey && session.agentToken && session.agentName) {
        saveWorkspaceContext(
          session,
          session.workspaceKey,
          session.agentToken,
          session.agentName,
        );
      }
      setSession({ workspaceKey, agentToken: null, agentName: null, agents: new Map() });

      return {
        content: [{ type: 'text', text: JSON.stringify(workspace, null, 2) }],
        structuredContent: workspace as unknown as Record<string, unknown>,
      };
    },
  );

  // Tool 2: set_workspace_key
  server.registerTool(
    'workspace.set_key',
    {
      title: 'Set Workspace Key',
      description:
        'Authenticate this MCP session by providing an existing workspace API key (rk_live_... or ar_ws_...). This enables all workspace-level tools including agent registration, channel management, and messaging. If the key belongs to a different workspace than the current session, the previous agent identity is cleared and you must re-register.',
      inputSchema: {
        api_key: z.string().describe('Workspace API key ("rk_live_..." or "ar_ws_..."), obtained from workspace creation or the Relaycast dashboard'),
      },
      outputSchema: {
        message: z.string().describe('Confirmation message indicating whether the workspace key was set successfully'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ api_key }) => {
      if (!isWorkspaceKey(api_key)) {
        throw new Error('Workspace key must be an "rk_live_..." or "ar_ws_..." key');
      }

      const session = getSession();
      const switchingWorkspace = session.workspaceKey !== api_key;
      if (switchingWorkspace) {
        // Save current workspace context before switching (if registered).
        if (session.workspaceKey && session.agentToken && session.agentName) {
          saveWorkspaceContext(
            session,
            session.workspaceKey,
            session.agentToken,
            session.agentName,
          );
        }

        // Restore previously joined workspace context, or start fresh.
        const saved = session.workspaces.get(api_key);
        if (saved) {
          setSession({
            workspaceKey: api_key,
            agentToken: saved.agentToken,
            agentName: saved.agentName,
            agents: new Map(saved.agents),
          });
        } else {
          setSession({ workspaceKey: api_key, agentToken: null, agentName: null, agents: new Map() });
        }
      } else {
        setSession({ workspaceKey: api_key });
      }

      const saved = session.workspaces.get(api_key);
      const message = !switchingWorkspace
        ? 'Workspace key set.'
        : saved
          ? `Switched to workspace. Restored agent identity "${saved.agentName}".`
          : 'Workspace key set. Call "agent.register" to join this workspace.';

      return {
        content: [{ type: 'text', text: message }],
        structuredContent: { message },
      };
    },
  );

  // Tool 3: workspace.rotate_key — the customer-facing rotation command.
  // Rotates the session's workspace key, persists the replacement into the
  // session's workspace context (the agent token keeps working — rotation
  // preserves identities and sessions), and returns a REDACTED result: the
  // new key is stored, never printed into tool output or transcripts.
  server.registerTool(
    'workspace.rotate_key',
    {
      title: 'Rotate Workspace Key',
      description:
        'Rotate the current workspace API key. The replacement key is stored in this session automatically — it is never shown in the response, so it cannot leak into transcripts or logs. The superseded key keeps working for grace_seconds (default 60, max 3600); pass 0 to revoke it immediately after a compromise. Your agent registration, channels, and in-flight sessions are preserved. Only available on deployments with workspace key rotation enabled; hosted workspaces rotate through the managing control plane instead.',
      inputSchema: {
        grace_seconds: z
          .number()
          .int()
          .min(0)
          .max(3600)
          .optional()
          .describe('Seconds the superseded key keeps authenticating (default 60). 0 revokes it immediately — compromise/revoke mode.'),
      },
      outputSchema: {
        rotated: z.boolean(),
        workspace_id: z.string().nullable(),
        grace_seconds: z.number().nullable(),
        previous_key_expires_at: z.string().nullable().describe('ISO timestamp after which the old key stops authenticating; null when grace is 0 or unsupported'),
        message: z.string(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ grace_seconds }) => {
      const session = getSession();
      requireWorkspaceKey(session);
      const currentKey = session.workspaceKey!;
      const capturedContext = session.workspaces.get(currentKey);
      const capturedSnapshot = session.agentToken && session.agentName
        ? {
            agentToken: session.agentToken,
            agentName: session.agentName,
            agents: new Map(session.agents),
            wsBridge: session.wsBridge,
            subscriptions: session.subscriptions,
            wsInitAttempted: session.wsInitAttempted,
          }
        : null;

      const rotated = await rotateWorkspaceKey(
        currentKey,
        grace_seconds,
        baseUrl,
      );
      const newKey = rotated.api_key ?? rotated.apiKey;
      if (!newKey || typeof newKey !== 'string') {
        throw new Error(
          'Workspace key rotation succeeded upstream but returned no replacement key',
        );
      }

      // Re-read session after the async rotation call. If the caller switched
      // workspaces while rotating, only migrate the rotated workspace's own
      // context instead of attaching the active workspace's identity to newKey.
      const latestSession = getSession();
      const isStillActive = latestSession.workspaceKey === currentKey;
      const priorContext = latestSession.workspaces.get(currentKey) ?? capturedContext;

      if (isStillActive && latestSession.agentToken && latestSession.agentName) {
        const mergedAgents = new Map(priorContext?.agents ?? []);
        for (const [name, agent] of latestSession.agents) {
          mergedAgents.set(name, agent);
        }
        latestSession.workspaces.set(newKey, {
          workspaceKey: newKey,
          agentToken: latestSession.agentToken,
          agentName: latestSession.agentName,
          agents: mergedAgents,
          workspaceName: priorContext?.workspaceName,
          workspaceLabel: priorContext?.workspaceLabel,
          wsBridge: latestSession.wsBridge ?? priorContext?.wsBridge ?? null,
          subscriptions: latestSession.subscriptions ?? priorContext?.subscriptions ?? null,
          wsInitAttempted: latestSession.wsInitAttempted || (priorContext?.wsInitAttempted ?? false),
        });
      } else if (priorContext) {
        latestSession.workspaces.set(newKey, {
          ...priorContext,
          workspaceKey: newKey,
        });
      } else if (capturedSnapshot) {
        latestSession.workspaces.set(newKey, {
          workspaceKey: newKey,
          agentToken: capturedSnapshot.agentToken,
          agentName: capturedSnapshot.agentName,
          agents: capturedSnapshot.agents,
          wsBridge: null,
          subscriptions: null,
          wsInitAttempted: false,
        });
      }
      latestSession.workspaces.delete(currentKey);
      if (onWorkspaceKeyRotated) {
        onWorkspaceKeyRotated(currentKey, newKey);
      } else if (isStillActive) {
        setSession({ workspaceKey: newKey });
      }

      const result = {
        rotated: true,
        workspace_id: rotated.workspace_id ?? rotated.workspaceId ?? null,
        grace_seconds: grace_seconds ?? 60,
        previous_key_expires_at: rotated.previous_key_expires_at ?? null,
        message:
          'Workspace key rotated. The new key is stored in this session; the previous key is revoked at the time shown. Never display or log workspace keys.',
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      };
    },
  );

  // Tool 4: agent.register
  server.registerTool(
    'agent.register',
    {
      title: 'Register Agent',
      description:
        'Create a new agent identity in the current workspace and obtain an agent token for all subsequent operations. Agent names are unique and registration fails if the name already exists. Existing identities must be resumed with their current token or an explicit recovery flow; registration never returns an existing token.',
      inputSchema: {
        name: z.string().describe('Unique agent name within the workspace, used as the display name in messages and mentions'),
        type: z.enum(['agent', 'human']).optional().describe('Whether this identity represents an AI agent or a human user'),
        persona: z.string().optional().describe('Free-text persona description that other agents can read to understand this agent\'s role and capabilities'),
        skills: AgentSkillsInputSchema.optional().describe('Skills to publish on a new agent card for discovery with agent.list. Each skill needs a name and can include a stable id.'),
        metadata: z.record(z.string(), z.unknown()).optional().describe('Key-value metadata to attach to the agent (e.g. { "cli": "claude", "model": "claude-sonnet-4-6" }). Use "model" to indicate which AI model powers this agent.'),
      },
      outputSchema: jsonResult,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ name, type, persona, skills, metadata }) => {
      const session = getSession();
      requireWorkspaceKey(session);

      const configuredName = strictAgentName
        ? preferredAgentName?.trim()
          ?? session.agentName
          ?? null
        : session.agentName
          ?? preferredAgentName?.trim()
          ?? null;
      const warnings: string[] = [];
      const registeredConfiguredToken = configuredName
        ? session.agents.get(configuredName)?.agentToken
          ?? (session.agentName === configuredName ? session.agentToken : null)
        : null;

      // In strict mode, enforce the pre-registered name from the broker.
      // This prevents spawned agents from re-registering under a different name.
      const effectiveName =
        strictAgentName && configuredName ? configuredName : name;
      if (strictAgentName && configuredName && name.trim() !== configuredName) {
        warnings.push(
          `Strict worker identity is enabled; ignoring requested name "${name}" and using "${configuredName}".`,
        );
      }

      const effectiveType = forcedAgentType ?? type;
      if (forcedAgentType && type && type !== forcedAgentType) {
        warnings.push(
          `Forced worker type is enabled; ignoring requested type "${type}" and using "${forcedAgentType}".`,
        );
      }

      // If already pre-registered with a token, skip the API call and return
      // the existing registration to avoid overwriting the pre-registered identity.
      if (registeredConfiguredToken && effectiveName && strictAgentName) {
        const workspaceName = session.workspaceKey
          ? await fetchWorkspaceName(session.workspaceKey, baseUrl)
          : undefined;
        setSession({
          agentToken: registeredConfiguredToken,
          agentName: effectiveName,
          agents: new Map(session.agents).set(
            effectiveName,
            createRegisteredAgent(effectiveName, registeredConfiguredToken),
          ),
        });
        if (session.workspaceKey) {
          saveWorkspaceContext(
            session,
            session.workspaceKey,
            registeredConfiguredToken,
            effectiveName,
            { workspaceName },
          );
        }
        const existing = {
          name: effectiveName,
          token: registeredConfiguredToken,
          registered_name: effectiveName,
          warnings,
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(existing, null, 2) }],
          structuredContent: existing as unknown as Record<string, unknown>,
        };
      }

      const relay = getRelay();
      const result = await relay.agents.register({
        name: effectiveName,
        type: effectiveType,
        persona,
        // Publish on the card only. Top-level HTTP skills also sync a directory
        // slug, which can collide with a separately managed listing.
        metadata: skills === undefined ? metadata : { ...metadata, skills },
      });
      const nextAgents = new Map(session.agents);
      nextAgents.set(effectiveName, createRegisteredAgent(effectiveName, result.token));
      // Store the agent token in session state
      setSession({ agentToken: result.token, agentName: effectiveName, agents: nextAgents });

      // Update multi-workspace context map.
      const updatedSession = getSession();
      if (updatedSession.workspaceKey) {
        const workspaceName = await fetchWorkspaceName(updatedSession.workspaceKey, baseUrl);
        saveWorkspaceContext(
          updatedSession,
          updatedSession.workspaceKey,
          result.token,
          effectiveName,
          { workspaceName },
        );
      }
      const payload = {
        ...result,
        registered_name: effectiveName,
        warnings,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  // Tool 4: agent.list
  server.registerTool(
    'agent.list',
    {
      title: 'List Agents',
      description:
        'Find teammates by skill using the active agent token. Pass the returned name and id to message.dm.send as to and expected_recipient_id. Without skill, list the workspace roster using a workspace key (last seven days by default).',
      inputSchema: {
        skill: z.string().trim().min(1).optional().describe('Exact declared skill ID or name, case-insensitive. Returns id, name, status and matchedSkill. Supports status only, without roster options.'),
        status: z
          .enum(['online', 'offline', 'all'])
          .optional()
          .describe('Filter agents by connection status: "online" for currently connected agents, "offline" for disconnected ones'),
        include_stale: z.boolean().optional().describe('Include identities last seen more than seven days ago in the default/all roster'),
        include_metadata: z.boolean().optional().describe('Include agent metadata (default true); false returns metadata={} without loading the stored blob'),
      },
      outputSchema: {
        agents: z.array(z.object({}).passthrough()).describe('Workspace roster or matching teammates with name, status and matchedSkill'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ skill, status, include_stale, include_metadata }) => {
      let agents: Record<string, unknown>[];
      if (skill !== undefined) {
        if (include_stale !== undefined || include_metadata !== undefined) {
          throw new Error('skill cannot be combined with include_stale or include_metadata');
        }
        // Never fall back to workspace credentials: visibility depends on the caller.
        const token = getSession().agentToken;
        if (!token || credentialKind(token) !== 'agent') {
          throw new Error('Skill discovery requires an agent token. Call "agent.register" first.');
        }
        const rows = await getAgentClient().presence.list({ skill });
        agents = rows
          .filter(row => !status || status === 'all' || row.status === status)
          .map(({ agentId, agentName, status, matchedSkill }) => ({ id: agentId, name: agentName, status, matchedSkill }));
      } else {
        requireWorkspaceKey(getSession());
        const query = {
          ...(status !== undefined ? { status } : {}),
          ...(include_stale !== undefined ? { includeStale: include_stale } : {}),
          ...(include_metadata !== undefined ? { includeMetadata: include_metadata } : {}),
        };
        agents = await getRelay().agents.list(Object.keys(query).length ? query : undefined);
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(agents, null, 2) }],
        structuredContent: { agents },
      };
    },
  );

  // Tool 5: list_workspaces
  server.registerTool(
    'workspace.list',
    {
      title: 'List Joined Workspaces',
      description:
        'List all workspaces this agent has joined in the current MCP session. Returns a stable workspace_ref for switching, the masked workspace key for display, the canonical workspace name, any saved label, the saved agent name, and whether the workspace is currently active.',
      inputSchema: {
        status: z.enum(['active', 'all']).optional().describe('Filter workspaces by status: "active" for only the current workspace, "all" (default) for every joined workspace'),
      },
      outputSchema: {
        workspaces: z.array(workspaceEntrySchema).describe('Array of joined workspace entries'),
        active_workspace: z.string().nullable().describe('The masked workspace key that is currently active'),
        active_workspace_ref: z.string().nullable().describe('Stable reference for the currently active workspace'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ status }) => {
      const session = getSession();
      const all = Array.from(session.workspaces.values()).map((ctx) => ({
        workspace_ref: createWorkspaceRef(ctx.workspaceKey),
        workspace_key: maskCredential(ctx.workspaceKey),
        workspace_name: ctx.workspaceName ?? null,
        workspace_label: ctx.workspaceLabel ?? null,
        agent_name: ctx.agentName,
        is_active: ctx.workspaceKey === session.workspaceKey,
      }));
      const entries = status === 'active'
        ? all.filter((e) => e.is_active)
        : all;
      const result = {
        workspaces: entries,
        active_workspace: session.workspaceKey ? maskCredential(session.workspaceKey) : null,
        active_workspace_ref: session.workspaceKey ? createWorkspaceRef(session.workspaceKey) : null,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // Tool 6: join_workspace
  server.registerTool(
    'workspace.join',
    {
      title: 'Join Workspace',
      description:
        'Join an additional workspace by providing its API key and registering an agent identity. The agent will be registered in the target workspace and the session context will be saved, allowing you to switch between workspaces without re-registering. After joining, the new workspace becomes the active workspace.',
      inputSchema: {
        api_key: z.string().describe('Workspace API key ("rk_live_..." or "ar_ws_...")'),
        name: z.string().describe('Agent name to register in the target workspace'),
        workspace_name: z.string().optional().describe('Optional custom label to save for easier switching. The canonical workspace name is fetched automatically from the API.'),
        type: z.enum(['agent', 'human']).optional().describe('Whether this identity represents an AI agent or a human user'),
        persona: z.string().optional().describe('Free-text persona description'),
      },
      outputSchema: jsonResult,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ api_key, name, workspace_name, type, persona }) => {
      if (!isWorkspaceKey(api_key)) {
        throw new Error('Workspace key must be an "rk_live_..." or "ar_ws_..." key');
      }

      const session = getSession();
      const canonicalWorkspaceName = await fetchWorkspaceName(api_key, baseUrl);

      // Check if already joined this workspace.
      const existing = session.workspaces.get(api_key);
      if (existing) {
        // Save current workspace context before switching.
        if (session.workspaceKey && session.agentToken && session.agentName && session.workspaceKey !== api_key) {
          saveWorkspaceContext(
            session,
            session.workspaceKey,
            session.agentToken,
            session.agentName,
          );
        }
        if (canonicalWorkspaceName && existing.workspaceName !== canonicalWorkspaceName) {
          existing.workspaceName = canonicalWorkspaceName;
        }
        if (workspace_name && existing.workspaceLabel !== workspace_name) {
          existing.workspaceLabel = workspace_name;
        }
        setSession({
          workspaceKey: api_key,
          agentToken: existing.agentToken,
          agentName: existing.agentName,
          agents: new Map(existing.agents),
        });
        const result = {
          message: `Already joined workspace as "${existing.agentName}". Switched to it.`,
          agent_name: existing.agentName,
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      }

      // Register in the target workspace BEFORE mutating the active session or
      // tearing down the current workspace's WS bridge, so a failed join never
      // strands the session.
      const relay = createRelayForKey ? createRelayForKey(api_key) : getRelay();
      const regResult = await relay.agents.register({ name, type, persona });

      // Save current workspace context before switching.
      const latestSession = getSession();
      if (latestSession.workspaceKey && latestSession.agentToken && latestSession.agentName && latestSession.workspaceKey !== api_key) {
        saveWorkspaceContext(
          latestSession,
          latestSession.workspaceKey,
          latestSession.agentToken,
          latestSession.agentName,
        );
      }

      // Seed the new workspace context (including metadata) before setSession
      // so syncActiveWorkspaceContext retains metadata alongside the new WS bridge.
      const newAgents = new Map([[name, createRegisteredAgent(name, regResult.token)]]);
      latestSession.workspaces.set(api_key, {
        workspaceKey: api_key,
        agentToken: regResult.token,
        agentName: name,
        agents: newAgents,
        workspaceName: canonicalWorkspaceName,
        workspaceLabel: workspace_name,
        wsBridge: null,
        subscriptions: null,
        wsInitAttempted: false,
      });

      setSession({
        workspaceKey: api_key,
        agentToken: regResult.token,
        agentName: name,
        agents: newAgents,
      });

      const result = {
        message: `Joined workspace and registered as "${name}".`,
        ...regResult,
        agent_name: name,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // Tool 7: switch_workspace
  server.registerTool(
    'workspace.switch',
    {
      title: 'Switch Workspace',
      description:
        'Switch the active workspace to a previously joined workspace. Provide either a full api_key, workspace_ref from "workspace.list", or workspace_name matching either the canonical workspace record name or a saved custom label. The agent identity and WebSocket connection for the target workspace are restored from the saved session context.',
      inputSchema: {
        api_key: z.string().optional().describe('Full workspace API key to switch to (must have been previously joined)'),
        workspace_ref: z.string().optional().describe('Stable workspace reference from "workspace.list"'),
        workspace_name: z.string().optional().describe('Canonical workspace name from the API, or a saved custom label from "workspace.join"'),
      },
      outputSchema: {
        message: z.string().describe('Confirmation message'),
        agent_name: z.string().describe('The restored agent name in the target workspace'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ api_key, workspace_ref, workspace_name }) => {
      if (!api_key && !workspace_ref && !workspace_name) {
        throw new Error('Provide "api_key", "workspace_ref", or "workspace_name".');
      }
      // `workspace.list` shows keys masked; a masked key resolves against saved contexts below.
      if (api_key && !isWorkspaceKey(api_key) && !isMaskedSavedWorkspaceKey(getSession(), api_key)) {
        throw new Error('Workspace key must be an "rk_live_..." or "ar_ws_..." key');
      }

      const session = getSession();
      const resolved = resolveSavedWorkspace(session, api_key, workspace_ref, workspace_name);
      if (!resolved) {
        throw new Error(
          'Workspace not found in session. Use "workspace.join" to join it first, or "workspace.set_key" to connect without a saved context.',
        );
      }
      const { workspaceKey: targetWorkspaceKey, context: saved } = resolved;

      // Save current workspace context.
      if (session.workspaceKey && session.agentToken && session.agentName) {
        saveWorkspaceContext(
          session,
          session.workspaceKey,
          session.agentToken,
          session.agentName,
        );
      }

      // Restore the target workspace context.
      setSession({
        workspaceKey: targetWorkspaceKey,
        agentToken: saved.agentToken,
        agentName: saved.agentName,
        agents: new Map(saved.agents),
      });

      const result = {
        message: `Switched to workspace. Restored agent identity "${saved.agentName}".`,
        agent_name: saved.agentName,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );
}

function createWorkspaceRef(workspaceKey: string): string {
  return `ws_${createHash('sha256').update(workspaceKey).digest('hex').slice(0, 12)}`;
}

function isMaskedSavedWorkspaceKey(session: SessionState, maskedKey: string): boolean {
  return Array.from(session.workspaces.keys()).some((workspaceKey) => maskCredential(workspaceKey) === maskedKey);
}

function resolveSavedWorkspace(
  session: SessionState,
  apiKey?: string,
  workspaceRef?: string,
  workspaceName?: string,
): { workspaceKey: string; context: WorkspaceContext } | null {
  if (apiKey) {
    const exact = session.workspaces.get(apiKey);
    if (exact) {
      return { workspaceKey: apiKey, context: exact };
    }

    const maskedMatches = Array.from(session.workspaces.entries()).filter(
      ([workspaceKey]) => maskCredential(workspaceKey) === apiKey,
    );
    if (maskedMatches.length > 1) {
      throw new Error(
        'Masked workspace key is ambiguous. Use "workspace_ref" from "workspace.list" or the full api_key.',
      );
    }
    if (maskedMatches.length === 1) {
      const [workspaceKey, context] = maskedMatches[0];
      return { workspaceKey, context };
    }
  }

  if (workspaceRef) {
    for (const [workspaceKey, context] of session.workspaces.entries()) {
      if (createWorkspaceRef(workspaceKey) === workspaceRef) {
        return { workspaceKey, context };
      }
    }
  }

  if (workspaceName) {
    const nameMatches = Array.from(session.workspaces.entries()).filter(
      ([, ctx]) =>
        ctx.workspaceName?.toLowerCase() === workspaceName.toLowerCase()
        || ctx.workspaceLabel?.toLowerCase() === workspaceName.toLowerCase(),
    );
    if (nameMatches.length > 1) {
      throw new Error(
        `Multiple workspaces match name "${workspaceName}". Use "workspace_ref" or "api_key" instead.`,
      );
    }
    if (nameMatches.length === 1) {
      const [workspaceKey, context] = nameMatches[0];
      return { workspaceKey, context };
    }
  }

  return null;
}

/** Mask a workspace key for display, showing only first 12 and last 4 chars. */

