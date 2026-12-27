import { useState } from 'react';
import type { Account, OffPeakSchedule, Provider, ProviderPresetDefinition } from '@deeproute/shared';
import { ClockIcon, LockIcon, PencilIcon, PlusIcon, RefreshCwIcon, RotateCcwIcon, SearchIcon, ShieldAlertIcon, ShieldCheckIcon, Trash2Icon } from 'lucide-react';
import { toast } from 'sonner';
import { AccountDialog } from '@/components/account-dialog';
import { accountHealth } from '@/components/account-status';
import { AccountTable } from '@/components/account-table';
import { CATEGORY_LABELS, ProviderDialog } from '@/components/provider-dialog';
import { useRouterData } from '@/components/router-data';
import { ConfirmButton, EmptyState, LoadState, PageHeader } from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Hint } from '@/components/ui/tooltip';
import { useAction } from '@/hooks/use-action';
import { api } from '@/lib/api';
import { formatCompact, plural } from '@/lib/format';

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

type StatusFilter = 'all' | 'healthy' | 'attention' | 'off';

function matchesStatus(account: Account, filter: StatusFilter): boolean {
  if (filter === 'all') return true;
  const health = accountHealth(account);
  if (filter === 'off') return health === 'disabled';
  if (filter === 'healthy') return health === 'healthy';
  return health !== 'healthy' && health !== 'disabled';
}

export default function ProvidersPage() {
  const { providers, accounts, presets } = useRouterData();
  const [dialog, setDialog] = useState<{ provider: Provider } | { preset: ProviderPresetDefinition } | null>(null);
  const [addingTo, setAddingTo] = useState<Provider | null>(null);
  const [providerId, setProviderId] = useState('all');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');
  const [busy, run] = useAction();

  if (!providers.data || !accounts.data) {
    return <LoadState error={providers.error ?? accounts.error} what="providers and accounts" />;
  }

  const cloud = providers.data.filter((p) => !p.isLocal);
  const term = search.trim().toLowerCase();
  const filtering = term !== '' || status !== 'all';
  const groups = cloud
    .filter((p) => providerId === 'all' || p.id === providerId)
    .map((provider) => {
      const all = accounts.data!.filter((a) => a.providerId === provider.id);
      const nameHit = provider.name.toLowerCase().includes(term);
      return {
        provider,
        total: all.length,
        shown: all.filter(
          (a) => matchesStatus(a, status) && (nameHit || a.label.toLowerCase().includes(term))
        ),
      };
    })
    .filter((g) => !filtering || g.shown.length > 0);

  return (
    <>
      <PageHeader
        title="Providers & accounts"
        description="Add as many accounts per provider as you have, and pin each to its own IP or VPN."
      >
        <Button
          variant="outline"
          disabled={busy}
          onClick={() =>
            run(async () => {
              const { results } = await api.refreshAllModels();
              await providers.refresh();
              const failed = results.filter((r) => !r.reachable);
              if (results.length === 0) {
                toast.info('No enabled providers to refresh');
              } else if (failed.length === results.length) {
                toast.error(
                  `Couldn’t reach any of the ${plural(results.length, 'provider')}`
                );
              } else if (failed.length > 0) {
                toast.warning(
                  `Fetched ${results.length - failed.length} of ${results.length} providers (${failed.length} failed)`
                );
              } else {
                toast.success(`Fetched models from ${plural(results.length, 'provider')}`);
              }
            })
          }
        >
          <RefreshCwIcon /> Fetch all models
        </Button>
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
          <RotateCcwIcon /> Reset all cooldowns
        </Button>
      </PageHeader>

      <Card className="p-5">
        <h2 className="text-[15px] font-semibold">Add a provider</h2>
        <div className="mt-3 flex flex-wrap gap-2">
          {presets.data
            ?.filter((p) => !p.isLocal)
            .map((preset) => (
              <Hint key={preset.preset} content={preset.notes}>
                <Button variant="outline" size="sm" onClick={() => setDialog({ preset })}>
                  <PlusIcon /> {preset.name}
                  {preset.category === 'deepseek-free' && (
                    <span className="text-xs font-normal text-muted-foreground">free</span>
                  )}
                </Button>
              </Hint>
            ))}
        </div>
      </Card>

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
            <SelectItem value="healthy">Healthy</SelectItem>
            <SelectItem value="attention">Needs attention</SelectItem>
            <SelectItem value="off">Off</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {groups.length === 0 && (
        <EmptyState title={filtering ? 'Nothing matches' : 'No cloud providers yet'}>
          {filtering ? 'Try a different search or status.' : 'Pick one above to get started.'}
        </EmptyState>
      )}
      {groups.map(({ provider, shown, total }) => (
        <ProviderCard
          key={provider.id}
          provider={provider}
          shown={shown}
          total={total}
          onEdit={() => setDialog({ provider })}
          onAddAccount={() => setAddingTo(provider)}
        />
      ))}

      {dialog && (
        <ProviderDialog source={dialog} onClose={() => setDialog(null)} onCreated={setAddingTo} />
      )}
      {addingTo && <AccountDialog provider={addingTo} onClose={() => setAddingTo(null)} />}
    </>
  );
}

