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
    for (const event of [receipt, { ...receipt, conversation_id: null }, { ...receipt, type: 'delivery.replied', status: 'replied' }, { ...receipt, type: 'delivery.delivered', status: 'delivered' }]) {
      expect(observerAllowsEvent(channelScoped, event)).toBe(false);
      expect(observerAllowsEvent(deliveries, event)).toBe(false);
      expect(observerAllowsEvent(everything, event)).toBe(true);
    }
    expect(observerAllowsEvent(channelScoped, { ...receipt, channel: 'wf-run' })).toBe(true);
    expect(observerAllowsEvent(channelScoped, { ...receipt, channel: 'general' })).toBe(false);
    // The recipient's own `delivery.delivered` (no `status`) is not a sender receipt: unchanged.
    expect(observerAllowsEvent(channelScoped, { type: 'delivery.delivered', delivery_id: 'del_1', message_id: 'm_1' })).toBe(true);
  });

  it('authorizes a sender delivery receipt by its message author and creation time, failing closed without them', () => {
    const receipt = { type: 'delivery.acked', delivery_id: 'del_1', message_id: 'm_1', agent_id: 'recipient', channel: 'team', status: 'acked', timestamp: '2026-01-02T00:00:00.000Z' };
    const message = { agent_id: 'author', created_at: '2026-01-01T00:00:00.000Z' };
    const token = (filters: Record<string, unknown>) => ({ scopes: ['stream:read', 'deliveries:read'], filters }) as Pick<ObserverToken, 'scopes' | 'filters'>;
    for (const type of ['delivery.acked', 'delivery.replied', 'delivery.delivered']) {
      const event = { ...receipt, type, status: type.slice('delivery.'.length) };
      expect(observerAllowsEvent(token({ agent_ids: ['author'] }), event, message)).toBe(true);
      expect(observerAllowsEvent(token({ agent_ids: ['recipient'] }), event, message)).toBe(false);
      expect(observerAllowsEvent(token({ created_after: message.created_at }), event, message)).toBe(true);
      expect(observerAllowsEvent(token({ created_after: '2026-01-01T00:00:00.001Z' }), event, message)).toBe(false);
      // Without the message, these filters cannot be evaluated: fail closed.
      expect(observerAllowsEvent(token({ agent_ids: ['recipient'] }), event)).toBe(false);
      expect(observerAllowsEvent(token({ agent_ids: ['author'] }), event)).toBe(false);
      expect(observerAllowsEvent(token({ created_after: message.created_at }), event)).toBe(false);
      expect(observerAllowsEvent(token({}), event)).toBe(true);
    }
    // Other events keep matching their own agent and time.
    const status = { type: 'agent.status.online', agent_id: 'recipient', timestamp: receipt.timestamp };
    const agents = { scopes: ['stream:read', 'agents:read'], filters: { agent_ids: ['recipient'] } } as Pick<ObserverToken, 'scopes' | 'filters'>;
    expect(observerAllowsEvent(agents, status, message)).toBe(true);
  });

  it('lets an unscoped principal (workspace key) see everything', () => {
    expect(observerAllowsEvent(undefined, { type: 'dm.received', conversation_id: 'dm_1' })).toBe(true);
  });
});
