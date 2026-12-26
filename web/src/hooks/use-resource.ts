import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface Resource<T> {
  data: T | null;
  error: string | null;
  refresh: () => Promise<void>;
}

/**
 * Loads data and optionally re-polls it. `fetcher` must be stable (module-level or
 * useCallback); passing a new one reloads. Pass null to skip loading.
 */
export function useResource<T>(
  fetcher: (() => Promise<T>) | null,
  intervalMs = 0
): Resource<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(0);
  const applied = useRef(0);
  const lastJson = useRef('');

  const refresh = useCallback(async () => {
    if (!fetcher) return;
    const seq = ++started.current;
    try {
      const next = await fetcher();
      if (seq < applied.current) return; // a newer response already landed
      applied.current = seq;
      setError(null);
      const json = JSON.stringify(next);
      if (json !== lastJson.current) {
        lastJson.current = json;
        setData(next);
      }
    } catch (err) {
      if (seq < applied.current) return;
      applied.current = seq;
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [fetcher]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (!document.hidden) await refresh();
      if (!cancelled && intervalMs > 0) timer = setTimeout(tick, intervalMs);
    };
    void refresh().then(() => {
      if (!cancelled && intervalMs > 0) timer = setTimeout(tick, intervalMs);
    });
    return () => {
      cancelled = true;
      clearTimeout(timer);
      // Drop responses from the previous fetcher.
      applied.current = started.current + 1;
      started.current += 1;
    };
  }, [refresh, intervalMs]);

  return useMemo(() => ({ data, error, refresh }), [data, error, refresh]);
}
