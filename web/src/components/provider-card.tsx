import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import type { Account, OffPeakSchedule, Provider } from '@deeproute/shared';
import {
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  ClockIcon,
  CopyIcon,
  KeyRoundIcon,
  LockIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
  WifiOffIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { hasRejectedKey } from '@/components/account-status';
import { AccountTable } from '@/components/account-table';
import { MODEL_WINDOW } from '@/components/model-picker';
import { CATEGORY_LABELS } from '@/components/provider-dialog';
import { useRouterData } from '@/components/router-data';
import { ConfirmButton, CopyButton, copyText, UpstreamError } from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Hint } from '@/components/ui/tooltip';
import { useAction } from '@/hooks/use-action';
import { describeFailure, describeSync, isAuthFailure, isSyncing, type SyncState } from '@/hooks/use-model-sync';
import { useNow } from '@/hooks/use-now';
import { api } from '@/lib/api';
import { formatAgo, formatInt, plural } from '@/lib/format';
import { rankModelItems, toPickerModels } from '@/lib/models';
import { formatLimits } from '@/lib/tiers';
import { cn } from '@/lib/utils';

const FILTER_FROM = 12;

function isOffPeakNow(schedule?: OffPeakSchedule): boolean {
  if (!schedule || !schedule.enabled || schedule.mode === 'always') return false;
  const parse = (s: string) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const start = parse(schedule.startUtc);
  const end = parse(schedule.endUtc);
  if (start === null || end === null || start === end) return true;
  const d = new Date();
  const nowMin = d.getUTCHours() * 60 + d.getUTCMinutes();
  return start < end ? nowMin >= start && nowMin < end : nowMin >= start || nowMin < end;
}

export function ProviderCard({
  provider,
  shown,
  all,
  syncState,
  onSync,
  onEdit,
  onAddAccount,
}: {
  provider: Provider;
  /** Accounts left after filtering. */
  shown: Account[];
  all: Account[];
  syncState?: SyncState;
  onSync: () => void;
  onEdit: () => void;
  onAddAccount: () => void;
}) {
  const { providers, accounts } = useRouterData();
  const [, run] = useAction();
  const [showModels, setShowModels] = useState(false);
  const aliases = Object.keys(provider.modelMap).length;
  const syncing = isSyncing(syncState);

  return (
    <Card>
      <div className="flex flex-col gap-3 p-5 pb-4 sm:flex-row sm:flex-nowrap sm:items-start sm:justify-between sm:gap-6">
        <div className="grid min-w-0 gap-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
            <h2 className="mr-1 min-w-0 text-[15px] font-semibold wrap-anywhere">{provider.name}</h2>
            <ProviderBadges provider={provider} />
          </div>
          <p className="truncate font-mono text-xs text-muted-foreground" title={provider.baseUrl}>
            {provider.baseUrl}
          </p>
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
            <SyncStatus
              provider={provider}
              accounts={all}
              state={syncState}
              open={showModels}
              onToggle={() => setShowModels((v) => !v)}
              onSync={onSync}
            />
            {provider.defaultModel && (
              <>
                <span aria-hidden>·</span>
                <span className="wrap-anywhere">
                  default <span className="font-mono">{provider.defaultModel}</span>
                </span>
              </>
            )}
            {aliases > 0 && (
              <>
                <span aria-hidden>·</span>
                <span>{plural(aliases, 'alias', 'aliases')}</span>
              </>
            )}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button variant="outline" size="sm" disabled={syncing} aria-label={`Sync ${provider.name}`} onClick={onSync}>
            <RefreshCwIcon className={syncing ? 'animate-spin' : undefined} /> {syncing ? 'Syncing…' : 'Sync'}
          </Button>
          <Button variant="secondary" size="sm" onClick={onAddAccount}>
            <PlusIcon /> Add account
          </Button>
          <div className="flex">
            <Button variant="ghost" size="icon-sm" aria-label={`Edit ${provider.name}`} onClick={onEdit}>
              <PencilIcon />
            </Button>
            <ConfirmButton
              variant="ghost"
              size="icon-sm"
              aria-label={`Delete ${provider.name}`}
              title={`Delete ${provider.name}?`}
              description={
                all.length > 0
                  ? `This also deletes its ${plural(all.length, 'account')} and their API keys.`
                  : 'You can add it back from the presets.'
              }
              action="Delete provider"
              onConfirm={() =>
                run(async () => {
                  await api.deleteProvider(provider.id);
                  await Promise.all([providers.refresh(), accounts.refresh()]);
                }, 'Provider deleted')
              }
            >
              <Trash2Icon />
            </ConfirmButton>
          </div>
        </div>
      </div>

      {syncState?.phase === 'failed' && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t bg-critical/5 px-5 py-2.5 text-[13px]"
        >
          <CircleAlertIcon className="size-4 shrink-0 text-critical" />
          <div className="min-w-0 flex-1 basis-48">
            <span className="font-medium">Sync failed.</span>{' '}
            <UpstreamError {...describeFailure(syncState.error, hasUsableKey(all))} />
          </div>
          <Button variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={onSync}>
            <RefreshCwIcon /> Retry
          </Button>
        </div>
      )}

      {showModels && provider.discoveredModels.length > 0 && <ModelDrawer provider={provider} />}

      {shown.length > 0 ? (
        <div className="border-t pb-1">
          <AccountTable provider={provider} accounts={shown} />
        </div>
      ) : (
        <p className="border-t px-5 py-4 text-[13px] text-muted-foreground">
          No accounts yet, so this provider gets no traffic. Add one with its API key.
        </p>
      )}
    </Card>
  );
}

