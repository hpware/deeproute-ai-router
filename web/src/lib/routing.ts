import type {
  Account,
  EgressProfile,
  GroupRoutingStrategy,
  OffPeakSchedule,
  Provider,
  RoutingStrategy,
  SubscriptionGroup,
  VirtualApi,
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
    hint: 'Drain #1 first (keeps its prompt cache warm), then move to #2 when #1 hits a limit.',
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
 * Whether the route has an account pool of its own. With neither targets nor attached groups,
 * the router falls back to every enabled cloud account. Once any group is attached (even if paused),
 * the router does not silently spill to unrelated cloud accounts.
 */
export function usesAccountPool(
  route: Pick<VirtualApi, 'targets' | 'groupIds'>,
  _groups?: SubscriptionGroup[]
): boolean {
  return route.targets.length > 0 || (route.groupIds?.length ?? 0) === 0;
}

function parseUtcMinutes(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** True when an off-peak-only provider is currently outside its allowed UTC window. */
export function isLockedByOffPeak(schedule: OffPeakSchedule | undefined, now = new Date()): boolean {
  if (!schedule?.enabled || schedule.mode !== 'off-peak-only') return false;
  const start = parseUtcMinutes(schedule.startUtc);
  const end = parseUtcMinutes(schedule.endUtc);
  if (start === null || end === null) return true;
  if (start === end) return false;
  const min = now.getUTCHours() * 60 + now.getUTCMinutes();
  const inside = start < end ? min >= start && min < end : min >= start || min < end;
  return !inside;
}

/** Imported subscription tokens can't be renewed, so an expired one gets no traffic. */
export function isTokenExpired({ tokenExpiresAt }: Account, now = Date.now()): boolean {
  return Boolean(tokenExpiresAt) && Date.parse(tokenExpiresAt!) <= now;
}

function isEgressUsable(e: EgressProfile): boolean {
  return e.enabled && e.available !== false;
}

/** IDs of the exits that are on and available. Null while they load, which blocks nothing. */
export function enabledEgressIds(egress: EgressProfile[] | null | undefined): Set<string> | null {
  return egress ? new Set(egress.filter(isEgressUsable).map((e) => e.id)) : null;
}

/**
 * True when accounts without an exit of their own have no way out on this route: every exit in its
 * rotation is off or unavailable, or it has no rotation and Direct is off along with everything else.
 */
export function rotationPoolEmpty(
  { egressRotationIds }: Pick<VirtualApi, 'egressRotationIds'>,
  egress: EgressProfile[] | null | undefined
): boolean {
  if (!egress) return false;
  const on = egress.filter(isEgressUsable);
  if (egressRotationIds.length > 0) return !on.some((e) => egressRotationIds.includes(e.id));
  return on.length === 0 && egress.some((e) => e.id === 'egress_direct');
}

export type RoutingBlock = 'expired' | 'provider-off' | 'exit-off' | 'off-peak';

/** Why the router skips an account that is itself on, whatever the route. Null when it doesn't. */
export function routingBlock(
  account: Account,
  provider: Provider,
  liveEgress: Set<string> | null,
  now = new Date()
): RoutingBlock | null {
  if (isTokenExpired(account, now.getTime())) return 'expired';
  if (!provider.enabled) return 'provider-off';
  if (!provider.isLocal && liveEgress) {
    const pin = account.egressProfileId;
    // Unpinned traffic can use any exit that is on. A pinned account never falls back to another.
    const hasExit = pin && pin !== 'egress_direct' ? liveEgress.has(pin) : liveEgress.size > 0;
    if (!hasExit) return 'exit-off';
  }
  return isLockedByOffPeak(provider.offPeak, now) ? 'off-peak' : null;
}

/** Whether this route can send the account traffic, given the exits it rotates through. */
export function isAccountRoutable(
  account: Account,
  provider: Provider | undefined,
  route: Pick<VirtualApi, 'egressRotationIds'>,
  egress: EgressProfile[] | null | undefined,
  now = new Date()
): boolean {
  if (!account.enabled || !provider) return false;
  if (routingBlock(account, provider, enabledEgressIds(egress), now) !== null) return false;
  // Accounts without a pin of their own leave through the route's rotation pool.
  const pinned = account.egressProfileId && account.egressProfileId !== 'egress_direct';
  return provider.isLocal || Boolean(pinned) || !rotationPoolEmpty(route, egress);
}

/** Accounts in a route's own pool, in order. Mirrors RoutingEngine.selectCandidates. */
export function resolveLanes(
  route: Pick<VirtualApi, 'targets' | 'egressRotationIds'>,
  accounts: Account[],
  providers: Provider[],
  egress?: EgressProfile[] | null,
  now = new Date()
): RouteLane[] {
  const providerById = new Map(providers.map((p) => [p.id, p]));
  const usable = accounts.filter((a) =>
    isAccountRoutable(a, providerById.get(a.providerId), route, egress, now)
  );

  if (route.targets.length === 0) {
    // No explicit pool: the router uses every enabled cloud account, or local ones if that's all there is.
    const cloud = usable.filter((a) => !a.isLocal);
    return (cloud.length > 0 ? cloud : usable).map((account) => ({
      account,
      weight: account.weight,
      fallbackOnly: false,
    }));
  }

  const byId = new Map(usable.map((a) => [a.id, a]));
  return [...route.targets]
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
