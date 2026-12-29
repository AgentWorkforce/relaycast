import { useContext, useEffect, useCallback, useRef, useSyncExternalStore } from 'react';
import type { MessageWithMeta } from '@relaycast/sdk';
import { ClientContext, StoreContext } from '../context.js';
import type { UseMessagesReturn, ChannelMessages } from '../types.js';
import { normalizeChannelName, sortMessagesChronologically } from '../adapters/messages.js';

const EMPTY: ChannelMessages = { messages: [], loading: true, error: null };
const getServerSnapshot = (): ChannelMessages => EMPTY;

interface SubscribableWs {
  subscribe(channels: string[]): void;
  unsubscribe(channels: string[]): void;
  on?(event: string, handler: (...args: unknown[]) => void): () => void;
  connected?: boolean;
}

interface ChannelSubState {
  counts: Map<string, number>;
  offOpen: (() => void) | null;
}

const channelSubStates = new WeakMap<object, ChannelSubState>();

function acquireChannelSubscription(ws: SubscribableWs, channel: string): boolean {
  let state = channelSubStates.get(ws);
  if (!state) {
    state = { counts: new Map(), offOpen: null };
    channelSubStates.set(ws, state);
    if (typeof ws.on === 'function') {
      const currentState = state;
      currentState.offOpen = ws.on('open', () => {
        const activeChannels = [...currentState.counts.keys()];
        if (activeChannels.length > 0) {
          ws.subscribe(activeChannels);
        }
      });
    }
  }

  const prev = state.counts.get(channel) ?? 0;
  const next = prev + 1;
  state.counts.set(channel, next);
  if (next === 1 && (ws.connected !== false || !state.offOpen)) {
    ws.subscribe([channel]);
  }
  return prev === 0;
}

function releaseChannelSubscription(ws: SubscribableWs, channel: string): void {
  const state = channelSubStates.get(ws);
  if (!state) return;
  const current = state.counts.get(channel) ?? 0;
  if (current <= 1) {
    state.counts.delete(channel);
    if (ws.connected !== false || !state.offOpen) {
      ws.unsubscribe([channel]);
    }
    if (state.counts.size === 0 && state.offOpen) {
      state.offOpen();
      state.offOpen = null;
      channelSubStates.delete(ws);
    }
  } else {
    state.counts.set(channel, current - 1);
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
    const wasFirstReader = acquireChannelSubscription(ctx.ws, normalizedChannel);
    const existing = store.getState().channelMessages[normalizedChannel];

    // If a sibling hook is already active for this channel and history is
    // already loaded (including fetchMore pages), keep the existing timeline
    // rather than replacing it with a fresh first page.
    if (!wasFirstReader && existing && !existing.loading && existing.messages.length > 0) {
      return () => {
        requestSeq.current += 1;
        releaseChannelSubscription(ctx.ws, normalizedChannel);
      };
    }

    // Snapshot IDs cached before this request starts so stale/expired history
    // is replaced by the fresh first page while in-flight realtime messages
    // arriving after the request starts are preserved.
    const preFetchIds = new Set((existing?.messages ?? []).map((m) => m.id));
    store.updateChannelMessages(normalizedChannel, (prev) => ({ ...prev, loading: true }));

    ctx.agent.messages(normalizedChannel, { limit: 50 })
      .then((messages) => {
        if (seq !== requestSeq.current) return;
        const sortedMessages = sortMessagesChronologically(messages);
        store.updateChannelMessages(normalizedChannel, (prev) => {
          if (!wasFirstReader) {
            return {
              messages: mergeMessages(sortedMessages, prev.messages),
              loading: false,
              error: null,
            };
          }
          const inFlightMessages = prev.messages.filter((m) => !preFetchIds.has(m.id));
          return {
            messages: mergeMessages(sortedMessages, inFlightMessages),
            loading: false,
            error: null,
          };
        });
      })
      .catch((error: unknown) => {
        if (seq !== requestSeq.current) return;
        store.updateChannelMessages(normalizedChannel, (prev) => ({
          ...prev,
          loading: false,
          error: error instanceof Error ? error : new Error(String(error)),
        }));
      });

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
