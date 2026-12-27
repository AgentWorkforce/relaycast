import { and, eq, ne } from 'drizzle-orm';
import { createMiddleware } from 'hono/factory';
import { hasWorkloadTokenPrefix, WORKLOAD_MESSAGE_SCOPE } from '../auth/workload.js';
import { isWorkspaceExpired } from '../auth/workspaceExpiry.js';
import { agents, workspaces } from '../db/tables.js';
import type { AppEnv } from '../env.js';
import { sha256Hex } from '../lib/crypto.js';
import { jsonError } from '../lib/httpResponse.js';
import { requireAgentToken, requireSender } from './auth.js';

function messageSender(legacy: typeof requireSender) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const header = c.req.header('Authorization');
    const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
    if (!hasWorkloadTokenPrefix(token)) return legacy(c, next);

    const engine = c.get('engine');
    const resolve = engine.config.workloadIntrospector;
    if (!resolve) return jsonError(c, 'unauthorized', 'Workload access token was refused', 401);
    let principal;
    try {
      principal = await resolve(token);
    } catch {
      return jsonError(c, 'auth_unavailable', 'Workload authorization is unavailable', 503);
    }
    if (!principal || principal.expiresAt * 1000 <= Date.now() ||
        (engine.config.workspaceId !== undefined && engine.config.workspaceId !== principal.workspaceId)) {
      return jsonError(c, 'unauthorized', 'Workload access token was refused', 401);
    }
    if (!principal.scopes.includes(WORKLOAD_MESSAGE_SCOPE)) {
      return jsonError(c, 'insufficient_scope', 'Workload lacks the message send scope', 403);
    }

    const db = c.get('db');
    const [row] = await db.select({ agent: agents, workspace: workspaces }).from(agents)
      .innerJoin(workspaces, eq(workspaces.id, agents.workspaceId))
      .where(and(eq(agents.id, principal.agentId), eq(agents.workspaceId, principal.workspaceId), ne(agents.status, 'released')));
    if (!row || row.agent.type === 'human' || isWorkspaceExpired(row.workspace) || principal.expiresAt * 1000 <= Date.now()) {
      return jsonError(c, 'unauthorized', 'Workload access token was refused', 401);
    }

    let denial;
    try {
      denial = await engine.config.workloadWriteAdmission?.(row.workspace, row.agent);
    } catch {
      return jsonError(c, 'auth_unavailable', 'Workload authorization is unavailable', 503);
    }
    if (denial) return jsonError(c, denial.code, denial.message, denial.status);
    if (principal.expiresAt * 1000 <= Date.now()) {
      return jsonError(c, 'unauthorized', 'Workload access token was refused', 401);
    }

    c.set('workspace', row.workspace);
    c.set('agent', row.agent);
    c.set('agentCredentialHash', await sha256Hex(token));
    c.set('node', undefined);
    c.set('observerToken', undefined);
    const { issuer, subject } = principal.sender;
    c.set('workloadSender', { issuer, subject });
    await next();
  });
}

export const requireChannelMessageSender = messageSender(requireSender);
export const requireDirectMessageSender = messageSender(requireAgentToken);
