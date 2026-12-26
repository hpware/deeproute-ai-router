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
import type { RouteCandidate, RoutingEngine } from './router.js';

interface UsageMetrics {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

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
    statusCode === 408 ||
    statusCode === 429 ||
    statusCode >= 500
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

export class ProxyExecutor {
  constructor(
    private readonly store: RouterDatabase,
    private readonly limiter: SafetyLimiter,
    private readonly egress: EgressManager,
    private readonly router: RoutingEngine,
    private readonly telemetry: TelemetryService
  ) {}

  public async handleProxyRequest(
    request: FastifyRequest,
    reply: FastifyReply,
    vapi: VirtualApi,
    endpointPath: '/chat/completions' | '/completions' | '/embeddings'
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

    // 4. Select ordered route candidates
    const candidates = this.router.selectCandidates(vapi, requestedModel);
    if (candidates.length === 0) {
      reply.status(503).send({
        error: {
          message: `No enabled upstream accounts configured for Virtual API "${vapi.name}" (${vapi.slug}). Add an account in the DeepRoute dashboard.`,
          type: 'service_unavailable',
          code: 'no_upstreams',
        },
      });
      return;
    }

    const maxAttempts = Math.min(candidates.length, Math.max(1, vapi.maxRetries + 1));
    const skippedReasons: string[] = [];
    let attemptsMade = 0;
    let lastError = 'All upstream candidates failed or were rate-limited';
    let lastStatus = 503;

    for (const candidate of candidates) {
      if (attemptsMade >= maxAttempts) break;

      const provCheck = this.limiter.checkProvider(
        candidate.provider.id,
        candidate.provider.limits,
        candidate.provider.offPeak
      );
      if (!provCheck.allowed) {
        skippedReasons.push(`${candidate.provider.name}:${provCheck.reason}`);
        continue;
      }

      const accCheck = this.limiter.checkAccount(
        candidate.account.id,
        candidate.account.limits,
        globalConfig
      );
      if (!accCheck.allowed) {
        skippedReasons.push(`${candidate.account.label}:${accCheck.reason}`);
        continue;
      }

      attemptsMade += 1;
      const attemptEgress = this.router.resolveAttemptEgress(vapi, candidate);
      const activeCandidate =
        attemptEgress === candidate.egressProfile
          ? candidate
          : { ...candidate, egressProfile: attemptEgress };
      const release = this.limiter.acquireRequest(
        vapi.id,
        activeCandidate.account.id,
        activeCandidate.provider.id
      );

      try {
        const attempt = this.executeCandidate({
          requestId,
          vapi,
          candidate: activeCandidate,
          endpointPath,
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
        release();

        if (outcome.handled) {
          return;
        }

        // Retryable pre-stream failure -> record failure & continue to next candidate
        lastError = outcome.errorMessage;
        lastStatus = outcome.statusCode;
        skippedReasons.push(`${candidate.account.label}:HTTP_${outcome.statusCode}`);
        this.limiter.recordFailure(candidate.account.id, globalConfig, {
          statusCode: outcome.statusCode,
          retryAfterHeader: outcome.retryAfterHeader,
          errorMessage: outcome.errorMessage,
        });
      } catch (err) {
        release();
        const msg = err instanceof Error ? err.message : String(err);
        lastError = msg;
        lastStatus = 502;
        skippedReasons.push(`${candidate.account.label}:ERR`);
        this.limiter.recordFailure(candidate.account.id, globalConfig, {
          errorMessage: msg,
        });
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

    if (!reply.sent) {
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
    endpointPath: string;
    rawBody: Record<string, unknown>;
    serialized?: string;
    requestedModel: string;
    isStream: boolean;
    attemptsMade: number;
    skippedReasons: string[];
    reply: FastifyReply;
    globalConfig: ReturnType<RouterDatabase['getGlobalConfig']>;
    startedAt: number;
  }): Promise<
    | { handled: true }
    | { handled: false; statusCode: number; errorMessage: string; retryAfterHeader?: string }
  > {
    const {
      requestId,
      vapi,
      candidate,
      endpointPath,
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

    const effectiveClamp =
      candidate.account.limits.maxTokensPerRequest ||
      candidate.provider.limits.maxTokensPerRequest ||
      vapi.limits.maxTokensPerRequest ||
      globalConfig.maxTokensClamp;

    if (effectiveClamp > 0) {
      if (typeof upstreamBody.max_tokens === 'number' && upstreamBody.max_tokens > effectiveClamp) {
        upstreamBody.max_tokens = effectiveClamp;
      }
      if (
        typeof upstreamBody.max_completion_tokens === 'number' &&
        upstreamBody.max_completion_tokens > effectiveClamp
      ) {
        upstreamBody.max_completion_tokens = effectiveClamp;
      }
    }

    // Request stream usage metrics when supported by OpenAI-compatible servers
    if (isStream && upstreamBody.stream_options === undefined && !candidate.provider.isLocal) {
      upstreamBody.stream_options = { include_usage: true };
    }

    // Only reuse the size-check serialization when this attempt changed nothing.
    const unchanged = upstreamBody.model === rawBody.model &&
      upstreamBody.max_tokens === rawBody.max_tokens &&
      upstreamBody.max_completion_tokens === rawBody.max_completion_tokens &&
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

    if (candidate.account.apiKey) {
      headers.Authorization = `Bearer ${candidate.account.apiKey}`;
    }

    const totalTimeoutMs =
      candidate.account.limits.timeoutMs || vapi.limits.timeoutMs || globalConfig.defaultTimeoutMs;
    const ttftTimeoutMs =
      candidate.account.limits.ttftTimeoutMs ||
      vapi.limits.ttftTimeoutMs ||
      globalConfig.defaultTtftTimeoutMs;

    const attemptStart = Date.now();

    return new Promise((resolve, reject) => {
      let settled = false;
      let receivedFirstByte = false;
      let ttftMs: number | null = null;

      const req = transport.request(
        targetUrl,
        {
          method: 'POST',
          agent,
          headers,
        },
        (upstreamRes) => {
          clearTimeout(ttftTimer);
          const statusCode = upstreamRes.statusCode ?? 502;
          const retryAfterHeader =
            typeof upstreamRes.headers['retry-after'] === 'string'
              ? upstreamRes.headers['retry-after']
              : undefined;

          // If retryable error status before streaming, collect short error snippet & signal failover
          if (isRetryableStatus(statusCode)) {
            const errChunks: Buffer[] = [];
            let errBytes = 0;
            upstreamRes.on('data', (chunk: Buffer) => {
              if (errBytes < 8192) {
                errChunks.push(chunk.subarray(0, 8192 - errBytes));
                errBytes += chunk.length;
              }
            });
            upstreamRes.on('end', () => {
              clearTimeout(totalTimer);
              const errText = Buffer.concat(errChunks).toString('utf8').slice(0, 500);
              if (!settled) {
                settled = true;
                resolve({
                  handled: false,
                  statusCode,
                  retryAfterHeader,
                  errorMessage: errText || `Upstream returned HTTP ${statusCode}`,
                });
              }
            });
            upstreamRes.on('error', (err) => {
              clearTimeout(totalTimer);
              if (!settled) {
                settled = true;
                reject(err);
              }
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
            'x-deeproute-egress': safeHeaderValue(egressName),
            'x-deeproute-egress-ip': safeHeaderValue(egressIp),
            'x-deeproute-attempts': String(attemptsMade),
            'x-deeproute-model': safeHeaderValue(candidate.upstreamModel),
            'x-deeproute-data-trains': String(Boolean(candidate.provider.dataPolicy?.trainsOnData)),
            'x-deeproute-data-stores': String(Boolean(candidate.provider.dataPolicy?.storesData)),
            'x-deeproute-off-peak': String(Boolean(candidate.offPeakActive)),
          };

          if (isStream && statusCode >= 200 && statusCode < 300) {
            reply.hijack();
            reply.raw.writeHead(statusCode, {
              'Content-Type': upstreamRes.headers['content-type'] || 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
              ...responseHeaders,
            });

            const decoder = new StringDecoder('utf8');
            let lineCarry = '';
            let observedUsage: UsageMetrics | null = null;
            let streamedChars = 0;

            upstreamRes.on('data', (chunk: Buffer) => {
              if (!receivedFirstByte) {
                receivedFirstByte = true;
                ttftMs = Date.now() - attemptStart;
              }
              reply.raw.write(chunk);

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
                    };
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
                  }
                  const choice = parsed.choices?.[0];
                  if (choice?.delta?.content) streamedChars += choice.delta.content.length;
                  if (choice?.delta?.reasoning_content) {
                    streamedChars += choice.delta.reasoning_content.length;
                  }
                  if (choice?.text) streamedChars += choice.text.length;
                } catch {
                  // ignore partial or non-JSON SSE comments
                }
              }
              lineCarry = text.slice(start);
            });

            upstreamRes.on('end', () => {
              clearTimeout(totalTimer);
              reply.raw.end();
              const totalLatency = Date.now() - startedAt;
              let usage = observedUsage;
              if (!usage) {
                const promptTokens = estimatePromptTokens(rawBody);
                const completionTokens = Math.ceil(streamedChars / 4);
                usage = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
              }
              this.limiter.recordSuccess(
                vapi.id,
                candidate.account.id,
                usage.totalTokens,
                totalLatency,
                candidate.provider.id
              );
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
                stream: true,
                attempts: attemptsMade,
                failoverReason: skippedReasons.length > 0 ? skippedReasons.join(', ') : null,
                errorMessage: null,
                isLocal: candidate.provider.isLocal,
              });
              if (!settled) {
                settled = true;
                resolve({ handled: true });
              }
            });

            upstreamRes.on('error', (err) => {
              clearTimeout(totalTimer);
              try {
                reply.raw.end();
              } catch {
                // ignore
              }
              if (!settled) {
                settled = true;
                resolve({ handled: true });
              }
            });

            reply.raw.on('close', () => {
              if (!upstreamRes.complete) {
                req.destroy();
              }
            });
            return;
          }

          // Non-streaming JSON response
          const chunks: Buffer[] = [];
          upstreamRes.on('data', (chunk: Buffer) => {
            if (!receivedFirstByte) {
              receivedFirstByte = true;
              ttftMs = Date.now() - attemptStart;
            }
            chunks.push(chunk);
          });

          upstreamRes.on('end', () => {
            clearTimeout(totalTimer);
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
                };
                choices?: Array<{
                  message?: { content?: string; reasoning_content?: string };
                  text?: string;
                }>;
                error?: { message?: string };
              };
              if (statusCode >= 200 && statusCode < 300) {
                if (parsed.usage && typeof parsed.usage.total_tokens === 'number') {
                  usage = {
                    promptTokens: Number(parsed.usage.prompt_tokens ?? 0),
                    completionTokens: Number(parsed.usage.completion_tokens ?? 0),
                    totalTokens: Number(parsed.usage.total_tokens ?? 0),
                  };
                } else {
                  const pt = estimatePromptTokens(rawBody);
                  const contentText =
                    (parsed.choices?.[0]?.message?.content ?? '') +
                    (parsed.choices?.[0]?.message?.reasoning_content ?? '') +
                    (parsed.choices?.[0]?.text ?? '');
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
                candidate.provider.id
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

            if (!settled) {
              settled = true;
              resolve({ handled: true });
            }
          });

          upstreamRes.on('error', (err) => {
            clearTimeout(totalTimer);
            if (!settled) {
              settled = true;
              reject(err);
            }
          });
        }
      );

      const ttftTimer = setTimeout(() => {
        if (!receivedFirstByte) {
          req.destroy(new Error(`TTFT timeout after ${ttftTimeoutMs}ms`));
        }
      }, ttftTimeoutMs);
      ttftTimer.unref();

      const totalTimer = setTimeout(() => {
        req.destroy(new Error(`Total request timeout after ${totalTimeoutMs}ms`));
      }, totalTimeoutMs);
      totalTimer.unref();

      req.on('error', (err) => {
        clearTimeout(ttftTimer);
        clearTimeout(totalTimer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      req.end(body);
    });
  }
}
