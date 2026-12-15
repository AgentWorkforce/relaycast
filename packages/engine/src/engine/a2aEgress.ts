import { and, eq, or, sql, lte, inArray, asc, isNull } from 'drizzle-orm';
import { a2aAgents, a2aEgress, a2aInbound, directDmIdempotency, messages, agents } from '../db/tables.js';
import { runAtomicWrites, type EngineDb } from '../ports/database.js';
import { randomUuid } from '../lib/crypto.js';
import { codedError } from '../lib/httpError.js';
import { sendToExternalAgent } from './a2a.js';

/** Same finite retry horizon as HTTP idempotency; payloads never dispatch after it. */
export const A2A_EGRESS_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DIRECT_DM_IDEMPOTENCY_CLEANUP_BATCH_SIZE = 500;
const batchLimit = (limit: number) => Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 20;
const directClaimBatchLimit = (limit: number) => Number.isFinite(limit)
  ? Math.max(1, Math.min(1_000, Math.floor(limit)))
  : DIRECT_DM_IDEMPOTENCY_CLEANUP_BATCH_SIZE;
const expired = (intent: typeof a2aEgress.$inferSelect) => intent.createdAt.getTime() + A2A_EGRESS_RETRY_WINDOW_MS <= Date.now();
const notRetained = () => codedError('Accepted A2A message is no longer retained', 'a2a_message_not_retained', 410);
const targetGone = () => codedError('Accepted A2A target no longer registered at its original endpoint', 'a2a_target_gone', 410);
const windowExpired = () => codedError('Accepted A2A retry window expired', 'a2a_egress_expired', 410);

const cleanupEligible = (now: Date) => and(
  lte(a2aEgress.createdAt, new Date(now.getTime() - A2A_EGRESS_RETRY_WINDOW_MS)),
  or(
    sql`${a2aEgress.leaseUntil} IS NULL`,
    lte(a2aEgress.leaseUntil, now),
    sql`${a2aEgress.status} != 'sending'`,
  ),
);

async function validateSource(db: EngineDb, intent: typeof a2aEgress.$inferSelect) {
  if (expired(intent)) throw windowExpired();
  const [source] = await db.select({ id: messages.id }).from(messages).where(and(
    eq(messages.id, intent.messageId), eq(messages.workspaceId, intent.workspaceId),
  ));
  if (!source) throw notRetained();
}

/** Durable admission and a lease exclude concurrent senders. A crash after remote
 * acceptance can replay the same message_id and HTTP Idempotency-Key; receivers
 * must deduplicate them. Arbitrary receivers still have at-least-once delivery.
 */
