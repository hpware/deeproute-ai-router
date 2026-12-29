import http from 'node:http';
import https from 'node:https';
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
  } = {}
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? 8000;
  return new Promise((resolve, reject) => {
    const target = new URL(urlStr);
    const transport = target.protocol === 'https:' ? https : http;
    const req = transport.request(
      target,
      {
        method: 'GET',
        agent: options.agent,
        timeout: timeoutMs,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'DeepRoute-Discovery/1.0',
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let overflow = false;
        res.on('data', (c: Buffer) => {
          totalBytes += c.length;
          if (totalBytes > MAX_DISCOVERY_BYTES) {
            overflow = true;
            req.destroy(new Error(`Model catalog exceeded ${MAX_DISCOVERY_BYTES} bytes`));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          if (overflow) return;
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
    req.on('timeout', () => req.destroy(new Error(`Timed out after ${timeoutMs}ms`)));
    req.on('error', reject);
    req.end();
  });
}

function extractModelIds(payload: unknown): string[] {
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
      if (id) models.push(id);
    }
  };

  if (Array.isArray(payload)) {
    for (const item of payload) pushEntry(item);
    return Array.from(new Set(models));
  }

  if (payload && typeof payload === 'object') {
    const obj = payload as { models?: unknown; data?: unknown; result?: unknown };
    if (Array.isArray(obj.data)) {
      for (const item of obj.data) pushEntry(item, false);
    }
    if (Array.isArray(obj.models)) {
      for (const item of obj.models) pushEntry(item, true);
    }
    // Cloudflare Workers AI (/ai/models/search) returns { result: [{ id: "<uuid>", name: "@cf/...", task: { name } }] }
    if (Array.isArray(obj.result)) {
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
  }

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

export async function probeModelsAtUrl(options: {
  baseUrl: string;
  preset?: string;
  freeOnly?: boolean;
  externalAccountId?: string | null;
  headers?: Record<string, string>;
  egress?: EgressManager;
  egressProfile?: ReturnType<RouterDatabase['getEgressProfile']>;
}): Promise<{
  reachable: boolean;
  latencyMs: number;
  models: string[];
  sourceUrl?: string;
  error?: string;
}> {
  const started = Date.now();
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

  for (let i = 0; i < urlsToTry.length; i++) {
    const url = urlsToTry[i]!;
    const targetUrl = new URL(url);
    const agent =
      options.egress && options.egressProfile && options.egressProfile.enabled
        ? options.egress.getAgentForUrl(options.egressProfile, targetUrl)
        : undefined;

    const tryFetch = async (hdrs?: Record<string, string>) => {
      const payload = await fetchJson(url, { headers: hdrs, agent });
      const uniqueModels = new Set<string>(extractModelIds(payload));

      // Handle Cloudflare /ai/models/search pagination (up to 5 pages max)
      if (url.includes('/models/search') && payload && typeof payload === 'object') {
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
          const pageUrl = `${url}&page=${page}`;
          const nextPayload = await fetchJson(pageUrl, { headers: hdrs, agent });
          for (const id of extractModelIds(nextPayload)) uniqueModels.add(id);
        }
      }

      let models = Array.from(uniqueModels);
      const hostLower = targetUrl.hostname.toLowerCase();
      const isFreeSuffixGateway =
        options.preset === 'openrouter' ||
        options.preset === 'numes' ||
        hostLower === 'openrouter.ai' ||
        hostLower.endsWith('.openrouter.ai') ||
        hostLower === 'numes.ai' ||
        hostLower.endsWith('.numes.ai');
      if (isFreeSuffixGateway && options.freeOnly) {
        models = models.filter((id) => id.endsWith(':free') || id === 'openrouter/free');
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
      const status = (err as { statusCode?: number }).statusCode;
      const msg = err instanceof Error ? err.message : String(err);

      // Many public catalogs (e.g. Chutes.ai, OpenRouter, NVIDIA NIM) reject unscoped/bad
      // Bearer tokens on /v1/models with 401/403 even though unauthenticated /v1/models works.
      if ((status === 401 || status === 403) && hasAuthHeader) {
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

export async function discoverLocalModels(
  store: RouterDatabase,
  provider: Provider,
  egress?: EgressManager
): Promise<LocalDiscoveryResult> {
  const catalog = {
    providerId: provider.id,
    providerName: provider.name,
    previousCount: provider.discoveredModels.length,
  };

  // Use an enabled account's API key, headers, and pinned egress profile when available
  const accounts = store
    .listAccounts()
    .filter((a) => a.providerId === provider.id && a.enabled);
  const authAccount = accounts.find((a) => a.apiKey) ?? accounts[0] ?? null;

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
    if (!pinned || !pinned.enabled) {
      const msg = 'Pinned egress profile is disabled or missing — discovery blocked (fail-closed).';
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
  });

  if (probed.reachable) {
    store.updateProvider(provider.id, {
      discoveredModels: probed.models,
      lastHealthCheckAt: new Date().toISOString(),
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
