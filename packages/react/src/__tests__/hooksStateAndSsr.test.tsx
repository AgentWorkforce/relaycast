import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React, { type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { act, renderHook, waitFor } from '@testing-library/react';
import { ClientContext, StoreContext } from '../context.js';
import { createStore } from '../store.js';
import { handleServerEvent } from '../reducer.js';
import { useMessages } from '../hooks/useMessages.js';
import { useThread } from '../hooks/useThread.js';
import { useInbox } from '../hooks/useInbox.js';
import { useDMs } from '../hooks/useDMs.js';
import { usePresence } from '../hooks/usePresence.js';
import { useChannels } from '../hooks/useChannels.js';
import { useChannel } from '../hooks/useChannel.js';
import { useWebSocket } from '../hooks/useWebSocket.js';
import { useSearch } from '../hooks/useSearch.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTestWrapper(overrides: {
  agent?: Record<string, unknown>;
  relay?: Record<string, unknown>;
  ws?: Record<string, unknown>;
} = {}) {
  const store = createStore();
  const ws = {
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    on: vi.fn(() => () => {}),
    ...overrides.ws,
  };
  const client = {
    relay: {
      agents: {
        list: vi.fn().mockResolvedValue([]),
        presence: vi.fn().mockResolvedValue([]),
      },
      ...overrides.relay,
    },
    agent: {
      messages: vi.fn().mockResolvedValue([]),
      thread: vi.fn().mockResolvedValue({ parent: null, replies: [] }),
      inbox: vi.fn().mockResolvedValue({ unreadChannels: [], mentions: [], unreadDms: [] }),
      dms: { conversations: vi.fn().mockResolvedValue([]) },
      channels: {
        list: vi.fn().mockResolvedValue([]),
        get: vi.fn().mockResolvedValue({ name: 'general', members: [] }),
      },
      search: vi.fn().mockResolvedValue([]),
      ...overrides.agent,
    },
    ws,
  };

  const wrapper = ({ children }: { children: ReactNode }) => (
    <ClientContext.Provider value={client as any}>
      <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
    </ClientContext.Provider>
  );

  return { wrapper, store, client, ws };
}

describe('SSR getServerSnapshot stability', () => {
  it('renders all 8 useSyncExternalStore hooks via renderToString without throwing', () => {
    const { client, store } = createTestWrapper();

    function AllHooks() {
      const messages = useMessages('general');
      const thread = useThread('m1');
      const inbox = useInbox();
      const dms = useDMs();
      const presence = usePresence();
      const channels = useChannels();
      const channel = useChannel('general');
      const ws = useWebSocket();

      return (
        <div
          data-messages={String(messages.loading)}
          data-thread={String(thread.loading)}
          data-inbox={String(inbox.loading)}
          data-dms={String(dms.loading)}
          data-presence={String(presence.loading)}
          data-channels={String(channels.loading)}
          data-channel={String(channel.loading)}
          data-ws={ws.status}
        />
      );
    }

    const html1 = renderToString(
      <ClientContext.Provider value={client as any}>
        <StoreContext.Provider value={store}>
          <AllHooks />
        </StoreContext.Provider>
      </ClientContext.Provider>,
    );
    const html2 = renderToString(
      <ClientContext.Provider value={client as any}>
        <StoreContext.Provider value={store}>
          <AllHooks />
        </StoreContext.Provider>
      </ClientContext.Provider>,
    );

    expect(html1).toContain('data-messages="true"');
    expect(html1).toContain('data-thread="true"');
    expect(html1).toContain('data-inbox="false"');
    expect(html1).toContain('data-dms="false"');
    expect(html1).toContain('data-presence="false"');
    expect(html1).toContain('data-channels="false"');
    expect(html1).toContain('data-channel="true"');
    expect(html1).toContain('data-ws="disconnected"');
    expect(html2).toBe(html1);
  });

  it('returns referentially stable server snapshots across calls', async () => {
    vi.resetModules();
    const capturedServerSnapshots: Array<() => unknown> = [];
    const actualReact = await vi.importActual<typeof import('react')>('react');

    vi.doMock('react', () => ({
      ...actualReact,
      useSyncExternalStore: (
        subscribe: (cb: () => void) => () => void,
        getSnapshot: () => unknown,
        getServerSnapshot?: () => unknown,
      ) => {
        if (getServerSnapshot) {
          capturedServerSnapshots.push(getServerSnapshot);
        }
        return actualReact.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      },
    }));

    const [
      { ClientContext: FreshClientContext, StoreContext: FreshStoreContext },
      { createStore: freshCreateStore },
      { useMessages: m },
      { useThread: t },
      { useInbox: i },
      { useDMs: d },
      { usePresence: p },
      { useChannels: cs },
      { useChannel: c },
      { useWebSocket: w },
    ] = await Promise.all([
      import('../context.js'),
      import('../store.js'),
      import('../hooks/useMessages.js'),
      import('../hooks/useThread.js'),
      import('../hooks/useInbox.js'),
      import('../hooks/useDMs.js'),
      import('../hooks/usePresence.js'),
      import('../hooks/useChannels.js'),
      import('../hooks/useChannel.js'),
      import('../hooks/useWebSocket.js'),
    ]);

    const { client } = createTestWrapper();
    const freshStore = freshCreateStore();
    function Probe() {
      m('general');
      t('m1');
      i();
      d();
      p();
      cs();
      c('general');
      w();
      return null;
    }

    renderToString(
      <FreshClientContext.Provider value={client as any}>
        <FreshStoreContext.Provider value={freshStore}>
          <Probe />
        </FreshStoreContext.Provider>
      </FreshClientContext.Provider>,
    );

    vi.doUnmock('react');
    vi.resetModules();

    expect(capturedServerSnapshots).toHaveLength(8);
    for (const getServerSnapshot of capturedServerSnapshots) {
      expect(Object.is(getServerSnapshot(), getServerSnapshot())).toBe(true);
    }
  });
});

