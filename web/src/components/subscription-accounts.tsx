import type { ReactNode } from 'react';
import type {
  Account,
  Provider,
  ProviderPresetDefinition,
  SubscriptionFamily,
  SubscriptionGroup,
} from '@deeproute/shared';
import { PencilIcon, PlusIcon, RotateCcwIcon, SettingsIcon, Trash2Icon, TriangleAlertIcon } from 'lucide-react';
import { AccountStatusBadge, accountHealth } from '@/components/account-status';
import { OpenCodeQuotaBars, RefreshUsageButton } from '@/components/opencode-quota';
import { useRouterData } from '@/components/router-data';
import { ConfirmButton } from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Hint } from '@/components/ui/tooltip';
import { useAction } from '@/hooks/use-action';
import { useNow } from '@/hooks/use-now';
import { api, type SubImportFamily } from '@/lib/api';
import { formatAgo, formatCompact, formatDuration, plural } from '@/lib/format';
import { FAMILY_META } from '@/lib/provider-kinds';
import { GROUP_STRATEGIES } from '@/lib/routing';
import { cn } from '@/lib/utils';

/** Every dialog the Subscriptions page can open. */
export type SubscriptionDialog =
  | { kind: 'account'; provider: Provider; account?: Account }
  /** The plan has no provider yet. It is created along with this account. */
  | { kind: 'first-account'; preset: ProviderPresetDefinition }
  | { kind: 'provider'; provider: Provider }
  | { kind: 'node' }
  | { kind: 'group'; group: SubscriptionGroup }
  | { kind: 'new-group'; family: SubscriptionFamily; accountIds?: string[] }
  | { kind: 'import'; hint?: 'claude' | 'gpt' }
  | { kind: 'bulk'; family: SubImportFamily };

type OpenDialog = (dialog: SubscriptionDialog) => void;

/** One plan's accounts, plus the groups and upstream provider behind them. */
export function PlanSection({
  title,
  description,
  family,
  accounts,
  providers,
  empty,
  actions,
  onOpen,
}: {
  /** Leave out when the tab already names the plan. */
  title?: string;
  description: ReactNode;
  /** Null when this plan has no group family of its own. */
  family: SubscriptionFamily | null;
  accounts: Account[];
  /** Listed under the accounts with their settings. */
  providers: Provider[];
  empty: string;
  actions: ReactNode;
  onOpen: OpenDialog;
}) {
  const { subscriptionGroups } = useRouterData();
  const familyGroups = subscriptionGroups.data?.filter((g) => g.family === family) ?? [];
  const isOpenCode = family === 'opencode-go';

  return (
    <section className="grid grid-cols-1 gap-3">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-72">
          {title && <h2 className="text-[15px] font-semibold">{title}</h2>}
          <p className="max-w-[80ch] text-[13px] text-pretty text-muted-foreground">{description}</p>
        </div>
        <div className="flex flex-wrap gap-2">{actions}</div>
      </div>

      {family && accounts.length > 0 && subscriptionGroups.data && (
        <GroupStrip
          family={family}
          groups={familyGroups}
          accountIds={accounts.map((a) => a.id)}
          onOpen={onOpen}
        />
      )}

      {accounts.length === 0 ? (
        <p className="rounded-xl border border-dashed border-input px-5 py-4 text-[13px] text-muted-foreground">
          {empty}
        </p>
      ) : isOpenCode ? (
        <ul className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          {accounts.map((account) => (
            <OpenCodeCard
              key={account.id}
              account={account}
              familyGroup={familyGroups[0]}
              onOpen={onOpen}
            />
          ))}
        </ul>
      ) : (
        <Card>
          <ul className="divide-y">
            {accounts.map((account) => (
              <AccountRow
                key={account.id}
                account={account}
                familyGroup={familyGroups[0]}
                showProvider={providers.length > 1}
                onOpen={onOpen}
              />
            ))}
          </ul>
        </Card>
      )}

      {providers.map((provider) => (
        <ProviderLine
          key={provider.id}
          provider={provider}
          onEdit={() => onOpen({ kind: 'provider', provider })}
          onAddAccount={
            // The section's own button always uses the first provider.
            providers.length > 1 || provider.preset === 'cliproxyapi'
              ? () => onOpen({ kind: 'account', provider })
              : undefined
          }
        />
      ))}
    </section>
  );
}

