import { useCallback, useState } from 'react';
import type { Provider } from '@deeproute/shared';
import { useRouterData } from '@/components/router-data';
import { api } from '@/lib/api';
import { humanizeUpstreamError } from '@/lib/format';

export type SyncState =
  | { phase: 'queued' }
  | { phase: 'syncing' }
  | { phase: 'synced'; count: number; previousCount: number; latencyMs: number }
  | { phase: 'failed'; error: string };

export interface ModelSync {
  /** Latest result per provider ID, shared by the provider cards and the sync dialog. */
  states: Record<string, SyncState>;
  /** Provider IDs in the current or last "Sync selected" run. */
  batch: string[];
  /** Resolves to the final state; never rejects. */
  sync: (provider: Provider) => Promise<SyncState>;
  syncMany: (providers: Provider[]) => Promise<void>;
}

const CONCURRENCY = 4;

export const isSyncing = (state?: SyncState) => state?.phase === 'queued' || state?.phase === 'syncing';

/** "33 models (+4)". The change is left out on a first sync, where it says nothing. */
export function describeSync({ count, previousCount }: { count: number; previousCount: number }): string {
  const delta = previousCount > 0 ? count - previousCount : 0;
  const change = delta === 0 ? '' : ` (${delta > 0 ? '+' : '−'}${Math.abs(delta)})`;
  return `${count} ${count === 1 ? 'model' : 'models'}${change}`;
}

export function useModelSync(): ModelSync {
  const { refresh } = useRouterData().providers;
  const [states, setStates] = useState<Record<string, SyncState>>({});
  const [batch, setBatch] = useState<string[]>([]);

  const sync = useCallback(
    async (provider: Provider): Promise<SyncState> => {
      const put = (state: SyncState) => setStates((all) => ({ ...all, [provider.id]: state }));
      put({ phase: 'syncing' });
      let result: SyncState;
      try {
        const res = await api.discoverModels(provider.id);
        result = res.reachable
          ? {
              phase: 'synced',
              count: res.models.length,
              previousCount: res.previousCount ?? provider.discoveredModels.length,
              latencyMs: res.latencyMs,
            }
          : { phase: 'failed', error: res.error || 'Could not fetch models from this provider' };
      } catch (err) {
        result = { phase: 'failed', error: err instanceof Error ? err.message : String(err) };
      }
      await refresh();
      put(result);
      return result;
    },
    [refresh]
  );

  const syncMany = useCallback(
    async (providers: Provider[]) => {
      setBatch(providers.map((p) => p.id));
      setStates((all) => ({
        ...all,
        ...Object.fromEntries(providers.map((p) => [p.id, { phase: 'queued' } as const])),
      }));
      const queue = [...providers];
      await Promise.all(
        Array.from({ length: CONCURRENCY }, async () => {
          for (let next = queue.shift(); next; next = queue.shift()) await sync(next);
        })
      );
    },
    [sync]
  );

  return { states, batch, sync, syncMany };
}

const AUTH_ERRORS: Record<string, string> = { 401: '401 Unauthorized', 403: '403 Forbidden' };

const authError = (error: string): string | undefined =>
  AUTH_ERRORS[/^HTTP (\d{3})\b/.exec(error)?.[1] ?? ''];

export const isAuthFailure = (state?: SyncState) =>
  state?.phase === 'failed' && authError(state.error) !== undefined;

/** Failures come back with a raw upstream body; say what went wrong, or what to fix. */
export function describeFailure(error: string, hasKey: boolean): { summary: string; detail?: string } {
  const auth = authError(error);
  if (!auth) return humanizeUpstreamError(error);
  return {
    summary: hasKey ? `${auth}: check this provider’s API key` : `No API key (${auth})`,
    detail: error,
  };
}
