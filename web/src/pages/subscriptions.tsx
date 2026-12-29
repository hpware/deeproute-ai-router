import { useState, type ReactNode } from 'react';
import type { Account, ProviderPreset, SubscriptionFamily, SubscriptionGroup } from '@deeproute/shared';
import {
  ClockIcon,
  KeyRoundIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  UploadIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { AccountDialog } from '@/components/account-dialog';
import { AccountStatusBadge } from '@/components/account-status';
import { OpenCodeQuotaPill } from '@/components/opencode-quota';
import { ProviderDialog } from '@/components/provider-dialog';
import { useRouterData } from '@/components/router-data';
import { ConfirmButton, EmptyState, LoadState, PageHeader } from '@/components/shared';
import { PlanSection, type SubscriptionDialog } from '@/components/subscription-accounts';
import {
  BulkKeysImportDialog,
  CliProxyImportDialog,
  SubscriptionGroupDialog,
} from '@/components/subscription-dialogs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAction } from '@/hooks/use-action';
import { useHashRoute } from '@/hooks/use-hash-route';
import { api, type SubImportFamily } from '@/lib/api';
import { formatCompact, formatDuration, plural } from '@/lib/format';
import {
  BUCKET_LABELS,
  FAMILY_META,
  PRESET_FAMILY,
  subscriptionBucket,
  type SubscriptionBucket,
} from '@/lib/provider-kinds';
import { GROUP_STRATEGIES } from '@/lib/routing';

type Tab = SubscriptionBucket | 'groups';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'claude', label: BUCKET_LABELS.claude },
  { id: 'gpt', label: BUCKET_LABELS.gpt },
  { id: 'opencode-go', label: BUCKET_LABELS['opencode-go'] },
  { id: 'other', label: BUCKET_LABELS.other },
  { id: 'groups', label: 'Routing groups' },
];

