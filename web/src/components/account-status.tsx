import type { Account } from '@deeproute/shared';
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CirclePauseIcon,
  GaugeIcon,
  KeyRoundIcon,
  TimerIcon,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useNow } from '@/hooks/use-now';
import { formatAgo, formatDuration, formatReset, humanizeUpstreamError } from '@/lib/format';

export type AccountHealth =
  | 'healthy'
  | 'expired'
  | 'auth-error'
  | 'quota'
  | 'cooldown'
  | 'open'
  | 'half-open'
  | 'disabled';

const AUTH_REJECTED = /\b(401|403|unauthorized|invalid.*key|rejected)\b/i;

/** Request errors are the raw upstream body, which may name the problem without a status code. */
const AUTH_ERROR_BODY =
  /\b(401|403|unauthorized|forbidden|authentication|(invalid|incorrect).{0,20}(api.?key|token))\b/i;

/** Whether the last request or quota check on this account was turned away over its key. */
export function hasRejectedKey({ runtime: { lastError, upstreamQuota } }: Account): boolean {
  return AUTH_ERROR_BODY.test(lastError ?? '') || AUTH_REJECTED.test(upstreamQuota?.error ?? '');
}

export function accountHealth(account: Account, now = Date.now()): AccountHealth {
  const { circuitState, cooldownUntil, upstreamQuota } = account.runtime;
  if (!account.enabled) return 'disabled';
  // Ahead of the rest: these never clear on their own.
  if (account.tokenExpiresAt && Date.parse(account.tokenExpiresAt) <= now) return 'expired';
  if (upstreamQuota?.error && AUTH_REJECTED.test(upstreamQuota.error)) return 'auth-error';
  // Next, because a used-up plan is what causes the cooldowns and failures below.
  if (upstreamQuota?.exhausted) return 'quota';
  if (circuitState === 'open') return 'open';
  if (cooldownUntil && cooldownUntil > now) return 'cooldown';
  if (circuitState === 'half-open') return 'half-open';
  return 'healthy';
}

export type StatusFilter = 'all' | 'healthy' | 'attention' | 'off';

export function matchesStatus(account: Account, filter: StatusFilter): boolean {
  if (filter === 'all') return true;
  const health = accountHealth(account);
  if (filter === 'off') return health === 'disabled';
  if (filter === 'healthy') return health === 'healthy';
  return health !== 'healthy' && health !== 'disabled';
}

const EXPLAIN: Record<AccountHealth, string> = {
  healthy: 'Taking traffic normally.',
  expired: 'Its access token has expired. Import the file again or paste a new token.',
  'auth-error': 'The provider refused this key. Check it, or replace it with a new one.',
  quota: 'This plan’s usage allowance is used up. The router skips it until the window resets.',
  cooldown: 'Rate limited or rejected upstream. The router skips it until the timer ends.',
  open: 'Too many failures in a row. It gets one trial request once the circuit cooldown passes.',
  'half-open': 'On trial: the next success closes the circuit, a failure opens it again.',
  disabled: 'Turned off. It gets no traffic.',
};

export function AccountStatusBadge({ account }: { account: Account }) {
  const now = useNow(account.runtime.cooldownUntil !== null || Boolean(account.tokenExpiresAt));
  const health = accountHealth(account, now);
  const resetsAt = account.runtime.upstreamQuota?.nextResetAt;
  const seconds = Math.ceil(((account.runtime.cooldownUntil ?? 0) - now) / 1000);

  const badge = {
    healthy: { variant: 'good', icon: <CircleCheckIcon />, text: 'Ready' },
    expired: { variant: 'critical', icon: <CircleAlertIcon />, text: 'Token expired' },
    'auth-error': { variant: 'critical', icon: <KeyRoundIcon />, text: 'Key rejected' },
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
        {health === 'expired' && account.tokenExpiresAt && (
          <p className="mt-1 tabular-nums">Expired {formatAgo(account.tokenExpiresAt)}.</p>
        )}
        {health === 'quota' && resetsAt && <p className="mt-1 tabular-nums">Next window {formatReset(resetsAt, now)}.</p>}
        {account.runtime.lastError && (
          <p className="mt-1.5 border-t pt-1.5 font-mono break-words text-critical">
            {humanizeUpstreamError(account.runtime.lastError).summary}
          </p>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
