import { describe, it, expect, vi, afterEach } from 'vitest';
import React, { type ReactNode } from 'react';
import { renderHook, waitFor, act } from '@testing-library/react';
import type { MessageWithMeta } from '@relaycast/sdk';
import { ClientContext, StoreContext } from '../context.js';
import { createStore } from '../store.js';
import { handleServerEvent } from '../reducer.js';
import { useMessages } from '../hooks/useMessages.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMessage(id: string, createdAt: string, text = `message-${id}`): MessageWithMeta {
  return {
    id,
    agentName: 'Alice',
    agentId: 'a1',
    text,
    blocks: null,
    attachments: [],
    createdAt,
    replyCount: 0,
    reactions: [],
    readByCount: 0,
  };
}

function createWrapper(messagesMock: ReturnType<typeof vi.fn>) {
  const store = createStore();
  const ws = {
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
  };

  const client = {
    relay: {},
    agent: {
      messages: messagesMock,
    },
    ws,
  };

  const wrapper = ({ children }: { children: ReactNode }) => (
    <ClientContext.Provider value={client as any}>
      <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
    </ClientContext.Provider>
  );

  return { wrapper, ws, store };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('useMessages', () => {
  it('normalizes initial history to chronological order', async () => {
    const messagesMock = vi.fn().mockResolvedValueOnce([
      makeMessage('m3', '2026-01-01T00:00:03.000Z'),
      makeMessage('m2', '2026-01-01T00:00:02.000Z'),
      makeMessage('m1', '2026-01-01T00:00:01.000Z'),
    ]);

    const { wrapper, ws } = createWrapper(messagesMock);
    const { result, unmount } = renderHook(() => useMessages('general'), { wrapper });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.messages.map((message) => message.id)).toEqual(['m1', 'm2', 'm3']);
    expect(ws.subscribe).toHaveBeenCalledWith(['general']);

    unmount();
    expect(ws.unsubscribe).toHaveBeenCalledWith(['general']);
  });

  it('keeps chronological order when fetching older pages', async () => {
    const messagesMock = vi
      .fn()
      .mockResolvedValueOnce([
        makeMessage('m3', '2026-01-01T00:00:03.000Z'),
        makeMessage('m2', '2026-01-01T00:00:02.000Z'),
        makeMessage('m1', '2026-01-01T00:00:01.000Z'),
      ])
      .mockResolvedValueOnce([
        makeMessage('m0', '2026-01-01T00:00:00.000Z'),
        makeMessage('m-1', '2025-12-31T23:59:59.000Z'),
      ]);

    const { wrapper } = createWrapper(messagesMock);
    const { result } = renderHook(() => useMessages('general'), { wrapper });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await act(async () => {
      await result.current.fetchMore();
    });

    expect(messagesMock).toHaveBeenNthCalledWith(2, 'general', { before: 'm1', limit: 50 });

    await waitFor(() => {
      expect(result.current.messages.map((message) => message.id)).toEqual([
        'm-1',
        'm0',
        'm1',
        'm2',
        'm3',
      ]);
    });
  });

  it('merges initial fetch results with in-flight realtime messages without duplicates', async () => {
    const initial = deferred<MessageWithMeta[]>();
    const messagesMock = vi.fn().mockReturnValueOnce(initial.promise);
    const { wrapper, store } = createWrapper(messagesMock);

    const { result } = renderHook(() => useMessages('general'), { wrapper });

    act(() => {
      handleServerEvent(store, {
        type: 'message.created',
        channel: 'general',
        createdAt: '2026-01-01T00:00:02.000Z',
        message: { id: 'm2', agentName: 'Alice', text: 'realtime-m2', attachments: [] },
      });
      handleServerEvent(store, {
        type: 'message.created',
        channel: 'general',
        createdAt: '2026-01-01T00:00:03.000Z',
        message: { id: 'm3', agentName: 'Bob', text: 'realtime-m3', attachments: [] },
      });
    });

    await act(async () => {
      initial.resolve([
        makeMessage('m2', '2026-01-01T00:00:02.000Z', 'fetched-m2'),
        makeMessage('m1', '2026-01-01T00:00:01.000Z', 'fetched-m1'),
      ]);
      await initial.promise;
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(result.current.messages.find((m) => m.id === 'm2')?.text).toBe('fetched-m2');
    expect(result.current.messages.find((m) => m.id === 'm3')?.text).toBe('realtime-m3');
  });

  it('deduplicates fetchMore pages by id and returns newly added count', async () => {
    const messagesMock = vi
      .fn()
      .mockResolvedValueOnce([
        makeMessage('m2', '2026-01-01T00:00:02.000Z'),
        makeMessage('m1', '2026-01-01T00:00:01.000Z'),
      ])
      .mockResolvedValueOnce([
        makeMessage('m1', '2026-01-01T00:00:01.000Z'),
        makeMessage('m0', '2026-01-01T00:00:00.000Z'),
        makeMessage('m0', '2026-01-01T00:00:00.000Z'),
      ]);

    const { wrapper } = createWrapper(messagesMock);
    const { result } = renderHook(() => useMessages('general'), { wrapper });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    let added = -1;
    await act(async () => {
      added = await result.current.fetchMore();
    });

    expect(added).toBe(1);
    expect(result.current.messages.map((m) => m.id)).toEqual(['m0', 'm1', 'm2']);
  });

  it('normalizes leading # channel names consistently with reducer', async () => {
    const messagesMock = vi.fn().mockResolvedValueOnce([
      makeMessage('m1', '2026-01-01T00:00:01.000Z'),
    ]);

    const { wrapper, ws, store } = createWrapper(messagesMock);
    const { result } = renderHook(() => useMessages('#general'), { wrapper });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(messagesMock).toHaveBeenCalledWith('general', { limit: 50 });
    expect(ws.subscribe).toHaveBeenCalledWith(['general']);

    act(() => {
      handleServerEvent(store, {
        type: 'message.created',
        channel: '#general',
        createdAt: '2026-01-01T00:00:02.000Z',
        message: { id: 'm2', agentName: 'Bob', text: 'live', attachments: [] },
      });
    });

    expect(result.current.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(store.getState().channelMessages['general']?.messages).toHaveLength(2);
    expect(store.getState().channelMessages['#general']).toBeUndefined();
  });

  it('refcounts channel WS subscriptions across sibling hooks', async () => {
    const messagesMock = vi.fn().mockResolvedValue([]);
    const { wrapper, ws } = createWrapper(messagesMock);

    const first = renderHook(() => useMessages('general'), { wrapper });
    const second = renderHook(() => useMessages('#general'), { wrapper });

    await waitFor(() => {
      expect(first.result.current.loading).toBe(false);
      expect(second.result.current.loading).toBe(false);
    });

    expect(ws.subscribe).toHaveBeenCalledTimes(1);
    expect(ws.subscribe).toHaveBeenCalledWith(['general']);

    first.unmount();
    expect(ws.unsubscribe).not.toHaveBeenCalled();

    second.unmount();
    expect(ws.unsubscribe).toHaveBeenCalledTimes(1);
    expect(ws.unsubscribe).toHaveBeenCalledWith(['general']);
  });

  it('replaces stale cached messages with fresh first page while preserving in-flight arrivals', async () => {
    const initial = deferred<MessageWithMeta[]>();
    const messagesMock = vi.fn().mockReturnValueOnce(initial.promise);
    const { wrapper, store } = createWrapper(messagesMock);

    // Pre-populate store with stale/expired cached messages before mount
    store.updateChannelMessages('general', () => ({
      messages: [
        makeMessage('stale-1', '2025-01-01T00:00:01.000Z', 'stale-1'),
        makeMessage('stale-2', '2025-01-01T00:00:02.000Z', 'stale-2'),
      ],
      loading: false,
      error: null,
    }));

    const { result } = renderHook(() => useMessages('general'), { wrapper });

    // Deliver a brand-new realtime message while the fresh fetch is in flight
    act(() => {
      handleServerEvent(store, {
        type: 'message.created',
        channel: 'general',
        createdAt: '2026-01-01T00:00:03.000Z',
        message: { id: 'live-3', agentName: 'Bob', text: 'live-3', attachments: [] },
      });
    });

    await act(async () => {
      initial.resolve([
        makeMessage('m1', '2026-01-01T00:00:01.000Z', 'fresh-1'),
        makeMessage('m2', '2026-01-01T00:00:02.000Z', 'fresh-2'),
      ]);
      await initial.promise;
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'live-3']);
  });

  it('subscribes active refcounted channels when ws opens and re-subscribes on reconnect', async () => {
    const store = createStore();
    const handlers = new Map<string, Set<(...args: unknown[]) => void>>();
    const ws = {
      connected: false,
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event)!.add(handler);
        return () => {
          handlers.get(event)?.delete(handler);
        };
      }),
    };
    const emit = (event: string) => {
      if (event === 'open') ws.connected = true;
      if (event === 'close') ws.connected = false;
      handlers.get(event)?.forEach((h) => h());
    };

    const client = {
      relay: {},
      agent: { messages: vi.fn().mockResolvedValue([]) },
      ws,
    };
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ClientContext.Provider value={client as any}>
        <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
      </ClientContext.Provider>
    );

    const first = renderHook(() => useMessages('general'), { wrapper });
    const second = renderHook(() => useMessages('#general'), { wrapper });

    // Disconnected on mount: no dropped subscribe frame
    expect(ws.subscribe).not.toHaveBeenCalled();

    // Open: subscribes once for active channel
    act(() => emit('open'));
    expect(ws.subscribe).toHaveBeenCalledTimes(1);
    expect(ws.subscribe).toHaveBeenCalledWith(['general']);

    // Unmount first sibling: still subscribed
    first.unmount();
    expect(ws.unsubscribe).not.toHaveBeenCalled();

    // Reconnect: re-subscribes remaining active channel
    act(() => emit('close'));
    act(() => emit('open'));
    expect(ws.subscribe).toHaveBeenCalledTimes(2);
    expect(ws.subscribe).toHaveBeenLastCalledWith(['general']);

    // Unmount last sibling: unsubscribes and removes open listener
    second.unmount();
    expect(ws.unsubscribe).toHaveBeenCalledTimes(1);
    expect(ws.unsubscribe).toHaveBeenCalledWith(['general']);
    expect(handlers.get('open')?.size ?? 0).toBe(0);
  });

  it('preserves loaded history and fetchMore pages when a sibling hook mounts', async () => {
    const messagesMock = vi
      .fn()
      .mockResolvedValueOnce([
        makeMessage('m2', '2026-01-01T00:00:02.000Z'),
        makeMessage('m3', '2026-01-01T00:00:03.000Z'),
      ])
      .mockResolvedValueOnce([
        makeMessage('m0', '2026-01-01T00:00:00.000Z'),
        makeMessage('m1', '2026-01-01T00:00:01.000Z'),
      ]);
    const { wrapper } = createWrapper(messagesMock);

    const first = renderHook(() => useMessages('general'), { wrapper });
    await waitFor(() => {
      expect(first.result.current.loading).toBe(false);
    });

    await act(async () => {
      await first.result.current.fetchMore();
    });
    expect(first.result.current.messages.map((m) => m.id)).toEqual(['m0', 'm1', 'm2', 'm3']);

    // Mounting a second sibling hook for the same channel must not reset history
    const second = renderHook(() => useMessages('#general'), { wrapper });
    expect(messagesMock).toHaveBeenCalledTimes(2);
    expect(first.result.current.messages.map((m) => m.id)).toEqual(['m0', 'm1', 'm2', 'm3']);
    expect(second.result.current.messages.map((m) => m.id)).toEqual(['m0', 'm1', 'm2', 'm3']);
    expect(second.result.current.loading).toBe(false);
  });
});
