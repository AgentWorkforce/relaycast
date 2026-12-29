import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createRelayMcpServer, MCP_VERSION, type McpServerOptions } from './server.js';
import { randomUUID } from 'node:crypto';
import { createMcpTelemetry } from './telemetry.js';
import { createInternalRelayCast } from '@relaycast/sdk/internal';
import type { McpWorkspaceConfig } from './workspaces.js';
import { resolveDefaultWorkspaceId } from './workspaces.js';

const mcpOrigin = {
  client: '@relaycast/mcp',
  version: MCP_VERSION,
};

/**
 * Bootstrap a single workspace by verifying/refreshing its token.
 * Wrapped with a per-workspace timeout enforced via Promise.race so
 * one slow workspace doesn't block all others.
 */
async function bootstrapOneWorkspace(
  ws: McpWorkspaceConfig,
  baseUrl?: string,
  timeoutMs = 5_000,
): Promise<McpWorkspaceConfig> {
  const doBootstrap = async (): Promise<McpWorkspaceConfig> => {
    const relay = createInternalRelayCast({
      apiKey: ws.api_key,
      baseUrl,
    }, mcpOrigin);

    let token = ws.agent_token;
    const agentName = ws.agent_name ?? ws.workspace_alias ?? ws.workspace_id;
    let workspaceName = ws.workspace_name;

    try {
      const workspace = await relay.workspace.info();
      workspaceName = workspace.name;
    } catch {
      // Keep any pre-supplied name or leave undefined if workspace info is unavailable.
    }

    // If we have a token, verify it's still valid via an inbox call
    if (token) {
      try {
        const client = relay.as(token);
        await client.inbox();
      } catch {
        // Token is invalid, need to re-register
        token = undefined;
      }
    }

    // If no valid token, register or rotate
    if (!token) {
      const result = await relay.agents.register({
        name: agentName,
        type: 'agent',
      });
      token = result.token;
    }

    return {
      ...ws,
      agent_token: token,
      agent_name: agentName,
      workspace_name: workspaceName,
    };
  };

  try {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Bootstrap timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    const result = await Promise.race([doBootstrap(), timeout]);
    clearTimeout(timer!);
    return result;
  } catch (err) {
    console.error(
      `[bootstrap] Failed to bootstrap workspace ${ws.workspace_id}: ${err instanceof Error ? err.message : String(err)}`,
    );
    // Still return the workspace config even if bootstrap failed,
    // so it can be retried later
    return ws;
  }
}

/**
 * Bootstrap workspaces by verifying/refreshing tokens and joining each
 * workspace into the MCP server's session via setSession + saveWorkspaceContext.
 *
 * All workspaces are bootstrapped concurrently with individual timeouts.
 */
async function bootstrapWorkspaces(
  workspaces: McpWorkspaceConfig[],
  baseUrl?: string,
): Promise<McpWorkspaceConfig[]> {
  const results = await Promise.allSettled(
    workspaces.map(ws => bootstrapOneWorkspace(ws, baseUrl)),
  );

  return results.map((result, i) => {
    if (result.status === 'fulfilled') return result.value;
    console.error(
      `[bootstrap] Workspace ${workspaces[i].workspace_id} rejected: ${result.reason}`,
    );
    return workspaces[i];
  });
}

/**
 * Start MCP server with stdio transport (single agent).
 * Reads from stdin, writes to stdout.
 */
