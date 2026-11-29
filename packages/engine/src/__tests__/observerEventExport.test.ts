import { describe, expect, it } from 'vitest';
import { observerAllowsEvent, type ObserverToken } from '../index.js';

// The Cloudflare workspace stream fans events out outside this package and
// imports this filter from the public entry; pin both the export and the
// behaviour it relies on for a channel-scoped token.
const scoped = {
  scopes: ['stream:read', 'messages:read', 'dms:read', 'channels:read'],
  filters: { channel_names: ['wf-run'], include_dms: false },
} as Pick<ObserverToken, 'scopes' | 'filters'>;

describe('observerAllowsEvent (public export)', () => {
  it('passes the scoped channel and withholds DMs and other channels', () => {
    expect(observerAllowsEvent(scoped, { type: 'message.created', channel: 'wf-run', message: { agent_id: 'a' } })).toBe(true);
    expect(observerAllowsEvent(scoped, { type: 'message.created', channel: 'general', message: { agent_id: 'a' } })).toBe(false);
    expect(observerAllowsEvent(scoped, { type: 'dm.received', conversation_id: 'dm_1' })).toBe(false);
    expect(observerAllowsEvent(scoped, { type: 'group_dm.received' })).toBe(false);
  });

  it('fails a sender delivery receipt without message context closed for a restricted token', () => {
    const receipt = { type: 'delivery.acked', delivery_id: 'del_1', message_id: 'm_1', agent_id: 'a', status: 'acked' };
    const deliveries = { scopes: ['stream:read', 'deliveries:read', 'dms:read'], filters: {} } as Pick<ObserverToken, 'scopes' | 'filters'>;
    const everything = { scopes: deliveries.scopes, filters: { include_dms: true } } as Pick<ObserverToken, 'scopes' | 'filters'>;
    const channelScoped = { scopes: deliveries.scopes, filters: { channel_names: ['wf-run'], include_dms: true } } as Pick<ObserverToken, 'scopes' | 'filters'>;
    for (const event of [receipt, { ...receipt, conversation_id: null }, { ...receipt, type: 'delivery.replied', status: 'replied' }]) {
      expect(observerAllowsEvent(channelScoped, event)).toBe(false);
      expect(observerAllowsEvent(deliveries, event)).toBe(false);
      expect(observerAllowsEvent(everything, event)).toBe(true);
    }
    expect(observerAllowsEvent(channelScoped, { ...receipt, channel: 'wf-run' })).toBe(true);
    expect(observerAllowsEvent(channelScoped, { ...receipt, channel: 'general' })).toBe(false);
    // The recipient's own `delivery.delivered` (no `status`) is not a sender receipt: unchanged.
    expect(observerAllowsEvent(channelScoped, { type: 'delivery.delivered', delivery_id: 'del_1', message_id: 'm_1' })).toBe(true);
  });

  it('lets an unscoped principal (workspace key) see everything', () => {
    expect(observerAllowsEvent(undefined, { type: 'dm.received', conversation_id: 'dm_1' })).toBe(true);
  });
});