function ProviderCard({
  provider,
  shown,
  total,
  onEdit,
  onAddAccount,
}: {
  provider: Provider;
  shown: Account[];
  total: number;
  onEdit: () => void;
  onAddAccount: () => void;
}) {
  const { providers, accounts } = useRouterData();
  const [discovering, run] = useAction();
  const [showModels, setShowModels] = useState(false);
  const aliases = Object.keys(provider.modelMap).length;
  const discoveredCount = provider.discoveredModels.length;
  const lockParts: string[] = [];
  if (provider.limits?.rpm) lockParts.push(`${formatCompact(provider.limits.rpm)} RPM`);
  if (provider.limits?.rpd) lockParts.push(`${formatCompact(provider.limits.rpd)} RPD`);
  if (provider.limits?.tpm) lockParts.push(`${formatCompact(provider.limits.tpm)} TPM`);
  if (provider.limits?.tpd) lockParts.push(`${formatCompact(provider.limits.tpd)} TPD`);
  if (provider.limits?.maxConcurrency) lockParts.push(`${provider.limits.maxConcurrency} conc`);
  const offPeakActive = isOffPeakNow(provider.offPeak);

  return (
    <Card>
      <CardHeader>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[15px] font-semibold">{provider.name}</h2>
            <Badge variant="outline">{CATEGORY_LABELS[provider.category]}</Badge>
            {provider.dataPolicy?.trainsOnData ? (
              <Hint content={provider.dataPolicy.notes ?? 'Provider trains models on your data.'}>
                <Badge variant="critical">
                  <ShieldAlertIcon /> Trains on data
                </Badge>
              </Hint>
            ) : provider.dataPolicy?.storesData ? (
              <Hint content={provider.dataPolicy.notes ?? 'Provider stores prompts/responses.'}>
                <Badge variant="warning">
                  <ShieldAlertIcon /> Stores data
                </Badge>
              </Hint>
            ) : provider.dataPolicy?.zeroDataRetention ? (
              <Hint content={provider.dataPolicy.notes ?? 'Zero data retention.'}>
                <Badge variant="good">
                  <ShieldCheckIcon /> Zero retention
                </Badge>
              </Hint>
            ) : null}
            {lockParts.length > 0 && (
              <Badge variant="secondary">
                <LockIcon /> {lockParts.join(' · ')}
              </Badge>
            )}
            {provider.offPeak?.enabled && (
              <Badge variant={offPeakActive ? 'good' : provider.offPeak.mode === 'off-peak-only' ? 'warning' : 'outline'}>
                <ClockIcon />{' '}
                {offPeakActive
                  ? `Off-peak active (${provider.offPeak.startUtc}–${provider.offPeak.endUtc} UTC)`
                  : provider.offPeak.mode === 'off-peak-only'
                    ? `Locked until ${provider.offPeak.startUtc} UTC`
                    : `Off-peak ${provider.offPeak.startUtc}–${provider.offPeak.endUtc} UTC`}
              </Badge>
            )}
            {!provider.enabled && <Badge variant="warning">Off, not routed</Badge>}
          </div>
          <p className="mt-1 text-xs break-all text-muted-foreground">
            <span className="font-mono">{provider.baseUrl}</span> ·{' '}
            {provider.defaultModel ? (
              <>
                default <span className="font-mono">{provider.defaultModel}</span>
              </>
            ) : (
              'pass-through model'
            )}{' '}
            · {plural(aliases, 'model alias', 'model aliases')}
            {discoveredCount > 0 && (
              <>
                {' '}·{' '}
                <button
                  type="button"
                  className="underline decoration-dotted underline-offset-2 hover:text-foreground"
                  onClick={() => setShowModels((v) => !v)}
                >
                  {plural(discoveredCount, 'fetched model', 'fetched models')}
                </button>
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button
            variant="outline"
            size="sm"
            disabled={discovering}
            onClick={() =>
              run(async () => {
                const res = await api.discoverModels(provider.id);
                await providers.refresh();
                if (!res.reachable) {
                  throw new Error(res.error || 'Could not fetch models from provider');
                }
                setShowModels(true);
              }, `Fetched models for ${provider.name}`)
            }
          >
            <RefreshCwIcon /> Fetch models
          </Button>
          <Button variant="secondary" size="sm" onClick={onAddAccount}>
            <PlusIcon /> Add account
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label={`Edit ${provider.name}`} onClick={onEdit}>
            <PencilIcon />
          </Button>
          <ConfirmButton
            variant="ghost"
            size="icon-sm"
            aria-label={`Delete ${provider.name}`}
            title={`Delete ${provider.name}?`}
            description={
              total > 0
                ? `This also deletes its ${plural(total, 'account')} and their API keys.`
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
      </CardHeader>
      {showModels && discoveredCount > 0 && (
        <div className="border-t bg-muted/30 px-5 py-3">
          <div className="flex flex-wrap gap-1.5">
            {provider.discoveredModels.slice(0, 60).map((m) => (
              <Badge
                key={m}
                variant="outline"
                className="max-w-full shrink font-mono text-[11px] whitespace-normal wrap-anywhere"
              >
                {m}
              </Badge>
            ))}
            {discoveredCount > 60 && (
              <span className="text-xs text-muted-foreground">+{discoveredCount - 60} more</span>
            )}
          </div>
        </div>
      )}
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
