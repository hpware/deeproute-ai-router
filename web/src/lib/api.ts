import type {
  Account,
  AccountUpstreamQuota,
  AnalyticsOverview,
  EgressKind,
  EgressProbeResult,
  EgressProfile,
  GlobalSafetyConfig,
  GroupRoutingStrategy,
  LocalDiscoveryResult,
  OffPeakSchedule,
  PrivacyMode,
  Provider,
  ProviderApiFormat,
  ProviderCategory,
  ProviderDataPolicy,
  ProviderPreset,
  ProviderPresetDefinition,
  RateLimitConfig,
  RequestLogEntry,
  RoutingStrategy,
  SshAuthMethod,
  SshTunnelProfile,
  SubscriptionFamily,
  SubscriptionGroup,
  VirtualApi,
  VirtualApiTarget,
  VpnProfile,
  VpnProtocol,
} from '@deeproute/shared';

export interface HealthInfo {
  status: string;
  service: string;
  version: string;
  uptimeSec: number;
  splitMode?: boolean;
  publicPort?: number | null;
  adminPort?: number | null;
  publicUrl?: string | null;
}

/** Resolves the public OpenAI endpoint origin for displayed URLs and code snippets. */
export function resolvePublicOrigin(health?: HealthInfo | null): string {
  if (health?.publicUrl) return health.publicUrl.replace(/\/+$/, '');
  if (health?.splitMode && health.publicPort) {
    return `${window.location.protocol}//${window.location.hostname}:${health.publicPort}`;
  }
  return window.location.origin;
}

export interface HostInterface {
  name: string;
  address: string;
  family: 'IPv4' | 'IPv6';
  internal: boolean;
}

export interface EgressInput {
  name: string;
  kind: EgressKind;
  proxyUrl: string | null;
  bindIp: string | null;
  region: string | null;
  notes: string | null;
  enabled: boolean;
}

export interface InterfaceSyncResult {
  discovered: number;
  createdCount: number;
  created: EgressProfile[];
  profiles: EgressProfile[];
}

export interface VpnProfileInput {
  name: string;
  protocol: VpnProtocol;
  rawConfig: string;
  region: string | null;
  providerHint: string | null;
  proxyUrl: string | null;
  autoCreateEgress: boolean;
}

export interface VpnExport {
  id: string;
  name: string;
  interfaceName: string;
  routingTable: number;
  wgQuickConfig: string | null;
  gluetunComposeYaml: string;
}

export interface SshTunnelInput {
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  privateKey?: string;
  publicKey?: string | null;
  password?: string;
  localPort: number;
  proxyJump: string | null;
  region: string | null;
  autoConnect: boolean;
  autoCreateEgress: boolean;
  connectNow?: boolean;
}

/** On an update, a null port picks a new automatic one, and leaving a secret out keeps it. */
export type SshTunnelPatch = Partial<Omit<SshTunnelInput, 'localPort'>> & { localPort?: number | null };

export interface GeneratedSshKeypair {
  algorithm: 'ed25519';
  privateKey: string;
  publicKey: string;
  fingerprint: string;
  installCommand: string;
}

export interface ProviderInput {
  name: string;
  slug: string;
  category: ProviderCategory;
  preset: ProviderPreset;
  apiFormat?: ProviderApiFormat;
  baseUrl: string;
  defaultModel: string;
  modelMap: Record<string, string>;
  /** Send only after fetching a new list; leaving it out keeps the stored one. */
  discoveredModels?: string[];
  defaultHeaders: Record<string, string>;
  supportsStreaming: boolean;
  isLocal: boolean;
  enabled: boolean;
  limits?: RateLimitConfig;
  dataPolicy?: ProviderDataPolicy;
  offPeak?: OffPeakSchedule;
}

