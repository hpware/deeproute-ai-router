import { useState } from 'react';
import {
  DEFAULT_RATE_LIMITS,
  type Account,
  type LocalDiscoveryResult,
  type Provider,
  type ProviderPresetDefinition,
} from '@deeproute/shared';
import { CheckIcon, CircleAlertIcon, CircleCheckIcon, CircleDashedIcon, PencilIcon, PlusIcon, SearchIcon, Trash2Icon } from 'lucide-react';
import { AccountDialog } from '@/components/account-dialog';
import { AccountTable } from '@/components/account-table';
import { ProviderDialog } from '@/components/provider-dialog';
import { useRouterData } from '@/components/router-data';
import { ConfirmButton, EmptyState, LoadState, PageHeader } from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { useAction } from '@/hooks/use-action';
import { api } from '@/lib/api';
import { formatAgo, formatMs, plural } from '@/lib/format';
import { cn } from '@/lib/utils';

const CUSTOM_LOCAL: ProviderPresetDefinition = {
  preset: 'custom',
  name: 'Custom local server',
  category: 'local',
  baseUrl: 'http://127.0.0.1:8000/v1',
  defaultModel: 'deepseek-r1',
  modelMap: {},
  defaultHeaders: {},
  isLocal: true,
  dataPolicy: {
    storesData: false,
    trainsOnData: false,
    zeroDataRetention: true,
    notes: '100% local server — zero external data retention or training.',
  },
  notes: 'Any OpenAI-compatible server on this machine or your network.',
};

export default function LocalModelsPage() {
  const { providers, accounts, presets } = useRouterData();
  const [dialog, setDialog] = useState<{ provider: Provider } | { preset: ProviderPresetDefinition } | null>(null);
  const [, run] = useAction();

  if (!providers.data || !accounts.data) {
    return <LoadState error={providers.error ?? accounts.error} what="local models" />;
  }
  const local = providers.data.filter((p) => p.isLocal);
  const engines = [...(presets.data?.filter((p) => p.isLocal) ?? []), CUSTOM_LOCAL];

  // A provider without an account never gets traffic, and local engines need no key,
  // so give each new one a slot that is safe for a single GPU.
  const addSlot = (provider: Provider) =>
    void run(async () => {
      await api.createAccount({
        providerId: provider.id,
        label: provider.name,
        egressProfileId: null,
        customHeaders: {},
        modelOverride: null,
        priority: 100,
        weight: 1,
        enabled: true,
        limits: { ...DEFAULT_RATE_LIMITS, maxConcurrency: 1, timeoutMs: 180_000 },
      });
      await accounts.refresh();
    }, `${provider.name} is ready, one request at a time`);

  return (
    <>
      <PageHeader
        title="Local models"
        description="Models on your own hardware. Routes can use them first, or fall back to them when cloud accounts run out."
      />

      <Card className="p-5">
        <h2 className="text-[15px] font-semibold">Add a local engine</h2>
        <div className="mt-3 flex flex-wrap gap-2">
          {engines.map((preset) => (
            <Button key={preset.preset} variant="outline" size="sm" onClick={() => setDialog({ preset })}>
              <PlusIcon /> {preset.name}
              <span className="font-mono text-xs font-normal text-muted-foreground">
                :{new URL(preset.baseUrl).port}
              </span>
            </Button>
          ))}
        </div>
      </Card>

      {local.length === 0 && (
        <EmptyState title="No local engines yet">Start Ollama, LM Studio, vLLM or llama.cpp, then add it above.</EmptyState>
      )}
      {local.map((provider) => (
        <LocalCard
          key={provider.id}
          provider={provider}
          accounts={accounts.data!.filter((a) => a.providerId === provider.id)}
          onEdit={() => setDialog({ provider })}
        />
      ))}

      {dialog && <ProviderDialog source={dialog} onClose={() => setDialog(null)} onCreated={addSlot} />}
    </>
  );
}

const HEALTH = {
  healthy: { variant: 'good', icon: <CircleCheckIcon />, text: 'Reachable' },
  offline: { variant: 'critical', icon: <CircleAlertIcon />, text: 'Offline' },
  unknown: { variant: 'outline', icon: <CircleDashedIcon />, text: 'Not checked' },
} as const;

