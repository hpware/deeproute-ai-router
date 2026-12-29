import { useMemo } from 'react';
import type { Account, Provider } from '@deeproute/shared';
import {
  CalendarClockIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CirclePauseIcon,
  GaugeIcon,
  KeyRoundIcon,
  TimerIcon,
  UnplugIcon,
} from 'lucide-react';
import { useRouterData } from '@/components/router-data';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useNow } from '@/hooks/use-now';
import { formatAgo, formatDuration, formatReset, humanizeUpstreamError } from '@/lib/format';
import { enabledEgressIds, routingBlock, type RoutingBlock } from '@/lib/routing';

export type AccountHealth =
  | 'healthy'
  | RoutingBlock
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

/** What an account depends on besides itself. */
interface RoutingState {
  providerById: Map<string, Provider>;
  liveEgress: Set<string> | null;
}

/** The current providers and exits, in the shape accountHealth and matchesStatus need. */
export function useRoutingState(): RoutingState {
  const { providers, egress } = useRouterData();
  return useMemo(
    () => ({
      providerById: new Map((providers.data ?? []).map((p) => [p.id, p])),
      liveEgress: enabledEgressIds(egress.data),
    }),
    [providers.data, egress.data]
  );
}

export function accountHealth(
  account: Account,
  { providerById, liveEgress }: RoutingState,
  now = Date.now()
): AccountHealth {
  const { circuitState, cooldownUntil, upstreamQuota } = account.runtime;
  if (!account.enabled) return 'disabled';
  // Ahead of the rest: most of these never clear on their own.
  const provider = providerById.get(account.providerId);
  const block = provider && routingBlock(account, provider, liveEgress, new Date(now));
  if (block) return block;
  if (upstreamQuota?.error && AUTH_REJECTED.test(upstreamQuota.error)) return 'auth-error';
  // Next, because a used-up plan is what causes the cooldowns and failures below.
  if (upstreamQuota?.exhausted) return 'quota';
  if (circuitState === 'open') return 'open';
  if (cooldownUntil && cooldownUntil > now) return 'cooldown';
  if (circuitState === 'half-open') return 'half-open';
  return 'healthy';
}

export type StatusFilter = 'all' | 'healthy' | 'attention' | 'off';

/** Idle because of a switch or schedule someone set, so nothing is wrong with the account. */
const OFF_BY_CHOICE: AccountHealth[] = ['disabled', 'provider-off', 'off-peak'];

export function matchesStatus(account: Account, filter: StatusFilter, routing: RoutingState): boolean {
  if (filter === 'all') return true;
  const health = accountHealth(account, routing);
  const off = OFF_BY_CHOICE.includes(health);
  if (filter === 'off') return off;
  return filter === 'healthy' ? health === 'healthy' : health !== 'healthy' && !off;
}

const EXPLAIN: Record<AccountHealth, string> = {
  healthy: 'Taking traffic normally.',
  expired: 'Its access token has expired. Import the file again or paste a new token.',
  'provider-off': 'Its provider is turned off, so it gets no traffic.',
  'exit-off': 'The exit it sends through is off or gone. It gets no traffic, so nothing leaks from another IP.',
  'off-peak': 'Its provider only takes traffic in off-peak hours. The router skips it until they start.',
  'auth-error': 'The provider refused this key. Check it, or replace it with a new one.',
  quota: 'This plan’s usage allowance is used up. The router skips it until the window resets.',
  cooldown: 'Rate limited or rejected upstream. The router skips it until the timer ends.',
  open: 'Too many failures in a row. It gets one trial request once the circuit cooldown passes.',
  'half-open': 'On trial: the next success closes the circuit, a failure opens it again.',
  disabled: 'Turned off. It gets no traffic.',
};

export function AccountStatusBadge({ account }: { account: Account }) {
  const routing = useRoutingState();
  const offPeak = routing.providerById.get(account.providerId)?.offPeak;
  const now = useNow(
    account.runtime.cooldownUntil !== null || Boolean(account.tokenExpiresAt) || Boolean(offPeak?.enabled)
  );
  const health = accountHealth(account, routing, now);
  const resetsAt = account.runtime.upstreamQuota?.nextResetAt;
  const seconds = Math.ceil(((account.runtime.cooldownUntil ?? 0) - now) / 1000);

  const badge = {
    healthy: { variant: 'good', icon: <CircleCheckIcon />, text: 'Ready' },
    expired: { variant: 'critical', icon: <CircleAlertIcon />, text: 'Token expired' },
    'provider-off': { variant: 'outline', icon: <CirclePauseIcon />, text: 'Provider off' },
    'exit-off': { variant: 'warning', icon: <UnplugIcon />, text: 'Exit is off' },
    'off-peak': { variant: 'outline', icon: <CalendarClockIcon />, text: `Locked until ${offPeak?.startUtc} UTC` },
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
