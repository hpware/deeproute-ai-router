import type {
  Account,
  EgressProfile,
  PrivacyMode,
  Provider,
  SubscriptionGroup,
  VirtualApi,
} from '@deeproute/shared';
import { attachedGroups, isLockedByOffPeak, usesAccountPool } from '@/lib/routing';

/** One group/provider pairing that a request for a model would reach. */
export interface ModelServer {
  key: string;
  providerId: string;
  providerName: string;
  groupName: string | null;
  accountCount: number;
  /** The model ID this server is actually sent. */
  upstreamId: string;
  /** Tried only after the others fail. */
  fallbackOnly: boolean;
  /** False when it takes the request but swaps in another model, or doesn't list this one. */
  native: boolean;
}

export interface RouteModel {
  id: string;
  onRoute: boolean;
  /** In the order the router tries them. */
  servers: ModelServer[];
  /** What the ID turns into upstream, when that is a different ID. */
  upstreamId: string | null;
  fallbackOnly: boolean;
  isDefault: boolean;
}

export interface RouteModels {
  onRoute: RouteModel[];
  offRoute: RouteModel[];
  /** Subscription group globs. Guidance only: a glob is not a model ID. */
  groupPatterns: Array<{ groupName: string; patterns: string[] }>;
  /** Set when every account in rotation sends this one model, whatever is asked for. */
  forcedOverride: string | null;
  /** Who would get a request for any ID, custom ones included. */
  resolve: (modelId: string) => ModelServer[];
}

// ---------- Router rules. Keep in step with server/src/engine/router.ts ----------

const PRIVACY_SUFFIX = /-(no-train|private|train)$/i;

function globToRegExp(pattern: string): RegExp {
  const p = pattern.trim().toLowerCase();
  if (!p) return /^/;
  return new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
}

function allowedByPrivacy(provider: Provider, mode: PrivacyMode): boolean {
  if (provider.isLocal || mode === 'any') return true;
  const { trainsOnData, storesData, zeroDataRetention } = provider.dataPolicy;
  return !trainsOnData && (mode !== 'zdr-only' || (zeroDataRetention && !storesData));
}

/** Vendor prefixes the router ties to certain providers even without a fetched model list. */
function matchesNamespace(id: string, { preset }: Provider): boolean {
  const lower = id.toLowerCase().replace(PRIVACY_SUFFIX, '');
  if (lower.startsWith('@cf/')) return preset === 'cloudflare';
  if (lower.startsWith('openrouter/')) return preset === 'openrouter';
  if (lower.endsWith(':free')) {
    return preset === 'openrouter' || preset === 'vultr' || preset === 'numes';
  }
  if (lower.startsWith('claude-')) return preset === 'anthropic' || preset === 'cliproxyapi';
  if (/^(gpt-|o1|o3|o4)/.test(lower) || lower.includes('codex')) {
    return preset === 'openai' || preset === 'cliproxyapi' || preset === 'opendesign-go';
  }
  return false;
}

const isStrictNamespace = (id: string) =>
  /^(@cf\/|openrouter\/)|:free$/i.test(id.replace(PRIVACY_SUFFIX, ''));

/** Stand-ins tried after the providers that do have the model. Single-vendor APIs never are. */
const canStandIn = ({ preset }: Provider) =>
  preset !== 'openai' && preset !== 'anthropic' && preset !== 'cloudflare' && preset !== 'deepseek';

interface ProviderCatalog {
  provider: Provider;
  discovered: Set<string>;
}

/** Whether the provider knows this ID as an alias or a fetched model, or its default if never fetched. */
function listsModel({ provider, discovered }: ProviderCatalog, id: string): boolean {
  if (provider.modelMap[id] || discovered.has(id)) return true;
  return discovered.size === 0 && provider.defaultModel === id;
}

function upstreamFor(catalog: ProviderCatalog, id: string, override: string | null): string {
  if (override) return override;
  const { provider, discovered } = catalog;
  const stripped = id.replace(PRIVACY_SUFFIX, '');
  return (
    provider.modelMap[id] ||
    provider.modelMap[stripped] ||
    (discovered.has(id) && id) ||
    (discovered.has(stripped) && stripped) ||
    (isStrictNamespace(stripped) && stripped) ||
    provider.defaultModel ||
    stripped ||
    id
  );
}

// ---------- Per-route view ----------

interface Candidate {
  account: Account;
  catalog: ProviderCatalog;
  override: string | null;
  group: SubscriptionGroup | null;
  fallbackOnly: boolean;
}

/** Every ID a client can ask this provider for: alias names, plus fetched models or else its default. */
function requestableIds({ discoveredModels, defaultModel, modelMap }: Provider): string[] {
  return [
    ...(discoveredModels.length > 0 ? discoveredModels : [defaultModel]),
    ...Object.keys(modelMap),
  ];
}