export interface AccountInput {
  providerId: string;
  label: string;
  /** Leave undefined on update to keep the stored key. */
  apiKey?: string;
  authType?: 'api-key' | 'oauth-sub';
  accountEmail?: string | null;
  tokenExpiresAt?: string | null;
  externalAccountId?: string | null;
  egressProfileId: string | null;
  customHeaders: Record<string, string>;
  modelOverride: string | null;
  priority: number;
  weight: number;
  enabled: boolean;
  limits: Partial<RateLimitConfig>;
}

export type AccountPatch = Partial<AccountInput> & { clearApiKey?: boolean };

export interface VirtualApiInput {
  name: string;
  slug: string;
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
  limits: RateLimitConfig;
  enabled: boolean;
}

export interface SubscriptionGroupInput {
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
}

export type SubImportFamily =
  | 'claude'
  | 'gpt'
  | 'opencode-go'
  | 'opendesign-go'
  | 'vercel-token-pass'
  | 'cloudflare';

export interface CliProxyImportInput {
  items: Array<{ filename?: string; content: string }>;
  familyOverride?: 'auto' | SubImportFamily;
  groupId?: string | null;
  providerId?: string | null;
  egressProfileId?: string | null;
}

export interface CliProxyImportResult {
  importedCount: number;
  imported: Array<{ accountId: string; label: string; family: SubImportFamily; groupId: string }>;
  errors: Array<{ filename: string; error: string }>;
}

export interface BulkSubKeyImportInput {
  family: SubImportFamily;
  entries: Array<{
    label?: string;
    apiKey: string;
    authType?: 'api-key' | 'oauth-sub';
    externalAccountId?: string | null;
    accountEmail?: string | null;
  }>;
  groupId?: string | null;
  providerId?: string | null;
  egressProfileId?: string | null;
  rpdLimit?: number;
  tpdLimit?: number;
  baseUrlOverride?: string;
}

