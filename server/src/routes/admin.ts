import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Account, LocalDiscoveryResult } from '@deeproute/shared';
import { maskApiKey, type AccountRecord, type RouterDatabase } from '../db/database.js';
import { PROVIDER_PRESETS } from '../db/presets.js';
import type { TelemetryService } from '../db/telemetry.js';
import type { EgressManager } from '../engine/egress.js';
import type { SafetyLimiter } from '../engine/limiter.js';
import {
  CLOUDFLARE_ACCOUNT_ID_REGEX,
  SAFE_EXTERNAL_ACCOUNT_ID,
  discoverLocalModels,
  probeModelsAtUrl,
} from '../engine/local.js';
import {
  buildPolicyRoutedWgQuickConfig,
  generateGluetunServiceYaml,
  parseVpnConfig,
  type VpnManager,
} from '../engine/vpn.js';

const rateLimitsSchema = z
  .object({
    rpm: z.number().int().min(0).optional(),
    rpd: z.number().int().min(0).optional(),
    tpm: z.number().int().min(0).optional(),
    tpd: z.number().int().min(0).optional(),
    maxConcurrency: z.number().int().min(0).optional(),
    maxTokensPerRequest: z.number().int().min(0).optional(),
    timeoutMs: z.number().int().min(0).optional(),
    ttftTimeoutMs: z.number().int().min(0).optional(),
  })
  .optional();

const egressCreateSchema = z.object({
  name: z.string().min(1).max(120),
  kind: z.enum(['direct', 'bind-ip', 'http-proxy', 'socks5-proxy']),
  proxyUrl: z.string().nullable().optional(),
  bindIp: z.string().nullable().optional(),
  region: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
});

const dataPolicySchema = z
  .object({
    storesData: z.boolean().optional(),
    trainsOnData: z.boolean().optional(),
    zeroDataRetention: z.boolean().optional(),
    notes: z.string().max(400).nullable().optional(),
  })
  .optional();

const UTC_HHMM_REGEX = /^([01]?\d|2[0-3]):[0-5]\d$/;

const offPeakSchema = z
  .object({
    enabled: z.boolean().optional(),
    startUtc: z
      .string()
      .regex(UTC_HHMM_REGEX, 'Use valid 24-hour UTC HH:MM (00:00–23:59), e.g. 16:30')
      .optional(),
    endUtc: z
      .string()
      .regex(UTC_HHMM_REGEX, 'Use valid 24-hour UTC HH:MM (00:00–23:59), e.g. 00:30')
      .optional(),
    mode: z.enum(['always', 'off-peak-only', 'prefer-off-peak']).optional(),
    offPeakLimitMultiplier: z.number().min(1).max(20).optional(),
  })
  .optional();

const providerCreateSchema = z.object({
  name: z.string().min(1).max(120),
  slug: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9-]+$/i, 'Slug must contain only letters, numbers, and hyphens'),
  category: z.enum(['deepseek-free', 'cloud-api', 'local']),
  preset: z.enum([
    'deepseek',
    'openrouter',
    'nvidia-nim',
    'chutes',
    'cloudflare',
    'groq',
    'cerebras',
    'sambanova',
    'together',
    'siliconflow',
    'ollama',
    'lmstudio',
    'vllm',
    'llamacpp',
    'custom',
  ]),
  baseUrl: z
    .string()
    .min(1)
    .refine(
      (val) => {
        try {
          const parsed = new URL(val.replace(/\{accountId\}/g, 'account-id-placeholder'));
          return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch {
          return false;
        }
      },
      { message: 'Must be a valid http(s) URL (may include {accountId} placeholder)' }
    ),
  defaultModel: z.string().max(200).optional().default(''),
  modelMap: z.record(z.string(), z.string()).optional(),
  defaultHeaders: z.record(z.string(), z.string()).optional(),
  supportsStreaming: z.boolean().optional(),
  isLocal: z.boolean().optional(),
  enabled: z.boolean().optional(),
  limits: rateLimitsSchema,
  dataPolicy: dataPolicySchema,
  offPeak: offPeakSchema,
});

