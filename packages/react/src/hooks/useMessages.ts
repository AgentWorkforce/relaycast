import { useContext, useEffect, useCallback, useRef, useSyncExternalStore } from 'react';
import type { MessageWithMeta } from '@relaycast/sdk';
import { ClientContext, StoreContext } from '../context.js';
import type { UseMessagesReturn, ChannelMessages } from '../types.js';
import { normalizeChannelName, sortMessagesChronologically } from '../adapters/messages.js';

const EMPTY: ChannelMessages = { messages: [], loading: true, error: null };
const getServerSnapshot = (): ChannelMessages => EMPTY;

const channelSubCounts = new WeakMap<object, Map<string, number>>();

function acquireChannelSubscription(
  ws: { subscribe(channels: string[]): void },
  channel: string,
): void {
  let counts = channelSubCounts.get(ws);
  if (!counts) {
    counts = new Map();
    channelSubCounts.set(ws, counts);
  }
  const next = (counts.get(channel) ?? 0) + 1;
  counts.set(channel, next);
  if (next === 1) {
    ws.subscribe([channel]);
  }
}

function releaseChannelSubscription(
  ws: { unsubscribe(channels: string[]): void },
  channel: string,
): void {
  const counts = channelSubCounts.get(ws);
  if (!counts) return;
  const current = counts.get(channel) ?? 0;
  if (current <= 1) {
    counts.delete(channel);
    ws.unsubscribe([channel]);
  } else {
    counts.set(channel, current - 1);
  }
}

function mergeMessages(primary: MessageWithMeta[], secondary: MessageWithMeta[]): MessageWithMeta[] {
  const byId = new Map<string, MessageWithMeta>();
  for (const message of primary) {
    byId.set(message.id, message);
  }
  for (const message of secondary) {
    if (!byId.has(message.id)) {
      byId.set(message.id, message);
    }
  }
  return sortMessagesChronologically([...byId.values()]);
}

export function useMessages(channel: string): UseMessagesReturn {
  const ctx = useContext(ClientContext);
  const store = useContext(StoreContext);
  const requestSeq = useRef(0);
  if (!ctx || !store) throw new Error('useMessages must be used within <RelayProvider>');
  const normalizedChannel = normalizeChannelName(channel);

  useEffect(() => {
    const seq = ++requestSeq.current;
    store.updateChannelMessages(normalizedChannel, (prev) => ({ ...prev, loading: true }));

    ctx.agent.messages(normalizedChannel, { limit: 50 })
      .then((messages) => {
        if (seq !== requestSeq.current) return;
        const sortedMessages = sortMessagesChronologically(messages);
        store.updateChannelMessages(normalizedChannel, (prev) => ({
          messages: mergeMessages(sortedMessages, prev.messages),
          loading: false,
          error: null,
        }));
      })
      .catch((error: unknown) => {
        if (seq !== requestSeq.current) return;
        store.updateChannelMessages(normalizedChannel, (prev) => ({
          ...prev,
          loading: false,
          error: error instanceof Error ? error : new Error(String(error)),
        }));
      });

    acquireChannelSubscription(ctx.ws, normalizedChannel);
    return () => {
      requestSeq.current += 1;
      releaseChannelSubscription(ctx.ws, normalizedChannel);
    };
  }, [normalizedChannel, ctx.agent, ctx.ws, store]);

  const data = useSyncExternalStore(
    store.subscribe,
    () => store.getState().channelMessages[normalizedChannel] ?? EMPTY,
    getServerSnapshot,
  );

  const fetchMore = useCallback(async () => {
    const seq = requestSeq.current;
    const current = store.getState().channelMessages[normalizedChannel];
    if (!current || current.messages.length === 0) return 0;

    const oldest = sortMessagesChronologically(current.messages)[0];
    if (!oldest) return 0;

    const older = await ctx.agent.messages(normalizedChannel, { before: oldest.id, limit: 50 });
    if (seq !== requestSeq.current) return 0;
    if (older.length === 0) return 0;
    const sortedOlder = sortMessagesChronologically(older);

    let addedCount = 0;
    store.updateChannelMessages(normalizedChannel, (prev) => {
      const seen = new Set(prev.messages.map((m) => m.id));
      const uniqueOlder: MessageWithMeta[] = [];
      for (const message of sortedOlder) {
        if (!seen.has(message.id)) {
          seen.add(message.id);
          uniqueOlder.push(message);
        }
      }
      addedCount = uniqueOlder.length;
      if (uniqueOlder.length === 0) return prev;
      return {
        ...prev,
        messages: sortMessagesChronologically([...uniqueOlder, ...prev.messages]),
      };
    });
    return addedCount;
  }, [normalizedChannel, ctx.agent, store]);

  return {
    messages: data.messages,
    loading: data.loading,
    error: data.error,
    fetchMore,
  };
}