function GroupStrip({
  family,
  groups,
  accountIds,
  onOpen,
}: {
  family: SubscriptionFamily;
  groups: SubscriptionGroup[];
  accountIds: string[];
  onOpen: OpenDialog;
}) {
  const { label } = FAMILY_META[family];
  if (groups.length === 0) {
    return (
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px] text-muted-foreground">
        <span>No {label} group yet. Group these accounts so a Virtual API can route to them together.</span>
        <Button
          variant="outline"
          size="sm"
          onClick={() => onOpen({ kind: 'new-group', family, accountIds })}
        >
          <PlusIcon /> Create {label} group
        </Button>
      </div>
    );
  }
  return (
    <ul className="flex flex-wrap items-center gap-2">
      {groups.map((group) => (
        <li key={group.id} className="max-w-full">
          <Button
            variant="outline"
            size="sm"
            className="h-auto min-h-8 max-w-full py-1 text-left font-normal whitespace-normal"
            aria-label={`Edit group ${group.name}`}
            onClick={() => onOpen({ kind: 'group', group })}
          >
            <span className="min-w-0 wrap-anywhere">
              <span className="font-medium">{group.name}</span>{' '}
              <span className="text-muted-foreground tabular-nums">
                {GROUP_STRATEGIES[group.strategy]?.label ?? group.strategy},{' '}
                {plural(group.accountIds.length, 'account')}
                {!group.enabled && ', paused'}
              </span>
            </span>
            <PencilIcon className="size-3.5 text-muted-foreground" />
          </Button>
        </li>
      ))}
    </ul>
  );
}

function ProviderLine({
  provider,
  onEdit,
  onAddAccount,
}: {
  provider: Provider;
  onEdit: () => void;
  onAddAccount?: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <span className="font-medium">{provider.name}</span>
      {!provider.enabled && <Badge variant="warning">Off, not routed</Badge>}
      <span className="min-w-0 font-mono wrap-anywhere">{provider.baseUrl}</span>
      <span className="tabular-nums">{plural(provider.discoveredModels.length, 'synced model')}</span>
      <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={onEdit}>
        <SettingsIcon className="size-3.5" /> Provider settings
      </Button>
      {onAddAccount && (
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs"
          aria-label={`Add account to ${provider.name}`}
          onClick={onAddAccount}
        >
          <PlusIcon className="size-3.5" /> Add account
        </Button>
      )}
    </div>
  );
}

interface AccountProps {
  account: Account;
  /** Where "Add to group" puts an ungrouped account. */
  familyGroup?: SubscriptionGroup;
  onOpen: OpenDialog;
}

