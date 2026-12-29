import { useState } from 'react';
import type { Account, Provider, ProviderPreset, ProviderPresetDefinition } from '@deeproute/shared';
import { PlusIcon, RefreshCwIcon, RotateCcwIcon, SearchIcon } from 'lucide-react';
import { toast } from 'sonner';
import { AccountDialog } from '@/components/account-dialog';
import { matchesStatus, useRoutingState, type StatusFilter } from '@/components/account-status';
import { AddProviderDialog, PresetCard } from '@/components/add-provider-dialog';
import { ProviderCard } from '@/components/provider-card';
import { ProviderDialog } from '@/components/provider-dialog';
import { useRouterData } from '@/components/router-data';
import { EmptyState, LoadState, PageHeader } from '@/components/shared';
import { SyncModelsDialog } from '@/components/sync-models-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useAction } from '@/hooks/use-action';
import { useHashRoute } from '@/hooks/use-hash-route';
import { describeSync, isSyncing, useModelSync } from '@/hooks/use-model-sync';
import { api } from '@/lib/api';
import { formatInt, plural } from '@/lib/format';
import { BUCKET_LABELS, isSubscriptionProvider, subscriptionBucket } from '@/lib/provider-kinds';

const QUICK_STARTS: ProviderPreset[] = [
  'openrouter',
  'nvidia-nim',
  'google-ai-studio',
  'cloudflare',
  'groq',
  'cerebras',
];

type OpenDialog =
  | { kind: 'catalog' }
  | { kind: 'sync' }
  | { kind: 'provider'; source: { provider: Provider } | { preset: ProviderPresetDefinition } }
  | { kind: 'account'; provider: Provider };

export default function ProvidersPage() {
  const { providers, accounts, presets } = useRouterData();
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [providerId, setProviderId] = useState('all');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');
  const { params } = useHashRoute();
  // Null until toggled, so a #/providers?all=1 link decides.
  const [subsToggle, setShowSubs] = useState<boolean | null>(null);
  const showSubs = subsToggle ?? params.get('all') === '1';
  const [busy, run] = useAction();
  const modelSync = useModelSync();
  const routing = useRoutingState();

  if (!providers.data || !accounts.data) {
    return <LoadState error={providers.error ?? accounts.error} what="API providers" />;
  }

  const subscriptions = providers.data.filter(isSubscriptionProvider);
  const cloud = providers.data.filter((p) => !p.isLocal && (showSubs || !isSubscriptionProvider(p)));
  const cloudIds = new Set(cloud.map((p) => p.id));
  const cloudAccounts = accounts.data.filter((a) => cloudIds.has(a.providerId));
  const term = search.trim().toLowerCase();
  const filtering = term !== '' || status !== 'all';
  const groups = cloud
    .filter((p) => providerId === 'all' || p.id === providerId)
    .map((provider) => {
      const all = cloudAccounts.filter((a) => a.providerId === provider.id);
      const nameHit = provider.name.toLowerCase().includes(term);
      return {
        provider,
        all,
        shown: all.filter((a) => matchesStatus(a, status, routing) && (nameHit || a.label.toLowerCase().includes(term))),
      };
    })
    .filter((g) => !filtering || g.shown.length > 0);

  const close = () => setDialog(null);
  const pickPreset = (preset: ProviderPresetDefinition) => setDialog({ kind: 'provider', source: { preset } });

  const addAccount = (provider: Provider) => {
    // Otherwise a plan picked from the catalog would seem to vanish.
    if (isSubscriptionProvider(provider)) setShowSubs(true);
    setDialog({ kind: 'account', provider });
  };

  const syncOne = async (provider: Provider) => {
    const result = await modelSync.sync(provider);
    // A failure stays on the card, so it doesn't need a toast.
    if (result.phase === 'synced') toast.success(`${provider.name}: synced ${describeSync(result)}`);
  };

  const syncingCount = modelSync.batch.filter((id) => isSyncing(modelSync.states[id])).length;

  return (
    <>
      <PageHeader
        title="API providers"
        description="Add as many accounts per provider as you have, and pin each to its own IP or VPN."
      >
        {cloud.length > 0 && (
          <>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await api.resetAllAccounts();
                  await accounts.refresh();
                }, 'All cooldowns and circuits reset')
              }
            >
              <RotateCcwIcon /> Reset cooldowns
            </Button>
            <Button variant="outline" onClick={() => setDialog({ kind: 'sync' })}>
              <RefreshCwIcon className={syncingCount > 0 ? 'animate-spin' : undefined} />
              {syncingCount > 0 ? `Syncing, ${syncingCount} left` : 'Sync models'}
            </Button>
          </>
        )}
        <Button onClick={() => setDialog({ kind: 'catalog' })}>
          <PlusIcon /> Add provider
        </Button>
      </PageHeader>

      {cloud.length === 0 ? (
        <EmptyState
          title="No API providers yet"
          action={
            <div className="grid w-full gap-4">
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {QUICK_STARTS.map((id) => {
                  const preset = presets.data?.find((p) => p.preset === id);
                  return preset && <PresetCard key={id} preset={preset} onClick={() => pickPreset(preset)} />;
                })}
              </div>
              <Button variant="outline" className="w-fit" onClick={() => setDialog({ kind: 'catalog' })}>
                Browse all presets
              </Button>
            </div>
          }
        >
          Start with a popular one, then add an account with its API key.
        </EmptyState>
      ) : (
        <div className="grid gap-3">
          <Summary
            providers={cloud}
            accounts={cloudAccounts}
            onShowAttention={() => {
              setProviderId('all');
              setSearch('');
              setStatus('attention');
            }}
          />
          <div className="flex flex-wrap gap-2">
            <div className="relative w-full sm:w-64">
              <SearchIcon className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
              <Input
                type="search"
                aria-label="Search accounts"
                placeholder="Search accounts"
                className="pl-9"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <Select value={providerId} onValueChange={setProviderId}>
              <SelectTrigger className="w-full sm:w-56" aria-label="Filter by provider">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All providers</SelectItem>
                {cloud.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={status} onValueChange={(v) => setStatus(v as StatusFilter)}>
              <SelectTrigger className="w-full sm:w-44" aria-label="Filter by status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Any status</SelectItem>
                <SelectItem value="healthy">Ready</SelectItem>
                <SelectItem value="attention">Needs attention</SelectItem>
                <SelectItem value="off">Off</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      )}

      {subscriptions.length > 0 && (
        <SubscriptionsNote
          providers={subscriptions}
          accounts={accounts.data}
          shown={showSubs}
          onToggle={() => {
            setShowSubs(!showSubs);
            setProviderId('all');
          }}
        />
      )}
      {cloud.length > 0 && groups.length === 0 && (
        <EmptyState title="Nothing matches">Try a different search or status.</EmptyState>
      )}
      {groups.map(({ provider, shown, all }) => (
        <ProviderCard
          key={provider.id}
          provider={provider}
          shown={shown}
          all={all}
          syncState={modelSync.states[provider.id]}
          onSync={() => void syncOne(provider)}
          onEdit={() => setDialog({ kind: 'provider', source: { provider } })}
          onAddAccount={() => setDialog({ kind: 'account', provider })}
        />
      ))}

      {dialog?.kind === 'catalog' && (
        <AddProviderDialog onPick={pickPreset} onAddAccount={addAccount} onClose={close} />
      )}
      {dialog?.kind === 'sync' && <SyncModelsDialog modelSync={modelSync} onClose={close} />}
      {dialog?.kind === 'provider' && (
        <ProviderDialog source={dialog.source} onClose={close} onCreated={addAccount} />
      )}
      {dialog?.kind === 'account' && <AccountDialog provider={dialog.provider} onClose={close} />}
    </>
  );
}

