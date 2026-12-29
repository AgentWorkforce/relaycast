import { useState, useEffect, useContext, useRef } from 'react';
import { ClientContext } from '../context.js';
import type { SearchMessageResult } from '@relaycast/sdk';
import type { UseSearchReturn } from '../types.js';

export interface UseSearchOptions {
  channel?: string;
  from?: string;
  limit?: number;
}

export function useSearch(query: string, opts?: UseSearchOptions): UseSearchReturn {
  const ctx = useContext(ClientContext);
  if (!ctx) throw new Error('useSearch must be used within <RelayProvider>');

  const [results, setResults] = useState<SearchMessageResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const requestSeq = useRef(0);

  const channel = opts?.channel;
  const from = opts?.from;
  const limit = opts?.limit;

  useEffect(() => {
    const seq = ++requestSeq.current;

    if (!query || query.length < 2) {
      setResults([]);
      setLoading(false);
      setError(null);
      return;
    }

    setLoading(true);
    const searchOpts: UseSearchOptions | undefined =
      channel !== undefined || from !== undefined || limit !== undefined
        ? {
          ...(channel !== undefined ? { channel } : {}),
          ...(from !== undefined ? { from } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }
        : undefined;

    const timer = setTimeout(async () => {
      try {
        const data = await ctx.agent.search(query, searchOpts);
        if (seq !== requestSeq.current) return;
        setResults(data);
        setError(null);
      } catch (e: unknown) {
        if (seq !== requestSeq.current) return;
        setError(e instanceof Error ? e : new Error(String(e)));
      } finally {
        if (seq === requestSeq.current) {
          setLoading(false);
        }
      }
    }, 300);

    return () => {
      clearTimeout(timer);
      requestSeq.current += 1;
    };
  }, [query, channel, from, limit, ctx.agent]);

  return { results, loading, error };
}
