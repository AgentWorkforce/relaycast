import { describe, expect, it } from 'vitest';
import { controlSenderEnrollmentResolver as legacyResolver } from '../../../ports/index.js';
import { controlSenderEnrollmentResolver } from '../senderEnrollment.js';

const publicKey = 'k'.repeat(43);

describe('Control enrollment adapter', () => {
  it('preserves the ports barrel export and parses a current canonical response', async () => {
    expect(legacyResolver).toBe(controlSenderEnrollmentResolver);
    const now = Date.now();
    const answer = {
      active: true, enrollment_ref: 'approved', revision: '1', workspace_id: 'rw_test', agent_id: 'agent',
      logical_runtime_id: 'runtime', runtime_public_key: publicKey, allowed_translator_id: null,
      observed_at: new Date(now - 1_000).toISOString(), valid_until: new Date(now + 30_000).toISOString(),
    };
    const resolve = controlSenderEnrollmentResolver('https://control.example/internal/v1/op-runtime-enrollments/resolve',
      'test-token', async () => Response.json(answer));
    await expect(resolve({
      purpose: 'op-runtime-enrollment:resolve', operation: 'enroll', workspace_id: 'rw_test', agent_id: 'agent',
      approved_enrollment_ref: 'approved', runtime_public_key: publicKey, sender_incarnation_id: null,
    })).resolves.toEqual(answer);
  });

  it('keeps Control failures sanitized and sends the typed protected request', async () => {
    let sent: RequestInit | undefined;
    const resolver = controlSenderEnrollmentResolver('https://control.example/internal/v1/op-runtime-enrollments/resolve', 'private-test-service-token', async (_url, init) => { sent = init; return new Response('PRIVATE-TEST-ERROR-BODY', { status: 503 }); });
    const request = { purpose: 'op-runtime-enrollment:resolve' as const, operation: 'send' as const, approved_enrollment_ref: 'approved', workspace_id: 'rw_test', agent_id: '300000000000000001', runtime_public_key: publicKey, sender_incarnation_id: 'si_test' };
    await expect(resolver(request)).rejects.toThrow('canonical enrollment authority unavailable');
    expect(JSON.parse(String(sent?.body))).toEqual(request);
    expect(sent?.redirect).toBe('error');
    expect(new Headers(sent?.headers).get('authorization')).toBe('Bearer private-test-service-token');
    expect(new Headers(sent?.headers).get('content-type')).toBe('application/json');
    for (const suffix of ['?', '#', '?x=1', '#fragment']) expect(() => controlSenderEnrollmentResolver('https://control.example/internal/v1/op-runtime-enrollments/resolve' + suffix, 'test')).toThrow();
    for (const credential of ['', 'with space', 'nul\0', 'unicode-λ']) expect(() => controlSenderEnrollmentResolver('https://control.example/internal/v1/op-runtime-enrollments/resolve', credential)).toThrow();
    expect(() => controlSenderEnrollmentResolver('http://control.example/internal/v1/op-runtime-enrollments/resolve', 'test')).toThrow();
  });
});

describe('bounded Control enrollment response', () => {
  it('cancels an oversized streaming response before buffering all chunks', async () => {
    let reads = 0, canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { reads++; controller.enqueue(new Uint8Array(8192)); },
      cancel() { canceled = true; },
    });
    const resolver = controlSenderEnrollmentResolver('https://control.example/internal/v1/op-runtime-enrollments/resolve', 'test-token', async () => new Response(stream));
    await expect(resolver({ purpose: 'op-runtime-enrollment:resolve', operation: 'send', approved_enrollment_ref: 'approved', workspace_id: 'rw_test', agent_id: '300000000000000001', runtime_public_key: publicKey, sender_incarnation_id: 'si_test' })).rejects.toThrow('canonical enrollment authority unavailable');
    expect(canceled).toBe(true);
    expect(reads).toBeLessThanOrEqual(4);
  });
});
