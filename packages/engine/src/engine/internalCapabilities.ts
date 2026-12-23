/**
 * What the internal admin API advertises, in a module with no database or
 * engine dependencies so a stateless gateway can import it from
 * `@relaycast/engine/gateway` without loading the admin implementation.
 */
import { hmacSha256Hex } from '../lib/crypto.js';
import { deriveKeyedWorkspaceId } from './keyedWorkspaceId.js';

/** Longest grace a pushed workspace key may keep its predecessor valid for. */
export const WORKSPACE_KEY_MAX_GRACE_MS = 3_600_000;

/**
 * `GET /internal/capabilities`. A self-host engine has no auth cache, so
 * `revocation_markers` is satisfied by the previous-key slot itself: a
 * superseded key stops authenticating the moment its slot expires, with no
 * KV marker to arm or repair. `workspace_admin` is a self-host extension
 * (absent on the hosted gateway): `create` advertises POST /internal/workspaces
 * and `server_minted_key` that POST /internal/workspaces/:id/api-key may omit
 * `api_key` to have the engine mint the replacement. `expiry` advertises
 * POST /internal/workspaces/:id/expiry (move or clear a live workspace's
 * deadline), which the hosted gateway serves too. `owner_approval.redact_quote`
 * advertises POST /internal/workspaces/:id/messages/:messageId/owner-approval/
 * redact-quote (Cloud's quote redaction), served by both.
 *
 * `create_idempotency` advertises that POST /internal/workspaces honours an
 * `Idempotency-Key` (replay returns the same workspace and key; a different
 * body is 409 `workspace_create_idempotency_conflict`; a deleted binding is
 * 409 `workspace_create_idempotency_terminalized`). It is `false` here, the
 * default: a host serves it `true` (see `internalCapabilities`) only when a
 * workspace bootstrap secret is configured and it serves the create route,
 * since the secret is what keyed creates derive their ids and keys from.
 */
export const INTERNAL_CAPABILITIES = {
  workspace_key_push: {
    generation_cas: true,
    generation_required_once_fenced: true,
    grace_ms: true,
    max_grace_ms: WORKSPACE_KEY_MAX_GRACE_MS,
    revocation_markers: true,
    previous_key_slot: true,
  },
  workspace_admin: {
    create: true,
    delete: true,
    server_minted_key: true,
    expiry: true,
    create_idempotency: false,
  },
  owner_approval: {
    redact_quote: true,
  },
} as const;

/**
 * The capability document a host serves: `INTERNAL_CAPABILITIES` with
 * `create` cleared on a host that does not serve POST /internal/workspaces (a
 * single-workspace actor) and `create_idempotency` set only when keyed creates
 * work there (a bootstrap secret is configured and `create` is served).
 */
export function internalCapabilities(options: { create: boolean; createIdempotency: boolean }) {
  return {
    ...INTERNAL_CAPABILITIES,
    workspace_admin: {
      ...INTERNAL_CAPABILITIES.workspace_admin,
      create: options.create,
      create_idempotency: options.create && options.createIdempotency,
    },
  };
}

/**
 * Internal creates reuse the bootstrap binding and replay logic. Include a
 * NUL in the binding key, which a public HTTP header cannot contain, even
 * when the caller knows the bootstrap proof. Use that same key to route a
 * gateway create to its own actor. Inside the actor only the hex digest
 * needs to travel over HTTP, satisfying anonymous key length and syntax.
 */
export async function deriveInternalWorkspaceCreateKey(bootstrapSecret: string, idempotencyKey: string) {
  const actorKey = await hmacSha256Hex(`relaycast:internal-workspace-create:v1:${idempotencyKey}`, bootstrapSecret);
  const bindingKey = internalWorkspaceBindingKey(actorKey);
  // PostgreSQL exports a live binding under its existing workspace id. A
  // gateway retry after import must select exactly that actor.
  const workspaceId = await deriveKeyedWorkspaceId(bootstrapSecret, bindingKey);
  return { bindingKey, actorKey, workspaceId };
}

export function internalWorkspaceBindingKey(actorKey: string): string {
  return `internal\0${actorKey}`;
}

/** Trusted actor RPC metadata. HTTP clients cannot supply this request property. */
export const INTERNAL_WORKSPACE_CREATE = Symbol('internalWorkspaceCreate');
