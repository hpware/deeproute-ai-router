import type { AnalyticsOverview, EgressBreakdown, ProviderBreakdown, UsageBucket } from '@deeproute/shared';
import type { RouterDatabase } from './database.js';
import type { SafetyLimiter } from '../engine/limiter.js';

export interface TelemetryEvent {
  requestId: string;
  timestamp: string;
  virtualApiId: string | null;
  virtualApiSlug: string | null;
  providerId: string | null;
  providerName: string | null;
  accountId: string | null;
  accountLabel: string | null;
  egressProfileId: string | null;
  egressName: string | null;
  requestedModel: string;
  upstreamModel: string | null;
  statusCode: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
  ttftMs: number | null;
  stream: boolean;
  attempts: number;
  failoverReason: string | null;
  errorMessage: string | null;
  isLocal: boolean;
}

const BILLION_TOKENS = 1_000_000_000;
/** Ceiling on unflushed events while the database is unwritable; the oldest are dropped first. */
const MAX_BUFFERED_EVENTS = 10_000;
/** After a failed flush, the hot path waits this long before trying again (each try can block on busy_timeout). */
const RETRY_BACKOFF_MS = 1000;

function toHourBucket(iso: string): string {
  // Truncate ISO timestamp to hourly bucket: YYYY-MM-DDTHH:00:00.000Z
  return `${iso.slice(0, 13)}:00:00.000Z`;
}

/**
 * High-throughput batched telemetry sink designed for 1B+ token workloads.
 * Hot-path routing pushes events in O(1) without touching disk; a background
 * flush writes all pending rollups & logs inside a single WAL transaction.
 */
