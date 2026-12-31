import { rootHandleOf, type AtomicWrite, type EngineDb } from './database.js';

/**
 * Server-resolved facts available before a message commits. Handles are
 * transient inputs for resolving membership in the write, never identities.
 * No body, metadata, private evidence, credential or delivery is included.
 */
export interface MessageProjectionFacts {
  readonly workspaceId: string;
  readonly messageId: string;
  readonly channelId: string;
  readonly senderAgentId: string;
  readonly kind: 'channel' | 'direct' | 'group' | 'webhook';
  readonly conversationId?: string;
  readonly threadId?: string;
  readonly replyToMessageId?: string;
  readonly mentionHandles: readonly string[];
}

/**
 * Trusted host extension. Build only lazy writes using the supplied handle.
 * These run in the same transaction or D1 batch as the message. Failure
 * aborts admission. Never issue I/O or publish from this callback. Use
 * INSERT SELECT against authoritative membership, not a pre-commit read.
 */
export interface MessageProjection {
  buildWrites(db: EngineDb, facts: MessageProjectionFacts): readonly AtomicWrite[];
}

const projections = new WeakMap<object, MessageProjection>();

// Like other database ports, one provider per database handle, including
// internal apps and nested transaction wrappers sharing that handle.
export function configureMessageProjection(db: EngineDb, projection: MessageProjection) {
  const root = rootHandleOf(db);
  const existing = projections.get(root);
  if (existing && existing !== projection) throw new Error('Conflicting message projection providers');
  projections.set(root, projection);
}

export function messageProjection(db: EngineDb) {
  return projections.get(rootHandleOf(db));
}
