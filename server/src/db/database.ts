import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_OFF_PEAK_SCHEDULE,
  DEFAULT_PROVIDER_DATA_POLICY,
  DEFAULT_RATE_LIMITS,
  type Account,
  type EgressKind,
  type EgressProfile,
  type EgressStatus,
  type GlobalSafetyConfig as SharedSafetyConfig,
  type GroupRoutingStrategy,
  type OffPeakSchedule,
  type PrivacyMode,
  type Provider,
  type ProviderApiFormat,
  type ProviderCategory,
  type ProviderDataPolicy,
  type ProviderPreset,
  type RateLimitConfig,
  type RequestLogEntry,
  type RoutingStrategy,
  type SshAuthMethod,
  type SshTunnelProfile,
  type SshTunnelStatus,
  type SubscriptionFamily,
  type SubscriptionGroup,
  type VirtualApi,
  type VirtualApiTarget,
  type VpnProfile,
  type VpnProfileStatus,
  type VpnProtocol,
} from '@deeproute/shared';
import { PROVIDER_PRESETS } from './presets.js';

export interface AccountRecord extends Omit<Account, 'apiKeyMasked' | 'hasApiKey' | 'runtime'> {
  apiKey: string;
  totalRequests: number;
  totalTokens: number;
}

export interface VpnProfileRecord extends VpnProfile {
  rawConfig: string;
}

export interface SshTunnelRecord
  extends Omit<SshTunnelProfile, 'pid' | 'connectedAt' | 'reconnectCount' | 'commandPreview'> {
  privateKey: string;
  password: string;
}

export interface GlobalSafetyConfig extends SharedSafetyConfig {
  globalRpd?: number;
}

export const DEFAULT_GLOBAL_SAFETY_CONFIG: GlobalSafetyConfig = {
  globalKillSwitch: false,
  globalRpm: 3000,
  globalRpd: 0,
  globalTpm: 10_000_000,
  globalTpd: 0, // 0 = unlimited (supports 1B+ token workloads)
  globalMaxConcurrency: 256,
  maxRequestBodyBytes: 4 * 1024 * 1024, // 4MB
  maxTokensClamp: 32768,
  defaultTimeoutMs: 120_000,
  defaultTtftTimeoutMs: 30_000,
  circuitBreakerThreshold: 5,
  circuitBreakerCooldownMs: 60_000,
  rateLimitCooldownMs: 45_000,
  logRetentionRows: 50_000,
  ipProbeUrl: 'https://api.ipify.org?format=json',
};