export interface BulkSubKeyImportResult {
  importedCount: number;
  groupId: string;
  providerId: string;
  imported: Array<{ accountId: string; label: string; family: SubImportFamily; groupId: string }>;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly details: string[] = []
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const ADMIN_TOKEN_KEY = 'deeproute-admin-token';

/** `background` is true for reads, which are mostly polls, and false for something the user did. */
type AuthListener = (background: boolean) => void;
const authListeners = new Set<AuthListener>();
const unlockListeners = new Set<() => void>();

export function getAdminToken(): string {
  try {
    return window.sessionStorage.getItem(ADMIN_TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

export function setAdminToken(token: string): void {
  try {
    const trimmed = token.trim();
    if (trimmed) window.sessionStorage.setItem(ADMIN_TOKEN_KEY, trimmed);
    else window.sessionStorage.removeItem(ADMIN_TOKEN_KEY);
  } catch {
    // ignore storage errors in restricted environments
  }
}

export function clearAdminToken(): void {
  setAdminToken('');
}

export function onAdminAuthRequired(listener: AuthListener): () => void {
  authListeners.add(listener);
  return () => authListeners.delete(listener);
}

/** For data that loads once and isn't polled, so it needs a nudge after the token is accepted. */
export function onAdminUnlocked(listener: () => void): () => void {
  unlockListeners.add(listener);
  return () => unlockListeners.delete(listener);
}

export function notifyAdminUnlocked(): void {
  for (const listener of unlockListeners) listener();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Error bodies come in five shapes: `{error: string}`, `{errors: Array<{filename, error}>}`,
 * zod's `{error: {formErrors, fieldErrors}}`, OpenAI's `{error: {message, details}}`
 * and Fastify's own `{statusCode, error, message}`.
 */
function toApiError(status: number, body: unknown): ApiError {
  const fallback = `The router returned HTTP ${status}.`;
  if (!isRecord(body)) return new ApiError(fallback, status);
  if (Array.isArray(body.errors) && body.errors.length > 0) {
    const details = body.errors.map((item) => {
      if (isRecord(item) && typeof item.error === 'string') {
        const name = typeof item.filename === 'string' ? item.filename : 'file';
        return `${name}: ${item.error}`;
      }
      return String(item);
    });
    const summary =
      details.length === 1
        ? details[0]!
        : `${details.length} items failed to import (${details[0]})`;
    return new ApiError(summary, status, details);
  }
  if (typeof body.message === 'string') return new ApiError(body.message, status);
  if (typeof body.error === 'string') return new ApiError(body.error, status);
  if (!isRecord(body.error)) return new ApiError(fallback, status);

  const { message, details, formErrors, fieldErrors } = body.error;
  if (typeof message === 'string') {
    return new ApiError(message, status, Array.isArray(details) ? details.map(String) : []);
  }
  const problems = Array.isArray(formErrors) ? formErrors.map(String) : [];
  if (isRecord(fieldErrors)) {
    for (const [field, errors] of Object.entries(fieldErrors)) {
      if (Array.isArray(errors)) problems.push(`${field}: ${errors.join(', ')}`);
    }
  }
  return new ApiError(problems.join('; ') || fallback, status);
}

async function readError(res: Response): Promise<ApiError> {
  const text = await res.text();
  try {
    return toApiError(res.status, JSON.parse(text));
  } catch {
    return new ApiError(text.slice(0, 300) || `The router returned HTTP ${res.status}.`, res.status);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  const adminToken = getAdminToken();
  if (adminToken) headers['x-admin-token'] = adminToken;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(path, {
    method,
    // Fastify rejects a JSON content type with an empty body, so only send it with one.
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  // A slow reply to an older token says nothing about the current one.
  if (res.status === 401 && path.startsWith('/api/') && adminToken === getAdminToken()) {
    for (const listener of authListeners) listener(method === 'GET');
  }
  if (!res.ok) throw await readError(res);
  return (await res.json()) as T;
}

const seg = encodeURIComponent;

export interface ModelsCatalog {
  models: string[];
  byProvider: Array<{
    providerId: string;
    providerName: string;
    isLocal: boolean;
    defaultModel: string;
    modelMap: Record<string, string>;
    discoveredModels: string[];
    lastHealthStatus: 'unknown' | 'healthy' | 'offline';
    lastHealthCheckAt: string | null;
  }>;
}

export const api = {
  health: () => request<HealthInfo>('GET', '/api/health'),
  presets: () => request<ProviderPresetDefinition[]>('GET', '/api/presets'),
  models: () => request<ModelsCatalog>('GET', '/api/models'),
  refreshAllModels: () =>
    request<{ refreshed: number; results: LocalDiscoveryResult[] }>('POST', '/api/models/refresh'),
  probeModelsUrl: (input: {
    baseUrl: string;
    providerId?: string;
    preset?: string;
    category?: ProviderCategory;
    freeOnly?: boolean;
    headers?: Record<string, string>;
  }) =>
    request<{
      reachable: boolean;
      latencyMs: number;
      models: string[];
      sourceUrl?: string;
      error?: string;
    }>('POST', '/api/models/probe-url', input),

  overview: (hours = 24) =>
    request<AnalyticsOverview>('GET', `/api/analytics/overview?hours=${hours}`),
  logs: (limit = 100, offset = 0) =>
    request<RequestLogEntry[]>('GET', `/api/logs?limit=${limit}&offset=${offset}`),
  clearLogs: () => request<{ cleared: boolean }>('DELETE', '/api/logs'),

  egress: () => request<EgressProfile[]>('GET', '/api/egress'),
  egressInterfaces: () => request<HostInterface[]>('GET', '/api/egress/interfaces'),
  createEgress: (input: EgressInput) => request<EgressProfile>('POST', '/api/egress', input),
  updateEgress: (id: string, patch: Partial<EgressInput>) =>
    request<EgressProfile>('PUT', `/api/egress/${seg(id)}`, patch),
  deleteEgress: (id: string) => request<{ deleted: boolean }>('DELETE', `/api/egress/${seg(id)}`),
  probeEgress: (id: string) =>
    request<EgressProbeResult>('POST', `/api/egress/${seg(id)}/probe`),

  probeAllEgress: () => request<EgressProbeResult[]>('POST', '/api/egress/probe-all'),
  syncInterfaces: () => request<InterfaceSyncResult>('POST', '/api/egress/sync-interfaces'),

  vpnProfiles: () => request<VpnProfile[]>('GET', '/api/vpn-profiles'),
  createVpnProfile: (input: VpnProfileInput) =>
    request<VpnProfile>('POST', '/api/vpn-profiles', input),
  connectVpn: (id: string) => request<VpnProfile>('POST', `/api/vpn-profiles/${seg(id)}/connect`),
  disconnectVpn: (id: string) =>
    request<VpnProfile>('POST', `/api/vpn-profiles/${seg(id)}/disconnect`),
  exportVpn: (id: string) => request<VpnExport>('GET', `/api/vpn-profiles/${seg(id)}/export`),
  deleteVpnProfile: (id: string) =>
    request<{ deleted: boolean }>('DELETE', `/api/vpn-profiles/${seg(id)}`),

  sshTunnels: () => request<SshTunnelProfile[]>('GET', '/api/ssh-tunnels'),
  generateSshKeypair: (comment?: string) =>
    request<GeneratedSshKeypair>('POST', '/api/ssh-tunnels/generate-keypair', { comment }),
  createSshTunnel: (input: SshTunnelInput) =>
    request<SshTunnelProfile>('POST', '/api/ssh-tunnels', input),
  updateSshTunnel: (id: string, patch: SshTunnelPatch) =>
    request<SshTunnelProfile>('PUT', `/api/ssh-tunnels/${seg(id)}`, patch),
  connectSshTunnel: (id: string) =>
    request<SshTunnelProfile>('POST', `/api/ssh-tunnels/${seg(id)}/connect`),
  disconnectSshTunnel: (id: string) =>
    request<SshTunnelProfile>('POST', `/api/ssh-tunnels/${seg(id)}/disconnect`),
  deleteSshTunnel: (id: string) =>
    request<{ deleted: boolean }>('DELETE', `/api/ssh-tunnels/${seg(id)}`),

  providers: () => request<Provider[]>('GET', '/api/providers'),
  createProvider: (input: ProviderInput) => request<Provider>('POST', '/api/providers', input),
  updateProvider: (id: string, patch: Partial<ProviderInput>) =>
    request<Provider>('PUT', `/api/providers/${seg(id)}`, patch),
  deleteProvider: (id: string) =>
    request<{ deleted: boolean }>('DELETE', `/api/providers/${seg(id)}`),
  discoverModels: (id: string) =>
    request<LocalDiscoveryResult>('POST', `/api/providers/${seg(id)}/discover`),

  accounts: () => request<Account[]>('GET', '/api/accounts'),
  createAccount: (input: AccountInput) => request<Account>('POST', '/api/accounts', input),
  updateAccount: (id: string, patch: AccountPatch) =>
    request<Account>('PUT', `/api/accounts/${seg(id)}`, patch),
  deleteAccount: (id: string) =>
    request<{ deleted: boolean }>('DELETE', `/api/accounts/${seg(id)}`),
  resetAccount: (id: string) => request<Account>('POST', `/api/accounts/${seg(id)}/reset`),
  resetAllAccounts: () => request<{ reset: boolean }>('POST', '/api/accounts/reset-all'),
  refreshAccountUsage: (id: string) =>
    request<{ supported: boolean; accountId: string; quota: AccountUpstreamQuota | null }>(
      'POST',
      `/api/accounts/${seg(id)}/usage`
    ),
  refreshAllUsage: () =>
    request<{
      refreshed: number;
      results: Array<{ accountId: string; label: string; quota: AccountUpstreamQuota }>;
    }>('POST', '/api/accounts/refresh-usage'),

  virtualApis: () => request<VirtualApi[]>('GET', '/api/virtual-apis'),
  createVirtualApi: (input: VirtualApiInput) =>
    request<VirtualApi>('POST', '/api/virtual-apis', input),
  updateVirtualApi: (id: string, patch: Partial<VirtualApiInput>) =>
    request<VirtualApi>('PUT', `/api/virtual-apis/${seg(id)}`, patch),
  rotateVirtualApiKey: (id: string) =>
    request<VirtualApi>('POST', `/api/virtual-apis/${seg(id)}/rotate-key`),
  deleteVirtualApi: (id: string) =>
    request<{ deleted: boolean }>('DELETE', `/api/virtual-apis/${seg(id)}`),

  subscriptionGroups: () => request<SubscriptionGroup[]>('GET', '/api/subscription-groups'),
  createSubscriptionGroup: (input: SubscriptionGroupInput) =>
    request<SubscriptionGroup>('POST', '/api/subscription-groups', input),
  updateSubscriptionGroup: (id: string, patch: Partial<SubscriptionGroupInput>) =>
    request<SubscriptionGroup>('PUT', `/api/subscription-groups/${seg(id)}`, patch),
  /** Adds one account without resending the others, so simultaneous edits can't drop members. */
  addSubscriptionGroupMember: (groupId: string, accountId: string) =>
    request<SubscriptionGroup>('POST', `/api/subscription-groups/${seg(groupId)}/members`, { accountId }),
  removeSubscriptionGroupMember: (groupId: string, accountId: string) =>
    request<SubscriptionGroup>(
      'DELETE',
      `/api/subscription-groups/${seg(groupId)}/members/${seg(accountId)}`
    ),
  deleteSubscriptionGroup: (id: string) =>
    request<{ deleted: boolean }>('DELETE', `/api/subscription-groups/${seg(id)}`),
  importCliProxyAuth: (input: CliProxyImportInput) =>
    request<CliProxyImportResult>('POST', '/api/subscription-groups/import-cliproxy', input),
  importSubscriptionKeys: (input: BulkSubKeyImportInput) =>
    request<BulkSubKeyImportResult>('POST', '/api/subscription-groups/import-keys', input),

  safety: () => request<GlobalSafetyConfig>('GET', '/api/safety'),
  updateSafety: (patch: Partial<GlobalSafetyConfig>) =>
    request<GlobalSafetyConfig>('PUT', '/api/safety', patch),
};

// -------------------- Live proxy calls (Playground) --------------------

/** Which upstream answered, read from the x-deeproute-* response headers. */
export interface ServedBy {
  requestId: string | null;
  provider: string;
  account: string;
  group: string | null;
  egress: string;
  egressIp: string | null;
  model: string;
  attempts: number;
  dataTrains: boolean;
  dataStores: boolean;
  offPeak: boolean;
}

export interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

interface ChatPiece {
  content?: string | null;
  reasoning_content?: string | null;
  /** OpenRouter and Ollama use this name for the same thing. */
  reasoning?: string | null;
}

interface ChatPayload {
  choices?: Array<{ delta?: ChatPiece; message?: ChatPiece; finish_reason?: string | null }>;
  usage?: ChatUsage | null;
  error?: { message?: string } | string | null;
  /** Some servers put the text here in an `event: error`. */
  message?: string;
}

export interface ChatRequest {
  slug: string;
  apiKey: string | null;
  model: string;
  prompt: string;
  maxTokens: number;
  stream: boolean;
  signal: AbortSignal;
  onServedBy: (served: ServedBy) => void;
  onText: (piece: { content: string; reasoning: string }) => void;
  onUsage: (usage: ChatUsage) => void;
}

/** Header values are ASCII-only, so names like 主要帳號 have to arrive percent-encoded. */
function readHeader(headers: Headers, name: string): string | null {
  const value = headers.get(name);
  if (value === null) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return value; // a plain name that happens to contain "%"
  }
}

function readServedBy(headers: Headers): ServedBy | null {
  const account = readHeader(headers, 'x-deeproute-account');
  if (!account) return null;
  return {
    requestId: headers.get('x-deeproute-request-id'),
    provider: readHeader(headers, 'x-deeproute-provider') ?? '',
    account,
    group: readHeader(headers, 'x-deeproute-group'),
    egress: readHeader(headers, 'x-deeproute-egress') ?? '',
    egressIp: headers.get('x-deeproute-egress-ip'),
    model: readHeader(headers, 'x-deeproute-model') ?? '',
    attempts: Number(headers.get('x-deeproute-attempts') ?? 1),
    dataTrains: headers.get('x-deeproute-data-trains') === 'true',
    dataStores: headers.get('x-deeproute-data-stores') === 'true',
    offPeak: headers.get('x-deeproute-off-peak') === 'true',
  };
}

const CUT_OFF = 'The reply was cut off: the stream ended before the model finished.';

export async function sendChat(req: ChatRequest): Promise<void> {
  const endpoint = req.apiKey
    ? '/v1/chat/completions'
    : `/r/${seg(req.slug)}/v1/chat/completions`;
  const res = await fetch(endpoint, {
    method: 'POST',
    signal: req.signal,
    headers: {
      'Content-Type': 'application/json',
      ...(req.apiKey ? { Authorization: `Bearer ${req.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: req.model,
      messages: [{ role: 'user', content: req.prompt }],
      stream: req.stream,
      ...(req.maxTokens > 0 ? { max_tokens: req.maxTokens } : {}),
    }),
  });

  const served = readServedBy(res.headers);
  if (served) req.onServedBy(served);
  if (!res.ok) throw await readError(res);

  const fail = ({ error, message }: ChatPayload): never => {
    const text = typeof error === 'string' ? error : error?.message;
    throw new ApiError(text || message || 'The upstream reported an error.', 502);
  };
  const handle = (payload: ChatPayload) => {
    if (payload.error) fail(payload);
    const piece = payload.choices?.[0]?.delta ?? payload.choices?.[0]?.message;
    const content = piece?.content ?? '';
    const reasoning = piece?.reasoning_content ?? piece?.reasoning ?? '';
    if (content || reasoning) req.onText({ content, reasoning });
    if (payload.usage) req.onUsage(payload.usage);
  };

  const isSse = res.headers.get('content-type')?.includes('text/event-stream');
  if (!isSse || !res.body) {
    handle((await res.json()) as ChatPayload);
    return;
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let carry = '';
  let event = '';
  /** A stream can also just stop, which looks the same as a normal end unless this is checked. */
  let finished = false;
  const handleLine = (line: string) => {
    if (!line) event = ''; // a blank line ends the event
    if (line.startsWith('event:')) event = line.slice(6).trim();
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') {
      finished = true;
      return;
    }
    let payload: ChatPayload;
    try {
      payload = JSON.parse(data) as ChatPayload;
    } catch {
      if (event === 'error') fail({ message: data });
      return; // keep-alive or malformed chunk
    }
    if (event === 'error') fail(payload);
    handle(payload);
    if (payload.choices?.some((c) => c.finish_reason)) finished = true;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read().catch((err: unknown) => {
        if (req.signal.aborted) throw err;
        throw new ApiError(CUT_OFF, 502);
      });
      if (done) break;
      const lines = (carry + value).split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) handleLine(line.trimEnd());
    }
    handleLine(carry.trimEnd());
  } finally {
    // After an error event the upstream may keep the connection open.
    void reader.cancel().catch(() => undefined);
  }
  if (!finished) throw new ApiError(CUT_OFF, 502);
}
