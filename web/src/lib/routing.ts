import type {
  Account,
  GroupRoutingStrategy,
  Provider,
  RoutingStrategy,
  SubscriptionGroup,
  VirtualApi,
  VirtualApiTarget,
} from '@deeproute/shared';

export const STRATEGIES: Record<RoutingStrategy, { label: string; summary: string }> = {
  alternating: {
    label: 'Alternating',
    summary: 'Every other request goes to the next account, in the exact order you set.',
  },
  'round-robin': {
    label: 'Round robin',
    summary: 'One request each, cycling through the pool.',
  },
  weighted: {
    label: 'Weighted',
    summary: 'Splits traffic in proportion to each account’s weight.',
  },
  'priority-failover': {
    label: 'Priority failover',
    summary: 'Uses the lowest priority number until it fails, then the next.',
  },
  'least-loaded': {
    label: 'Least loaded',
    summary: 'Picks the account with the most free capacity, then the fastest.',
  },
  'local-first': {
    label: 'Local first',
    summary: 'Fills local models first and spills over to cloud accounts.',
  },
  'fill-first': {
    label: 'Fill first (CLIProxyAPI)',
    summary: 'Drains the first account for prompt cache hits before spilling to the next.',
  },
};

export const GROUP_STRATEGIES: Record<GroupRoutingStrategy, { label: string; hint: string }> = {
  'fill-first': {
    label: 'Fill first',
    hint: 'CLIProxyAPI style: drain account #1 for prompt-cache hits, spill to #2 on 429 or limit.',
  },
  'round-robin': {
    label: 'Round robin',
    hint: 'Spread requests evenly across every subscription in this group.',
  },
  alternating: {
    label: 'Alternating',
    hint: 'Strict every-other-request rotation across member subscriptions.',
  },
  'least-loaded': {
    label: 'Least loaded',
    hint: 'Pick the subscription with the most remaining headroom and lowest latency.',
  },
};

export const STRATEGY_ORDER = Object.keys(STRATEGIES) as RoutingStrategy[];

export function laneColor(index: number): string {
  // Eight validated hues; anything past that stays gray and relies on its number.
  return index < 8 ? `var(--lane-${index + 1})` : 'var(--muted-foreground)';
}

export interface RouteLane {
  account: Account;
  weight: number;
  fallbackOnly: boolean;
}

type RouteShape = Pick<VirtualApi, 'strategy' | 'alternateEvery' | 'targets'>;

/** Subscription groups attached to a route, in attach order, switched-off ones included. */
export function attachedGroups(
  route: Pick<VirtualApi, 'groupIds'>,
  groups: SubscriptionGroup[]
): SubscriptionGroup[] {
  return (route.groupIds ?? []).flatMap((id) => groups.find((g) => g.id === id) ?? []);
}

/**
 * Whether the route has an account pool of its own. With no accounts set the router falls back to
 * every enabled one, but only while no switched-on group is attached.
 */
export function usesAccountPool(
  route: Pick<VirtualApi, 'targets' | 'groupIds'>,
  groups: SubscriptionGroup[]
): boolean {
  return route.targets.length > 0 || !attachedGroups(route, groups).some((g) => g.enabled);
}

/** Accounts in a route's own pool, in order. Mirrors RoutingEngine.selectCandidates. */
export function resolveLanes(
  targets: VirtualApiTarget[],
  accounts: Account[],
  providers: Provider[]
): RouteLane[] {
  const enabledProviders = new Set(providers.filter((p) => p.enabled).map((p) => p.id));
  const usable = accounts.filter((a) => a.enabled && enabledProviders.has(a.providerId));

  if (targets.length === 0) {
    // No explicit pool: the router uses every enabled cloud account, or local ones if that's all there is.
    const cloud = usable.filter((a) => !a.isLocal);
    return (cloud.length > 0 ? cloud : usable).map((account) => ({
      account,
      weight: account.weight,
      fallbackOnly: false,
    }));
  }

  const byId = new Map(usable.map((a) => [a.id, a]));
  return [...targets]
    .sort((a, b) => a.order - b.order)
    .flatMap((t) => {
      const account = byId.get(t.accountId);
      return account ? [{ account, weight: t.weight, fallbackOnly: Boolean(t.fallbackOnly) }] : [];
    });
}

/**
 * Lane index for each of the next `count` requests, assuming every account is healthy.
 * Returns null when the pick depends on live load and can't be known ahead.
 */
export function predictSequence(
  route: RouteShape,
  lanes: RouteLane[],
  counter: number,
  count: number
): number[] | null {
  const primary = lanes.flatMap((lane, index) => (lane.fallbackOnly ? [] : [{ ...lane, index }]));
  if (primary.length === 0) return null;
  const n = primary.length;
  const steps = Array.from({ length: count }, (_, i) => counter + i);

  switch (route.strategy) {
    case 'alternating': {
      const every = Math.max(1, route.alternateEvery);
      return steps.map((c) => primary[Math.floor(c / every) % n]!.index);
    }
    case 'round-robin':
      return steps.map((c) => primary[c % n]!.index);
    case 'weighted': {
      // Smooth weighted round robin, starting from a fresh cycle.
      const current = primary.map(() => 0);
      const total = primary.reduce((sum, l) => sum + Math.max(1, l.weight), 0);
      return steps.map(() => {
        primary.forEach((l, i) => (current[i]! += Math.max(1, l.weight)));
        const best = current.indexOf(Math.max(...current));
        current[best]! -= total;
        return primary[best]!.index;
      });
    }
    case 'priority-failover': {
      const top = primary.reduce((a, b) => (b.account.priority < a.account.priority ? b : a));
      return steps.map(() => top.index);
    }
    case 'local-first': {
      const first = primary.find((l) => l.account.isLocal) ?? primary[0]!;
      return steps.map(() => first.index);
    }
    case 'fill-first':
      return steps.map(() => primary[0]!.index);
    case 'least-loaded':
      return n === 1 ? steps.map(() => primary[0]!.index) : null;
  }
}
