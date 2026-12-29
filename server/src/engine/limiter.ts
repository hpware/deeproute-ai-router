import type {
  Account,
  AccountRuntimeState,
  CircuitState,
  OffPeakSchedule,
  Provider,
  RateLimitConfig,
  VirtualApi,
} from '@deeproute/shared';
import type { GlobalSafetyConfig } from '../db/database.js';

function parseUtcMinutes(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

export function isValidUtcTime(hhmm: string): boolean {
  return parseUtcMinutes(hhmm) !== null;
}

/**
 * Checks whether `nowMs` (in UTC) falls inside an OffPeakSchedule window.
 * Supports overnight wrap-around windows such as DeepSeek's 16:30 -> 00:30 UTC.
 * Invalid times (e.g. "25:61") fail closed and return false.
 */
export function isOffPeakActive(schedule: OffPeakSchedule | undefined, nowMs = Date.now()): boolean {
  if (!schedule || !schedule.enabled || schedule.mode === 'always') return false;
  const start = parseUtcMinutes(schedule.startUtc);
  const end = parseUtcMinutes(schedule.endUtc);
  if (start === null || end === null) return false;
  if (start === end) return true;
  const d = new Date(nowMs);
  const nowMin = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (start < end) {
    return nowMin >= start && nowMin < end;
  }
  // Wraps across midnight UTC (e.g. 16:30 -> 00:30)
  return nowMin >= start || nowMin < end;
}

interface SecondSlot {
  epochSec: number;
  requests: number;
  tokens: number;
}

function providerMultiplier(offPeak: OffPeakSchedule | undefined, nowMs: number): number {
  return offPeak && isOffPeakActive(offPeak, nowMs) && offPeak.offPeakLimitMultiplier > 1
    ? offPeak.offPeakLimitMultiplier : 1;
}

class SlidingWindowCounter {
  private readonly slots: SecondSlot[] = Array.from({ length: 60 }, () => ({
    epochSec: 0,
    requests: 0,
    tokens: 0,
  }));
  private dayKey = -1;
  private dayRequests = 0;
  private dayTokens = 0;
  public activeConcurrency = 0;
  // Reservations stay live even across a sliding-window or UTC day boundary.
  public reservedTokens = 0;

  private ensureDay(nowMs: number): void {
    const key = Math.floor(nowMs / 86_400_000); // UTC day since the Unix epoch
    if (this.dayKey !== key) {
      this.dayKey = key;
      this.dayRequests = 0;
      this.dayTokens = 0;
    }
  }

  public recordRequest(nowMs = Date.now()): void {
    this.ensureDay(nowMs);
    const sec = Math.floor(nowMs / 1000);
    const slot = this.slots[sec % 60]!;
    if (slot.epochSec !== sec) {
      slot.epochSec = sec;
      slot.requests = 0;
      slot.tokens = 0;
    }
    slot.requests += 1;
    this.dayRequests += 1;
  }

  public recordTokens(tokens: number, nowMs = Date.now()): void {
    if (tokens <= 0) return;
    this.ensureDay(nowMs);
    const sec = Math.floor(nowMs / 1000);
    const slot = this.slots[sec % 60]!;
    if (slot.epochSec !== sec) {
      slot.epochSec = sec;
      slot.requests = 0;
      slot.tokens = 0;
    }
    slot.tokens += tokens;
    this.dayTokens += tokens;
  }

  public remainingTokens(tpm: number, tpd: number, nowMs: number): number {
    if (!tpm && !tpd) return Infinity;
    const used = this.snapshot(nowMs);
    return Math.min(tpm > 0 ? tpm - used.tpm : Infinity, tpd > 0 ? tpd - used.tpd : Infinity);
  }

  public snapshot(nowMs = Date.now()): {
    rpm: number;
    tpm: number;
    rpd: number;
    tpd: number;
    activeConcurrency: number;
  } {
    this.ensureDay(nowMs);
    const nowSec = Math.floor(nowMs / 1000);
    let rpm = 0;
    let tpm = 0;
    for (const slot of this.slots) {
      if (nowSec - slot.epochSec < 60 && slot.epochSec > 0) {
        rpm += slot.requests;
        tpm += slot.tokens;
      }
    }
    return {
      rpm,
      tpm: tpm + this.reservedTokens,
      rpd: this.dayRequests,
      tpd: this.dayTokens + this.reservedTokens,
      activeConcurrency: this.activeConcurrency,
    };
  }
}

interface AccountHealth {
  failureGen: number;
  counter: SlidingWindowCounter;
  circuitState: CircuitState;
  consecutiveFailures: number;
  cooldownUntil: number | null;
  circuitOpenedAt: number | null;
  lastError: string | null;
  emaLatencyMs: number | null;
  sessionRequests: number;
  sessionTokens: number;
}

export interface LimitCheckResult {
  allowed: boolean;
  reason?: string;
  retryAfterMs?: number;
}

export class SafetyLimiter {
  private readonly globalCounter = new SlidingWindowCounter();
  private readonly virtualApiCounters = new Map<string, SlidingWindowCounter>();
  private readonly providerCounters = new Map<string, SlidingWindowCounter>();
  private readonly accountHealth = new Map<string, AccountHealth>();

  private getOrCreateVapiCounter(vapiId: string): SlidingWindowCounter {
    let c = this.virtualApiCounters.get(vapiId);
    if (!c) {
      c = new SlidingWindowCounter();
      this.virtualApiCounters.set(vapiId, c);
    }
    return c;
  }

  private getOrCreateProviderCounter(providerId: string): SlidingWindowCounter {
    let c = this.providerCounters.get(providerId);
    if (!c) {
      c = new SlidingWindowCounter();
      this.providerCounters.set(providerId, c);
    }
    return c;
  }

  private getOrCreateAccountHealth(accountId: string): AccountHealth {
    let h = this.accountHealth.get(accountId);
    if (!h) {
      h = {
        counter: new SlidingWindowCounter(),
        failureGen: 0,
        circuitState: 'closed',
        consecutiveFailures: 0,
        cooldownUntil: null,
        circuitOpenedAt: null,
        lastError: null,
        emaLatencyMs: null,
        sessionRequests: 0,
        sessionTokens: 0,
      };
      this.accountHealth.set(accountId, h);
    }
    return h;
  }

  public remainingTokenBudget(
    config: GlobalSafetyConfig, route: VirtualApi, provider: Provider,
    account: Pick<Account, 'id' | 'limits'>, nowMs: number
  ): number {
    const mult = providerMultiplier(provider.offPeak, nowMs);
    return Math.min(
      this.globalCounter.remainingTokens(config.globalTpm, config.globalTpd, nowMs),
      this.getOrCreateVapiCounter(route.id).remainingTokens(route.limits.tpm, route.limits.tpd, nowMs),
      this.getOrCreateProviderCounter(provider.id).remainingTokens(
        Math.floor(provider.limits.tpm * mult), Math.floor(provider.limits.tpd * mult), nowMs
      ),
      this.getOrCreateAccountHealth(account.id).counter.remainingTokens(account.limits.tpm, account.limits.tpd, nowMs)
    );
  }

  public checkGlobal(config: GlobalSafetyConfig, nowMs = Date.now(), tokens = 1, retry = false): LimitCheckResult {
    if (config.globalKillSwitch) {
      return { allowed: false, reason: 'global_kill_switch_enabled' };
    }
    const snap = this.globalCounter.snapshot(nowMs);
    if (config.globalMaxConcurrency > 0 && snap.activeConcurrency >= config.globalMaxConcurrency) {
      return { allowed: false, reason: 'global_max_concurrency', retryAfterMs: 1000 };
    }
    if (!retry && config.globalRpm > 0 && snap.rpm >= config.globalRpm) {
      return { allowed: false, reason: 'global_rpm_exceeded', retryAfterMs: 5000 };
    }
    if (!retry && config.globalRpd && config.globalRpd > 0 && snap.rpd >= config.globalRpd) {
      return { allowed: false, reason: 'global_rpd_exceeded', retryAfterMs: 60_000 };
    }
    if (config.globalTpm > 0 && snap.tpm + tokens > config.globalTpm) {
      return { allowed: false, reason: 'global_tpm_exceeded', retryAfterMs: 10_000 };
    }
    if (config.globalTpd > 0 && snap.tpd + tokens > config.globalTpd) {
      return { allowed: false, reason: 'global_tpd_exceeded', retryAfterMs: 60_000 };
    }
    return { allowed: true };
  }

  public checkVirtualApi(
    vapiId: string,
    limits: RateLimitConfig,
    nowMs = Date.now(),
    tokens = 1,
    retry = false
  ): LimitCheckResult {
    const snap = this.getOrCreateVapiCounter(vapiId).snapshot(nowMs);
    if (limits.maxConcurrency > 0 && snap.activeConcurrency >= limits.maxConcurrency) {
      return { allowed: false, reason: 'route_max_concurrency', retryAfterMs: 1000 };
    }
    if (!retry && limits.rpm > 0 && snap.rpm >= limits.rpm) {
      return { allowed: false, reason: 'route_rpm_exceeded', retryAfterMs: 5000 };
    }
    if (!retry && limits.rpd > 0 && snap.rpd >= limits.rpd) {
      return { allowed: false, reason: 'route_rpd_exceeded', retryAfterMs: 60_000 };
    }
    if (limits.tpm > 0 && snap.tpm + tokens > limits.tpm) {
      return { allowed: false, reason: 'route_tpm_exceeded', retryAfterMs: 10_000 };
    }
    if (limits.tpd > 0 && snap.tpd + tokens > limits.tpd) {
      return { allowed: false, reason: 'route_tpd_exceeded', retryAfterMs: 60_000 };
    }
    return { allowed: true };
  }

  public checkProvider(
    providerId: string,
    limits: RateLimitConfig,
    offPeak?: OffPeakSchedule,
    nowMs = Date.now(),
    tokens = 1
  ): LimitCheckResult {
    const snap = this.getOrCreateProviderCounter(providerId).snapshot(nowMs);
    const mult = providerMultiplier(offPeak, nowMs);
    const scale = (cap: number) => (cap > 0 ? Math.floor(cap * mult) : 0);

    if (limits.maxConcurrency > 0 && snap.activeConcurrency >= limits.maxConcurrency) {
      return { allowed: false, reason: 'provider_max_concurrency', retryAfterMs: 1000 };
    }
    const rpmCap = scale(limits.rpm);
    if (rpmCap > 0 && snap.rpm >= rpmCap) {
      return { allowed: false, reason: 'provider_rpm_locked', retryAfterMs: 5000 };
    }
    const rpdCap = limits.rpd;
    if (rpdCap > 0 && snap.rpd >= rpdCap) {
      return { allowed: false, reason: 'provider_rpd_locked', retryAfterMs: 60_000 };
    }
    const tpmCap = scale(limits.tpm);
    if (tpmCap > 0 && snap.tpm + tokens > tpmCap) {
      return { allowed: false, reason: 'provider_tpm_locked', retryAfterMs: 10_000 };
    }
    const tpdCap = scale(limits.tpd);
    if (tpdCap > 0 && snap.tpd + tokens > tpdCap) {
      return { allowed: false, reason: 'provider_tpd_locked', retryAfterMs: 60_000 };
    }
    return { allowed: true };
  }

  public checkAccount(
    accountId: string,
    limits: RateLimitConfig,
    config: GlobalSafetyConfig,
    nowMs = Date.now(),
    tokens = 1
  ): LimitCheckResult {
    const h = this.getOrCreateAccountHealth(accountId);

    // Circuit breaker transition OPEN -> HALF-OPEN after cooldown
    if (h.circuitState === 'open') {
      const openedAt = h.circuitOpenedAt ?? nowMs;
      if (nowMs - openedAt >= config.circuitBreakerCooldownMs) {
        h.circuitState = 'half-open';
      } else {
        return {
          allowed: false,
          reason: 'circuit_open',
          retryAfterMs: config.circuitBreakerCooldownMs - (nowMs - openedAt),
        };
      }
    }

    // checkAccount and acquireRequest run synchronously. The reservation also
    // releases the probe slot on cancellation or a model-only rejection.
    if (h.circuitState === 'half-open' && h.counter.activeConcurrency > 0) {
      return { allowed: false, reason: 'circuit_probe_in_flight', retryAfterMs: 1000 };
    }
    if (h.cooldownUntil && h.cooldownUntil > nowMs) {
      return {
        allowed: false,
        reason: 'account_cooldown',
        retryAfterMs: h.cooldownUntil - nowMs,
      };
    }

    const snap = h.counter.snapshot(nowMs);
    if (limits.maxConcurrency > 0 && snap.activeConcurrency >= limits.maxConcurrency) {
      return { allowed: false, reason: 'account_max_concurrency', retryAfterMs: 1000 };
    }
    if (limits.rpm > 0 && snap.rpm >= limits.rpm) {
      return { allowed: false, reason: 'account_rpm_exceeded', retryAfterMs: 5000 };
    }
    if (limits.rpd > 0 && snap.rpd >= limits.rpd) {
      return { allowed: false, reason: 'account_rpd_exceeded', retryAfterMs: 60_000 };
    }
    if (limits.tpm > 0 && snap.tpm + tokens > limits.tpm) {
      return { allowed: false, reason: 'account_tpm_exceeded', retryAfterMs: 10_000 };
    }
    if (limits.tpd > 0 && snap.tpd + tokens > limits.tpd) {
      return { allowed: false, reason: 'account_tpd_exceeded', retryAfterMs: 60_000 };
    }

    return { allowed: true };
  }

  public acquireRequest(
    vapiId: string | null,
    accountId: string,
    providerId?: string | null,
    tokens = 0,
    retry = false
  ): () => void {
    const nowMs = Date.now();
    const acc = this.getOrCreateAccountHealth(accountId);
    const client = [this.globalCounter];
    if (vapiId) client.push(this.getOrCreateVapiCounter(vapiId));
    const upstream = [acc.counter];
    if (providerId) upstream.push(this.getOrCreateProviderCounter(providerId));

    if (!retry) {
      for (const counter of client) counter.recordRequest(nowMs);
    }
    for (const counter of upstream) counter.recordRequest(nowMs);
    acc.sessionRequests += 1;
    const counters = [...client, ...upstream];
    for (const counter of counters) {
      counter.activeConcurrency += 1;
      counter.reservedTokens += tokens;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const counter of counters) {
        counter.activeConcurrency -= 1;
        counter.reservedTokens -= tokens;
      }
    };
  }

  public failureGeneration(accountId: string): number {
    return this.getOrCreateAccountHealth(accountId).failureGen;
  }

  public isCoolingDown(accountId: string, nowMs: number): boolean {
    return (this.accountHealth.get(accountId)?.cooldownUntil ?? 0) > nowMs;
  }

  public recordUsage(
    vapiId: string | null,
    accountId: string,
    tokens: number,
    providerId?: string | null
  ): void {
    const nowMs = Date.now();
    if (tokens > 0) {
      this.globalCounter.recordTokens(tokens, nowMs);
      if (vapiId) {
        this.getOrCreateVapiCounter(vapiId).recordTokens(tokens, nowMs);
      }
      if (providerId) {
        this.getOrCreateProviderCounter(providerId).recordTokens(tokens, nowMs);
      }
    }

    const h = this.getOrCreateAccountHealth(accountId);
    if (tokens > 0) {
      h.counter.recordTokens(tokens, nowMs);
      h.sessionTokens += tokens;
    }
  }

  public recordSuccess(
    vapiId: string | null,
    accountId: string,
    tokens: number,
    latencyMs: number,
    providerId?: string | null,
    failureGen?: number
  ): void {
    this.recordUsage(vapiId, accountId, tokens, providerId);
    const h = this.getOrCreateAccountHealth(accountId);
    if (failureGen !== undefined && failureGen !== h.failureGen) return;
    h.circuitState = 'closed';
    h.consecutiveFailures = 0;
    h.cooldownUntil = null;
    h.circuitOpenedAt = null;
    h.lastError = null;
    h.emaLatencyMs =
      h.emaLatencyMs === null
        ? latencyMs
        : Math.round(h.emaLatencyMs * 0.7 + latencyMs * 0.3);
  }

  public recordFailure(
    accountId: string,
    config: GlobalSafetyConfig,
    opts: { statusCode?: number; retryAfterHeader?: string; errorMessage: string }
  ): void {
    const nowMs = Date.now();
    const h = this.getOrCreateAccountHealth(accountId);
    h.failureGen += 1;
    h.lastError = opts.errorMessage.slice(0, 300);

    if (opts.statusCode === 429) {
      const retryMs = parseRetryAfterMs(opts.retryAfterHeader) ?? config.rateLimitCooldownMs;
      h.cooldownUntil = Math.max(h.cooldownUntil ?? 0, nowMs + Math.max(1000, retryMs));
      return;
    }

    // Auth / quota exhaustion: apply longer cooldown so router skips immediately
    if (opts.statusCode === 401 || opts.statusCode === 402 || opts.statusCode === 403) {
      const cooldownMs = Math.max(config.rateLimitCooldownMs * 2, 120_000);
      h.cooldownUntil = Math.max(h.cooldownUntil ?? 0, nowMs + cooldownMs);
    }

    h.consecutiveFailures += 1;
    if (
      h.circuitState === 'half-open' ||
      h.consecutiveFailures >= Math.max(1, config.circuitBreakerThreshold)
    ) {
      h.circuitState = 'open';
      h.circuitOpenedAt = nowMs;
    }
  }

  public resetAccount(accountId: string): void {
    const h = this.accountHealth.get(accountId);
    if (!h) return;
    h.circuitState = 'closed';
    h.consecutiveFailures = 0;
    h.cooldownUntil = null;
    h.circuitOpenedAt = null;
    h.lastError = null;
  }

  public resetAllAccounts(): void {
    for (const id of this.accountHealth.keys()) {
      this.resetAccount(id);
    }
  }

  public getAccountRuntime(
    accountId: string,
    persistedRequests = 0,
    persistedTokens = 0
  ): AccountRuntimeState {
    const h = this.accountHealth.get(accountId);
    const nowMs = Date.now();
    if (!h) {
      return {
        activeConcurrency: 0,
        circuitState: 'closed',
        consecutiveFailures: 0,
        cooldownUntil: null,
        lastError: null,
        rpmUsed: 0,
        rpdUsed: 0,
        tpmUsed: 0,
        tpdUsed: 0,
        totalRequests: persistedRequests,
        totalTokens: persistedTokens,
        emaLatencyMs: null,
      };
    }
    const snap = h.counter.snapshot(nowMs);
    return {
      activeConcurrency: snap.activeConcurrency,
      circuitState: h.circuitState,
      consecutiveFailures: h.consecutiveFailures,
      cooldownUntil: h.cooldownUntil && h.cooldownUntil > nowMs ? h.cooldownUntil : null,
      lastError: h.lastError,
      rpmUsed: snap.rpm,
      rpdUsed: snap.rpd,
      tpmUsed: snap.tpm,
      tpdUsed: snap.tpd,
      totalRequests: Math.max(persistedRequests, h.sessionRequests),
      totalTokens: Math.max(persistedTokens, h.sessionTokens),
      emaLatencyMs: h.emaLatencyMs,
    };
  }

  public getGlobalRuntime(): {
    rpmUsed: number;
    tpmUsed: number;
    rpdUsed: number;
    tpdUsed: number;
    activeConcurrency: number;
  } {
    const snap = this.globalCounter.snapshot();
    return {
      rpmUsed: snap.rpm,
      tpmUsed: snap.tpm,
      rpdUsed: snap.rpd,
      tpdUsed: snap.tpd,
      activeConcurrency: snap.activeConcurrency,
    };
  }
}

export function parseRetryAfterMs(header?: string): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - Date.now();
    return diff > 0 ? diff : null;
  }
  return null;
}
