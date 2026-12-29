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
import { quotaSkipReason, type QuotaMonitor } from './quota.js';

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

function isProviderModelMatch(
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
  const lower = req.toLowerCase();
  if (lower.startsWith('@cf/')) return provider.preset === 'cloudflare';
  if (lower.startsWith('openrouter/')) return provider.preset === 'openrouter';
  if (lower.endsWith(':free')) {
    return (
      provider.preset === 'openrouter' ||
      provider.preset === 'vultr' ||
      provider.preset === 'numes'
    );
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
  const lower = requestedModel.trim().toLowerCase();
  return lower.startsWith('@cf/') || lower.endsWith(':free') || lower.startsWith('openrouter/');
}

/**
 * Whether an unmatched provider is still a plausible fallback after other providers in the
 * same pool explicitly matched `requestedModel`. Providers whose fetched catalog already
 * excludes the model (or single-vendor endpoints like OpenAI/Anthropic/Cloudflare) are skipped
 * so a 429 on the true owner never sprays unrelated providers and hides the real error.
 */
function canServeAsUnmatchedFallback(provider: Provider): boolean {
  if (provider.discoveredModels.length > 0) return false;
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
    this.counterFlushTimer = setInterval(() => this.flushCounters(), 1000);
    this.counterFlushTimer.unref();
  }

  private routingSnapshot() {
    const { writes, version } = this.readVersion.get() as { writes: number; version: number };
    if (this.snapshot?.writes === writes && this.snapshot.version === version) return this.snapshot;
    const snapshot = {
      writes,
      version,
      providers: new Map(this.store.listProviders().map(p => [p.id, p])),
      accounts: new Map(this.store.listAccounts().map(a => [a.id, a])),
      egressMap: new Map(this.store.listEgressProfiles().map(e => [e.id, e])),
      groups: new Map(this.store.listSubscriptionGroups().map(g => [g.id, g])),
    };
    // A rollback does not undo total_changes. Never cache uncommitted rows.
    if (!this.store.db.isTransaction) this.snapshot = snapshot;
    return snapshot;
  }

  public flushCounters(): void {
    if (this.dirtyCounters.size === 0) return;
    const ids = Array.from(this.dirtyCounters);
    this.dirtyCounters.clear();
    const stmt = this.store.db.prepare('UPDATE virtual_apis SET request_counter = ? WHERE id = ?');
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of ids) {
        const val = this.routeCounters.get(id);
        if (val !== undefined) {
          stmt.run(val, id);
        }
      }
      this.store.db.exec('COMMIT');
    } catch {
      this.store.db.exec('ROLLBACK');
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
  public resolveAttemptEgress(vapi: VirtualApi, candidate: RouteCandidate): EgressProfile | null {
    if (!candidate.useEgressPool) {
      return candidate.egressProfile;
    }
    const { egressMap } = this.routingSnapshot();
    return this.nextEgressFromPool(vapi, egressMap) ?? candidate.egressProfile;
  }

  private resolveUpstreamModel(
    requestedModel: string,
    target: VirtualApiTarget | null,
    account: AccountRecord,
    provider: Provider
  ): string {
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
    return provider.defaultModel || stripped || requestedModel;
  }

  private providerAllowedByPrivacy(provider: Provider, effectiveMode: PrivacyMode): boolean {
    if (provider.isLocal) return true;
    if (effectiveMode === 'no-training') {
      return !provider.dataPolicy.trainsOnData;
    }
    if (effectiveMode === 'zdr-only') {
      return !provider.dataPolicy.trainsOnData && !provider.dataPolicy.storesData;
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
    skippedReasons?: string[]
  ): RouteCandidate[] {
    const { providers, accounts, egressMap, groups } = this.routingSnapshot();

    // Per-request privacy hint via model suffix (e.g. deepseek-v4.1-flash-private / -no-train)
    const requestRequiresNoTrain = /-(no-train|private)$/i.test(requestedModel);
    const effectivePrivacy: PrivacyMode =
      vapi.privacyMode === 'zdr-only'
        ? 'zdr-only'
        : vapi.privacyMode === 'no-training' || requestRequiresNoTrain
          ? 'no-training'
          : 'any';

    const buildCandidate = (
      account: AccountRecord,
      target: VirtualApiTarget | null,
      isFallback: boolean,
      group?: SubscriptionGroup | null
    ): RouteCandidate | null => {
      if (!account.enabled) return null;
      const provider = providers.get(account.providerId);
      if (!provider || !provider.enabled) return null;

      // Enforce data privacy & training lock
      if (!this.providerAllowedByPrivacy(provider, effectivePrivacy)) {
        return null;
      }

      // Enforce off-peak window lock
      const offPeakActive = isOffPeakActive(provider.offPeak, nowMs);
      if (provider.offPeak?.enabled && provider.offPeak.mode === 'off-peak-only' && !offPeakActive) {
        return null;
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
            return null;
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
            return null;
          }
          useEgressPool = true;
          if (account.egressProfileId && (!directDisabled || account.egressProfileId !== 'egress_direct')) {
            const fallbackPinned = egressMap.get(account.egressProfileId);
            if (fallbackPinned && fallbackPinned.enabled) {
              egressProfile = fallbackPinned;
            }
          }
        } else if (directDisabled) {
          // Direct (Host IP) is turned off: automatically rotate across all enabled
          // non-direct NIC/VPN/SOCKS5 exits, or fail closed if none are enabled.
          const hasNonDirectExit = Array.from(egressMap.values()).some(
            (e) => e.id !== 'egress_direct' && e.enabled
          );
          if (!hasNonDirectExit) {
            return null;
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
      if (quota?.exhausted) {
        const reason = quotaSkipReason(quota, nowMs);
        if (reason) {
          skippedReasons?.push(`Account "${account.label}" skipped: ${reason}`);
          return null;
        }
      }

      return {
        account,
        provider,
        quotaPercent: quota?.maxPercent,
        egressProfile,
        useEgressPool,
        upstreamModel: this.resolveUpstreamModel(requestedModel, target, account, provider),
        isFallback,
        offPeakActive,
        groupId: group?.id ?? null,
        groupName: group?.name ?? null,
        groupSessionAffinity: group?.sessionAffinity ?? false,
        groupSessionTtlSec: group?.sessionAffinityTtlSec ?? 1800,
        groupCooldownMs: group && group.cooldownSec > 0 ? group.cooldownSec * 1000 : 0,
      };
    };

    // 1. Resolve attached Subscription Groups (Claude Subs, GPT Subs, etc.) matching requestedModel
    const groupCandidates: RouteCandidate[] = [];
    const configuredGroupIds = vapi.groupIds ?? [];
    const attachedGroups = configuredGroupIds
      .map((id) => groups.get(id))
      .filter((g): g is SubscriptionGroup => Boolean(g && g.enabled));

    let counterAdvanced = false;
    const advanceRouteCounterOnce = (): number => {
      counterAdvanced = true;
      return this.nextCounter(vapi);
    };

    const isCatchAllGroup = (g: SubscriptionGroup): boolean =>
      g.modelPatterns.length === 0 ||
      g.modelPatterns.every((p) => {
        const t = p.trim();
        return !t || t === '*';
      });

    if (attachedGroups.length > 0) {
      const specificMatches = attachedGroups.filter(
        (g) => !isCatchAllGroup(g) && matchesGroupModelPatterns(requestedModel, g.modelPatterns)
      );
      const catchAllMatches = attachedGroups.filter((g) => isCatchAllGroup(g));
      const matchedGroups = specificMatches.length > 0 ? specificMatches : catchAllMatches;

      for (const grp of matchedGroups) {
        const members: RouteCandidate[] = [];
        for (const accId of grp.accountIds) {
          const acc = accounts.get(accId);
          if (!acc) continue;
          const cand = buildCandidate(acc, null, false, grp);
          if (cand) members.push(cand);
        }
        if (members.length === 0) continue;

        let orderedMembers: RouteCandidate[];
        switch (grp.strategy) {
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
      if (groupCandidates.length > 0) {
        advanceRouteCounterOnce();
      }
    }

    // Only auto-expand to all enabled accounts when the Virtual API has NO explicit targets
    // AND NO configured groupIds (even if those groups are currently disabled/deleted!).
    let configuredTargets: VirtualApiTarget[] = [...vapi.targets].sort((a, b) => a.order - b.order);
    if (configuredTargets.length === 0 && configuredGroupIds.length === 0) {
      const enabledAccounts = Array.from(accounts.values()).filter((a) => {
        const p = providers.get(a.providerId);
        return a.enabled && p && p.enabled;
      });
      const cloudAccounts = enabledAccounts.filter((a) => !providers.get(a.providerId)?.isLocal);
      const sourceList = cloudAccounts.length > 0 ? cloudAccounts : enabledAccounts;
      configuredTargets = sourceList.map((a, i) => ({
        accountId: a.id,
        weight: a.weight,
        order: i,
        fallbackOnly: false,
      }));
    }

    const primaryItems: Array<{ target: VirtualApiTarget; candidate: RouteCandidate }> = [];
    const explicitFallbacks: RouteCandidate[] = [];

    for (const target of configuredTargets) {
      const acc = accounts.get(target.accountId);
      if (!acc) continue;
      const cand = buildCandidate(acc, target, Boolean(target.fallbackOnly));
      if (!cand) continue;
      if (target.fallbackOnly) {
        explicitFallbacks.push(cand);
      } else {
        primaryItems.push({ target, candidate: cand });
      }
    }

    let orderedPrimary: RouteCandidate[] = [];

    // When a mixed-provider pool has candidates that explicitly host/map requestedModel
    // (via discoveredModels, modelMap, or provider namespace like @cf/* or *:free),
    // route across the matching candidates first before falling back to unmatched providers.
    let activePrimaryItems = primaryItems;
    let unmatchedFallback: RouteCandidate[] = [];
    if (primaryItems.length > 0 && requestedModel) {
      const matched = primaryItems.filter((item) =>
        isProviderModelMatch(requestedModel, item.target, item.candidate.account, item.candidate.provider)
      );
      if (matched.length > 0 && matched.length < primaryItems.length) {
        activePrimaryItems = matched;
        if (!isStrictlyNamespacedModel(requestedModel)) {
          const matchedIds = new Set(matched.map((m) => m.candidate.account.id));
          unmatchedFallback = primaryItems
            .filter(
              (item) =>
                !matchedIds.has(item.candidate.account.id) &&
                canServeAsUnmatchedFallback(item.candidate.provider)
            )
            .map((item) => item.candidate);
        }
      } else if (matched.length === 0 && isStrictlyNamespacedModel(requestedModel)) {
        // Never spray strictly namespaced models (@cf/*, *:free, openrouter/*)
        // to unrelated providers (e.g. Groq/OpenAI) when their owning provider was
        // filtered out by privacyMode, off-peak lock, or disabled state.
        activePrimaryItems = [];
      }
    }

    if (activePrimaryItems.length > 0) {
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
    for (const c of [...groupCandidates, ...orderedPrimary, ...unmatchedFallback, ...explicitFallbacks]) {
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
        if (cand) {
          result.push(cand);
          seenIds.add(acc.id);
        }
      }
    }

    return result;
  }
}
