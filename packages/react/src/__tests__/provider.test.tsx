import { describe, it, expect, vi, beforeEach } from 'vitest';
import React, { useContext } from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { RelayProvider } from '../provider.js';
import { StoreContext } from '../context.js';
import type { RelayStore } from '../types.js';

const sdkMock = vi.hoisted(() => {
  const wsInstances: Array<{
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    subscribe: ReturnType<typeof vi.fn>;
    unsubscribe: ReturnType<typeof vi.fn>;
    emit(type: string): void;
  }> = [];

  class MockRelayCast {
    as = vi.fn(() => ({}));
  }

  class MockWsClient {
    connect = vi.fn();
    disconnect = vi.fn(() => {
      this.isConnected = false;
    });
    subscribe = vi.fn();
    unsubscribe = vi.fn();
    private handlers = new Map<string, Set<(event: { type: string }) => void>>();
    private isConnected = false;

    constructor() {
      wsInstances.push(this);
    }

    get connected(): boolean {
      return this.isConnected;
    }

    on(event: string, handler: (event: { type: string }) => void): () => void {
      if (!this.handlers.has(event)) {
        this.handlers.set(event, new Set());
      }
      this.handlers.get(event)!.add(handler);
      return () => {
        this.handlers.get(event)?.delete(handler);
      };
    }

    emit(type: string): void {
      if (type === 'open') {
        this.isConnected = true;
      }
      const event = { type };
      this.handlers.get(type)?.forEach((handler) => handler(event));
      this.handlers.get('*')?.forEach((handler) => handler(event));
    }
  }

  return { MockRelayCast, MockWsClient, wsInstances };
});

vi.mock('@relaycast/sdk', () => ({
  RelayCast: sdkMock.MockRelayCast,
  WsClient: sdkMock.MockWsClient,
}));

beforeEach(() => {
  sdkMock.wsInstances.length = 0;
  vi.clearAllMocks();
});

describe('RelayProvider', () => {
  it('does not reconnect when channels receives a new array with the same contents', async () => {
    const { rerender, unmount } = render(
      <RelayProvider apiKey="rk_live_test" agentToken="at_test" channels={['general']}>
        <div />
      </RelayProvider>,
    );

    await waitFor(() => {
      expect(sdkMock.wsInstances[0]?.connect).toHaveBeenCalledTimes(1);
    });

    act(() => {
      sdkMock.wsInstances[0]!.emit('open');
    });

    expect(sdkMock.wsInstances[0]!.subscribe).toHaveBeenCalledWith(['general']);

    rerender(
      <RelayProvider apiKey="rk_live_test" agentToken="at_test" channels={['general']}>
        <div />
      </RelayProvider>,
    );

    expect(sdkMock.wsInstances).toHaveLength(1);
    expect(sdkMock.wsInstances[0]!.connect).toHaveBeenCalledTimes(1);
    expect(sdkMock.wsInstances[0]!.disconnect).not.toHaveBeenCalled();
    expect(sdkMock.wsInstances[0]!.subscribe).toHaveBeenCalledTimes(1);

    unmount();
    expect(sdkMock.wsInstances[0]!.disconnect).toHaveBeenCalledTimes(1);
  });

  it('recreates the store when apiKey, agentToken, wsToken, or baseUrl changes', () => {
    const stores: RelayStore[] = [];
    function StoreCapture() {
      const store = useContext(StoreContext);
      if (store && stores[stores.length - 1] !== store) {
        stores.push(store);
      }
      return null;
    }

    const { rerender } = render(
      <RelayProvider apiKey="rk_1" agentToken="at_1" wsToken="wt_1" baseUrl="https://a.example">
        <StoreCapture />
      </RelayProvider>,
    );

    expect(stores).toHaveLength(1);
    act(() => {
      stores[0]!.updateChannelMessages('general', () => ({
        messages: [],
        loading: false,
        error: null,
      }));
    });
    expect(stores[0]!.getState().channelMessages['general']).toBeDefined();

    rerender(
      <RelayProvider apiKey="rk_2" agentToken="at_1" wsToken="wt_1" baseUrl="https://a.example">
        <StoreCapture />
      </RelayProvider>,
    );
    expect(stores).toHaveLength(2);
    expect(stores[1]!.getState().channelMessages['general']).toBeUndefined();

    rerender(
      <RelayProvider apiKey="rk_2" agentToken="at_2" wsToken="wt_1" baseUrl="https://a.example">
        <StoreCapture />
      </RelayProvider>,
    );
    expect(stores).toHaveLength(3);

    rerender(
      <RelayProvider apiKey="rk_2" agentToken="at_2" wsToken="wt_2" baseUrl="https://a.example">
        <StoreCapture />
      </RelayProvider>,
    );
    expect(stores).toHaveLength(4);

    rerender(
      <RelayProvider apiKey="rk_2" agentToken="at_2" wsToken="wt_2" baseUrl="https://b.example">
        <StoreCapture />
      </RelayProvider>,
    );
    expect(stores).toHaveLength(5);
  });
});
