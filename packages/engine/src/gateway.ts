/**
 * The pieces a stateless gateway in front of workspace actors needs, without
 * the engine itself: parse an `ar_` credential and verify its tag with the
 * keyring (no lookup), mint workspace ids (plain snowflakes) and their tags,
 * serve signed file URLs, and forward requests as actor calls.
 */
import { generateId } from './engine/snowflake.js';

export { parseArCredential } from './auth/credentials.js';
export type { CredentialKind } from './auth/credentials.js';
export { createCredentialTagSigner, parseCredentialKeyring } from './auth/credentialTags.js';
export type { CredentialKeyring, CredentialTagSigner, CredentialTagger } from './auth/credentialTags.js';
export { INTERNAL_CAPABILITIES, deriveInternalWorkspaceCreateKey, internalCapabilities } from './engine/internalCapabilities.js';
export { parseIdempotencyKey } from './middleware/idempotency.js';
export { signFileToken, verifyFileToken } from './lib/fileTokens.js';
export type { FileTokenPayload } from './lib/fileTokens.js';
export type { ActorHttpRequest, ActorHttpResponse } from './adapters/actor/http.js';
export { ACTOR_FILE_ROUTE, OBJECT_SIZE_HEADER } from './adapters/actor/files.js';
export {
  SOCKET_GRANT_HEADER,
  SOCKET_GRANT_MAX_AGE_MS,
  SocketGrantSchema,
  SocketPrincipalSchema,
  canonicalSocketPrincipal,
  isSocketGrant,
  signSocketPrincipal,
  verifySocketPrincipal,
  type SignedSocketPrincipal,
  type SocketGrant,
  type SocketPrincipal,
  type SocketPrincipalVerdict,
} from './adapters/actor/socket-grant.js';

/** A new workspace id: a snowflake, as every relaycast deployment uses. */
export function generateWorkspaceId(): string {
  return generateId();
}

export { deriveKeyedWorkspaceId } from './engine/keyedWorkspaceId.js';

/** The migration import protocol the gateway forwards to workspace actors. */
export { MAX_IMPORT_BODY_BYTES, WORKSPACE_IMPORTING_CODE } from './adapters/migration/protocol.js';
export { MESSAGING_POLICY_LIMITS, MESSAGING_POLICY_MAX_BODY_BYTES } from './engine/messagingPolicyLimits.js';
export { SEALING, blockPlace, exportKey, openBlock } from './adapters/migration/sealing.js';