/** IDs the provider itself understands. Overrides skip the alias map, so alias names are left out. */
export function upstreamModelIds(
  provider: Pick<Provider, 'modelMap' | 'defaultModel'> & Partial<Pick<Provider, 'discoveredModels'>>
): string[] {
  const ids = [
    ...(provider.discoveredModels ?? []),
    ...(provider.defaultModel ? [provider.defaultModel] : []),
    ...Object.values(provider.modelMap),
  ];
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

const byDefaultThenId = (a: RouteModel, b: RouteModel) =>
  Number(b.isDefault) - Number(a.isDefault) || a.id.localeCompare(b.id);

/**
 * The models a route can serve and who serves them, following RoutingEngine.selectCandidates.
 * Live state (cooldowns, limits, session stickiness) is left out on purpose.
 */
export function buildRouteModels(
  route: VirtualApi,
  accounts: Account[],
  providers: Provider[],
  groups: SubscriptionGroup[],
  { egress, now = new Date() }: { egress?: EgressProfile[] | null; now?: Date } = {}
): RouteModels {
  const catalogs = new Map<string, ProviderCatalog>(
    providers
      .filter((p) => p.enabled)
      .map((provider) => [provider.id, { provider, discovered: new Set(provider.discoveredModels) }])
  );
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const liveEgress = egress ? new Set(egress.filter((e) => e.enabled).map((e) => e.id)) : null;
  const directDisabled = Boolean(egress?.some((e) => e.id === 'egress_direct' && !e.enabled));
  const hasNonDirectExit = Boolean(egress?.some((e) => e.id !== 'egress_direct' && e.enabled));
  const rotationPoolEmpty =
    Boolean(liveEgress) &&
    (route.egressRotationIds.length > 0
      ? !route.egressRotationIds.some((id) => liveEgress!.has(id))
      : directDisabled && !hasNonDirectExit);

  const toCandidate = (
    account: Account | undefined,
    rest: Partial<Pick<Candidate, 'override' | 'group' | 'fallbackOnly'>> = {}
  ): Candidate[] => {
    const catalog = account && catalogs.get(account.providerId);
    if (!account?.enabled || !catalog) return [];
    if (isLockedByOffPeak(catalog.provider.offPeak, now)) return [];
    // A pinned exit that is off or gone blocks the account instead of leaking the host IP.
    const pin = account.egressProfileId;
    if (!catalog.provider.isLocal) {
      if (pin && pin !== 'egress_direct') {
        if (liveEgress && !liveEgress.has(pin)) return [];
      } else if (rotationPoolEmpty) {
        return [];
      }
    }
    return [
      {
        account,
        catalog,
        group: rest.group ?? null,
        fallbackOnly: rest.fallbackOnly ?? false,
        override: rest.override || account.modelOverride || null,
      },
    ];
  };

  const liveGroups = attachedGroups(route, groups)
    .filter((g) => g.enabled)
    .map((group) => {
      return {
        group,
        patterns: group.modelPatterns.map(globToRegExp),
        isCatchAll: group.modelPatterns.every((p) => !p.trim() || p.trim() === '*'),
        members: group.accountIds.flatMap((id) => toCandidate(accountById.get(id), { group })),
      };
    });

  // With no targets and no groups, every cloud account is in, or the local ones when no cloud one fits.
  const implicit = usesAccountPool(route, groups) && route.targets.length === 0;
  const cloudFirst = (list: Candidate[]): Candidate[] => {
    const cloud = implicit ? list.filter((c) => !c.catalog.provider.isLocal) : [];
    return cloud.length > 0 ? cloud : list;
  };
  const pool = implicit
    ? accounts.flatMap((a) => toCandidate(a))
    : [...route.targets]
        .sort((a, b) => a.order - b.order)
        .flatMap(({ accountId, fallbackOnly, modelOverride }) =>
          toCandidate(accountById.get(accountId), { fallbackOnly, override: modelOverride })
        );
  const primary = pool.filter((c) => !c.fallbackOnly);
  const inStrategyOrder = (list: Candidate[]): Candidate[] => {
    if (route.strategy === 'priority-failover') {
      return [...list].sort((a, b) => a.account.priority - b.account.priority);
    }
    if (route.strategy === 'local-first') {
      return [...list].sort(
        (a, b) => Number(b.catalog.provider.isLocal) - Number(a.catalog.provider.isLocal)
      );
    }
    return list;
  };
  const spill = [
    ...pool.filter((c) => c.fallbackOnly),
    ...(route.fallbackToLocal
      ? accounts
          .filter((a) => catalogs.get(a.providerId)?.provider.isLocal)
          .flatMap((a) => toCandidate(a, { fallbackOnly: true }))
      : []),
  ];

  const resolve = (rawId: string): ModelServer[] => {
    const id = rawId.trim();
    if (!id) return [];
    const stripped = id.replace(PRIVACY_SUFFIX, '');
    const mode: PrivacyMode =
      route.privacyMode === 'any' && /-(no-train|private)$/i.test(id) ? 'no-training' : route.privacyMode;
    const lower = id.toLowerCase();
    const specific = liveGroups.filter((g) => !g.isCatchAll && g.patterns.some((p) => p.test(lower)));
    const matchedGroups = specific.length > 0 ? specific : liveGroups.filter((g) => g.isCatchAll);

    const lists = (c: Candidate) => listsModel(c.catalog, id) || listsModel(c.catalog, stripped);
    const knows = (c: Candidate) => c.override !== null || lists(c);
    // A fetched list without the model rules the provider out, even as a stand-in.
    const allowed = (c: Candidate) =>
      allowedByPrivacy(c.catalog.provider, mode) && (knows(c) || c.catalog.discovered.size === 0);
    const strict = isStrictNamespace(id);

    // Whoever knows the exact ID beats a vendor prefix guess, across the groups and the pool alike.
    // Only when nobody matches either way does everyone get it, unless the prefix names its vendor.
    const grouped = matchedGroups.flatMap((g) => g.members).filter(allowed);
    const pooled = cloudFirst(primary.filter(allowed));
    const everyone = [...grouped, ...pooled];
    const matches = everyone.some(knows)
      ? knows
      : (c: Candidate) => matchesNamespace(id, c.catalog.provider);
    const anyMatch = everyone.some(matches);
    const takes = (c: Candidate) => matches(c) || (!anyMatch && !strict);
    const standIns = strict
      ? []
      : everyone.filter((c) => !takes(c) && canStandIn(c.catalog.provider));
    const lastResort = spill.filter((c) => allowed(c) && (!strict || knows(c)));

    const servers = new Map<string, ModelServer>();
    const seen = new Set<string>();
    const add = (c: Candidate, fallbackOnly: boolean) => {
      if (seen.has(c.account.id)) return;
      seen.add(c.account.id);
      const { provider, discovered } = c.catalog;
      const upstreamId = upstreamFor(c.catalog, id, c.override);
      const passesThrough = upstreamId === id || upstreamId === stripped;
      // With no fetched list to check against, trust the vendor prefix or the group's own globs.
      const trusted =
        discovered.size === 0 &&
        passesThrough &&
        (matchesNamespace(id, provider) ||
          Boolean(c.group?.modelPatterns.some((p) => p.trim() && p.trim() !== '*')));
      const native = c.override ? c.override === id : lists(c) || trusted;
      const key = [c.group?.id ?? '', provider.id, upstreamId, fallbackOnly].join('|');
      const existing = servers.get(key);
      if (existing) existing.accountCount++;
      else {
        servers.set(key, {
          key,
          providerId: provider.id,
          providerName: provider.name,
          groupName: c.group?.name ?? null,
          accountCount: 1,
          upstreamId,
          fallbackOnly,
          native,
        });
      }
    };
    for (const c of [...grouped.filter(takes), ...inStrategyOrder(pooled.filter(takes))]) add(c, false);
    for (const c of [...standIns, ...lastResort]) add(c, true);
    return [...servers.values()];
  };

  const privateEnough = (c: Candidate) => allowedByPrivacy(c.catalog.provider, route.privacyMode);
  const inRotation = [
    ...liveGroups.flatMap((g) => g.members).filter(privateEnough),
    ...cloudFirst(primary.filter(privateEnough)),
  ];
  const firstOverride = inRotation[0]?.override ?? null;
  const forcedOverride = inRotation.every((c) => c.override === firstOverride) ? firstOverride : null;

  const catalogList = [...catalogs.values()];
  const ids = new Set([
    ...catalogList.flatMap((c) => requestableIds(c.provider)),
    ...[...inRotation, ...spill].flatMap((c) => c.override ?? []),
  ]);
  const enabledCount = new Map<string, number>();
  for (const a of accounts) {
    if (a.enabled) enabledCount.set(a.providerId, (enabledCount.get(a.providerId) ?? 0) + 1);
  }

  const onRoute: RouteModel[] = [];
  const offRoute: RouteModel[] = [];
  for (const id of ids) {
    if (!id.trim()) continue;
    const servers = resolve(id);
    const native = servers.filter((s) => s.native);
    if (native.length > 0) {
      const upstreamId = native[0]!.upstreamId;
      onRoute.push({
        id,
        onRoute: true,
        servers,
        upstreamId: upstreamId === id ? null : upstreamId,
        fallbackOnly: native.every((s) => s.fallbackOnly),
        isDefault: native.some((s) => catalogs.get(s.providerId)?.provider.defaultModel === id),
      });
      continue;
    }
    // Off the route: say which providers have it, not who would mishandle it.
    const owners = catalogList.filter((c) => listsModel(c, id));
    const upstreamId = owners[0] ? upstreamFor(owners[0], id, null) : id;
    offRoute.push({
      id,
      onRoute: false,
      servers: owners.map((c) => ({
        key: c.provider.id,
        providerId: c.provider.id,
        providerName: c.provider.name,
        groupName: null,
        accountCount: enabledCount.get(c.provider.id) ?? 0,
        upstreamId: upstreamFor(c, id, null),
        fallbackOnly: false,
        native: true,
      })),
      upstreamId: upstreamId === id ? null : upstreamId,
      fallbackOnly: false,
      isDefault: false,
    });
  }

  return {
    onRoute: onRoute.sort(byDefaultThenId),
    offRoute: offRoute.sort(byDefaultThenId),
    groupPatterns: liveGroups
      .filter((g) => g.members.length > 0)
      .map((g) => ({
        groupName: g.group.name,
        patterns: g.group.modelPatterns.length > 0 ? g.group.modelPatterns : ['*'],
      })),
    forcedOverride,
    resolve,
  };
}

/**
 * A model to preselect: the forced one, a provider default, an alias someone set up, or the only
 * choice. Empty when that would be a guess, since a wrong guess spends real quota.
 */
export function defaultRouteModel({ onRoute, forcedOverride }: RouteModels): string {
  if (forcedOverride) return forcedOverride;
  const usable = onRoute.filter((m) => !m.fallbackOnly);
  const list = usable.length > 0 ? usable : onRoute;
  const pick =
    list.find((m) => m.isDefault) ??
    list.find((m) => m.upstreamId !== null) ??
    (list.length === 1 ? list[0] : undefined);
  return pick?.id ?? '';
}

/** Plain rows for a picker scoped to one provider. */
export function toPickerModels(ids: string[], defaultModel = ''): RouteModel[] {
  return [...new Set(ids)]
    .map((id) => ({
      id,
      onRoute: true,
      servers: [],
      upstreamId: null,
      fallbackOnly: false,
      isDefault: id === defaultModel,
    }))
    .sort(byDefaultThenId);
}

// ---------- Search ----------

/** 0 exact, 1 ID prefix, 2 segment prefix, 3 anywhere in the ID, 4 provider/group/alias target. */
function rankToken(id: string, context: string, token: string): number | null {
  if (id === token) return 0;
  if (id.startsWith(token)) return 1;
  let found = false;
  for (let i = id.indexOf(token); i !== -1; i = id.indexOf(token, i + 1)) {
    if (!/[a-z0-9]/.test(id[i - 1] ?? '')) return 2;
    found = true;
  }
  if (found) return 3;
  return context.includes(token) ? 4 : null;
}

/** Every word has to match somewhere. Best matches first, on-route before off-route, then A to Z. */
export function rankModelItems(items: RouteModel[], query: string): RouteModel[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return items;
  const ranked: Array<{ item: RouteModel; score: number }> = [];
  for (const item of items) {
    const id = item.id.toLowerCase();
    const context = [
      item.upstreamId ?? '',
      ...item.servers.flatMap((s) => (s.native ? [s.providerName, s.groupName ?? ''] : [])),
    ]
      .join('\n')
      .toLowerCase();
    let score = 0;
    const matched = tokens.every((token) => {
      const rank = rankToken(id, context, token);
      score += rank ?? 0;
      return rank !== null;
    });
    if (matched) ranked.push({ item, score });
  }
  return ranked
    .sort(
      (a, b) =>
        a.score - b.score ||
        Number(b.item.onRoute) - Number(a.item.onRoute) ||
        a.item.id.localeCompare(b.item.id)
    )
    .map((r) => r.item);
}

// ---------- Display ----------

/** Splits a long ID so the start can be cut short while the telling end (`:free`, `-26b-a4b-it`) stays. */
export function splitModelId(id: string, tail = 17): [head: string, tail: string] {
  return id.length > tail * 1.5 ? [id.slice(0, -tail), id.slice(-tail)] : [id, ''];
}

export function serverLabel(s: ModelServer): string {
  const name = s.groupName ? `${s.groupName} · ${s.providerName}` : s.providerName;
  return s.accountCount === 1 ? name : `${name} (${s.accountCount} accounts)`;
}
