import {
  DEFAULT_RATE_LIMITS,
  type Provider,
  type ProviderCategory,
  type ProviderPresetDefinition,
  type ProviderTierPreset,
  type RateLimitConfig,
} from '@deeproute/shared';
import { formatCompact, formatInt } from '@/lib/format';
import { isSubscriptionProvider } from '@/lib/provider-kinds';

const TAGS: Array<{ key: keyof RateLimitConfig; unit: string }> = [
  { key: 'rpm', unit: 'RPM' },
  { key: 'rpd', unit: 'RPD' },
  { key: 'tpm', unit: 'TPM' },
  { key: 'tpd', unit: 'TPD' },
  { key: 'maxConcurrency', unit: 'at once' },
];

/** Published limits are quoted in full up to four digits: "1,000 RPD", then "200K TPD". */
const formatLimit = (n: number) => (n < 10_000 ? formatInt(n) : formatCompact(n));

/** { rpm: 20, rpd: 50 } -> "20 RPM · 50 RPD", or "" when nothing is capped. */
export function formatLimits(limits: Partial<RateLimitConfig> | undefined): string {
  return TAGS.filter(({ key }) => limits?.[key])
    .map(({ key, unit }) => `${formatLimit(limits![key]!)} ${unit}`)
    .join(' · ');
}

/** Limits across every tier of a preset, as ranges: "20 RPM · 50–1,000 RPD". */
export function presetLimitsSummary(preset: ProviderPresetDefinition): string {
  if (!preset.tierPresets?.length) return formatLimits(preset.limits);
  return TAGS.flatMap(({ key, unit }) => {
    const values = preset.tierPresets!.map((t) => t.limits[key] ?? 0).filter((n) => n > 0);
    if (values.length === 0) return [];
    const [min, max] = [Math.min(...values), Math.max(...values)];
    return `${formatLimit(min)}${max > min ? `–${formatLimit(max)}` : ''} ${unit}`;
  }).join(' · ');
}

export function tierLimits(tier: ProviderTierPreset): RateLimitConfig {
  return { ...DEFAULT_RATE_LIMITS, ...tier.limits };
}

const LIMIT_KEYS = Object.keys(DEFAULT_RATE_LIMITS) as Array<keyof RateLimitConfig>;

/**
 * The tier whose limits equal `limits`, or null for custom ones. `pickedId` settles ties.
 * No limits at all is also what a blank form looks like, so an unlimited tier has to fit
 * the provider's category as well.
 */
export function findActiveTier(
  tiers: ProviderTierPreset[],
  limits: RateLimitConfig,
  category: ProviderCategory,
  pickedId: string | null
): ProviderTierPreset | null {
  const matches = tiers.filter((tier) => {
    const wanted = tierLimits(tier);
    return LIMIT_KEYS.every((key) => wanted[key] === limits[key]);
  });
  const unlimited = LIMIT_KEYS.every((key) => limits[key] === 0);
  return (
    matches.find((t) => t.id === pickedId) ??
    matches.find((t) => (t.category ?? category) === category) ??
    (unlimited ? undefined : matches[0]) ??
    null
  );
}

/**
 * The plan to start a new account on: the one its provider is set to, or a subscription's
 * first published plan. Null when the provider has custom limits.
 */
export function starterTier(
  tiers: ProviderTierPreset[],
  provider: Pick<Provider, 'preset' | 'category'> & { limits?: RateLimitConfig }
): ProviderTierPreset | null {
  const limits = provider.limits ?? DEFAULT_RATE_LIMITS;
  const match = findActiveTier(tiers, limits, provider.category, null);
  const capped = LIMIT_KEYS.some((key) => limits[key] > 0);
  // A plan provider without limits predates its tiers; it isn't a pay-as-you-go choice.
  if (isSubscriptionProvider(provider) && !(match && capped)) return tiers[0] ?? null;
  return match;
}