export class TelemetryService {
  private readonly queue: TelemetryEvent[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushCount = 0;
  private retryAfter = 0;

  constructor(
    private readonly store: RouterDatabase,
    private readonly limiter: SafetyLimiter,
    flushIntervalMs = 1000
  ) {
    if (flushIntervalMs > 0) {
      this.timer = setInterval(() => {
        this.flush();
      }, flushIntervalMs);
      this.timer.unref();
    }
  }

  public record(event: TelemetryEvent): void {
    this.queue.push(event);
    this.trimQueue();
    if (this.queue.length >= 250 && Date.now() >= this.retryAfter) {
      this.flush();
    }
  }

  private trimQueue(): void {
    const excess = this.queue.length - MAX_BUFFERED_EVENTS;
    if (excess > 0) this.queue.splice(0, excess);
  }

  /** Never throws: it runs from a timer, where an exception would crash the process. */
  public flush(): void {
    if (this.queue.length === 0) return;
    const batch = this.queue.splice(0, this.queue.length);
    try {
      this.writeBatch(batch);
      this.retryAfter = 0;
    } catch (err) {
      this.queue.unshift(...batch);
      this.trimQueue();
      this.retryAfter = Date.now() + RETRY_BACKOFF_MS;
      console.error(`Telemetry flush failed; ${this.queue.length} event(s) requeued:`, err);
    }
  }

  private writeBatch(batch: TelemetryEvent[]): void {
    const db = this.store.db;

    const insertLog = db.prepare(
      `INSERT INTO request_logs
      (request_id, timestamp, virtual_api_id, virtual_api_slug, provider_id, provider_name,
       account_id, account_label, egress_profile_id, egress_name, requested_model, upstream_model,
       status_code, prompt_tokens, completion_tokens, total_tokens, latency_ms, ttft_ms,
       stream, attempts, failover_reason, error_message, is_local)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    const upsertBucket = db.prepare(
      `INSERT INTO usage_buckets
      (bucket_ts, provider_id, egress_profile_id, requests, errors, failovers,
       prompt_tokens, completion_tokens, total_tokens, latency_sum_ms)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bucket_ts, provider_id, egress_profile_id) DO UPDATE SET
        requests = requests + 1,
        errors = errors + excluded.errors,
        failovers = failovers + excluded.failovers,
        prompt_tokens = prompt_tokens + excluded.prompt_tokens,
        completion_tokens = completion_tokens + excluded.completion_tokens,
        total_tokens = total_tokens + excluded.total_tokens,
        latency_sum_ms = latency_sum_ms + excluded.latency_sum_ms`
    );

    const updateAllTime = db.prepare(
      `UPDATE all_time_stats SET
        total_requests = total_requests + ?,
        total_prompt_tokens = total_prompt_tokens + ?,
        total_completion_tokens = total_completion_tokens + ?,
        total_tokens = total_tokens + ?
       WHERE id = 1`
    );

    const updateAccount = db.prepare(
      `UPDATE accounts SET
        total_requests = total_requests + 1,
        total_tokens = total_tokens + ?
       WHERE id = ?`
    );

    const updateVirtualApi = db.prepare(
      `UPDATE virtual_apis SET
        total_requests = total_requests + 1,
        total_tokens = total_tokens + ?
       WHERE id = ?`
    );

    let batchPrompt = 0;
    let batchCompletion = 0;
    let batchTotal = 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const e of batch) {
        const isError = e.statusCode >= 400 ? 1 : 0;
        const failovers = Math.max(0, e.attempts - 1);
        batchPrompt += e.promptTokens;
        batchCompletion += e.completionTokens;
        batchTotal += e.totalTokens;

        insertLog.run(
          e.requestId,
          e.timestamp,
          e.virtualApiId,
          e.virtualApiSlug,
          e.providerId,
          e.providerName,
          e.accountId,
          e.accountLabel,
          e.egressProfileId,
          e.egressName,
          e.requestedModel,
          e.upstreamModel,
          e.statusCode,
          e.promptTokens,
          e.completionTokens,
          e.totalTokens,
          e.latencyMs,
          e.ttftMs,
          e.stream ? 1 : 0,
          e.attempts,
          e.failoverReason,
          e.errorMessage,
          e.isLocal ? 1 : 0
        );

        upsertBucket.run(
          toHourBucket(e.timestamp),
          e.providerId ?? '_none',
          e.egressProfileId ?? '_direct',
          isError,
          failovers,
          e.promptTokens,
          e.completionTokens,
          e.totalTokens,
          e.latencyMs
        );

        if (e.accountId) {
          updateAccount.run(e.totalTokens, e.accountId);
        }
        if (e.virtualApiId) {
          updateVirtualApi.run(e.totalTokens, e.virtualApiId);
        }
      }

      updateAllTime.run(batch.length, batchPrompt, batchCompletion, batchTotal);

      // Periodically prune request_logs to keep database lean at billion-token scale
      this.flushCount += 1;
      if (this.flushCount % 20 === 0) {
        const retention = Math.max(1000, this.store.getGlobalConfig().logRetentionRows);
        db.prepare(
          `DELETE FROM request_logs WHERE id <= (
            SELECT id FROM request_logs ORDER BY id DESC LIMIT 1 OFFSET ?
          )`
        ).run(retention);
      }

      db.exec('COMMIT');
    } catch (err) {
      // SQLite may already have rolled back (e.g. disk full); keep the original error.
      try {
        db.exec('ROLLBACK');
      } catch {
        // No transaction left to roll back
      }
      throw err;
    }
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.flush();
  }

  public getOverview(hours = 24): AnalyticsOverview {
    this.flush();
    const db = this.store.db;
    const allTime = this.store.getAllTimeStats();
    const globalConfig = this.store.getGlobalConfig();
    const sinceIso = new Date(Date.now() - Math.max(1, hours) * 3600_000).toISOString();

    const bucketRows = db
      .prepare(
        `SELECT bucket_ts,
                SUM(requests) AS requests,
                SUM(errors) AS errors,
                SUM(failovers) AS failovers,
                SUM(prompt_tokens) AS prompt_tokens,
                SUM(completion_tokens) AS completion_tokens,
                SUM(total_tokens) AS total_tokens,
                SUM(latency_sum_ms) AS latency_sum_ms
         FROM usage_buckets
         WHERE bucket_ts >= ?
         GROUP BY bucket_ts
         ORDER BY bucket_ts ASC`
      )
      .all(sinceIso) as Record<string, unknown>[];

    let req24h = 0;
    let err24h = 0;
    let fail24h = 0;
    let latSum24h = 0;

    const buckets: UsageBucket[] = bucketRows.map((r) => {
      const req = Number(r.requests ?? 0);
      const err = Number(r.errors ?? 0);
      const fail = Number(r.failovers ?? 0);
      const latSum = Number(r.latency_sum_ms ?? 0);
      req24h += req;
      err24h += err;
      fail24h += fail;
      latSum24h += latSum;
      return {
        bucketTs: String(r.bucket_ts),
        requests: req,
        errors: err,
        failovers: fail,
        promptTokens: Number(r.prompt_tokens ?? 0),
        completionTokens: Number(r.completion_tokens ?? 0),
        totalTokens: Number(r.total_tokens ?? 0),
        avgLatencyMs: req > 0 ? Math.round(latSum / req) : 0,
      };
    });

    const providerRows = db
      .prepare(
        `SELECT u.provider_id,
                COALESCE(p.name, u.provider_id) AS provider_name,
                COALESCE(p.is_local, 0) AS is_local,
                SUM(u.requests) AS requests,
                SUM(u.errors) AS errors,
                SUM(u.total_tokens) AS total_tokens,
                SUM(u.latency_sum_ms) AS latency_sum_ms
         FROM usage_buckets u
         LEFT JOIN providers p ON p.id = u.provider_id
         WHERE u.provider_id != '_none'
         GROUP BY u.provider_id
         ORDER BY total_tokens DESC`
      )
      .all() as Record<string, unknown>[];

    const byProvider: ProviderBreakdown[] = providerRows.map((r) => {
      const req = Number(r.requests ?? 0);
      return {
        providerId: String(r.provider_id),
        providerName: String(r.provider_name),
        isLocal: Boolean(r.is_local),
        requests: req,
        errors: Number(r.errors ?? 0),
        totalTokens: Number(r.total_tokens ?? 0),
        avgLatencyMs: req > 0 ? Math.round(Number(r.latency_sum_ms ?? 0) / req) : 0,
      };
    });

    const egressRows = db
      .prepare(
        `SELECT u.egress_profile_id,
                COALESCE(e.name, 'Direct (Host IP)') AS egress_name,
                COALESCE(e.kind, 'direct') AS kind,
                e.last_observed_ip AS last_observed_ip,
                SUM(u.requests) AS requests,
                SUM(u.errors) AS errors,
                SUM(u.total_tokens) AS total_tokens
         FROM usage_buckets u
         LEFT JOIN egress_profiles e ON e.id = u.egress_profile_id
         GROUP BY u.egress_profile_id
         ORDER BY total_tokens DESC`
      )
      .all() as Record<string, unknown>[];

    const byEgress: EgressBreakdown[] = egressRows.map((r) => ({
      egressProfileId: String(r.egress_profile_id),
      egressName: String(r.egress_name),
      kind: String(r.kind) as EgressBreakdown['kind'],
      lastObservedIp: r.last_observed_ip ? String(r.last_observed_ip) : null,
      requests: Number(r.requests ?? 0),
      errors: Number(r.errors ?? 0),
      totalTokens: Number(r.total_tokens ?? 0),
    }));

    const providers = this.store.listProviders();
    const accounts = this.store.listAccounts();
    const egressProfiles = this.store.listEgressProfiles();

    const now = Date.now();
    let healthyAccounts = 0;
    let cooledDownAccounts = 0;
    let openCircuitAccounts = 0;
    let localAccounts = 0;

    for (const acc of accounts) {
      if (acc.isLocal) localAccounts += 1;
      if (!acc.enabled) continue;
      const rt = this.limiter.getAccountRuntime(acc.id, acc.totalRequests, acc.totalTokens);
      if (rt.circuitState === 'open') {
        openCircuitAccounts += 1;
      } else if (rt.cooldownUntil && rt.cooldownUntil > now) {
        cooledDownAccounts += 1;
      } else {
        healthyAccounts += 1;
      }
    }

    const globalMetrics = this.limiter.getGlobalRuntime();

    return {
      totalTokensAllTime: allTime.totalTokens,
      totalPromptTokensAllTime: allTime.totalPromptTokens,
      totalCompletionTokensAllTime: allTime.totalCompletionTokens,
      totalRequestsAllTime: allTime.totalRequests,
      billionTokenTarget: BILLION_TOKENS,
      billionTokenProgressPct: Math.min(100, (allTime.totalTokens / BILLION_TOKENS) * 100),
      tokensPerMinuteCurrent: globalMetrics.tpmUsed,
      requestsPerMinuteCurrent: globalMetrics.rpmUsed,
      activeConcurrency: globalMetrics.activeConcurrency,
      successRate24h: req24h > 0 ? Number((((req24h - err24h) / req24h) * 100).toFixed(2)) : 100,
      avgLatencyMs24h: req24h > 0 ? Math.round(latSum24h / req24h) : 0,
      failoverCount24h: fail24h,
      activeProviders: providers.filter((p) => p.enabled).length,
      healthyAccounts,
      cooledDownAccounts,
      openCircuitAccounts,
      localAccounts,
      activeEgressProfiles: egressProfiles.filter((e) => e.enabled).length,
      globalKillSwitch: globalConfig.globalKillSwitch,
      buckets,
      byProvider,
      byEgress,
    };
  }
}
