import { useSyncExternalStore } from 'react';
import type { GlobalSafetyConfig } from '@deeproute/shared';
import { useRouterData } from '@/components/router-data';

/** Only what the user changed, so live updates never clobber it and saves stay minimal. */
export type SafetyDraft = Partial<GlobalSafetyConfig>;

// Lives outside the Safety page, so leaving it loses nothing and the shell can say it's unsaved.
let current: SafetyDraft = {};
const listeners = new Set<() => void>();

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

function put(next: SafetyDraft): void {
  current = next;
  for (const notify of listeners) notify();
}

export const editSafetyDraft = (patch: SafetyDraft) => put({ ...current, ...patch });
export const discardSafetyDraft = () => put({});

export function useSafetyDraft() {
  const saved = useRouterData().safety.data;
  const draft = useSyncExternalStore(subscribe, () => current);
  const changed = saved
    ? (Object.keys(draft) as Array<keyof GlobalSafetyConfig>).filter((k) => draft[k] !== saved[k])
    : [];
  return { draft, changed };
}
