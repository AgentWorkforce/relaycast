import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { senderBytes, senderEnrollmentTranscript, senderHeader, senderIntentSchema, senderIntentTranscript, senderTranslationTranscript, verifySenderSignature, verifySenderTranslation } from '../senderProtocol.js';
const v = JSON.parse(readFileSync(new URL('../../__tests__/fixtures/op-sender-v3.json', import.meta.url), 'utf8'));

describe('OP sender v3 shared wire vectors', () => {
  it('uses exactly the shared Core and Gate transcripts/signatures', async () => {
    expect(senderHeader(v.proof_header, senderIntentSchema)).toEqual(v.proof);
    expect(senderIntentTranscript(v.proof)).toBe(v.intent_transcript);
    expect(senderTranslationTranscript(v.translation, v.proof)).toBe(v.translation_transcript);
    expect(await verifySenderSignature(v.public_key, v.proof.signature, v.intent_transcript)).toBe(true);
    expect(senderEnrollmentTranscript(v.enrollment, v.proof.workspace_id, v.proof.agent_id, v.challenge_id, v.challenge)).toBe(v.enrollment_transcript);
    expect(await verifySenderSignature(v.public_key, v.enrollment_signature, v.enrollment_transcript)).toBe(true);
    expect(await verifySenderTranslation(v.translation_key, v.translation.signature, v.translation_transcript)).toBe(true);
  });
  it('rejects changed actor/workspace/epoch/key/body/path and translation mapping', async () => {
    for (const delta of [{ agent_id: '300000000000000002' }, { workspace_id: 'rw_other' }, { incarnation_id: 'si_new' }, { request_key: 'request-002' }, { body_sha256: 'a'.repeat(64) }, { path: '/v1/messages/123456/replies' }]) {
      expect(await verifySenderSignature(v.public_key, v.proof.signature, senderIntentTranscript({ ...v.proof, ...delta }))).toBe(false);
    }
    for (const delta of [{ target_id: '300000000000000003' }, { audience: 'https://other.example' }, { key_id: 'new-key' }, { purpose: 'different' }, { mapping_revision: 'replacement' }]) {
      expect(await verifySenderTranslation(v.translation_key, v.translation.signature, senderTranslationTranscript({ ...v.translation, ...delta }, v.proof))).toBe(false);
    }
  });
  it('rejects noncanonical encoding and unknown proof fields', () => {
    expect(() => senderBytes(v.public_key + '=')).toThrow();
    expect(() => senderIntentSchema.parse({ ...v.proof, workspaceId: 'caller' })).toThrow();
    expect(() => senderIntentSchema.parse({ ...v.proof, path: '/v1/messages/123456/replies?other=parent' })).toThrow();
  });
});