/** Says where the Claude, GPT and other plan accounts went. */
function SubscriptionsNote({
  providers,
  accounts,
  shown,
  onToggle,
}: {
  providers: Provider[];
  accounts: Account[];
  shown: boolean;
  onToggle: () => void;
}) {
  const ids = new Set(providers.map((p) => p.id));
  const owned = accounts.filter((a) => ids.has(a.providerId));
  const buckets = new Set(owned.map((a) => subscriptionBucket(a, [])));
  const kinds = Object.entries(BUCKET_LABELS)
    .filter(([key]) => buckets.has(key as keyof typeof BUCKET_LABELS))
    .map(([, label]) => label);
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-card px-4 py-2.5 text-[13px] text-muted-foreground">
      <span className="mr-auto min-w-0">
        {plural(owned.length, 'subscription account')}
        {kinds.length > 0 && ` (${kinds.join(', ')})`} {owned.length === 1 ? 'is' : 'are'} managed separately
        in{' '}
        <a href="#/subscriptions" className="font-medium text-foreground underline underline-offset-2">
          Subscriptions
        </a>
        .
      </span>
      <Button variant="ghost" size="sm" className="-mx-3" aria-pressed={shown} onClick={onToggle}>
        {shown ? 'Hide here' : 'Show here too'}
      </Button>
    </p>
  );
}

function Summary({
  providers,
  accounts,
  onShowAttention,
}: {
  providers: Provider[];
  accounts: Account[];
  onShowAttention: () => void;
}) {
  const routing = useRoutingState();
  const healthy = accounts.filter((a) => matchesStatus(a, 'healthy', routing)).length;
  const attention = accounts.filter((a) => matchesStatus(a, 'attention', routing)).length;
  const models = providers.reduce((sum, p) => sum + p.discoveredModels.length, 0);
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted-foreground tabular-nums">
      <span>{plural(providers.length, 'provider')}</span>
      <span aria-hidden>·</span>
      <span>
        {formatInt(healthy)} of {plural(accounts.length, 'account')} ready
      </span>
      <span aria-hidden>·</span>
      <span>{plural(models, 'synced model')}</span>
      {attention > 0 && (
        <>
          <span aria-hidden>·</span>
          <button
            type="button"
            className="rounded-sm font-medium text-warning underline decoration-dotted underline-offset-4 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
            onClick={onShowAttention}
          >
            {formatInt(attention)} {attention === 1 ? 'needs' : 'need'} attention
          </button>
        </>
      )}
    </p>
  );
}
