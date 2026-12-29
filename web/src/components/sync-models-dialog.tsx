import { useId, useState } from 'react';
import type { Account, Provider } from '@deeproute/shared';
import { CircleAlertIcon, CircleCheckIcon, ClockIcon, LoaderCircleIcon, PlusIcon, RefreshCwIcon } from 'lucide-react';
import { AccountDialog } from '@/components/account-dialog';
import { useRouterData } from '@/components/router-data';
import { EmptyState } from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Progress } from '@/components/ui/progress';
import { describeFailure, describeSync, isSyncing, type ModelSync, type SyncState } from '@/hooks/use-model-sync';
import { formatAgo, formatMs, plural } from '@/lib/format';

/** Syncs model lists for many providers and shows each result as it lands. */
export function SyncModelsDialog({ modelSync, onClose }: { modelSync: ModelSync; onClose: () => void }) {
  const { providers, accounts } = useRouterData();
  const { states, batch, sync, syncMany } = modelSync;
  const cloud = providers.data?.filter((p) => !p.isLocal) ?? [];
  const [selected, setSelected] = useState(() => new Set(cloud.filter((p) => p.enabled).map((p) => p.id)));
  // With an account, asks for its missing key; without one, adds a new account.
  const [fixing, setFixing] = useState<{ provider: Provider; account?: Account } | null>(null);

  const chosen = cloud.filter((p) => selected.has(p.id));
  const running = batch.some((id) => isSyncing(states[id]));
  const done = batch.filter((id) => !isSyncing(states[id])).length;
  const failed = cloud.filter((p) => states[p.id]?.phase === 'failed');
  const batchFailed = batch.filter((id) => states[id]?.phase === 'failed').length;

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  return (
    <>
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Sync models</DialogTitle>
            <DialogDescription>
              Pulls the current model list from each provider. You can close this while it runs.
            </DialogDescription>
          </DialogHeader>
          {batch.length > 0 && (
            <div className="grid shrink-0 gap-2 border-b px-5 py-3">
              <p role="status" className="text-[13px] font-medium tabular-nums">
                {running
                  ? `Syncing ${Math.min(done + 1, batch.length)} of ${batch.length}…`
                  : `Synced ${batch.length - batchFailed} of ${plural(batch.length, 'provider')}`}
                {batchFailed > 0 && <span className="text-critical"> · {batchFailed} failed</span>}
              </p>
              <Progress
                aria-label="Sync progress"
                value={(done / batch.length) * 100}
                indicatorClassName={!running && batchFailed === 0 ? 'bg-good' : undefined}
              />
            </div>
          )}
          <DialogBody className="p-0">
            {cloud.length === 0 ? (
              <div className="p-5">
                <EmptyState title="No cloud providers yet">Add one first, then sync its models here.</EmptyState>
              </div>
            ) : (
              <>
                <label className="flex items-center gap-3 border-b bg-muted/30 px-5 py-2 text-xs text-muted-foreground">
                  <Checkbox
                    disabled={running}
                    checked={chosen.length === cloud.length ? true : chosen.length > 0 ? 'indeterminate' : false}
                    onCheckedChange={(v) => setSelected(new Set(v === true ? cloud.map((p) => p.id) : []))}
                  />
                  {chosen.length} of {plural(cloud.length, 'provider')} selected
                </label>
                <ul className="divide-y">
                  {cloud.map((provider) => {
                    const own = accounts.data?.filter((a) => a.providerId === provider.id) ?? [];
                    return (
                      <SyncRow
                        key={provider.id}
                        provider={provider}
                        state={states[provider.id]}
                        accountCount={own.length}
                        keyless={own.find((a) => a.enabled && !a.hasApiKey)}
                        hasKey={own.some((a) => a.enabled && a.hasApiKey)}
                        selected={selected.has(provider.id)}
                        locked={running}
                        onSelect={(on) => toggle(provider.id, on)}
                        onRetry={() => void sync(provider)}
                        onFix={(account) => setFixing({ provider, account })}
                      />
                    );
                  })}
                </ul>
              </>
            )}
          </DialogBody>
          <DialogFooter>
            {!running && failed.length > 1 && (
              <Button variant="ghost" className="mr-auto px-2 sm:px-4" onClick={() => void syncMany(failed)}>
                <RefreshCwIcon /> Retry {failed.length} failed
              </Button>
            )}
            <Button variant="outline" className="hidden sm:inline-flex" onClick={onClose}>
              Close
            </Button>
            <Button
              autoFocus
              disabled={running || chosen.length === 0}
              onClick={() => void syncMany(chosen)}
            >
              <RefreshCwIcon className={running ? 'animate-spin' : undefined} />
              {running ? 'Syncing…' : `Sync selected (${chosen.length})`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {fixing && (
        <AccountDialog
          {...fixing}
          onClose={() => setFixing(null)}
          onSaved={() => void sync(fixing.provider)}
        />
      )}
    </>
  );
}

function SyncRow({
  provider,
  state,
  accountCount,
  keyless,
  hasKey,
  selected,
  locked,
  onSelect,
  onRetry,
  onFix,
}: {
  provider: Provider;
  state?: SyncState;
  accountCount: number;
  /** An enabled account still waiting for its key. */
  keyless?: Account;
  hasKey: boolean;
  selected: boolean;
  locked: boolean;
  onSelect: (selected: boolean) => void;
  onRetry: () => void;
  onFix: (account?: Account) => void;
}) {
  const id = useId();
  const known = provider.discoveredModels.length;
  return (
    <li className="flex gap-3 px-5 py-3">
      <Checkbox
        id={id}
        className="mt-0.5"
        checked={selected}
        disabled={locked}
        onCheckedChange={(v) => onSelect(v === true)}
      />
      <div className="grid min-w-0 flex-1 gap-1">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <label htmlFor={id} className="min-w-0 text-[13px] font-medium break-words">
              {provider.name}
            </label>
            {!provider.enabled && <Badge variant="outline">Off</Badge>}
          </div>
          <SyncBadge state={state} />
        </div>
        {state?.phase === 'failed' ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <p className="line-clamp-3 min-w-0 flex-1 basis-56 text-xs wrap-anywhere text-critical" title={state.error}>
              {describeFailure(state.error, hasKey)}
            </p>
            <div className="flex gap-1.5">
              {(accountCount === 0 || (!hasKey && keyless)) && (
                <Button
                  variant="secondary"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  aria-label={`${keyless ? 'Add key' : 'Add account'} for ${provider.name}`}
                  onClick={() => onFix(keyless)}
                >
                  <PlusIcon /> {keyless ? 'Add key' : 'Add account'}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                aria-label={`Retry ${provider.name}`}
                onClick={onRetry}
              >
                <RefreshCwIcon /> Retry
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground tabular-nums">
            {accountCount === 0
              ? 'No accounts'
              : `${plural(accountCount, 'account')}${hasKey ? '' : ', no active API key'}`}
            {state?.phase === 'synced'
              ? ` · ${formatMs(state.latencyMs)}`
              : ` · ${known > 0 ? plural(known, 'model') : 'no models yet'}${
                  provider.lastHealthCheckAt ? ` · checked ${formatAgo(provider.lastHealthCheckAt)}` : ''
                }`}
          </p>
        )}
      </div>
    </li>
  );
}

function SyncBadge({ state }: { state?: SyncState }) {
  switch (state?.phase) {
    case 'queued':
      return (
        <Badge variant="outline">
          <ClockIcon /> Queued
        </Badge>
      );
    case 'syncing':
      return (
        <Badge variant="secondary">
          <LoaderCircleIcon className="animate-spin" /> Syncing…
        </Badge>
      );
    case 'synced':
      return (
        <Badge variant="good" className="tabular-nums">
          <CircleCheckIcon /> {describeSync(state)}
        </Badge>
      );
    case 'failed':
      return (
        <Badge variant="critical">
          <CircleAlertIcon /> Failed
        </Badge>
      );
    default:
      return null;
  }
}
