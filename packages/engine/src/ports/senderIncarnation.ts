import { z } from 'zod';
import { senderId, senderIso } from '../engine/senderProtocol.js';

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
/** Source-only protected service adapter; no endpoint or credential is enabled by default. */
export function controlSenderEnrollmentResolver(endpoint: string, serviceCredential: string, fetcher: typeof fetch = fetch): SenderEnrollmentResolver {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || endpoint.includes('?') || endpoint.includes('#') || url.search || url.hash || url.pathname !== '/internal/v1/op-runtime-enrollments/resolve' || !/^[\x21-\x7e]+$/.test(serviceCredential)) throw new Error('invalid enrollment service configuration');
  return async (request) => {
    try {
      const response = await fetcher(url.href, { method: 'POST', headers: { authorization: `Bearer ${serviceCredential}`, 'content-type': 'application/json' }, body: JSON.stringify(request), redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (response.status !== 200) throw new Error();
      // Limit bytes while reading, rather than buffering an unbounded response.
      if (!response.body) throw new Error();
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 16384) { await reader.cancel(); throw new Error(); }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const result = senderEnrollmentResolutionSchema.parse(JSON.parse(raw));
      const now = Date.now();
      if (senderIso(result.observed_at) > now || senderIso(result.valid_until) <= now || senderIso(result.valid_until) - senderIso(result.observed_at) > 60000) throw new Error();
      return result;
    } catch { throw new Error('canonical enrollment authority unavailable'); }
  };
}
