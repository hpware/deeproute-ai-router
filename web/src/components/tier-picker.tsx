import type { ReactNode } from 'react';
import type { ProviderTierPreset } from '@deeproute/shared';
import { CheckIcon } from 'lucide-react';
import { formatLimits } from '@/lib/tiers';
import { cn } from '@/lib/utils';

/** Plan cards for a preset's published tiers, plus "Other / Custom" (null). */
export function TierPicker({
  tiers,
  active,
  onSelect,
  compact = false,
}: {
  tiers: ProviderTierPreset[];
  active: ProviderTierPreset | null;
  onSelect: (tier: ProviderTierPreset | null) => void;
  /** Labels only, with the chosen plan's details underneath. */
  compact?: boolean;
}) {
  if (compact) {
    const limits = formatLimits(active?.limits) || 'Unlimited';
    return (
      <div className="grid gap-2">
        <div role="group" aria-label="Plan" className="flex flex-wrap gap-1.5">
          {[...tiers, null].map((tier) => (
            <TierButton
              key={tier?.id ?? 'custom'}
              selected={tier === active}
              onClick={() => onSelect(tier)}
              className="flex items-center gap-1.5 px-2.5 py-1.5 text-[13px] font-medium"
            >
              {tier === active && <CheckIcon className="size-3.5 shrink-0" />}
              {tier?.label ?? 'Other / Custom'}
            </TierButton>
          ))}
        </div>
        <p className="text-xs text-pretty text-muted-foreground" aria-live="polite">
          {active ? (
            <>
              {!active.summary.includes(limits) && (
                <span className="font-medium text-foreground tabular-nums">{limits}. </span>
              )}
              {active.summary}
            </>
          ) : (
            'Set any limits yourself under Provider rate & token locks.'
          )}
        </p>
      </div>
    );
  }

  return (
    <div role="group" aria-label="Plan / usage tier" className="grid gap-2 sm:grid-cols-2">
      {[...tiers, null].map((tier) => (
        <TierButton
          key={tier?.id ?? 'custom'}
          selected={tier === active}
          onClick={() => onSelect(tier)}
          className="flex min-w-0 flex-col items-start gap-1 p-3"
        >
          <span className="flex w-full items-start justify-between gap-2 text-[13px] font-medium">
            <span className="min-w-0">{tier?.label ?? 'Other / Custom'}</span>
            {tier === active && <CheckIcon className="mt-0.5 size-4 shrink-0" />}
          </span>
          {tier && (
            <span className="text-xs font-medium tabular-nums">{formatLimits(tier.limits) || 'Unlimited'}</span>
          )}
          <span className="text-xs text-pretty text-muted-foreground">
            {tier?.summary ?? 'Set any limits manually'}
          </span>
        </TierButton>
      ))}
    </div>
  );
}

function TierButton({
  selected,
  onClick,
  className,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        'max-w-full rounded-lg border text-left transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
        selected ? 'border-primary bg-accent/60 ring-1 ring-primary' : 'border-input hover:bg-accent/50',
        className
      )}
    >
      {children}
    </button>
  );
}
