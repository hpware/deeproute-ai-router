import type { Account, SubscriptionGroup, VirtualApi } from '@deeproute/shared';
import { useRouterData } from '@/components/router-data';
import { SwitchMap } from '@/components/switch-map';
import { Badge } from '@/components/ui/badge';
import { plural } from '@/lib/format';
import {
  attachedGroups,
  GROUP_STRATEGIES,
  isAccountRoutable,
  predictSequence,
  resolveLanes,
  usesAccountPool,
} from '@/lib/routing';
import { cn } from '@/lib/utils';

/** Where a route's next requests will go: its subscription groups first, then its own account pool. */
export function RouteMap({
  route,
  counter,
}: {
  route: Pick<VirtualApi, 'strategy' | 'alternateEvery' | 'targets' | 'groupIds' | 'fallbackToLocal'>;
  counter: number;
}) {
  const { accounts, providers, subscriptionGroups, egress } = useRouterData();
  if (!accounts.data || !providers.data) return null;
  // Without the groups, the pool below would be a guess.
  if (route.groupIds?.length && !subscriptionGroups.data) return null;

  const allGroups = subscriptionGroups.data ?? [];
  const groups = attachedGroups(route, allGroups);
  const providerById = new Map(providers.data.map((p) => [p.id, p]));
  const liveEgress = egress.data
    ? new Set(egress.data.filter((e) => e.enabled).map((e) => e.id))
    : null;
  const usable = accounts.data.filter((a) =>
    isAccountRoutable(a, providerById.get(a.providerId), liveEgress)
  );

  const hasPool = usesAccountPool(route, allGroups);
  const lanes = hasPool ? resolveLanes(route.targets, accounts.data, providers.data, egress.data) : [];
  const sequence = predictSequence(route, lanes, counter, 14);
  const localSpill =
    route.fallbackToLocal && usable.some((a) => a.isLocal && !lanes.some((l) => l.account.id === a.id));

  return (
    <div className="grid grid-cols-1 gap-3">
      {groups.length > 0 && <GroupList groups={groups} usable={usable} />}

      {!hasPool ? (
        groups.some((g) => g.enabled) ? (
          <p className="text-xs text-pretty text-muted-foreground">
            Requests go to the group that matches their model.{' '}
            {localSpill
              ? 'If none matches or all its accounts fail, local models take over.'
              : 'A model that no group matches gets an error.'}
          </p>
        ) : (
          <p className="text-[13px] text-warning">
            {localSpill
              ? 'All attached subscription groups are off, so only local fallback models can take traffic.'
              : 'All attached subscription groups are off. Requests get a 503 until you turn one on or add accounts.'}
          </p>
        )
      ) : lanes.length === 0 ? (
        <p className="text-[13px] text-warning">
          {groups.some((g) => g.enabled)
            ? 'No account in this route’s own pool can take traffic, so only the groups above can.'
            : 'No account can take traffic here. Requests get a 503 until you add or turn one on.'}
        </p>
      ) : (
        <>
          <SwitchMap
            lanes={lanes.map((l) => ({
              key: l.account.id,
              label: l.account.label,
              sub: l.fallbackOnly
                ? 'fallback only'
                : route.strategy === 'weighted'
                  ? `weight ${l.weight}`
                  : route.strategy === 'priority-failover'
                    ? `priority ${l.account.priority}`
                    : undefined,
            }))}
            stops={(sequence ?? []).map((lane, i) => ({
              lane,
              state: 'planned' as const,
              title: `${i === 0 ? 'Next request' : `Request +${i}`}: ${lanes[lane]?.account.label}`,
            }))}
          />
          <p className="text-xs text-pretty text-muted-foreground">
            {groups.some((g) => g.enabled) &&
              'This pool takes models no group matches, and backs the groups up when their accounts fail. '}
            {sequence
              ? 'Next requests, left to right, while every account is healthy.'
              : 'Picked per request from live load, so there is no fixed order.'}
            {localSpill && ' If all of these fail, local models take over.'}
            {route.targets.length === 0 && ' No accounts are set, so the router uses every one that’s on.'}
          </p>
        </>
      )}
    </div>
  );
}

function GroupList({ groups, usable }: { groups: SubscriptionGroup[]; usable: Account[] }) {
  return (
    <ul aria-label="Subscription groups" className="divide-y rounded-lg border">
      {groups.map((g) => {
        const total = g.accountIds.length;
        const on = usable.filter((a) => g.accountIds.includes(a.id)).length;
        return (
          <li key={g.id} className="grid grid-cols-1 gap-1 px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 text-[13px] font-medium wrap-anywhere">{g.name}</span>
              <Badge>{GROUP_STRATEGIES[g.strategy].label}</Badge>
              {!g.enabled && <Badge variant="outline">Off, skipped</Badge>}
              <span
                className={cn(
                  'ml-auto text-xs tabular-nums',
                  on === 0 && g.enabled ? 'text-warning' : 'text-muted-foreground'
                )}
              >
                {total === 0 ? 'No accounts' : on < total ? `${on} of ${total} accounts on` : plural(total, 'account')}
              </span>
            </div>
            <p className="text-xs text-muted-foreground wrap-anywhere">
              {g.modelPatterns.length > 0 ? (
                <span className="font-mono">{g.modelPatterns.join(', ')}</span>
              ) : (
                'Any model no other group matches'
              )}
            </p>
          </li>
        );
      })}
    </ul>
  );
}