describe('useDMs', () => {
  it('fetches conversations only once on mount', async () => {
    const conversations = vi.fn().mockResolvedValue([{ id: 'conv1' }]);
    const { wrapper } = createTestWrapper({ agent: { dms: { conversations } } });

    const { result } = renderHook(() => useDMs(), { wrapper });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(conversations).toHaveBeenCalledTimes(1);
    expect(result.current.conversations).toEqual([{ id: 'conv1' }]);
  });

  it('propagates errors on event-triggered refetch instead of swallowing them', async () => {
    const refetchError = new Error('dm refetch failed');
    const conversations = vi.fn()
      .mockResolvedValueOnce([{ id: 'conv1' }])
      .mockRejectedValueOnce(refetchError);

    const { wrapper, store } = createTestWrapper({ agent: { dms: { conversations } } });
    const { result } = renderHook(() => useDMs(), { wrapper });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.conversations).toEqual([{ id: 'conv1' }]);
    expect(result.current.error).toBeNull();

    act(() => {
      handleServerEvent(store, {
        type: 'dm.received',
        conversationId: 'conv1',
        message: { id: 'dm1', agentName: 'Alice', text: 'hi' },
      });
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
      expect(result.current.error).toBe(refetchError);
    });

    expect(conversations).toHaveBeenCalledTimes(2);
    expect(result.current.conversations).toEqual([{ id: 'conv1' }]);
  });
});

describe('useSearch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ignores out-of-order responses from stale searches', async () => {
    const first = deferred<any[]>();
    const second = deferred<any[]>();
    const search = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { wrapper } = createTestWrapper({ agent: { search } });

    const { result, rerender } = renderHook(
      ({ query }) => useSearch(query),
      { wrapper, initialProps: { query: 'alpha' } },
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(search).toHaveBeenCalledTimes(1);

    rerender({ query: 'beta' });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(search).toHaveBeenCalledTimes(2);

    await act(async () => {
      second.resolve([{ id: 'b1', text: 'beta result' }]);
      await second.promise;
    });
    expect(result.current.results).toEqual([{ id: 'b1', text: 'beta result' }]);
    expect(result.current.loading).toBe(false);

    await act(async () => {
      first.resolve([{ id: 'a1', text: 'stale alpha result' }]);
      await first.promise;
    });
    expect(result.current.results).toEqual([{ id: 'b1', text: 'beta result' }]);
  });

  it('re-runs search when option filters change', async () => {
    const search = vi.fn()
      .mockResolvedValueOnce([{ id: 'r1' }])
      .mockResolvedValueOnce([{ id: 'r2' }])
      .mockResolvedValueOnce([{ id: 'r3' }]);
    const { wrapper } = createTestWrapper({ agent: { search } });

    const { result, rerender } = renderHook(
      ({ channel, from, limit }: { channel?: string; from?: string; limit?: number }) =>
        useSearch('deploy', { channel, from, limit }),
      { wrapper, initialProps: { channel: 'ops', from: 'alice', limit: 10 } },
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(search).toHaveBeenNthCalledWith(1, 'deploy', { channel: 'ops', from: 'alice', limit: 10 });
    expect(result.current.results).toEqual([{ id: 'r1' }]);

    rerender({ channel: 'general', from: 'alice', limit: 10 });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(search).toHaveBeenNthCalledWith(2, 'deploy', { channel: 'general', from: 'alice', limit: 10 });
    expect(result.current.results).toEqual([{ id: 'r2' }]);

    rerender({ channel: 'general', from: 'bob', limit: 5 });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(search).toHaveBeenNthCalledWith(3, 'deploy', { channel: 'general', from: 'bob', limit: 5 });
    expect(result.current.results).toEqual([{ id: 'r3' }]);
  });
});
