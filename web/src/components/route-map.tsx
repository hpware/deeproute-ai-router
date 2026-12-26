import type { VirtualApi } from '@deeproute/shared';
import { useRouterData } from '@/components/router-data';
import { SwitchMap } from '@/components/switch-map';
import { predictSequence, resolveLanes } from '@/lib/routing';

/** Where a route's next requests will go, worked out from its strategy and request counter. */
export function RouteMap({
  route,
  counter,
}: {
  route: Pick<VirtualApi, 'strategy' | 'alternateEvery' | 'targets' | 'fallbackToLocal'>;
  counter: number;
}) {
  const { accounts, providers } = useRouterData();
  if (!accounts.data || !providers.data) return null;

  const lanes = resolveLanes(route.targets, accounts.data, providers.data);
  const sequence = predictSequence(route, lanes, counter, 14);
  const localSpill = route.fallbackToLocal
    ? accounts.data.filter((a) => a.isLocal && a.enabled && !lanes.some((l) => l.account.id === a.id)).length
    : 0;

  if (lanes.length === 0) {
    return (
      <p className="text-[13px] text-warning">
        No account can take traffic here. Requests get a 503 until you add or turn one on.
      </p>
    );
  }

  return (
    <div className="grid gap-2">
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
      <p className="text-xs text-muted-foreground">
        {sequence
          ? 'Next 14 requests while every account is healthy.'
          : 'Picked per request from live load, so there is no fixed order.'}
        {localSpill > 0 && ' If all of these fail, local models take over.'}
        {route.targets.length === 0 && ' No accounts are set, so the router uses every one that’s on.'}
      </p>
    </div>
  );
}
