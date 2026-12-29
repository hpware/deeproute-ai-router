import type { Account } from '@deeproute/shared';
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CirclePauseIcon,
  GaugeIcon,
  TimerIcon,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useNow } from '@/hooks/use-now';
import { formatDuration, formatReset } from '@/lib/format';

export type AccountHealth = 'healthy' | 'quota' | 'cooldown' | 'open' | 'half-open' | 'disabled';

export function accountHealth(account: Account, now = Date.now()): AccountHealth {
  const { circuitState, cooldownUntil, upstreamQuota } = account.runtime;
  if (!account.enabled) return 'disabled';
  // First, because a used-up plan is what causes the cooldowns and failures below.
  if (upstreamQuota?.exhausted) return 'quota';
  if (circuitState === 'open') return 'open';
  if (cooldownUntil && cooldownUntil > now) return 'cooldown';
  if (circuitState === 'half-open') return 'half-open';
  return 'healthy';
}

const EXPLAIN: Record<AccountHealth, string> = {
  healthy: 'Taking traffic normally.',
  quota: 'This plan’s usage allowance is used up. The router skips it until the window resets.',
  cooldown: 'Rate limited or rejected upstream. The router skips it until the timer ends.',
  open: 'Too many failures in a row. It gets one trial request once the circuit cooldown passes.',
  'half-open': 'On trial: the next success closes the circuit, a failure opens it again.',
  disabled: 'Turned off. It gets no traffic.',
};

export function AccountStatusBadge({ account }: { account: Account }) {
  const now = useNow(account.runtime.cooldownUntil !== null);
  const health = accountHealth(account, now);
  const resetsAt = account.runtime.upstreamQuota?.nextResetAt;
  const seconds = Math.ceil(((account.runtime.cooldownUntil ?? 0) - now) / 1000);

  const badge = {
    healthy: { variant: 'good', icon: <CircleCheckIcon />, text: 'Ready' },
    quota: { variant: 'critical', icon: <GaugeIcon />, text: 'Quota exhausted' },
    cooldown: { variant: 'warning', icon: <TimerIcon />, text: `Cooling down ${formatDuration(seconds)}` },
    open: { variant: 'critical', icon: <CircleAlertIcon />, text: 'Circuit open' },
    'half-open': { variant: 'warning', icon: <CircleDashedIcon />, text: 'On trial' },
    disabled: { variant: 'outline', icon: <CirclePauseIcon />, text: 'Off' },
  } as const;
  const { variant, icon, text } = badge[health];

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge variant={variant} tabIndex={0} className="tabular-nums">
          {icon} {text}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>
        <p>{EXPLAIN[health]}</p>
        {health === 'quota' && resetsAt && <p className="mt-1 tabular-nums">Next window {formatReset(resetsAt, now)}.</p>}
        {account.runtime.lastError && (
          <p className="mt-1.5 border-t pt-1.5 font-mono break-words text-critical">
            {account.runtime.lastError}
          </p>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
