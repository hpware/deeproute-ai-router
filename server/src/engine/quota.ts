import http from 'node:http';
import https from 'node:https';
import { z } from 'zod';
import type { AccountUpstreamQuota, Provider, QuotaWindowStatus } from '@deeproute/shared';
import type { AccountRecord, RouterDatabase } from '../db/database.js';
import type { EgressManager } from './egress.js';
import { resolveProviderBaseUrl } from './local.js';

const windows = ['rolling', 'weekly', 'monthly'] as const;
const windowNames = { rolling: '5h rolling', weekly: 'weekly', monthly: 'monthly' };
type UsageWindows = Pick<AccountUpstreamQuota, (typeof windows)[number]>;
type QuotaResult = { accountId: string; label: string; quota: AccountUpstreamQuota };

function isOpenCodeHost(host: string): boolean {
  return host === 'opencode.ai' || host.endsWith('.opencode.ai');
}

function supportsUsage(account: AccountRecord, provider: Provider | null): provider is Provider {
  if (!provider || !account.apiKey.trim()) return false;
  if (provider.preset === 'opencode-go') return true;
  return isOpenCodeHost(URL.parse(provider.baseUrl)?.hostname ?? '');
}

function usageUrls(account: AccountRecord, provider: Provider): string[] {
  const base = resolveProviderBaseUrl(provider.baseUrl, account.externalAccountId);
  const url = new URL(base);
  url.pathname += url.pathname.endsWith('/') ? 'usage' : '/usage';
  if (!isOpenCodeHost(url.hostname)) return [url.href];
  return [...new Set([
    'https://opencode.ai/inference/go/v1/usage',
    url.href,
    `${url.origin}/zen/go/v1/usage`,
  ])];
}

const windowSchema = z
  .object({
    status: z.enum(['ok', 'rate-limited', 'unknown']).optional().catch('unknown'),
    percent: z.number().finite().optional(),
    resetsAt: z
      .string()
      .datetime({ offset: true })
      .refine(s => Number.isFinite(Date.parse(s)))
      .nullable()
      .catch(null)
      .optional(),
  })
  .refine(
    w => typeof w.percent === 'number' || w.status === 'ok' || w.status === 'rate-limited',
    { message: 'Window must include percent or status' }
  )
  .transform((w): QuotaWindowStatus => ({
    status: w.status ?? 'unknown',
    percent: Math.max(0, Math.min(100, w.percent ?? 0)),
    resetsAt: w.resetsAt ?? null,
  }))
  .nullable()
  .default(null);

const usageSchema = z.object({
  rolling: windowSchema,
  weekly: windowSchema,
  monthly: windowSchema,
});

function parseUsage(body: string): UsageWindows {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error('Invalid JSON from OpenCode Go usage endpoint.');
  }
  const data = payload && typeof payload === 'object' && 'usage' in payload ? payload.usage : payload;
  const parsed = usageSchema.safeParse(data);
  if (!parsed.success || windows.every(key => parsed.data[key] === null)) {
    throw new Error('Invalid OpenCode Go usage response.');
  }
  return parsed.data;
}

function isExhausted(window: QuotaWindowStatus, now: number): boolean {
  return (window.status === 'rate-limited' || window.percent >= 100) &&
    (!window.resetsAt || Date.parse(window.resetsAt) > now);
}

function quotaState(usage: UsageWindows, now: number) {
  let maxPercent = 0;
  let exhausted = false;
  let nextResetAt: string | null = null;
  for (const key of windows) {
    const window = usage[key];
    if (!window || (window.resetsAt && Date.parse(window.resetsAt) <= now)) continue;
    maxPercent = Math.max(maxPercent, window.percent);
    if (!isExhausted(window, now)) continue;
    exhausted = true;
    const reset = window.resetsAt;
    if (reset && (!nextResetAt || Date.parse(reset) < Date.parse(nextResetAt))) nextResetAt = reset;
  }
  return { exhausted, nextResetAt, maxPercent };
}

export function quotaSkipReason(quota: AccountUpstreamQuota, now: number): string | null {
  if (!quota.exhausted || (!quota.nextResetAt && now - Date.parse(quota.fetchedAt) >= 300_000)) {
    return null;
  }
  const reasons: string[] = [];
  for (const key of windows) {
    const window = quota[key];
    if (!window || !isExhausted(window, now)) continue;
    const reset = window.resetsAt ? `, resets ${window.resetsAt}` : '';
    reasons.push(`${windowNames[key]} ${window.percent}%${reset}`);
  }
  return `OpenCode Go quota exhausted (${reasons.join('; ')})`;
}

