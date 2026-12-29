import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Account, LocalDiscoveryResult } from '@deeproute/shared';
import { maskApiKey, type AccountRecord, type RouterDatabase } from '../db/database.js';
import { PROVIDER_PRESETS } from '../db/presets.js';
import type { TelemetryService } from '../db/telemetry.js';
import type { EgressManager } from '../engine/egress.js';
import type { SafetyLimiter } from '../engine/limiter.js';
import type { QuotaMonitor } from '../engine/quota.js';
import {
  CLOUDFLARE_ACCOUNT_ID_REGEX,
  SAFE_EXTERNAL_ACCOUNT_ID,
  discoverLocalModels,
  probeModelsAtUrl,
} from '../engine/local.js';
import {
  generateSshKeypair,
  isLocalPortFree,
  reservedAppPorts,
  validateSshTarget,
  type SshTunnelManager,
} from '../engine/ssh-tunnel.js';
import {
  VpnTunnelIpConflictError,
  assertUniqueTunnelIp,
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
    'inferaft',
    'aethercomputee',
    'ovh-ai',
    'modelscope',
    'amd-radeon',
    'pollinations',
    'orcarouter',
    'cheapllm',
    'supertoken',
    'beatapi',
    'synthetic',
    'fireworks',
    'deepinfra',
    'cliproxyapi',
    'anthropic',
    'openai',
    'opencode-go',
    'opendesign-go',
    'vercel-token-pass',
    'google-ai-studio',
    'mistral',
    'cohere',
    'zhipu',
    'scaleway',
    'dashscope',
    'moonshot',
    'hyperbolic',
    'vultr',
    'numes',
    'freepi',
    'runcomputer',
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
  apiFormat: z.enum(['openai', 'anthropic', 'cliproxyapi']).optional(),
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
  discoveredModels: z.array(z.string().max(240)).max(2000).optional(),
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
  authType: z.enum(['api-key', 'oauth-sub']).optional(),
  accountEmail: z.string().max(160).nullable().optional(),
  tokenExpiresAt: z.string().max(64).nullable().optional(),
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
      'fill-first',
      'weighted',
      'priority-failover',
      'least-loaded',
      'local-first',
    ])
    .optional(),
  alternateEvery: z.number().int().min(1).max(1000).optional(),
  targets: z.array(virtualApiTargetSchema).optional(),
  groupIds: z.array(z.string()).optional(),
  egressRotationIds: z.array(z.string()).optional(),
  fallbackToLocal: z.boolean().optional(),
  privacyMode: z.enum(['any', 'no-training', 'zdr-only']).optional(),
  requireAuth: z.boolean().optional(),
  maxRetries: z.number().int().min(0).max(20).optional(),
  limits: rateLimitsSchema,
  enabled: z.boolean().optional(),
});

const subscriptionGroupCreateSchema = z.object({
  name: z.string().min(1).max(120),
  slug: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9-]+$/i, 'Slug must contain only letters, numbers, and hyphens'),
  family: z
    .enum([
      'claude',
      'gpt',
      'opencode-go',
      'opendesign-go',
      'vercel-token-pass',
      'cloudflare',
      'deepseek',
      'mixed',
    ])
    .optional(),
  description: z.string().max(400).nullable().optional(),
  strategy: z.enum(['fill-first', 'round-robin', 'alternating', 'least-loaded']).optional(),
  modelPatterns: z.array(z.string().min(1).max(120)).optional(),
  accountIds: z.array(z.string()).optional(),
  sessionAffinity: z.boolean().optional(),
  sessionAffinityTtlSec: z.number().int().min(60).max(86_400).optional(),
  cooldownSec: z.number().int().min(0).max(86_400).optional(),
  enabled: z.boolean().optional(),
});

const cliproxyImportSchema = z.object({
  items: z
    .array(
      z.object({
        filename: z.string().max(200).optional(),
        content: z.string().min(2).max(200_000),
      })
    )
    .min(1)
    .max(50),
  familyOverride: z
    .enum([
      'claude',
      'gpt',
      'opencode-go',
      'opendesign-go',
      'vercel-token-pass',
      'cloudflare',
      'auto',
    ])
    .optional(),
  groupId: z.string().nullable().optional(),
  providerId: z.string().nullable().optional(),
  egressProfileId: z.string().nullable().optional(),
});

const bulkSubKeyImportSchema = z.object({
  family: z.enum([
    'claude',
    'gpt',
    'opencode-go',
    'opendesign-go',
    'vercel-token-pass',
    'cloudflare',
  ]),
  entries: z
    .array(
      accountCreateSchema.omit({ providerId: true }).partial({ label: true }).extend({
        apiKey: z.string().trim().min(1).max(4096),
      })
    )
    .min(1)
    .max(50),
  groupId: z.string().nullable().optional(),
  providerId: z.string().nullable().optional(),
  egressProfileId: z.string().nullable().optional(),
  rpdLimit: z.number().int().min(0).max(100_000).optional(),
  tpdLimit: z.number().int().min(0).max(1_000_000_000).optional(),
  baseUrlOverride: z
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
    )
    .optional(),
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

const sshTunnelCreateSchema = z.object({
  name: z.string().min(1).max(120),
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65_535).optional(),
  username: z.string().min(1).max(120),
  authMethod: z.enum(['key', 'password']).optional(),
  privateKey: z.string().max(65_536).optional(),
  publicKey: z.string().max(4096).nullable().optional(),
  password: z.string().max(2048).optional(),
  /** 0 = auto-assign a free local loopback port in 10810-11999 */
  localPort: z.number().int().min(0).max(65_535).optional(),
  proxyJump: z.string().max(255).nullable().optional(),
  region: z.string().max(80).nullable().optional(),
  autoConnect: z.boolean().optional(),
  autoCreateEgress: z.boolean().optional(),
  connectNow: z.boolean().optional(),
});

