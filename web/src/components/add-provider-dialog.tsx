import { useState } from 'react';
import type { Provider, ProviderPresetDefinition } from '@deeproute/shared';
import { GiftIcon, LayersIcon, PlusIcon, SearchIcon, ShieldAlertIcon, ShieldCheckIcon } from 'lucide-react';
import { useRouterData } from '@/components/router-data';
import { EmptyState, LoadState } from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { plural } from '@/lib/format';
import { isSubscriptionProvider } from '@/lib/provider-kinds';
import { presetLimitsSummary } from '@/lib/tiers';
import { cn } from '@/lib/utils';

type Tab = 'all' | 'free' | 'subscriptions' | 'paid';

const TABS: Array<{ id: Tab; label: string; short?: string }> = [
  { id: 'all', label: 'All' },
  { id: 'free', label: 'Free tiers' },
  { id: 'subscriptions', label: 'Subscriptions & gateways', short: 'Subscriptions' },
  { id: 'paid', label: 'Paid cloud' },
];

function tabOf(preset: ProviderPresetDefinition): Tab {
  // Synthetic is sold as a subscription but is a single API, so it stays on the API providers page.
  if (isSubscriptionProvider(preset) || preset.preset === 'synthetic') return 'subscriptions';
  return preset.category === 'deepseek-free' ? 'free' : 'paid';
}

function matches(preset: ProviderPresetDefinition, query: string): boolean {
  const text = [
    preset.name,
    preset.preset,
    preset.baseUrl,
    preset.notes,
    ...(preset.tierPresets ?? []).flatMap((t) => [t.label, t.summary]),
  ]
    .join('\n')
    .toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}

