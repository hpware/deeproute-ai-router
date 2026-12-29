import { useState } from 'react';
import type { ProviderCategory, ProviderTierPreset, RateLimitConfig } from '@deeproute/shared';
import { findActiveTier } from '@/lib/tiers';

const CUSTOM = '__custom__';

/** Tracks which plan the limits stand for. Null means "Other / Custom". */
export function useActiveTier(
  tiers: ProviderTierPreset[],
  limits: RateLimitConfig,
  category: ProviderCategory
): [ProviderTierPreset | null, (tier: ProviderTierPreset | null) => void] {
  const [picked, setPicked] = useState<string | null>(null);
  const active = picked === CUSTOM ? null : findActiveTier(tiers, limits, category, picked);
  return [active, (tier) => setPicked(tier ? tier.id : CUSTOM)];
}
