import http from 'node:http';
import https from 'node:https';
import { isDeepStrictEqual } from 'node:util';
import type { LocalDiscoveryResult, Provider } from '@deeproute/shared';
import type { RouterDatabase } from '../db/database.js';
import type { EgressManager } from './egress.js';

const MAX_DISCOVERY_BYTES = 4 * 1024 * 1024; // 4 MiB cap (OpenRouter /v1/models can be ~1 MiB)

function fetchJson(
  urlStr: string,
  options: {
    timeoutMs?: number;
    headers?: Record<string, string>;
    agent?: http.Agent;
    signal?: AbortSignal;
  } = {}
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? 8000;
  if (options.signal?.aborted) {
    return Promise.reject(new Error('Model discovery cancelled'));
  }
  return new Promise((resolve, reject) => {
    const target = new URL(urlStr);
    const transport = target.protocol === 'https:' ? https : http;
    let settled = false;
    const settle = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(deadline);
      options.signal?.removeEventListener('abort', onAbort);
      return true;
    };
    const fail = (error: Error) => {
      if (!settle()) return;
      req.destroy();
      reject(error);
    };
    const onAbort = () => fail(new Error('Model discovery cancelled'));
    const req = transport.request(
      target,
      {
        method: 'GET',
        agent: options.agent,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'DeepRoute-Discovery/1.0',
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('error', fail);
        res.once('aborted', () => fail(new Error('Model catalog response aborted')));
        res.once('close', () => {
          if (!res.complete) fail(new Error('Model catalog response closed prematurely'));
        });
        res.on('data', (c: Buffer) => {
          if (settled) return;
          totalBytes += c.length;
          if (totalBytes > MAX_DISCOVERY_BYTES) {
            fail(new Error(`Model catalog exceeded ${MAX_DISCOVERY_BYTES} bytes`));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          if (!settle()) return;
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 500) >= 400) {
            const clean = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);
            const err = new Error(`HTTP ${res.statusCode}: ${clean || 'Request failed'}`) as Error & {
              statusCode?: number;
            };
            err.statusCode = res.statusCode ?? 500;
            reject(err);
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error(`Invalid JSON response from ${urlStr}`));
          }
        });
      }
    );
    const deadline = setTimeout(() => fail(new Error('Model discovery timed out after ' + timeoutMs + 'ms')), timeoutMs);
    deadline.unref();
    req.on('error', fail);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    req.end();
  });
}

function extractModelIds(payload: unknown, cloudflareSearch: boolean): string[] {
  const models: string[] = [];
  const pushEntry = (entry: unknown, preferName = false) => {
    if (typeof entry === 'string' && entry.trim()) {
      models.push(entry.trim());
      return;
    }
    if (entry && typeof entry === 'object') {
      const obj = entry as { id?: unknown; name?: unknown; model?: unknown };
      const id = preferName
        ? (typeof obj.name === 'string' && obj.name.trim()) ||
          (typeof obj.model === 'string' && obj.model.trim()) ||
          (typeof obj.id === 'string' && obj.id.trim()) ||
          ''
        : (typeof obj.id === 'string' && obj.id.trim()) ||
          (typeof obj.name === 'string' && obj.name.trim()) ||
          (typeof obj.model === 'string' && obj.model.trim()) ||
          '';
      if (id) {
        models.push(id);
        return;
      }
    }
    throw new Error('Invalid model catalog entry');
  };

  if (Array.isArray(payload)) {
    for (const item of payload) pushEntry(item);
    return Array.from(new Set(models));
  }

  if (payload && typeof payload === 'object') {
    const obj = payload as { models?: unknown; data?: unknown; result?: unknown; error?: unknown; success?: unknown };
    if (obj.error != null || obj.success === false) throw new Error('Model catalog returned an error');
    if (!Array.isArray(obj.data) && !Array.isArray(obj.models) && !(cloudflareSearch && Array.isArray(obj.result))) {
      throw new Error('Missing model catalog array');
    }
    if (Array.isArray(obj.data)) {
      for (const item of obj.data) pushEntry(item, false);
    }
    if (Array.isArray(obj.models)) {
      for (const item of obj.models) pushEntry(item, true);
    }
    // Cloudflare Workers AI (/ai/models/search) returns { result: [{ id: "<uuid>", name: "@cf/...", task: { name } }] }
    if (cloudflareSearch && Array.isArray(obj.result)) {
      const chatOrEmbedTasks = new Set(['text generation', 'text embeddings']);
      for (const item of obj.result) {
        if (item && typeof item === 'object') {
          const taskName = (item as { task?: { name?: unknown } }).task?.name;
          if (typeof taskName === 'string' && !chatOrEmbedTasks.has(taskName.toLowerCase())) {
            continue;
          }
        }
        pushEntry(item, true);
      }
    }
  } else throw new Error('Invalid model catalog response');

  return Array.from(new Set(models));
}

