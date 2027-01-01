import type { AuthProvider, Workspace, ObserverToken } from '../ports/auth.js';
import type { EngineDb } from '../ports/database.js';
import { getAuthTokenKind } from '../auth/tokenKind.js';
import { getNodeByTokenHash, getNodeById } from './node.js';
import { nodeBindingDead } from './agentDevice.js';
import { sha256Hex } from '../lib/crypto.js';
import { upgradedLegacyCredential } from './credentialUpgrade.js';
import { refusesLegacyCredentials } from '../auth/credentials.js';
import { parseCredential } from '@relaycast/types';
import { hasObserverScope } from './observerToken.js';
import { getWorkspaceExpiry } from './workspace.js';
import {
  WORKSPACE_EXPIRED_CODE,
  WORKSPACE_EXPIRED_MESSAGE,
  authenticateUnexpired,
  isWorkspaceExpired,
} from '../auth/workspaceExpiry.js';

type WsAuthErrorCode = 'unauthorized' | 'invalid_token' | typeof WORKSPACE_EXPIRED_CODE;

export interface WsAuthError {
  ok: false;
  status: 401;
  code: WsAuthErrorCode;
  message: string;
  upgradeMessage: 'Unauthorized';
}

export type RealtimeWsAuthResult =
  | { ok: true; scope: 'workspace'; workspace: Workspace; observerToken?: ObserverToken }
  | WsAuthError;

export type NodeWsAuthResult =
  | {
      ok: true;
      node: NonNullable<Awaited<ReturnType<typeof getNodeByTokenHash>>>;
    }
  | WsAuthError;

interface WsAuthDeps {
  auth: AuthProvider;
  db: EngineDb;
}

export function extractBearerToken(authHeader: string | undefined): string | undefined {
  return authHeader && /^bearer\s+/i.test(authHeader)
    ? authHeader.replace(/^bearer\s+/i, '').trim()
    : undefined;
}

export function queryOrBearerToken(queryToken: string | null | undefined, authHeader: string | undefined): string | undefined {
  const tokenFromQuery = queryToken?.trim();
  return tokenFromQuery || extractBearerToken(authHeader);
}

export function missingWsToken(): WsAuthError {
  return {
    ok: false,
    status: 401,
    code: 'unauthorized',
    message: 'Missing token',
    upgradeMessage: 'Unauthorized',
  };
}

function invalidWsToken(message: string): WsAuthError {
  return {
    ok: false,
    status: 401,
    code: 'invalid_token',
    message,
    upgradeMessage: 'Unauthorized',
  };
}

function expiredWorkspaceWs(): WsAuthError {
  return {
    ok: false,
    status: 401,
    code: WORKSPACE_EXPIRED_CODE,
    message: WORKSPACE_EXPIRED_MESSAGE,
    upgradeMessage: 'Unauthorized',
  };
}

export async function authenticateRealtimeWs(deps: WsAuthDeps, token: string): Promise<RealtimeWsAuthResult> {
  const tokenKind = getAuthTokenKind(token);

  if (tokenKind === 'agent') {
    return invalidWsToken('Agent realtime WebSockets have moved to node transport');
  }

  if (tokenKind === 'workspace') {
    return invalidWsToken('Observer token required for workspace stream');
  }

  if (tokenKind === 'node') {
    return invalidWsToken('Node token cannot open the workspace stream');
  }

  if (tokenKind === 'observer') {
    const result = await authenticateUnexpired(deps.auth, { token, require: 'observer', db: deps.db });
    if (!result.ok) {
      return result.code === WORKSPACE_EXPIRED_CODE
        ? expiredWorkspaceWs()
        : invalidWsToken('Invalid observer token');
    }
    if (!result.observerToken) {
      return invalidWsToken('Invalid observer token');
    }
    if (!hasObserverScope(result.observerToken, 'stream:read')) {
      return invalidWsToken('Observer token lacks stream:read');
    }
    return { ok: true, scope: 'workspace', workspace: result.workspace, observerToken: result.observerToken };
  }

  return invalidWsToken('Invalid token format');
}

/**
 * Attach an authenticated node socket to a registry so that it remembers the
 * token that opened it and its device binding (engine/agentDevice.ts): every host that
 * attaches node sockets from `authenticateNodeWs` goes through here.
 */
export function attachAuthenticatedNodeSocket<H>(
  registry: { attachNodeSocket(workspaceId: string, nodeId: string, socket: never, options: { deviceTokenHash: string | null; nodeTokenHash?: string }): H },
  auth: Extract<NodeWsAuthResult, { ok: true }>,
  socket: unknown,
): H {
  return registry.attachNodeSocket(auth.node.workspaceId, auth.node.id, socket as never, {
    deviceTokenHash: auth.node.deviceTokenHash ?? null,
    nodeTokenHash: auth.node.tokenHash,
  });
}

export async function authenticateNodeWs(deps: WsAuthDeps, token: string): Promise<NodeWsAuthResult> {
  const family = parseCredential(token)?.family;
  if (getAuthTokenKind(token) !== 'node' || (family !== 'ar' && refusesLegacyCredentials(deps.db))) {
    return invalidWsToken('Invalid node token format');
  }

  const hash = await deps.auth.hashToken(token);
  let node = await getNodeByTokenHash(deps.db, hash);
  if (!node && family === 'legacy') {
    // An upgraded legacy node token works during its grace (`POST /v1/credentials/upgrade`),
    // but never past its device: a device-bound node is refused once that device is gone.
    const upgraded = await upgradedLegacyCredential(deps.db, 'node', await sha256Hex(token));
    if (upgraded) {
      const byId = await getNodeById(deps.db, upgraded.workspaceId, upgraded.principalId);
      // Rotated or fenced since the upgrade was read: the credential has ended.
      if (byId?.tokenHash === upgraded.arHash && !await nodeBindingDead(deps.db, byId.workspaceId, byId.id)) node = byId;
    }
  }
  if (!node) {
    return invalidWsToken('Invalid node token');
  }

  // The node upgrade resolves its principal directly rather than through the
  // auth provider, so it needs its own expiry gate (relaycast#464).
  const workspace = await getWorkspaceExpiry(deps.db, node.workspaceId);
  if (!workspace) {
    return invalidWsToken('Invalid node token');
  }
  if (isWorkspaceExpired(workspace)) {
    return expiredWorkspaceWs();
  }

  return { ok: true, node };
}
