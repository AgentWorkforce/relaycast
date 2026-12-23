import { and, eq, gt, isNull, ne, or } from 'drizzle-orm';
import { workspaces, agents, agentDeviceTokens, nodes, observerTokens } from '../db/tables.js';
import { deviceStampOf, liveNodeBinding, nodeDeviceJoin } from '../engine/agentDevice.js';
import { sha256Hex } from '../lib/crypto.js';
import {
  activeObserverTokenCondition,
  noteObserverTokenUse,
} from '../engine/observerToken.js';
import type { AuthProvider, AuthResult, AuthRequire } from '../ports/auth.js';
import type { EngineDb } from '../ports/database.js';
import { parseAuthToken, validateTokenRequirement } from './tokenKind.js';
import { credentialFormat } from './credentials.js';
import { upgradedLegacyCredential } from '../engine/credentialUpgrade.js';
import { isWorkspaceExpired, workspaceExpiredAuthResult } from './workspaceExpiry.js';
import { isEngineOwnedSenderName } from '../engine/messageMetadata.js';

export {
  isWorkspaceExpired,
  authenticateUnexpired,
  workspaceExpiredAuthResult,
  WORKSPACE_EXPIRED_CODE,
  WORKSPACE_EXPIRED_MESSAGE,
} from './workspaceExpiry.js';

/** SHA-256 hash of a raw token to its stored form. */
export function hashToken(token: string): Promise<string> {
  return sha256Hex(token);
}

function unauthorized(message: string, code = 'unauthorized'): AuthResult {
  return { ok: false, status: 401, code, message };
}

/**
 * Admit a resolved workspace only while it is live. An expiring workspace is a
 * room boundary for its callers, so every credential that resolves to it stops
 * working at `expires_at` rather than at the next reap.
 */
function resolved(
  workspace: typeof workspaces.$inferSelect,
  extra: Omit<Extract<AuthResult, { ok: true }>, 'ok' | 'workspace'> = {},
): AuthResult {
  if (isWorkspaceExpired(workspace)) return workspaceExpiredAuthResult();
  return { ok: true, workspace, ...extra };
}

/**
 * The built-in, self-host authentication provider.
 *
 * Workspace, agent, node and observer credentials of either family
 * (`auth/credentials.ts`) are SHA-256 hashed and looked up in the table their
 * kind names. An `ar_` credential is looked up within the workspace it names,
 * in one indexed query. A legacy credential replaced through
 * `POST /v1/credentials/upgrade` keeps authenticating during its grace
 * (`credential_upgrades`). The cloud product replaces this with a provider
 * backed by its own accounts/billing system.
 */
export class SqliteApiKeyAuthProvider implements AuthProvider {
  hashToken(token: string): Promise<string> {
    return hashToken(token);
  }

  async authenticate(args: { token: string; require: AuthRequire; db: EngineDb }): Promise<AuthResult> {
    const { token, require, db } = args;
    const parsedToken = parseAuthToken(token);
    if (!parsedToken) {
      return unauthorized('Invalid token format');
    }

    const requirement = validateTokenRequirement(parsedToken.kind, require, credentialFormat(db));
    if (!requirement.ok) {
      return unauthorized(requirement.message, requirement.code);
    }

    const hash = await hashToken(token);
    if (parsedToken.agentDevice) {
      // Its shape selects the device-token table: one lookup, never the agents
      // table, and never the legacy-upgrade path.
      return authenticateAgentDevice(db, hash, parsedToken.workspaceId);
    }
    if (parsedToken.workspaceId !== undefined) {
      return authenticateAr(db, parsedToken.kind, parsedToken.workspaceId, hash);
    }
    const legacy = await authenticateLegacy(db, parsedToken.kind, hash);
    if (legacy.ok || legacy.code === 'workspace_expired') return legacy;
    return await authenticateUpgradedLegacy(db, parsedToken.kind, hash) ?? legacy;
  }
}

