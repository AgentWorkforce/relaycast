import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { PrivateEvidenceSchema, type PrivateEvidence } from '@relaycast/types';
import type { getDb } from '../db/index.js';
import * as sqlx from '../db/sqlx.js';
import { messages } from '../db/tables.js';

/** Unknown fields are stripped by old send routes. Require a dedicated path
 * and reject mixing evidence with the legacy claim, including an explicit null. */
export function parsePrivateEvidence(
  withEvidence: boolean,
  body: { private_evidence?: unknown; owner_approval?: unknown },
): { ok: true; value?: PrivateEvidence } | { ok: false } {
  if (!withEvidence) return { ok: body.private_evidence === undefined };
  if (body.owner_approval !== undefined) return { ok: false };
  const parsed = PrivateEvidenceSchema.safeParse(body.private_evidence);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
}

export function messageHasPrivateEvidence() {
  return sql<number>`(${messages.privateEvidence} IS NOT NULL)`.mapWith((v: unknown) => Number(v) === 1 ? 1 : 0);
}

export function privateEvidenceFlag(has: unknown): { has_private_evidence?: true } {
  return has ? { has_private_evidence: true } : {};
}

/** Never copy the excerpt into a receipt. The trigger rejects every other change. */
export async function redactPrivateExcerpt(db: ReturnType<typeof getDb>, workspaceId: string, messageId: string) {
  const at = new Date().toISOString();
  const field = messages.privateEvidence;
  const target = and(eq(messages.workspaceId, workspaceId), eq(messages.id, messageId), isNotNull(field));
  const redacted = sqlx.jsonSet(db, sqlx.jsonSet(db, field, '$.excerpt', sql`NULL`, 'json'),
    '$.excerpt_redacted_at', sql`${at}`, 'text');
  const updated = await db.update(messages)
    .set({ privateEvidence: redacted as unknown as Record<string, unknown> })
    .where(and(target, sql`${sqlx.jsonType(db, field, '$.excerpt')} IN ('text', 'string')`,
      sql`${sqlx.jsonType(db, field, '$.excerpt_redacted_at')} IS NULL`))
    .returning({ id: messages.id });
  if (updated.length) return { message_id: messageId, excerpt_redacted_at: at, already_redacted: false };
  const [row] = await db.select({ at: sqlx.jsonGet(db, field, { bind: '$.excerpt_redacted_at' }) }).from(messages).where(target);
  return typeof row?.at === 'string' ? { message_id: messageId, excerpt_redacted_at: row.at, already_redacted: true } : null;
}
