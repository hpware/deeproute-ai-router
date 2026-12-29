import { useRef } from 'react';
import { DEFAULT_RATE_LIMITS, type ProviderTierPreset, type RateLimitConfig } from '@deeproute/shared';
import { Field, NumberInput } from '@/components/shared';
import { TierPicker } from '@/components/tier-picker';
import { Button } from '@/components/ui/button';
import { formatCompact } from '@/lib/format';
import { tierLimits } from '@/lib/tiers';

const FIELDS: Array<{ key: keyof RateLimitConfig; label: string; inherit?: boolean; scale?: number }> = [
  { key: 'rpm', label: 'Requests / minute' },
  { key: 'rpd', label: 'Requests / day' },
  { key: 'tpm', label: 'Tokens / minute' },
  { key: 'tpd', label: 'Tokens / day' },
  { key: 'maxConcurrency', label: 'Max at once' },
  { key: 'maxTokensPerRequest', label: 'Max tokens / request', inherit: true },
  { key: 'timeoutMs', label: 'Timeout (s)', inherit: true, scale: 1000 },
  { key: 'ttftTimeoutMs', label: 'First-token timeout (s)', inherit: true, scale: 1000 },
];

const QUICK_LOCKS: Array<{ label: string; patch: Partial<RateLimitConfig> }> = [
  { label: '15 RPM', patch: { rpm: 15 } },
  { label: '30 RPM', patch: { rpm: 30 } },
  { label: '60 RPM', patch: { rpm: 60 } },
  { label: '200k TPD', patch: { tpd: 200_000 } },
  { label: '1M TPD', patch: { tpd: 1_000_000 } },
  { label: '10M TPD', patch: { tpd: 10_000_000 } },
];

export function LimitsFields({
  value,
  onChange,
  tierPresets = [],
  activeTier = null,
  onSelectTier,
}: {
  value: RateLimitConfig;
  onChange: (value: RateLimitConfig) => void;
  /** Published plans to offer above the inputs. Pair with useActiveTier. */
  tierPresets?: ProviderTierPreset[];
  /** Null highlights "Other / Custom". */
  activeTier?: ProviderTierPreset | null;
  onSelectTier?: (tier: ProviderTierPreset | null) => void;
}) {
  const inputsRef = useRef<HTMLDivElement>(null);

  const selectTier = (tier: ProviderTierPreset | null) => {
    if (tier) onChange(tierLimits(tier));
    else inputsRef.current?.querySelector('input')?.focus();
    onSelectTier?.(tier);
  };

  return (
    <div className="grid gap-3">
      {tierPresets.length > 0 && (
        <div className="mb-1 grid gap-2">
          <p className="text-[13px] font-medium">Plan / usage tier</p>
          <TierPicker tiers={tierPresets} active={activeTier} onSelect={selectTier} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-xs text-muted-foreground">Quick locks:</span>
        {QUICK_LOCKS.map((preset) => (
          <Button
            key={preset.label}
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => onChange({ ...value, ...preset.patch })}
          >
            {preset.label}
          </Button>
        ))}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs"
          onClick={() => onChange({ ...DEFAULT_RATE_LIMITS })}
        >
          Clear
        </Button>
      </div>
      <div ref={inputsRef} className="grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-4">
        {FIELDS.map(({ key, label, inherit, scale }) => (
          <Field
            key={key}
            label={label}
            hint={!scale && value[key] >= 10_000 ? `= ${formatCompact(value[key])}` : undefined}
          >
            {(id) => (
              <NumberInput
                id={id}
                value={value[key]}
                scale={scale}
                placeholder={inherit ? 'Global default' : 'Unlimited'}
                onChange={(next) => onChange({ ...value, [key]: next })}
              />
            )}
          </Field>
        ))}
      </div>
    </div>
  );
}
