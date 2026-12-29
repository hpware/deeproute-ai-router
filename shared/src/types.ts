export type EgressKind = 'direct' | 'bind-ip' | 'http-proxy' | 'socks5-proxy';

export type EgressStatus = 'unknown' | 'healthy' | 'degraded' | 'offline';

export interface EgressProfile {
  id: string;
  name: string;
  kind: EgressKind;
  proxyUrl: string | null;
  bindIp: string | null;
  region: string | null;
  notes: string | null;
  enabled: boolean;
  /** Runtime availability (false when a managed SSH/VPN exit is disconnected or errored) */
  available?: boolean;
  lastCheckedAt: string | null;
  lastObservedIp: string | null;
  lastLatencyMs: number | null;
  lastStatus: EgressStatus;
  lastError?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ProviderCategory = 'deepseek-free' | 'cloud-api' | 'local';

export type ProviderPreset =
  | 'deepseek'
  | 'openrouter'
  | 'nvidia-nim'
  | 'chutes'
  | 'cloudflare'
  | 'inferaft'
  | 'aethercomputee'
  | 'ovh-ai'
  | 'modelscope'
  | 'amd-radeon'
  | 'pollinations'
  | 'orcarouter'
  | 'cheapllm'
  | 'supertoken'
  | 'beatapi'
  | 'synthetic'
  | 'fireworks'
  | 'deepinfra'
  | 'cliproxyapi'
  | 'anthropic'
  | 'openai'
  | 'opencode-go'
  | 'opendesign-go'
  | 'vercel-token-pass'
  | 'google-ai-studio'
  | 'mistral'
  | 'cohere'
  | 'zhipu'
  | 'scaleway'
  | 'dashscope'
  | 'moonshot'
  | 'hyperbolic'
  | 'vultr'
  | 'numes'
  | 'freepi'
  | 'runcomputer'
  | 'groq'
  | 'cerebras'
  | 'sambanova'
  | 'together'
  | 'siliconflow'
  | 'ollama'
  | 'lmstudio'
  | 'vllm'
  | 'llamacpp'
  | 'custom';

export type ProviderApiFormat = 'openai' | 'anthropic' | 'cliproxyapi';

export interface ProviderDataPolicy {
  /** Provider stores prompts and/or completions */
  storesData: boolean;
  /** Provider trains or fine-tunes models on your requests/responses */
  trainsOnData: boolean;
  /** Provider guarantees zero data retention (or runs 100% locally) */
  zeroDataRetention: boolean;
  /** Human-readable privacy notes (e.g., "Free tier logs & trains; -train alias") */
  notes: string | null;
}

export type PrivacyMode = 'any' | 'no-training' | 'zdr-only';

export const DEFAULT_PROVIDER_DATA_POLICY: ProviderDataPolicy = {
  storesData: false,
  trainsOnData: false,
  zeroDataRetention: false,
  notes: null,
};

export type OffPeakMode = 'always' | 'off-peak-only' | 'prefer-off-peak';

export interface OffPeakSchedule {
  enabled: boolean;
  /** UTC start time in 24h HH:MM format, e.g. "16:30" */
  startUtc: string;
  /** UTC end time in 24h HH:MM format, e.g. "00:30" (supports midnight wrap) */
  endUtc: string;
  /** 'off-peak-only' locks provider outside window; 'prefer-off-peak' boosts priority during window */
  mode: OffPeakMode;
  /** Optional multiplier applied to RPM/TPM/TPD limits during off-peak window (default 1) */
  offPeakLimitMultiplier: number;
}

export const DEFAULT_OFF_PEAK_SCHEDULE: OffPeakSchedule = {
  enabled: false,
  startUtc: '16:30',
  endUtc: '00:30',
  mode: 'off-peak-only',
  offPeakLimitMultiplier: 1,
};

export interface Provider {
  id: string;
  name: string;
  slug: string;
  category: ProviderCategory;
  preset: ProviderPreset;
  /** Upstream protocol style: 'openai' (default), 'anthropic' (/v1/messages), or 'cliproxyapi' (multi-protocol) */
  apiFormat?: ProviderApiFormat;
  baseUrl: string;
  defaultModel: string;
  modelMap: Record<string, string>;
  defaultHeaders: Record<string, string>;
  supportsStreaming: boolean;
  isLocal: boolean;
  enabled: boolean;
  /** Provider-wide rate/token locks (e.g., 30 RPM, 200k TPD across all accounts on this provider) */
  limits: RateLimitConfig;
  /** Data retention & model training disclosure for this provider */
  dataPolicy: ProviderDataPolicy;
  /** Optional off-peak routing window (e.g., DeepSeek 16:30-00:30 UTC) */
  offPeak: OffPeakSchedule;
  discoveredModels: string[];
  modelsSyncedAt?: string | null;
  lastHealthCheckAt: string | null;
  lastHealthStatus: 'unknown' | 'healthy' | 'offline';
  lastLatencyMs: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface RateLimitConfig {
  /** Requests per minute (0 = unlimited) */
  rpm: number;
  /** Requests per day (0 = unlimited) */
  rpd: number;
  /** Tokens per minute (0 = unlimited) */
  tpm: number;
  /** Tokens per day (0 = unlimited) */
  tpd: number;
  /** Max concurrent in-flight requests (0 = unlimited) */
  maxConcurrency: number;
  /** Max tokens clamp per single request (0 = inherit global) */
  maxTokensPerRequest: number;
  /** Total request timeout in ms (0 = inherit global) */
  timeoutMs: number;
  /** Time-to-first-byte timeout in ms (0 = inherit global) */
  ttftTimeoutMs: number;
}

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface QuotaWindowStatus {
  status: 'ok' | 'rate-limited' | 'unknown';
  /** Percentage of this window's allowance already used (0..100) */
  percent: number;
  /** ISO-8601 timestamp when this window resets, if reported by upstream */
  resetsAt: string | null;
}

export interface AccountUpstreamQuota {
  /** Upstream quota source (currently 'opencode-go') */
  source: 'opencode-go';
  /** 5-hour rolling usage window */
  rolling: QuotaWindowStatus | null;
  /** Rolling weekly usage window */
  weekly: QuotaWindowStatus | null;
  /** Billing-cycle monthly usage window */
  monthly: QuotaWindowStatus | null;
  /** Highest used percentage across active windows (0..100) */
  maxPercent: number;
  /** True when any active window is rate-limited or >= 100% used */
  exhausted: boolean;
  /** Earliest ISO reset timestamp among exhausted windows */
  nextResetAt: string | null;
  /** ISO-8601 timestamp when this quota snapshot was fetched */
  fetchedAt: string;
  /** Non-null if the latest refresh failed */
  error: string | null;
}

export interface AccountRuntimeState {
  activeConcurrency: number;
  circuitState: CircuitState;
  consecutiveFailures: number;
  cooldownUntil: number | null;
  lastError: string | null;
  rpmUsed: number;
  rpdUsed: number;
  tpmUsed: number;
  tpdUsed: number;
  totalRequests: number;
  totalTokens: number;
  emaLatencyMs: number | null;
  /** Live upstream quota snapshot when supported (e.g. OpenCode Go 5h/weekly/monthly usage) */
  upstreamQuota?: AccountUpstreamQuota | null;
}

export interface Account {
  id: string;
  providerId: string;
  providerName?: string;
  providerPreset?: ProviderPreset;
  isLocal?: boolean;
  label: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  /** Credential kind: standard API key or imported CLIProxyAPI OAuth subscription token */
  authType?: 'api-key' | 'oauth-sub';
  /** Optional email/identifier for subscription accounts (e.g. Claude Pro/Max or ChatGPT Plus/Pro) */
  accountEmail?: string | null;
  /** Optional ISO timestamp when an imported OAuth subscription token expires */
  tokenExpiresAt?: string | null;
  /** Optional provider-side account/tenant ID (e.g. Cloudflare Account ID for `{accountId}` in baseUrl) */
  externalAccountId?: string | null;
  egressProfileId: string | null;
  egressProfileName?: string | null;
  customHeaders: Record<string, string>;
  modelOverride: string | null;
  priority: number;
  weight: number;
  enabled: boolean;
  limits: RateLimitConfig;
  runtime: AccountRuntimeState;
  createdAt: string;
  updatedAt: string;
}

export type RoutingStrategy =
  | 'alternating'
  | 'round-robin'
  | 'fill-first'
  | 'weighted'
  | 'priority-failover'
  | 'least-loaded'
  | 'local-first';

export type SubscriptionFamily =
  | 'claude'
  | 'gpt'
  | 'opencode-go'
  | 'opendesign-go'
  | 'vercel-token-pass'
  | 'cloudflare'
  | 'deepseek'
  | 'mixed';

export type GroupRoutingStrategy = 'fill-first' | 'round-robin' | 'alternating' | 'least-loaded';

export interface SubscriptionGroup {
  id: string;
  name: string;
  slug: string;
  family: SubscriptionFamily;
  description: string | null;
  strategy: GroupRoutingStrategy;
  /** Model glob patterns handled by this group, e.g. ["claude-*"] or ["gpt-*", "o3*", "codex*"] */
  modelPatterns: string[];
  /** Ordered member account IDs in this subscription group */
  accountIds: string[];
  /** Pin multi-turn Claude Code / Codex sessions to one sub for prompt-cache continuity */
  sessionAffinity: boolean;
  /** Sticky session TTL in seconds (default 1800 = 30 min) */
  sessionAffinityTtlSec: number;
  /** Optional per-group 429/transient cooldown in seconds (0 = inherit global) */
  cooldownSec: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface VirtualApiTarget {
  accountId: string;
  weight: number;
  order: number;
  modelOverride?: string | null;
  fallbackOnly?: boolean;
}

export interface VirtualApi {
  id: string;
  name: string;
  slug: string;
  apiKey: string;
  description: string | null;
  strategy: RoutingStrategy;
  /** For alternating strategy: switch target after every N requests (1 = every other request) */
  alternateEvery: number;
  targets: VirtualApiTarget[];
  /** Subscription groups (e.g. Claude Subs, GPT Subs) attached to this Virtual API */
  groupIds: string[];
  /** Optional pool of egress profile IDs to rotate when an account has no pinned egress */
  egressRotationIds: string[];
  /** Automatically spill over to enabled local model accounts when all cloud targets fail/limit */
  fallbackToLocal: boolean;
  /** Data privacy lock: 'any' | 'no-training' (blocks trainsOnData) | 'zdr-only' (blocks storesData & trainsOnData) */
  privacyMode: PrivacyMode;
  requireAuth: boolean;
  maxRetries: number;
  limits: RateLimitConfig;
  enabled: boolean;
  requestCounter: number;
  totalRequests: number;
  totalTokens: number;
  createdAt: string;
  updatedAt: string;
}

export interface GlobalSafetyConfig {
  globalKillSwitch: boolean;
  globalRpm: number;
  globalTpm: number;
  globalTpd: number;
  globalMaxConcurrency: number;
  maxRequestBodyBytes: number;
  maxTokensClamp: number;
  defaultTimeoutMs: number;
  defaultTtftTimeoutMs: number;
  circuitBreakerThreshold: number;
  circuitBreakerCooldownMs: number;
  rateLimitCooldownMs: number;
  logRetentionRows: number;
  ipProbeUrl: string;
}

export interface UsageBucket {
  bucketTs: string;
  requests: number;
  errors: number;
  failovers: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  avgLatencyMs: number;
}

export interface ProviderBreakdown {
  providerId: string;
  providerName: string;
  isLocal: boolean;
  requests: number;
  errors: number;
  totalTokens: number;
  avgLatencyMs: number;
}

export interface EgressBreakdown {
  egressProfileId: string;
  egressName: string;
  kind: EgressKind;
  lastObservedIp: string | null;
  requests: number;
  errors: number;
  totalTokens: number;
}

export interface AnalyticsOverview {
  totalTokensAllTime: number;
  totalPromptTokensAllTime: number;
  totalCompletionTokensAllTime: number;
  totalRequestsAllTime: number;
  billionTokenTarget: number;
  billionTokenProgressPct: number;
  tokensPerMinuteCurrent: number;
  requestsPerMinuteCurrent: number;
  activeConcurrency: number;
  successRate24h: number;
  avgLatencyMs24h: number;
  failoverCount24h: number;
  activeProviders: number;
  healthyAccounts: number;
  cooledDownAccounts: number;
  openCircuitAccounts: number;
  localAccounts: number;
  activeEgressProfiles: number;
  globalKillSwitch: boolean;
  buckets: UsageBucket[];
  byProvider: ProviderBreakdown[];
  byEgress: EgressBreakdown[];
}

export interface RequestLogEntry {
  id: number;
  requestId: string;
  timestamp: string;
  virtualApiId: string | null;
  virtualApiSlug: string | null;
  providerId: string | null;
  providerName: string | null;
  accountId: string | null;
  accountLabel: string | null;
  egressProfileId: string | null;
  egressName: string | null;
  requestedModel: string;
  upstreamModel: string | null;
  statusCode: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
  ttftMs: number | null;
  stream: boolean;
  attempts: number;
  failoverReason: string | null;
  errorMessage: string | null;
  isLocal: boolean;
}

export interface LocalDiscoveryResult {
  providerId: string;
  providerName?: string;
  reachable: boolean;
  latencyMs: number;
  models: string[];
  previousCount?: number;
  error?: string;
}

export interface EgressProbeResult {
  egressProfileId: string;
  healthy: boolean;
  observedIp: string | null;
  latencyMs: number;
  error?: string;
}

export type VpnProtocol = 'wireguard' | 'openvpn' | 'gluetun-proxy';
export type VpnProfileStatus = 'saved' | 'connected' | 'disconnected' | 'error';

export interface VpnProfile {
  id: string;
  name: string;
  protocol: VpnProtocol;
  interfaceName: string;
  routingTable: number;
  tunnelIp: string | null;
  endpoint: string | null;
  region: string | null;
  providerHint: string | null;
  egressProfileId: string | null;
  status: VpnProfileStatus;
  lastError: string | null;
  hasConfig: boolean;
  configPreview: string;
  createdAt: string;
  updatedAt: string;
}

export type SshAuthMethod = 'key' | 'password';
export type SshTunnelStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface SshTunnelProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  hasPrivateKey: boolean;
  hasPassword: boolean;
  /** Optional public key (e.g. from "Generate Ed25519 keypair") for easy copy into remote authorized_keys */
  publicKey?: string | null;
  /** Local loopback port for the managed SOCKS5 listener (socks5h://127.0.0.1:<localPort>) */
  localPort: number;
  /** Computed SOCKS5 URL (socks5h://127.0.0.1:<localPort>) */
  socksUrl: string;
  proxyJump: string | null;
  region: string | null;
  autoConnect: boolean;
  egressProfileId: string | null;
  status: SshTunnelStatus;
  pid: number | null;
  lastError: string | null;
  connectedAt: string | null;
  reconnectCount: number;
  commandPreview: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderTierPreset {
  /** Stable tier ID within this preset, e.g. 'free-under-10', 'free-10-plus', 'paid' */
  id: string;
  /** Short selectable label, e.g. 'Free (< $10 credits)' */
  label: string;
  /** Concise summary of published limits & caveats */
  summary: string;
  /** Optional category override when chosen in ProviderDialog */
  category?: ProviderCategory;
  /** Published rate/token limits for this tier (omitted fields reset to 0 / unlimited) */
  limits: Partial<RateLimitConfig>;
  /** Optional privacy policy override when chosen in ProviderDialog */
  dataPolicy?: Partial<ProviderDataPolicy>;
  /** Optional off-peak schedule override */
  offPeak?: Partial<OffPeakSchedule>;
}

export interface ProviderPresetDefinition {
  preset: ProviderPreset;
  name: string;
  category: ProviderCategory;
  apiFormat?: ProviderApiFormat;
  baseUrl: string;
  defaultModel: string;
  modelMap: Record<string, string>;
  defaultHeaders: Record<string, string>;
  isLocal: boolean;
  limits?: Partial<RateLimitConfig>;
  /** Published usage-limit plan/tier modes (e.g. OpenRouter < $10 vs $10+ vs Paid) */
  tierPresets?: ProviderTierPreset[];
  dataPolicy: ProviderDataPolicy;
  offPeak?: Partial<OffPeakSchedule>;
  notes: string;
}

export const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  rpm: 0,
  rpd: 0,
  tpm: 0,
  tpd: 0,
  maxConcurrency: 0,
  maxTokensPerRequest: 0,
  timeoutMs: 0,
  ttftTimeoutMs: 0,
};
