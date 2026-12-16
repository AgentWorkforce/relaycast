import { describe, expect, it } from 'vitest';
import { MessageDeliveryReceiptSchema, SendDmResponseSchema, SentDeliverySchema } from '../index.js';

const recordedAt = '2026-11-30T06:15:01.000Z';
const base = {
  id: 'del_1', agent_id: 'agent_1', status: 'delivered', state: 'consumed', accepted_at: recordedAt,
  replied_at: null, reply_message_id: null, error: null, expires_at: null,
};
const consume = {
  message_id: 'msg_1', evidence_id: 'consume-1', kind: 'explicit_consume', adapter: 'codex', session_id: 'session', turn_id: null,
  source_at: null, source_authority: null, observed_at: '2026-11-30T06:15:00Z',
  delivery_id: 'del_1', recipient_agent_id: 'agent_1', recorded_at: recordedAt,
};
const acceptance = { ...consume, kind: 'native_accepted' };
const accepts = (fields: object) => SentDeliverySchema.safeParse({ ...base, ...fields }).success;

describe('SentDeliverySchema explicit_consume', () => {
  it('accepts a recorded consume, null for none, and omission, each unchanged', () => {
    for (const fields of [
      { read_at: recordedAt, explicit_consume: consume },
      { read_at: recordedAt, explicit_consume: { ...consume, consume_turn_id: 'later-turn' } },
      { read_at: null, explicit_consume: null },
      {},
    ]) expect(SentDeliverySchema.parse({ ...base, ...fields })).toEqual({ ...base, ...fields });
  });

  it('rejects acceptance evidence, on channel and DM sends', () => {
    expect(accepts({ read_at: recordedAt, explicit_consume: acceptance })).toBe(false);
    const delivery = SendDmResponseSchema.shape.delivery;
    const { agent_id: _agentId, ...dm } = base;
    expect(delivery.safeParse({ ...dm, read_at: recordedAt, explicit_consume: consume }).success).toBe(true);
    expect(delivery.safeParse({ ...dm, read_at: recordedAt, explicit_consume: acceptance }).success).toBe(false);
  });

  it('requires source time and authority together', () => {
    const source = { source_at: recordedAt, source_authority: 'host' };
    expect(accepts({ explicit_consume: { ...consume, ...source } })).toBe(true);
    expect(accepts({ explicit_consume: { ...consume, source_at: source.source_at } })).toBe(false);
    expect(accepts({ explicit_consume: { ...consume, source_authority: source.source_authority } })).toBe(false);
  });

  it('leaves the status snapshot schema as permissive as before', () => {
    const { expires_at: _expiresAt, ...row } = base;
    expect(MessageDeliveryReceiptSchema.safeParse({
      ...row, agent_name: 'bob', created_at: recordedAt, delivered_at: null, acked_at: null, dead_lettered_at: null,
      read_at: null, settlement: acceptance, explicit_consume: acceptance,
    }).success).toBe(true);
  });
});
