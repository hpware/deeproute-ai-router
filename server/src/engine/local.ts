import http from 'node:http';
import https from 'node:https';
import type { LocalDiscoveryResult, Provider } from '@deeproute/shared';
import type { RouterDatabase } from '../db/database.js';

function fetchJson(urlStr: string, timeoutMs = 6000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const target = new URL(urlStr);
    const transport = target.protocol === 'https:' ? https : http;
    const req = transport.request(
      target,
      {
        method: 'GET',
        timeout: timeoutMs,
        headers: { Accept: 'application/json' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 150)}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch (e) {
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

export async function discoverLocalModels(
  store: RouterDatabase,
  provider: Provider
): Promise<LocalDiscoveryResult> {
  const started = Date.now();
  const base = provider.baseUrl.replace(/\/+$/, '');
  const urlsToTry: string[] = [];

  if (provider.preset === 'ollama') {
    try {
      const origin = new URL(base).origin;
      urlsToTry.push(`${origin}/api/tags`);
    } catch {
      // fall through
    }
  }
  urlsToTry.push(`${base}/models`);

  let lastError = 'Unreachable';

  for (const url of urlsToTry) {
    try {
      const payload = (await fetchJson(url)) as {
        models?: Array<{ name?: string; model?: string; id?: string }>;
        data?: Array<{ id?: string; name?: string }>;
      };
      const models: string[] = [];
      if (Array.isArray(payload?.models)) {
        for (const m of payload.models) {
          const id = m.name || m.model || m.id;
          if (id) models.push(id);
        }
      } else if (Array.isArray(payload?.data)) {
        for (const m of payload.data) {
          const id = m.id || m.name;
          if (id) models.push(id);
        }
      }

      const latencyMs = Date.now() - started;
      const uniqueModels = Array.from(new Set(models));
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