function requestUsage(url: URL, agent: http.Agent, headers: Record<string, string>, signal: AbortSignal) {
  if (signal.aborted) {
    return Promise.reject(new Error('OpenCode Go usage check aborted.'));
  }
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise<string | null>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => {
      const err = new Error('OpenCode Go usage check timed out or aborted.');
      finish(() => {
        request.destroy(err);
        reject(err);
      });
    };
    const request = transport.get(url, { agent, headers, signal }, res => {
      const status = res.statusCode ?? 500;
      res.on('error', (err) => finish(() => reject(err)));
      res.once('aborted', () => finish(() => reject(new Error('OpenCode Go usage response aborted.'))));
      if (status < 200 || status >= 300) {
        res.resume();
        if (status === 404) finish(() => resolve(null));
        else finish(() => reject(new Error(`OpenCode Go usage check returned HTTP ${status}.`)));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > 256 * 1024) {
          const err = new Error('OpenCode Go usage response too large.');
          finish(() => {
            request.destroy(err);
            reject(err);
          });
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => finish(() => resolve(Buffer.concat(chunks).toString('utf8'))));
    });
    request.on('error', (err) => finish(() => reject(err)));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

export class QuotaMonitor {
  private readonly cache = new Map<string, {
    account: AccountRecord;
    baseUrl: string;
    quota: AccountUpstreamQuota;
  }>();
  private readonly inFlight = new Map<string, Promise<AccountUpstreamQuota | null>>();
  private readonly notifiedAt = new Map<string, number>();
  private readonly shutdown = new AbortController();
  private timer?: NodeJS.Timeout;

  constructor(private readonly store: RouterDatabase, private readonly egress: EgressManager) {}

  // Routing can supply its existing snapshot to avoid a database read per candidate.
  public getQuota(accountId: string, now = Date.now(), account?: AccountRecord, provider?: Provider) {
    const cached = this.cache.get(accountId);
    if (!cached) return null;
    const current = account ?? this.store.getAccount(accountId);
    const upstream = provider ?? (current && this.store.getProvider(current.providerId));
    if (!current || !supportsUsage(current, upstream) || cached.baseUrl !== upstream.baseUrl ||
        cached.account.providerId !== current.providerId || cached.account.apiKey !== current.apiKey ||
        cached.account.externalAccountId !== current.externalAccountId) {
      this.cache.delete(accountId);
      this.notifiedAt.delete(accountId);
      return null;
    }
    const { quota } = cached;
    return { ...quota, ...quotaState(quota, now) };
  }

  private async fetchUsage(account: AccountRecord, provider: Provider): Promise<UsageWindows> {
    let profile = null;
    if (!provider.isLocal) {
      const pin = account.egressProfileId;
      if (pin && pin !== 'egress_direct') {
        profile = this.store.getEgressProfile(pin);
        if (!profile?.enabled) {
          throw new Error('Pinned egress profile is disabled or missing — usage check blocked (fail-closed).');
        }
        if (this.store.getUnavailableManagedEgressIds().has(profile.id)) {
          throw new Error('Pinned egress profile is disconnected — usage check blocked (fail-closed).');
        }
      } else if (this.store.getEgressProfile('egress_direct')?.enabled === false) {
        throw new Error('Direct egress is disabled — usage check blocked (fail-closed).');
      }
    }
    const headers = {
      ...provider.defaultHeaders,
      ...account.customHeaders,
      Authorization: `Bearer ${account.apiKey.trim()}`,
      Accept: 'application/json',
    };
    const signal = AbortSignal.any([this.shutdown.signal, this.egress.signal, AbortSignal.timeout(10_000)]);
    for (const href of usageUrls(account, provider)) {
      if (signal.aborted) {
        throw new Error('OpenCode Go usage check timed out or aborted.');
      }
      const url = new URL(href);
      const lease = this.egress.acquireRequestAgent(profile, url, { signal, timeoutMs: 10_000 });
      try {
        const body = await requestUsage(url, lease.agent, headers, signal);
        if (body !== null) return parseUsage(body);
      } finally {
        lease.release();
      }
    }
    throw new Error('OpenCode Go usage endpoint not found (HTTP 404).');
  }

  private async refresh(account: AccountRecord, provider: Provider): Promise<AccountUpstreamQuota | null> {
    let usage: UsageWindows;
    let previousFetchedAt: string | undefined;
    let error: string | null = null;
    try {
      usage = await this.fetchUsage(account, provider);
    } catch (err) {
      const previous = this.getQuota(account.id, Date.now(), account, provider);
      previousFetchedAt = previous?.fetchedAt;
      usage = {
        rolling: previous?.rolling ?? null,
        weekly: previous?.weekly ?? null,
        monthly: previous?.monthly ?? null,
      };
      error = err instanceof Error ? err.message : 'OpenCode Go usage check failed.';
    }
    if (this.shutdown.signal.aborted) return null;
    const now = Date.now();
    const quota: AccountUpstreamQuota = {
      source: 'opencode-go',
      ...usage,
      ...quotaState(usage, now),
      fetchedAt: previousFetchedAt ?? new Date(now).toISOString(),
      error,
    };
    this.cache.set(account.id, { account, baseUrl: provider.baseUrl, quota });
    // Discard responses for deleted accounts or credentials rotated during the request.
    return this.getQuota(account.id);
  }

  public refreshAccount(accountId: string): Promise<AccountUpstreamQuota | null> {
    const pending = this.inFlight.get(accountId);
    if (pending) return pending;
    if (this.shutdown.signal.aborted) return Promise.resolve(null);
    const account = this.store.getAccount(accountId);
    const provider = account && this.store.getProvider(account.providerId);
    if (!account || !supportsUsage(account, provider)) {
      this.cache.delete(accountId);
      this.notifiedAt.delete(accountId);
      return Promise.resolve(null);
    }
    const task = this.refresh(account, provider).finally(() => this.inFlight.delete(accountId));
    this.inFlight.set(accountId, task);
    return task;
  }

  public async refreshAll(minAgeMs = 0): Promise<QuotaResult[]> {
    if (this.shutdown.signal.aborted) return [];
    const egressSignal = this.egress.signal;
    const now = Date.now();
    const providers = new Map(this.store.listProviders().map(p => [p.id, p]));
    const accounts = this.store.listAccounts();
    const live = new Set(accounts.map(a => a.id));
    for (const id of this.cache.keys()) {
      if (!live.has(id)) {
        this.cache.delete(id);
        this.notifiedAt.delete(id);
      }
    }
    const eligible = accounts.filter(account => {
      const provider = providers.get(account.providerId);
      if (!account.enabled || !provider?.enabled || !supportsUsage(account, provider)) return false;
      const cached = this.getQuota(account.id, now, account, provider);
      return !minAgeMs || !cached || now - Date.parse(cached.fetchedAt) >= minAgeMs;
    });
    const results: QuotaResult[] = [];
    for (let i = 0; i < eligible.length && !this.shutdown.signal.aborted && !egressSignal.aborted; i += 4) {
      const batch = eligible.slice(i, i + 4);
      const quotas = await Promise.all(batch.map(a => this.refreshAccount(a.id)));
      batch.forEach(({ id: accountId, label }, index) => {
        const quota = quotas[index];
        if (quota) results.push({ accountId, label, quota });
      });
    }
    return results;
  }

  public notifyRateLimited(accountId: string): void {
    const now = Date.now();
    const previous = this.notifiedAt.get(accountId);
    if (previous !== undefined && now - previous < 15_000) return;
    this.notifiedAt.set(accountId, now);
    void this.refreshAccount(accountId).catch(() => {});
  }

  public startBackgroundPolling(intervalMs = 120_000): void {
    if (this.timer || intervalMs <= 0 || this.shutdown.signal.aborted) return;
    let running = false;
    const poll = () => {
      if (running) return;
      running = true;
      void this.refreshAll(intervalMs).catch(() => {}).finally(() => {
        running = false;
        // Count from completion, otherwise network latency makes every other tick too early.
        this.timer?.refresh();
      });
    };
    this.timer = setInterval(poll, intervalMs);
    this.timer.unref();
    poll();
  }

  public stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.shutdown.abort();
    this.cache.clear();
    this.notifiedAt.clear();
  }
}
