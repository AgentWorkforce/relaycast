import { and, asc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { inheritCredentials } from '../auth/credentials.js';
import { configureNodeLiveness, nodeLivenessAuthority } from '../ports/nodeLiveness.js';
import { buildIdempotencyStorageKey, stripDeliveryInternals } from '../middleware/idempotency.js';
import type { KeyValueStore } from '../ports/kv.js';
import type { EngineDb } from '../ports/database.js';
import { DEADLOCK_RETRIES, hasTransactionCapability, isDeadlockError, runAtomic } from '../ports/database.js';
import type { SenderIncarnationConfig, SenderEnrollmentResolution } from '../ports/senderIncarnation.js';
import { senderEnrollmentResolutionSchema } from '../ports/senderIncarnation.js';
import { agents, directDmIdempotency, deliveries, dmConversations, dmParticipants, messages, pendingEvents, senderChallenges, senderEnrollmentOperations, senderIncarnations } from '../db/tables.js';
import { codedError } from '../lib/httpError.js';
import { sha256Hex } from '../lib/crypto.js';
import { generateId } from './snowflake.js';
import { buildThreadReplyEventData } from './deliveryWire.js';
import { buildWorkspaceEventWrite } from './workspaceEvents.js';
import { seqLockedWrite, withSeqLock } from './seqLock.js';
import { transformForClient } from './wsTransform.js';
import { canonicalJson } from './messageMetadata.js';
import { senderBase64, senderEnrollmentTranscript, senderHeader, senderIntentSchema, senderIntentTranscript, senderIso, senderRequestId, senderTranslationSchema, senderTranslationTranscript, verifySenderSignature, verifySenderTranslation, type SenderEnrollment, type SenderEnrollmentProof, type SenderIntent } from './senderProtocol.js';

type Epoch = typeof senderIncarnations.$inferSelect;
const unavailable = () => codedError('Qualified sender authority is unavailable', 'sender_incarnation_unavailable', 503);
const invalid = () => codedError('Sender possession proof was not accepted', 'sender_incarnation_invalid', 403);
const stale = () => codedError('Sender incarnation is no longer current', 'sender_incarnation_stale', 409);
const conflict = () => codedError('Request identity conflicts with its original operation', 'idempotency_key_reused', 409);
const enrollmentConflict = () => codedError('Enrollment changed or is not eligible', 'sender_enrollment_conflict', 409);
function configured(config?: SenderIncarnationConfig): SenderIncarnationConfig {
  if (!config?.resolveEnrollment) throw unavailable();
  try { const audience = new URL(config.audience); if (audience.protocol !== 'https:' || audience.origin !== config.audience) throw new Error(); }
  catch { throw unavailable(); }
  return config;
}
async function atomic<T>(db: EngineDb, fn: (tx: EngineDb) => Promise<T>): Promise<T> {
  if (!hasTransactionCapability(db)) throw unavailable();
  for (let retry = 0; ; retry++) {
    let aborted: unknown;
    try {
      return await runAtomic(db, async (tx) => {
        // Nested helpers join this transaction. A PG deadlock aborts the whole
        // unit: inner retry loops must keep reporting the original deadlock,
        // rather than executing again on an already-aborted handle.
        const joined: EngineDb = new Proxy(tx, { get(target, property) {
          if (property === 'withTransaction') return async <R>(callback: (handle: EngineDb) => Promise<R>) => {
            if (aborted) throw aborted;
            try { return await callback(joined); }
            catch (error) { if (isDeadlockError(error)) aborted = error; throw error; }
          };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
        inheritCredentials(joined, tx);
        configureNodeLiveness(joined, nodeLivenessAuthority(tx));
        return fn(joined);
      });
    } catch (error) {
      if (retry >= DEADLOCK_RETRIES || !isDeadlockError(error)) throw error;
      // Every write and capture is rebuilt after the original transaction has
      // rolled back. No transport side effect is allowed inside this callback.
      await new Promise((resolve) => setTimeout(resolve, 5 * 2 ** retry));
    }
  }
}
/** Serialize with shared-memory transactions so no accepted receipt or historical
 * projection can escape a transaction that will subsequently roll back. */
export async function committedSenderRead<T>(db: EngineDb, read: (tx: EngineDb) => Promise<T>): Promise<T> { return atomic(db, read); }

/** A self-update locks the immutable actor on PG and takes SQLite's writer lock.
 * Every qualified enrollment, retirement and send uses the same lock. */
async function lockActor(db: EngineDb, workspaceId: string, agentId: string): Promise<void> {
  const [actor] = await db.update(agents).set({ handle: sql`${agents.handle}` })
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, agentId))).returning({ status: agents.status });
  if (!actor || actor.status === 'released') throw stale();
}
function epochPublic(epoch: Epoch) {
  return { id: epoch.id, issued_at: epoch.issuedAt.toISOString(), workspace_id: epoch.workspaceId, agent_id: epoch.agentId, approved_enrollment_ref: epoch.enrollmentRef, runtime_public_key: epoch.publicKey };
}
export async function senderEpoch(db: EngineDb, workspaceId: string, agentId: string, id: string): Promise<Epoch> {
  return committedSenderRead(db, async (tx) => {
    const [epoch] = await tx.select().from(senderIncarnations).where(and(eq(senderIncarnations.workspaceId, workspaceId), eq(senderIncarnations.agentId, agentId), eq(senderIncarnations.id, id)));
    if (!epoch) throw invalid();
    return epoch;
  });
}
async function resolution(config: SenderIncarnationConfig, input: SenderEnrollment, workspaceId: string, agentId: string, operation: 'enroll' | 'renew' | 'send', epochId: string | null): Promise<SenderEnrollmentResolution> {
  try {
    const result = senderEnrollmentResolutionSchema.parse(await config.resolveEnrollment({ purpose: 'op-runtime-enrollment:resolve', operation, approved_enrollment_ref: input.approved_enrollment_ref, workspace_id: workspaceId, agent_id: agentId, runtime_public_key: input.runtime_public_key, sender_incarnation_id: epochId }));
    if (result.workspace_id !== workspaceId || result.agent_id !== agentId || result.enrollment_ref !== input.approved_enrollment_ref || result.runtime_public_key !== input.runtime_public_key) throw new Error();
    fresh(result);
    return result;
  } catch { throw unavailable(); }
}
function fresh(result: SenderEnrollmentResolution): void {
  const now = Date.now(), observed = senderIso(result.observed_at), until = senderIso(result.valid_until);
  if (observed > now || until <= now || until - observed > 60000) throw unavailable();
}
export async function createSenderChallenge(db: EngineDb, config: SenderIncarnationConfig | undefined, workspaceId: string, agentId: string, input: SenderEnrollment) {
  configured(config);
  const challengeId = `sc_${generateId()}`;
  const challenge = senderBase64(crypto.getRandomValues(new Uint8Array(32)));
  const expiresAt = new Date(Date.now() + 60000);
  return atomic(db, async (tx) => {
    // Consumed challenges remain as exact-retry signature witnesses. Expired
    // unused nonces have no accepted operation and can be removed in one batch.
    const expired = tx.select({ id: senderChallenges.id }).from(senderChallenges)
      .where(and(isNull(senderChallenges.consumedAt), lt(senderChallenges.expiresAt, new Date())))
      .orderBy(asc(senderChallenges.expiresAt), asc(senderChallenges.id)).limit(100);
    await tx.delete(senderChallenges).where(inArray(senderChallenges.id, expired));
    await tx.insert(senderChallenges).values({ id: challengeId, workspaceId, agentId, fingerprint: await sha256Hex(canonicalJson(input)), challenge, expiresAt });
    if (expiresAt.getTime() <= Date.now()) throw invalid();
    return { challenge_id: challengeId, challenge, expires_at: expiresAt.toISOString(), workspace_id: workspaceId, agent_id: agentId };
  });
}
export async function completeSenderEnrollment(db: EngineDb, cfg: SenderIncarnationConfig | undefined, workspaceId: string, agentId: string, input: SenderEnrollmentProof) {
  const config = configured(cfg);
  const { challenge_id, signature, ...fields } = input;
  const fingerprint = await sha256Hex(canonicalJson(fields));
  const id = `seo_${await sha256Hex(JSON.stringify([workspaceId, agentId, fields.enrollment_request_id]))}`;
  const [challenge] = await committedSenderRead(db, async (tx) => tx.select().from(senderChallenges).where(and(eq(senderChallenges.id, challenge_id), eq(senderChallenges.workspaceId, workspaceId), eq(senderChallenges.agentId, agentId))));
  if (!challenge || challenge.fingerprint !== fingerprint || !await verifySenderSignature(fields.runtime_public_key, signature, senderEnrollmentTranscript(fields, workspaceId, agentId, challenge_id, challenge.challenge))) throw invalid();
  const [prior] = await committedSenderRead(db, async (tx) => tx.select().from(senderEnrollmentOperations).where(eq(senderEnrollmentOperations.id, id)));
  if (prior) { if (prior.fingerprint !== fingerprint) throw conflict(); return prior.response; }
  if (challenge.consumedAt || challenge.expiresAt.getTime() <= Date.now()) throw invalid();
  const authority = fields.operation === 'retire' ? undefined : await resolution(config, fields, workspaceId, agentId, fields.operation, fields.expected_current_id);
  return atomic(db, async (tx) => {
    await lockActor(tx, workspaceId, agentId);
    const [winner] = await tx.select().from(senderEnrollmentOperations).where(eq(senderEnrollmentOperations.id, id));
    if (winner) { if (winner.fingerprint !== fingerprint) throw conflict(); return winner.response; }
    const [liveChallenge] = await tx.select().from(senderChallenges).where(eq(senderChallenges.id, challenge_id));
    if (!liveChallenge || liveChallenge.consumedAt || liveChallenge.expiresAt.getTime() <= Date.now()) throw invalid();
    const [current] = await tx.select().from(senderIncarnations).where(and(eq(senderIncarnations.workspaceId, workspaceId), eq(senderIncarnations.agentId, agentId), isNull(senderIncarnations.retiredAt)));
    if ((current?.id ?? null) !== fields.expected_current_id) throw enrollmentConflict();
    let response: Record<string, unknown>;
    if (fields.operation === 'enroll') {
      const [reused] = await tx.select({ id: senderIncarnations.id }).from(senderIncarnations).where(and(eq(senderIncarnations.workspaceId, workspaceId), eq(senderIncarnations.agentId, agentId), eq(senderIncarnations.publicKey, fields.runtime_public_key)));
      if (reused) throw enrollmentConflict();
      if (current) await tx.update(senderIncarnations).set({ retiredAt: new Date(), fence: sql`${senderIncarnations.fence} + 1` }).where(eq(senderIncarnations.id, current.id));
      const [created] = await tx.insert(senderIncarnations).values({ id: `si_${generateId()}`, workspaceId, agentId, publicKey: fields.runtime_public_key, enrollmentRef: authority!.enrollment_ref, enrollmentRevision: authority!.revision, logicalRuntimeId: authority!.logical_runtime_id, allowedTranslatorId: authority!.allowed_translator_id, previousId: current?.id ?? null, issuedAt: new Date(), observedAt: new Date(authority!.observed_at), validUntil: new Date(authority!.valid_until) }).returning();
      response = { sender_incarnation: epochPublic(created!) };
    } else {
      if (!current || current.publicKey !== fields.runtime_public_key || current.enrollmentRef !== fields.approved_enrollment_ref) throw enrollmentConflict();
      if (fields.operation === 'retire') {
        await tx.update(senderIncarnations).set({ retiredAt: new Date(), fence: sql`${senderIncarnations.fence} + 1` }).where(eq(senderIncarnations.id, current.id));
        response = { retired: true, sender_incarnation: epochPublic(current) };
      } else {
        if (authority!.logical_runtime_id !== current.logicalRuntimeId || authority!.allowed_translator_id !== current.allowedTranslatorId) throw enrollmentConflict();
        await tx.update(senderIncarnations).set({ observedAt: new Date(authority!.observed_at), validUntil: new Date(authority!.valid_until), enrollmentRevision: authority!.revision, fence: sql`${senderIncarnations.fence} + 1` }).where(eq(senderIncarnations.id, current.id));
        response = { sender_incarnation: epochPublic(current) };
      }
    }
    await tx.update(senderChallenges).set({ consumedAt: new Date() }).where(eq(senderChallenges.id, challenge_id));
    await tx.insert(senderEnrollmentOperations).values({ id, workspaceId, agentId, fingerprint, response });
    if (authority) fresh(authority);
    return response;
  });
}
/** Read before JSON parsing: Fetch.text() can strip a UTF-8 BOM or replace
 * malformed bytes, which would violate the signed exact-byte contract. */
export async function qualifiedSenderBody(request: { arrayBuffer(): Promise<ArrayBuffer> }): Promise<string> {
  try {
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw invalid();
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { throw invalid(); }
}

export interface SenderSendInput<T extends Record<string, unknown>> {
  db: EngineDb; config?: SenderIncarnationConfig; legacyKv?: KeyValueStore; legacyScope?: string; workspaceId: string; agentId: string;
  path: string; rawBody: string; incarnation: string; proof: string; translation?: string; requestKey?: string;
  operation: (tx: EngineDb) => Promise<T>;
  /** Resolve the same pinned DM target as the write, before acquiring agent locks. */
  recipientIds?: (tx: EngineDb) => Promise<string[]>;
  captureReplyEvent?: (event: { seq: number; payload: Record<string, unknown>; webhookData: Record<string, unknown>; outboxId: string }) => void;
}
export async function assertNoProtectedSenderClaim(db: EngineDb, workspaceId: string, agentId: string, requestKey?: string): Promise<void> {
  if (!requestKey) return;
  const id = await senderRequestId(workspaceId, agentId, requestKey);
  const read = async (tx: EngineDb) => tx.select({ binding: directDmIdempotency.senderBinding }).from(directDmIdempotency).where(eq(directDmIdempotency.id, id));
  const [row] = hasTransactionCapability(db) ? await committedSenderRead(db, read) : await read(db);
  if (row?.binding) throw conflict();
}
export async function protectedSenderSend<T extends Record<string, unknown>>(input: SenderSendInput<T>): Promise<{ data: T; replayed: boolean }> {
  const config = configured(input.config);
  let proof: SenderIntent;
  try { proof = senderHeader(input.proof, senderIntentSchema); } catch { throw invalid(); }
  if (!input.requestKey || proof.request_key !== input.requestKey || proof.workspace_id !== input.workspaceId || proof.agent_id !== input.agentId || proof.incarnation_id !== input.incarnation || proof.path !== input.path) throw invalid();
  const epoch = await senderEpoch(input.db, input.workspaceId, input.agentId, input.incarnation);
  const originalFingerprint = await sha256Hex(senderIntentTranscript(proof));
  if (!await verifySenderSignature(epoch.publicKey, proof.signature, senderIntentTranscript(proof))) throw invalid();
  const bodyHash = await sha256Hex(input.rawBody);
  let targetKind: 'agent' | 'parent' | null = null, targetId: string | null = null;
  let stableTranslation: unknown = null;
  let translationExpiresAt: number | undefined;
  if (input.translation) {
    try {
      const tr = senderHeader(input.translation, senderTranslationSchema);
      const translator = config.translators?.find((key) => key.id === tr.translator_id && key.keyId === tr.key_id && key.workspaceIds.includes(input.workspaceId));
      const now = Date.now(), start = senderIso(tr.issued_at), end = senderIso(tr.expires_at);
      if (!translator || tr.audience !== config.audience || new URL(config.audience).origin !== config.audience || tr.original_proof_sha256 !== originalFingerprint || tr.final_body_sha256 !== bodyHash || tr.final_path !== input.path || tr.translator_id !== epoch.allowedTranslatorId || start > now || end <= now || end - start > 30000 || end <= start || !await verifySenderTranslation(translator.keyBase64url, tr.signature, senderTranslationTranscript(tr, proof))) throw invalid();
      targetKind = tr.target_kind; targetId = tr.target_id; translationExpiresAt = end;
      stableTranslation = [tr.translator_id, tr.target_kind, tr.target_id, tr.mapping_revision];
    } catch { throw invalid(); }
  } else if (epoch.allowedTranslatorId !== null || proof.body_sha256 !== bodyHash) throw invalid();
  const fingerprint = await sha256Hex(JSON.stringify(['protected-sender.v3', originalFingerprint, input.path, bodyHash, stableTranslation]));
  const claimId = await senderRequestId(input.workspaceId, input.agentId, input.requestKey);
  async function replay(db: EngineDb): Promise<{ data: T; replayed: boolean } | undefined> {
    const [prior] = await db.select().from(directDmIdempotency).where(eq(directDmIdempotency.id, claimId));
    if (!prior) return;
    if (!prior.senderBinding || prior.fingerprint !== fingerprint) throw conflict();
    const [original] = await db.select({ id: messages.id }).from(messages).where(and(eq(messages.id, prior.messageId), eq(messages.workspaceId, input.workspaceId), eq(messages.agentId, input.agentId)));
    if (!original) throw codedError('Original accepted message is unavailable', 'sender_original_unavailable', 410);
    return { data: prior.response as T, replayed: true };
  }
  const prior = await committedSenderRead(input.db, replay);
  if (prior) return prior;
  if (input.legacyKv && input.legacyScope) {
    let legacy: unknown;
    try { legacy = await input.legacyKv.get(await buildIdempotencyStorageKey(input.workspaceId, input.agentId, input.legacyScope, input.requestKey)); }
    catch { throw unavailable(); }
    if (legacy !== null && legacy !== undefined) throw conflict(); // Never upgrade a cached legacy success.
  }
  const authority = await resolution(config, { operation: 'renew', enrollment_request_id: input.requestKey, approved_enrollment_ref: epoch.enrollmentRef, runtime_public_key: epoch.publicKey, expected_current_id: epoch.id }, input.workspaceId, input.agentId, 'send', epoch.id);
  try {
    return await atomic(input.db, async (tx) => {
      let recipientIds: string[];
      if (input.path === '/v1/dm') {
        if (!input.recipientIds) throw unavailable();
        recipientIds = await input.recipientIds(tx);
      } else {
        const parentId = input.path.split('/')[3];
        const rows = await tx.select({ agentId: dmParticipants.agentId }).from(messages)
          .innerJoin(dmConversations, eq(dmConversations.channelId, messages.channelId))
          .innerJoin(dmParticipants, eq(dmParticipants.conversationId, dmConversations.id))
          .where(and(eq(messages.workspaceId, input.workspaceId), eq(messages.id, parentId), eq(dmConversations.dmType, '1:1')));
        recipientIds = rows.map((row) => row.agentId);
        if (!recipientIds.includes(input.agentId)) throw invalid();
      }
      // Delivery allocation takes these same agent locks in ID order. Taking
      // the sender alone first can deadlock opposite-direction PostgreSQL DMs.
      await withSeqLock(tx, { kind: 'delivery', workspaceId: input.workspaceId, agentIds: [...new Set([input.agentId, ...recipientIds])] }, async () => undefined);
      await lockActor(tx, input.workspaceId, input.agentId);
      const winner = await replay(tx); if (winner) return winner;
      const current = await senderEpoch(tx, input.workspaceId, input.agentId, epoch.id);
      if (current.retiredAt || current.publicKey !== epoch.publicKey || current.enrollmentRevision !== authority.revision || current.logicalRuntimeId !== authority.logical_runtime_id || current.allowedTranslatorId !== authority.allowed_translator_id) throw stale();
      fresh(authority);
      if (translationExpiresAt !== undefined && translationExpiresAt <= Date.now()) throw invalid();
      await tx.update(senderIncarnations).set({ fence: sql`${senderIncarnations.fence} + 1`, observedAt: new Date(authority.observed_at), validUntil: new Date(authority.valid_until) }).where(eq(senderIncarnations.id, current.id));
      await tx.insert(directDmIdempotency).values({ id: claimId, workspaceId: input.workspaceId, messageId: '', fingerprint, response: {} });
      const result = await input.operation(tx);
      if (typeof result.id !== 'string') throw unavailable();
      const [message] = await tx.select().from(messages).where(and(eq(messages.id, result.id), eq(messages.workspaceId, input.workspaceId), eq(messages.agentId, input.agentId)));
      if (!message) throw unavailable();
      const [conversation] = await tx.select().from(dmConversations).where(eq(dmConversations.channelId, message.channelId));
      if (!conversation || conversation.dmType !== '1:1') throw invalid(); // OP intake is local one-to-one DM only.
      if (targetKind === 'parent' && (input.path !== `/v1/messages/${targetId}/replies` || message.replyToMessageId !== targetId)) throw invalid();
      if (targetKind === 'agent') {
        if (input.path !== '/v1/dm') throw invalid();
        const participants = await tx.select({ id: dmParticipants.agentId }).from(dmParticipants).where(eq(dmParticipants.conversationId, conversation.id));
        if (!participants.some((p) => p.id === targetId) || (targetId === input.agentId && participants.some((p) => p.id !== input.agentId))) throw invalid();
      }
      if (input.path !== '/v1/dm') {
        const eventData = buildThreadReplyEventData(result, { channelName: typeof result.channel_name === 'string' ? result.channel_name : '', fromName: typeof result.agent_name === 'string' ? result.agent_name : 'unknown' });
        const recipients = await tx.select({ agent_id: deliveries.agentId, agent_name: agents.name, delivery_id: deliveries.id, seq: deliveries.seq }).from(deliveries).innerJoin(agents, eq(agents.id, deliveries.agentId)).where(and(eq(deliveries.workspaceId, input.workspaceId), eq(deliveries.messageId, message.id)));
        const webhookData = { ...eventData, recipients };
        const payload = transformForClient({ type: 'thread.reply', workspace_id: input.workspaceId, data: eventData, timestamp: message.createdAt.toISOString() });
        await tx.insert(pendingEvents).values({ id: message.id, workspaceId: input.workspaceId, eventType: 'thread.reply', payload: webhookData, maxAttempts: 32 });
        const event = await seqLockedWrite(tx, { kind: 'workspace_event', workspaceId: input.workspaceId }, buildWorkspaceEventWrite(tx, input.workspaceId, { type: 'thread.reply', payload }));
        const [row] = event as { seq: number }[];
        if (!row) throw unavailable();
        Object.assign(result, { _notifications_durable: true });
        input.captureReplyEvent?.({ seq: row.seq, payload, webhookData, outboxId: message.id }); // capture only; transport waits for COMMIT.
      }
      const binding = { v: 3, workspace_id: input.workspaceId, agent_id: input.agentId, message_id: message.id, registration_epoch: epoch.id, approved_enrollment_ref: epoch.enrollmentRef, logical_runtime_id: epoch.logicalRuntimeId, accepted_at: message.createdAt.toISOString(), original_proof_sha256: originalFingerprint, accepted_request_sha256: bodyHash, accepted_text_sha256: await sha256Hex(message.body), enrollment_revision: authority.revision, observed_at: authority.observed_at, valid_until: authority.valid_until, proof_mode: input.translation ? 'gate' : 'direct' };
      await tx.update(directDmIdempotency).set({ messageId: message.id, response: result, senderBinding: binding }).where(eq(directDmIdempotency.id, claimId));
      fresh(authority); // A blocking transaction cannot publish an expired observation.
      if (translationExpiresAt !== undefined && translationExpiresAt <= Date.now()) throw invalid();
      return { data: result, replayed: false };
    });
  } catch (error) {
    const winner = await committedSenderRead(input.db, replay); if (winner) return winner;
    throw error;
  }
}
export async function senderOutcome(db: EngineDb, workspaceId: string, agentId: string, key: string, epochId: string, originalHash: string) {
  return committedSenderRead(db, async (tx) => {
    const [row] = await tx.select().from(directDmIdempotency).where(and(eq(directDmIdempotency.id, await senderRequestId(workspaceId, agentId, key)), eq(directDmIdempotency.workspaceId, workspaceId)));
    if (!row) return { status: 'missing' };
    if (!row.senderBinding || row.senderBinding.registration_epoch !== epochId || row.senderBinding.original_proof_sha256 !== originalHash) throw conflict();
    const [message] = await tx.select({ id: messages.id }).from(messages).where(and(eq(messages.workspaceId, workspaceId), eq(messages.agentId, agentId), eq(messages.id, row.messageId)));
    if (!message) throw codedError('Original accepted message is unavailable', 'sender_original_unavailable', 410);
    return { status: 'accepted', message_id: message.id, outcome: stripDeliveryInternals(row.response) };
  });
}
/** Unqualified keyed DM replies contend in the SAME durable actor/key namespace.
 * On adapters unable to qualify writes, retain the old route behavior after the
 * protected-claim check; a protected fresh write is disabled on those handles. */
export async function unqualifiedSenderReply<T extends Record<string, unknown>>(db: EngineDb, workspaceId: string, agentId: string, key: string | undefined, path: string, rawBody: string, operation: (tx: EngineDb) => Promise<T>): Promise<T> {
  await assertNoProtectedSenderClaim(db, workspaceId, agentId, key);
  if (!key || !hasTransactionCapability(db)) return operation(db);
  const id = await senderRequestId(workspaceId, agentId, key);
  const fingerprint = await sha256Hex(JSON.stringify(['unsigned-reply.v3', path, rawBody]));
  return atomic(db, async (tx) => {
    const [prior] = await tx.select().from(directDmIdempotency).where(eq(directDmIdempotency.id, id));
    if (prior) {
      if (prior.senderBinding || prior.fingerprint !== fingerprint) throw conflict();
      return { ...(prior.response as T), _idempotency_replayed: true };
    }
    // The unique durable claim serializes same-key contenders without taking
    // a sender row out of delivery lock order. PostgreSQL's losing INSERT waits
    // for the winner's COMMIT before the following READ COMMITTED lookup.
    const inserted = await tx.insert(directDmIdempotency).values({ id, workspaceId, messageId: '', fingerprint, response: {} }).onConflictDoNothing().returning({ id: directDmIdempotency.id });
    if (!inserted.length) {
      const [winner] = await tx.select().from(directDmIdempotency).where(eq(directDmIdempotency.id, id));
      if (!winner) throw unavailable();
      if (winner.senderBinding || winner.fingerprint !== fingerprint) throw conflict();
      return { ...(winner.response as T), _idempotency_replayed: true };
    }
    const result = await operation(tx);
    if (typeof result.id !== 'string') throw unavailable();
    await tx.update(directDmIdempotency).set({ messageId: result.id, response: result }).where(eq(directDmIdempotency.id, id));
    return result;
  });
}
