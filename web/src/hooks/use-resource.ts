import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface Resource<T> {
  data: T | null;
  error: string | null;
  /** True while `data` and `error` still belong to the previous fetcher, such as the last page. */
  stale: boolean;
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
  /** The fetcher that `data` and `error` came from. */
  const [source, setSource] = useState<(() => Promise<T>) | null>(null);
  const latest = useRef(fetcher);
  const started = useRef(0);
  const applied = useRef(0);
  const lastJson = useRef('');
  const lastSource = useRef<(() => Promise<T>) | null>(null);

  const refresh = useCallback(async () => {
    if (!fetcher) return;
    const seq = ++started.current;
    // Skip it if a newer response already landed, or the caller held on to an old fetcher.
    const outdated = () => seq < applied.current || latest.current !== fetcher;
    const settle = () => {
      applied.current = seq;
      lastSource.current = fetcher;
      setSource(() => fetcher);
    };
    try {
      const next = await fetcher();
      if (outdated()) return;
      settle();
      setError(null);
      const json = JSON.stringify(next);
      if (json !== lastJson.current) {
        lastJson.current = json;
        setData(next);
      }
    } catch (err) {
      if (outdated()) return;
      // Data from another fetcher would look like the answer to this one.
      if (lastSource.current !== fetcher) {
        lastJson.current = '';
        setData(null);
      }
      settle();
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [fetcher]);

  useEffect(() => {
    latest.current = fetcher;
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
  }, [fetcher, refresh, intervalMs]);

  const stale = source !== null && fetcher !== null && source !== fetcher;
  return useMemo(() => ({ data, error, stale, refresh }), [data, error, stale, refresh]);
}