export function maskApiKey(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return '••••••••';
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

export function generateVirtualApiKey(): string {
  return `sk-dr-${crypto.randomBytes(24).toString('hex')}`;
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class RouterDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  private readonly globalConfigQuery;
  private readonly routeBySlug;
  private readonly routeByKey;

  constructor(dbPath: string, options?: { seedDefaults?: boolean }) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
    this.globalConfigQuery = this.db.prepare('SELECT config_json FROM global_config WHERE id = 1');
    this.routeBySlug = this.db.prepare('SELECT * FROM virtual_apis WHERE slug = ?');
    this.routeByKey = this.db.prepare('SELECT * FROM virtual_apis WHERE api_key = ?');
    if (options?.seedDefaults !== false) {
      this.seedDefaultsIfEmpty();
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS egress_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        proxy_url TEXT,
        bind_ip TEXT,
        region TEXT,
        notes TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_checked_at TEXT,
        last_observed_ip TEXT,
        last_latency_ms INTEGER,
        last_status TEXT NOT NULL DEFAULT 'unknown',
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vpn_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        protocol TEXT NOT NULL,
        interface_name TEXT NOT NULL UNIQUE,
        routing_table INTEGER NOT NULL UNIQUE,
        tunnel_ip TEXT,
        endpoint TEXT,
        region TEXT,
        provider_hint TEXT,
        egress_profile_id TEXT REFERENCES egress_profiles(id) ON DELETE SET NULL,
        raw_config TEXT NOT NULL DEFAULT '',
        config_preview TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'saved',
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ssh_tunnels (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL DEFAULT 22,
        username TEXT NOT NULL,
        auth_method TEXT NOT NULL DEFAULT 'key',
        private_key TEXT NOT NULL DEFAULT '',
        public_key TEXT,
        password TEXT NOT NULL DEFAULT '',
        local_port INTEGER NOT NULL UNIQUE,
        proxy_jump TEXT,
        region TEXT,
        auto_connect INTEGER NOT NULL DEFAULT 1,
        egress_profile_id TEXT REFERENCES egress_profiles(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'disconnected',
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL,
        preset TEXT NOT NULL,
        api_format TEXT NOT NULL DEFAULT 'openai',
        base_url TEXT NOT NULL,
        default_model TEXT NOT NULL,
        model_map_json TEXT NOT NULL DEFAULT '{}',
        default_headers_json TEXT NOT NULL DEFAULT '{}',
        supports_streaming INTEGER NOT NULL DEFAULT 1,
        is_local INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        limits_json TEXT NOT NULL DEFAULT '{}',
        data_policy_json TEXT NOT NULL DEFAULT '{}',
        off_peak_json TEXT NOT NULL DEFAULT '{}',
        discovered_models_json TEXT NOT NULL DEFAULT '[]',
        last_health_check_at TEXT,
        last_health_status TEXT NOT NULL DEFAULT 'unknown',
        last_latency_ms INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        api_key TEXT NOT NULL DEFAULT '',
        auth_type TEXT NOT NULL DEFAULT 'api-key',
        account_email TEXT,
        token_expires_at TEXT,
        external_account_id TEXT,
        egress_profile_id TEXT REFERENCES egress_profiles(id) ON DELETE SET NULL,
        custom_headers_json TEXT NOT NULL DEFAULT '{}',
        model_override TEXT,
        priority INTEGER NOT NULL DEFAULT 10,
        weight INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        limits_json TEXT NOT NULL DEFAULT '{}',
        total_requests INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_accounts_provider ON accounts(provider_id);

      CREATE TABLE IF NOT EXISTS virtual_apis (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        api_key TEXT NOT NULL UNIQUE,
        description TEXT,
        strategy TEXT NOT NULL DEFAULT 'alternating',
        alternate_every INTEGER NOT NULL DEFAULT 1,
        targets_json TEXT NOT NULL DEFAULT '[]',
        group_ids_json TEXT NOT NULL DEFAULT '[]',
        egress_rotation_json TEXT NOT NULL DEFAULT '[]',
        fallback_to_local INTEGER NOT NULL DEFAULT 1,
        privacy_mode TEXT NOT NULL DEFAULT 'any',
        require_auth INTEGER NOT NULL DEFAULT 1,
        max_retries INTEGER NOT NULL DEFAULT 3,
        limits_json TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        request_counter INTEGER NOT NULL DEFAULT 0,
        total_requests INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subscription_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        family TEXT NOT NULL DEFAULT 'mixed',
        description TEXT,
        strategy TEXT NOT NULL DEFAULT 'fill-first',
        model_patterns_json TEXT NOT NULL DEFAULT '[]',
        account_ids_json TEXT NOT NULL DEFAULT '[]',
        session_affinity INTEGER NOT NULL DEFAULT 1,
        session_affinity_ttl_sec INTEGER NOT NULL DEFAULT 1800,
        cooldown_sec INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS global_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS all_time_stats (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        total_requests INTEGER NOT NULL DEFAULT 0,
        total_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        total_completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0
      );

      INSERT OR IGNORE INTO all_time_stats (id, total_requests, total_prompt_tokens, total_completion_tokens, total_tokens)
      VALUES (1, 0, 0, 0, 0);

      CREATE TABLE IF NOT EXISTS usage_buckets (
        bucket_ts TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        egress_profile_id TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0,
        failovers INTEGER NOT NULL DEFAULT 0,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        latency_sum_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (bucket_ts, provider_id, egress_profile_id)
      );

      CREATE INDEX IF NOT EXISTS idx_usage_buckets_ts ON usage_buckets(bucket_ts);

      CREATE TABLE IF NOT EXISTS request_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        virtual_api_id TEXT,
        virtual_api_slug TEXT,
        provider_id TEXT,
        provider_name TEXT,
        account_id TEXT,
        account_label TEXT,
        egress_profile_id TEXT,
        egress_name TEXT,
        requested_model TEXT NOT NULL,
        upstream_model TEXT,
        status_code INTEGER NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        ttft_ms INTEGER,
        stream INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 1,
        failover_reason TEXT,
        error_message TEXT,
        is_local INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_request_logs_ts ON request_logs(id DESC);
    `);

    const existingConfig = this.db.prepare('SELECT id FROM global_config WHERE id = 1').get();
    if (!existingConfig) {
      const now = new Date().toISOString();
      this.db
        .prepare('INSERT INTO global_config (id, config_json, updated_at) VALUES (1, ?, ?)')
        .run(JSON.stringify(DEFAULT_GLOBAL_SAFETY_CONFIG), now);
    }

    // Safe forward migrations for existing Proxmox SQLite databases
    this.ensureColumn('egress_profiles', 'last_error', 'TEXT');
    this.ensureColumn('accounts', 'external_account_id', 'TEXT');
    this.ensureColumn('accounts', 'auth_type', "TEXT NOT NULL DEFAULT 'api-key'");
    this.ensureColumn('accounts', 'account_email', 'TEXT');
    this.ensureColumn('accounts', 'token_expires_at', 'TEXT');
    this.ensureColumn('providers', 'api_format', "TEXT NOT NULL DEFAULT 'openai'");
    this.ensureColumn('providers', 'limits_json', "TEXT NOT NULL DEFAULT '{}'");
    this.ensureColumn('providers', 'data_policy_json', "TEXT NOT NULL DEFAULT '{}'");
    this.ensureColumn('providers', 'off_peak_json', "TEXT NOT NULL DEFAULT '{}'");
    this.ensureColumn('virtual_apis', 'privacy_mode', "TEXT NOT NULL DEFAULT 'any'");
    this.ensureColumn('virtual_apis', 'group_ids_json', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('ssh_tunnels', 'public_key', 'TEXT');
    if (this.ensureColumn('providers', 'models_synced_at', 'TEXT')) {
      // Before this column existed, a healthy check was the only record of a successful sync.
      this.db.exec(
        "UPDATE providers SET models_synced_at = last_health_check_at WHERE last_health_status = 'healthy'"
      );
    }
    this.migrateLegacyZdrDefaults();
  }

  private migrateLegacyZdrDefaults(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY)');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const marker = this.db.prepare('INSERT OR IGNORE INTO migrations (name) VALUES (?)')
        .run('conservative-zdr-defaults');
      if (marker.changes) {
        // Match only the original preset notes (including the separately seeded NVIDIA row).
        const legacyNotes = new Map<ProviderPreset, string[]>([
          ['anthropic', ['Anthropic Messages API (/v1/messages). Group multiple Claude subscriptions with fill-first + sticky sessions.']],
          ['openai', ['OpenAI Chat Completions (/v1/chat/completions) & Responses API (/v1/responses). Group multiple GPT/Codex accounts.']],
          ['nvidia-nim', [
            'NVIDIA Build API developer tier — verify current enterprise/developer retention terms.',
            'NVIDIA developer API — no model training on prompts.',
          ]],
          ['groq', ['Groq states it does not train on API customer data.']],
          ['together', ['Together API does not train on customer prompts by default.']],
          ['fireworks', ['Fireworks API does not train on customer prompts; low-cost paid DeepSeek spillover.']],
          ['deepinfra', ['DeepInfra does not log or train on API prompts; pay-as-you-go DeepSeek spillover.']],
          ['hyperbolic', ['Hyperbolic serverless open-weight inference with free starter trial credit.']],
          ['vultr', ['Vultr Serverless Inference (OpenAI-compatible); verify current retention terms for free promotional models.']],
          ['scaleway', ['EU-hosted GDPR serverless inference with 1M free starter tokens; does not train on API traffic.']],
        ]);
        const rows = this.db.prepare('SELECT id, data_policy_json FROM providers WHERE preset = ?');
        const update = this.db.prepare('UPDATE providers SET data_policy_json = ?, updated_at = ? WHERE id = ?');
        const now = new Date().toISOString();
        for (const { preset, dataPolicy } of PROVIDER_PRESETS) {
          const notes = legacyNotes.get(preset);
          if (!notes) continue;
          for (const row of rows.all(preset)) {
            const policy = safeJsonParse<Partial<ProviderDataPolicy>>(row.data_policy_json, {});
            if (policy?.zeroDataRetention !== true) continue;
            if (policy.notes != null && !notes.includes(policy.notes)) continue;
            update.run(JSON.stringify(dataPolicy), now, row.id);
          }
        }
      }
      const mistralMarker = this.db.prepare('INSERT OR IGNORE INTO migrations (name) VALUES (?)')
        .run('conservative-zdr-defaults-mistral');
      if (mistralMarker.changes) {
        const legacyMistralNotes = [
          'Requires activated ZDR for stateless API requests and training opt-out.',
        ];
        const rows = this.db.prepare('SELECT id, data_policy_json FROM providers WHERE preset = ?');
        const update = this.db.prepare('UPDATE providers SET data_policy_json = ?, updated_at = ? WHERE id = ?');
        const now = new Date().toISOString();
        for (const row of rows.all('mistral')) {
          const policy = safeJsonParse<Partial<ProviderDataPolicy>>(row.data_policy_json, {});
          if (policy?.zeroDataRetention !== true) continue;
          if (policy.notes != null && !legacyMistralNotes.includes(policy.notes)) continue;
          update.run(
            JSON.stringify({
              storesData: Boolean(policy.storesData),
              trainsOnData: Boolean(policy.trainsOnData),
              zeroDataRetention: false,
              notes: policy.notes ?? legacyMistralNotes[0],
            }),
            now,
            row.id
          );
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Returns true when the column was missing and has just been added. */
  private ensureColumn(table: string, column: string, definition: string): boolean {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (cols.some((c) => c.name === column)) return false;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    return true;
  }

  private seedDefaultsIfEmpty(): void {
    const egressCount = (
      this.db.prepare('SELECT COUNT(*) as c FROM egress_profiles').get() as { c: number }
    ).c;

    if (egressCount === 0) {
      this.createEgressProfile({
        id: 'egress_direct',
        name: 'Direct (Host IP)',
        kind: 'direct',
        proxyUrl: null,
        bindIp: null,
        region: 'local-host',
        notes: 'Uses the default system network interface without a proxy.',
        enabled: true,
      });
    }

    const providerCount = (
      this.db.prepare('SELECT COUNT(*) as c FROM providers').get() as { c: number }
    ).c;

    if (providerCount === 0) {
      this.createProvider({
        id: 'prov_openrouter_free',
        name: 'OpenRouter',
        slug: 'openrouter-free',
        category: 'deepseek-free',
        preset: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        defaultModel: '',
        modelMap: {},
        defaultHeaders: {
          'HTTP-Referer': 'https://deeproute.local',
          'X-Title': 'DeepRoute AI Router',
        },
        limits: { rpm: 20, rpd: 50 },
        dataPolicy: {
          storesData: true,
          trainsOnData: true,
          zeroDataRetention: false,
          notes: 'Free (:free) endpoints may log prompts & train models.',
        },
        supportsStreaming: true,
        isLocal: false,
        enabled: true,
      });

      this.createProvider({
        id: 'prov_nvidia_nim',
        name: 'NVIDIA NIM',
        slug: 'nvidia-nim',
        category: 'deepseek-free',
        preset: 'nvidia-nim',
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        defaultModel: '',
        modelMap: {},
        defaultHeaders: {},
        limits: { rpm: 40 },
        dataPolicy: PROVIDER_PRESETS.find(p => p.preset === 'nvidia-nim')!.dataPolicy,
        supportsStreaming: true,
        isLocal: false,
        enabled: true,
      });

      this.createProvider({
        id: 'prov_deepseek_official',
        name: 'DeepSeek Official',
        slug: 'deepseek-official',
        category: 'cloud-api',
        preset: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        defaultModel: 'deepseek-chat',
        modelMap: {
          'deepseek-chat': 'deepseek-chat',
          'deepseek-reasoner': 'deepseek-reasoner',
        },
        defaultHeaders: {},
        dataPolicy: {
          storesData: true,
          trainsOnData: true,
          zeroDataRetention: false,
          notes: 'Stores API data per DeepSeek policy; supports -train variants.',
        },
        supportsStreaming: true,
        isLocal: false,
        enabled: true,
      });

      const localProv = this.createProvider({
        id: 'prov_ollama_local',
        name: 'Ollama (Local Models)',
        slug: 'ollama-local',
        category: 'local',
        preset: 'ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
        defaultModel: '',
        modelMap: {},
        defaultHeaders: {},
        limits: { maxConcurrency: 2 },
        dataPolicy: {
          storesData: false,
          trainsOnData: false,
          zeroDataRetention: true,
          notes: '100% local on your Proxmox host — zero external retention or training.',
        },
        supportsStreaming: true,
        isLocal: true,
        enabled: true,
      });

      // Add a ready-to-use local account slot (no API key required for Ollama)
      this.createAccount({
        id: 'acct_ollama_default',
        providerId: localProv.id,
        label: 'Local GPU Node (Ollama)',
        apiKey: '',
        egressProfileId: 'egress_direct',
        customHeaders: {},
        modelOverride: null,
        priority: 100,
        weight: 1,
        enabled: true,
        limits: {
          ...DEFAULT_RATE_LIMITS,
          maxConcurrency: 2,
          timeoutMs: 180_000,
        },
      });
    }

    const vapiCount = (
      this.db.prepare('SELECT COUNT(*) as c FROM virtual_apis').get() as { c: number }
    ).c;

    if (vapiCount === 0) {
      this.createVirtualApi({
        id: 'vapi_deepseek_pool',
        name: 'DeepSeek Alternating Pool',
        slug: 'deepseek-pool',
        description:
          'Routes every other request across your configured DeepSeek accounts & VPN/IP egress profiles, with automatic local model fallback.',
        strategy: 'alternating',
        alternateEvery: 1,
        targets: [],
        egressRotationIds: [],
        fallbackToLocal: true,
        requireAuth: true,
        maxRetries: 3,
        limits: {
          ...DEFAULT_RATE_LIMITS,
          rpm: 1200,
          maxConcurrency: 100,
        },
        enabled: true,
      });
    }
  }

  public close(): void {
    this.db.close();
  }

  /** Runs `fn` atomically. Uses savepoints, so calls may nest. `fn` must be synchronous. */
  public transaction<T>(fn: () => T): T {
    this.db.exec('SAVEPOINT router_tx');
    try {
      const result = fn();
      this.db.exec('RELEASE router_tx');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK TO router_tx');
      this.db.exec('RELEASE router_tx');
      throw err;
    }
  }

  // -------------------- Global Safety Config --------------------

  public getGlobalConfig(): GlobalSafetyConfig {
    const row = this.globalConfigQuery.get() as
      | { config_json: string }
      | undefined;
    const parsed = safeJsonParse<Partial<GlobalSafetyConfig>>(row?.config_json, {});
    return { ...DEFAULT_GLOBAL_SAFETY_CONFIG, ...parsed };
  }

  public updateGlobalConfig(patch: Partial<GlobalSafetyConfig>): GlobalSafetyConfig {
    const next = { ...this.getGlobalConfig(), ...patch };
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE global_config SET config_json = ?, updated_at = ? WHERE id = 1')
      .run(JSON.stringify(next), now);
    return next;
  }

  // -------------------- Egress Profiles --------------------

  private mapEgressRow(row: Record<string, unknown>): EgressProfile {
    return {
      id: String(row.id),
      name: String(row.name),
      kind: String(row.kind) as EgressKind,
      proxyUrl: row.proxy_url ? String(row.proxy_url) : null,
      bindIp: row.bind_ip ? String(row.bind_ip) : null,
      region: row.region ? String(row.region) : null,
      notes: row.notes ? String(row.notes) : null,
      enabled: Boolean(row.enabled),
      lastCheckedAt: row.last_checked_at ? String(row.last_checked_at) : null,
      lastObservedIp: row.last_observed_ip ? String(row.last_observed_ip) : null,
      lastLatencyMs: row.last_latency_ms !== null && row.last_latency_ms !== undefined ? Number(row.last_latency_ms) : null,
      lastStatus: (row.last_status ? String(row.last_status) : 'unknown') as EgressStatus,
      lastError: row.last_error ? String(row.last_error) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  public listEgressProfiles(): EgressProfile[] {
    const rows = this.db
      .prepare('SELECT * FROM egress_profiles ORDER BY created_at ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapEgressRow(r));
  }

  public getEgressProfile(id: string): EgressProfile | null {
    const row = this.db
      .prepare('SELECT * FROM egress_profiles WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapEgressRow(row) : null;
  }

  public createEgressProfile(input: {
    id?: string;
    name: string;
    kind: EgressKind;
    proxyUrl?: string | null;
    bindIp?: string | null;
    region?: string | null;
    notes?: string | null;
    enabled?: boolean;
  }): EgressProfile {
    const id = input.id || generateId('egress');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO egress_profiles
        (id, name, kind, proxy_url, bind_ip, region, notes, enabled, last_status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?)`
      )
      .run(
        id,
        input.name,
        input.kind,
        input.proxyUrl ?? null,
        input.bindIp ?? null,
        input.region ?? null,
        input.notes ?? null,
        input.enabled === false ? 0 : 1,
        now,
        now
      );
    return this.getEgressProfile(id)!;
  }

  public updateEgressProfile(
    id: string,
    patch: Partial<{
      name: string;
      kind: EgressKind;
      proxyUrl: string | null;
      bindIp: string | null;
      region: string | null;
      notes: string | null;
      enabled: boolean;
      lastCheckedAt: string | null;
      lastObservedIp: string | null;
      lastLatencyMs: number | null;
      lastStatus: EgressStatus;
      lastError: string | null;
    }>
  ): EgressProfile | null {
    const existing = this.getEgressProfile(id);
    if (!existing) return null;
    const next = { ...existing, ...patch, updatedAt: new Date().toISOString() };
    this.db
      .prepare(
        `UPDATE egress_profiles SET
          name = ?, kind = ?, proxy_url = ?, bind_ip = ?, region = ?, notes = ?,
          enabled = ?, last_checked_at = ?, last_observed_ip = ?, last_latency_ms = ?,
          last_status = ?, last_error = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        next.name,
        next.kind,
        next.proxyUrl,
        next.bindIp,
        next.region,
        next.notes,
        next.enabled ? 1 : 0,
        next.lastCheckedAt,
        next.lastObservedIp,
        next.lastLatencyMs,
        next.lastStatus,
        next.lastError ?? null,
        next.updatedAt,
        id
      );
    return this.getEgressProfile(id);
  }

  public deleteEgressProfile(id: string): boolean {
    const res = this.db.prepare('DELETE FROM egress_profiles WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // -------------------- VPN Profiles --------------------

  private mapVpnRow(row: Record<string, unknown>): VpnProfileRecord {
    const rawConfig = String(row.raw_config ?? '');
    return {
      id: String(row.id),
      name: String(row.name),
      protocol: String(row.protocol) as VpnProtocol,
      interfaceName: String(row.interface_name),
      routingTable: Number(row.routing_table),
      tunnelIp: row.tunnel_ip ? String(row.tunnel_ip) : null,
      endpoint: row.endpoint ? String(row.endpoint) : null,
      region: row.region ? String(row.region) : null,
      providerHint: row.provider_hint ? String(row.provider_hint) : null,
      egressProfileId: row.egress_profile_id ? String(row.egress_profile_id) : null,
      status: String(row.status || 'saved') as VpnProfileStatus,
      lastError: row.last_error ? String(row.last_error) : null,
      hasConfig: rawConfig.length > 0,
      configPreview: String(row.config_preview ?? ''),
      rawConfig,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  public toPublicVpnProfile(rec: VpnProfileRecord): VpnProfile {
    const { rawConfig: _secret, ...pub } = rec;
    return pub;
  }

  public listVpnProfiles(): VpnProfile[] {
    const rows = this.db
      .prepare('SELECT * FROM vpn_profiles ORDER BY routing_table ASC, created_at ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.toPublicVpnProfile(this.mapVpnRow(r)));
  }

  public getVpnProfileRecord(id: string): VpnProfileRecord | null {
    const row = this.db
      .prepare('SELECT * FROM vpn_profiles WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapVpnRow(row) : null;
  }

  public allocateNextVpnSlot(): { interfaceName: string; routingTable: number } {
    const rows = this.db
      .prepare('SELECT routing_table FROM vpn_profiles ORDER BY routing_table ASC')
      .all() as Array<{ routing_table: number }>;
    const used = new Set(rows.map((r) => Number(r.routing_table)));
    let idx = 0;
    while (used.has(51820 + idx)) {
      idx += 1;
    }
    return {
      interfaceName: `wgdr${idx}`,
      routingTable: 51820 + idx,
    };
  }

  public createVpnProfile(input: {
    id?: string;
    name: string;
    protocol: VpnProtocol;
    interfaceName?: string;
    routingTable?: number;
    tunnelIp?: string | null;
    endpoint?: string | null;
    region?: string | null;
    providerHint?: string | null;
    egressProfileId?: string | null;
    rawConfig: string;
    configPreview: string;
  }): VpnProfile {
    const id = input.id || generateId('vpn');
    const slot = this.allocateNextVpnSlot();
    const interfaceName = input.interfaceName || slot.interfaceName;
    const routingTable = input.routingTable ?? slot.routingTable;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO vpn_profiles
        (id, name, protocol, interface_name, routing_table, tunnel_ip, endpoint, region,
         provider_hint, egress_profile_id, raw_config, config_preview, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'saved', ?, ?)`
      )
      .run(
        id,
        input.name,
        input.protocol,
        interfaceName,
        routingTable,
        input.tunnelIp ?? null,
        input.endpoint ?? null,
        input.region ?? null,
        input.providerHint ?? null,
        input.egressProfileId ?? null,
        input.rawConfig,
        input.configPreview,
        now,
        now
      );

    return this.toPublicVpnProfile(this.getVpnProfileRecord(id)!);
  }

  public updateVpnProfileStatus(
    id: string,
    status: VpnProfileStatus,
    lastError: string | null
  ): VpnProfile | null {
    const existing = this.getVpnProfileRecord(id);
    if (!existing) return null;
    this.db
      .prepare('UPDATE vpn_profiles SET status = ?, last_error = ?, updated_at = ? WHERE id = ?')
      .run(status, lastError, new Date().toISOString(), id);
    return this.toPublicVpnProfile(this.getVpnProfileRecord(id)!);
  }

  public deleteVpnProfile(id: string): boolean {
    const res = this.db.prepare('DELETE FROM vpn_profiles WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  /**
   * Exits whose DeepRoute-managed tunnel is not up, so routing must not use them. A VPN profile
   * only counts when its exit binds to the tunnel: proxy sidecars (Gluetun) run outside
   * DeepRoute and never become "connected" here.
   */
  public getUnavailableManagedEgressIds(): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT egress_profile_id AS id FROM ssh_tunnels
          WHERE egress_profile_id IS NOT NULL AND status != 'connected'
         UNION
         SELECT v.egress_profile_id FROM vpn_profiles v
           JOIN egress_profiles e ON e.id = v.egress_profile_id
          WHERE v.status != 'connected' AND e.kind = 'bind-ip'`
      )
      .all() as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  }

  // -------------------- Providers --------------------

  private mapProviderRow(row: Record<string, unknown>): Provider {
    const parsedLimits = safeJsonParse<Partial<RateLimitConfig>>(row.limits_json, {});
    const isLocal = Boolean(row.is_local);
    const parsedPolicy = safeJsonParse<Partial<ProviderDataPolicy>>(row.data_policy_json, {});
    const parsedOffPeak = safeJsonParse<Partial<OffPeakSchedule>>(row.off_peak_json, {});
    const defaultPolicy: ProviderDataPolicy = isLocal
      ? { storesData: false, trainsOnData: false, zeroDataRetention: true, notes: null }
      : DEFAULT_PROVIDER_DATA_POLICY;
    return {
      id: String(row.id),
      name: String(row.name),
      slug: String(row.slug),
      category: String(row.category) as ProviderCategory,
      preset: String(row.preset) as ProviderPreset,
      apiFormat: (row.api_format ? String(row.api_format) : 'openai') as ProviderApiFormat,
      baseUrl: String(row.base_url),
      defaultModel: String(row.default_model),
      modelMap: safeJsonParse<Record<string, string>>(row.model_map_json, {}),
      defaultHeaders: safeJsonParse<Record<string, string>>(row.default_headers_json, {}),
      supportsStreaming: Boolean(row.supports_streaming),
      isLocal,
      enabled: Boolean(row.enabled),
      limits: { ...DEFAULT_RATE_LIMITS, ...parsedLimits },
      dataPolicy: { ...defaultPolicy, ...parsedPolicy },
      offPeak: { ...DEFAULT_OFF_PEAK_SCHEDULE, ...parsedOffPeak },
      discoveredModels: safeJsonParse<string[]>(row.discovered_models_json, []),
      modelsSyncedAt: row.models_synced_at ? String(row.models_synced_at) : null,
      lastHealthCheckAt: row.last_health_check_at ? String(row.last_health_check_at) : null,
      lastHealthStatus: (row.last_health_status ? String(row.last_health_status) : 'unknown') as
        | 'unknown'
        | 'healthy'
        | 'offline',
      lastLatencyMs:
        row.last_latency_ms !== null && row.last_latency_ms !== undefined
          ? Number(row.last_latency_ms)
          : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  public listProviders(): Provider[] {
    const rows = this.db
      .prepare('SELECT * FROM providers ORDER BY is_local ASC, created_at ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapProviderRow(r));
  }

  public getProvider(id: string): Provider | null {
    const row = this.db
      .prepare('SELECT * FROM providers WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapProviderRow(row) : null;
  }

  public createProvider(input: {
    id?: string;
    name: string;
    slug: string;
    category: ProviderCategory;
    preset: ProviderPreset;
    apiFormat?: ProviderApiFormat;
    baseUrl: string;
    defaultModel: string;
    modelMap?: Record<string, string>;
    discoveredModels?: string[];
    defaultHeaders?: Record<string, string>;
    supportsStreaming?: boolean;
    isLocal?: boolean;
    enabled?: boolean;
    limits?: Partial<RateLimitConfig>;
    dataPolicy?: Partial<ProviderDataPolicy>;
    offPeak?: Partial<OffPeakSchedule>;
  }): Provider {
    const id = input.id || generateId('prov');
    const now = new Date().toISOString();
    const isLocal = Boolean(input.isLocal);
    const limits: RateLimitConfig = { ...DEFAULT_RATE_LIMITS, ...(input.limits ?? {}) };
    const defaultPolicy: ProviderDataPolicy = isLocal
      ? { storesData: false, trainsOnData: false, zeroDataRetention: true, notes: null }
      : DEFAULT_PROVIDER_DATA_POLICY;
    const dataPolicy: ProviderDataPolicy = { ...defaultPolicy, ...(input.dataPolicy ?? {}) };
    const offPeak: OffPeakSchedule = { ...DEFAULT_OFF_PEAK_SCHEDULE, ...(input.offPeak ?? {}) };
    const apiFormat: ProviderApiFormat =
      input.apiFormat ??
      (input.preset === 'anthropic'
        ? 'anthropic'
        : input.preset === 'cliproxyapi'
          ? 'cliproxyapi'
          : 'openai');
    this.db
      .prepare(
        `INSERT INTO providers
        (id, name, slug, category, preset, api_format, base_url, default_model, model_map_json, default_headers_json,
         supports_streaming, is_local, enabled, limits_json, data_policy_json, off_peak_json,
         discovered_models_json, last_health_status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?)`
      )
      .run(
        id,
        input.name,
        input.slug,
        input.category,
        input.preset,
        apiFormat,
        input.baseUrl.replace(/\/+$/, ''),
        input.defaultModel,
        JSON.stringify(input.modelMap ?? {}),
        JSON.stringify(input.defaultHeaders ?? {}),
        input.supportsStreaming === false ? 0 : 1,
        isLocal ? 1 : 0,
        input.enabled === false ? 0 : 1,
        JSON.stringify(limits),
        JSON.stringify(dataPolicy),
        JSON.stringify(offPeak),
        JSON.stringify(input.discoveredModels ?? []),
        now,
        now
      );
    return this.getProvider(id)!;
  }

  public updateProvider(
    id: string,
    patch: Partial<{
      name: string;
      slug: string;
      category: ProviderCategory;
      preset: ProviderPreset;
      apiFormat: ProviderApiFormat;
      baseUrl: string;
      defaultModel: string;
      modelMap: Record<string, string>;
      defaultHeaders: Record<string, string>;
      supportsStreaming: boolean;
      isLocal: boolean;
      enabled: boolean;
      limits: Partial<RateLimitConfig>;
      dataPolicy: Partial<ProviderDataPolicy>;
      offPeak: Partial<OffPeakSchedule>;
      discoveredModels: string[];
      /** Last successful catalog sync; null or omitted keeps the stored value. */
      modelsSyncedAt: string | null;
      lastHealthCheckAt: string | null;
      lastHealthStatus: 'unknown' | 'healthy' | 'offline';
      lastLatencyMs: number | null;
    }>
  ): Provider | null {
    const existing = this.getProvider(id);
    if (!existing) return null;
    const nextLimits: RateLimitConfig = patch.limits
      ? { ...existing.limits, ...patch.limits }
      : existing.limits;
    const nextPolicy: ProviderDataPolicy = patch.dataPolicy
      ? { ...existing.dataPolicy, ...patch.dataPolicy }
      : existing.dataPolicy;
    const nextOffPeak: OffPeakSchedule = patch.offPeak
      ? { ...existing.offPeak, ...patch.offPeak }
      : existing.offPeak;
    const next = {
      ...existing,
      ...patch,
      limits: nextLimits,
      dataPolicy: nextPolicy,
      offPeak: nextOffPeak,
      modelsSyncedAt: patch.modelsSyncedAt ?? existing.modelsSyncedAt ?? null,
      baseUrl: (patch.baseUrl ?? existing.baseUrl).replace(/\/+$/, ''),
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `UPDATE providers SET
          name = ?, slug = ?, category = ?, preset = ?, api_format = ?, base_url = ?, default_model = ?,
          model_map_json = ?, default_headers_json = ?, supports_streaming = ?, is_local = ?,
          enabled = ?, limits_json = ?, data_policy_json = ?, off_peak_json = ?, discovered_models_json = ?,
          models_synced_at = ?, last_health_check_at = ?, last_health_status = ?, last_latency_ms = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        next.name,
        next.slug,
        next.category,
        next.preset,
        next.apiFormat ?? 'openai',
        next.baseUrl,
        next.defaultModel,
        JSON.stringify(next.modelMap),
        JSON.stringify(next.defaultHeaders),
        next.supportsStreaming ? 1 : 0,
        next.isLocal ? 1 : 0,
        next.enabled ? 1 : 0,
        JSON.stringify(next.limits),
        JSON.stringify(next.dataPolicy),
        JSON.stringify(next.offPeak),
        JSON.stringify(next.discoveredModels),
        next.modelsSyncedAt,
        next.lastHealthCheckAt,
        next.lastHealthStatus,
        next.lastLatencyMs,
        next.updatedAt,
        id
      );
    return this.getProvider(id);
  }

  public deleteProvider(id: string): boolean {
    return this.transaction(() => {
      // Accounts go away by cascade, so collect their IDs first.
      const accountIds = this.listAccounts().filter((a) => a.providerId === id).map((a) => a.id);
      const res = this.db.prepare('DELETE FROM providers WHERE id = ?').run(id);
      this.removeAccountReferences(accountIds);
      return Number(res.changes) > 0;
    });
  }

  // -------------------- Accounts --------------------

  private mapAccountRow(row: Record<string, unknown>): AccountRecord {
    const parsedLimits = safeJsonParse<Partial<RateLimitConfig>>(row.limits_json, {});
    return {
      id: String(row.id),
      providerId: String(row.provider_id),
      providerName: row.provider_name ? String(row.provider_name) : undefined,
      providerPreset: row.provider_preset ? (String(row.provider_preset) as ProviderPreset) : undefined,
      isLocal: row.provider_is_local !== undefined ? Boolean(row.provider_is_local) : undefined,
      label: String(row.label),
      apiKey: String(row.api_key ?? ''),
      authType: (row.auth_type === 'oauth-sub' ? 'oauth-sub' : 'api-key') as 'api-key' | 'oauth-sub',
      accountEmail: row.account_email ? String(row.account_email) : null,
      tokenExpiresAt: row.token_expires_at ? String(row.token_expires_at) : null,
      externalAccountId: row.external_account_id ? String(row.external_account_id) : null,
      egressProfileId: row.egress_profile_id ? String(row.egress_profile_id) : null,
      egressProfileName: row.egress_name ? String(row.egress_name) : null,
      customHeaders: safeJsonParse<Record<string, string>>(row.custom_headers_json, {}),
      modelOverride: row.model_override ? String(row.model_override) : null,
      priority: Number(row.priority ?? 10),
      weight: Number(row.weight ?? 1),
      enabled: Boolean(row.enabled),
      limits: { ...DEFAULT_RATE_LIMITS, ...parsedLimits },
      totalRequests: Number(row.total_requests ?? 0),
      totalTokens: Number(row.total_tokens ?? 0),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  public listAccounts(): AccountRecord[] {
    const rows = this.db
      .prepare(
        `SELECT a.*, p.name AS provider_name, p.preset AS provider_preset, p.is_local AS provider_is_local,
                e.name AS egress_name
         FROM accounts a
         LEFT JOIN providers p ON p.id = a.provider_id
         LEFT JOIN egress_profiles e ON e.id = a.egress_profile_id
         ORDER BY a.priority ASC, a.created_at ASC`
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapAccountRow(r));
  }

  /**
   * Finds the account a re-imported auth file belongs to. `externalId` alone is not an identity:
   * teammates in one ChatGPT team workspace share it, so the email has to match as well.
   */
  public findImportAccount(
    providerId: string, authType: NonNullable<Account['authType']>, externalId: string | null, email: string | null
  ): AccountRecord | null {
    const mail = email?.trim().toLowerCase() || '';
    if (!externalId && !mail) return null;
    const where = 'SELECT id FROM accounts WHERE provider_id = ? AND auth_type = ?';
    const storedMail = "lower(trim(COALESCE(account_email, '')))";
    let rows: Record<string, unknown>[];
    if (externalId && mail) {
      // An exact email match wins over a record that never had an email.
      rows = this.db.prepare(
        `${where} AND external_account_id = ? AND ${storedMail} IN (?, '')
         ORDER BY ${storedMail} = '' ASC, created_at ASC LIMIT 1`
      ).all(providerId, authType, externalId, mail);
    } else if (externalId) {
      rows = this.db.prepare(`${where} AND external_account_id = ? LIMIT 2`).all(providerId, authType, externalId);
      if (rows.length > 1) {
        throw new Error(
          `Several accounts share account_id "${externalId}"; add "email" to this auth file so the right one is updated.`
        );
      }
    } else {
      rows = this.db.prepare(
        `${where} AND COALESCE(external_account_id, '') = '' AND ${storedMail} = ?
         ORDER BY created_at ASC LIMIT 1`
      ).all(providerId, authType, mail);
    }
    return rows[0] ? this.getAccount(String(rows[0].id)) : null;
  }

  public getAccount(id: string): AccountRecord | null {
    const row = this.db
      .prepare(
        `SELECT a.*, p.name AS provider_name, p.preset AS provider_preset, p.is_local AS provider_is_local,
                e.name AS egress_name
         FROM accounts a
         LEFT JOIN providers p ON p.id = a.provider_id
         LEFT JOIN egress_profiles e ON e.id = a.egress_profile_id
         WHERE a.id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapAccountRow(row) : null;
  }

  public createAccount(input: {
    id?: string;
    providerId: string;
    label: string;
    apiKey?: string;
    authType?: 'api-key' | 'oauth-sub';
    accountEmail?: string | null;
    tokenExpiresAt?: string | null;
    externalAccountId?: string | null;
    egressProfileId?: string | null;
    customHeaders?: Record<string, string>;
    modelOverride?: string | null;
    priority?: number;
    weight?: number;
    enabled?: boolean;
    limits?: Partial<RateLimitConfig>;
  }): AccountRecord {
    const id = input.id || generateId('acct');
    const now = new Date().toISOString();
    const limits: RateLimitConfig = { ...DEFAULT_RATE_LIMITS, ...(input.limits ?? {}) };
    this.db
      .prepare(
        `INSERT INTO accounts
        (id, provider_id, label, api_key, auth_type, account_email, token_expires_at, external_account_id,
         egress_profile_id, custom_headers_json, model_override,
         priority, weight, enabled, limits_json, total_requests, total_tokens, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
      )
      .run(
        id,
        input.providerId,
        input.label,
        input.apiKey ?? '',
        input.authType ?? 'api-key',
        input.accountEmail ?? null,
        input.tokenExpiresAt ?? null,
        input.externalAccountId ?? null,
        input.egressProfileId ?? null,
        JSON.stringify(input.customHeaders ?? {}),
        input.modelOverride ?? null,
        input.priority ?? 10,
        Math.max(1, input.weight ?? 1),
        input.enabled === false ? 0 : 1,
        JSON.stringify(limits),
        now,
        now
      );
    return this.getAccount(id)!;
  }

  public updateAccount(
    id: string,
    patch: Partial<{
      providerId: string;
      label: string;
      apiKey: string;
      authType: 'api-key' | 'oauth-sub';
      accountEmail: string | null;
      tokenExpiresAt: string | null;
      externalAccountId: string | null;
      egressProfileId: string | null;
      customHeaders: Record<string, string>;
      modelOverride: string | null;
      priority: number;
      weight: number;
      enabled: boolean;
      limits: Partial<RateLimitConfig>;
    }>
  ): AccountRecord | null {
    const existing = this.getAccount(id);
    if (!existing) return null;
    const nextLimits: RateLimitConfig = patch.limits
      ? { ...existing.limits, ...patch.limits }
      : existing.limits;
    const next = {
      ...existing,
      ...patch,
      apiKey: patch.apiKey !== undefined ? patch.apiKey : existing.apiKey,
      externalAccountId:
        patch.externalAccountId !== undefined ? patch.externalAccountId : existing.externalAccountId,
      limits: nextLimits,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `UPDATE accounts SET
          provider_id = ?, label = ?, api_key = ?, auth_type = ?, account_email = ?, token_expires_at = ?,
          external_account_id = ?, egress_profile_id = ?, custom_headers_json = ?,
          model_override = ?, priority = ?, weight = ?, enabled = ?, limits_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        next.providerId,
        next.label,
        next.apiKey,
        next.authType ?? 'api-key',
        next.accountEmail ?? null,
        next.tokenExpiresAt ?? null,
        next.externalAccountId ?? null,
        next.egressProfileId,
        JSON.stringify(next.customHeaders),
        next.modelOverride,
        next.priority,
        Math.max(1, next.weight),
        next.enabled ? 1 : 0,
        JSON.stringify(next.limits),
        next.updatedAt,
        id
      );
    return this.getAccount(id);
  }

  public deleteAccount(id: string): boolean {
    return this.transaction(() => {
      const res = this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
      this.removeAccountReferences([id]);
      return Number(res.changes) > 0;
    });
  }

  private removeAccountReferences(accountIds: string[]): void {
    const gone = new Set(accountIds);
    for (const group of this.listSubscriptionGroups()) {
      const kept = group.accountIds.filter((id) => !gone.has(id));
      if (kept.length !== group.accountIds.length) {
        this.updateSubscriptionGroup(group.id, { accountIds: kept });
      }
    }
    for (const vapi of this.listVirtualApis()) {
      const kept = vapi.targets.filter((t) => !gone.has(t.accountId));
      if (kept.length === vapi.targets.length) continue;
      // A route with no targets and no groups means "use every account". Disable it instead of
      // silently widening a pinned route to accounts it was never allowed to use.
      const wouldWiden = kept.length === 0 && !vapi.groupIds?.length;
      this.updateVirtualApi(vapi.id, { targets: kept, ...(wouldWiden ? { enabled: false } : {}) });
    }
  }

  // -------------------- Virtual APIs --------------------

  private mapVirtualApiRow(row: Record<string, unknown>): VirtualApi {
    const parsedLimits = safeJsonParse<Partial<RateLimitConfig>>(row.limits_json, {});
    return {
      id: String(row.id),
      name: String(row.name),
      slug: String(row.slug),
      apiKey: String(row.api_key),
      description: row.description ? String(row.description) : null,
      strategy: String(row.strategy) as RoutingStrategy,
      alternateEvery: Math.max(1, Number(row.alternate_every ?? 1)),
      targets: safeJsonParse<VirtualApiTarget[]>(row.targets_json, []),
      groupIds: safeJsonParse<string[]>(row.group_ids_json, []),
      egressRotationIds: safeJsonParse<string[]>(row.egress_rotation_json, []),
      fallbackToLocal: Boolean(row.fallback_to_local),
      privacyMode: (row.privacy_mode ? String(row.privacy_mode) : 'any') as PrivacyMode,
      requireAuth: Boolean(row.require_auth),
      maxRetries: Math.max(0, Number(row.max_retries ?? 3)),
      limits: { ...DEFAULT_RATE_LIMITS, ...parsedLimits },
      enabled: Boolean(row.enabled),
      requestCounter: Number(row.request_counter ?? 0),
      totalRequests: Number(row.total_requests ?? 0),
      totalTokens: Number(row.total_tokens ?? 0),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  public listVirtualApis(): VirtualApi[] {
    const rows = this.db
      .prepare('SELECT * FROM virtual_apis ORDER BY created_at ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapVirtualApiRow(r));
  }

  public getVirtualApi(id: string): VirtualApi | null {
    const row = this.db
      .prepare('SELECT * FROM virtual_apis WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapVirtualApiRow(row) : null;
  }

  public getVirtualApiBySlug(slug: string): VirtualApi | null {
    const row = this.routeBySlug.get(slug);
    return row ? this.mapVirtualApiRow(row) : null;
  }

  public getVirtualApiByKey(apiKey: string): VirtualApi | null {
    const row = this.routeByKey.get(apiKey);
    return row ? this.mapVirtualApiRow(row) : null;
  }

  public createVirtualApi(input: {
    id?: string;
    name: string;
    slug: string;
    apiKey?: string;
    description?: string | null;
    strategy?: RoutingStrategy;
    alternateEvery?: number;
    targets?: VirtualApiTarget[];
    groupIds?: string[];
    egressRotationIds?: string[];
    fallbackToLocal?: boolean;
    privacyMode?: PrivacyMode;
    requireAuth?: boolean;
    maxRetries?: number;
    limits?: Partial<RateLimitConfig>;
    enabled?: boolean;
  }): VirtualApi {
    const id = input.id || generateId('vapi');
    const apiKey = input.apiKey || generateVirtualApiKey();
    const now = new Date().toISOString();
    const limits: RateLimitConfig = { ...DEFAULT_RATE_LIMITS, ...(input.limits ?? {}) };
    this.db
      .prepare(
        `INSERT INTO virtual_apis
        (id, name, slug, api_key, description, strategy, alternate_every, targets_json, group_ids_json,
         egress_rotation_json, fallback_to_local, privacy_mode, require_auth, max_retries, limits_json,
         enabled, request_counter, total_requests, total_tokens, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.slug,
        apiKey,
        input.description ?? null,
        input.strategy ?? 'alternating',
        Math.max(1, input.alternateEvery ?? 1),
        JSON.stringify(input.targets ?? []),
        JSON.stringify(input.groupIds ?? []),
        JSON.stringify(input.egressRotationIds ?? []),
        input.fallbackToLocal === false ? 0 : 1,
        input.privacyMode ?? 'any',
        input.requireAuth === false ? 0 : 1,
        Math.max(0, input.maxRetries ?? 3),
        JSON.stringify(limits),
        input.enabled === false ? 0 : 1,
        now,
        now
      );
    return this.getVirtualApi(id)!;
  }

  public updateVirtualApi(
    id: string,
    patch: Partial<{
      name: string;
      slug: string;
      apiKey: string;
      description: string | null;
      strategy: RoutingStrategy;
      alternateEvery: number;
      targets: VirtualApiTarget[];
      groupIds: string[];
      egressRotationIds: string[];
      fallbackToLocal: boolean;
      privacyMode: PrivacyMode;
      requireAuth: boolean;
      maxRetries: number;
      limits: Partial<RateLimitConfig>;
      enabled: boolean;
    }>
  ): VirtualApi | null {
    const existing = this.getVirtualApi(id);
    if (!existing) return null;
    const nextLimits: RateLimitConfig = patch.limits
      ? { ...existing.limits, ...patch.limits }
      : existing.limits;
    const next = {
      ...existing,
      ...patch,
      limits: nextLimits,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `UPDATE virtual_apis SET
          name = ?, slug = ?, api_key = ?, description = ?, strategy = ?, alternate_every = ?,
          targets_json = ?, group_ids_json = ?, egress_rotation_json = ?, fallback_to_local = ?, privacy_mode = ?,
          require_auth = ?, max_retries = ?, limits_json = ?, enabled = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        next.name,
        next.slug,
        next.apiKey,
        next.description,
        next.strategy,
        Math.max(1, next.alternateEvery),
        JSON.stringify(next.targets),
        JSON.stringify(next.groupIds),
        JSON.stringify(next.egressRotationIds),
        next.fallbackToLocal ? 1 : 0,
        next.privacyMode,
        next.requireAuth ? 1 : 0,
        Math.max(0, next.maxRetries),
        JSON.stringify(next.limits),
        next.enabled ? 1 : 0,
        next.updatedAt,
        id
      );
    return this.getVirtualApi(id);
  }

  // -------------------- Subscription Groups (Claude Subs / GPT Subs / CLIProxyAPI) --------------------

  private mapSubscriptionGroupRow(row: Record<string, unknown>): SubscriptionGroup {
    return {
      id: String(row.id),
      name: String(row.name),
      slug: String(row.slug),
      family: String(row.family || 'mixed') as SubscriptionFamily,
      description: row.description ? String(row.description) : null,
      strategy: String(row.strategy || 'fill-first') as GroupRoutingStrategy,
      modelPatterns: safeJsonParse<string[]>(row.model_patterns_json, []),
      accountIds: safeJsonParse<string[]>(row.account_ids_json, []),
      sessionAffinity: Boolean(row.session_affinity),
      sessionAffinityTtlSec: Math.max(60, Number(row.session_affinity_ttl_sec ?? 1800)),
      cooldownSec: Math.max(0, Number(row.cooldown_sec ?? 0)),
      enabled: Boolean(row.enabled),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  public listSubscriptionGroups(): SubscriptionGroup[] {
    const rows = this.db
      .prepare('SELECT * FROM subscription_groups ORDER BY family ASC, created_at ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapSubscriptionGroupRow(r));
  }

  public getSubscriptionGroup(id: string): SubscriptionGroup | null {
    const row = this.db
      .prepare('SELECT * FROM subscription_groups WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSubscriptionGroupRow(row) : null;
  }

  public getSubscriptionGroupBySlug(slug: string): SubscriptionGroup | null {
    const row = this.db
      .prepare('SELECT * FROM subscription_groups WHERE slug = ?')
      .get(slug) as Record<string, unknown> | undefined;
    return row ? this.mapSubscriptionGroupRow(row) : null;
  }

  public createSubscriptionGroup(input: {
    id?: string;
    name: string;
    slug: string;
    family?: SubscriptionFamily;
    description?: string | null;
    strategy?: GroupRoutingStrategy;
    modelPatterns?: string[];
    accountIds?: string[];
    sessionAffinity?: boolean;
    sessionAffinityTtlSec?: number;
    cooldownSec?: number;
    enabled?: boolean;
  }): SubscriptionGroup {
    const id = input.id || generateId('grp');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO subscription_groups
        (id, name, slug, family, description, strategy, model_patterns_json, account_ids_json,
         session_affinity, session_affinity_ttl_sec, cooldown_sec, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.slug,
        input.family ?? 'mixed',
        input.description ?? null,
        input.strategy ?? 'fill-first',
        JSON.stringify(input.modelPatterns ?? []),
        JSON.stringify(input.accountIds ?? []),
        input.sessionAffinity === false ? 0 : 1,
        Math.max(60, input.sessionAffinityTtlSec ?? 1800),
        Math.max(0, input.cooldownSec ?? 0),
        input.enabled === false ? 0 : 1,
        now,
        now
      );
    return this.getSubscriptionGroup(id)!;
  }

  public updateSubscriptionGroup(
    id: string,
    patch: Partial<{
      name: string;
      slug: string;
      family: SubscriptionFamily;
      description: string | null;
      strategy: GroupRoutingStrategy;
      modelPatterns: string[];
      accountIds: string[];
      sessionAffinity: boolean;
      sessionAffinityTtlSec: number;
      cooldownSec: number;
      enabled: boolean;
    }>
  ): SubscriptionGroup | null {
    const existing = this.getSubscriptionGroup(id);
    if (!existing) return null;
    const next = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `UPDATE subscription_groups SET
          name = ?, slug = ?, family = ?, description = ?, strategy = ?,
          model_patterns_json = ?, account_ids_json = ?, session_affinity = ?,
          session_affinity_ttl_sec = ?, cooldown_sec = ?, enabled = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        next.name,
        next.slug,
        next.family,
        next.description,
        next.strategy,
        JSON.stringify(next.modelPatterns),
        JSON.stringify(next.accountIds),
        next.sessionAffinity ? 1 : 0,
        Math.max(60, next.sessionAffinityTtlSec),
        Math.max(0, next.cooldownSec),
        next.enabled ? 1 : 0,
        next.updatedAt,
        id
      );
    return this.getSubscriptionGroup(id);
  }

  /** Atomic append, so concurrent editors cannot overwrite each other's member list. */
  public addSubscriptionGroupMember(groupId: string, accountId: string): SubscriptionGroup | null {
    return this.transaction(() => {
      const group = this.getSubscriptionGroup(groupId);
      if (!group || !this.getAccount(accountId)) return null;
      if (group.accountIds.includes(accountId)) return group;
      return this.updateSubscriptionGroup(groupId, { accountIds: [...group.accountIds, accountId] });
    });
  }

  public removeSubscriptionGroupMember(groupId: string, accountId: string): SubscriptionGroup | null {
    return this.transaction(() => {
      const group = this.getSubscriptionGroup(groupId);
      if (!group) return null;
      if (!group.accountIds.includes(accountId)) return group;
      return this.updateSubscriptionGroup(groupId, {
        accountIds: group.accountIds.filter((id) => id !== accountId),
      });
    });
  }

  public deleteSubscriptionGroup(id: string): boolean {
    const res = this.db.prepare('DELETE FROM subscription_groups WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // -------------------- SSH SOCKS5 Tunnels --------------------

  private mapSshTunnelRow(row: Record<string, unknown>): SshTunnelRecord {
    const localPort = Number(row.local_port ?? 10800);
    const privateKey = String(row.private_key ?? '');
    const password = String(row.password ?? '');
    return {
      id: String(row.id),
      name: String(row.name),
      host: String(row.host),
      port: Number(row.port ?? 22),
      username: String(row.username),
      authMethod: (String(row.auth_method || 'key') === 'password' ? 'password' : 'key') as SshAuthMethod,
      privateKey,
      publicKey: row.public_key ? String(row.public_key) : null,
      password,
      hasPrivateKey: privateKey.trim().length > 0,
      hasPassword: password.length > 0,
      localPort,
      socksUrl: `socks5h://127.0.0.1:${localPort}`,
      proxyJump: row.proxy_jump ? String(row.proxy_jump) : null,
      region: row.region ? String(row.region) : null,
      autoConnect: Boolean(row.auto_connect),
      egressProfileId: row.egress_profile_id ? String(row.egress_profile_id) : null,
      status: String(row.status ?? 'disconnected') as SshTunnelStatus,
      lastError: row.last_error ? String(row.last_error) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  public nextAvailableSshLocalPort(exclude: Iterable<number> = []): number {
    const rows = this.db
      .prepare('SELECT local_port FROM ssh_tunnels')
      .all() as Array<{ local_port: number }>;
    const used = new Set([...exclude, ...rows.map((r) => Number(r.local_port))]);
    // Also avoid ports still referenced by existing SOCKS5 egress profiles
    const egressRows = this.db
      .prepare("SELECT proxy_url FROM egress_profiles WHERE proxy_url LIKE '%127.0.0.1:%'")
      .all() as Array<{ proxy_url: string }>;
    for (const row of egressRows) {
      const m = /127\.0\.0\.1:(\d+)/.exec(String(row.proxy_url ?? ''));
      if (m) used.add(Number(m[1]));
    }
    for (let port = 10810; port <= 11999; port++) {
      if (!used.has(port)) return port;
    }
    throw new Error('No free local SOCKS5 ports available in 10810-11999');
  }

  public listSshTunnelRecords(): SshTunnelRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM ssh_tunnels ORDER BY created_at ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapSshTunnelRow(r));
  }

  public getSshTunnelRecord(id: string): SshTunnelRecord | null {
    const row = this.db
      .prepare('SELECT * FROM ssh_tunnels WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSshTunnelRow(row) : null;
  }

  public createSshTunnel(input: {
    id?: string;
    name: string;
    host: string;
    port?: number;
    username: string;
    authMethod?: SshAuthMethod;
    privateKey?: string;
    publicKey?: string | null;
    password?: string;
    localPort?: number;
    proxyJump?: string | null;
    region?: string | null;
    autoConnect?: boolean;
    egressProfileId?: string | null;
  }): SshTunnelRecord {
    const id = input.id || generateId('ssh');
    const now = new Date().toISOString();
    const localPort =
      input.localPort && input.localPort >= 1024 ? input.localPort : this.nextAvailableSshLocalPort();
    this.db
      .prepare(
        `INSERT INTO ssh_tunnels
        (id, name, host, port, username, auth_method, private_key, public_key, password, local_port,
         proxy_jump, region, auto_connect, egress_profile_id, status, last_error, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.host,
        input.port ?? 22,
        input.username,
        input.authMethod ?? 'key',
        input.privateKey ?? '',
        input.publicKey ?? null,
        input.password ?? '',
        localPort,
        input.proxyJump ?? null,
        input.region ?? null,
        input.autoConnect === false ? 0 : 1,
        input.egressProfileId ?? null,
        'disconnected',
        null,
        now,
        now
      );
    return this.getSshTunnelRecord(id)!;
  }

  public updateSshTunnel(
    id: string,
    patch: Partial<{
      name: string;
      host: string;
      port: number;
      username: string;
      authMethod: SshAuthMethod;
      privateKey: string;
      publicKey: string | null;
      password: string;
      localPort: number;
      proxyJump: string | null;
      region: string | null;
      autoConnect: boolean;
      egressProfileId: string | null;
    }>
  ): SshTunnelRecord | null {
    const existing = this.getSshTunnelRecord(id);
    if (!existing) return null;
    const next = {
      ...existing,
      ...patch,
      privateKey: patch.privateKey !== undefined ? patch.privateKey : existing.privateKey,
      publicKey: patch.publicKey !== undefined ? patch.publicKey : existing.publicKey,
      password: patch.password !== undefined ? patch.password : existing.password,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `UPDATE ssh_tunnels SET
          name = ?, host = ?, port = ?, username = ?, auth_method = ?,
          private_key = ?, public_key = ?, password = ?, local_port = ?, proxy_jump = ?,
          region = ?, auto_connect = ?, egress_profile_id = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        next.name,
        next.host,
        next.port,
        next.username,
        next.authMethod,
        next.privateKey,
        next.publicKey ?? null,
        next.password,
        next.localPort,
        next.proxyJump,
        next.region,
        next.autoConnect ? 1 : 0,
        next.egressProfileId,
        next.updatedAt,
        id
      );
    return this.getSshTunnelRecord(id);
  }

  public updateSshTunnelStatus(
    id: string,
    status: SshTunnelStatus,
    lastError: string | null
  ): void {
    this.db
      .prepare('UPDATE ssh_tunnels SET status = ?, last_error = ?, updated_at = ? WHERE id = ?')
      .run(status, lastError, new Date().toISOString(), id);
  }

  public deleteSshTunnel(id: string): boolean {
    const res = this.db.prepare('DELETE FROM ssh_tunnels WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  public rotateVirtualApiKey(id: string): VirtualApi | null {
    return this.updateVirtualApi(id, { apiKey: generateVirtualApiKey() });
  }

  public deleteVirtualApi(id: string): boolean {
    const res = this.db.prepare('DELETE FROM virtual_apis WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // -------------------- Logs & Stats Queries --------------------

  public listRequestLogs(limit = 100, offset = 0): RequestLogEntry[] {
    const safeLimit = Math.min(500, Math.max(1, limit));
    const safeOffset = Math.max(0, offset);
    const rows = this.db
      .prepare('SELECT * FROM request_logs ORDER BY id DESC LIMIT ? OFFSET ?')
      .all(safeLimit, safeOffset) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      requestId: String(r.request_id),
      timestamp: String(r.timestamp),
      virtualApiId: r.virtual_api_id ? String(r.virtual_api_id) : null,
      virtualApiSlug: r.virtual_api_slug ? String(r.virtual_api_slug) : null,
      providerId: r.provider_id ? String(r.provider_id) : null,
      providerName: r.provider_name ? String(r.provider_name) : null,
      accountId: r.account_id ? String(r.account_id) : null,
      accountLabel: r.account_label ? String(r.account_label) : null,
      egressProfileId: r.egress_profile_id ? String(r.egress_profile_id) : null,
      egressName: r.egress_name ? String(r.egress_name) : null,
      requestedModel: String(r.requested_model),
      upstreamModel: r.upstream_model ? String(r.upstream_model) : null,
      statusCode: Number(r.status_code),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      totalTokens: Number(r.total_tokens),
      latencyMs: Number(r.latency_ms),
      ttftMs: r.ttft_ms !== null && r.ttft_ms !== undefined ? Number(r.ttft_ms) : null,
      stream: Boolean(r.stream),
      attempts: Number(r.attempts),
      failoverReason: r.failover_reason ? String(r.failover_reason) : null,
      errorMessage: r.error_message ? String(r.error_message) : null,
      isLocal: Boolean(r.is_local),
    }));
  }

  public getAllTimeStats(): {
    totalRequests: number;
    totalPromptTokens: number;
    totalCompletionTokens: number;
    totalTokens: number;
  } {
    const row = this.db
      .prepare(
        'SELECT total_requests, total_prompt_tokens, total_completion_tokens, total_tokens FROM all_time_stats WHERE id = 1'
      )
      .get() as Record<string, unknown> | undefined;
    return {
      totalRequests: Number(row?.total_requests ?? 0),
      totalPromptTokens: Number(row?.total_prompt_tokens ?? 0),
      totalCompletionTokens: Number(row?.total_completion_tokens ?? 0),
      totalTokens: Number(row?.total_tokens ?? 0),
    };
  }
}