const accountCreateSchema = z.object({
  providerId: z.string().min(1),
  label: z.string().min(1).max(120),
  apiKey: z.string().optional(),
  externalAccountId: z.string().max(120).nullable().optional(),
  egressProfileId: z.string().nullable().optional(),
  customHeaders: z.record(z.string(), z.string()).optional(),
  modelOverride: z.string().nullable().optional(),
  priority: z.number().int().min(0).max(1000).optional(),
  weight: z.number().int().min(1).max(1000).optional(),
  enabled: z.boolean().optional(),
  limits: rateLimitsSchema,
});

const accountUpdateSchema = accountCreateSchema.partial().extend({
  clearApiKey: z.boolean().optional(),
});

const virtualApiTargetSchema = z.object({
  accountId: z.string().min(1),
  weight: z.number().int().min(1).max(1000).default(1),
  order: z.number().int().min(0).default(0),
  modelOverride: z.string().nullable().optional(),
  fallbackOnly: z.boolean().optional(),
});

const virtualApiCreateSchema = z.object({
  name: z.string().min(1).max(120),
  slug: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9-]+$/i, 'Slug must contain only letters, numbers, and hyphens'),
  description: z.string().nullable().optional(),
  strategy: z
    .enum([
      'alternating',
      'round-robin',
      'weighted',
      'priority-failover',
      'least-loaded',
      'local-first',
    ])
    .optional(),
  alternateEvery: z.number().int().min(1).max(1000).optional(),
  targets: z.array(virtualApiTargetSchema).optional(),
  egressRotationIds: z.array(z.string()).optional(),
  fallbackToLocal: z.boolean().optional(),
  privacyMode: z.enum(['any', 'no-training', 'zdr-only']).optional(),
  requireAuth: z.boolean().optional(),
  maxRetries: z.number().int().min(0).max(20).optional(),
  limits: rateLimitsSchema,
  enabled: z.boolean().optional(),
});

const vpnProfileCreateSchema = z.object({
  name: z.string().min(1).max(120),
  protocol: z.enum(['wireguard', 'openvpn', 'gluetun-proxy']),
  rawConfig: z.string().min(1).max(65_536),
  region: z.string().nullable().optional(),
  providerHint: z.string().nullable().optional(),
  proxyUrl: z.string().nullable().optional(),
  autoCreateEgress: z.boolean().optional(),
});

const safetyConfigPatchSchema = z.object({
  globalKillSwitch: z.boolean().optional(),
  globalRpm: z.number().int().min(0).optional(),
  globalTpm: z.number().int().min(0).optional(),
  globalTpd: z.number().int().min(0).optional(),
  globalMaxConcurrency: z.number().int().min(0).optional(),
  maxRequestBodyBytes: z.number().int().min(1024).optional(),
  maxTokensClamp: z.number().int().min(0).optional(),
  defaultTimeoutMs: z.number().int().min(1000).optional(),
  defaultTtftTimeoutMs: z.number().int().min(1000).optional(),
  circuitBreakerThreshold: z.number().int().min(1).optional(),
  circuitBreakerCooldownMs: z.number().int().min(1000).optional(),
  rateLimitCooldownMs: z.number().int().min(1000).optional(),
  logRetentionRows: z.number().int().min(1000).optional(),
  ipProbeUrl: z.string().url().optional(),
});