export async function startStdio(options: McpServerOptions): Promise<void> {
  let effectiveOptions = { ...options, telemetryTransport: 'stdio' as const, localFiles: options.localFiles ?? true };

  const hasAgentToken = Boolean(options.agentToken);
  const hasWorkspaces = Boolean(options.workspaces?.length);

  if (hasWorkspaces) {
    if (hasAgentToken) {
      // When agentToken is pre-provided (broker-spawned), skip bootstrap entirely —
      // the token is already valid. Use workspace configs as-is for routing context.
      const withNames = options.workspaces!.map(ws => ({
        ...ws,
        agent_name: ws.agent_name ?? ws.workspace_alias ?? ws.workspace_id,
      }));
      effectiveOptions = { ...effectiveOptions, workspaces: withNames };

      // Promote default workspace credentials so routing resolves correctly
      const defaultWsId = resolveDefaultWorkspaceId(withNames, options.defaultWorkspace);
      const defaultWs = withNames.find(w => w.workspace_id === defaultWsId);
      if (defaultWs) {
        effectiveOptions.apiKey = effectiveOptions.apiKey ?? defaultWs.api_key;
        effectiveOptions.agentName = effectiveOptions.agentName ?? defaultWs.agent_name;
      }
    } else {
      // CLI user with RELAY_WORKSPACES_JSON — bootstrap is needed but now
      // runs all workspaces concurrently (with per-workspace timeouts).
      const bootstrapped = await bootstrapWorkspaces(options.workspaces!, options.baseUrl);
      effectiveOptions = { ...effectiveOptions, workspaces: bootstrapped };

      // Set the default workspace's api key/token/name as the primary session
      const defaultWsId = resolveDefaultWorkspaceId(bootstrapped, options.defaultWorkspace);
      const defaultWs = bootstrapped.find(
        w => w.workspace_id === defaultWsId && w.agent_token,
      );
      if (defaultWs) {
        effectiveOptions.apiKey = effectiveOptions.apiKey ?? defaultWs.api_key;
        effectiveOptions.agentToken = effectiveOptions.agentToken ?? defaultWs.agent_token;
        effectiveOptions.agentName = effectiveOptions.agentName ?? defaultWs.agent_name;
      }
    }
  }

  // createRelayMcpServer populates session.workspaces from
  // effectiveOptions.workspaces internally — no need to reach into internals.
  const mcpServer = createRelayMcpServer(effectiveOptions);

  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
}

/**
 * Lifecycle callbacks for session events, used for external session
 * registries (e.g. Redis) to support multi-machine deployments.
 */
export interface SessionLifecycle {
  onCreated?: (sessionId: string) => void;
  onClosed?: (sessionId: string) => void;
}

/**
 * Options controlling HTTP session lifecycle and eviction.
 */
export interface HttpHandlerOptions {
  /** Idle TTL in milliseconds after which unused sessions are closed and evicted. Default: 30 minutes. */
  sessionTtlMs?: number;
  /** Maximum number of concurrent HTTP sessions retained by this handler. Default: 1000. */
  maxSessions?: number;
  /** Clock function (primarily for tests). Defaults to `Date.now`. */
  now?: () => number;
}

const DEFAULT_HTTP_SESSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_HTTP_MAX_SESSIONS = 1_000;

interface HttpSessionEntry {
  transport: StreamableHTTPServerTransport;
  lastSeenAt: number;
  activeRequests: number;
  close: () => Promise<void>;
}

/**
 * Create HTTP request handler for Streamable HTTP transport (multi-agent).
 * Each connecting client gets its own isolated session map entry, server, transport, and telemetry.
 */
