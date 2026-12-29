import { describe, expect, it } from 'vitest';
import {
  CreateSubscriptionRequestSchema,
  EventSubscriptionSchema,
  SubscribableEventTypeSchema,
} from '../subscription.js';

describe('subscription event schemas', () => {
  it('accepts wildcard and channel mute events in SubscribableEventTypeSchema', () => {
    expect(SubscribableEventTypeSchema.safeParse('*').success).toBe(true);
    expect(SubscribableEventTypeSchema.safeParse('member.channel_muted').success).toBe(true);
    expect(SubscribableEventTypeSchema.safeParse('member.channel_unmuted').success).toBe(true);
    expect(SubscribableEventTypeSchema.safeParse('not.a.real.event').success).toBe(false);
  });

  it('accepts wildcard and channel mute events in CreateSubscriptionRequestSchema and EventSubscriptionSchema', () => {
    const events = ['*', 'member.channel_muted', 'member.channel_unmuted'];
    const createParsed = CreateSubscriptionRequestSchema.safeParse({
      events,
      url: 'https://example.com/webhook',
    });
    expect(createParsed.success).toBe(true);

    const subParsed = EventSubscriptionSchema.safeParse({
      id: 'sub_1',
      events,
      filter: null,
      url: 'https://example.com/webhook',
      signature_scheme: 'legacy',
      is_active: true,
      created_at: '2026-12-29T00:00:00.000Z',
    });
    expect(subParsed.success).toBe(true);
  });
});
