import { senderIso } from '../../engine/senderProtocol.js';
import { senderEnrollmentResolutionSchema, type SenderEnrollmentResolver } from '../../ports/senderIncarnation.js';

/** Protected service adapter; no endpoint or credential is enabled by default. */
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