/** `fetchImpl` is the outbound transport; hosts with a guarded transport pass it. */
export async function dispatchA2aEgress(
  db: EngineDb,
  id: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<void> {
  const [existing] = await db.select().from(a2aEgress).where(eq(a2aEgress.id, id));
  if (!existing) throw windowExpired();
  if (existing.status === 'failed') throw codedError(existing.lastError ?? 'A2A upstream rejected the accepted message', existing.errorCode ?? 'a2a_upstream_rejected', existing.errorStatus ?? 502);
  if (existing.status === 'sent') {
    await validateSource(db, existing);
    return;
  }
  const token = randomUuid();
  const [intent] = await db.update(a2aEgress).set({
    status: 'sending', claimToken: token, leaseUntil: new Date(Date.now() + 120_000),
    attempts: sql`${a2aEgress.attempts} + 1`,
  }).where(and(eq(a2aEgress.id, id), or(
    and(eq(a2aEgress.status, 'pending'), or(
      sql`${a2aEgress.leaseUntil} IS NULL`, lte(a2aEgress.leaseUntil, new Date()),
      lte(a2aEgress.createdAt, new Date(Date.now() - A2A_EGRESS_RETRY_WINDOW_MS)),
      sql`NOT EXISTS (SELECT 1 FROM messages WHERE id = ${a2aEgress.messageId} AND workspace_id = ${a2aEgress.workspaceId})`,
      sql`NOT EXISTS (SELECT 1 FROM a2a_agents t JOIN agents a ON a.id = t.relay_agent_id AND a.workspace_id = t.workspace_id
        WHERE t.id = ${a2aEgress.targetId} AND t.workspace_id = ${a2aEgress.workspaceId} AND t.external_url = ${a2aEgress.externalUrl})`,
    )),
    and(eq(a2aEgress.status, 'sending'), lte(a2aEgress.leaseUntil, new Date())),
  ))).returning();
  if (!intent) throw codedError('Accepted A2A message is being sent; retry the same key', 'a2a_egress_in_progress', 409);
  try {
    if (!intent.payload) throw notRetained();
    await sendToExternalAgent(intent.externalUrl, intent.payload, undefined, async () => {
      // Read one coherent tuple immediately before EACH fetch, including transport
      // retries. Credentials exist only in memory; never pair a rotated URL with
      // the captured endpoint. A live lease also excludes concurrent cleanup.
      const [current] = await db.select({ intent: a2aEgress, source: messages.id, target: a2aAgents, recipient: agents.id })
        .from(a2aEgress)
        .leftJoin(messages, and(eq(messages.id, a2aEgress.messageId), eq(messages.workspaceId, a2aEgress.workspaceId)))
        .leftJoin(a2aAgents, and(eq(a2aAgents.id, a2aEgress.targetId), eq(a2aAgents.workspaceId, a2aEgress.workspaceId)))
        .leftJoin(agents, and(eq(agents.id, a2aAgents.relayAgentId), eq(agents.workspaceId, a2aEgress.workspaceId)))
        .where(and(eq(a2aEgress.id, id), eq(a2aEgress.claimToken, token), eq(a2aEgress.status, 'sending')));
      if (!current || expired(current.intent)) throw windowExpired();
      if (!current.source) throw notRetained();
      if (!current.target || !current.recipient || current.target.externalUrl !== intent.externalUrl) throw targetGone();
      return { scheme: current.target.authScheme, credential: current.target.authCredential };
    }, intent.id, fetchImpl);
  } catch (error) {
    const failure = error as Error & { retryable?: boolean; status?: number; code?: string };
    const retryable = failure.retryable === true || (failure.retryable !== false && !(failure.status && failure.status >= 400 && failure.status < 500));
    // Upstream error bodies may contain secrets; persist/report only engine text.
    const message = failure.code === 'a2a_message_not_retained' ? notRetained().message
      : failure.code === 'a2a_target_gone' ? targetGone().message
      : failure.code === 'a2a_egress_expired' ? windowExpired().message
      : 'A2A transport failed for the accepted message';
    await db.update(a2aEgress).set({
      status: retryable ? 'pending' : 'failed', claimToken: null,
      leaseUntil: retryable ? new Date(Date.now() + 30_000) : null,
      ...(retryable ? {} : { payload: null }),
      lastError: message, errorStatus: failure.status ?? 500, errorCode: failure.code ?? 'internal_error',
    }).where(and(eq(a2aEgress.id, id), eq(a2aEgress.claimToken, token)));
    throw codedError(message, failure.code ?? 'internal_error', failure.status ?? 500);
  }
  await runAtomicWrites(db, tx => [
    tx.update(a2aAgents).set({ messagesSent: sql`${a2aAgents.messagesSent} + 1` })
      .where(and(eq(a2aAgents.id, intent.targetId), sql`EXISTS (SELECT 1 FROM a2a_egress WHERE id = ${id} AND claim_token = ${token} AND status = 'sending')`)),
    tx.update(a2aEgress).set({ status: 'sent', payload: null, claimToken: null, leaseUntil: null, lastError: null, errorStatus: null, errorCode: null })
      .where(and(eq(a2aEgress.id, id), eq(a2aEgress.claimToken, token))),
  ], { requireAtomic: true });
}

/** Indexed, bounded deletion after the retry horizon. Active transport leases
 * are retained until settlement/lease expiry; cleanup never revokes their claim.
 * After deletion a key is fresh, as with the existing HTTP idempotency contract.
 */
export async function cleanupA2aEgress(db: EngineDb, limit = 20): Promise<number> {
  const candidates = db.select({ id: a2aEgress.id }).from(a2aEgress).where(cleanupEligible(new Date()))
    .orderBy(asc(a2aEgress.createdAt), asc(a2aEgress.id)).limit(batchLimit(limit));
  const deleted = await db.delete(a2aEgress).where(inArray(a2aEgress.id, candidates)).returning({ id: a2aEgress.id });
  return deleted.length;
}

/** Remove one expired request identity before the caller admits a fresh use of
 * its key. A live transport lease wins the race and keeps the row until a
 * later retry or maintenance pass.
 */
export async function expireA2aEgressForReuse(
  db: EngineDb,
  id: string,
  now = new Date(),
): Promise<boolean> {
  const deleted = await db.delete(a2aEgress)
    .where(and(eq(a2aEgress.id, id), cleanupEligible(now)))
    .returning({ id: a2aEgress.id });
  return deleted.length > 0;
}

/** Bounded cleanup for transport-independent DM request claims. Once the
 * 24-hour replay window ends, the same caller key is intentionally fresh for
 * unbound claims. Protected sender-bound claims are excluded and retained until
 * workspace deletion.
 */
export async function cleanupDirectDmIdempotency(
  db: EngineDb,
  limit = DIRECT_DM_IDEMPOTENCY_CLEANUP_BATCH_SIZE,
  now = new Date(),
): Promise<number> {
  const expired = db.select({ id: directDmIdempotency.id })
    .from(directDmIdempotency)
    .where(and(isNull(directDmIdempotency.senderBinding), lte(directDmIdempotency.createdAt, new Date(now.getTime() - A2A_EGRESS_RETRY_WINDOW_MS))))
    .orderBy(asc(directDmIdempotency.createdAt), asc(directDmIdempotency.id))
    .limit(directClaimBatchLimit(limit));
  // Recheck eligibility after lock waits: a selected row may have been bound or recreated.
  const deleted = await db.delete(directDmIdempotency)
    .where(and(inArray(directDmIdempotency.id, expired), isNull(directDmIdempotency.senderBinding), lte(directDmIdempotency.createdAt, new Date(now.getTime() - A2A_EGRESS_RETRY_WINDOW_MS))))
    .returning({ id: directDmIdempotency.id });
  return deleted.length;
}

/** Existing Node/HOST maintenance entrypoint includes bounded retention cleanup. */
export async function sweepPendingA2aEgress(
  db: EngineDb,
  limit = 20,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<{ attempted: number; failed: number }> {
  const due = await db.select({ id: a2aEgress.id }).from(a2aEgress).where(and(
    or(eq(a2aEgress.status, 'pending'), eq(a2aEgress.status, 'sending')),
    or(sql`${a2aEgress.leaseUntil} IS NULL`, lte(a2aEgress.leaseUntil, new Date())),
  )).limit(batchLimit(limit));
  let failed = 0;
  for (const intent of due) {
    try { await dispatchA2aEgress(db, intent.id, fetchImpl); } catch { failed++; }
  }
  await cleanupA2aEgress(db, limit);
  // Direct request claims arrive on every keyed /v1/dm call and are unrelated
  // to the small transport retry budget. Give them their own bounded batch so
  // a rotating hosted cron cannot accumulate snapshots beyond message retention.
  await cleanupDirectDmIdempotency(db, DIRECT_DM_IDEMPOTENCY_CLEANUP_BATCH_SIZE);
  const inboundExpired = db.select({ id: a2aInbound.id }).from(a2aInbound)
    .where(lte(a2aInbound.createdAt, new Date(Date.now() - A2A_EGRESS_RETRY_WINDOW_MS)))
    .orderBy(asc(a2aInbound.createdAt), asc(a2aInbound.id)).limit(batchLimit(limit));
  await db.delete(a2aInbound).where(inArray(a2aInbound.id, inboundExpired));
  return { attempted: due.length, failed };
}
