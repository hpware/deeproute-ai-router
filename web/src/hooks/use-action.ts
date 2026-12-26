import { useCallback, useState } from 'react';
import { toast } from 'sonner';

/** Runs a mutation with a busy flag and success/error toasts. Resolves to true on success. */
export function useAction(): [boolean, (fn: () => Promise<unknown>, success?: string) => Promise<boolean>] {
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (fn: () => Promise<unknown>, success?: string) => {
    setBusy(true);
    try {
      await fn();
      if (success) toast.success(success);
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return [busy, run];
}