function LocalCard({
  provider,
  accounts,
  onEdit,
}: {
  provider: Provider;
  accounts: Account[];
  onEdit: () => void;
}) {
  const { providers, accounts: accountsResource } = useRouterData();
  const [adding, setAdding] = useState(false);
  const [discovery, setDiscovery] = useState<LocalDiscoveryResult | null>(null);
  const [busy, run] = useAction();
  const health = HEALTH[provider.lastHealthStatus];

  const discover = () =>
    run(async () => {
      setDiscovery(await api.discoverModels(provider.id));
      await providers.refresh();
    });

  return (
    <Card>
      <CardHeader>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[15px] font-semibold">{provider.name}</h2>
            <Badge variant={health.variant}>
              {health.icon} {health.text}
              {provider.lastHealthStatus === 'healthy' && ` · ${formatMs(provider.lastLatencyMs)}`}
            </Badge>
            {!provider.enabled && <Badge variant="warning">Off, not routed</Badge>}
          </div>
          <p className="mt-1 text-xs break-all text-muted-foreground">
            <span className="font-mono">{provider.baseUrl}</span> · checked {formatAgo(provider.lastHealthCheckAt)}
          </p>
        </div>
        <div className="flex items-center gap-1">
          <Button size="sm" disabled={busy} onClick={discover}>
            <SearchIcon /> {busy ? 'Looking…' : 'Discover installed models'}
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label={`Edit ${provider.name}`} onClick={onEdit}>
            <PencilIcon />
          </Button>
          <ConfirmButton
            variant="ghost"
            size="icon-sm"
            aria-label={`Delete ${provider.name}`}
            title={`Delete ${provider.name}?`}
            description="Routes stop falling back to it. The models on disk are not touched."
            action="Delete engine"
            onConfirm={() =>
              run(async () => {
                await api.deleteProvider(provider.id);
                await Promise.all([providers.refresh(), accountsResource.refresh()]);
              }, 'Local engine deleted')
            }
          >
            <Trash2Icon />
          </ConfirmButton>
        </div>
      </CardHeader>
      <CardContent className="grid gap-3">
        {discovery && !discovery.reachable && (
          <p className="text-[13px] text-critical">
            Can’t reach {provider.baseUrl}. Check that the server is running.{' '}
            <span className="font-mono text-xs">{discovery.error}</span>
          </p>
        )}
        {provider.discoveredModels.length > 0 ? (
          <div>
            <p className="text-[13px] text-muted-foreground">
              {plural(provider.discoveredModels.length, 'model')} installed. Click one to make it the default.
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {provider.discoveredModels.map((model) => {
                const active = model === provider.defaultModel;
                return (
                  <Badge
                    key={model}
                    asChild
                    variant={active ? 'default' : 'outline'}
                    className={cn(
                      'max-w-full shrink font-mono whitespace-normal wrap-anywhere',
                      !active && 'text-foreground hover:bg-accent'
                    )}
                  >
                    <button
                      type="button"
                      className="text-left"
                      aria-pressed={active}
                      disabled={busy}
                      onClick={() =>
                        !active &&
                        void run(async () => {
                          await api.updateProvider(provider.id, { defaultModel: model });
                          await providers.refresh();
                        }, `Default model is now ${model}`)
                      }
                    >
                      {active && <CheckIcon />}
                      {model}
                    </button>
                  </Badge>
                );
              })}
            </div>
          </div>
        ) : (
          <p className="text-[13px] text-muted-foreground">
            {provider.defaultModel ? (
              <>
                Default model: <span className="font-mono text-foreground">{provider.defaultModel}</span>. Discover to
                see what’s installed.
              </>
            ) : (
              'Passes through the requested model. Discover to see what’s installed.'
            )}
          </p>
        )}
        {provider.discoveredModels.length > 0 &&
          provider.defaultModel &&
          !provider.discoveredModels.includes(provider.defaultModel) && (
            <p className="text-[13px] text-warning">
              The default model, <span className="font-mono">{provider.defaultModel}</span>, isn’t installed.
              Requests that use it will fail.
            </p>
          )}
        {accounts.map((a) => (
          <ConcurrencyGuard key={a.id} account={a} showName={accounts.length > 1} />
        ))}
      </CardContent>
      <div className="border-t">
        {accounts.length > 0 && <AccountTable provider={provider} accounts={accounts} />}
        <div className="flex flex-wrap items-center gap-3 border-t px-5 py-3 first:border-t-0">
          {accounts.length === 0 && (
            <span className="text-[13px] text-warning">No slot yet, so routes can’t use this engine.</span>
          )}
          <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
            <PlusIcon /> Add slot
          </Button>
        </div>
      </div>
      {adding && <AccountDialog provider={provider} onClose={() => setAdding(false)} />}
    </Card>
  );
}

function ConcurrencyGuard({ account, showName }: { account: Account; showName: boolean }) {
  const { accounts } = useRouterData();
  const [busy, run] = useAction();
  const current = account.limits.maxConcurrency;
  const options = [...new Set([1, 2, 4, current])].filter((n) => n > 0).sort((a, b) => a - b);

  const set = (maxConcurrency: number) =>
    run(async () => {
      await api.updateAccount(account.id, { limits: { maxConcurrency } });
      await accounts.refresh();
    }, maxConcurrency ? `Up to ${maxConcurrency} at once` : 'Concurrency limit removed');

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px]">
      <span>Requests on the GPU at once{showName && ` for ${account.label}`}</span>
      <div role="group" aria-label={`Requests at once for ${account.label}`} className="flex rounded-md border p-0.5">
        {[...options, 0].map((n) => (
          <button
            key={n}
            type="button"
            disabled={busy}
            aria-pressed={n === current}
            onClick={() => n !== current && void set(n)}
            className={cn(
              'h-7 min-w-8 rounded-[5px] px-2 tabular-nums outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
              n === current ? 'bg-secondary font-medium' : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {n || 'No limit'}
          </button>
        ))}
      </div>
      <span className="text-muted-foreground">
        {current === 0
          ? 'A burst can exhaust GPU memory. 1 or 2 is safer.'
          : 'Extra requests go to the next account in the route.'}
      </span>
    </div>
  );
}