export const SAFE_EXTERNAL_ACCOUNT_ID = /^[a-zA-Z0-9_-]{1,120}$/;
export const CLOUDFLARE_ACCOUNT_ID_REGEX = /^[a-f0-9]{32}$/i;

export function resolveProviderBaseUrl(baseUrl: string, externalAccountId?: string | null): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (!trimmed.includes('{accountId}')) return trimmed;
  const cleanId = externalAccountId?.trim() ?? '';
  if (!cleanId) {
    throw new Error(
      'Provider baseUrl contains {accountId} placeholder — set the Account ID on this account (e.g., Cloudflare Account ID).'
    );
  }
  if (!SAFE_EXTERNAL_ACCOUNT_ID.test(cleanId)) {
    throw new Error('Invalid externalAccountId: must contain only letters, numbers, hyphens, or underscores.');
  }
  return trimmed.replace(/\{accountId\}/g, cleanId);
}

export function requiresFreeModel(preset: string | undefined, baseUrl: string): boolean {
  if (preset === 'openrouter' || preset === 'numes' || preset === 'vultr') return true;
  const host = URL.parse(baseUrl)?.hostname ?? '';
  return /(^|\.)(openrouter\.ai|numes\.ai|vultrinference\.com)$/.test(host);
}

export function isFreeModel(id: string): boolean {
  return id.endsWith(':free') || id === 'openrouter/free';
}

