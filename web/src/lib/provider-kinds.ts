import type {
  Account,
  Provider,
  ProviderPreset,
  SubscriptionFamily,
  SubscriptionGroup,
} from '@deeproute/shared';

/** Plans and account pools. They live on the Subscriptions page instead of API providers. */
export const SUBSCRIPTION_PRESETS = new Set<ProviderPreset>([
  'anthropic',
  'openai',
  'opencode-go',
  'opendesign-go',
  'vercel-token-pass',
  'cliproxyapi',
]);

export function isSubscriptionProvider(provider: Pick<Provider, 'preset'>): boolean {
  return SUBSCRIPTION_PRESETS.has(provider.preset);
}

export type SubscriptionBucket = 'claude' | 'gpt' | 'opencode-go' | 'other';

export const BUCKET_LABELS: Record<SubscriptionBucket, string> = {
  claude: 'Claude',
  gpt: 'GPT / Codex',
  'opencode-go': 'OpenCode Go',
  other: 'Other plans',
};

/** Null for API-provider accounts. Cloudflare counts only once it's in a Cloudflare Free pool. */
export function subscriptionBucket(
  account: Pick<Account, 'id' | 'providerPreset'>,
  groups: SubscriptionGroup[]
): SubscriptionBucket | null {
  switch (account.providerPreset) {
    case 'anthropic':
      return 'claude';
    case 'openai':
      return 'gpt';
    case 'opencode-go':
      return 'opencode-go';
    case 'opendesign-go':
    case 'vercel-token-pass':
    case 'cliproxyapi':
      return 'other';
    case 'cloudflare':
      return groups.some((g) => g.family === 'cloudflare' && g.accountIds.includes(account.id))
        ? 'other'
        : null;
    default:
      return null;
  }
}

/** The group family a plan's accounts belong to. */
export const PRESET_FAMILY: Partial<Record<ProviderPreset, SubscriptionFamily>> = {
  anthropic: 'claude',
  openai: 'gpt',
  'opencode-go': 'opencode-go',
  'opendesign-go': 'opendesign-go',
  'vercel-token-pass': 'vercel-token-pass',
  cloudflare: 'cloudflare',
};

export type AuthType = NonNullable<Account['authType']>;

/** Reads the credential type off well-known prefixes, or null when it can't tell. */
export function detectAuthType(key: string): AuthType | null {
  if (key.startsWith('sk-ant-oat') || key.startsWith('eyJ')) return 'oauth-sub';
  if (key.startsWith('sk-')) return 'api-key';
  return null;
}

export const FAMILY_META: Record<
  SubscriptionFamily,
  { label: string; badge: string; defaultPatterns: string[]; description: string }
> = {
  claude: {
    label: 'Claude Subs',
    badge: 'Claude',
    defaultPatterns: ['claude-*'],
    description:
      'Grouped Claude subscriptions using fill-first + sticky sessions for Claude Code prompt-cache reuse.',
  },
  gpt: {
    label: 'GPT / Codex Subs',
    badge: 'GPT / Codex',
    defaultPatterns: ['gpt-*', 'o1*', 'o3*', 'o4*', 'codex*'],
    description: 'Grouped ChatGPT / Codex subscriptions using fill-first + sticky sessions.',
  },
  'opencode-go': {
    label: 'OpenCode Go Subs',
    badge: 'OpenCode Go',
    defaultPatterns: ['deepseek-*', 'kimi-*', 'glm-*', 'minimax-*', 'qwen*', 'mimo-*'],
    description:
      'Grouped OpenCode Go flat-rate accounts (https://opencode.ai/zen/go/v1) across /v1/chat/completions and /v1/messages.',
  },
  'opendesign-go': {
    label: 'OpenDesign Go Subs',
    badge: 'OpenDesign Go',
    defaultPatterns: ['*'],
    description:
      'Grouped OpenDesign Go accounts (https://amr-link.open-design.ai/v1) across OpenAI and Anthropic protocols.',
  },
  'vercel-token-pass': {
    label: 'Vercel Token Pass',
    badge: 'Vercel Token Pass',
    defaultPatterns: ['zai/*', 'deepseek/*', 'moonshotai/*', 'glm-*', 'deepseek-*', 'kimi-*', 'ergo*'],
    description:
      'Pooled Vercel AI Gateway Token Pass keys (https://ai-gateway.vercel.sh/v1; $5/mo or $20/mo Plus, ZDR) with fill-first draining and automatic 429/403 spillover.',
  },
  cloudflare: {
    label: 'Cloudflare Free Pool',
    badge: 'Cloudflare Free',
    defaultPatterns: ['@cf/*', 'gemma-*', 'llama-*', 'deepseek-*', 'qwen*'],
    description:
      'Pooled free Cloudflare Workers AI accounts (10,000 free Neurons/day each, ~20k+ calls/month on Gemma 4 26B / Llama / DeepSeek / Qwen).',
  },
  deepseek: {
    label: 'DeepSeek Pool',
    badge: 'DeepSeek',
    defaultPatterns: ['deepseek-*'],
    description: 'Grouped DeepSeek API or free-tier accounts.',
  },
  mixed: {
    label: 'Custom / Mixed',
    badge: 'Mixed',
    defaultPatterns: ['*'],
    description: 'Custom model-matched account group.',
  },
};
