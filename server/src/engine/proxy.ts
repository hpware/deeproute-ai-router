import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { VirtualApi } from '@deeproute/shared';
import type { RouterDatabase } from '../db/database.js';
import type { TelemetryService } from '../db/telemetry.js';
import type { EgressManager } from './egress.js';
import type { SafetyLimiter } from './limiter.js';
import { resolveProviderBaseUrl } from './local.js';
import type { QuotaMonitor } from './quota.js';
import type { RouteCandidate, RoutingEngine } from './router.js';

interface UsageMetrics {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

type AttemptOutcome =
  | { handled: true; ok: boolean }
  | { handled: false; statusCode: number; errorMessage: string; retryAfterHeader?: string };

function estimateTokensFromText(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

function estimatePromptTokens(body: Record<string, unknown>): number {
  if (Array.isArray(body.messages)) {
    let chars = 0;
    for (const msg of body.messages) {
      if (msg && typeof msg === 'object') {
        const content = (msg as { content?: unknown }).content;
        if (typeof content === 'string') {
          chars += content.length + 12;
        } else if (Array.isArray(content)) {
          chars += JSON.stringify(content).length;
        }
      }
    }
    return Math.max(1, Math.ceil(chars / 4));
  }
  if (typeof body.prompt === 'string') {
    return estimateTokensFromText(body.prompt);
  }
  if (Array.isArray(body.input) || Array.isArray(body.prompt)) {
    return estimateTokensFromText(JSON.stringify(body.input ?? body.prompt));
  }
  if (typeof body.input === 'string') {
    return estimateTokensFromText(body.input);
  }
  return 16;
}

function isRetryableStatus(statusCode: number): boolean {
  return (
    statusCode === 401 ||
    statusCode === 402 ||
    statusCode === 403 ||
    statusCode === 404 ||
    statusCode === 408 ||
    statusCode === 410 ||
    statusCode === 429 ||
    statusCode >= 500
  );
}

function isModelUnavailable400(errorBody: string): boolean {
  const lower = errorBody.toLowerCase();
  return (
    lower.includes('model_decommissioned') ||
    lower.includes('decommissioned') ||
    lower.includes('model_not_found') ||
    lower.includes('does not exist') ||
    lower.includes('no such model') ||
    lower.includes('unknown model') ||
    lower.includes('invalid model') ||
    lower.includes('is not a valid model') ||
    lower.includes('model is not supported') ||
    lower.includes("isn't included in") ||
    lower.includes('is not included in')
  );
}

/**
 * Distinguishes model/tier-specific HTTP 403 rejections (e.g. Cloudflare Workers Free plan
 * blocking a paid-only model) from account-wide auth/key 403 failures, so requesting one
 * unavailable model never puts a healthy account into a 5-minute cooldown.
 */
function isModelRestricted403(errorBody: string): boolean {
  const lower = errorBody.toLowerCase();
  return (
    lower.includes('not available on the') ||
    lower.includes('not available on your') ||
    lower.includes('does not have access to model') ||
    lower.includes('model_not_found') ||
    lower.includes('no access to model') ||
    lower.includes('upgrade to access this model') ||
    lower.includes('not included in') ||
    lower.includes("isn't included in") ||
    (lower.includes('token pass') && lower.includes('not eligible'))
  );
}

/**
 * Node HTTP headers must be printable ASCII (no CR/LF or non-Latin chars).
 * Keeps plain ASCII readable and percent-encodes non-ASCII/control values
 * so labels like "主要帳號" never throw ERR_INVALID_CHAR.
 */
function safeHeaderValue(value: string): string {
  return /^[\x20-\x7E]*$/.test(value) ? value : encodeURIComponent(value);
}

function extractSessionKey(
  request: FastifyRequest,
  rawBody: Record<string, unknown>
): string | null {
  const hSession =
    request.headers['x-opencode-session'] ??
    request.headers['x-session-id'] ??
    request.headers['anthropic-session-id'];
  if (typeof hSession === 'string' && hSession.trim()) return hSession.trim().slice(0, 160);
  if (typeof rawBody.prompt_cache_key === 'string' && rawBody.prompt_cache_key.trim()) {
    return rawBody.prompt_cache_key.trim().slice(0, 160);
  }
  const meta = rawBody.metadata;
  if (meta && typeof meta === 'object') {
    const uid = (meta as { user_id?: unknown }).user_id;
    if (typeof uid === 'string' && uid.trim()) return uid.trim().slice(0, 160);
  }
  return null;
}

function deriveStableOpenCodeSession(
  vapiId: string,
  rawBody: Record<string, unknown>
): string {
  const hash = crypto.createHash('sha256').update(vapiId);
  if (Array.isArray(rawBody.messages) && rawBody.messages.length > 0) {
    // Anchor strictly on the first message so turn 1 -> turn 2 stays constant
    hash.update(JSON.stringify(rawBody.messages[0]));
  } else if (typeof rawBody.system === 'string') {
    hash.update(rawBody.system.slice(0, 1024));
  } else if (typeof rawBody.input === 'string') {
    hash.update(rawBody.input.slice(0, 1024));
  } else if (Array.isArray(rawBody.input) && rawBody.input.length > 0) {
    hash.update(JSON.stringify(rawBody.input[0]));
  }
  return `ses_dr_${hash.digest('hex').slice(0, 24)}`;
}

function hasHeaderCI(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

export class ProxyExecutor {
  constructor(
    private readonly store: RouterDatabase,
    private readonly limiter: SafetyLimiter,
    private readonly egress: EgressManager,
    private readonly router: RoutingEngine,
    private readonly telemetry: TelemetryService,
    private readonly quotaMonitor?: QuotaMonitor
  ) {}

  public async handleProxyRequest(
    request: FastifyRequest,
    reply: FastifyReply,
    vapi: VirtualApi,
    endpointPath: '/chat/completions' | '/completions' | '/embeddings' | '/messages' | '/responses'
  ): Promise<void> {
    const requestId = `req_${crypto.randomBytes(8).toString('hex')}`;
    const startedAt = Date.now();
    const globalConfig = this.store.getGlobalConfig();

    // 1. Global safety check
    const globalCheck = this.limiter.checkGlobal(globalConfig);
    if (!globalCheck.allowed) {
      reply.status(globalCheck.reason === 'global_kill_switch_enabled' ? 503 : 429).send({
        error: {
          message: `DeepRoute safety limit active: ${globalCheck.reason}`,
          type: 'deeproute_safety_limit',
          code: globalCheck.reason,
        },
      });
      return;
    }

    // 2. Virtual API limit check
    const vapiCheck = this.limiter.checkVirtualApi(vapi.id, vapi.limits);
    if (!vapiCheck.allowed) {
      if (vapiCheck.retryAfterMs) {
        reply.header('retry-after', String(Math.ceil(vapiCheck.retryAfterMs / 1000)));
      }
      reply.status(429).send({
        error: {
          message: `Virtual API limit reached (${vapi.slug}): ${vapiCheck.reason}`,
          type: 'rate_limit_error',
          code: vapiCheck.reason,
        },
      });
      return;
    }

    // 3. Parse and validate body
    const rawBody = (request.body ?? {}) as Record<string, unknown>;
    let serialized = globalConfig.maxRequestBodyBytes > 0 ? JSON.stringify(rawBody) : undefined;
    const bodySizeEstimate = serialized ? Buffer.byteLength(serialized) : 0;
    if (globalConfig.maxRequestBodyBytes > 0 && bodySizeEstimate > globalConfig.maxRequestBodyBytes) {
      reply.status(413).send({
        error: {
          message: `Request payload (${bodySizeEstimate} bytes) exceeds DeepRoute limit (${globalConfig.maxRequestBodyBytes} bytes).`,
          type: 'invalid_request_error',
          code: 'payload_too_large',
        },
      });
      return;
    }

    const requestedModel =
      typeof rawBody.model === 'string' && rawBody.model.trim()
        ? rawBody.model.trim()
        : 'deepseek-chat';
    const isStream = Boolean(rawBody.stream) && endpointPath !== '/embeddings';
    const sessionKey = extractSessionKey(request, rawBody);

    // 4. Select ordered route candidates
    const skippedReasons: string[] = [];
    const candidates = this.router.selectCandidates(vapi, requestedModel, Date.now(), sessionKey, skippedReasons);
    if (candidates.length === 0) {
      const routeName = `Virtual API "${vapi.name}" (${vapi.slug})`;
      let message: string;
      if (skippedReasons.length) {
        message = `No available upstream accounts for ${routeName}.`;
      } else {
        const providerById = new Map(this.store.listProviders().map((p) => [p.id, p]));
        const hasSyncedEnabledProvider = this.store
          .listAccounts()
          .some((a) => {
            if (!a.enabled) return false;
            const p = providerById.get(a.providerId);
            return Boolean(p?.enabled && p.discoveredModels.length > 0);
          });
        message = hasSyncedEnabledProvider
          ? `Model "${requestedModel}" wasn't found in any synced provider catalog for ${routeName}. Sync models or pick a listed model.`
          : `No enabled upstream accounts configured for ${routeName}. Add an account in the DeepRoute dashboard.`;
      }
      reply.status(503).send({
        error: {
          message: skippedReasons.length === 1 ? `${message} ${skippedReasons[0]}` : message,
          ...(skippedReasons.length ? { details: skippedReasons } : {}),
          type: 'service_unavailable',
          code: 'no_upstreams',
        },
      });
      return;
    }

    const maxAttempts = Math.min(candidates.length, Math.max(1, vapi.maxRetries + 1));
    let attemptsMade = 0;
    let lastError = 'All upstream candidates failed or were rate-limited';
    let lastStatus = 503;

    const promptEstimate = estimatePromptTokens(rawBody);
    // Chat clients may use max_completion_tokens in place of max_tokens.
    const limitField = endpointPath === '/responses' ? 'max_output_tokens'
      : endpointPath === '/chat/completions' && rawBody.max_completion_tokens !== undefined
        ? 'max_completion_tokens' : 'max_tokens';
    const requested = rawBody[limitField];
    const requestedMax = typeof requested === 'number' && requested > 0 ? requested : 0;
    const n = Math.max(1, Math.min(128, Math.floor(Number(rawBody.n) || 1)));
    const bestOf = Math.max(1, Math.min(128, Math.floor(Number(rawBody.best_of) || 1)));
    const promptBatch = Array.isArray(rawBody.prompt) ? Math.max(1, Math.min(128, rawBody.prompt.length)) : 1;
    const completionFactor = promptBatch * Math.max(n, bestOf);

    for (const candidate of candidates) {
      if (reply.raw.destroyed || reply.raw.headersSent) return;
      if (attemptsMade >= maxAttempts) break;

      const clamps = [
        candidate.account.limits.maxTokensPerRequest,
        candidate.provider.limits.maxTokensPerRequest,
        vapi.limits.maxTokensPerRequest,
        globalConfig.maxTokensClamp,
      ].filter(n => n > 0);
      const now = Date.now();
      const effectiveClamp = clamps.length ? Math.min(...clamps) : Infinity;
      let outputLimit = 0;
      if (endpointPath !== '/embeddings') {
        if (requestedMax) {
          outputLimit = Math.min(requestedMax, effectiveClamp);
        } else {
          const budget = this.limiter.remainingTokenBudget(globalConfig, vapi, candidate.provider, candidate.account, now);
          const feasible = Math.max(1, Math.floor((budget - promptEstimate) / completionFactor));
          outputLimit = Math.min(feasible, Number.isFinite(effectiveClamp) ? effectiveClamp : 512);
        }
      }
      const tokens = Math.max(1, promptEstimate + Math.ceil(outputLimit) * completionFactor);
      const retry = attemptsMade > 0;
      // Check and reserve synchronously, before yielding to any other admission.
      const clientChecks = [
        this.limiter.checkGlobal(globalConfig, now, tokens, retry),
        this.limiter.checkVirtualApi(vapi.id, vapi.limits, now, tokens, retry),
      ];
      const blocked = clientChecks.find(check => !check.allowed);
      if (blocked) {
        skippedReasons.push(blocked.reason!);
        lastStatus = 429;
        lastError = blocked.reason!;
        continue;
      }

      const provCheck = this.limiter.checkProvider(
        candidate.provider.id,
        candidate.provider.limits,
        candidate.provider.offPeak,
        now,
        tokens
      );
      if (!provCheck.allowed) {
        skippedReasons.push(`${candidate.provider.name}:${provCheck.reason}`);
        continue;
      }

      const accCheck = this.limiter.checkAccount(
        candidate.account.id,
        candidate.account.limits,
        globalConfig,
        now,
        tokens
      );
      if (!accCheck.allowed) {
        skippedReasons.push(`${candidate.account.label}:${accCheck.reason}`);
        continue;
      }

      const attemptEgress = this.router.resolveAttemptEgress(vapi, candidate);
      if (attemptEgress === undefined) {
        skippedReasons.push(`${candidate.account.label}:egress_unavailable`);
        continue;
      }
      attemptsMade += 1;
      const activeCandidate =
        attemptEgress === candidate.egressProfile
          ? candidate
          : { ...candidate, egressProfile: attemptEgress };
      const release = this.limiter.acquireRequest(
        vapi.id,
        activeCandidate.account.id,
        activeCandidate.provider.id,
        tokens,
        retry
      );

      try {
        const attempt = this.executeCandidate({
          requestId,
          vapi,
          candidate: activeCandidate,
          outputLimit,
          n,
          limitField,
          endpointPath,
          request,
          sessionKey,
          rawBody,
          serialized,
          requestedModel,
          isStream,
          attemptsMade,
          skippedReasons,
          reply,
          globalConfig,
          startedAt,
        });
        // Don't keep a second full prompt alive while waiting on a long response.
        serialized = undefined;
        const outcome = await attempt;

        if (outcome.handled) {
          if (
            outcome.ok &&
            sessionKey &&
            activeCandidate.groupId &&
            activeCandidate.groupSessionAffinity
          ) {
            this.router.bindSession(
              vapi.id,
              activeCandidate.groupId,
              sessionKey,
              activeCandidate.account.id,
              activeCandidate.groupSessionTtlSec
            );
          }
          return;
        }

        // Retryable pre-stream failure -> record failure & continue to next candidate
        lastError = outcome.errorMessage;
        lastStatus = outcome.statusCode;
        skippedReasons.push(`${activeCandidate.account.label}:HTTP_${outcome.statusCode}`);
        // HTTP 404/410, model-decommissioned/not-found 400, or plan-restricted-model 403
        // fails over to the next candidate without opening the account's circuit breaker
        // or cooling it down for other valid models.
        const isModelOnlyRejection =
          outcome.statusCode === 404 ||
          outcome.statusCode === 410 ||
          outcome.statusCode === 400 ||
          (outcome.statusCode === 403 && isModelRestricted403(outcome.errorMessage));
        if (!isModelOnlyRejection) {
          const effectiveFailureConfig =
            activeCandidate.groupCooldownMs && activeCandidate.groupCooldownMs > 0
              ? { ...globalConfig, rateLimitCooldownMs: activeCandidate.groupCooldownMs }
              : globalConfig;
          this.limiter.recordFailure(activeCandidate.account.id, effectiveFailureConfig, {
            statusCode: outcome.statusCode,
            retryAfterHeader: outcome.retryAfterHeader,
            errorMessage: outcome.errorMessage,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lastError = msg;
        lastStatus = 502;
        skippedReasons.push(`${candidate.account.label}:ERR`);
        this.limiter.recordFailure(candidate.account.id, globalConfig, {
          errorMessage: msg,
        });
      } finally {
        release();
      }
    }

    // All candidates exhausted
    const totalLatency = Date.now() - startedAt;
    this.telemetry.record({
      requestId,
      timestamp: new Date().toISOString(),
      virtualApiId: vapi.id,
      virtualApiSlug: vapi.slug,
      providerId: null,
      providerName: null,
      accountId: null,
      accountLabel: null,
      egressProfileId: null,
      egressName: null,
      requestedModel,
      upstreamModel: null,
      statusCode: lastStatus,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      latencyMs: totalLatency,
      ttftMs: null,
      stream: isStream,
      attempts: Math.max(1, attemptsMade),
      failoverReason: skippedReasons.join(', ') || null,
      errorMessage: lastError,
      isLocal: false,
    });

    if (!reply.sent && !reply.raw.destroyed && !reply.raw.headersSent) {
      reply.status(lastStatus).send({
        error: {
          message: `DeepRoute failover exhausted after ${attemptsMade} attempt(s): ${lastError}`,
          type: 'upstream_exhausted',
          code: 'all_candidates_failed',
          details: skippedReasons,
        },
      });
    }
  }

  private async executeCandidate(params: {
    requestId: string;
    vapi: VirtualApi;
    candidate: RouteCandidate;
    outputLimit: number;
    n: number;
    limitField: string;
    endpointPath: string;
    request: FastifyRequest;
    sessionKey: string | null;
    rawBody: Record<string, unknown>;
    serialized?: string;
    requestedModel: string;
    isStream: boolean;
    attemptsMade: number;
    skippedReasons: string[];
    reply: FastifyReply;
    globalConfig: ReturnType<RouterDatabase['getGlobalConfig']>;
    startedAt: number;
  }): Promise<AttemptOutcome> {
    const {
      requestId,
      vapi,
      candidate,
      endpointPath,
      request,
      sessionKey,
      rawBody,
      requestedModel,
      isStream,
      attemptsMade,
      skippedReasons,
      reply,
      globalConfig,
      startedAt,
    } = params;

    // Build upstream request body with model mapping & max_tokens safety clamp
    const upstreamBody: Record<string, unknown> = {
      ...rawBody,
      model: candidate.upstreamModel,
    };

    const incomingHeaders = request.headers;
    const { outputLimit, limitField, n } = params;
    if (outputLimit > 0) {
      upstreamBody[limitField] = outputLimit;
      if (rawBody.n !== undefined) upstreamBody.n = n;
      // Some clients send both chat limit fields.
      if (typeof upstreamBody.max_tokens === 'number' && upstreamBody.max_tokens > outputLimit) {
        upstreamBody.max_tokens = outputLimit;
      }
    }

    // Request stream usage metrics when supported by OpenAI chat/completions servers
    // (never inject stream_options on Anthropic /messages or OpenAI /responses)
    if (
      isStream &&
      (endpointPath === '/chat/completions' || endpointPath === '/completions') &&
      upstreamBody.stream_options === undefined &&
      !candidate.provider.isLocal
    ) {
      upstreamBody.stream_options = { include_usage: true };
    }

    // Only reuse the size-check serialization when this attempt changed nothing.
    const unchanged =
      upstreamBody.model === rawBody.model &&
      upstreamBody.n === rawBody.n &&
      upstreamBody.max_tokens === rawBody.max_tokens &&
      upstreamBody.max_completion_tokens === rawBody.max_completion_tokens &&
      upstreamBody.max_output_tokens === rawBody.max_output_tokens &&
      upstreamBody.stream_options === rawBody.stream_options;
    const body = unchanged && params.serialized ? params.serialized : JSON.stringify(upstreamBody);
    const resolvedBase = resolveProviderBaseUrl(
      candidate.provider.baseUrl,
      candidate.account.externalAccountId
    );
    const targetUrl = new URL(`${resolvedBase}${endpointPath}`);
    const agent = this.egress.getAgentForUrl(candidate.egressProfile, targetUrl);
    const transport = targetUrl.protocol === 'https:' ? https : http;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body)),
      Accept: isStream ? 'text/event-stream' : 'application/json',
      ...candidate.provider.defaultHeaders,
      ...candidate.account.customHeaders,
    };

    // Forward Anthropic protocol headers on /messages requests
    if (endpointPath === '/messages') {
      for (const hName of ['anthropic-version', 'anthropic-beta', 'anthropic-dangerous-direct-browser-access']) {
        const val = incomingHeaders[hName];
        if (typeof val === 'string' && val.trim() && !hasHeaderCI(headers, hName)) {
          headers[hName] = val.trim();
        }
      }
      if (!hasHeaderCI(headers, 'anthropic-version')) {
        headers['anthropic-version'] = '2023-06-01';
      }
    }

    // Forward OpenCode routing/session headers (and synthesize a stable session ID for OpenCode Go
    // when standard OpenAI SDKs or Playground callers don't send x-opencode-session).
    for (const hName of ['x-opencode-session', 'x-opencode-request', 'x-opencode-client']) {
      const val = incomingHeaders[hName];
      if (typeof val === 'string' && val.trim() && !hasHeaderCI(headers, hName)) {
        headers[hName] = val.trim();
      }
    }
    const isOpenCodeGo =
      candidate.provider.preset === 'opencode-go' ||
      targetUrl.hostname.toLowerCase() === 'opencode.ai' ||
      targetUrl.hostname.toLowerCase().endsWith('.opencode.ai');
    if (isOpenCodeGo && !hasHeaderCI(headers, 'x-opencode-session')) {
      headers['x-opencode-session'] =
        sessionKey || deriveStableOpenCodeSession(vapi.id, rawBody);
    }

    if (candidate.account.apiKey) {
      const isAnthropicApiKey =
        (endpointPath === '/messages' || candidate.provider.apiFormat === 'anthropic') &&
        candidate.account.authType !== 'oauth-sub' &&
        candidate.account.apiKey.startsWith('sk-ant-api');
      if (isAnthropicApiKey) {
        headers['x-api-key'] = candidate.account.apiKey;
      } else {
        headers.Authorization = `Bearer ${candidate.account.apiKey}`;
        // Multi-protocol gateways (OpenCode Go, OpenDesign Go, Vercel AI Gateway, Freepi) accept
        // Anthropic /v1/messages calls using x-api-key as well as Authorization: Bearer.
        if (
          endpointPath === '/messages' &&
          (candidate.provider.preset === 'opencode-go' ||
            candidate.provider.preset === 'opendesign-go' ||
            candidate.provider.preset === 'vercel-token-pass' ||
            candidate.provider.preset === 'freepi') &&
          !headers['x-api-key']
        ) {
          headers['x-api-key'] = candidate.account.apiKey;
        }
      }
    }

    const totalTimeoutMs =
      candidate.account.limits.timeoutMs || candidate.provider.limits.timeoutMs ||
      vapi.limits.timeoutMs || globalConfig.defaultTimeoutMs;
    const ttftTimeoutMs =
      candidate.account.limits.ttftTimeoutMs ||
      candidate.provider.limits.ttftTimeoutMs ||
      vapi.limits.ttftTimeoutMs ||
      globalConfig.defaultTtftTimeoutMs;

    const attemptStart = Date.now();
    const failureGen = this.limiter.failureGeneration(candidate.account.id);

    return new Promise<AttemptOutcome>((resolve, reject) => {
      let detachClientListeners: (() => void) | undefined;
      let clientAborted = false;
      let ttftMs: number | null = null;
      const logStream = (statusCode: number, usage: UsageMetrics, error?: Error) => {
        this.telemetry.record({
          requestId,
          timestamp: new Date().toISOString(),
          virtualApiId: vapi.id,
          virtualApiSlug: vapi.slug,
          providerId: candidate.provider.id,
          providerName: candidate.provider.name,
          accountId: candidate.account.id,
          accountLabel: candidate.account.label,
          egressProfileId: candidate.egressProfile?.id ?? 'egress_direct',
          egressName: candidate.egressProfile?.name ?? 'Direct (Host IP)',
          requestedModel,
          upstreamModel: candidate.upstreamModel,
          statusCode,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          totalTokens: usage.totalTokens,
          latencyMs: Date.now() - startedAt,
          ttftMs,
          stream: true,
          attempts: attemptsMade,
          failoverReason: skippedReasons.length > 0 ? skippedReasons.join(', ') : null,
          errorMessage: error?.message ?? null,
          isLocal: candidate.provider.isLocal,
        });
      };
      let settled = false;
      let responseCommitted = false;
      let finishStream: (error?: Error) => void;
      const settle = () => {
        if (settled) return false;
        settled = true;
        clearTimeout(ttftTimer);
        clearTimeout(totalTimer);
        detachClientListeners?.();
        return true;
      };
      const fail = (error: Error) => {
        if (!settle()) return;
        req.destroy();
        if (responseCommitted) {
          finishStream(error);
          resolve({ handled: true, ok: false });
        } else if (clientAborted) {
          logStream(499, { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, error);
          resolve({ handled: true, ok: false });
        } else {
          reject(error);
        }
      };
      const req = transport.request(
        targetUrl,
        {
          method: 'POST',
          agent,
          headers,
        },
        (upstreamRes) => {
          if (settled) {
            upstreamRes.destroy();
            return;
          }
          upstreamRes.once('data', () => {
            ttftMs = Date.now() - attemptStart;
            clearTimeout(ttftTimer);
          });
          upstreamRes.on('error', fail);
          upstreamRes.once('aborted', () => fail(new Error('Upstream response aborted')));
          const statusCode = upstreamRes.statusCode ?? 502;
          if (statusCode === 429 && isOpenCodeGo) {
            this.quotaMonitor?.notifyRateLimited(candidate.account.id);
          }
          const retryAfterHeader =
            typeof upstreamRes.headers['retry-after'] === 'string'
              ? upstreamRes.headers['retry-after']
              : undefined;

          // If retryable error status before streaming, collect short error snippet & signal failover.
          // Also inspect HTTP 400 bodies so decommissioned/unknown model errors fail over cleanly
          // while genuine client bad-request errors are still returned verbatim.
          if (isRetryableStatus(statusCode) || statusCode === 400) {
            const errChunks: Buffer[] = [];
            let errBytes = 0;
            upstreamRes.on('data', (chunk: Buffer) => {
              if (errBytes < 65_536) {
                errChunks.push(chunk.subarray(0, 65_536 - errBytes));
                errBytes += chunk.length;
              }
            });
            upstreamRes.on('end', () => {
              if (!settle()) return;
              const fullBuf = Buffer.concat(errChunks);
              const errText = fullBuf.toString('utf8');
              if (statusCode === 400 && !isModelUnavailable400(errText)) {
                const egressName = candidate.egressProfile?.name ?? 'Direct (Host IP)';
                const egressIp =
                  candidate.egressProfile?.lastObservedIp ||
                  candidate.egressProfile?.bindIp ||
                  'direct';
                this.telemetry.record({
                  requestId,
                  timestamp: new Date().toISOString(),
                  virtualApiId: vapi.id,
                  virtualApiSlug: vapi.slug,
                  providerId: candidate.provider.id,
                  providerName: candidate.provider.name,
                  accountId: candidate.account.id,
                  accountLabel: candidate.account.label,
                  egressProfileId: candidate.egressProfile?.id ?? null,
                  egressName,
                  requestedModel,
                  upstreamModel: candidate.upstreamModel,
                  statusCode: 400,
                  promptTokens: 0,
                  completionTokens: 0,
                  totalTokens: 0,
                  latencyMs: Date.now() - startedAt,
                  ttftMs: null,
                  stream: isStream,
                  attempts: attemptsMade,
                  failoverReason: skippedReasons.join(', ') || null,
                  errorMessage: errText.slice(0, 500) || 'Upstream returned HTTP 400',
                  isLocal: candidate.provider.isLocal,
                });
                reply.status(400);
                reply.header('Content-Type', upstreamRes.headers['content-type'] || 'application/json');
                reply.header('x-deeproute-request-id', requestId);
                reply.header('x-deeproute-provider', safeHeaderValue(candidate.provider.name));
                reply.header('x-deeproute-account', safeHeaderValue(candidate.account.label));
                if (candidate.groupName) {
                  reply.header('x-deeproute-group', safeHeaderValue(candidate.groupName));
                }
                reply.header('x-deeproute-egress', safeHeaderValue(egressName));
                reply.header('x-deeproute-egress-ip', safeHeaderValue(egressIp));
                reply.header('x-deeproute-attempts', String(attemptsMade));
                reply.header('x-deeproute-model', safeHeaderValue(candidate.upstreamModel));
                reply.send(fullBuf);
                resolve({ handled: true, ok: false });
                return;
              }
              resolve({
                handled: false,
                statusCode,
                retryAfterHeader,
                errorMessage: errText.slice(0, 500) || `Upstream returned HTTP ${statusCode}`,
              });
            });
            return;
          }

          // Non-retryable response (2xx or client 400/404/422): stream/forward directly to client
          const egressName = candidate.egressProfile?.name ?? 'Direct (Host IP)';
          const egressIp =
            candidate.egressProfile?.lastObservedIp ||
            candidate.egressProfile?.bindIp ||
            'direct';
          const responseHeaders: Record<string, string> = {
            'x-deeproute-request-id': requestId,
            'x-deeproute-provider': safeHeaderValue(candidate.provider.name),
            'x-deeproute-account': safeHeaderValue(candidate.account.label),
            ...(candidate.groupName ? { 'x-deeproute-group': safeHeaderValue(candidate.groupName) } : {}),
            'x-deeproute-egress': safeHeaderValue(egressName),
            'x-deeproute-egress-ip': safeHeaderValue(egressIp),
            'x-deeproute-attempts': String(attemptsMade),
            'x-deeproute-model': safeHeaderValue(candidate.upstreamModel),
            'x-deeproute-data-trains': String(Boolean(candidate.provider.dataPolicy?.trainsOnData)),
            'x-deeproute-data-stores': String(Boolean(candidate.provider.dataPolicy?.storesData)),
            'x-deeproute-off-peak': String(Boolean(candidate.offPeakActive)),
          };

          if (isStream && statusCode >= 200 && statusCode < 300) {
            const commit = () => {
              if (responseCommitted) return;
              reply.hijack();
              reply.raw.writeHead(statusCode, {
                'Content-Type': upstreamRes.headers['content-type'] || 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no',
                ...responseHeaders,
              });
              responseCommitted = true;
            };
            const resume = () => upstreamRes.resume();

            const decoder = new StringDecoder('utf8');
            let lineCarry = '';
            let observedUsage: UsageMetrics | null = null;
            let streamedChars = 0;

            upstreamRes.on('data', (chunk: Buffer) => {
              if (settled) return;
              commit();
              if (!reply.raw.write(chunk)) {
                upstreamRes.pause();
                reply.raw.once('drain', resume);
              }

              // Lightweight zero-buffer SSE usage & delta character tap
              const text = lineCarry + decoder.write(chunk);
              let start = 0;
              let end: number;
              while ((end = text.indexOf('\n', start)) !== -1) {
                const trimmed = text.slice(start, end).trim();
                start = end + 1;
                if (!trimmed.startsWith('data:')) continue;
                const dataStr = trimmed.slice(5).trim();
                if (!dataStr || dataStr === '[DONE]') continue;
                try {
                  const parsed = JSON.parse(dataStr) as {
                    usage?: {
                      prompt_tokens?: number;
                      completion_tokens?: number;
                      total_tokens?: number;
                      input_tokens?: number;
                      output_tokens?: number;
                    };
                    message?: { usage?: { input_tokens?: number; output_tokens?: number } };
                    response?: { usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number } };
                    delta?: { text?: string; thinking?: string };
                    choices?: Array<{
                      delta?: { content?: string; reasoning_content?: string };
                      text?: string;
                    }>;
                  };
                  if (parsed.usage && typeof parsed.usage.total_tokens === 'number') {
                    observedUsage = {
                      promptTokens: Number(parsed.usage.prompt_tokens ?? 0),
                      completionTokens: Number(parsed.usage.completion_tokens ?? 0),
                      totalTokens: Number(parsed.usage.total_tokens ?? 0),
                    };
                  } else if (parsed.message?.usage && typeof parsed.message.usage.input_tokens === 'number') {
                    const pt = Number(parsed.message.usage.input_tokens ?? 0);
                    const ct = Number(parsed.message.usage.output_tokens ?? 0);
                    observedUsage = { promptTokens: pt, completionTokens: ct, totalTokens: pt + ct };
                  } else if (parsed.usage && typeof parsed.usage.output_tokens === 'number') {
                    const pt = Number(parsed.usage.input_tokens ?? observedUsage?.promptTokens ?? 0);
                    const ct = Number(parsed.usage.output_tokens ?? 0);
                    observedUsage = { promptTokens: pt, completionTokens: ct, totalTokens: pt + ct };
                  } else if (parsed.response?.usage) {
                    const pt = Number(parsed.response.usage.input_tokens ?? 0);
                    const ct = Number(parsed.response.usage.output_tokens ?? 0);
                    observedUsage = {
                      promptTokens: pt,
                      completionTokens: ct,
                      totalTokens: Number(parsed.response.usage.total_tokens ?? pt + ct),
                    };
                  }
                  for (const choice of parsed.choices ?? []) {
                    if (choice.delta?.content) streamedChars += choice.delta.content.length;
                    if (choice.delta?.reasoning_content) streamedChars += choice.delta.reasoning_content.length;
                    if (choice.text) streamedChars += choice.text.length;
                  }
                  if (parsed.delta?.text) streamedChars += parsed.delta.text.length;
                  if (parsed.delta?.thinking) streamedChars += parsed.delta.thinking.length;
                } catch {
                  // ignore partial or non-JSON SSE comments
                }
              }
              lineCarry = text.slice(start);
            });

            finishStream = (error?: Error) => {
              reply.raw.off('drain', resume);
              if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
              const totalLatency = Date.now() - startedAt;
              let usage = observedUsage;
              if (!usage) {
                const promptTokens = estimatePromptTokens(rawBody);
                const completionTokens = Math.ceil(streamedChars / 4);
                usage = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
              }
              if (error) {
                this.limiter.recordUsage(vapi.id, candidate.account.id, usage.totalTokens, candidate.provider.id);
                if (!clientAborted) {
                  this.limiter.recordFailure(candidate.account.id, globalConfig, { errorMessage: error.message });
                }
              } else {
                this.limiter.recordSuccess(
                  vapi.id, candidate.account.id, usage.totalTokens, totalLatency, candidate.provider.id, failureGen
                );
              }
              logStream(clientAborted ? 499 : error ? 502 : statusCode, usage, error);
            };
            upstreamRes.on('end', () => {
              if (!settle()) return;
              commit();
              finishStream();
              resolve({ handled: true, ok: true });
            });
            return;
          }

          // Non-streaming JSON response
          const chunks: Buffer[] = [];
          upstreamRes.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
          });

          upstreamRes.on('end', () => {
            if (!settle()) return;
            const rawText = (chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)).toString('utf8');
            const totalLatency = Date.now() - startedAt;

            let usage: UsageMetrics = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
            let errorMessage: string | null = null;
            try {
              const parsed = JSON.parse(rawText) as {
                usage?: {
                  prompt_tokens?: number;
                  completion_tokens?: number;
                  total_tokens?: number;
                  input_tokens?: number;
                  output_tokens?: number;
                };
                choices?: Array<{
                  message?: { content?: string; reasoning_content?: string };
                  text?: string;
                }>;
                content?: Array<{ text?: string }>;
                output_text?: string;
                error?: { message?: string };
              };
              if (statusCode >= 200 && statusCode < 300) {
                if (parsed.usage && typeof parsed.usage.total_tokens === 'number') {
                  usage = {
                    promptTokens: Number(parsed.usage.prompt_tokens ?? parsed.usage.input_tokens ?? 0),
                    completionTokens: Number(parsed.usage.completion_tokens ?? parsed.usage.output_tokens ?? 0),
                    totalTokens: Number(parsed.usage.total_tokens ?? 0),
                  };
                } else if (
                  parsed.usage &&
                  (typeof parsed.usage.input_tokens === 'number' || typeof parsed.usage.output_tokens === 'number')
                ) {
                  const pt = Number(parsed.usage.input_tokens ?? 0);
                  const ct = Number(parsed.usage.output_tokens ?? 0);
                  usage = { promptTokens: pt, completionTokens: ct, totalTokens: pt + ct };
                } else {
                  const pt = estimatePromptTokens(rawBody);
                  const contentText =
                    (parsed.choices?.map(choice => (choice.message?.content ?? '') +
                      (choice.message?.reasoning_content ?? '') + (choice.text ?? '')).join('') ?? '') +
                    (parsed.content?.map((c) => c.text ?? '').join('') ?? '') +
                    (parsed.output_text ?? '');
                  const ct = estimateTokensFromText(contentText);
                  usage = { promptTokens: pt, completionTokens: ct, totalTokens: pt + ct };
                }
              } else {
                errorMessage = parsed.error?.message || rawText.slice(0, 300);
              }
            } catch {
              if (statusCode >= 400) errorMessage = rawText.slice(0, 300);
            }

            if (statusCode >= 200 && statusCode < 300) {
              this.limiter.recordSuccess(
                vapi.id,
                candidate.account.id,
                usage.totalTokens,
                totalLatency,
                candidate.provider.id,
                failureGen
              );
            }

            this.telemetry.record({
              requestId,
              timestamp: new Date().toISOString(),
              virtualApiId: vapi.id,
              virtualApiSlug: vapi.slug,
              providerId: candidate.provider.id,
              providerName: candidate.provider.name,
              accountId: candidate.account.id,
              accountLabel: candidate.account.label,
              egressProfileId: candidate.egressProfile?.id ?? 'egress_direct',
              egressName,
              requestedModel,
              upstreamModel: candidate.upstreamModel,
              statusCode,
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
              totalTokens: usage.totalTokens,
              latencyMs: totalLatency,
              ttftMs,
              stream: false,
              attempts: attemptsMade,
              failoverReason: skippedReasons.length > 0 ? skippedReasons.join(', ') : null,
              errorMessage,
              isLocal: candidate.provider.isLocal,
            });

            for (const [k, v] of Object.entries(responseHeaders)) {
              reply.header(k, v);
            }
            reply
              .status(statusCode)
              .header('content-type', upstreamRes.headers['content-type'] || 'application/json')
              .send(rawText);

            resolve({ handled: true, ok: statusCode >= 200 && statusCode < 300 });
          });
        }
      );

      const ttftTimer = setTimeout(() => {
        fail(new Error(`TTFT timeout after ${ttftTimeoutMs}ms`));
      }, ttftTimeoutMs);
      ttftTimer.unref();
      const totalTimer = setTimeout(() => {
        fail(new Error(`Total request timeout after ${totalTimeoutMs}ms`));
      }, totalTimeoutMs);
      totalTimer.unref();
      req.on('error', fail);
      if (isStream) {
        const abort = () => {
          if (settled || reply.raw.writableEnded) return;
          clientAborted = true;
          fail(new Error('Client closed SSE stream'));
        };
        // IncomingMessage also closes after a normally completed POST body.
        const onRequestClose = () => { if (!request.raw.complete) abort(); };
        request.raw.once('close', onRequestClose);
        reply.raw.once('close', abort);
        reply.raw.once('error', abort);
        detachClientListeners = () => {
          request.raw.off('close', onRequestClose);
          reply.raw.off('close', abort);
          reply.raw.off('error', abort);
        };
      }
      req.end(body);
    });
  }
}
