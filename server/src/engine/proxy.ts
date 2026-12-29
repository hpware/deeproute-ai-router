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
import type { RouteCandidate, RouteSkip, RoutingEngine } from './router.js';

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

function isTokenSequence(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(token => typeof token === 'number');
}

function estimatePromptTokens(body: Record<string, unknown>): number {
  let tokens = 0;
  for (const field of ['system', 'instructions', 'tools', 'functions', 'messages', 'input', 'prompt']) {
    const value = body[field];
    if (value == null) continue;
    if ((field === 'input' || field === 'prompt') && Array.isArray(value)) {
      if (isTokenSequence(value)) {
        tokens += value.length;
        continue;
      }
      if (value.every(isTokenSequence)) {
        tokens += value.reduce((sum, ids) => sum + ids.length, 0);
        continue;
      }
    }
    // Count the full structured payload, including tool calls/results and nested content.
    tokens += estimateTokensFromText(typeof value === 'string' ? value : JSON.stringify(value));
  }
  return tokens || 1;
}

interface UpstreamUsage {
  prompt_tokens?: number;
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  completion_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
}

function readUsage(usage: UpstreamUsage, previous?: UsageMetrics | null): UsageMetrics {
  const input = usage.prompt_tokens ?? usage.input_tokens;
  const cache = Number(usage.cache_creation_input_tokens ?? 0) + Number(usage.cache_read_input_tokens ?? 0);
  const promptTokens = input == null && !cache ? previous?.promptTokens ?? 0 : Number(input ?? 0) + cache;
  const completionTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? previous?.completionTokens ?? 0);
  const totalTokens = Math.max(usage.total_tokens ?? 0, promptTokens + completionTokens);
  return { promptTokens, completionTokens, totalTokens };
}

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_SSE_EVENT_BYTES = 1024 * 1024;

function upstreamErrorMessage(error: unknown): string {
  const message = error && typeof error === 'object' && 'message' in error ? error.message : error;
  return typeof message === 'string' ? message.slice(0, 500) : '';
}

interface StreamPayload {
  type?: string;
  error?: unknown;
  usage?: UpstreamUsage;
  message?: { usage?: UpstreamUsage };
  response?: { usage?: UpstreamUsage; error?: unknown };
  delta?: string | { text?: string; thinking?: string };
  choices?: Array<{
    index?: number;
    delta?: { content?: string; reasoning_content?: string };
    text?: string;
    finish_reason?: string | null;
  }>;
}

class StreamInspector {
  usage: UsageMetrics | null = null;
  chars = 0;
  terminal = false;
  private readonly finished = new Set<number>();

  constructor(private readonly expectedChoices: number) {}

  // Read a whole event before exposing it to the client. An event name and
  // its JSON data may arrive in separate HTTP chunks.
  inspect(frame: string, atEof: boolean): boolean {
    let event = '';
    const data: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    const text = data.join('\n').trim();
    const parsed = text.startsWith('{') ? this.parse(text) : undefined;
    const type = typeof parsed?.type === 'string' ? parsed.type : event;
    if (event === 'error' || event === 'response.failed' || type === 'error' ||
        type === 'response.failed' || parsed?.error || parsed?.response?.error) {
      const detail =
        upstreamErrorMessage(parsed?.error ?? parsed?.response?.error ?? parsed) ||
        (!parsed && text ? text.replace(/\s+/g, ' ').trim().slice(0, 200) : '');
      throw new Error('Upstream SSE error (' + (type || 'error').slice(0, 80) + ')' + (detail ? ': ' + detail : ''));
    }
    if ((!text && !event) || event === 'ping' || type === 'ping') return false;
    if (atEof && text && !parsed && text !== '[DONE]') {
      throw new Error('Upstream SSE stream aborted before completion');
    }
    const protocolEnd = type === 'message_stop' || type === 'response.completed' || type === 'response.incomplete';
    if (text === '[DONE]' || (this.expectedChoices === 1 && protocolEnd)) this.terminal = true;
    if (!parsed) return true;

    const usage = parsed.usage ?? parsed.message?.usage ?? parsed.response?.usage;
    if (usage) this.usage = readUsage(usage, this.usage);
    for (const choice of parsed.choices ?? []) {
      if (choice.finish_reason) {
        if (this.expectedChoices === 1) this.terminal = true;
        else if (choice.index !== undefined && Number.isSafeInteger(choice.index) &&
                 choice.index >= 0 && choice.index < this.expectedChoices) {
          this.finished.add(choice.index);
          if (this.finished.size === this.expectedChoices) this.terminal = true;
        }
      }
      this.chars += (choice.delta?.content?.length ?? 0) +
        (choice.delta?.reasoning_content?.length ?? 0) + (choice.text?.length ?? 0);
    }
    const delta = parsed.delta;
    this.chars += typeof delta === 'string' ? delta.length :
      (delta?.text?.length ?? 0) + (delta?.thinking?.length ?? 0);
    return true;
  }