/** Searchable catalog of cloud presets. Picking one hands over to ProviderDialog. */
export function AddProviderDialog({
  onPick,
  onAddAccount,
  onClose,
}: {
  onPick: (preset: ProviderPresetDefinition) => void;
  /** Offered on presets that are already set up. */
  onAddAccount: (provider: Provider) => void;
  onClose: () => void;
}) {
  const { presets, providers } = useRouterData();
  const [tab, setTab] = useState<Tab>('all');
  const [search, setSearch] = useState('');

  const custom = presets.data?.find((p) => p.preset === 'custom');
  const found = presets.data?.filter((p) => !p.isLocal && p !== custom && matches(p, search.trim())) ?? [];
  const shown = found.filter((p) => tab === 'all' || tabOf(p) === tab);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      {/* Fixed height, so filtering doesn't make the dialog jump. */}
      <DialogContent className="h-[90dvh] max-w-3xl sm:h-[min(90dvh,46rem)]">
        <DialogHeader>
          <DialogTitle>Add a provider</DialogTitle>
          <DialogDescription>Pick one to review its settings. Nothing is added until you save.</DialogDescription>
        </DialogHeader>
        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)} className="flex min-h-0 flex-1 flex-col">
          <div className="grid shrink-0 gap-3 border-b px-5 py-3">
            <div className="relative">
              <SearchIcon className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
              <Input
                type="search"
                autoFocus
                aria-label="Search providers"
                placeholder="Search by name, URL or plan"
                className="pl-9"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <TabsList className="max-w-full">
              {TABS.map(({ id, label, short }) => (
                <TabsTrigger key={id} value={id} className="px-2 sm:px-3">
                  <span className={cn(short && 'hidden sm:inline')}>{label}</span>
                  {short && <span className="sm:hidden">{short}</span>}
                  <span className="hidden text-xs font-normal text-muted-foreground tabular-nums sm:inline">
                    {id === 'all' ? found.length : found.filter((p) => tabOf(p) === id).length}
                  </span>
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          <DialogBody>
            <TabsContent value={tab} tabIndex={-1}>
              {tab === 'subscriptions' && (
                <p className="mb-3 text-[13px] text-pretty text-muted-foreground">
                  Claude, GPT, OpenCode Go and other plan accounts are managed on{' '}
                  <a
                    href="#/subscriptions"
                    className="text-foreground underline underline-offset-2"
                    onClick={onClose}
                  >
                    Subscriptions
                  </a>
                  . Adding accounts there sets up the provider for you.
                </p>
              )}
              {!presets.data ? (
                <LoadState error={presets.error} what="presets" />
              ) : shown.length > 0 ? (
                <div className="grid gap-2 sm:grid-cols-2">
                  {shown.map((preset) => {
                    const added = providers.data?.find((p) => p.preset === preset.preset);
                    return (
                      <PresetCard
                        key={preset.preset}
                        preset={preset}
                        onClick={() => onPick(preset)}
                        onAddAccount={added && (() => onAddAccount(added))}
                      />
                    );
                  })}
                </div>
              ) : (
                <EmptyState
                  title="No matching providers"
                  action={
                    found.length > 0 && (
                      <Button variant="outline" size="sm" onClick={() => setTab('all')}>
                        Show {plural(found.length, 'match', 'matches')} in All
                      </Button>
                    )
                  }
                >
                  Any OpenAI-compatible API works through the custom option below.
                </EmptyState>
              )}
            </TabsContent>
          </DialogBody>
        </Tabs>
        {custom && (
          <DialogFooter className="justify-between">
            <p className="text-[13px] text-muted-foreground">Not listed? Use any compatible base URL.</p>
            <Button variant="outline" onClick={() => onPick(custom)}>
              <PlusIcon /> Custom OpenAI-compatible
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function PresetCard({
  preset,
  onClick,
  onAddAccount,
}: {
  preset: ProviderPresetDefinition;
  onClick: () => void;
  /** Set when the preset is already added. */
  onAddAccount?: () => void;
}) {
  const tiers = preset.tierPresets?.length ?? 0;
  const { trainsOnData, zeroDataRetention } = preset.dataPolicy;
  const card = (
    <button
      type="button"
      title={preset.notes}
      onClick={onClick}
      className={cn(
        'flex min-w-0 flex-col gap-1.5 bg-card p-3 text-left transition-colors outline-none hover:bg-accent/50 focus-visible:ring-[3px] focus-visible:ring-ring/50',
        onAddAccount ? 'flex-1 rounded-t-lg' : 'rounded-lg border hover:border-input'
      )}
    >
      <span className="flex min-h-6 w-full items-center justify-between gap-2">
        <span className="min-w-0 truncate text-sm font-medium">{preset.name}</span>
        {onAddAccount && <Badge variant="secondary">Added</Badge>}
      </span>
      <span className="w-full truncate text-xs text-muted-foreground tabular-nums">
        {presetLimitsSummary(preset) || preset.tierPresets?.[0]?.summary || preset.notes}
      </span>
      <span className="flex flex-wrap gap-1">
        {preset.category === 'deepseek-free' && (
          <Badge variant="outline">
            <GiftIcon /> Free tier
          </Badge>
        )}
        {trainsOnData ? (
          <Badge variant="outline">
            <ShieldAlertIcon className="text-critical" /> Trains on data
          </Badge>
        ) : (
          zeroDataRetention && (
            <Badge variant="outline">
              <ShieldCheckIcon className="text-good" /> ZDR
            </Badge>
          )
        )}
        {tiers > 1 && (
          <Badge variant="outline">
            <LayersIcon /> {tiers} tiers
          </Badge>
        )}
      </span>
    </button>
  );
  if (!onAddAccount) return card;
  return (
    <div className="flex min-w-0 flex-col rounded-lg border bg-card">
      {card}
      <div className="flex flex-wrap gap-1 border-t p-1.5">
        <Button
          variant="secondary"
          size="sm"
          className="h-7 px-2 text-xs"
          aria-label={`Add account to ${preset.name}`}
          onClick={onAddAccount}
        >
          <PlusIcon /> Add account
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs"
          aria-label={`Add another ${preset.name} provider`}
          onClick={onClick}
        >
          Add another provider
        </Button>
      </div>
    </div>
  );
}
