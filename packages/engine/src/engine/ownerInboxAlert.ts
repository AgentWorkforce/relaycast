import { and, asc, eq, gt, inArray, isNull, lte, gte, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import {
  mobilePushDevices,
  ownerInboxAlertCredentials,
  ownerInboxAlertDeliveries,
  ownerInboxAlerts,
} from '../db/tables.js';
import * as sqlx from '../db/sqlx.js';
import { randomUuid, sha256Hex } from '../lib/crypto.js';
import { runAtomic } from '../ports/database.js';
import type { ApnsSend } from '../ports/mobilePush.js';
import { removeDeadPushDevice } from './mobilePushDevice.js';

/**
 * Generic "an agent is waiting for you" alerts for one person's inbox
 * (docs/mobile-push.md). The control plane that owns the request sends a hint
 * holding only ids and a deadline; this stores it once and pushes fixed text
 * to the person's registered devices. The alert rows are the queue: a hint is
 * accepted once its row is committed, and a delivery is retried until it
 * settles or the alert expires, across restarts and server processes.
 */

/** Longest a hint may ask to live. */
export const OWNER_INBOX_MAX_TTL_SECONDS = 86_400;
/** New alerts per scope per rolling hour: the source's own ceiling of 400 requests a minute. */
export const OWNER_INBOX_HOURLY_LIMIT = 400 * 60;
export const OWNER_INBOX_DEVICE_LIMIT = 20;
export const OWNER_INBOX_MAX_ATTEMPTS = 10;
const SEND_LEASE_SECONDS = 60;
const RETENTION_SECONDS = 7 * 86_400;
const PRUNE_BATCH = 500;
/** Devices of one alert sent to at once. */
const SEND_CONCURRENCY = 4;

/** Retry delay after attempt `attempts`: 5 s doubling to 5 min. */
export function ownerInboxBackoffSeconds(attempts: number): number {
  return Math.min(5 * 2 ** (attempts - 1), 300);
}

export interface OwnerInboxScope {
  id: string;
  workspaceId: string;
  recipientId: string;
  /** Unix seconds. */
  expiresAt: number;
}

export interface OwnerInboxHint {
  idempotencyKey: string;
  requestId: string;
  /** Unix seconds. */
  expiresAt: number;
}

const epoch = () => Math.floor(Date.now() / 1000);
const at = (seconds: number) => new Date(seconds * 1000);

/** The scope while its grant, workspace and human recipient are all live. */
function liveScope(db: object, scopeId: string): SQL {
  return sql`SELECT s.id, s.workspace_id, s.recipient_id, s.expires_at
    FROM owner_inbox_alert_scopes s
    JOIN workspaces w ON w.id = s.workspace_id
    JOIN agents a ON a.id = s.recipient_id AND a.workspace_id = s.workspace_id
    WHERE s.id = ${scopeId} AND s.revoked_at IS NULL AND s.expires_at > ${sqlx.now(db)}
      AND (w.expires_at IS NULL OR w.expires_at > ${sqlx.now(db)})
      AND a.type = 'human' AND a.status <> 'released'`;
}

function liveCredential(db: object, tokenHash: string, scopeId: string): SQL {
  return sql`SELECT 1 FROM owner_inbox_alert_credentials c
    WHERE c.token_hash = ${tokenHash} AND c.scope_id = ${scopeId}
      AND c.revoked_at IS NULL AND c.expires_at > ${sqlx.now(db)}`;
}

async function readLiveScope(db: Db, scopeId: string): Promise<OwnerInboxScope | undefined> {
  const [row] = await sqlx.all<{ id: string; workspace_id: string; recipient_id: string; expires_at: number | string }>(
    db, liveScope(db, scopeId));
  return row && {
    id: row.id, workspaceId: row.workspace_id, recipientId: row.recipient_id, expiresAt: Number(row.expires_at),
  };
}

/** The scope a live enqueue credential may alert; the reason when it may not. */
export async function authenticateOwnerInboxCredential(
  db: Db, token: string,
): Promise<{ ok: true; tokenHash: string; scope: OwnerInboxScope } | { ok: false; code: 'unauthorized' | 'scope_unavailable' }> {
  const tokenHash = await sha256Hex(token);
  const [credential] = await db.select({ scopeId: ownerInboxAlertCredentials.scopeId })
    .from(ownerInboxAlertCredentials)
    .where(and(
      eq(ownerInboxAlertCredentials.tokenHash, tokenHash),
      isNull(ownerInboxAlertCredentials.revokedAt),
      gt(ownerInboxAlertCredentials.expiresAt, at(epoch())),
    ));
  if (!credential) return { ok: false, code: 'unauthorized' };
  const scope = await readLiveScope(db, credential.scopeId);
  return scope ? { ok: true, tokenHash, scope } : { ok: false, code: 'scope_unavailable' };
}

export type AcceptHintResult = 'accepted' | 'invalid_expiry' | 'not_accepted' | 'idempotency_conflict' | 'scope_unavailable';

/** Store one hint. `accepted` means its row is durable; an exact retry is accepted again without a second row. */
export async function acceptOwnerInboxHint(
  db: Db, grant: { tokenHash: string; scope: OwnerInboxScope }, hint: OwnerInboxHint,
): Promise<AcceptHintResult> {
  const { scope, tokenHash } = grant;
  const now = epoch();
  if (hint.expiresAt <= now || hint.expiresAt > now + OWNER_INBOX_MAX_TTL_SECONDS || hint.expiresAt > scope.expiresAt) {
    return 'invalid_expiry';
  }
  const id = await sha256Hex(JSON.stringify([scope.id, hint.idempotencyKey]));
  // The grant is checked again in the write: reading the body took time.
  const authorized = sql`EXISTS (${liveScope(db, scope.id)}) AND EXISTS (${liveCredential(db, tokenHash, scope.id)})`;
  // Concurrent copies can conflict on the deterministic primary key as well as the scope/key index.
  await sqlx.run(db, sql`INSERT INTO owner_inbox_alerts (id, scope_id, idempotency_key, request_id, expires_at)
    SELECT ${sqlx.textParam(db, id)}, ${sqlx.textParam(db, scope.id)}, ${sqlx.textParam(db, hint.idempotencyKey)},
      ${sqlx.textParam(db, hint.requestId)}, ${sqlx.numericParam(db, hint.expiresAt)}
    WHERE ${authorized}
      AND (SELECT count(*) FROM owner_inbox_alerts recent
        WHERE recent.scope_id = ${scope.id} AND recent.created_at > ${sqlx.now(db)} - 3600) < ${OWNER_INBOX_HOURLY_LIMIT}
    ON CONFLICT DO NOTHING`);
  const [stored] = await db.select({ requestId: ownerInboxAlerts.requestId, expiresAt: ownerInboxAlerts.expiresAt })
    .from(ownerInboxAlerts)
    .where(and(eq(ownerInboxAlerts.scopeId, scope.id), eq(ownerInboxAlerts.idempotencyKey, hint.idempotencyKey)));
  const [live] = await sqlx.all(db, sql`SELECT 1 AS ok WHERE ${authorized}`);
  if (!live) return 'scope_unavailable';
  if (!stored) return 'not_accepted';
  if (stored.requestId !== hint.requestId || stored.expiresAt.getTime() !== hint.expiresAt * 1000) {
    return 'idempotency_conflict';
  }
  return 'accepted';
}

/** Alerts with something to do now, oldest first: not planned yet, or a device whose lease or retry delay is over. */
export async function dueOwnerInboxAlerts(db: Db, limit: number): Promise<string[]> {
  const rows = await sqlx.all<{ id: string }>(db, sql`SELECT a.id FROM owner_inbox_alerts a
    WHERE a.expires_at > ${sqlx.now(db)} AND (a.planned_at IS NULL OR EXISTS (
      SELECT 1 FROM owner_inbox_alert_deliveries d
      WHERE d.alert_id = a.id AND d.status = 'pending' AND d.lease_until <= ${sqlx.now(db)}))
    ORDER BY a.created_at, a.id LIMIT ${limit}`);
  return rows.map((row) => row.id);
}

/** Snapshot the recipient's devices, once. A device registered later does not get this alert. */
async function planAlert(db: Db, alertId: string, scope: OwnerInboxScope | undefined): Promise<void> {
  await runAtomic(db, async (tx) => {
    // The update claims the plan: a concurrent planner waits on the row, then matches nothing.
    const claimed = await tx.update(ownerInboxAlerts).set({ plannedAt: sqlx.now(db) })
      .where(and(eq(ownerInboxAlerts.id, alertId), isNull(ownerInboxAlerts.plannedAt)))
      .returning({ id: ownerInboxAlerts.id });
    if (claimed.length === 0 || !scope) return;
    const devices = await tx.select().from(mobilePushDevices)
      .where(and(eq(mobilePushDevices.workspaceId, scope.workspaceId), eq(mobilePushDevices.agentId, scope.recipientId)))
      .orderBy(asc(mobilePushDevices.deviceToken)).limit(OWNER_INBOX_DEVICE_LIMIT);
    if (devices.length === 0) return;
    await tx.insert(ownerInboxAlertDeliveries).values(devices.map((device) => ({
      alertId,
      deviceToken: device.deviceToken,
      environment: device.environment,
      apnsTopic: device.apnsTopic,
      deviceGeneration: device.registrationGeneration,
      leaseUntil: at(0),
    })));
  });
}

export interface OwnerInboxLog {
  (level: 'warn' | 'error', message: string, fields: Record<string, unknown>): void;
}

/**
 * Plan (once) and send one alert to each device that is due. Safe to run from
 * several processes: each device is claimed with a lease before it is sent to.
 */
export async function deliverOwnerInboxAlert(db: Db, alertId: string, send: ApnsSend, log: OwnerInboxLog): Promise<void> {
  // Use the same database clock as dueOwnerInboxAlerts for expiry, claims and retries.
  const now = sqlx.now(db);
  const [alert] = await db.select().from(ownerInboxAlerts)
    .where(and(eq(ownerInboxAlerts.id, alertId), gt(ownerInboxAlerts.expiresAt, now)));
  if (!alert) return;
  const scope = await readLiveScope(db, alert.scopeId);
  if (alert.plannedAt === null) await planAlert(db, alert.id, scope);
  const pending = and(eq(ownerInboxAlertDeliveries.alertId, alert.id), eq(ownerInboxAlertDeliveries.status, 'pending'));
  // A lost grant or recipient, or a process that died on the last attempt, settles here.
  await db.update(ownerInboxAlertDeliveries).set({ status: 'dropped', settledAt: now }).where(and(
    pending,
    lte(ownerInboxAlertDeliveries.leaseUntil, now),
    ...(scope ? [gte(ownerInboxAlertDeliveries.attempts, OWNER_INBOX_MAX_ATTEMPTS)] : []),
  ));
  if (!scope) return;
  const devices = await db.select().from(ownerInboxAlertDeliveries)
    .where(and(pending, lte(ownerInboxAlertDeliveries.leaseUntil, now)))
    .orderBy(asc(ownerInboxAlertDeliveries.deviceToken)).limit(OWNER_INBOX_DEVICE_LIMIT);
  for (let start = 0; start < devices.length; start += SEND_CONCURRENCY) {
    const outcomes = await Promise.allSettled(devices.slice(start, start + SEND_CONCURRENCY)
      .map((device) => deliverToDevice(db, alert, scope, device, send, log)));
    for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
  }
}

async function deliverToDevice(
  db: Db,
  alert: typeof ownerInboxAlerts.$inferSelect,
  scope: OwnerInboxScope,
  device: typeof ownerInboxAlertDeliveries.$inferSelect,
  send: ApnsSend,
  log: OwnerInboxLog,
): Promise<void> {
  const row = and(
    eq(ownerInboxAlertDeliveries.alertId, alert.id),
    eq(ownerInboxAlertDeliveries.deviceToken, device.deviceToken),
    eq(ownerInboxAlertDeliveries.status, 'pending'),
  );
  const leaseId = randomUuid();
  const now = sqlx.now(db);
  const [claimed] = await db.update(ownerInboxAlertDeliveries)
    .set({ leaseId, leaseUntil: sql`${now} + ${SEND_LEASE_SECONDS}`, attempts: sql`${ownerInboxAlertDeliveries.attempts} + 1` })
    .where(and(row, lte(ownerInboxAlertDeliveries.leaseUntil, now)))
    .returning({ attempts: ownerInboxAlertDeliveries.attempts });
  if (!claimed) return;
  // Only the holder of this lease settles the row.
  const settle = (set: { status: 'pending' | 'delivered' | 'dropped'; leaseUntil?: SQL }) =>
    db.update(ownerInboxAlertDeliveries)
      .set({ ...set, settledAt: set.status === 'pending' ? null : now })
      .where(and(row, eq(ownerInboxAlertDeliveries.leaseId, leaseId)));

  const expiresAt = Math.floor(alert.expiresAt.getTime() / 1000);
  // Last look before the push: the same registration, a live grant and an unexpired alert.
  const [authorized] = await db.select({ deviceToken: mobilePushDevices.deviceToken }).from(mobilePushDevices).where(and(
    eq(mobilePushDevices.deviceToken, device.deviceToken),
    eq(mobilePushDevices.registrationGeneration, device.deviceGeneration),
    eq(mobilePushDevices.workspaceId, scope.workspaceId),
    eq(mobilePushDevices.agentId, scope.recipientId),
    sql`EXISTS (${liveScope(db, scope.id)})`,
    sql`${sqlx.numericParam(db, expiresAt)} > ${now}`,
  ));
  if (!authorized) {
    await settle({ status: 'dropped' });
    return;
  }

  const outcome = await send({
    deviceToken: device.deviceToken,
    environment: device.environment,
    topic: device.apnsTopic,
    collapseId: alert.id,
    expiresAt,
    // Fixed text only: a lock screen shows no request content and decides nothing.
    payload: {
      aps: { alert: { title: 'Needs your input', body: 'An agent is waiting for you in Agent Relay.' }, sound: 'default' },
      owner_inbox: { version: 1, notification_id: alert.id },
    },
  });
  if (outcome.result === 'delivered') {
    await settle({ status: 'delivered' });
    return;
  }
  const retrying = outcome.result === 'retry' && claimed.attempts < OWNER_INBOX_MAX_ATTEMPTS;
  log(outcome.result === 'unregistered' ? 'warn' : 'error', 'owner inbox push not delivered', {
    alert_id: alert.id,
    workspace_id: scope.workspaceId,
    apns_environment: device.environment,
    apns_topic: device.apnsTopic,
    reason: outcome.reason,
    attempt: claimed.attempts,
    retrying,
  });
  if (outcome.result === 'unregistered') await removeDeadPushDevice(db, device.deviceToken, device.deviceGeneration);
  await settle(retrying
    ? { status: 'pending', leaseUntil: sql`${now} + ${ownerInboxBackoffSeconds(claimed.attempts)}` }
    : { status: 'dropped' });
}

/** Delete receipts seven days after their alert expired (deliveries cascade). Returns true when more may remain. */
export async function pruneOwnerInboxAlerts(db: Db): Promise<boolean> {
  const old = db.select({ id: ownerInboxAlerts.id }).from(ownerInboxAlerts)
    .where(lte(ownerInboxAlerts.expiresAt, sql`${sqlx.now(db)} - ${RETENTION_SECONDS}`))
    .orderBy(asc(ownerInboxAlerts.expiresAt)).limit(PRUNE_BATCH);
  const removed = await db.delete(ownerInboxAlerts).where(inArray(ownerInboxAlerts.id, old)).returning({ id: ownerInboxAlerts.id });
  return removed.length === PRUNE_BATCH;
}
