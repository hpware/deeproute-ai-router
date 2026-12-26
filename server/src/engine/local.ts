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
            reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 150)}`));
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
  const pushEntry = (entry: unknown) => {
    if (typeof entry === 'string' && entry.trim()) {
      models.push(entry.trim());
      return;
    }
    if (entry && typeof entry === 'object') {
      const obj = entry as { id?: unknown; name?: unknown; model?: unknown };
      const id =
        (typeof obj.id === 'string' && obj.id.trim()) ||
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
    const obj = payload as { models?: unknown; data?: unknown };
    if (Array.isArray(obj.data)) {
      for (const item of obj.data) pushEntry(item);
    }
    if (Array.isArray(obj.models)) {
      for (const item of obj.models) pushEntry(item);
    }
  }

  return Array.from(new Set(models));
}

export async function discoverLocalModels(
  store: RouterDatabase,
  provider: Provider,
  egress?: EgressManager
): Promise<LocalDiscoveryResult> {
  const started = Date.now();
  const base = provider.baseUrl.replace(/\/+$/, '');
  const urlsToTry: string[] = [];
  const addUrl = (u: string) => {
    if (!urlsToTry.includes(u)) urlsToTry.push(u);
  };

  let origin: string | null = null;
  try {
    origin = new URL(base).origin;
  } catch {
    origin = null;
  }

  if (provider.preset === 'ollama' && origin) {
    addUrl(`${origin}/api/tags`);
  }
  addUrl(`${base}/models`);
  if (origin) {
    addUrl(`${origin}/api/models`);
    addUrl(`${origin}/v1/models`);
  }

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

  const egressProfile =
    !provider.isLocal && authAccount?.egressProfileId
      ? store.getEgressProfile(authAccount.egressProfileId)
      : null;

  let lastError = 'Unreachable';

  for (const url of urlsToTry) {
    try {
      const targetUrl = new URL(url);
      const agent =
        egress && egressProfile && egressProfile.enabled
          ? egress.getAgentForUrl(egressProfile, targetUrl)
          : undefined;
      const payload = await fetchJson(url, { headers, agent });
      const uniqueModels = extractModelIds(payload);

      const latencyMs = Date.now() - started;
      store.updateProvider(provider.id, {
        discoveredModels: uniqueModels,
        lastHealthCheckAt: new Date().toISOString(),
        lastHealthStatus: 'healthy',
        lastLatencyMs: latencyMs,
      });

      return {
        providerId: provider.id,
        reachable: true,
        latencyMs,
        models: uniqueModels,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  const latencyMs = Date.now() - started;
  store.updateProvider(provider.id, {
    lastHealthCheckAt: new Date().toISOString(),
    lastHealthStatus: 'offline',
    lastLatencyMs: latencyMs,
  });

  return {
    providerId: provider.id,
    reachable: false,
    latencyMs,
    models: [],
    error: lastError,
  };
}