export default function SubscriptionsPage() {
  const { subscriptionGroups, accounts, providers, presets } = useRouterData();
  const { params } = useHashRoute();
  const [dialog, setDialog] = useState<SubscriptionDialog | null>(null);
  const [checking, runCheck] = useAction();

  if (!accounts.data || !providers.data) {
    return <LoadState error={accounts.error ?? providers.error} what="subscriptions" />;
  }

  const tab = TABS.find((t) => t.id === params.get('tab'))?.id ?? 'claude';
  const groups = subscriptionGroups.data ?? [];
  const allAccounts = accounts.data;
  const allProviders = providers.data;
  const inBucket = (bucket: SubscriptionBucket) =>
    allAccounts.filter((a) => subscriptionBucket(a, groups) === bucket);
  const providersOf = (preset: ProviderPreset) => allProviders.filter((p) => p.preset === preset);
  const close = () => setDialog(null);

  /** Opens the account form. A plan's first account brings its provider along when saved. */
  const addAccount = (preset: ProviderPreset) => {
    const provider = providersOf(preset)[0];
    if (provider) return setDialog({ kind: 'account', provider });
    const template = presets.data?.find((p) => p.preset === preset);
    if (template) setDialog({ kind: 'first-account', preset: template });
  };

  const refreshUsage = () =>
    void runCheck(async () => {
      const { refreshed, results } = await api.refreshAllUsage();
      await accounts.refresh();
      const failed = results.filter((r) => r.quota.error).length;
      const exhausted = results.filter((r) => r.quota.exhausted).length;
      const summary = [
        `Checked ${plural(refreshed, 'account')}`,
        exhausted > 0 && `${exhausted} out of quota`,
        failed > 0 && `${failed} failed`,
      ]
        .filter(Boolean)
        .join(', ');
      if (failed > 0) toast.warning(summary);
      else toast.success(summary);
    });

  const addButton = (preset: ProviderPreset, label: string, primary = false) => (
    <Button
      size={primary ? 'default' : 'sm'}
      variant={primary ? 'default' : 'outline'}
      // A plan's first account needs its preset, which retries by itself if it failed to load.
      disabled={!presets.data && providersOf(preset).length === 0}
      onClick={() => addAccount(preset)}
    >
      <PlusIcon /> {label}
    </Button>
  );
  const bulkButton = (family: SubImportFamily, small = false) => (
    <Button
      size={small ? 'sm' : 'default'}
      variant="outline"
      aria-label={`Bulk add ${FAMILY_META[family].badge} keys`}
      onClick={() => setDialog({ kind: 'bulk', family })}
    >
      <KeyRoundIcon /> Bulk add keys
    </Button>
  );
  const importButton = (hint: 'claude' | 'gpt') => (
    <Button variant="outline" onClick={() => setDialog({ kind: 'import', hint })}>
      <UploadIcon /> Import CLIProxyAPI JSON
    </Button>
  );

  const otherPlan = (
    preset: ProviderPreset,
    plan: { title: string; description: ReactNode; empty: string; family: SubscriptionFamily | null },
    actions: ReactNode
  ) => (
    <PlanSection
      {...plan}
      accounts={inBucket('other').filter((a) => a.providerPreset === preset)}
      // The Cloudflare provider itself is managed under API providers.
      providers={preset === 'cloudflare' ? [] : providersOf(preset)}
      actions={actions}
      onOpen={setDialog}
    />
  );

  return (
    <>
      <PageHeader
        title="Subscriptions"
        description="Your Claude, GPT and other plan accounts, each kept separate. Routing groups pool them behind a Virtual API."
      />

      {!presets.data && presets.error && (
        <LoadState error={presets.error} what="plan presets" onRetry={presets.refresh} />
      )}

      <Tabs
        value={tab}
        // replace, so switching tabs doesn't fill the back button.
        onValueChange={(next) => window.location.replace(`#/subscriptions?tab=${next}`)}
        className="grid grid-cols-1 gap-5"
      >
        <TabsList className="h-auto max-w-full flex-wrap">
          {TABS.map(({ id, label }) => (
            <TabsTrigger key={id} value={id} className="h-[30px] px-2.5 sm:px-3">
              {label}
              <span className="text-xs font-normal text-muted-foreground tabular-nums">
                {id === 'groups' ? groups.length : inBucket(id).length}
              </span>
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value="claude">
          <PlanSection
            family="claude"
            description="Claude Pro, Max and Anthropic API accounts. Store as many as you have, and pin each to its own IP."
            accounts={inBucket('claude')}
            providers={providersOf('anthropic')}
            empty="No Claude accounts yet. Add one with an API key or subscription token, or import claude-*.json files from CLIProxyAPI."
            actions={
              <>
                {importButton('claude')}
                {bulkButton('claude')}
                {addButton('anthropic', 'Add Claude account', true)}
              </>
            }
            onOpen={setDialog}
          />
        </TabsContent>

        <TabsContent value="gpt">
          <PlanSection
            family="gpt"
            description="ChatGPT Plus, Pro, Codex and OpenAI API accounts. Store as many as you have, and pin each to its own IP."
            accounts={inBucket('gpt')}
            providers={providersOf('openai')}
            empty="No GPT accounts yet. Add one with an API key or subscription token, or import codex-*.json files from CLIProxyAPI."
            actions={
              <>
                {importButton('gpt')}
                {bulkButton('gpt')}
                {addButton('openai', 'Add GPT / Codex account', true)}
              </>
            }
            onOpen={setDialog}
          />
        </TabsContent>

        <TabsContent value="opencode-go">
          <PlanSection
            family="opencode-go"
            description="The router reads this usage too. It skips an account whose window is used up until that window resets, and Least loaded picks the account with the most left."
            accounts={inBucket('opencode-go')}
            providers={providersOf('opencode-go')}
            empty="No OpenCode Go accounts yet. Add one with its API key to see its 5-hour, weekly and monthly usage here."
            actions={
              <>
                {inBucket('opencode-go').length > 0 && (
                  <Button variant="outline" disabled={checking} onClick={refreshUsage}>
                    <RefreshCwIcon className={checking ? 'animate-spin' : undefined} />{' '}
                    {checking ? 'Checking…' : 'Refresh usage'}
                  </Button>
                )}
                {bulkButton('opencode-go')}
                {addButton('opencode-go', 'Add OpenCode Go account', true)}
              </>
            }
            onOpen={setDialog}
          />
        </TabsContent>

        <TabsContent value="other" className="grid grid-cols-1 gap-8">
          {otherPlan(
            'opendesign-go',
            {
              title: 'OpenDesign Go',
              family: 'opendesign-go',
              description: 'Flat-rate gateway for OpenAI and Anthropic requests.',
              empty: 'No OpenDesign Go accounts yet.',
            },
            <>
              {bulkButton('opendesign-go', true)}
              {addButton('opendesign-go', 'Add account')}
            </>
          )}
          {otherPlan(
            'vercel-token-pass',
            {
              title: 'Vercel Token Pass',
              family: 'vercel-token-pass',
              description: 'Vercel AI Gateway passes with zero data retention.',
              empty: 'No Vercel Token Pass accounts yet.',
            },
            <>
              {bulkButton('vercel-token-pass', true)}
              {addButton('vercel-token-pass', 'Add account')}
            </>
          )}
          <div className="grid grid-cols-1 gap-3">
            {otherPlan(
              'cloudflare',
              {
                title: 'Cloudflare Free Pool',
                family: 'cloudflare',
                description: (
                  <>
                    Workers AI accounts with 10,000 free Neurons a day each. The provider itself is under{' '}
                    <a href="#/providers" className="text-foreground underline underline-offset-2">
                      API providers
                    </a>
                    .
                  </>
                ),
                empty: 'No accounts in a Cloudflare Free pool yet.',
              },
              <>
                {bulkButton('cloudflare', true)}
                {addButton('cloudflare', 'Add account')}
              </>
            )}
            <UnpooledCloudflare onOpen={setDialog} />
          </div>
          {otherPlan(
            'cliproxyapi',
            {
              title: 'CLIProxyAPI nodes',
              family: null,
              description: 'Running CLIProxyAPI servers that hold their own subscription logins.',
              empty: 'No CLIProxyAPI node accounts yet. Add a node with its URL, then its API key.',
            },
            <Button
              variant="outline"
              size="sm"
              disabled={!presets.data}
              onClick={() => setDialog({ kind: 'node' })}
            >
              <PlusIcon /> Add node
            </Button>
          )}
        </TabsContent>

        <TabsContent value="groups" className="grid grid-cols-1 gap-4">
          <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
            <p className="max-w-[80ch] flex-1 basis-72 text-[13px] text-pretty text-muted-foreground">
              A group sends matching models to its accounts in order, keeps a session on one account, and moves
              on when an account hits its limit. Attach groups to a Virtual API to use them.
            </p>
            <Button onClick={() => setDialog({ kind: 'new-group', family: 'claude' })}>
              <PlusIcon /> New group
            </Button>
          </div>
          {!subscriptionGroups.data ? (
            <LoadState error={subscriptionGroups.error} what="routing groups" />
          ) : groups.length === 0 ? (
            <EmptyState
              title="No routing groups yet"
              action={
                <div className="flex flex-wrap gap-2">
                  {(['claude', 'gpt', 'opencode-go'] as const).map((family) => (
                    <Button
                      key={family}
                      variant="outline"
                      onClick={() =>
                        setDialog({
                          kind: 'new-group',
                          family,
                          accountIds: inBucket(family).map((a) => a.id),
                        })
                      }
                    >
                      <PlusIcon /> {FAMILY_META[family].label}
                    </Button>
                  ))}
                </div>
              }
            >
              Start from one of these. It picks up the accounts you already have for that plan.
            </EmptyState>
          ) : (
            groups.map((group) => (
              <SubscriptionGroupCard
                key={group.id}
                group={group}
                onEdit={() => setDialog({ kind: 'group', group })}
              />
            ))
          )}
        </TabsContent>
      </Tabs>

      {dialog?.kind === 'account' && (
        <AccountDialog
          provider={dialog.provider}
          account={dialog.account}
          joinFamily={PRESET_FAMILY[dialog.provider.preset]}
          onClose={close}
        />
      )}
      {dialog?.kind === 'first-account' && (
        <AccountDialog
          pendingPreset={dialog.preset}
          joinFamily={PRESET_FAMILY[dialog.preset.preset]}
          onClose={close}
        />
      )}
      {dialog?.kind === 'provider' && <ProviderDialog source={{ provider: dialog.provider }} onClose={close} />}
      {dialog?.kind === 'node' && <NodeDialog onOpen={setDialog} onClose={close} />}
      {dialog?.kind === 'group' && <SubscriptionGroupDialog group={dialog.group} onClose={close} />}
      {dialog?.kind === 'new-group' && (
        <SubscriptionGroupDialog
          initialFamily={dialog.family}
          initialAccountIds={dialog.accountIds}
          onClose={close}
        />
      )}
      {dialog?.kind === 'import' && <CliProxyImportDialog hint={dialog.hint} onClose={close} />}
      {dialog?.kind === 'bulk' && <BulkKeysImportDialog initialFamily={dialog.family} onClose={close} />}
    </>
  );
}

/** Every CLIProxyAPI node has its own URL, so it starts from the provider form. */
function NodeDialog({
  onOpen,
  onClose,
}: {
  onOpen: (dialog: SubscriptionDialog) => void;
  onClose: () => void;
}) {
  const { presets } = useRouterData();
  const preset = presets.data?.find((p) => p.preset === 'cliproxyapi');
  if (!preset) return null;
  return (
    <ProviderDialog
      source={{ preset }}
      onClose={onClose}
      onCreated={(provider) => onOpen({ kind: 'account', provider })}
    />
  );
}

/** Cloudflare accounts are API-provider accounts until they join a pool, so offer that here. */
function UnpooledCloudflare({ onOpen }: { onOpen: (dialog: SubscriptionDialog) => void }) {
  const { accounts, subscriptionGroups } = useRouterData();
  const [busy, run] = useAction();
  const groups = subscriptionGroups.data;
  if (!groups) return null;
  const loose =
    accounts.data?.filter((a) => a.providerPreset === 'cloudflare' && !subscriptionBucket(a, groups)) ?? [];
  if (loose.length === 0) return null;

  const pool = groups.find((g) => g.family === 'cloudflare');
  const accountIds = loose.map((a) => a.id);
  const add = () => {
    if (!pool) return onOpen({ kind: 'new-group', family: 'cloudflare', accountIds });
    void run(async () => {
      try {
        // One at a time, so they join in the order shown.
        for (const id of accountIds) await api.addSubscriptionGroupMember(pool.id, id);
      } finally {
        await subscriptionGroups.refresh();
      }
    }, `Added ${plural(loose.length, 'account')} to ${pool.name}`);
  };
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px] text-muted-foreground">
      <span>
        {plural(loose.length, 'Cloudflare account')} {loose.length === 1 ? 'isn’t' : 'aren’t'} in a pool:{' '}
        {loose.map((a) => a.label).join(', ')}
      </span>
      <Button variant="outline" size="sm" disabled={busy} onClick={add}>
        <PlusIcon /> {pool ? `Add to ${pool.name}` : 'Create Cloudflare Free Pool'}
      </Button>
    </div>
  );
}

function SubscriptionGroupCard({
  group,
  onEdit,
}: {
  group: SubscriptionGroup;
  onEdit: () => void;
}) {
  const { subscriptionGroups, accounts, egress, virtualApis } = useRouterData();
  const [busy, run] = useAction();

  const mutate = (fn: () => Promise<unknown>, message: string) =>
    run(async () => {
      await fn();
      await Promise.all([subscriptionGroups.refresh(), virtualApis.refresh()]);
    }, message);

  const accountMap = new Map((accounts.data ?? []).map((a) => [a.id, a]));
  const egressMap = new Map((egress.data ?? []).map((e) => [e.id, e]));
  const members = group.accountIds
    .map((id) => accountMap.get(id))
    .filter((a): a is Account => Boolean(a));
  const attachedRoutes = (virtualApis.data ?? []).filter((v) => v.groupIds?.includes(group.id));
  const familyMeta = FAMILY_META[group.family] ?? FAMILY_META.mixed;

  return (
    <Card>
      <CardContent className="grid gap-4 pt-5">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="min-w-0 text-[15px] font-semibold wrap-anywhere">{group.name}</h2>
              <Badge variant="outline">{familyMeta.badge}</Badge>
              <Badge>{GROUP_STRATEGIES[group.strategy]?.label ?? group.strategy}</Badge>
              {group.sessionAffinity && (
                <Badge variant="outline">
                  <ClockIcon />
                  Sticky {formatDuration(group.sessionAffinityTtlSec)}
                </Badge>
              )}
              <Badge variant="outline">429 cooldown {group.cooldownSec}s</Badge>
              {!group.enabled && <Badge variant="warning">Paused</Badge>}
            </div>
            {group.description && (
              <p className="mt-1 max-w-[75ch] text-[13px] text-pretty text-muted-foreground">
                {group.description}
              </p>
            )}
          </div>
          <Switch
            aria-label={`${group.name} enabled`}
            checked={group.enabled}
            disabled={busy}
            onCheckedChange={(enabled) =>
              mutate(
                () => api.updateSubscriptionGroup(group.id, { enabled }),
                `${group.name} ${enabled ? 'enabled' : 'paused'}`
              )
            }
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="mr-1 text-muted-foreground">Model match:</span>
          {group.modelPatterns.length > 0 ? (
            group.modelPatterns.map((pat) => (
              <code
                key={pat}
                className="rounded border bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] wrap-anywhere"
              >
                {pat}
              </code>
            ))
          ) : (
            <span className="text-muted-foreground">All models (*)</span>
          )}
        </div>

        {members.length === 0 ? (
          <p className="rounded-lg border border-dashed px-4 py-3 text-[13px] text-muted-foreground">
            No accounts in this group yet. Edit it to add some.
          </p>
        ) : (
          <ol className="grid gap-2">
            {members.map((acc, idx) => {
              const pinnedEgress = acc.egressProfileId ? egressMap.get(acc.egressProfileId) : null;

              return (
                <li
                  key={acc.id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border bg-muted/20 px-3 py-2 text-sm"
                >
                  <span className="w-5 shrink-0 text-center font-mono text-xs text-muted-foreground">
                    #{idx + 1}
                  </span>
                  <div className="min-w-0 flex-1 basis-52">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="min-w-0 font-medium wrap-anywhere">{acc.label}</span>
                      <span className="text-xs text-muted-foreground">{acc.providerName}</span>
                      {acc.authType === 'oauth-sub' && <Badge variant="outline">OAuth Sub</Badge>}
                      {acc.accountEmail && !acc.label.includes(acc.accountEmail) && (
                        <span className="min-w-0 font-mono text-xs wrap-anywhere text-muted-foreground">
                          {acc.accountEmail}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                    {acc.runtime.upstreamQuota && (
                      <OpenCodeQuotaPill quota={acc.runtime.upstreamQuota} />
                    )}
                    {pinnedEgress && (
                      <span className="font-mono">
                        {pinnedEgress.name}
                        {pinnedEgress.lastObservedIp ? ` (${pinnedEgress.lastObservedIp})` : ''}
                      </span>
                    )}
                    <span>{formatCompact(acc.runtime.tpdUsed)} tok today</span>
                    <AccountStatusBadge account={acc} />
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </CardContent>

      <CardFooter>
        <span className="mr-auto text-[13px] text-muted-foreground tabular-nums">
          {plural(members.length, 'subscription')} ·{' '}
          {attachedRoutes.length > 0
            ? `Attached to ${attachedRoutes.map((r) => r.name).join(', ')}`
            : 'Not attached to a Virtual API yet'}
        </span>
        <Button variant="outline" size="sm" onClick={onEdit}>
          <PencilIcon /> Edit
        </Button>
        <ConfirmButton
          variant="ghost"
          size="icon-sm"
          aria-label={`Delete ${group.name}`}
          title={`Delete ${group.name}?`}
          description="Removes this subscription group. Its underlying accounts stay on their own tabs."
          action="Delete group"
          onConfirm={() => mutate(() => api.deleteSubscriptionGroup(group.id), 'Subscription group deleted')}
        >
          <Trash2Icon />
        </ConfirmButton>
      </CardFooter>
    </Card>
  );
}

