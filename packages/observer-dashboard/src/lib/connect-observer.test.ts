import { describe, expect, it, vi } from 'vitest';
import {
  CONNECT_OBSERVER_MAX_RETRIES,
  classifyConnectObserverError,
  classifyConnectObserverStatus,
  connectObserverCapability,
  connectObserverExpiryDelay,
  connectObserverRetryDelay,
  parseRetryAfterMs,
  connectObserverIdentity,
  connectObserverUrlWithoutCapability,
  formatUtcTimestamp,
  loadConnectConversationMessages,
  sanitizeConnectObserverText,
  shouldScrubConnectObserverCapability,
  shouldInitializeConnectObserver,
} from './connect-observer';
import type { DmMessage, WorkspaceDmConversation } from '@relaycast/sdk';
import { encodeArCredential, type CredentialKind } from '@relaycast/types';

const arCredential = (kind: CredentialKind, fill: number) =>
  encodeArCredential({ kind, workspaceId: '241764880589606912', tag: 'aX7pQ2mN4bc', secret: new Uint8Array(32).fill(fill) });


describe('Relay Connect observer presentation', () => {
  it('renders message timestamps explicitly in UTC', () => {
    expect(formatUtcTimestamp('2026-10-05T05:46:12.000Z')).toBe('2026-10-05 05:46:12 UTC');
    expect(formatUtcTimestamp('2026-10-05T05:46:12.345Z')).toBe('2026-10-05 05:46:12.345 UTC');
  });

  it('redacts capability material and Connect invite URLs from observed text', () => {
    expect(
      sanitizeConnectObserverText(
        'Use https://agentrelay.com/connect/opaque_room.md?x=1 or https://agentrelay.com/cloud/connect/opaque_room/join#key=opaque with ot_live_secret, rk_live_admin, and wh_live_hook.',
      ),
    ).toBe(
      'Use [Relay Connect invite redacted] or [Relay Connect invite redacted] with [credential redacted], [credential redacted], and [credential redacted].',
    );
  });

  it('redacts the API join URL returned by Relay Connect', () => {
    expect(sanitizeConnectObserverText('Join https://api.agentrelay.com/cloud/connect/opaque_room/join now.'))
      .toBe('Join [Relay Connect invite redacted] now.');
  });

  it('redacts ar_ credentials too', () => {
    expect(sanitizeConnectObserverText(`Use ${arCredential('observer', 1)}now.`)).toBe('Use [credential redacted]now.');
    expect(sanitizeConnectObserverText('token=ot_live_secret,next')).toBe('token=[credential redacted],next');
    expect(sanitizeConnectObserverText(`key ${arCredential('workspace', 2)}x`)).toBe('key [credential redacted]x');
  });

  it('accepts Connect capabilities only from the URL fragment', () => {
    expect(connectObserverCapability('connect', 'ot_live_query', null)).toBeNull();
    expect(connectObserverCapability('connect', 'ot_live_query', 'ot_live_fragment')).toBe('ot_live_fragment');
    expect(connectObserverCapability('workspace', 'rk_live_query', null)).toBe('rk_live_query');
  });

  it('scrubs rejected query capabilities as well as accepted fragment capabilities', () => {
    expect(shouldScrubConnectObserverCapability('connect', 'ot_live_query', null)).toBe(true);
    expect(shouldScrubConnectObserverCapability('connect', null, 'ot_live_fragment')).toBe(true);
    expect(shouldScrubConnectObserverCapability('connect', null, null)).toBe(false);
    expect(shouldScrubConnectObserverCapability('workspace', 'rk_live_query', null)).toBe(false);
  });

  it('removes query and fragment capabilities without removing the room binding', () => {
    expect(
      connectObserverUrlWithoutCapability(
        'https://agentrelay.com/observer/connect?observer_id=ot_room&key=ot_live_query#key=ot_live_fragment',
      ),
    ).toBe('https://agentrelay.com/observer/connect?observer_id=ot_room');
  });

  it('schedules long-lived expiry checks without overflowing browser timers', () => {
    const now = Date.parse('2026-10-05T00:00:00.000Z');
    expect(connectObserverExpiryDelay('2026-11-05T00:00:00.000Z', now)).toBe(2_147_000_000);
    expect(connectObserverExpiryDelay('2026-10-05T00:00:01.000Z', now)).toBe(1_000);
    expect(connectObserverExpiryDelay('2026-10-04T00:00:00.000Z', now)).toBe(0);
    expect(connectObserverExpiryDelay('not-a-date', now)).toBeNull();
  });

  it('does not restart Connect authentication when capability scrubbing rerenders the route', () => {
    const identity = connectObserverIdentity('ot_room', '2026-11-05T00:00:00.000Z');
    expect(
      shouldInitializeConnectObserver('connect', identity, 'ot_room', '2026-11-05T00:00:00.000Z', null),
    ).toBe(false);
    expect(
      shouldInitializeConnectObserver(null, null, 'ot_room', '2026-11-05T00:00:00.000Z', 'ot_live_new'),
    ).toBe(true);
    expect(
      shouldInitializeConnectObserver('connect', identity, 'ot_other', '2026-11-05T00:00:00.000Z', null),
    ).toBe(true);
    expect(
      shouldInitializeConnectObserver('workspace', identity, 'ot_room', '2026-11-05T00:00:00.000Z', null),
    ).toBe(true);
  });

  it('paginates by message id when a full page shares one timestamp', async () => {
    const timestamp = '2026-10-05T05:46:12.000Z';
    const message = (id: string): DmMessage => ({
      id,
      agentId: 'agent-alice',
      agentName: 'alice',
      text: id,
      createdAt: timestamp,
    });
    const firstPage = Array.from({ length: 100 }, (_, index) => message(String(200 - index).padStart(19, '0')));
    const finalMessage = message(String(100).padStart(19, '0'));
    const dmMessagePage = vi.fn(async (_conversationId: string, options: { before?: string }) =>
      options.before
        ? { messages: [finalMessage], nextBefore: finalMessage.id, exhausted: true }
        : { messages: firstPage, nextBefore: firstPage.at(-1)!.id, exhausted: false },
    );
    const conversation: WorkspaceDmConversation = {
      id: 'conversation-a',
      channelId: 'channel-a',
      type: '1:1',
      participants: ['alice', 'bob'],
      lastMessage: null,
      messageCount: 101,
    };

    const result = await loadConnectConversationMessages({ dmMessagePage }, conversation);

    expect(result).toHaveLength(101);
    expect(dmMessagePage).toHaveBeenNthCalledWith(2, 'conversation-a', {
      limit: 100,
      before: firstPage.at(-1)!.id,
    });
  });

  it('requests only messages newer than the cached conversation cursor', async () => {
    const dmMessagePage = vi.fn(async () => ({ messages: [] as DmMessage[], nextBefore: null, exhausted: true }));
    await loadConnectConversationMessages(
      { dmMessagePage },
      {
        id: 'conversation-a',
        channelId: 'channel-a',
        type: '1:1',
        participants: ['alice', 'bob'],
        lastMessage: null,
        messageCount: 1,
      },
      '0000000000000000100',
    );
    expect(dmMessagePage).toHaveBeenCalledWith('conversation-a', {
      limit: 100,
      after: '0000000000000000100',
    });
  });

  it('continues past a raw page hidden entirely by observer agent filters', async () => {
    const allowed: DmMessage = {
      id: '0000000000000000001',
      agentId: 'allowed-agent',
      agentName: 'alice',
      text: 'older allowed message',
      createdAt: '2026-10-05T05:46:12.000Z',
    };
    const dmMessagePage = vi
      .fn()
      .mockResolvedValueOnce({ messages: [], nextBefore: '0000000000000000100', exhausted: false })
      .mockResolvedValueOnce({ messages: [allowed], nextBefore: allowed.id, exhausted: true });
    const conversation: WorkspaceDmConversation = {
      id: 'conversation-a',
      channelId: 'channel-a',
      type: '1:1',
      participants: ['alice', 'bob'],
      lastMessage: null,
      messageCount: 101,
    };

    await expect(loadConnectConversationMessages({ dmMessagePage }, conversation)).resolves.toMatchObject([
      { id: allowed.id, text: allowed.text },
    ]);
    expect(dmMessagePage).toHaveBeenNthCalledWith(2, conversation.id, {
      limit: 100,
      before: '0000000000000000100',
    });
  });
});