/**
 * Verify a legacy credential: one indexed query per kind, returning the
 * principal and its workspace together, like `authenticateAr`. Rotation grace
 * slots match in the same query.
 */
async function authenticateLegacy(
  db: EngineDb,
  kind: 'workspace' | 'agent' | 'node' | 'observer',
  hash: string,
): Promise<AuthResult> {
  const now = new Date();
  if (kind === 'workspace') {
    // A rotation with zero grace writes no usable previous slot, so a
    // compromised key never matches it.
    const [workspace] = await db.select().from(workspaces).where(or(
      eq(workspaces.apiKeyHash, hash),
      and(eq(workspaces.previousApiKeyHash, hash), gt(workspaces.previousApiKeyExpiresAt, now)),
    ));
    return workspace ? resolved(workspace) : unauthorized('Invalid API key');
  }

  if (kind === 'agent') {
    // The previous slot inside its grace window is the credential a caller
    // that lost a concurrent self-rollover race was handed (relay#1542); it
    // must remain live long enough for that caller to upgrade to a persistent
    // session.
    const [row] = await db.select({ agent: agents, workspace: workspaces }).from(agents)
      .innerJoin(workspaces, eq(workspaces.id, agents.workspaceId))
      .where(or(
        eq(agents.tokenHash, hash),
        and(eq(agents.previousTokenHash, hash), gt(agents.previousTokenExpiresAt, now)),
      ));
    if (!row) return unauthorized('Invalid agent token', 'agent_token_invalid');
    // Reserved engine senders are addressed by id from inside the engine.
    // A current token and a grace-slot token are both refused.
    if (isEngineOwnedSenderName(row.agent.name)) return unauthorized('Invalid agent token', 'agent_token_invalid');
    return resolved(row.workspace, { agent: row.agent });
  }

  if (kind === 'node') {
    const [row] = await db.select({ node: nodes, workspace: workspaces, device: agentDeviceTokens }).from(nodes)
      .innerJoin(workspaces, eq(workspaces.id, nodes.workspaceId))
      .leftJoin(agentDeviceTokens, nodeDeviceJoin())
      .where(and(eq(nodes.tokenHash, hash), liveNodeBinding(now)));
    return row ? resolvedNode(row) : unauthorized('Invalid node token', 'node_token_invalid');
  }

  if (kind === 'observer') {
    const [row] = await db.select({ observerToken: observerTokens, workspace: workspaces }).from(observerTokens)
      .innerJoin(workspaces, eq(workspaces.id, observerTokens.workspaceId))
      .where(and(eq(observerTokens.tokenHash, hash), activeObserverTokenCondition(now)));
    if (!row) return unauthorized('Invalid observer token', 'observer_token_invalid');
    noteObserverTokenUse(db, row.observerToken, now);
    return resolved(row.workspace, { observerToken: row.observerToken });
  }

  return unauthorized('Invalid token format');
}

/** A node principal, with the device its token is bound to (device-minted node tokens only). */
function resolvedNode(row: {
  node: typeof nodes.$inferSelect;
  workspace: typeof workspaces.$inferSelect;
  device: typeof agentDeviceTokens.$inferSelect | null;
}): AuthResult {
  return resolved(row.workspace, { node: row.node, ...(row.device ? { nodeDevice: deviceStampOf(row.device) } : {}) });
}

/**
 * Verify an agent device token: one indexed query on its hash, returning the
 * device, its agent and the workspace together. An expired token is refused;
 * so is one whose agent is not a person agent (only those are minted).
 */
