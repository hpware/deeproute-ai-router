import type { Account } from '@deeproute/shared';
import { CircleAlertIcon, CircleCheckIcon, CircleDashedIcon, CirclePauseIcon, TimerIcon } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useNow } from '@/hooks/use-now';

export type AccountHealth = 'healthy' | 'cooldown' | 'open' | 'half-open' | 'disabled';

export function accountHealth(account: Account, now = Date.now()): AccountHealth {
  const { circuitState, cooldownUntil } = account.runtime;
  if (!account.enabled) return 'disabled';
  if (circuitState === 'open') return 'open';
  if (cooldownUntil && cooldownUntil > now) return 'cooldown';
  if (circuitState === 'half-open') return 'half-open';
  return 'healthy';
}

const EXPLAIN: Record<AccountHealth, string> = {
  healthy: 'Taking traffic normally.',
  cooldown: 'Rate limited or rejected upstream. The router skips it until the timer ends.',
  open: 'Too many failures in a row. It gets one trial request once the circuit cooldown passes.',
  'half-open': 'On trial: the next success closes the circuit, a failure opens it again.',
  disabled: 'Turned off. It gets no traffic.',
};

export function AccountStatusBadge({ account }: { account: Account }) {
  const now = useNow(account.runtime.cooldownUntil !== null);
  const health = accountHealth(account, now);
  const seconds = Math.ceil(((account.runtime.cooldownUntil ?? 0) - now) / 1000);

  const badge = {
    healthy: { variant: 'good', icon: <CircleCheckIcon />, text: 'Healthy' },
    cooldown: { variant: 'warning', icon: <TimerIcon />, text: `Cooldown (${seconds}s)` },
    open: { variant: 'critical', icon: <CircleAlertIcon />, text: 'Circuit open' },
    'half-open': { variant: 'warning', icon: <CircleDashedIcon />, text: 'Half-open' },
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
        {account.runtime.lastError && (
          <p className="mt-1.5 border-t pt-1.5 font-mono break-words text-critical">
            {account.runtime.lastError}
          </p>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
