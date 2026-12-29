import type {
  EgressProfile,
  PrivacyMode,
  Provider,
  SubscriptionGroup,
  VirtualApi,
  VirtualApiTarget,
} from '@deeproute/shared';
import type { AccountRecord, RouterDatabase } from '../db/database.js';
import { isOffPeakActive, type SafetyLimiter } from './limiter.js';
import { isFreeModel, requiresFreeModel } from './local.js';
import { quotaSkipReason, type QuotaMonitor } from './quota.js';

export interface RouteSkip {
  accountId?: string;
  groupId?: string;
  code: 'expired_token' | 'paused_account' | 'disabled_provider' | 'off_peak_locked' |
    'egress_unavailable' | 'paused_group' | 'privacy_mismatch' | 'model_not_in_catalog' |
    'cooldown' | 'quota_exhausted' | 'deleted_target' | 'authorization_rejected' |
    'free_tier_only' | 'model_mismatch';
  message: string;
  /** True when the skipped account's provider actually supports the requested model. */
  supportsModel?: boolean;
}

function hasCatalog(provider: Provider): boolean {
  return Boolean(provider.modelsSyncedAt) || provider.discoveredModels.length > 0;
}

function freeOnly(provider: Provider): boolean {
  return provider.category === 'deepseek-free' && requiresFreeModel(provider.preset, provider.baseUrl);
}

export interface RouteCandidate {
  account: AccountRecord;
  provider: Provider;
  egressProfile: EgressProfile | null;
  /** True when egress should be drawn lazily from the Virtual API rotation pool on actual attempt */
  useEgressPool: boolean;
  upstreamModel: string;
  isFallback: boolean;
  offPeakActive: boolean;
  quotaPercent?: number;
  groupId?: string | null;
  groupName?: string | null;
  groupSessionAffinity?: boolean;
  groupSessionTtlSec?: number;
  groupCooldownMs?: number;
}

function matchesGlobPattern(value: string, pattern: string): boolean {
  const v = value.trim().toLowerCase();
  const p = pattern.trim().toLowerCase();
  if (!p || p === '*') return true;
  const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(v);
}

function hasExactModel(
  requestedModel: string,
  target: VirtualApiTarget | null,
  account: AccountRecord,
  provider: Provider
): boolean {
  const req = requestedModel.trim();
  if (!req) return false;
  if (target?.modelOverride || account.modelOverride) return true;
  const stripped = req.replace(/-(no-train|private|train)$/i, '');
  if (provider.modelMap[req] || (stripped && provider.modelMap[stripped])) return true;
  if (provider.defaultModel && (provider.defaultModel === req || (stripped && provider.defaultModel === stripped))) {
    return true;
  }
  if (
    provider.discoveredModels.includes(req) ||
    (stripped && provider.discoveredModels.includes(stripped))
  ) {
    return true;
  }
  return false;
}

function matchesNamespace(requestedModel: string, provider: Provider): boolean {
  const lower = requestedModel.trim().toLowerCase().replace(/-(no-train|private|train)$/, '');
  if (lower.startsWith('@cf/')) return provider.preset === 'cloudflare';
  if (lower.startsWith('openrouter/')) return provider.preset === 'openrouter';
  if (lower.endsWith(':free')) {
    return provider.preset === 'openrouter' || provider.preset === 'vultr' || provider.preset === 'numes';
  }
  if (lower.startsWith('claude-')) {
    return provider.preset === 'anthropic' || provider.preset === 'cliproxyapi';
  }
  if (
    lower.startsWith('gpt-') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4') ||
    lower.includes('codex')
  ) {
    return (
      provider.preset === 'openai' ||
      provider.preset === 'cliproxyapi' ||
      provider.preset === 'opendesign-go'
    );
  }
  return false;
}

function isStrictlyNamespacedModel(requestedModel: string): boolean {
  const lower = requestedModel.trim().toLowerCase().replace(/-(no-train|private|train)$/, '');
  return lower.startsWith('@cf/') || lower.endsWith(':free') || lower.startsWith('openrouter/');
}

/**
 * Whether an unmatched provider is still a plausible fallback after other providers in the
 * same pool explicitly matched `requestedModel`. Providers whose fetched catalog already
 * excludes the model (or single-vendor endpoints like OpenAI/Anthropic/Cloudflare) are skipped
 * so a 429 on the true owner never sprays unrelated providers and hides the real error.
 */