const sshTunnelUpdateSchema = sshTunnelCreateSchema.partial().extend({
  /** null = move to a fresh automatic port; 0 or omitted = keep the current one */
  localPort: z.number().int().min(0).max(65_535).nullable().optional(),
});

const groupMemberSchema = z.object({ accountId: z.string().min(1) });

type SubImportFamily = 'claude' | 'gpt' | 'opencode-go' | 'opendesign-go' | 'vercel-token-pass' | 'cloudflare';

/** Exact provider names (CLIProxyAPI `type` values and filename prefixes) per subscription family. */
const CLIPROXY_FAMILY_ALIASES = new Map<string, SubImportFamily>([
  ['claude', 'claude'],
  ['anthropic', 'claude'],
  ['codex', 'gpt'],
  ['chatgpt', 'gpt'],
  ['openai', 'gpt'],
  ['gpt', 'gpt'],
  ['opencode', 'opencode-go'],
  ['opencode-go', 'opencode-go'],
  ['opendesign', 'opendesign-go'],
  ['open-design', 'opendesign-go'],
  ['opendesign-go', 'opendesign-go'],
  ['vercel', 'vercel-token-pass'],
  ['token-pass', 'vercel-token-pass'],
  ['vercel-token-pass', 'vercel-token-pass'],
  ['cloudflare', 'cloudflare'],
]);

/**
 * A declared type is authoritative: an unsupported one is rejected whatever the file is called.
 * Only untyped files are judged by their token prefix, then by how the filename starts.
 */
function detectCliProxyFamily(declaredType: string, filename: string, token: string): SubImportFamily | null {
  if (declaredType) return CLIPROXY_FAMILY_ALIASES.get(declaredType.replace(/[\s_]+/g, '-')) ?? null;
  if (token.startsWith('vck_')) return 'vercel-token-pass';
  if (token.startsWith('sk-ant-')) return 'claude';
  const name = filename.toLowerCase().replace(/[\s_]+/g, '-');
  for (const [alias, family] of CLIPROXY_FAMILY_ALIASES) {
    if (name.startsWith(alias) && /^([^a-z0-9]|$)/.test(name.slice(alias.length))) return family;
  }
  return null;
}