export function createHttpHandler(
  baseOptions: McpServerOptions,
  lifecycle?: SessionLifecycle,
  handlerOptions?: HttpHandlerOptions,
) {
  const sessions = new Map<string, HttpSessionEntry>();
  const sessionTtlMs = handlerOptions?.sessionTtlMs ?? DEFAULT_HTTP_SESSION_TTL_MS;
  const maxSessions = Math.max(1, Math.floor(handlerOptions?.maxSessions ?? DEFAULT_HTTP_MAX_SESSIONS));
  const now = handlerOptions?.now ?? Date.now;

  const pruneExpiredSessions = (currentTime: number): void => {
    if (!Number.isFinite(sessionTtlMs) || sessionTtlMs <= 0) return;
    for (const [id, entry] of sessions) {
      // Never idle-evict a session while it has an open HTTP/SSE response.
      if (entry.activeRequests > 0) continue;
      if (currentTime - entry.lastSeenAt >= sessionTtlMs) {
        sessions.delete(id);
        lifecycle?.onClosed?.(id);
        void entry.close();
      }
    }
  };

  const evictExcessSessions = (currentTime: number): void => {
    pruneExpiredSessions(currentTime);
    while (sessions.size >= maxSessions) {
      // Prefer evicting the oldest idle session before falling back to an active stream.
      let victimId: string | undefined;
      for (const [id, entry] of sessions) {
        if (entry.activeRequests === 0) {
          victimId = id;
          break;
        }
      }
      if (victimId === undefined) {
        victimId = sessions.keys().next().value;
      }
      if (victimId === undefined) break;
      const victim = sessions.get(victimId);
      sessions.delete(victimId);
      if (victim) {
        lifecycle?.onClosed?.(victimId);
        void victim.close();
      }
    }
  };

  return {
    /** Check whether a session ID is owned by this handler and not expired. */
    hasSession: (sessionId: string) => {
      pruneExpiredSessions(now());
      return sessions.has(sessionId);
    },

    /** Close all active sessions managed by this handler. */
    close: async () => {
      const active = Array.from(sessions.entries());
      sessions.clear();
      await Promise.allSettled(
        active.map(async ([id, entry]) => {
          lifecycle?.onClosed?.(id);
          await entry.close();
        }),
      );
    },

    handleRequest: async (
      req: import('node:http').IncomingMessage,
      res: import('node:http').ServerResponse,
    ) => {
      pruneExpiredSessions(now());

      // Check for existing session header
      const rawSessionId = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;

      if (sessionId !== undefined) {
        const session = sessionId ? sessions.get(sessionId) : undefined;
        if (!session) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32001, message: 'Session not found' },
              id: null,
            }),
          );
          return;
        }
        session.activeRequests += 1;
        session.lastSeenAt = now();
        // Refresh insertion order so Map iteration remains LRU -> MRU.
        sessions.delete(sessionId);
        sessions.set(sessionId, session);
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          session.activeRequests = Math.max(0, session.activeRequests - 1);
          session.lastSeenAt = now();
        };
        res.once('close', release);
        res.once('finish', release);
        try {
          await session.transport.handleRequest(req, res);
        } catch (err) {
          release();
          throw err;
        }
        if (res.writableEnded || res.destroyed) {
          release();
        }
        return;
      }

      // New session — create fresh MCP server + transport + telemetry
      const telemetry = createMcpTelemetry(MCP_VERSION, {
        originClient: '@relaycast/mcp',
        originVersion: MCP_VERSION,
      });

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
      });

      const mcpServer = createRelayMcpServer({
        ...baseOptions,
        telemetryTransport: 'http',
        // Remote clients must never read or write files on this host.
        localFiles: false,
        telemetry,
      });

      let closing = false;
      let closePromise: Promise<void> | undefined;
      const closeSession = (): Promise<void> => {
        if (closing) return closePromise ?? Promise.resolve();
        closing = true;
        if (transport.sessionId && sessions.delete(transport.sessionId)) {
          lifecycle?.onClosed?.(transport.sessionId);
        }
        closePromise = mcpServer.close().catch(() => {});
        return closePromise;
      };

      const entry: HttpSessionEntry = {
        transport,
        lastSeenAt: now(),
        activeRequests: 0,
        close: closeSession,
      };

      transport.onclose = () => {
        void closeSession();
      };

      try {
        await mcpServer.connect(transport);

        // handleRequest must run first — the session ID is generated during
        // the initialize handshake, not during connect().
        await transport.handleRequest(req, res);
      } catch (err) {
        await closeSession();
        throw err;
      }

      if (transport.sessionId && !closing) {
        if (!sessions.has(transport.sessionId)) {
          evictExcessSessions(now());
          entry.lastSeenAt = now();
          sessions.set(transport.sessionId, entry);
          lifecycle?.onCreated?.(transport.sessionId);
          telemetry.capture('relaycast_mcp_http_session_started', {
            source_surface: 'mcp',
            transport: 'http',
            mcp_transport_session_id: transport.sessionId,
          });
        }
      } else if (!closing) {
        await closeSession();
      }
    },
  };
}