async function authenticateAgentDevice(db: EngineDb, hash: string, workspaceId: string | undefined): Promise<AuthResult> {
  const now = new Date();
  const [row] = await db.select({ device: agentDeviceTokens, agent: agents, workspace: workspaces }).from(agentDeviceTokens)
    .innerJoin(agents, and(eq(agents.workspaceId, agentDeviceTokens.workspaceId), eq(agents.id, agentDeviceTokens.agentId)))
    .innerJoin(workspaces, eq(workspaces.id, agentDeviceTokens.workspaceId))
    .where(and(
      eq(agentDeviceTokens.tokenHash, hash),
      ...(workspaceId !== undefined ? [eq(agentDeviceTokens.workspaceId, workspaceId)] : []),
      or(isNull(agentDeviceTokens.expiresAt), gt(agentDeviceTokens.expiresAt, now)),
      eq(agents.type, 'human'),
      // A released person speaks from no device, whatever release path ran.
      ne(agents.status, 'released'),
    ));
  return row
    ? resolved(row.workspace, { agent: row.agent, agentDevice: deviceStampOf(row.device) })
    : unauthorized('Invalid agent token', 'agent_token_invalid');
}

/**
 * A legacy credential replaced through `POST /v1/credentials/upgrade`, inside
 * its grace: the principal it was upgraded from, while that principal still
 * holds the `ar_` credential. `undefined` when the hash is no such credential.
 */
async function authenticateUpgradedLegacy(
  db: EngineDb,
  kind: 'workspace' | 'agent' | 'node' | 'observer',
  hash: string,
): Promise<AuthResult | undefined> {
  const upgraded = await upgradedLegacyCredential(db, kind, hash);
  return upgraded ? authenticateAr(db, kind, upgraded.workspaceId, upgraded.arHash) : undefined;
}

/**
 * Verify an `ar_` credential: one indexed query against the table its kind
 * names, scoped to the workspace it names, returning the principal and its
 * workspace together. Rotation grace slots match as in the legacy lookups.
 */
async function authenticateAr(
  db: EngineDb,
  kind: 'workspace' | 'agent' | 'node' | 'observer',
  workspaceId: string,
  hash: string,
): Promise<AuthResult> {
  const now = new Date();
  if (kind === 'workspace') {
    const [workspace] = await db.select().from(workspaces).where(and(
      eq(workspaces.id, workspaceId),
      or(
        eq(workspaces.apiKeyHash, hash),
        and(eq(workspaces.previousApiKeyHash, hash), gt(workspaces.previousApiKeyExpiresAt, now)),
      ),
    ));
    return workspace ? resolved(workspace) : unauthorized('Invalid API key');
  }
  if (kind === 'agent') {
    const [row] = await db.select({ agent: agents, workspace: workspaces }).from(agents)
      .innerJoin(workspaces, eq(workspaces.id, agents.workspaceId))
      .where(and(
        eq(agents.workspaceId, workspaceId),
        or(
          eq(agents.tokenHash, hash),
          and(eq(agents.previousTokenHash, hash), gt(agents.previousTokenExpiresAt, now)),
        ),
      ));
    if (!row) return unauthorized('Invalid agent token', 'agent_token_invalid');
    if (isEngineOwnedSenderName(row.agent.name)) return unauthorized('Invalid agent token', 'agent_token_invalid');
    return resolved(row.workspace, { agent: row.agent });
  }
  if (kind === 'node') {
    const [row] = await db.select({ node: nodes, workspace: workspaces, device: agentDeviceTokens }).from(nodes)
      .innerJoin(workspaces, eq(workspaces.id, nodes.workspaceId))
      .leftJoin(agentDeviceTokens, nodeDeviceJoin())
      .where(and(eq(nodes.workspaceId, workspaceId), eq(nodes.tokenHash, hash), liveNodeBinding(now)));
    return row ? resolvedNode(row) : unauthorized('Invalid node token', 'node_token_invalid');
  }
  const [row] = await db.select({ observerToken: observerTokens, workspace: workspaces }).from(observerTokens)
    .innerJoin(workspaces, eq(workspaces.id, observerTokens.workspaceId))
    .where(and(
      eq(observerTokens.workspaceId, workspaceId),
      eq(observerTokens.tokenHash, hash),
      activeObserverTokenCondition(now),
    ));
  if (!row) return unauthorized('Invalid observer token', 'observer_token_invalid');
  noteObserverTokenUse(db, row.observerToken, now);
  return resolved(row.workspace, { observerToken: row.observerToken });
}