function AccountRow({
  account,
  familyGroup,
  showProvider,
  onOpen,
}: AccountProps & { showProvider: boolean }) {
  const { runtime } = account;
  return (
    <li className="grid grid-cols-2 gap-x-4 gap-y-3 px-5 py-4 text-sm lg:gap-x-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1.2fr)_minmax(0,1fr)_9rem_9.5rem] lg:items-center">
      <div className="col-span-2 grid min-w-0 gap-1 lg:col-span-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 className="min-w-0 font-medium wrap-anywhere">{account.label}</h3>
          <Badge variant="outline">{account.authType === 'oauth-sub' ? 'OAuth Sub' : 'API Key'}</Badge>
          {account.tokenExpiresAt && <TokenExpiry iso={account.tokenExpiresAt} />}
        </div>
        {account.accountEmail && (
          <p className="text-[13px] wrap-anywhere text-muted-foreground">{account.accountEmail}</p>
        )}
        <p className="font-mono text-xs wrap-anywhere text-muted-foreground">
          {account.hasApiKey ? (
            account.apiKeyMasked
          ) : (
            <span className="font-sans text-warning">No key stored</span>
          )}
        </p>
        {account.externalAccountId && (
          <p className="text-xs text-muted-foreground">
            {account.providerPreset === 'openai' ? 'ChatGPT-Account-Id' : 'Account ID'}{' '}
            <span className="font-mono wrap-anywhere">{account.externalAccountId}</span>
          </p>
        )}
        {showProvider && <p className="text-xs text-muted-foreground">via {account.providerName}</p>}
        <GroupMembership account={account} familyGroup={familyGroup} onOpen={onOpen} />
      </div>
      <EgressCell account={account} />
      <div className="min-w-0 text-[13px] tabular-nums">
        <p>{formatCompact(runtime.tpdUsed)} tokens today</p>
        <p className="text-xs text-muted-foreground">{plural(runtime.totalRequests, 'request')} in total</p>
      </div>
      <div className="flex items-center">
        <AccountStatusBadge account={account} />
      </div>
      <AccountActions account={account} onOpen={onOpen} className="-mr-2 justify-end" />
    </li>
  );
}

function OpenCodeCard({ account, familyGroup, onOpen }: AccountProps) {
  const { runtime } = account;
  return (
    <li className="grid min-w-0 content-start gap-4 rounded-xl border bg-card p-5 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="grid min-w-0 gap-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="min-w-0 font-medium wrap-anywhere">{account.label}</h3>
            <AccountStatusBadge account={account} />
          </div>
          {account.accountEmail && (
            <p className="text-[13px] wrap-anywhere text-muted-foreground">{account.accountEmail}</p>
          )}
          <GroupMembership account={account} familyGroup={familyGroup} onOpen={onOpen} />
        </div>
        <AccountActions account={account} onOpen={onOpen} className="-my-1 -mr-2">
          <RefreshUsageButton account={account} />
        </AccountActions>
      </div>
      <OpenCodeQuotaBars account={account} />
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-t pt-3">
        <EgressCell account={account} />
        <p className="text-xs text-muted-foreground tabular-nums">
          {formatCompact(runtime.tpdUsed)} tokens today, {plural(runtime.totalRequests, 'request')} in total
        </p>
      </div>
    </li>
  );
}

function EgressCell({ account }: { account: Account }) {
  const { egress } = useRouterData();
  const pinned = egress.data?.find((e) => e.id === account.egressProfileId);
  return (
    <div className="min-w-0 text-[13px]">
      {account.egressProfileId ? (
        <>
          <p className="wrap-anywhere">{pinned?.name ?? account.egressProfileName ?? 'Deleted exit'}</p>
          <p className={cn('text-xs wrap-anywhere text-muted-foreground', pinned?.lastObservedIp && 'font-mono')}>
            {pinned?.lastObservedIp ?? 'IP not checked yet'}
            {pinned && !pinned.enabled && <span className="font-sans text-warning"> Exit is off</span>}
          </p>
        </>
      ) : (
        <p className="text-muted-foreground">No pinned IP</p>
      )}
    </div>
  );
}

const DAY_SEC = 86_400;

function TokenExpiry({ iso }: { iso: string }) {
  const sec = (Date.parse(iso) - useNow(true)) / 1000;
  if (Number.isNaN(sec)) return null;
  // The status badge already says it expired, so this only adds when.
  if (sec <= 0) return <span className="text-xs text-critical tabular-nums">expired {formatAgo(iso)}</span>;
  if (sec > DAY_SEC) {
    return <span className="text-xs text-muted-foreground tabular-nums">expires in {formatDuration(sec)}</span>;
  }
  return (
    <Badge variant="warning" className="tabular-nums">
      <TriangleAlertIcon /> Token expires in {formatDuration(sec)}
    </Badge>
  );
}