function ProviderBadges({ provider }: { provider: Provider }) {
  const { dataPolicy, offPeak } = provider;
  const locks = formatLimits(provider.limits);
  const offPeakActive = isOffPeakNow(offPeak);
  return (
    <>
      {!provider.enabled && <Badge variant="warning">Off, not routed</Badge>}
      <Badge variant="outline">{CATEGORY_LABELS[provider.category]}</Badge>
      {dataPolicy?.trainsOnData ? (
        <Hint content={dataPolicy.notes ?? 'Provider trains models on your data.'}>
          <Badge variant="critical" tabIndex={0}>
            <ShieldAlertIcon /> Trains on data
          </Badge>
        </Hint>
      ) : dataPolicy?.storesData ? (
        <Hint content={dataPolicy.notes ?? 'Provider stores prompts/responses.'}>
          <Badge variant="warning" tabIndex={0}>
            <ShieldAlertIcon /> Stores data
          </Badge>
        </Hint>
      ) : dataPolicy?.zeroDataRetention ? (
        <Hint content={dataPolicy.notes ?? 'Zero data retention.'}>
          <Badge variant="good" tabIndex={0}>
            <ShieldCheckIcon /> Zero retention
          </Badge>
        </Hint>
      ) : null}
      {locks && (
        <Badge variant="secondary" className="max-w-full shrink whitespace-normal tabular-nums">
          <LockIcon /> {locks}
        </Badge>
      )}
      {offPeak?.enabled && (
        <Badge variant={offPeakActive ? 'good' : offPeak.mode === 'off-peak-only' ? 'warning' : 'outline'}>
          <ClockIcon />{' '}
          {offPeakActive
            ? `Off-peak until ${offPeak.endUtc} UTC`
            : offPeak.mode === 'off-peak-only'
              ? `Locked until ${offPeak.startUtc} UTC`
              : `Off-peak ${offPeak.startUtc}–${offPeak.endUtc} UTC`}
        </Badge>
      )}
    </>
  );
}

const hasUsableKey = (accounts: Account[]) => accounts.some((a) => a.enabled && a.hasApiKey);

const rejectedKeyId = (provider: Provider) => `deeproute-key-rejected:${provider.id}`;

/** The router only stores "offline", so keep which sync was refused over its key across reloads. */
function rememberRejectedSync(provider: Provider): void {
  try {
    localStorage.setItem(rejectedKeyId(provider), provider.lastHealthCheckAt ?? '');
  } catch {
    // Private mode: it reads "Offline" after a reload.
  }
}

/** Tied to the sync's timestamp, so any later sync makes it void. */
function wasRejectedSync(provider: Provider): boolean {
  try {
    return (
      Boolean(provider.lastHealthCheckAt) &&
      localStorage.getItem(rejectedKeyId(provider)) === provider.lastHealthCheckAt
    );
  } catch {
    return false;
  }
}

/** Why the last sync failed, when it did. A key problem is not the provider being down. */
function connectionProblem(
  provider: Provider,
  accounts: Account[],
  state?: SyncState
): 'needs-key' | 'key-rejected' | 'offline' | null {
  if (provider.lastHealthStatus !== 'offline' && state?.phase !== 'failed') return null;
  if (!hasUsableKey(accounts)) return 'needs-key';
  const rejected =
    state?.phase === 'failed'
      ? isAuthFailure(state)
      : wasRejectedSync(provider) || accounts.some((a) => a.enabled && hasRejectedKey(a));
  return rejected ? 'key-rejected' : 'offline';
}

const PROBLEM_BADGE = {
  'needs-key': { icon: <KeyRoundIcon />, text: 'Needs key' },
  'key-rejected': { icon: <KeyRoundIcon />, text: 'Key rejected' },
  offline: { icon: <WifiOffIcon />, text: 'Offline' },
} as const;