export async function probeModelsAtUrl(options: {
  baseUrl: string;
  preset?: string;
  timeoutMs?: number;
  freeOnly?: boolean;
  externalAccountId?: string | null;
  headers?: Record<string, string>;
  egress?: EgressManager;
  egressProfile?: ReturnType<RouterDatabase['getEgressProfile']>;
  signal?: AbortSignal;
}): Promise<{
  reachable: boolean;
  latencyMs: number;
  models: string[];
  sourceUrl?: string;
  error?: string;
}> {
  const started = Date.now();
  const deadline = started + (options.timeoutMs ?? 8000);
  let base: string;
  try {
    base = resolveProviderBaseUrl(options.baseUrl, options.externalAccountId);
  } catch (err) {
    return {
      reachable: false,
      latencyMs: 0,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const urlsToTry: string[] = [];
  const addUrl = (u: string) => {
    if (!urlsToTry.includes(u)) urlsToTry.push(u);
  };

  let origin: string | null = null;
  try {
    origin = new URL(base).origin;
  } catch {
    return {
      reachable: false,
      latencyMs: 0,
      models: [],
      error: `Invalid Base URL: ${options.baseUrl}`,
    };
  }

  if (options.preset === 'ollama') {
    addUrl(`${origin}/api/tags`);
  }
  if (options.preset === 'cloudflare' || base.includes('/ai/v1')) {
    // Filter to chat-compatible Text Generation models first (avoids mixing image/audio models)
    addUrl(`${base.replace(/\/v1$/, '')}/models/search?task=Text%20Generation&per_page=100`);
  }
  addUrl(`${base}/models`);
  addUrl(`${origin}/api/models`);
  addUrl(`${origin}/v1/models`);

  let primaryError: string | null = null;
  let lastError = 'Unreachable';

  const hasAuthHeader = Boolean(
    options.headers &&
      Object.keys(options.headers).some((k) => {
        const lower = k.toLowerCase();
        return lower === 'authorization' || lower === 'x-api-key';
      })
  );
  const headersWithoutAuth = options.headers
    ? Object.fromEntries(
        Object.entries(options.headers).filter(([k]) => {
          const lower = k.toLowerCase();
          return lower !== 'authorization' && lower !== 'x-api-key';
        })
      )
    : undefined;

  const opSignals = [options.signal, options.egress?.signal].filter(
    (s): s is AbortSignal => Boolean(s)
  );
  const opSignal = opSignals.length > 1 ? AbortSignal.any(opSignals) : opSignals[0];

  for (let i = 0; i < urlsToTry.length; i++) {
    if (opSignal?.aborted) {
      primaryError = primaryError ?? 'Model discovery cancelled';
      lastError = 'Model discovery cancelled';
      break;
    }
    const url = urlsToTry[i]!;
    const tryFetch = async (hdrs?: Record<string, string>) => {
      const fetchPage = async (href: string) => {
        if (opSignal?.aborted) throw new Error('Model discovery cancelled');
        const timeoutMs = deadline - Date.now();
        if (timeoutMs <= 0) throw new Error('Model discovery timed out');
        const abort = new AbortController();
        const combinedSignal = opSignal ? AbortSignal.any([abort.signal, opSignal]) : abort.signal;
        const lease = options.egress?.acquireRequestAgent(options.egressProfile ?? null, new URL(href), {
          signal: combinedSignal, timeoutMs,
        });
        try {
          return await fetchJson(href, {
            headers: hdrs,
            agent: lease?.agent,
            timeoutMs,
            signal: combinedSignal,
          });
        } finally {
          abort.abort();
          lease?.release();
        }
      };
      const payload = await fetchPage(url);
      const cloudflareSearch = url.includes('/models/search');
      const uniqueModels = new Set<string>(extractModelIds(payload, cloudflareSearch));

      // Handle Cloudflare /ai/models/search pagination (up to 5 pages max)
      if (cloudflareSearch && payload && typeof payload === 'object') {
        const info = (
          payload as { result_info?: { total_pages?: number; total_count?: number; per_page?: number } }
        ).result_info;
        const totalPages =
          info?.total_pages ??
          (info?.total_count && info?.per_page
            ? Math.ceil(info.total_count / info.per_page)
            : 1);
        const maxPages = Math.min(5, Math.max(1, totalPages));
        for (let page = 2; page <= maxPages; page++) {
          if (opSignal?.aborted) throw new Error('Model discovery cancelled');
          const pageUrl = `${url}&page=${page}`;
          const nextPayload = await fetchPage(pageUrl);
          for (const id of extractModelIds(nextPayload, true)) uniqueModels.add(id);
        }
      }

      let models = Array.from(uniqueModels);
      if (options.freeOnly && requiresFreeModel(options.preset, url)) {
        models = models.filter(isFreeModel);
      }

      return {
        reachable: true as const,
        latencyMs: Date.now() - started,
        models,
        sourceUrl: url,
      };
    };

    try {
      return await tryFetch(options.headers);
    } catch (err) {
      if (opSignal?.aborted) {
        primaryError = primaryError ?? 'Model discovery cancelled';
        lastError = 'Model discovery cancelled';
        break;
      }
      const status = (err as { statusCode?: number }).statusCode;
      const msg = err instanceof Error ? err.message : String(err);

      // Many public catalogs (e.g. Chutes.ai, OpenRouter, NVIDIA NIM) reject unscoped/bad
      // Bearer tokens on /v1/models with 401/403 even though unauthenticated /v1/models works.
      if ((status === 401 || status === 403) && hasAuthHeader && !opSignal?.aborted) {
        try {
          return await tryFetch(headersWithoutAuth);
        } catch {
          // Keep the original auth error
        }
      }

      if (i === 0 || (primaryError === null && status !== 404)) {
        primaryError = msg;
      }
      lastError = msg;
    }
  }

  return {
    reachable: false,
    latencyMs: Date.now() - started,
    models: [],
    error: primaryError ?? lastError,
  };
}

// Scope generations to the database instance, including independent in-memory routers.
const refreshes = new WeakMap<RouterDatabase, Map<string, number>>();
let nextGeneration = 0;

export async function discoverLocalModels(
  store: RouterDatabase,
  provider: Provider,
  egress?: EgressManager,
  signal?: AbortSignal
): Promise<LocalDiscoveryResult> {
  const catalog = {
    providerId: provider.id,
    providerName: provider.name,
    previousCount: provider.discoveredModels.length,
  };

  const selectAccount = () => {
    const accounts = store.listAccounts().filter(a => a.providerId === provider.id && a.enabled);
    const selected = accounts.find(a => a.apiKey) ?? accounts[0];
    if (!selected) return null;
    const { id, updatedAt, apiKey, externalAccountId, customHeaders, egressProfileId } = selected;
    return { id, updatedAt, apiKey, externalAccountId, customHeaders, egressProfileId };
  };
  const matchesConfig = () => {
    const current = store.getProvider(provider.id);
    return current && current.updatedAt === provider.updatedAt &&
      isDeepStrictEqual(current.discoveredModels, provider.discoveredModels) &&
      isDeepStrictEqual(current.defaultHeaders, provider.defaultHeaders) &&
      current.baseUrl === provider.baseUrl && current.preset === provider.preset &&
      current.category === provider.category && current.apiFormat === provider.apiFormat &&
      current.isLocal === provider.isLocal;
  };
  const superseded = () => ({
    ...catalog, reachable: false, latencyMs: 0, models: [], error: 'Model discovery superseded by a newer refresh or configuration.',
  });
  if (!matchesConfig()) return superseded();
  const generations = refreshes.get(store) ?? new Map<string, number>();
  refreshes.set(store, generations);
  const generation = ++nextGeneration;
  generations.set(provider.id, generation);

  // Use an enabled account's API key, headers, and pinned egress profile when available
  const authAccount = selectAccount();

  const headers: Record<string, string> = {
    ...provider.defaultHeaders,
    ...(authAccount?.customHeaders ?? {}),
  };
  if (authAccount?.apiKey) {
    headers.Authorization = `Bearer ${authAccount.apiKey}`;
  }

  let egressProfile: ReturnType<RouterDatabase['getEgressProfile']> = null;
  if (!provider.isLocal && authAccount?.egressProfileId && authAccount.egressProfileId !== 'egress_direct') {
    const pinned = store.getEgressProfile(authAccount.egressProfileId);
    if (!pinned?.enabled || !egress || store.getUnavailableManagedEgressIds().has(pinned.id)) {
      const msg = 'Pinned egress profile is disabled, disconnected or missing — discovery blocked (fail-closed).';
      store.updateProvider(provider.id, {
        lastHealthCheckAt: new Date().toISOString(),
        lastHealthStatus: 'offline',
        lastLatencyMs: 0,
      });
      return {
        ...catalog,
        reachable: false,
        latencyMs: 0,
        models: [],
        error: msg,
      };
    }
    egressProfile = pinned;
  }

  const probed = await probeModelsAtUrl({
    baseUrl: provider.baseUrl,
    preset: provider.preset,
    freeOnly: provider.category === 'deepseek-free',
    externalAccountId: authAccount?.externalAccountId,
    headers,
    egress,
    egressProfile,
    signal,
  });

  if (generations.get(provider.id) !== generation || !matchesConfig() ||
      !isDeepStrictEqual(authAccount, selectAccount())) return superseded();
  if (probed.reachable) {
    const now = new Date().toISOString();
    store.updateProvider(provider.id, {
      discoveredModels: probed.models,
      modelsSyncedAt: now,
      lastHealthCheckAt: now,
      lastHealthStatus: 'healthy',
      lastLatencyMs: probed.latencyMs,
    });
    return {
      ...catalog,
      reachable: true,
      latencyMs: probed.latencyMs,
      models: probed.models,
    };
  }

  store.updateProvider(provider.id, {
    lastHealthCheckAt: new Date().toISOString(),
    lastHealthStatus: 'offline',
    lastLatencyMs: probed.latencyMs,
  });

  return {
    ...catalog,
    reachable: false,
    latencyMs: probed.latencyMs,
    models: [],
    error: probed.error,
  };
}