function toPublicAccount(rec: AccountRecord, limiter: SafetyLimiter): Account {
  return {
    id: rec.id,
    providerId: rec.providerId,
    providerName: rec.providerName,
    providerPreset: rec.providerPreset,
    isLocal: rec.isLocal,
    label: rec.label,
    apiKeyMasked: maskApiKey(rec.apiKey),
    hasApiKey: rec.apiKey.length > 0,
    externalAccountId: rec.externalAccountId ?? null,
    egressProfileId: rec.egressProfileId,
    egressProfileName: rec.egressProfileName,
    customHeaders: rec.customHeaders,
    modelOverride: rec.modelOverride,
    priority: rec.priority,
    weight: rec.weight,
    enabled: rec.enabled,
    limits: rec.limits,
    runtime: limiter.getAccountRuntime(rec.id, rec.totalRequests, rec.totalTokens),
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

export function registerAdminRoutes(
  app: FastifyInstance,
  deps: {
    store: RouterDatabase;
    limiter: SafetyLimiter;
    egress: EgressManager;
    vpn: VpnManager;
    telemetry: TelemetryService;
    endpointMeta?: {
      splitMode: boolean;
      publicPort: number | null;
      adminPort: number | null;
      publicUrl: string | null;
    };
  }
): void {
  const { store, limiter, egress, vpn, telemetry, endpointMeta } = deps;

  // Optional Admin API token protection when DEEPROUTE_ADMIN_TOKEN is set
  app.addHook('onRequest', async (req, reply) => {
    const adminToken = process.env.DEEPROUTE_ADMIN_TOKEN?.trim();
    if (!adminToken) return;
    if (!req.url.startsWith('/api/') || req.url === '/api/health') return;
    const auth = req.headers.authorization;
    const bearer =
      typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')
        ? auth.slice(7).trim()
        : '';
    const headerToken = typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'].trim() : '';
    if (bearer !== adminToken && headerToken !== adminToken) {
      return reply.status(401).send({ error: 'Unauthorized: invalid or missing admin token' });
    }
  });

  app.get('/api/health', async () => ({
    status: 'ok',
    service: 'deeproute-ai-router',
    version: '1.0.0',
    uptimeSec: Math.floor(process.uptime()),
    splitMode: endpointMeta?.splitMode ?? false,
    publicPort: endpointMeta?.publicPort ?? null,
    adminPort: endpointMeta?.adminPort ?? null,
    publicUrl: endpointMeta?.publicUrl ?? null,
  }));

  app.get('/api/presets', async () => PROVIDER_PRESETS);

  app.get('/api/models', async () => {
    const providers = store.listProviders().filter((p) => p.enabled);
    const allModels = new Set<string>([
      'deepseek-chat',
      'deepseek-reasoner',
      'deepseek-r1',
      'deepseek-v3',
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-train',
    ]);
    const byProvider = providers.map((p) => {
      if (p.defaultModel) allModels.add(p.defaultModel);
      for (const alias of Object.keys(p.modelMap)) allModels.add(alias);
      for (const m of p.discoveredModels) allModels.add(m);
      return {
        providerId: p.id,
        providerName: p.name,
        isLocal: p.isLocal,
        defaultModel: p.defaultModel,
        modelMap: p.modelMap,
        discoveredModels: p.discoveredModels,
        lastHealthStatus: p.lastHealthStatus,
        lastHealthCheckAt: p.lastHealthCheckAt,
      };
    });
    return {
      models: Array.from(allModels),
      byProvider,
    };
  });

  app.post('/api/models/refresh', async () => {
    const providers = store.listProviders().filter((p) => p.enabled);
    const results: LocalDiscoveryResult[] = [];
    // Run up to 4 discoveries concurrently to keep socket bursts bounded
    const concurrency = 4;
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, providers.length) }, async () => {
      while (idx < providers.length) {
        const prov = providers[idx++]!;
        results.push(await discoverLocalModels(store, prov, egress));
      }
    });
    await Promise.all(workers);
    return { refreshed: results.length, results };
  });

  app.post('/api/models/probe-url', async (req, reply) => {
    const body = (req.body ?? {}) as {
      baseUrl?: string;
      providerId?: string;
      preset?: string;
      externalAccountId?: string | null;
      apiKey?: string;
      headers?: Record<string, string>;
    };
    if (body.providerId) {
      const provider = store.getProvider(body.providerId);
      if (provider) {
        const res = await discoverLocalModels(store, provider, egress);
        return res;
      }
    }
    if (!body.baseUrl || typeof body.baseUrl !== 'string') {
      return reply.status(400).send({ error: 'baseUrl is required' });
    }
    const headers: Record<string, string> = { ...(body.headers ?? {}) };
    if (body.apiKey?.trim()) {
      headers.Authorization = `Bearer ${body.apiKey.trim()}`;
    }
    return probeModelsAtUrl({
      baseUrl: body.baseUrl,
      preset: body.preset,
      externalAccountId: body.externalAccountId,
      headers,
      egress,
    });
  });

  // -------------------- Analytics & Logs --------------------

  app.get('/api/analytics/overview', async (req) => {
    const query = req.query as { hours?: string };
    const hours = Number(query.hours) || 24;
    return telemetry.getOverview(hours);
  });

  app.get('/api/logs', async (req) => {
    telemetry.flush();
    const query = req.query as { limit?: string; offset?: string };
    const limit = Number(query.limit) || 100;
    const offset = Number(query.offset) || 0;
    return store.listRequestLogs(limit, offset);
  });

  app.delete('/api/logs', async () => {
    telemetry.flush();
    store.db.prepare('DELETE FROM request_logs').run();
    return { cleared: true };
  });

  // -------------------- Egress (IP / VPN / Proxy) --------------------

  app.get('/api/egress', async () => store.listEgressProfiles());

  app.get('/api/egress/interfaces', async () => egress.listHostInterfaces());

  app.post('/api/egress', async (req, reply) => {
    const parsed = egressCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const created = store.createEgressProfile(parsed.data);
    return reply.status(201).send(created);
  });

  app.put('/api/egress/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = egressCreateSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const updated = store.updateEgressProfile(id, parsed.data);
    if (!updated) return reply.status(404).send({ error: 'Egress profile not found' });
    egress.invalidate(id);
    return updated;
  });

  app.delete('/api/egress/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (id === 'egress_direct') {
      return reply.status(400).send({ error: 'Cannot delete built-in Direct egress profile' });
    }
    egress.invalidate(id);
    const ok = store.deleteEgressProfile(id);
    if (!ok) return reply.status(404).send({ error: 'Egress profile not found' });
    return { deleted: true };
  });

  app.post('/api/egress/:id/probe', async (req, reply) => {
    const { id } = req.params as { id: string };
    const profile = store.getEgressProfile(id);
    if (!profile) return reply.status(404).send({ error: 'Egress profile not found' });
    const body = (req.body ?? {}) as { probeUrl?: string };
    return egress.probeProfile(store, profile, body.probeUrl);
  });

  app.post('/api/egress/probe-all', async (req) => {
    const body = (req.body ?? {}) as { probeUrl?: string };
    const profiles = store.listEgressProfiles().filter((p) => p.enabled);
    return Promise.all(profiles.map((p) => egress.probeProfile(store, p, body.probeUrl)));
  });

  /**
   * Auto-registers all non-internal IPv4 network interfaces on the Proxmox node/VM
   * as bind-ip Egress Profiles (e.g., 5 NIC / VPN exit interfaces in one click).
   */
  app.post('/api/egress/sync-interfaces', async () => {
    const ifaces = egress
      .listHostInterfaces()
      .filter((i) => !i.internal && i.family === 'IPv4');
    const existing = store.listEgressProfiles();
    const existingBinds = new Set(existing.map((e) => e.bindIp).filter(Boolean));
    const created = [];

    for (const iface of ifaces) {
      if (existingBinds.has(iface.address) || existingBinds.has(iface.name)) {
        continue;
      }
      const prof = store.createEgressProfile({
        name: `NIC ${iface.name} (${iface.address})`,
        kind: 'bind-ip',
        bindIp: iface.address,
        region: iface.name,
        notes: `Auto-discovered host interface ${iface.name}`,
        enabled: true,
      });
      created.push(prof);
      existingBinds.add(iface.address);
    }

    return {
      discovered: ifaces.length,
      createdCount: created.length,
      created,
      profiles: store.listEgressProfiles(),
    };
  });

  // -------------------- VPN Profiles --------------------

  app.get('/api/vpn-profiles', async () => store.listVpnProfiles());

  app.post('/api/vpn-profiles', async (req, reply) => {
    const parsed = vpnProfileCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const { name, protocol, rawConfig, region, providerHint, proxyUrl, autoCreateEgress } =
      parsed.data;

    const info = parseVpnConfig(protocol, rawConfig);
    const slot = store.allocateNextVpnSlot();

    let egressProfileId: string | null = null;
    if (autoCreateEgress !== false) {
      if (protocol === 'gluetun-proxy' || proxyUrl) {
        const ep = store.createEgressProfile({
          name: `VPN ${name}`,
          kind: 'http-proxy',
          proxyUrl: proxyUrl || `http://vpn-${slot.interfaceName}:8888`,
          region: region ?? null,
          notes: `Linked to VPN profile "${name}" (${protocol})`,
          enabled: true,
        });
        egressProfileId = ep.id;
      } else {
        const ep = store.createEgressProfile({
          name: `VPN ${name} (${info.tunnelIp || slot.interfaceName})`,
          kind: 'bind-ip',
          bindIp: info.tunnelIp || slot.interfaceName,
          region: region ?? slot.interfaceName,
          notes: `Linked to ${protocol} VPN profile "${name}" (table ${slot.routingTable})`,
          enabled: true,
        });
        egressProfileId = ep.id;
      }
    }

    const created = store.createVpnProfile({
      name,
      protocol,
      interfaceName: slot.interfaceName,
      routingTable: slot.routingTable,
      tunnelIp: info.tunnelIp,
      endpoint: info.endpoint,
      region: region ?? null,
      providerHint: providerHint ?? null,
      egressProfileId,
      rawConfig: info.sanitizedConfig,
      configPreview: info.redactedPreview,
    });

    return reply.status(201).send(created);
  });

  app.post('/api/vpn-profiles/:id/connect', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await vpn.connectProfile(id);
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/vpn-profiles/:id/disconnect', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await vpn.disconnectProfile(id);
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/vpn-profiles/:id/export', async (req, reply) => {
    const { id } = req.params as { id: string };
    const rec = store.getVpnProfileRecord(id);
    if (!rec) return reply.status(404).send({ error: 'VPN profile not found' });
    return {
      id: rec.id,
      name: rec.name,
      interfaceName: rec.interfaceName,
      routingTable: rec.routingTable,
      wgQuickConfig: rec.protocol === 'wireguard' ? buildPolicyRoutedWgQuickConfig(rec) : null,
      gluetunComposeYaml: generateGluetunServiceYaml(rec),
    };
  });

  app.delete('/api/vpn-profiles/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    await vpn.disconnectProfile(id).catch(() => {});
    const ok = store.deleteVpnProfile(id);
    if (!ok) return reply.status(404).send({ error: 'VPN profile not found' });
    return { deleted: true };
  });

  // -------------------- Providers & Local Models --------------------

  app.get('/api/providers', async () => store.listProviders());

  app.post('/api/providers', async (req, reply) => {
    const parsed = providerCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    try {
      const created = store.createProvider(parsed.data);
      return reply.status(201).send(created);
    } catch (err) {
      return reply.status(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/providers/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = providerCreateSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const updated = store.updateProvider(id, parsed.data);
    if (!updated) return reply.status(404).send({ error: 'Provider not found' });
    return updated;
  });

  app.delete('/api/providers/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = store.deleteProvider(id);
    if (!ok) return reply.status(404).send({ error: 'Provider not found' });
    return { deleted: true };
  });

  app.post('/api/providers/:id/discover', async (req, reply) => {
    const { id } = req.params as { id: string };
    const provider = store.getProvider(id);
    if (!provider) return reply.status(404).send({ error: 'Provider not found' });
    return discoverLocalModels(store, provider, egress);
  });

  // -------------------- Accounts --------------------

  app.get('/api/accounts', async () =>
    store.listAccounts().map((a) => toPublicAccount(a, limiter))
  );

  const validateExternalAccountId = (
    provider: { preset: string; baseUrl: string },
    externalAccountId: string | null | undefined
  ): string | null => {
    const trimmed = externalAccountId?.trim() ?? '';
    const needsId = provider.preset === 'cloudflare' || provider.baseUrl.includes('{accountId}');
    if (provider.preset === 'cloudflare') {
      if (!CLOUDFLARE_ACCOUNT_ID_REGEX.test(trimmed)) {
        return 'Cloudflare Workers AI requires a 32-character hexadecimal Account ID.';
      }
      return null;
    }
    if (needsId && !trimmed) {
      return 'This provider baseUrl contains {accountId} and requires an externalAccountId.';
    }
    if (trimmed && !SAFE_EXTERNAL_ACCOUNT_ID.test(trimmed)) {
      return 'externalAccountId may contain only letters, numbers, hyphens, and underscores.';
    }
    return null;
  };

  app.post('/api/accounts', async (req, reply) => {
    const parsed = accountCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const provider = store.getProvider(parsed.data.providerId);
    if (!provider) {
      return reply.status(400).send({ error: 'Provider does not exist' });
    }
    const extIdErr = validateExternalAccountId(provider, parsed.data.externalAccountId);
    if (extIdErr) {
      return reply.status(400).send({ error: extIdErr });
    }
    const created = store.createAccount({
      ...parsed.data,
      externalAccountId: parsed.data.externalAccountId?.trim() || null,
    });
    return reply.status(201).send(toPublicAccount(created, limiter));
  });

  app.put('/api/accounts/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = accountUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const existing = store.getAccount(id);
    if (!existing) return reply.status(404).send({ error: 'Account not found' });
    const nextProviderId = parsed.data.providerId ?? existing.providerId;
    const provider = store.getProvider(nextProviderId);
    if (!provider) {
      return reply.status(400).send({ error: 'Provider does not exist' });
    }
    const nextExternalId =
      parsed.data.externalAccountId !== undefined
        ? parsed.data.externalAccountId?.trim() || null
        : existing.externalAccountId;
    const extIdErr = validateExternalAccountId(provider, nextExternalId);
    if (extIdErr) {
      return reply.status(400).send({ error: extIdErr });
    }
    const { clearApiKey, apiKey, ...rest } = parsed.data;
    const patch: Parameters<RouterDatabase['updateAccount']>[1] = {
      ...rest,
      ...(parsed.data.externalAccountId !== undefined ? { externalAccountId: nextExternalId } : {}),
    };
    if (clearApiKey) {
      patch.apiKey = '';
    } else if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
      patch.apiKey = apiKey.trim();
    }
    const updated = store.updateAccount(id, patch);
    if (!updated) return reply.status(404).send({ error: 'Account not found' });
    return toPublicAccount(updated, limiter);
  });

  app.delete('/api/accounts/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = store.deleteAccount(id);
    if (!ok) return reply.status(404).send({ error: 'Account not found' });
    return { deleted: true };
  });

  app.post('/api/accounts/:id/reset', async (req, reply) => {
    const { id } = req.params as { id: string };
    const acc = store.getAccount(id);
    if (!acc) return reply.status(404).send({ error: 'Account not found' });
    limiter.resetAccount(id);
    return toPublicAccount(acc, limiter);
  });

  app.post('/api/accounts/reset-all', async () => {
    limiter.resetAllAccounts();
    return { reset: true };
  });

  // -------------------- Virtual APIs (Custom Routing Endpoints) --------------------

  app.get('/api/virtual-apis', async () => store.listVirtualApis());

  app.post('/api/virtual-apis', async (req, reply) => {
    const parsed = virtualApiCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    try {
      const created = store.createVirtualApi(parsed.data);
      return reply.status(201).send(created);
    } catch (err) {
      return reply.status(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/virtual-apis/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = virtualApiCreateSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    try {
      const updated = store.updateVirtualApi(id, parsed.data);
      if (!updated) return reply.status(404).send({ error: 'Virtual API not found' });
      return updated;
    } catch (err) {
      return reply.status(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/virtual-apis/:id/rotate-key', async (req, reply) => {
    const { id } = req.params as { id: string };
    const updated = store.rotateVirtualApiKey(id);
    if (!updated) return reply.status(404).send({ error: 'Virtual API not found' });
    return updated;
  });

  app.delete('/api/virtual-apis/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = store.deleteVirtualApi(id);
    if (!ok) return reply.status(404).send({ error: 'Virtual API not found' });
    return { deleted: true };
  });

  // -------------------- Global Safety Limits --------------------

  app.get('/api/safety', async () => store.getGlobalConfig());

  app.put('/api/safety', async (req, reply) => {
    const parsed = safetyConfigPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    return store.updateGlobalConfig(parsed.data);
  });
}