function SyncStatus({
  provider,
  accounts,
  state,
  open,
  onToggle,
  onSync,
}: {
  provider: Provider;
  accounts: Account[];
  state?: SyncState;
  open: boolean;
  onToggle: () => void;
  onSync: () => void;
}) {
  const count = provider.discoveredModels.length;
  const checked = provider.lastHealthCheckAt;
  const problem = connectionProblem(provider, accounts, state);

  useEffect(() => {
    if (isAuthFailure(state)) rememberRejectedSync(provider);
  }, [state, provider]);

  const link = 'rounded-sm text-foreground underline decoration-dotted underline-offset-2 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';

  return (
    <>
      {problem && (
        <Badge variant="warning">
          {PROBLEM_BADGE[problem].icon} {PROBLEM_BADGE[problem].text}
        </Badge>
      )}
      {count > 0 && (
        <button
          type="button"
          aria-expanded={open}
          className={cn(link, 'inline-flex items-center gap-0.5 tabular-nums')}
          onClick={onToggle}
        >
          {state?.phase === 'synced' ? describeSync(state) : plural(count, 'model')}
          <ChevronDownIcon className={cn('size-3.5 transition-transform', open && 'rotate-180')} />
        </button>
      )}
      {count > 0 && <span aria-hidden>·</span>}
      {checked ? (
        <span>
          {problem ? 'last sync failed' : count > 0 ? 'synced' : 'no models found, synced'} <Ago iso={checked} />
        </span>
      ) : (
        <span>
          Not synced yet,{' '}
          <button type="button" className={link} disabled={isSyncing(state)} onClick={onSync}>
            sync now
          </button>
        </span>
      )}
    </>
  );
}

/** Ticks on its own so the card around it doesn't have to. */
function Ago({ iso }: { iso: string }) {
  useNow(true);
  return <time dateTime={iso}>{formatAgo(iso)}</time>;
}

function ModelDrawer({ provider }: { provider: Provider }) {
  const { discoveredModels: models, defaultModel } = provider;
  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  const deferredQuery = useDeferredValue(query);
  const items = useMemo(() => toPickerModels(models, defaultModel), [models, defaultModel]);
  const matches = useMemo(() => rankModelItems(items, deferredQuery), [items, deferredQuery]);
  const visible = showAll ? matches : matches.slice(0, MODEL_WINDOW);

  return (
    <div className="grid gap-3 border-t bg-muted/30 px-5 py-3">
      <div className="flex flex-wrap items-center gap-2">
        {models.length > FILTER_FROM && (
          <div className="relative w-full sm:w-64">
            <SearchIcon className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
            <Input
              type="search"
              aria-label={`Filter ${provider.name} models`}
              placeholder="Filter models"
              className="h-7.5 pl-8 text-xs"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        )}
        <p role="status" className="text-xs text-muted-foreground tabular-nums">
          {deferredQuery.trim() ? `${formatInt(matches.length)} of ${formatInt(models.length)}. ` : ''}
          Click a model to copy its ID.
        </p>
        <CopyButton
          text={matches.map((m) => m.id).join('\n')}
          label="Copy the listed model IDs"
          disabled={matches.length === 0}
          className="ml-auto h-7 px-2 text-xs"
        >
          Copy all
        </CopyButton>
      </div>
      <div className="flex max-h-72 flex-wrap content-start gap-1.5 overflow-y-auto p-0.5">
        {visible.map(({ id, isDefault }) => (
          <ModelChip key={id} id={id} isDefault={isDefault} />
        ))}
        {matches.length === 0 && <p className="py-1 text-xs text-muted-foreground">No matching models</p>}
        {visible.length < matches.length && (
          <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => setShowAll(true)}>
            Show all {formatInt(matches.length)}
          </Button>
        )}
      </div>
    </div>
  );
}

function ModelChip({ id, isDefault }: { id: string; isDefault: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    try {
      await copyText(id);
      setCopied(true);
    } catch {
      toast.error('The browser blocked copying. Select the text and copy it by hand.');
    }
  };

  return (
    <button
      type="button"
      onClick={() => void copy()}
      aria-label={copied ? `Copied ${id}` : `Copy ${id}`}
      className="group inline-flex max-w-full items-center gap-1.5 rounded-md border bg-card px-1.5 py-0.5 text-left font-mono text-[11px] text-muted-foreground transition-colors outline-none hover:border-input hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      <span className="min-w-0 wrap-anywhere">{id}</span>
      {isDefault && <span className="font-sans font-medium text-foreground">default</span>}
      {copied ? (
        <CheckIcon className="size-3 shrink-0 text-good" />
      ) : (
        <CopyIcon className="size-3 shrink-0 opacity-50 group-hover:opacity-100" />
      )}
    </button>
  );
}