function GroupMembership({ account, familyGroup, onOpen }: AccountProps) {
  const { subscriptionGroups } = useRouterData();
  const [busy, run] = useAction();
  const groups = subscriptionGroups.data?.filter((g) => g.accountIds.includes(account.id)) ?? [];
  const link =
    'rounded-sm text-foreground underline decoration-dotted underline-offset-2 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50';

  if (!subscriptionGroups.data) return null;
  if (groups.length > 0) {
    return (
      <p className="text-xs text-muted-foreground">
        In{' '}
        {groups.map((group, i) => (
          <span key={group.id}>
            {i > 0 && ', '}
            <button
              type="button"
              className={link}
              title={`Edit ${group.name}`}
              onClick={() => onOpen({ kind: 'group', group })}
            >
              {group.name}
            </button>
          </span>
        ))}
      </p>
    );
  }
  return (
    <p className="text-xs text-muted-foreground">
      Not in a group
      {familyGroup && (
        <>
          .{' '}
          <button
            type="button"
            className={link}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await api.updateSubscriptionGroup(familyGroup.id, {
                  accountIds: [...familyGroup.accountIds, account.id],
                });
                await subscriptionGroups.refresh();
              }, `${account.label} added to ${familyGroup.name}`)
            }
          >
            Add to {familyGroup.name}
          </button>
        </>
      )}
    </p>
  );
}

function AccountActions({
  account,
  onOpen,
  className,
  children,
}: Omit<AccountProps, 'familyGroup'> & { className?: string; children?: ReactNode }) {
  const { accounts, providers, subscriptionGroups, virtualApis } = useRouterData();
  const [busy, run] = useAction();
  const { runtime } = account;
  const provider = providers.data?.find((p) => p.id === account.providerId);
  const mutate = (fn: () => Promise<unknown>, message: string) =>
    void run(async () => {
      await fn();
      await accounts.refresh();
    }, message);
  const health = accountHealth(account);
  const tripped = health === 'cooldown' || health === 'open' || health === 'half-open' || runtime.lastError !== null;
  const usedBy = [
    ...(subscriptionGroups.data?.filter((g) => g.accountIds.includes(account.id)) ?? []),
    ...(virtualApis.data?.filter((v) => v.targets.some((t) => t.accountId === account.id)) ?? []),
  ].map((x) => x.name);

  return (
    <div className={cn('flex items-center', className)}>
      <Switch
        className="mr-1.5"
        aria-label={`${account.label} on`}
        checked={account.enabled}
        disabled={busy}
        onCheckedChange={(enabled) =>
          mutate(
            () => api.updateAccount(account.id, { enabled }),
            `${account.label} turned ${enabled ? 'on' : 'off'}`
          )
        }
      />
      {children}
      {tripped && (
        <Hint content="Clear the cooldown and circuit, and try this account again now">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Reset ${account.label}`}
            disabled={busy}
            onClick={() => mutate(() => api.resetAccount(account.id), `${account.label} reset`)}
          >
            <RotateCcwIcon />
          </Button>
        </Hint>
      )}
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`Edit ${account.label}`}
        disabled={!provider}
        onClick={() => provider && onOpen({ kind: 'account', provider, account })}
      >
        <PencilIcon />
      </Button>
      <ConfirmButton
        variant="ghost"
        size="icon-sm"
        aria-label={`Delete ${account.label}`}
        title={`Delete ${account.label}?`}
        description={
          usedBy.length > 0
            ? `Its key is removed for good, and it drops out of ${usedBy.join(', ')}.`
            : 'Its key is removed for good. Request logs stay.'
        }
        action="Delete account"
        onConfirm={() => mutate(() => api.deleteAccount(account.id), 'Account deleted')}
      >
        <Trash2Icon />
      </ConfirmButton>
    </div>
  );
}