function canServeAsUnmatchedFallback(provider: Provider): boolean {
  if (hasCatalog(provider)) return false;
  if (
    provider.preset === 'openai' ||
    provider.preset === 'anthropic' ||
    provider.preset === 'cloudflare' ||
    provider.preset === 'deepseek'
  ) {
    return false;
  }
  return true;
}

export function matchesGroupModelPatterns(model: string, patterns: string[]): boolean {
  if (!patterns || patterns.length === 0) return true;
  return patterns.some((pat) => matchesGlobPattern(model, pat));
}

function groupMatcher(vapi: VirtualApi, groups: Map<string, SubscriptionGroup>) {
  const specific: SubscriptionGroup[] = [];
  const catchAll: SubscriptionGroup[] = [];
  for (const id of vapi.groupIds ?? []) {
    const group = groups.get(id);
    if (!group?.enabled) continue;
    const wildcard = group.modelPatterns.every(p => !p.trim() || p.trim() === '*');
    (wildcard ? catchAll : specific).push(group);
  }
  const matching = (model: string) => {
    const matches = specific.filter(group => matchesGroupModelPatterns(model, group.modelPatterns));
    return matches.length ? matches : catchAll;
  };
  return { attached: [...specific, ...catchAll], matching };
}

export class RoutingEngine {
  private readonly readVersion;
  private snapshot?: {
    writes: number;
    version: number;
    providers: Map<string, Provider>;
    accounts: Map<string, AccountRecord>;
    egressMap: Map<string, EgressProfile>;
    groups: Map<string, SubscriptionGroup>;
  };
  private readonly routeCounters = new Map<string, number>();
  private readonly groupCounters = new Map<string, number>();
  private readonly sessionBindings = new Map<string, { accountId: string; expiresAt: number }>();
  private readonly dirtyCounters = new Set<string>();
  private readonly egressCounters = new Map<string, number>();
  private readonly weightedState = new Map<string, Map<string, number>>();
  private counterFlushTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly store: RouterDatabase,
    private readonly limiter: SafetyLimiter,
    private readonly quotaMonitor?: QuotaMonitor
  ) {
    // total_changes covers this connection (including cascades), data_version covers other writers.
    this.readVersion = store.db.prepare(
      'SELECT total_changes() AS writes, data_version AS version FROM pragma_data_version'
    );
    this.counterFlushTimer = setInterval(() => {
      try {
        this.flushCounters();
      } catch (error) {
        console.error('Unexpected routing counter flush failure', error);
      }
    }, 1000);
    this.counterFlushTimer.unref();
  }

  private routingSnapshot() {
    const { writes, version } = this.readVersion.get() as { writes: number; version: number };
    if (this.snapshot?.writes === writes && this.snapshot.version === version) return this.snapshot;
    // Apply managed connection state to the snapshot only. Both candidate
    // selection and the final attempt check use this same view of enabled exits.
    const unavailable = this.store.getUnavailableManagedEgressIds();
    const snapshot = {
      writes,
      version,
      providers: new Map(this.store.listProviders().map(p => [p.id, p])),
      accounts: new Map(this.store.listAccounts().map(a => [a.id, a])),
      egressMap: new Map(this.store.listEgressProfiles().map(e =>
        [e.id, unavailable.has(e.id) ? { ...e, enabled: false } : e] as const)),
      groups: new Map(this.store.listSubscriptionGroups().map(g => [g.id, g])),
    };
    // A rollback does not undo total_changes. Never cache uncommitted rows.
    if (!this.store.db.isTransaction) this.snapshot = snapshot;
    return snapshot;
  }

  public flushCounters(): void {
    if (this.dirtyCounters.size === 0) return;
    let began = false;
    try {
      const stmt = this.store.db.prepare('UPDATE virtual_apis SET request_counter = ? WHERE id = ?');
      this.store.db.exec('BEGIN IMMEDIATE');
      began = true;
      for (const id of this.dirtyCounters) {
        const val = this.routeCounters.get(id);
        if (val !== undefined) {
          stmt.run(val, id);
        }
      }
      this.store.db.exec('COMMIT');
      this.dirtyCounters.clear();
    } catch (error) {
      if (began) {
        try {
          this.store.db.exec('ROLLBACK');
        } catch (rollbackError) {
          console.error('Routing counter rollback failed', rollbackError);
        }
      }
      // Keep one dirty entry per route and retry the latest value on the next tick.
      console.error('Routing counter flush failed', error);
    }
  }

  public stop(): void {
    if (this.counterFlushTimer) {
      clearInterval(this.counterFlushTimer);
      this.counterFlushTimer = null;
    }
    this.flushCounters();
  }

  private nextCounter(vapi: VirtualApi): number {
    const current = this.routeCounters.get(vapi.id) ?? vapi.requestCounter;
    const next = current + 1;
    this.routeCounters.set(vapi.id, next);
    this.dirtyCounters.add(vapi.id);
    return current;
  }

  private nextEgressFromPool(
    vapi: VirtualApi,
    egressMap: Map<string, EgressProfile>
  ): EgressProfile | null {
    const enabledPool: EgressProfile[] = [];
    const healthyPool: EgressProfile[] = [];
    const candidateIds =
      vapi.egressRotationIds.length > 0
        ? vapi.egressRotationIds
        : Array.from(egressMap.values())
            .filter((e) => e.id !== 'egress_direct' && e.enabled)
            .map((e) => e.id);
    for (const id of candidateIds) {
      const e = egressMap.get(id);
      if (!e || !e.enabled) continue;
      enabledPool.push(e);
      if (e.lastStatus !== 'offline') healthyPool.push(e);
    }

    const activePool = healthyPool.length > 0 ? healthyPool : enabledPool;
    if (activePool.length === 0) return null;

    const idx = this.egressCounters.get(vapi.id) ?? 0;
    this.egressCounters.set(vapi.id, idx + 1);
    return activePool[idx % activePool.length]!;
  }

  /**
   * Resolves the egress profile for an actual outbound attempt. Advancing the
   * Virtual API's rotation pool here (instead of during candidate list building)
   * prevents N-target / N-exit modulo skew where every request hits exit #1.
   */
  public resolveAttemptEgress(vapi: VirtualApi, candidate: RouteCandidate): EgressProfile | null | undefined {
    // null explicitly permits direct traffic. undefined means the required exit disappeared.
    if (candidate.provider.isLocal) return null;
    const { egressMap, accounts } = this.routingSnapshot();
    const route = this.store.getVirtualApi(vapi.id);
    if (!route?.enabled) return undefined;
    const current = accounts.get(candidate.account.id);
    if (!current?.enabled || current.egressProfileId !== candidate.account.egressProfileId) return undefined;
    const pin = current.egressProfileId;
    const needsPool = (!pin || pin === 'egress_direct') && route.egressRotationIds.length > 0;
    if (candidate.useEgressPool || needsPool) {
      if (vapi.egressRotationIds.length && !route.egressRotationIds.length) return undefined;
      return this.nextEgressFromPool(route, egressMap) ?? undefined;
    }
    if (pin) {
      const profile = egressMap.get(pin);
      return profile?.enabled ? profile : undefined;
    }
    return egressMap.get('egress_direct')?.enabled === false ? undefined : null;
  }

  private resolveUpstreamModel(
    requestedModel: string,
    target: VirtualApiTarget | null,
    account: AccountRecord,
    provider: Provider
  ): string | null {
    if (target?.modelOverride) return target.modelOverride;
    if (account.modelOverride) return account.modelOverride;
    if (requestedModel && provider.modelMap[requestedModel]) {
      return provider.modelMap[requestedModel]!;
    }
    // Strip privacy / train suffixes when checking fallback alias (e.g. deepseek-v4.1-flash-train or -private)
    const stripped = requestedModel.replace(/-(no-train|private|train)$/i, '');
    if (stripped && stripped !== requestedModel && provider.modelMap[stripped]) {
      return provider.modelMap[stripped]!;
    }
    // If client explicitly requested one of the provider's discovered models, pass it through
    if (requestedModel && provider.discoveredModels.includes(requestedModel)) {
      return requestedModel;
    }
    if (stripped && provider.discoveredModels.includes(stripped)) {
      return stripped;
    }
    // Catalog enumeration passes an empty request. Omit stale defaults there and
    // reject real requests that neither the catalog nor an explicit alias covers.
    if (hasCatalog(provider)) return requestedModel ? null : '';
    if (isStrictlyNamespacedModel(stripped)) return stripped;
    return provider.defaultModel || stripped || requestedModel;
  }

  private providerAllowedByPrivacy(provider: Provider, effectiveMode: PrivacyMode): boolean {
    if (provider.isLocal) return true;
    if (effectiveMode === 'no-training') {
      return !provider.dataPolicy.trainsOnData;
    }
    if (effectiveMode === 'zdr-only') {
      return provider.dataPolicy.zeroDataRetention === true &&
        !provider.dataPolicy.trainsOnData && !provider.dataPolicy.storesData;
    }
    return true;
  }

  public bindSession(
    vapiId: string,
    groupId: string,
    sessionKey: string,
    accountId: string,
    ttlSec = 1800
  ): void {
    if (!vapiId || !groupId || !sessionKey || !accountId) return;
    const key = `${vapiId}:${groupId}:${sessionKey}`;
    const now = Date.now();
    this.sessionBindings.set(key, { accountId, expiresAt: now + Math.max(60, ttlSec) * 1000 });
    if (this.sessionBindings.size > 10_000) {
      for (const [k, v] of this.sessionBindings) {
        if (v.expiresAt <= now) this.sessionBindings.delete(k);
        if (this.sessionBindings.size <= 8000) break;
      }
      while (this.sessionBindings.size > 10_000) {
        const oldest = this.sessionBindings.keys().next().value;
        if (!oldest) break;
        this.sessionBindings.delete(oldest);
      }
    }
  }

  private getStickyAccountId(
    vapiId: string,
    groupId: string,
    sessionKey: string,
    nowMs: number
  ): string | null {
    const key = `${vapiId}:${groupId}:${sessionKey}`;
    const binding = this.sessionBindings.get(key);
    if (!binding) return null;
    if (binding.expiresAt <= nowMs) {
      this.sessionBindings.delete(key);
      return null;
    }
    return binding.accountId;
  }

  private nextGroupCounter(groupId: string): number {
    const current = this.groupCounters.get(groupId) ?? 0;
    this.groupCounters.set(groupId, current + 1);
    return current;
  }

  private leastLoaded(candidates: RouteCandidate[]): RouteCandidate[] {
    const scored = candidates.map(candidate => {
      const runtime = this.limiter.getAccountRuntime(candidate.account.id);
      const capacity = Math.max(1, candidate.account.limits.maxConcurrency || 16);
      const load = runtime.activeConcurrency / capacity + (candidate.quotaPercent ?? 0) / 100;
      return { candidate, load, latency: runtime.emaLatencyMs ?? 500 };
    });
    scored.sort((a, b) => a.load - b.load || a.latency - b.latency);
    return scored.map(s => s.candidate);
  }

  private candidateBuilder(
    { providers, egressMap }: ReturnType<RoutingEngine['routingSnapshot']>,
    vapi: VirtualApi,
    requestedModel: string,
    nowMs: number,
    skippedReasons?: RouteSkip[]
  ) {
    // Per-request privacy hint via model suffix (e.g. deepseek-v4.1-flash-private / -no-train)
    const requestRequiresNoTrain = /-(no-train|private)$/i.test(requestedModel);
    const effectivePrivacy: PrivacyMode =
      vapi.privacyMode === 'zdr-only'
        ? 'zdr-only'
        : vapi.privacyMode === 'no-training' || requestRequiresNoTrain
          ? 'no-training'
          : 'any';

    return (
      account: AccountRecord,
      target: VirtualApiTarget | null,
      isFallback: boolean,
      group?: SubscriptionGroup | null
    ): RouteCandidate | null => {
      const skip = (code: RouteSkip['code'], message: string) => {
        let supportsModel: boolean | undefined;
        if (
          requestedModel &&
          code !== 'model_not_in_catalog' &&
          code !== 'free_tier_only' &&
          code !== 'deleted_target'
        ) {
          const prov = providers.get(account.providerId);
          if (prov) {
            const explicitSupport =
              hasCatalog(prov) ||
              Boolean(target?.modelOverride || account.modelOverride) ||
              requestedModel in prov.modelMap ||
              prov.defaultModel === requestedModel;
            if (explicitSupport) {
              const resolved = this.resolveUpstreamModel(requestedModel, target, account, prov);
              supportsModel = resolved !== null && !(resolved && freeOnly(prov) && !isFreeModel(resolved));
            } else {
              supportsModel = false;
            }
          }
        }
        skippedReasons?.push({
          code,
          accountId: account.id,
          message: `Account "${account.label}" skipped: ${message}`,
          ...(supportsModel !== undefined ? { supportsModel } : {}),
        });
        return null;
      };
      if (!account.enabled) return skip('paused_account', 'account is paused.');
      if (account.tokenExpiresAt && Date.parse(account.tokenExpiresAt) <= nowMs) {
        return skip('expired_token', 'token expired. Renew the account credentials.');
      }
      const provider = providers.get(account.providerId);
      if (!provider) return skip('deleted_target', 'provider no longer exists.');
      if (!provider.enabled) return skip('disabled_provider', 'provider is disabled.');
      if (this.limiter.isCoolingDown(account.id, nowMs)) return skip('cooldown', 'account is in cooldown.');

      // Enforce data privacy & training lock
      if (!this.providerAllowedByPrivacy(provider, effectivePrivacy)) {
        const reason = effectivePrivacy === 'zdr-only'
          ? 'Privacy mode zdr-only requires a local provider or confirmed zero data retention (ZDR) without storage or training.'
          : 'Privacy mode no-training requires a provider that does not train on your data.';
        return skip('privacy_mismatch', reason);
      }

      // Enforce off-peak window lock
      const offPeakActive = isOffPeakActive(provider.offPeak, nowMs);
      if (provider.offPeak?.enabled && provider.offPeak.mode === 'off-peak-only' && !offPeakActive) {
        return skip('off_peak_locked', 'outside the allowed off-peak window.');
      }

      let egressProfile: EgressProfile | null = null;
      let useEgressPool = false;
      if (!provider.isLocal) {
        const directProfile = egressMap.get('egress_direct');
        const directDisabled = Boolean(directProfile && !directProfile.enabled);
        // Fail-closed for explicitly pinned VPN/IP egress: if an account is pinned
        // to a specific egress profile and that profile is disabled or missing,
        // skip the account rather than leaking traffic out the host IP.
        const hasSpecificPin =
          account.egressProfileId && account.egressProfileId !== 'egress_direct';
        if (hasSpecificPin) {
          const pinned = egressMap.get(account.egressProfileId!);
          if (!pinned || !pinned.enabled) {
            return skip('egress_unavailable', 'pinned egress exit is disabled, disconnected or missing.');
          }
          egressProfile = pinned;
        } else if (vapi.egressRotationIds.length > 0) {
          // Fail-closed: if a Virtual API configures an egress rotation pool,
          // require at least one enabled exit in that pool instead of silently leaking out host IP.
          const hasEnabledPoolExit = vapi.egressRotationIds.some((id) => {
            const ep = egressMap.get(id);
            return Boolean(ep && ep.enabled);
          });
          if (!hasEnabledPoolExit) {
            return skip('egress_unavailable', 'no enabled, connected exit in the egress pool.');
          }
          useEgressPool = true;
        } else if (directDisabled) {
          // Direct (Host IP) is turned off: automatically rotate across all enabled
          // non-direct NIC/VPN/SOCKS5 exits, or fail closed if none are enabled.
          const hasNonDirectExit = Array.from(egressMap.values()).some(
            (e) => e.id !== 'egress_direct' && e.enabled
          );
          if (!hasNonDirectExit) {
            return skip('egress_unavailable', 'direct egress is disabled and no other exit is available.');
          }
          useEgressPool = true;
        } else if (account.egressProfileId) {
          const fallbackPinned = egressMap.get(account.egressProfileId);
          if (fallbackPinned && fallbackPinned.enabled) {
            egressProfile = fallbackPinned;
          }
        }
      }

      const quota = this.quotaMonitor?.getQuota(account.id, nowMs, account, provider);
      if (quota?.error && /\b(?:401|403)\b/.test(quota.error)) {
        return skip('authorization_rejected', 'upstream authorization rejected.');
      }
      if (quota?.exhausted) {
        const reason = quotaSkipReason(quota, nowMs);
        if (reason) return skip('quota_exhausted', reason);
      }

      const upstreamModel = this.resolveUpstreamModel(requestedModel, target, account, provider);
      if (upstreamModel === null) {
        return skip('model_not_in_catalog', 'model is absent from the synced provider catalog.');
      }
      if (upstreamModel && freeOnly(provider) && !isFreeModel(upstreamModel)) {
        return skip('free_tier_only', 'the resolved model is unavailable on the free tier. Choose a :free model.');
      }

      return {
        account,
        provider,
        quotaPercent: quota?.maxPercent,
        egressProfile,
        useEgressPool,
        upstreamModel,
        isFallback,
        offPeakActive,
        groupId: group?.id ?? null,
        groupName: group?.name ?? null,
        groupSessionAffinity: group?.sessionAffinity ?? false,
        groupSessionTtlSec: group?.sessionAffinityTtlSec ?? 1800,
        groupCooldownMs: group && group.cooldownSec > 0 ? group.cooldownSec * 1000 : 0,
      };
    };
  }

  // Catalog reads share account eligibility without consuming rotation or sticky-session state.
  public availableModels(vapi: VirtualApi, nowMs = Date.now()): string[] {
    const snapshot = this.routingSnapshot();
    const { groups, accounts } = snapshot;
    const build = this.candidateBuilder(snapshot, vapi, '', nowMs);
    const models = new Set<string>();
    const { attached, matching } = groupMatcher(vapi, groups);
    const add = (candidate: RouteCandidate, group?: SubscriptionGroup) => {
      const p = candidate.provider;
      const restrictToFree = freeOnly(p);
      for (const id of [candidate.upstreamModel, ...p.discoveredModels, ...Object.keys(p.modelMap)]) {
        if (!id || (group && !matching(id).includes(group))) continue;
        if (restrictToFree && !isFreeModel(p.modelMap[id] ?? id)) continue;
        models.add(id);
      }
    };
    for (const group of attached) {
      for (const member of group.accountIds) {
        const account = accounts.get(member);
        const candidate = account && build(account, null, false);
        if (candidate) add(candidate, group);
      }
    }
    for (const target of vapi.targets) {
      const account = accounts.get(target.accountId);
      const candidate = account && build(account, target, Boolean(target.fallbackOnly));
      if (candidate) add(candidate);
    }
    const implicit = !vapi.targets.length && !vapi.groupIds?.length;
    if (implicit || vapi.fallbackToLocal) {
      const eligible = Array.from(accounts.values()).map(a => build(a, null, false))
        .filter((c): c is RouteCandidate => c !== null);
      const hasCloud = eligible.some(c => !c.provider.isLocal);
      for (const c of eligible) {
        if (c.provider.isLocal ? vapi.fallbackToLocal || (implicit && !hasCloud) : implicit) add(c);
      }
    }
    return [...models];
  }

  /**
   * Builds an ordered list of candidate upstreams for the current request,
   * applying Subscription Groups (Claude subs / GPT subs with fill-first &
   * sticky sessions), Virtual API strategies, egress IP/VPN binding/rotation,
   * data privacy locks, off-peak scheduling, and local fallback.
   */
  public selectCandidates(
    vapi: VirtualApi,
    requestedModel: string,
    nowMs = Date.now(),
    sessionKey?: string | null,
    skippedReasons?: RouteSkip[],
    revalidate = false
  ): RouteCandidate[] {
    const snapshot = this.routingSnapshot();
    const { providers, accounts, groups } = snapshot;
    const buildCandidate = this.candidateBuilder(snapshot, vapi, requestedModel, nowMs, skippedReasons);

    // 1. Resolve attached Subscription Groups (Claude Subs, GPT Subs, etc.) matching requestedModel
    const groupCandidates: RouteCandidate[] = [];
    const configuredGroupIds = vapi.groupIds ?? [];
    const matchedGroups = groupMatcher(vapi, groups).matching(requestedModel);

    for (const id of configuredGroupIds) {
      const group = groups.get(id);
      if (!group) skippedReasons?.push({ code: 'deleted_target', groupId: id, message: 'Subscription group was deleted.' });
      else if (!group.enabled) skippedReasons?.push({ code: 'paused_group', groupId: id, message: 'Subscription group is paused.' });
      else if (matchedGroups.includes(group) && !group.accountIds.length) {
        skippedReasons?.push({ code: 'deleted_target', groupId: id, message: 'Subscription group has no accounts.' });
      }
    }
    if (configuredGroupIds.length && !matchedGroups.length && configuredGroupIds.some(id => groups.get(id)?.enabled)) {
      skippedReasons?.push({ code: 'model_mismatch', message: 'No subscription group matches this model.' });
    }
    const missingAccount = (accountId: string) =>
      skippedReasons?.push({ code: 'deleted_target', accountId, message: 'Target account was deleted.' });
    let counterAdvanced = false;
    const advanceRouteCounterOnce = (): number => {
      counterAdvanced = true;
      return this.nextCounter(vapi);
    };

    if (matchedGroups.length > 0) {
      for (const grp of matchedGroups) {
        const members: RouteCandidate[] = [];
        for (const accId of grp.accountIds) {
          const acc = accounts.get(accId);
          if (!acc) { missingAccount(accId); continue; }
          const cand = buildCandidate(acc, null, false, grp);
          if (cand) members.push(cand);
        }
        if (members.length === 0) continue;

        let orderedMembers: RouteCandidate[];
        switch (revalidate ? 'fill-first' : grp.strategy) {
          case 'round-robin':
          case 'alternating': {
            const idx = this.nextGroupCounter(grp.id) % members.length;
            orderedMembers = [...members.slice(idx), ...members.slice(0, idx)];
            break;
          }
          case 'least-loaded': {
            orderedMembers = this.leastLoaded(members);
            break;
          }
          case 'fill-first':
          default: {
            orderedMembers = members;
            break;
          }
        }

        if (grp.sessionAffinity && sessionKey) {
          const stickyId = this.getStickyAccountId(vapi.id, grp.id, sessionKey, nowMs);
          if (stickyId) {
            const stickyIdx = orderedMembers.findIndex((c) => c.account.id === stickyId);
            if (stickyIdx > 0) {
              const [sticky] = orderedMembers.splice(stickyIdx, 1);
              orderedMembers.unshift(sticky!);
            }
          }
        }

        groupCandidates.push(...orderedMembers);
      }
      if (!revalidate && groupCandidates.length > 0) {
        advanceRouteCounterOnce();
      }
    }

    // Only auto-expand to all enabled accounts when the Virtual API has NO explicit targets
    // AND NO configured groupIds (even if those groups are currently disabled/deleted!).
    let configuredTargets: VirtualApiTarget[] = [...vapi.targets].sort((a, b) => a.order - b.order);
    if (configuredTargets.length === 0 && configuredGroupIds.length === 0) {
      configuredTargets = Array.from(accounts.values()).map((a, i) => ({
        accountId: a.id,
        weight: a.weight,
        order: i,
        fallbackOnly: false,
      }));
    }

    let primaryItems: Array<{ target: VirtualApiTarget; candidate: RouteCandidate }> = [];
    const strict = isStrictlyNamespacedModel(requestedModel);
    const explicitFallbacks: RouteCandidate[] = [];

    for (const target of configuredTargets) {
      const acc = accounts.get(target.accountId);
      if (!acc) { missingAccount(target.accountId); continue; }
      const cand = buildCandidate(acc, target, Boolean(target.fallbackOnly));
      if (!cand) continue;
      if (target.fallbackOnly) {
        if (!strict || hasExactModel(requestedModel, target, acc, cand.provider)) {
          explicitFallbacks.push(cand);
        } else {
          skippedReasons?.push({ code: 'model_mismatch', accountId: acc.id, message: 'Fallback does not match this model namespace.' });
        }
      } else {
        primaryItems.push({ target, candidate: cand });
      }
    }

    if (!vapi.targets.length && !configuredGroupIds.length && primaryItems.some(i => !i.candidate.provider.isLocal)) {
      primaryItems = primaryItems.filter(i => !i.candidate.provider.isLocal);
    }

    let orderedPrimary: RouteCandidate[] = [];

    // A catalog entry or explicit map takes precedence across groups AND the main pool.
    // Namespace guesses are only useful when no configured provider has an exact match.
    const exact = new Set<RouteCandidate>();
    for (const c of groupCandidates) {
      if (hasExactModel(requestedModel, null, c.account, c.provider)) exact.add(c);
    }
    for (const { target, candidate: c } of primaryItems) {
      if (hasExactModel(requestedModel, target, c.account, c.provider)) exact.add(c);
    }
    const matches = (c: RouteCandidate) => exact.size ? exact.has(c) : matchesNamespace(requestedModel, c.provider);
    const hasMatch = exact.size > 0 || groupCandidates.some(matches) || primaryItems.some(i => matches(i.candidate));
    const active = (c: RouteCandidate) => (!strict && !hasMatch) || matches(c);
    const activePrimaryItems = primaryItems.filter(i => active(i.candidate));
    const activeGroups = groupCandidates.filter(active);
    const unmatchedFallback = strict ? [] : [...groupCandidates, ...primaryItems.map(i => i.candidate)]
      .filter(c => !active(c) && canServeAsUnmatchedFallback(c.provider));

    // Retry eligibility must not advance group, weighted or route rotation twice.
    if (revalidate) {
      orderedPrimary = activePrimaryItems.map(item => item.candidate);
    } else if (activePrimaryItems.length > 0) {
      const nextIfNeeded = () => (counterAdvanced ? (this.routeCounters.get(vapi.id) ?? vapi.requestCounter) - 1 : advanceRouteCounterOnce());
      switch (vapi.strategy) {
        case 'alternating': {
          const count = nextIfNeeded();
          const step = Math.max(1, vapi.alternateEvery);
          const startIdx = Math.floor(Math.max(0, count) / step) % activePrimaryItems.length;
          orderedPrimary = [
            ...activePrimaryItems.slice(startIdx),
            ...activePrimaryItems.slice(0, startIdx),
          ].map((x) => x.candidate);
          break;
        }
        case 'round-robin': {
          const count = nextIfNeeded();
          const startIdx = Math.max(0, count) % activePrimaryItems.length;
          orderedPrimary = [
            ...activePrimaryItems.slice(startIdx),
            ...activePrimaryItems.slice(0, startIdx),
          ].map((x) => x.candidate);
          break;
        }
        case 'weighted': {
          // Smooth weighted round-robin (Nginx algorithm) for deterministic fair splits
          let state = this.weightedState.get(vapi.id);
          if (!state) {
            state = new Map<string, number>();
            this.weightedState.set(vapi.id, state);
          }
          let totalWeight = 0;
          let bestIdx = 0;
          let bestCurrent = -Infinity;

          activePrimaryItems.forEach((item, idx) => {
            const w = Math.max(1, item.target.weight || item.candidate.account.weight || 1);
            totalWeight += w;
            const cur = (state!.get(item.candidate.account.id) ?? 0) + w;
            state!.set(item.candidate.account.id, cur);
            if (cur > bestCurrent) {
              bestCurrent = cur;
              bestIdx = idx;
            }
          });

          const winner = activePrimaryItems[bestIdx]!;
          state.set(winner.candidate.account.id, (state.get(winner.candidate.account.id) ?? 0) - totalWeight);
          if (!counterAdvanced) advanceRouteCounterOnce();

          orderedPrimary = [
            winner.candidate,
            ...activePrimaryItems.filter((_, idx) => idx !== bestIdx).map((x) => x.candidate),
          ];
          break;
        }
        case 'fill-first': {
          if (!counterAdvanced) advanceRouteCounterOnce();
          orderedPrimary = activePrimaryItems.map((x) => x.candidate);
          break;
        }
        case 'priority-failover': {
          if (!counterAdvanced) advanceRouteCounterOnce();
          orderedPrimary = [...activePrimaryItems]
            .sort((a, b) => a.candidate.account.priority - b.candidate.account.priority)
            .map((x) => x.candidate);
          break;
        }
        case 'least-loaded': {
          if (!counterAdvanced) advanceRouteCounterOnce();
          orderedPrimary = this.leastLoaded(activePrimaryItems.map(item => item.candidate));
          break;
        }
        case 'local-first': {
          if (!counterAdvanced) advanceRouteCounterOnce();
          const localOnes = activePrimaryItems
            .filter((x) => x.candidate.provider.isLocal)
            .map((x) => x.candidate);
          const cloudOnes = activePrimaryItems
            .filter((x) => !x.candidate.provider.isLocal)
            .map((x) => x.candidate);
          orderedPrimary = [...localOnes, ...cloudOnes];
          break;
        }
        default: {
          orderedPrimary = activePrimaryItems.map((x) => x.candidate);
        }
      }
    }

    // If any primary provider has prefer-off-peak active right now, boost those ahead of normal targets
    const hasPreferBoost = orderedPrimary.some(
      (c) => c.offPeakActive && c.provider.offPeak?.mode === 'prefer-off-peak'
    );
    if (hasPreferBoost && vapi.strategy !== 'alternating' && vapi.strategy !== 'round-robin') {
      const boosted = orderedPrimary.filter(
        (c) => c.offPeakActive && c.provider.offPeak?.mode === 'prefer-off-peak'
      );
      const rest = orderedPrimary.filter(
        (c) => !(c.offPeakActive && c.provider.offPeak?.mode === 'prefer-off-peak')
      );
      orderedPrimary = [...boosted, ...rest];
    }

    const result: RouteCandidate[] = [];
    const seenIds = new Set<string>();
    for (const c of [...activeGroups, ...orderedPrimary, ...unmatchedFallback, ...explicitFallbacks]) {
      if (seenIds.has(c.account.id)) continue;
      seenIds.add(c.account.id);
      result.push(c);
    }

    // Append enabled local model accounts as automatic spillover if fallbackToLocal is on
    if (vapi.fallbackToLocal) {
      for (const acc of accounts.values()) {
        if (seenIds.has(acc.id)) continue;
        const prov = providers.get(acc.providerId);
        if (!prov || !prov.isLocal || !prov.enabled || !acc.enabled) continue;
        const cand = buildCandidate(acc, null, true);
        if (cand && (!strict || hasExactModel(requestedModel, null, acc, prov))) {
          result.push(cand);
          seenIds.add(acc.id);
        }
      }
    }

    if (!result.length && (primaryItems.length || groupCandidates.length)) {
      skippedReasons?.push({ code: 'model_mismatch', message: 'No configured upstream matches this model namespace.' });
    }
    return result;
  }
}
