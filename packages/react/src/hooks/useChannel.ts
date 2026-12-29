import { useContext, useEffect, useRef, useSyncExternalStore } from 'react';
import { ClientContext, StoreContext } from '../context.js';
import type { UseChannelReturn, ChannelDetail } from '../types.js';

const EMPTY: ChannelDetail = { channel: null, members: [], loading: true, error: null };
const getServerSnapshot = (): ChannelDetail => EMPTY;

export function useChannel(name: string): UseChannelReturn {
  const ctx = useContext(ClientContext);
  const store = useContext(StoreContext);
  const requestSeq = useRef(0);
  if (!ctx || !store) throw new Error('useChannel must be used within <RelayProvider>');

  useEffect(() => {
    const seq = ++requestSeq.current;
    store.updateChannelDetail(name, (prev) => ({ ...prev, loading: true }));

    ctx.agent.channels.get(name)
      .then((result) => {
        if (seq !== requestSeq.current) return;
        const { members, ...channel } = result;
        store.updateChannelDetail(name, () => ({ channel, members, loading: false, error: null }));
      })
      .catch((error: unknown) => {
        if (seq !== requestSeq.current) return;
        store.updateChannelDetail(name, (prev) => ({
          ...prev,
          loading: false,
          error: error instanceof Error ? error : new Error(String(error)),
        }));
      });
    return () => {
      requestSeq.current += 1;
    };
  }, [name, ctx.agent, store]);

  const data = useSyncExternalStore(
    store.subscribe,
    () => store.getState().channelDetails[name] ?? EMPTY,
    getServerSnapshot,
  );

  return {
    channel: data.channel,
    members: data.members,
    loading: data.loading,
    error: data.error,
  };
}