/** The pathname as the router sees it: percent-decoded, without query, `//` or dot segments. */
function normalizedPathname(url: string): string {
  const raw = url.split(/[?#]/, 1)[0] ?? '';
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Malformed escapes: judge the raw form
  }
  return path.posix.normalize(`/${decoded}`);
}

function needsAdminToken(pathname: string): boolean {
  return (pathname === '/api' || pathname.startsWith('/api/')) && pathname !== '/api/health';
}

function egressFieldError(profile: {
  kind: string;
  bindIp?: string | null;
  proxyUrl?: string | null;
}): string | null {
  if (profile.kind === 'bind-ip' && !profile.bindIp?.trim()) {
    return 'An interface (bind-ip) egress profile requires bindIp: an IP address or interface name.';
  }
  if ((profile.kind === 'http-proxy' || profile.kind === 'socks5-proxy') && !profile.proxyUrl?.trim()) {
    return `A ${profile.kind} egress profile requires proxyUrl.`;
  }
  return null;
}

/** Container and VM plumbing that is never a real IP exit. */
const VIRTUAL_INTERFACE_REGEX = /^(lo\d*$|docker|br-|veth|virbr)/;

const safetyConfigPatchSchema = z.object({
  globalKillSwitch: z.boolean().optional(),
  globalRpm: z.number().int().min(0).optional(),
  globalRpd: z.number().int().min(0).optional(),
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

function toPublicAccount(rec: AccountRecord, limiter: SafetyLimiter, quota: QuotaMonitor): Account {
  return {
    id: rec.id,
    providerId: rec.providerId,
    providerName: rec.providerName,
    providerPreset: rec.providerPreset,
    isLocal: rec.isLocal,
    label: rec.label,
    apiKeyMasked: maskApiKey(rec.apiKey),
    hasApiKey: rec.apiKey.length > 0,
    authType: rec.authType ?? 'api-key',
    accountEmail: rec.accountEmail ?? null,
    tokenExpiresAt: rec.tokenExpiresAt ?? null,
    externalAccountId: rec.externalAccountId ?? null,
    egressProfileId: rec.egressProfileId,
    egressProfileName: rec.egressProfileName,
    customHeaders: rec.customHeaders,
    modelOverride: rec.modelOverride,
    priority: rec.priority,
    weight: rec.weight,
    enabled: rec.enabled,
    limits: rec.limits,
    runtime: {
      ...limiter.getAccountRuntime(rec.id, rec.totalRequests, rec.totalTokens),
      upstreamQuota: quota.getQuota(rec.id, Date.now(), rec),
    },
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

export function registerAdminRoutes(
  app: FastifyInstance,
  deps: {
    store: RouterDatabase;
    limiter: SafetyLimiter;
    quota: QuotaMonitor;
    egress: EgressManager;
    vpn: VpnManager;
    sshTunnels: SshTunnelManager;
    telemetry: TelemetryService;
    endpointMeta?: {
      splitMode: boolean;
      publicPort: number | null;
      adminPort: number | null;
      publicUrl: string | null;
    };
  }
): void {
  const { store, limiter, quota, egress, vpn, sshTunnels, telemetry, endpointMeta } = deps;

  // Optional Admin API token protection when DEEPROUTE_ADMIN_TOKEN is set
  app.addHook('onRequest', async (req, reply) => {
    const adminToken = process.env.DEEPROUTE_ADMIN_TOKEN?.trim();
    if (!adminToken) return;
    // Check the matched route, not the raw URL: `/%61pi/...` reaches `/api/...` routes.
    const route = req.routeOptions.url ?? '';
    if (route === '/api/health') return;
    if (!needsAdminToken(route) && !needsAdminToken(normalizedPathname(req.url))) return;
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
    const allModels = new Set<string>();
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

  const withClientAbort = (_req: FastifyRequest, reply: FastifyReply) => {
    const abort = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableEnded) abort.abort();
    };
    reply.raw.once('close', onClose);
    return {
      signal: abort.signal,
      cleanup: () => reply.raw.off('close', onClose),
    };
  };

  app.post('/api/models/refresh', async (req, reply) => {
    const { signal, cleanup } = withClientAbort(req, reply);
    const opSignal = AbortSignal.any([signal, egress.signal]);
    try {
      const providers = store.listProviders().filter((p) => p.enabled);
      const results: LocalDiscoveryResult[] = [];
      // Run up to 4 discoveries concurrently to keep socket bursts bounded
      const concurrency = 4;
      let idx = 0;
      const workers = Array.from({ length: Math.min(concurrency, providers.length) }, async () => {
        while (idx < providers.length && !opSignal.aborted) {
          const prov = providers[idx++]!;
          results.push(await discoverLocalModels(store, prov, egress, opSignal));
        }
      });
      await Promise.all(workers);
      return { refreshed: results.length, results };
    } finally {
      cleanup();
    }
  });

  app.post('/api/models/probe-url', async (req, reply) => {
    const body = (req.body ?? {}) as {
      baseUrl?: string;
      providerId?: string;
      preset?: string;
      category?: string;
      freeOnly?: boolean;
      externalAccountId?: string | null;
      apiKey?: string;
      headers?: Record<string, string>;
    };

    const existingProvider = body.providerId ? store.getProvider(body.providerId) : null;
    const baseUrl = body.baseUrl?.trim() || existingProvider?.baseUrl;
    if (!baseUrl) {
      return reply.status(400).send({ error: 'baseUrl is required' });
    }

    let parsedTarget: URL;
    try {
      parsedTarget = new URL(baseUrl.replace(/\{accountId\}/g, 'account-id-placeholder'));
      if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
        return reply.status(400).send({ error: 'baseUrl must use http:// or https://' });
      }
    } catch {
      return reply.status(400).send({ error: 'Invalid baseUrl' });
    }

    // Only inherit stored provider/account credentials when probing the SAME origin (scheme+host+port)
    // so changing a provider's Base URL in the form can never leak saved secrets to another host.
    let sameOrigin = false;
    if (existingProvider) {
      try {
        const savedOrigin = new URL(
          existingProvider.baseUrl.replace(/\{accountId\}/g, 'account-id-placeholder')
        ).origin;
        sameOrigin = savedOrigin === parsedTarget.origin;
      } catch {
        sameOrigin = false;
      }
    }

    const accounts =
      existingProvider && sameOrigin
        ? store.listAccounts().filter((a) => a.providerId === existingProvider.id && a.enabled)
        : [];
    const authAccount = accounts.find((a) => a.apiKey) ?? accounts[0] ?? null;

    const headers: Record<string, string> = {
      ...(body.headers ?? (sameOrigin ? existingProvider?.defaultHeaders : {}) ?? {}),
      ...(sameOrigin ? authAccount?.customHeaders ?? {} : {}),
    };
    const token = body.apiKey?.trim() || (sameOrigin ? authAccount?.apiKey : undefined);
    if (token && !headers.Authorization && !headers.authorization) {
      headers.Authorization = `Bearer ${token}`;
    }

    let egressProfile: ReturnType<RouterDatabase['getEgressProfile']> = null;
    if (
      existingProvider &&
      sameOrigin &&
      !existingProvider.isLocal &&
      authAccount?.egressProfileId &&
      authAccount.egressProfileId !== 'egress_direct'
    ) {
      const pinned = store.getEgressProfile(authAccount.egressProfileId);
      if (!pinned || !pinned.enabled || store.getUnavailableManagedEgressIds().has(pinned.id)) {
        return {
          reachable: false,
          latencyMs: 0,
          models: [],
          error: 'Pinned egress profile is disabled, disconnected or missing — probe blocked (fail-closed).',
        };
      }
      egressProfile = pinned;
    }

    const effectiveCategory = body.category ?? existingProvider?.category;
    const { signal, cleanup } = withClientAbort(req, reply);
    try {
      return await probeModelsAtUrl({
        baseUrl,
        preset: body.preset ?? existingProvider?.preset,
        freeOnly: body.freeOnly ?? effectiveCategory === 'deepseek-free',
        externalAccountId: body.externalAccountId ?? (sameOrigin ? authAccount?.externalAccountId : undefined),
        headers,
        egress,
        egressProfile,
        signal,
      });
    } finally {
      cleanup();
    }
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

  const annotateEgress = <T extends { id: string; enabled: boolean }>(
    profile: T,
    unavailable = store.getUnavailableManagedEgressIds()
  ) => ({
    ...profile,
    available: profile.enabled && !unavailable.has(profile.id),
  });

  app.get('/api/egress', async () => {
    const unavailable = store.getUnavailableManagedEgressIds();
    return store.listEgressProfiles().map((p) => annotateEgress(p, unavailable));
  });

  app.get('/api/egress/interfaces', async () => egress.listHostInterfaces());

  app.post('/api/egress', async (req, reply) => {
    const parsed = egressCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const fieldErr = egressFieldError(parsed.data);
    if (fieldErr) return reply.status(400).send({ error: fieldErr });
    const created = store.createEgressProfile(parsed.data);
    return reply.status(201).send(annotateEgress(created));
  });

  app.put('/api/egress/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = egressCreateSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const existing = store.getEgressProfile(id);
    if (!existing) return reply.status(404).send({ error: 'Egress profile not found' });
    // Only when routing fields change, so an already-broken profile can still be renamed or disabled.
    const { kind, bindIp, proxyUrl } = parsed.data;
    if (kind !== undefined || bindIp !== undefined || proxyUrl !== undefined) {
      const fieldErr = egressFieldError({ ...existing, ...parsed.data });
      if (fieldErr) return reply.status(400).send({ error: fieldErr });
    }
    const updated = store.updateEgressProfile(id, parsed.data);
    if (!updated) return reply.status(404).send({ error: 'Egress profile not found' });
    egress.invalidate(id);
    return annotateEgress(updated);
  });

  app.delete('/api/egress/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (id === 'egress_direct') {
      return reply.status(400).send({ error: 'Cannot delete built-in Direct egress profile' });
    }
    const pinnedAccounts = store.listAccounts().filter((a) => a.egressProfileId === id);
    if (pinnedAccounts.length > 0) {
      const names = pinnedAccounts.map((a) => a.label).slice(0, 5).join(', ');
      return reply.status(409).send({
        error: `Cannot delete egress while ${pinnedAccounts.length} account(s) are pinned to it (${names}). Re-pin or unpin them first so traffic cannot leak out the host IP.`,
      });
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
      .filter((i) => !i.internal && i.family === 'IPv4' && !VIRTUAL_INTERFACE_REGEX.test(i.name));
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
    if (protocol === 'wireguard') {
      try {
        assertUniqueTunnelIp(store, info.sanitizedConfig);
      } catch (err) {
        if (!(err instanceof VpnTunnelIpConflictError)) throw err;
        return reply.status(409).send({ error: err.message });
      }
    }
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
      return reply.status(err instanceof VpnTunnelIpConflictError ? 409 : 404).send({ error: err instanceof Error ? err.message : String(err) });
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
    const existing = store.getVpnProfileRecord(id);
    await vpn.disconnectProfile(id).catch(() => {});
    if (existing) vpn.removeConfigFile(existing); // it holds the private key
    const ok = store.deleteVpnProfile(id);
    if (!ok) return reply.status(404).send({ error: 'VPN profile not found' });
    if (existing?.egressProfileId) {
      store.updateEgressProfile(existing.egressProfileId, { enabled: false });
      egress.invalidate(existing.egressProfileId);
    }
    return { deleted: true };
  });

  // -------------------- SSH Dynamic SOCKS5 Tunnels --------------------

  const appPorts = (): Set<number> => {
    const ports = reservedAppPorts();
    for (const port of [endpointMeta?.publicPort, endpointMeta?.adminPort]) {
      if (port) ports.add(port);
    }
    return ports;
  };

  const allocateSshLocalPort = async (): Promise<number> => {
    const skip = appPorts();
    for (;;) {
      const port = store.nextAvailableSshLocalPort(skip); // throws once the range is exhausted
      if (await isLocalPortFree(port)) return port;
      skip.add(port);
    }
  };

  const localPortError = (port: number | null | undefined): string | null => {
    if (!port) return null;
    if (port < 1024) return 'Local SOCKS5 port must be 0 (auto) or between 1024 and 65535.';
    if (appPorts().has(port)) return `Local SOCKS5 port ${port} is used by DeepRoute itself; pick another port.`;
    return null;
  };

  app.get('/api/ssh-tunnels', async () => sshTunnels.listTunnels());

  app.post('/api/ssh-tunnels/generate-keypair', async (req, reply) => {
    const body = (req.body ?? {}) as { comment?: string };
    try {
      return await generateSshKeypair(body.comment);
    } catch (err) {
      return reply.status(500).send({
        error:
          err instanceof Error
            ? `Failed to generate SSH keypair: ${err.message}`
            : 'Failed to generate SSH keypair (is openssh-client installed?)',
      });
    }
  });

  app.post('/api/ssh-tunnels', async (req, reply) => {
    const parsed = sshTunnelCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const targetErr = validateSshTarget({
      host: parsed.data.host,
      username: parsed.data.username,
      proxyJump: parsed.data.proxyJump,
    });
    if (targetErr) {
      return reply.status(400).send({ error: targetErr });
    }
    const portErr = localPortError(parsed.data.localPort);
    if (portErr) return reply.status(400).send({ error: portErr });
    if ((parsed.data.authMethod ?? 'key') === 'key' && !parsed.data.privateKey?.trim()) {
      return reply.status(400).send({ error: 'A private key is required for SSH key authentication.' });
    }
    if (parsed.data.authMethod === 'password' && !parsed.data.password?.trim()) {
      return reply.status(400).send({ error: 'A password is required for SSH password authentication.' });
    }
    const localPort = parsed.data.localPort || (await allocateSshLocalPort());

    let egressProfileId: string | null = null;
    if (parsed.data.autoCreateEgress !== false) {
      const eg = store.createEgressProfile({
        name: `SSH SOCKS5: ${parsed.data.name.trim()}`,
        kind: 'socks5-proxy',
        proxyUrl: `socks5h://127.0.0.1:${localPort}`,
        region: parsed.data.region?.trim() || null,
        notes: `Managed SSH -D tunnel via ${parsed.data.username.trim()}@${parsed.data.host.trim()}:${parsed.data.port ?? 22}`,
        enabled: true,
      });
      egressProfileId = eg.id;
    }

    let created: ReturnType<RouterDatabase['createSshTunnel']>;
    try {
      created = store.createSshTunnel({
        name: parsed.data.name.trim(),
        host: parsed.data.host.trim(),
        port: parsed.data.port ?? 22,
        username: parsed.data.username.trim(),
        authMethod: parsed.data.authMethod ?? 'key',
        privateKey: parsed.data.privateKey ?? '',
        publicKey: parsed.data.publicKey?.trim() || null,
        password: parsed.data.password ?? '',
        localPort,
        proxyJump: parsed.data.proxyJump?.trim() || null,
        region: parsed.data.region?.trim() || null,
        autoConnect: parsed.data.autoConnect ?? true,
        egressProfileId,
      });
    } catch (err) {
      if (egressProfileId) store.deleteEgressProfile(egressProfileId);
      return reply.status(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
    if (parsed.data.connectNow) {
      // A failed connect leaves a saved tunnel in "error", which routing skips.
      await sshTunnels.connect(created.id).catch(() => {});
    }
    return reply.status(201).send(sshTunnels.getTunnel(created.id));
  });

  app.put('/api/ssh-tunnels/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = sshTunnelUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const existing = store.getSshTunnelRecord(id);
    if (!existing) return reply.status(404).send({ error: 'SSH tunnel not found' });

    const nextHost = parsed.data.host?.trim() ?? existing.host;
    const nextUser = parsed.data.username?.trim() ?? existing.username;
    const nextProxyJump =
      parsed.data.proxyJump !== undefined ? parsed.data.proxyJump?.trim() || null : existing.proxyJump;
    const targetErr = validateSshTarget({ host: nextHost, username: nextUser, proxyJump: nextProxyJump });
    if (targetErr) {
      return reply.status(400).send({ error: targetErr });
    }

    const portErr = localPortError(parsed.data.localPort);
    if (portErr) return reply.status(400).send({ error: portErr });
    // "" means "keep the saved password"; blanks-only is a mistake.
    if (parsed.data.password && !parsed.data.password.trim()) {
      return reply.status(400).send({ error: 'SSH password cannot be only whitespace.' });
    }
    const nextAuthMethod = parsed.data.authMethod ?? existing.authMethod;
    const hasEffectiveKey = Boolean(parsed.data.privateKey?.trim() || existing.privateKey.trim());
    const hasEffectivePassword = Boolean(parsed.data.password || existing.password.trim());
    if (nextAuthMethod === 'key' && !hasEffectiveKey) {
      return reply.status(400).send({ error: 'A private key is required for SSH key authentication.' });
    }
    if (nextAuthMethod === 'password' && !hasEffectivePassword) {
      return reply.status(400).send({ error: 'A password is required for SSH password authentication.' });
    }
    const wasConnected = sshTunnels.getTunnel(id)?.status === 'connected';
    const nextLocalPort =
      parsed.data.localPort === null
        ? await allocateSshLocalPort()
        : parsed.data.localPort || existing.localPort;

    const patch: Parameters<RouterDatabase['updateSshTunnel']>[1] = {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name.trim() } : {}),
      host: nextHost,
      ...(parsed.data.port !== undefined ? { port: parsed.data.port } : {}),
      username: nextUser,
      ...(parsed.data.authMethod !== undefined ? { authMethod: parsed.data.authMethod } : {}),
      ...(parsed.data.privateKey && parsed.data.privateKey.trim().length > 0
        ? { privateKey: parsed.data.privateKey }
        : {}),
      ...(parsed.data.publicKey !== undefined
        ? { publicKey: parsed.data.publicKey?.trim() || null }
        : {}),
      ...(parsed.data.password && parsed.data.password.length > 0
        ? { password: parsed.data.password }
        : {}),
      localPort: nextLocalPort,
      proxyJump: nextProxyJump,
      ...(parsed.data.region !== undefined ? { region: parsed.data.region?.trim() || null } : {}),
      ...(parsed.data.autoConnect !== undefined ? { autoConnect: parsed.data.autoConnect } : {}),
    };

    try {
      const updated = store.updateSshTunnel(id, patch);
      if (!updated) return reply.status(404).send({ error: 'SSH tunnel not found' });

      const portChanged = nextLocalPort !== existing.localPort;
      const nameChanged = updated.name !== existing.name;
      if (updated.egressProfileId && (portChanged || nameChanged)) {
        store.updateEgressProfile(updated.egressProfileId, {
          ...(portChanged ? { proxyUrl: `socks5h://127.0.0.1:${nextLocalPort}` } : {}),
          ...(nameChanged ? { name: `SSH SOCKS5: ${updated.name}` } : {}),
        });
        egress.invalidate(updated.egressProfileId);
      }
      if (wasConnected) {
        return await sshTunnels.connect(id);
      }
      return sshTunnels.toPublicProfile(updated);
    } catch (err) {
      return reply.status(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ssh-tunnels/:id/connect', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const profile = await sshTunnels.connect(id);
      if (profile.status === 'connected' && profile.egressProfileId) {
        const eg = store.getEgressProfile(profile.egressProfileId);
        if (eg) {
          egress.invalidate(eg.id);
          await egress.probeProfile(store, eg).catch(() => {});
        }
      }
      return profile;
    } catch (err) {
      return reply.status(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ssh-tunnels/:id/disconnect', async (req, reply) => {
    const { id } = req.params as { id: string };
    const profile = await sshTunnels.disconnect(id, false);
    if (!profile) return reply.status(404).send({ error: 'SSH tunnel not found' });
    return profile;
  });

  app.delete('/api/ssh-tunnels/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = store.getSshTunnelRecord(id);
    await sshTunnels.disconnect(id, true).catch(() => {});
    const ok = store.deleteSshTunnel(id);
    if (!ok) return reply.status(404).send({ error: 'SSH tunnel not found' });
    // Disable & invalidate the linked auto-created egress profile so stale pins fail closed
    if (existing?.egressProfileId) {
      store.updateEgressProfile(existing.egressProfileId, { enabled: false });
      egress.invalidate(existing.egressProfileId);
    }
    return { deleted: true };
  });

  // -------------------- Providers & Local Models --------------------

  const slugConflict = (slug: string | undefined, selfId?: string): string | null =>
    slug && store.listProviders().some((p) => p.slug === slug && p.id !== selfId)
      ? `A provider with slug "${slug}" already exists. Choose a different slug.`
      : null;

  app.get('/api/providers', async () => store.listProviders());

  app.post('/api/providers', async (req, reply) => {
    const parsed = providerCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const conflict = slugConflict(parsed.data.slug);
    if (conflict) return reply.status(409).send({ error: conflict });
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
    const conflict = store.getProvider(id) ? slugConflict(parsed.data.slug, id) : null;
    if (conflict) return reply.status(409).send({ error: conflict });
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
    const { signal, cleanup } = withClientAbort(req, reply);
    try {
      return await discoverLocalModels(store, provider, egress, signal);
    } finally {
      cleanup();
    }
  });

  // -------------------- Accounts --------------------

  app.get('/api/accounts', async () =>
    store.listAccounts().map((a) => toPublicAccount(a, limiter, quota))
  );

  app.post('/api/accounts/:id/usage', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.getAccount(id)) return reply.status(404).send({ error: 'Account not found' });
    const snapshot = await quota.refreshAccount(id);
    return { supported: snapshot !== null, accountId: id, quota: snapshot };
  });

  app.post('/api/accounts/refresh-usage', async () => {
    const results = await quota.refreshAll();
    return { refreshed: results.length, results };
  });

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
    return reply.status(201).send(toPublicAccount(created, limiter, quota));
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
    return toPublicAccount(updated, limiter, quota);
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
    return toPublicAccount(acc, limiter, quota);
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

  // -------------------- Subscription Groups (Claude Subs / GPT Subs / CLIProxyAPI) --------------------

  app.get('/api/subscription-groups', async () => store.listSubscriptionGroups());

  app.post('/api/subscription-groups', async (req, reply) => {
    const parsed = subscriptionGroupCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    try {
      const created = store.createSubscriptionGroup(parsed.data);
      return reply.status(201).send(created);
    } catch (err) {
      return reply.status(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/subscription-groups/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = subscriptionGroupCreateSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    try {
      const updated = store.updateSubscriptionGroup(id, parsed.data);
      if (!updated) return reply.status(404).send({ error: 'Subscription group not found' });
      return updated;
    } catch (err) {
      return reply.status(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/subscription-groups/:id/members', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = groupMemberSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const updated = store.addSubscriptionGroupMember(id, parsed.data.accountId);
    if (!updated) {
      const missing = store.getSubscriptionGroup(id) ? 'Account' : 'Subscription group';
      return reply.status(404).send({ error: `${missing} not found` });
    }
    return updated;
  });

  app.delete('/api/subscription-groups/:id/members/:accountId', async (req, reply) => {
    const { id, accountId } = req.params as { id: string; accountId: string };
    const updated = store.removeSubscriptionGroupMember(id, accountId);
    if (!updated) return reply.status(404).send({ error: 'Subscription group not found' });
    return updated;
  });

  app.delete('/api/subscription-groups/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = store.deleteSubscriptionGroup(id);
    if (!ok) return reply.status(404).send({ error: 'Subscription group not found' });
    return { deleted: true };
  });

  const ensureProviderForSubFamily = (
    family: SubImportFamily,
    providerIdOverride?: string | null,
    baseUrlOverride?: string
  ): string => {
    if (providerIdOverride && store.getProvider(providerIdOverride)) {
      return providerIdOverride;
    }
    const targetPreset =
      family === 'claude'
        ? 'anthropic'
        : family === 'gpt'
          ? 'openai'
          : family;
    const existing = store.listProviders().find((p) => p.preset === targetPreset);
    if (existing) return existing.id;

    const preset = PROVIDER_PRESETS.find(p => p.preset === targetPreset);
    if (!preset) throw new Error(`Missing provider preset: ${targetPreset}`);
    return store.createProvider({
      ...preset,
      slug: `${family}-${Date.now().toString(36)}`,
      baseUrl: baseUrlOverride ?? preset.baseUrl,
    }).id;
  };

  const ensureGroupForSubFamily = (family: SubImportFamily, groupIdOverride?: string | null) => {
    if (groupIdOverride) {
      const g = store.getSubscriptionGroup(groupIdOverride);
      if (g) return g;
    }
    const existing = store.listSubscriptionGroups().find((g) => g.family === family);
    if (existing) return existing;

    const defaults: Record<
      SubImportFamily,
      { name: string; baseSlug: string; description: string; patterns: string[] }
    > = {
      claude: {
        name: 'Claude Subs',
        baseSlug: 'claude-subs',
        description:
          'Grouped Claude subscriptions (fill-first + sticky sessions for Claude Code prompt cache).',
        patterns: ['claude-*'],
      },
      gpt: {
        name: 'GPT / Codex Subs',
        baseSlug: 'gpt-subs',
        description: 'Grouped ChatGPT / Codex subscriptions (fill-first + sticky sessions).',
        patterns: ['gpt-*', 'o1*', 'o3*', 'o4*', 'codex*'],
      },
      'opencode-go': {
        name: 'OpenCode Go Subs',
        baseSlug: 'opencode-go-subs',
        description:
          'Grouped OpenCode Go flat-rate accounts (DeepSeek, Kimi, GLM, MiniMax, Qwen, MiMo).',
        patterns: ['deepseek-*', 'kimi-*', 'glm-*', 'minimax-*', 'qwen*', 'mimo-*'],
      },
      'opendesign-go': {
        name: 'OpenDesign Go Subs',
        baseSlug: 'opendesign-go-subs',
        description:
          'Grouped OpenDesign Go accounts (https://amr-link.open-design.ai/v1) with fill-first + 429 spillover.',
        patterns: ['*'],
      },
      'vercel-token-pass': {
        name: 'Vercel Token Pass',
        baseSlug: 'vercel-token-pass',
        description:
          'Pooled Vercel AI Gateway Token Pass keys (https://ai-gateway.vercel.sh/v1) with fill-first draining and automatic 429/403 spillover across 5h windows and monthly allowances.',
        patterns: ['zai/*', 'deepseek/*', 'moonshotai/*', 'glm-*', 'deepseek-*', 'kimi-*', 'ergo*'],
      },
      cloudflare: {
        name: 'Cloudflare Free Pool',
        baseSlug: 'cloudflare-free',
        description:
          'Pooled free Cloudflare Workers AI accounts (10,000 Neurons/day each, resets 00:00 UTC) with automatic spillover.',
        patterns: ['@cf/*', 'gemma-*', 'llama-*', 'deepseek-*', 'qwen*'],
      },
    };
    const meta = defaults[family];
    const slug = store.getSubscriptionGroupBySlug(meta.baseSlug)
      ? `${meta.baseSlug}-${Date.now().toString(36).slice(-4)}`
      : meta.baseSlug;
    return store.createSubscriptionGroup({
      name: meta.name,
      slug,
      family,
      description: meta.description,
      strategy: 'fill-first',
      modelPatterns: meta.patterns,
      accountIds: [],
      sessionAffinity: true,
      sessionAffinityTtlSec: 1800,
      cooldownSec: 60,
      enabled: true,
    });
  };

  /**
   * Imports CLIProxyAPI auth JSON files (e.g. claude-*.json, codex-*.json, chatgpt-*.json,
   * opencode-*.json, opendesign-*.json), creates/reuses the matching provider & SubscriptionGroup,
   * and attaches each imported subscription account to that group.
   */
  app.post('/api/subscription-groups/import-cliproxy', async (req, reply) => {
    const parsed = cliproxyImportSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }

    // Omitted keeps an existing account's pin; an explicit null removes it.
    const importEgressId = parsed.data.egressProfileId === '' ? undefined : parsed.data.egressProfileId;
    if (importEgressId && !store.getEgressProfile(importEgressId)) {
      return reply.status(400).send({ error: 'Egress profile does not exist' });
    }

    const imported: Array<{
      accountId: string;
      label: string;
      family: SubImportFamily;
      groupId: string;
    }> = [];
    const errors: Array<{ filename: string; error: string }> = [];

    const familyLabelPrefix: Record<SubImportFamily, string> = {
      claude: 'Claude',
      gpt: 'GPT',
      'opencode-go': 'OpenCode Go',
      'opendesign-go': 'OpenDesign Go',
      'vercel-token-pass': 'Vercel Token Pass',
      cloudflare: 'Cloudflare Free',
    };

    for (let i = 0; i < parsed.data.items.length; i++) {
      const item = parsed.data.items[i]!;
      const fname = item.filename || `cliproxy-${i + 1}.json`;
      try {
        const raw = JSON.parse(item.content) as Record<string, unknown>;
        const declaredType =
          [raw.type, raw.provider, raw.service]
            .map((value) => String(value ?? '').trim().toLowerCase())
            .find(Boolean) ?? '';

        // Extract bearer/access token from standard CLIProxyAPI auth JSON fields
        const tokenObj = (raw.token && typeof raw.token === 'object' ? raw.token : null) as Record<
          string,
          unknown
        > | null;
        const accessToken = String(
          raw.access_token ??
            raw.accessToken ??
            tokenObj?.access_token ??
            tokenObj?.accessToken ??
            raw.api_key ??
            raw.apiKey ??
            ''
        ).trim();

        if (!accessToken) {
          errors.push({ filename: fname, error: 'Missing access_token / api_key in JSON' });
          continue;
        }

        // Never default to GPT: that would send e.g. a Gemini token to api.openai.com.
        const override = parsed.data.familyOverride;
        const detectedFamily =
          override && override !== 'auto' ? override : detectCliProxyFamily(declaredType, fname, accessToken);

        if (!detectedFamily) {
          errors.push({
            filename: fname,
            error: `Unsupported provider type "${declaredType || 'unknown'}". Supported: claude, codex/chatgpt/openai, opencode, opendesign, vercel, cloudflare (or choose a family override).`,
          });
          continue;
        }

        const email =
          typeof raw.email === 'string' && raw.email.trim()
            ? raw.email.trim()
            : typeof raw.account_email === 'string' && raw.account_email.trim()
              ? raw.account_email.trim()
              : null;

        const expiresRaw = raw.expired ?? raw.expires_at ?? raw.expiresAt ?? tokenObj?.expiry;
        const tokenExpiresAt =
          typeof expiresRaw === 'string' && expiresRaw.trim()
            ? expiresRaw.trim()
            : typeof expiresRaw === 'number' && Number.isFinite(expiresRaw)
              ? new Date(expiresRaw > 1e12 ? expiresRaw : expiresRaw * 1000).toISOString()
              : null;

        const label =
          (typeof raw.label === 'string' && raw.label.trim()) ||
          (email
            ? `${familyLabelPrefix[detectedFamily]} (${email})`
            : fname.replace(/\.json$/i, ''));

        const chatGptAccountId =
          typeof raw.account_id === 'string' && raw.account_id.trim()
            ? raw.account_id.trim()
            : typeof raw.accountId === 'string' && raw.accountId.trim()
              ? raw.accountId.trim()
              : null;

        // All or nothing per file, so a failure cannot leave an orphaned account behind.
        const result = store.transaction(() => {
          const providerId = ensureProviderForSubFamily(detectedFamily, parsed.data.providerId);
          const group = ensureGroupForSubFamily(detectedFamily, parsed.data.groupId);

          const authType = detectedFamily === 'gpt' || detectedFamily === 'claude' ? 'oauth-sub' : 'api-key';
          const existing = store.findImportAccount(providerId, authType, chatGptAccountId, email);
          const credentials = {
            apiKey: accessToken,
            tokenExpiresAt,
            externalAccountId: chatGptAccountId,
            accountEmail: email ?? existing?.accountEmail ?? null,
            customHeaders: {
              ...existing?.customHeaders,
              ...(detectedFamily === 'gpt' && chatGptAccountId ? { 'ChatGPT-Account-Id': chatGptAccountId } : {}),
            },
          };
          const account = existing
            ? store.updateAccount(existing.id, {
                ...credentials,
                ...(importEgressId !== undefined ? { egressProfileId: importEgressId } : {}),
              })!
            : store.createAccount({
                ...credentials,
                providerId,
                label,
                authType,
                egressProfileId: importEgressId ?? null,
              });
          store.addSubscriptionGroupMember(group.id, account.id);

          return { accountId: account.id, label: account.label, family: detectedFamily, groupId: group.id };
        });
        imported.push(result);
      } catch (err) {
        errors.push({
          filename: fname,
          error: err instanceof Error ? err.message : 'Invalid JSON',
        });
      }
    }

    return reply.status(imported.length > 0 ? 201 : 400).send({
      importedCount: imported.length,
      imported,
      errors,
    });
  });

  /**
   * Bulk-adds API-key based subscription/free-tier accounts (OpenCode Go, OpenDesign Go,
   * Cloudflare Workers AI Free, Claude, GPT) and attaches them to the matching provider
   * & SubscriptionGroup in one call.
   */
  app.post('/api/subscription-groups/import-keys', async (req, reply) => {
    const parsed = bulkSubKeyImportSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }

    const {
      family,
      entries,
      groupId,
      providerId,
      egressProfileId,
      rpdLimit,
      tpdLimit,
      baseUrlOverride,
    } = parsed.data;

    // Validate Cloudflare 32-hex Account IDs up front before mutating DB
    if (family === 'cloudflare') {
      for (let i = 0; i < entries.length; i++) {
        const cfId = entries[i]!.externalAccountId?.trim() ?? '';
        if (!CLOUDFLARE_ACCOUNT_ID_REGEX.test(cfId)) {
          return reply.status(400).send({
            error: `Entry #${i + 1}: Cloudflare Workers AI requires a 32-character hexadecimal Account ID (format: accountId | apiToken or Label | accountId | apiToken).`,
          });
        }
      }
    }

    for (const [i, entry] of entries.entries()) {
      const pin = entry.egressProfileId || egressProfileId;
      if (pin && !store.getEgressProfile(pin)) {
        return reply.status(400).send({ error: `Entry #${i + 1}: egress profile "${pin}" does not exist` });
      }
    }

    // The same key pasted twice must not become two accounts with two quota budgets.
    const identity = (apiKey: string, externalId: string | null | undefined) =>
      JSON.stringify([apiKey, externalId?.trim() || null]);
    const unique = [...new Map(entries.map((e) => [identity(e.apiKey, e.externalAccountId), e])).values()];

    const familyPrefix: Record<SubImportFamily, string> = {
      claude: 'Claude Sub',
      gpt: 'GPT Sub',
      'opencode-go': 'OpenCode Go',
      'opendesign-go': 'OpenDesign Go',
      'vercel-token-pass': 'Vercel Token Pass',
      cloudflare: 'CF Free',
    };

    class InvalidEntry extends Error {}

    const runImport = () => {
      const resolvedProviderId = ensureProviderForSubFamily(family, providerId, baseUrlOverride);
      const provider = store.getProvider(resolvedProviderId)!;
      const group = ensureGroupForSubFamily(family, groupId);
      const existingCount = group.accountIds.length;
      const known = new Map(
        store
          .listAccounts()
          .filter((a) => a.providerId === resolvedProviderId)
          .map((a) => [identity(a.apiKey, a.externalAccountId), a.id])
      );

      const imported: Array<{
        accountId: string;
        label: string;
        family: SubImportFamily;
        groupId: string;
      }> = [];
      const memberIds: string[] = [];

      for (const [i, entry] of unique.entries()) {
        const extId = entry.externalAccountId?.trim() || null;
        const extIdErr = validateExternalAccountId(provider, extId);
        if (extIdErr) throw new InvalidEntry(`Entry #${i + 1}: ${extIdErr}`);

        const knownId = known.get(identity(entry.apiKey, extId));
        if (knownId) {
          memberIds.push(knownId);
          continue;
        }
        const label = entry.label?.trim() || `${familyPrefix[family]} #${existingCount + imported.length + 1}`;
        const account = store.createAccount({
          ...entry,
          providerId: resolvedProviderId,
          label,
          accountEmail: entry.accountEmail?.trim() || null,
          externalAccountId: extId,
          egressProfileId: entry.egressProfileId || egressProfileId || null,
          limits: {
            ...(rpdLimit && rpdLimit > 0 ? { rpd: rpdLimit } : {}),
            ...(tpdLimit && tpdLimit > 0 ? { tpd: tpdLimit } : {}),
            ...entry.limits,
          },
        });
        memberIds.push(account.id);
        imported.push({ accountId: account.id, label: account.label, family, groupId: group.id });
      }

      const nextAccountIds = Array.from(new Set([...group.accountIds, ...memberIds]));
      store.updateSubscriptionGroup(group.id, { accountIds: nextAccountIds });

      return {
        importedCount: imported.length,
        duplicateCount: entries.length - imported.length,
        groupId: group.id,
        providerId: resolvedProviderId,
        imported,
      };
    };

    try {
      return reply.status(201).send(store.transaction(runImport));
    } catch (err) {
      if (!(err instanceof InvalidEntry)) throw err;
      return reply.status(400).send({ error: err.message });
    }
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