describe('Connect observer failure classification', () => {
  it('treats only rejected or unknown capabilities as revoked', () => {
    for (const status of [400, 401, 403, 404]) expect(classifyConnectObserverStatus(status)).toBe('revoked');
    for (const status of [429, 500, 502, 503, 504, null, undefined]) expect(classifyConnectObserverStatus(status)).toBe('temporary');
  });

  it('reads the status from an SDK error, and calls a status-less error temporary', () => {
    expect(classifyConnectObserverError(Object.assign(new Error('x'), { statusCode: 403 }))).toBe('revoked');
    expect(classifyConnectObserverError(Object.assign(new Error('x'), { statusCode: 429 }))).toBe('temporary');
    expect(classifyConnectObserverError(new TypeError('Failed to fetch'))).toBe('temporary');
  });

  it('backs off 2s to 30s, honours a longer Retry-After, and stops after the retry budget', () => {
    expect(Array.from({ length: CONNECT_OBSERVER_MAX_RETRIES + 1 }, (_, attempt) => connectObserverRetryDelay(attempt)))
      .toEqual([2_000, 4_000, 8_000, 16_000, 30_000, null]);
    expect(connectObserverRetryDelay(0, 20_000)).toBe(20_000);
    // A quota reset days away is kept, not truncated to a minute.
    expect(connectObserverRetryDelay(0, 10 * 60_000)).toBe(10 * 60_000);
    expect(connectObserverRetryDelay(0, 3 * 86_400_000)).toBe(3 * 86_400_000);
    // Past the browser timer range it fires at the limit and reads a fresh Retry-After.
    expect(connectObserverRetryDelay(0, 40 * 86_400_000)).toBe(2_147_000_000);
  });
});

describe('parseRetryAfterMs', () => {
  it('reads delta-seconds and future HTTP dates, and ignores the rest', () => {
    const now = Date.parse('2026-10-11T00:00:00Z');
    expect(parseRetryAfterMs('45', now)).toBe(45_000);
    expect(parseRetryAfterMs('Sun, 11 Oct 2026 00:01:00 GMT', now)).toBe(60_000);
    for (const value of [null, '', '0', 'soon', 'Sat, 10 Oct 2026 23:59:00 GMT']) expect(parseRetryAfterMs(value, now)).toBeNull();
  });
});