  private parse(text: string): StreamPayload | undefined {
    try {
      return JSON.parse(text) as StreamPayload;
    } catch {
      // Some compatible upstreams send plain text rather than JSON deltas.
      return undefined;
    }
  }
}

function skipDescription(skip: RouteSkip): string {
  return skip.code + ': ' + skip.message;
}

function unavailableMessage(vapi: VirtualApi, model: string, skips: RouteSkip[]): string {
  const route = 'Virtual API "' + vapi.name + '" (' + vapi.slug + ')';
  if (!skips.length) return 'No enabled upstream accounts configured for ' + route + '. Add an account in the DeepRoute dashboard.';
  const matchingSkip = skips.find(skip => skip.supportsModel);
  if (matchingSkip) {
    return 'No available upstream accounts for ' + route + '. ' + matchingSkip.message;
  }
  const other = skips.find(skip => skip.code !== 'model_not_in_catalog');
  if (skips.some(skip => skip.code === 'model_not_in_catalog')) {
    return `Model "${model}" wasn't found in any synced provider catalog for ${route}. Sync models or pick a listed model.` +
      (other ? ' ' + other.message : '');
  }
  return 'No available upstream accounts for ' + route + '. ' + skips[0].message;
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

function buildModelsList(router: RoutingEngine, vapi: VirtualApi) {
  const modelIds = router.availableModels(vapi);
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    object: 'list',
    data: modelIds.map((id) => ({
      id,
      object: 'model',
      created: nowSec,
      owned_by: 'deeproute',
    })),
  };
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
    endpointPath: '/models' | '/chat/completions' | '/completions' | '/embeddings' | '/messages' | '/responses'
  ): Promise<void> {
    const requestId = `req_${crypto.randomBytes(8).toString('hex')}`;
    const startedAt = Date.now();
    const rawBody = (request.body ?? {}) as Record<string, unknown>;
    const requestedModel = typeof rawBody.model === 'string' && rawBody.model.trim()
      ? rawBody.model.trim() : endpointPath === '/models' ? '' : 'deepseek-chat';
    const isStream = Boolean(rawBody.stream) && endpointPath !== '/embeddings';
    let attemptsMade = 0;
    const skippedReasons: string[] = [];
    const refuse = (
      statusCode: number,
      error: { message: string; type: string; code?: string; details?: string[] },
      failed?: RouteCandidate
    ) => {
      this.telemetry.record({
        requestId, timestamp: new Date().toISOString(), virtualApiId: vapi.id, virtualApiSlug: vapi.slug,
        providerId: failed?.provider.id ?? null, providerName: failed?.provider.name ?? null,
        accountId: failed?.account.id ?? null, accountLabel: failed?.account.label ?? null,
        egressProfileId: failed?.egressProfile?.id ?? null, egressName: failed?.egressProfile?.name ?? null,
        requestedModel, upstreamModel: failed?.upstreamModel ?? null,
        statusCode, promptTokens: 0, completionTokens: 0, totalTokens: 0,
        latencyMs: Date.now() - startedAt, ttftMs: null, stream: isStream, attempts: attemptsMade,
        failoverReason: skippedReasons.join(', ') || null, errorMessage: error.message, isLocal: failed?.provider.isLocal ?? false,
      });
      if (!reply.sent && !reply.raw.destroyed && !reply.raw.headersSent) reply.status(statusCode).send({ error });
    };
    const safetyFailure = (reason: string) => refuse(reason === 'global_kill_switch_enabled' ? 503 : 429, {
      message: 'DeepRoute safety limit active: ' + reason, type: 'deeproute_safety_limit', code: reason,
    });

    if (!vapi.enabled) {
      return refuse(503, {
        message: `Virtual API route "${vapi.slug}" is disabled.`, type: 'service_unavailable', code: 'disabled_route',
      });
    }
    if (endpointPath === '/models') {
      reply.send(buildModelsList(this.router, vapi));
      return;
    }

    // 1. Global safety check
    let globalConfig = this.store.getGlobalConfig();
    const globalCheck = this.limiter.checkGlobal(globalConfig);
    if (!globalCheck.allowed) {
      return safetyFailure(globalCheck.reason!);
    }

    // 2. Virtual API limit check
    const vapiCheck = this.limiter.checkVirtualApi(vapi.id, vapi.limits);
    if (!vapiCheck.allowed) {
      if (vapiCheck.retryAfterMs) {
        reply.header('retry-after', String(Math.ceil(vapiCheck.retryAfterMs / 1000)));
      }
      return refuse(429, {
        message: 'Virtual API limit reached (' + vapi.slug + '): ' + vapiCheck.reason,
        type: 'rate_limit_error', code: vapiCheck.reason,
      });
    }

    // 3. Parse and validate body
    let serialized = globalConfig.maxRequestBodyBytes > 0 ? JSON.stringify(rawBody) : undefined;
    const bodySizeEstimate = serialized ? Buffer.byteLength(serialized) : 0;
    if (globalConfig.maxRequestBodyBytes > 0 && bodySizeEstimate > globalConfig.maxRequestBodyBytes) {
      return refuse(413, {
        message: 'Request payload (' + bodySizeEstimate + ' bytes) exceeds DeepRoute limit (' + globalConfig.maxRequestBodyBytes + ' bytes).',
        type: 'invalid_request_error', code: 'payload_too_large',
      });
    }

    const n = rawBody.n ?? 1;
    const bestOf = rawBody.best_of ?? 1;
    const promptBatch = Array.isArray(rawBody.prompt) && !isTokenSequence(rawBody.prompt)
      ? Math.max(1, rawBody.prompt.length) : 1;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 ||
        typeof bestOf !== 'number' || !Number.isSafeInteger(bestOf) || bestOf < 1 ||
        !Number.isSafeInteger(promptBatch * Math.max(n, bestOf))) {
      return refuse(400, { message: 'Invalid completion dimensions.', type: 'invalid_request_error' });
    }
    const completionFactor = promptBatch * Math.max(n, bestOf);
    const expectedChoices =
      endpointPath === '/completions'
        ? promptBatch * n
        : endpointPath === '/chat/completions'
          ? n
          : 1;
    const sessionKey = extractSessionKey(request, rawBody);

    // 4. Order once per logical request. After each await, rebuild eligibility
    // against the latest configuration without advancing rotation counters.
    const skips: RouteSkip[] = [];
    const candidates = this.router.selectCandidates(vapi, requestedModel, Date.now(), sessionKey, skips);
    skippedReasons.push(...skips.map(skipDescription));
    if (!candidates.length) {
      return refuse(503, {
        message: unavailableMessage(vapi, requestedModel, skips), details: skippedReasons,
        type: 'service_unavailable', code: 'no_upstreams',
      });
    }

    const initialRoute = vapi;
    const maxAttempts = Math.min(candidates.length, Math.max(1, vapi.maxRetries + 1));
    let validatedAtAttempt = 0;
    let eligible: Map<string, RouteCandidate> | undefined;
    let freshSkips: RouteSkip[] = [];
    let lastError = 'All upstream candidates failed or were rate-limited';
    let lastStatus = 503;
    let lastAttempt: RouteCandidate | undefined;
    let lastClientBlock: { reason: string; retryAfterMs?: number } | null = null;
    let nonClientSkips = false;

    const promptEstimate = estimatePromptTokens(rawBody);
    // Chat clients may use max_completion_tokens in place of max_tokens.
    const limitField = endpointPath === '/responses' ? 'max_output_tokens'
      : endpointPath === '/chat/completions' && rawBody.max_completion_tokens !== undefined
        ? 'max_completion_tokens' : 'max_tokens';
    const requested = rawBody[limitField];
    const requestedMax = typeof requested === 'number' && requested > 0 ? requested : 0;

    for (const original of candidates) {
      if (reply.raw.destroyed || reply.raw.headersSent) return;
      if (attemptsMade >= maxAttempts) break;

      if (validatedAtAttempt !== attemptsMade) {
        globalConfig = this.store.getGlobalConfig();
        if (globalConfig.globalKillSwitch) return safetyFailure('global_kill_switch_enabled');
        const current = this.store.getVirtualApi(vapi.id);
        if (!current?.enabled) {
          return refuse(503, { message: 'Virtual API was disabled or deleted.', type: 'service_unavailable', code: 'disabled_route' });
        }
        vapi = current;
        if (attemptsMade > vapi.maxRetries) break;
        freshSkips = [];
        const fresh = this.router.selectCandidates(vapi, requestedModel, Date.now(), null, freshSkips, true);
        eligible = new Map(fresh.map(c => [c.account.id, c]));
        validatedAtAttempt = attemptsMade;
        for (const reason of freshSkips.map(skipDescription)) {
          if (!skippedReasons.includes(reason)) skippedReasons.push(reason);
        }
      }
      // A refusal has no upstream. Attribute an exhausted request only when
      // the final error actually came from an attempted account.
      lastAttempt = undefined;
      const candidate = eligible ? eligible.get(original.account.id) : original;
      const removed = eligible && !original.groupId && initialRoute.targets.some(t => t.accountId === original.account.id) &&
        !vapi.targets.some(t => t.accountId === original.account.id);
      if (!candidate || candidate.groupId !== original.groupId || removed) {
        nonClientSkips = true;
        lastStatus = 503;
        const reason = freshSkips.find(skip => skip.accountId === original.account.id) ??
          freshSkips.find(skip => original.groupId && skip.groupId === original.groupId);
        lastError = reason ? skipDescription(reason) : 'deleted_target: target no longer eligible on this route.';
        if (!reason) skippedReasons.push(lastError);
        continue;
      }
      if ((original.useEgressPool && !candidate.useEgressPool) ||
          original.account.egressProfileId !== candidate.account.egressProfileId) {
        nonClientSkips = true;
        lastStatus = 503;
        lastError = 'egress_unavailable: the required exit changed during failover.';
        skippedReasons.push(lastError);
        continue;
      }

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
      if (!Number.isSafeInteger(tokens)) {
        return refuse(400, { message: 'Completion reservation is too large.', type: 'invalid_request_error' });
      }
      const retry = attemptsMade > 0;
      // Check and reserve synchronously, before yielding to any other admission.
      const clientChecks = [
        this.limiter.checkGlobal(globalConfig, now, tokens, retry),
        this.limiter.checkVirtualApi(vapi.id, vapi.limits, now, tokens, retry),
      ];
      const blocked = clientChecks.find(check => !check.allowed);
      if (blocked) {
        lastClientBlock = { reason: blocked.reason!, retryAfterMs: blocked.retryAfterMs };
        lastStatus = 429;
        lastError = blocked.reason!;
        if (nonClientSkips || attemptsMade > 0) skippedReasons.push(blocked.reason!);
        continue;
      }

      if (lastClientBlock && !skippedReasons.includes(lastClientBlock.reason)) {
        skippedReasons.push(lastClientBlock.reason);
      }

      const provCheck = this.limiter.checkProvider(
        candidate.provider.id,
        candidate.provider.limits,
        candidate.provider.offPeak,
        now,
        tokens
      );
      if (!provCheck.allowed) {
        nonClientSkips = true;
        lastStatus = 429;
        lastError = candidate.provider.name + ': ' + provCheck.reason;
        skippedReasons.push(lastError);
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
        nonClientSkips = true;
        lastStatus = accCheck.reason?.startsWith('circuit_') || accCheck.reason === 'account_cooldown' ? 503 : 429;
        lastError = candidate.account.label + ': ' + accCheck.reason;
        skippedReasons.push(lastError);
        continue;
      }

      const attemptEgress = this.router.resolveAttemptEgress(vapi, candidate);
      if (attemptEgress === undefined) {
        nonClientSkips = true;
        lastStatus = 503;
        lastError = candidate.account.label + ': egress_unavailable';
        skippedReasons.push(lastError);
        continue;
      }
      nonClientSkips = true;
      attemptsMade += 1;
      const activeCandidate =
        attemptEgress === candidate.egressProfile
          ? candidate
          : { ...candidate, egressProfile: attemptEgress };
      lastAttempt = activeCandidate;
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
          limitField,
          expectedChoices,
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
        const reason = /^(Upstream SSE|Empty upstream SSE|TTFT timeout)/.test(msg) ? msg.slice(0, 200) : 'ERR';
        skippedReasons.push(candidate.account.label + ': ' + reason);
        this.limiter.recordFailure(candidate.account.id, globalConfig, {
          errorMessage: msg,
        });
      } finally {
        release();
      }
    }

    if (attemptsMade === 0 && lastClientBlock && !nonClientSkips) {
      if (lastClientBlock.retryAfterMs) {
        reply.header('retry-after', String(Math.ceil(lastClientBlock.retryAfterMs / 1000)));
      }
      skippedReasons.length = 0;
      return refuse(429, {
        message: 'DeepRoute limit reached (' + vapi.slug + '): ' + lastClientBlock.reason,
        type: 'rate_limit_error',
        code: lastClientBlock.reason,
      });
    }

    refuse(lastStatus, {
      message: 'DeepRoute failover exhausted after ' + attemptsMade + ' attempt(s): ' + lastError,
      type: 'upstream_exhausted', code: 'all_candidates_failed', details: skippedReasons,
    }, lastAttempt);
  }

  private async executeCandidate(params: {
    requestId: string;
    vapi: VirtualApi;
    candidate: RouteCandidate;
    outputLimit: number;
    limitField: string;
    expectedChoices: number;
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
    const { outputLimit, limitField } = params;
    if (outputLimit > 0) {
      upstreamBody[limitField] = outputLimit;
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
    const abort = new AbortController();
    const { agent, release } = this.egress.acquireRequestAgent(candidate.egressProfile, targetUrl, {
      signal: abort.signal, timeoutMs: totalTimeoutMs,
    });

    const attempt = new Promise<AttemptOutcome>((resolve, reject) => {
      let detachClientListeners: (() => void) | undefined;
      let clientAborted = false;
      let ttftMs: number | null = null;
      const logAttempt = (statusCode: number, usage: UsageMetrics, error?: Error) => {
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
          stream: isStream,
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
          logAttempt(499, { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, error);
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
          const markFirstToken = () => {
            if (ttftMs !== null) return;
            ttftMs = Date.now() - attemptStart;
            clearTimeout(ttftTimer);
          };
          upstreamRes.on('error', fail);
          upstreamRes.once('aborted', () => fail(new Error('Upstream response aborted')));
          const statusCode = upstreamRes.statusCode ?? 502;
          const json = /^application\/(?:[\w.-]+\+)?json\s*(?:;|$)/i.test(upstreamRes.headers['content-type'] ?? '');
          const streaming = isStream && !json && statusCode >= 200 && statusCode < 300;
          if (!streaming) upstreamRes.once('data', markFirstToken);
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

          if (streaming) {
            const commit = () => {
              if (responseCommitted) return;
              markFirstToken();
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
            const inspector = new StreamInspector(params.expectedChoices);
            let carry = '';
            let prelude = '';
            let preludeBytes = 0;
            const consume = (text: string, atEof = false) => {
              if (settled) return;
              carry += text;
              // Some servers close after the last event without its blank line.
              if (atEof && carry.trim()) carry = carry.trimEnd() + '\n\n';
              let start = 0;
              let output = '';
              const separator = /\r?\n\r?\n/g;
              try {
                while (separator.test(carry)) {
                  const frame = carry.slice(start, separator.lastIndex);
                  start = separator.lastIndex;
                  const bytes = Buffer.byteLength(frame);
                  if (bytes > MAX_SSE_EVENT_BYTES) throw new Error('Upstream SSE event too large');
                  if (!inspector.inspect(frame, atEof) && !responseCommitted && !output) {
                    preludeBytes += bytes;
                    if (preludeBytes > MAX_SSE_EVENT_BYTES) throw new Error('Upstream SSE prelude too large');
                    prelude += frame;
                    continue;
                  }
                  output += frame;
                }
                carry = carry.slice(start);
                if (Buffer.byteLength(carry) > MAX_SSE_EVENT_BYTES) throw new Error('Upstream SSE event too large');
              } catch (error) {
                fail(error instanceof Error ? error : new Error('Invalid upstream SSE event'));
                return;
              }
              if (!output) return;
              if (atEof && !inspector.terminal) return fail(new Error('Upstream SSE stream aborted before completion'));
              commit();
              if (!reply.raw.write(prelude + output)) {
                upstreamRes.pause();
                reply.raw.once('drain', resume);
              }
              prelude = '';
            };
            upstreamRes.on('data', (chunk: Buffer) => consume(decoder.write(chunk)));

            finishStream = (error?: Error) => {
              reply.raw.off('drain', resume);
              if (!reply.raw.writableEnded && !reply.raw.destroyed && !clientAborted) {
                if (error) {
                  const message = error.message.startsWith('Upstream SSE error') ? error.message : 'Upstream stream aborted';
                  reply.raw.write('event: error\ndata: ' + JSON.stringify({ error: { message, type: 'upstream_error' } }) + '\n\n');
                }
                reply.raw.end();
              }
              const totalLatency = Date.now() - startedAt;
              let usage = inspector.usage;
              if (!usage) {
                const promptTokens = estimatePromptTokens(rawBody);
                const completionTokens = Math.ceil(inspector.chars / 4);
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
              logAttempt(clientAborted ? 499 : error ? 502 : statusCode, usage, error);
            };
            upstreamRes.on('end', () => {
              consume(decoder.end(), true);
              if (settled) return;
              if (!responseCommitted) return fail(new Error('Empty upstream SSE stream'));
              if (!inspector.terminal || carry.trim()) return fail(new Error('Upstream SSE stream aborted before completion'));
              if (!settle()) return;
              finishStream();
              resolve({ handled: true, ok: true });
            });
            return;
          }

          // Non-streaming JSON response
          const chunks: Buffer[] = [];
          let bytes = 0;
          upstreamRes.on('data', (chunk: Buffer) => {
            if (settled) return;
            bytes += chunk.length;
            if (bytes > MAX_RESPONSE_BYTES) return fail(new Error('Upstream response too large'));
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
                usage?: UpstreamUsage;
                output?: Array<{ content?: Array<{ text?: string }> }>;
                choices?: Array<{
                  message?: { content?: string; reasoning_content?: string };
                  text?: string;
                }>;
                content?: Array<{ text?: string }>;
                output_text?: string;
                error?: { message?: string };
              };
              if (statusCode >= 200 && statusCode < 300) {
                if (parsed.error) {
                  resolve({
                    handled: false, statusCode: 502,
                    errorMessage: upstreamErrorMessage(parsed.error) || 'Upstream returned a JSON error',
                  });
                  return;
                }
                if (parsed.usage) {
                  usage = readUsage(parsed.usage);
                } else {
                  const pt = estimatePromptTokens(rawBody);
                  const contentText =
                    (parsed.choices?.map(choice => (choice.message?.content ?? '') +
                      (choice.message?.reasoning_content ?? '') + (choice.text ?? '')).join('') ?? '') +
                    (parsed.content?.map((c) => c.text ?? '').join('') ?? '') +
                    (parsed.output_text ?? parsed.output?.map(item =>
                      item.content?.map(block => block.text ?? '').join('') ?? '').join('') ?? '');
                  const ct = estimateTokensFromText(contentText);
                  usage = { promptTokens: pt, completionTokens: ct, totalTokens: pt + ct };
                }
              } else {
                errorMessage = parsed.error?.message || rawText.slice(0, 300);
              }
            } catch {
              if (statusCode >= 200 && statusCode < 300) {
                const ct = upstreamRes.headers['content-type'] ?? 'application/json';
                if (/json/i.test(ct)) {
                  resolve({
                    handled: false,
                    statusCode: 502,
                    errorMessage: 'Upstream returned malformed JSON response',
                  });
                  return;
                }
              }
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
      const onClientAbort = () => {
        if (settled || reply.raw.writableEnded) return;
        clientAborted = true;
        fail(new Error('Client closed ' + (isStream ? 'SSE stream' : 'JSON request')));
      };
      // IncomingMessage also closes after a normally completed POST body.
      const onRequestClose = () => { if (!request.raw.complete) onClientAbort(); };
      request.raw.once('close', onRequestClose);
      reply.raw.once('close', onClientAbort);
      reply.raw.once('error', onClientAbort);
      detachClientListeners = () => {
        request.raw.off('close', onRequestClose);
        reply.raw.off('close', onClientAbort);
        reply.raw.off('error', onClientAbort);
      };
      req.end(body);
    });
    try {
      return await attempt;
    } finally {
      abort.abort();
      release();
    }
  }
}
