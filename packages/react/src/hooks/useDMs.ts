import { useCallback, useContext, useEffect, useRef, useSyncExternalStore } from 'react';
import { ClientContext, StoreContext } from '../context.js';
import { DEFAULT_DMS } from '../store.js';
import type { UseDMsReturn } from '../types.js';

const getServerSnapshot = () => DEFAULT_DMS;

export function useDMs(): UseDMsReturn {
  const ctx = useContext(ClientContext);
  const store = useContext(StoreContext);
  const inFlightRef = useRef(false);
  const requestSeqRef = useRef(0);
  if (!ctx || !store) throw new Error('useDMs must be used within <RelayProvider>');

  const fetchDMs = useCallback(() => {
    const seq = ++requestSeqRef.current;
    inFlightRef.current = true;
    const current = store.getState().dms;
    if (!current.loading) {
      store.setState({ dms: { ...current, loading: true } });
    }

    ctx.agent.dms.conversations()
      .then((data) => {
        if (seq !== requestSeqRef.current) return;
        inFlightRef.current = false;
        store.setState({ dms: { data, loading: false, error: null } });
      })
      .catch((error: unknown) => {
        if (seq !== requestSeqRef.current) return;
        inFlightRef.current = false;
        store.setState({
          dms: {
            ...store.getState().dms,
            loading: false,
            error: error instanceof Error ? error : new Error(String(error)),
          },
        });
      });
  }, [ctx.agent, store]);

  const state = useSyncExternalStore(
    store.subscribe,
    () => store.getState().dms,
    getServerSnapshot,
  );

  useEffect(() => {
    fetchDMs();
    return () => {
      requestSeqRef.current += 1;
      inFlightRef.current = false;
    };
  }, [fetchDMs]);

  // Refetch when DM events flag loading: true
  useEffect(() => {
    if (!state.loading || inFlightRef.current) return;
    fetchDMs();
  }, [state.loading, fetchDMs]);

  return {
    conversations: state.data,
    loading: state.loading,
    error: state.error,
  };
}
