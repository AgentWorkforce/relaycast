/** OP runtime possession protocol. Public IDs are correlation, never authority. */
import { z } from 'zod';
import { sha256Hex } from '../lib/crypto.js';

export const senderId = z.string().min(1).max(255).regex(/^[\x21-\x7e]+$/);
export const senderHash = z.string().regex(/^[a-f0-9]{64}$/);
const publicKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
export const senderEnrollmentSchema = z.object({
  operation: z.enum(['enroll', 'renew', 'retire']),
  enrollment_request_id: senderId,
  approved_enrollment_ref: senderId,
  runtime_public_key: publicKey,
  expected_current_id: senderId.nullable(),
}).strict();
export const senderEnrollmentProofSchema = senderEnrollmentSchema.extend({ challenge_id: senderId, signature });
export const senderIntentSchema = z.object({
  v: z.literal(3), workspace_id: senderId, agent_id: senderId,
  incarnation_id: senderId, request_key: senderId, method: z.literal('POST'),
  path: z.string().regex(/^\/v1\/(?:dm(?:\/(?:guarded|with-evidence))?|messages\/[0-9]+\/replies)$/),
  body_sha256: senderHash, signature,
}).strict();
export const senderTranslationSchema = z.object({
  v: z.literal(3), translator_id: senderId, key_id: senderId,
  audience: z.string().url(), purpose: z.literal('op-sender:attest'),
  issued_at: z.string(), expires_at: z.string(),
  original_proof_sha256: senderHash,
  final_path: senderIntentSchema.shape.path, final_body_sha256: senderHash,
  target_kind: z.enum(['agent', 'parent']), target_id: z.string().regex(/^[0-9]+$/),
  mapping_revision: senderId, signature: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
}).strict();
export type SenderIntent = z.infer<typeof senderIntentSchema>;
export type SenderTranslation = z.infer<typeof senderTranslationSchema>;
export type SenderEnrollment = z.infer<typeof senderEnrollmentSchema>;
export type SenderEnrollmentProof = z.infer<typeof senderEnrollmentProofSchema>;
export function senderBytes(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('invalid sender encoding');
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  if (senderBase64(bytes) !== value) throw new Error('noncanonical sender encoding');
  return bytes;
}
export function senderBase64(value: Uint8Array): string {
  return btoa(String.fromCharCode(...value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function senderHeader<T>(value: string, schema: z.ZodType<T>): T {
  if (value.length > 8192) throw new Error('oversized sender proof');
  return schema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(senderBytes(value))));
}
export function senderIntentTranscript(p: Omit<SenderIntent, 'signature'>): string {
  return JSON.stringify(['relaycast.op-sender.intent.v3', p.workspace_id, p.agent_id, p.incarnation_id, p.request_key, 'POST', p.path, p.body_sha256]);
}
export function senderEnrollmentTranscript(p: SenderEnrollment, workspaceId: string, agentId: string, challengeId: string, challenge: string): string {
  return JSON.stringify(['relaycast.op-sender.enrollment.v3', p.operation, workspaceId, agentId, p.enrollment_request_id, p.approved_enrollment_ref, p.expected_current_id ?? '', p.runtime_public_key, challengeId, challenge]);
}
export function senderTranslationTranscript(t: Omit<SenderTranslation, 'signature'>, p: SenderIntent): string {
  return JSON.stringify(['relaycast.op-sender.translation.v3', t.translator_id, t.key_id, t.audience, t.purpose, t.issued_at, t.expires_at, p.workspace_id, p.agent_id, p.incarnation_id, p.request_key, t.original_proof_sha256, 'POST', t.final_path, t.final_body_sha256, t.target_kind, t.target_id, t.mapping_revision]);
}
export async function verifySenderSignature(key: string, signature: string, transcript: string): Promise<boolean> {
  try {
    const pub = await crypto.subtle.importKey('raw', senderBytes(key), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', pub, senderBytes(signature), new TextEncoder().encode(transcript));
  } catch { return false; }
}
export async function verifySenderTranslation(secret: string, signature: string, transcript: string): Promise<boolean> {
  try {
    const bytes = senderBytes(secret);
    if (bytes.length !== 32) return false;
    const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('HMAC', key, senderBytes(signature), new TextEncoder().encode(transcript));
  } catch { return false; }
}
export function senderIso(value: string): number {
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) throw new Error('invalid authority timestamp');
  return time;
}
export async function senderRequestId(workspaceId: string, agentId: string, key: string): Promise<string> {
  return `dmid_${await sha256Hex(JSON.stringify([workspaceId, agentId, key]))}`;
}
