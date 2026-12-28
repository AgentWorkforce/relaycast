import { z } from 'zod';

/** Measured after JSON parsing, before any application-specific interpretation. */
export const PRIVATE_EVIDENCE_MAX_BYTES = 32 * 1024;

// Keep both storage dialects and canonical retry identities in agreement.
// Bound nesting before JSON.stringify and reject lossy keys / values.
function validJson(value: unknown, depth: number): boolean {
  if (depth > 16) return false;
  if (typeof value === 'string') return !value.includes('\0') && !/[\ud800-\udfff]/u.test(value);
  if (typeof value === 'number') return Number.isFinite(value);
  if (value === null || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.every(v => validJson(v, depth + 1));
  return typeof value === 'object' && Object.entries(value).every(([k, v]) =>
    k !== '__proto__' && validJson(k, depth) && validJson(v, depth + 1));
}

export const PrivateEvidenceSchema = z.object({
  kind: z.string().max(128).regex(/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/),
  version: z.number().int().positive().max(2147483647),
  payload: z.custom<Record<string, unknown>>(v => !!v && typeof v === 'object' && !Array.isArray(v)),
  excerpt: z.string().max(4096).optional(),
}).strict().refine(v => validJson(v, 0)
  && new TextEncoder().encode(JSON.stringify(v)).length <= PRIVATE_EVIDENCE_MAX_BYTES,
  'Invalid or excessive private evidence');

export type PrivateEvidence = z.infer<typeof PrivateEvidenceSchema>;
export type StoredPrivateEvidence = PrivateEvidence | (Omit<PrivateEvidence, 'excerpt'> & {
  excerpt: null; excerpt_redacted_at: string;
});
