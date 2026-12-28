import { z } from 'zod';
import { senderId } from '../engine/senderProtocol.js';

export interface SenderEnrollmentQuery {
  purpose: 'op-runtime-enrollment:resolve';
  operation: 'enroll' | 'renew' | 'send';
  approved_enrollment_ref: string;
  workspace_id: string;
  agent_id: string;
  runtime_public_key: string;
  sender_incarnation_id: string | null;
}
export const senderEnrollmentResolutionSchema = z.object({
  active: z.literal(true), enrollment_ref: senderId, revision: senderId,
  workspace_id: senderId, agent_id: senderId, logical_runtime_id: senderId,
  runtime_public_key: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  allowed_translator_id: senderId.nullable(), observed_at: z.string(), valid_until: z.string(),
}).strict();
export type SenderEnrollmentResolution = z.infer<typeof senderEnrollmentResolutionSchema>;
export type SenderEnrollmentResolver = (request: SenderEnrollmentQuery) => Promise<SenderEnrollmentResolution>;
export interface SenderIncarnationConfig {
  resolveEnrollment: SenderEnrollmentResolver;
  /** Exact Engine origin; proof audiences never derive from the Host header. */
  audience: string;
  translators?: Array<{ id: string; keyId: string; keyBase64url: string; workspaceIds: string[] }>;
}
