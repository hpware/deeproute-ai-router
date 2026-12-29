import type { Account, AccountUpstreamQuota, QuotaWindowStatus } from '@deeproute/shared';
import { CircleAlertIcon, RefreshCwIcon } from 'lucide-react';
import { toast } from 'sonner';
import { useRouterData } from '@/components/router-data';
import { UpstreamError } from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Hint } from '@/components/ui/tooltip';
import { useAction } from '@/hooks/use-action';
import { useNow } from '@/hooks/use-now';
import { api } from '@/lib/api';
import { formatAgo, formatReset, humanizeUpstreamError } from '@/lib/format';
import { cn } from '@/lib/utils';

const WINDOWS = [
  { key: 'rolling', label: '5h rolling', short: '5h' },
  { key: 'weekly', label: 'Weekly', short: 'W' },
  { key: 'monthly', label: 'Monthly', short: 'M' },
] as const;

type Tone = 'ok' | 'warning' | 'critical';

/** Past its reset time the numbers are old, so they shouldn't look like a live problem. */
function isStale({ resetsAt }: QuotaWindowStatus, now: number): boolean {
  return resetsAt !== null && Date.parse(resetsAt) <= now;
}

function toneOf(window: QuotaWindowStatus, now: number): Tone {
  if (isStale(window, now)) return 'ok';
  const { status, percent } = window;
  if (status === 'rate-limited' || percent >= 95) return 'critical';
  return percent >= 75 ? 'warning' : 'ok';
}

const BAR: Record<Tone, string> = {
  ok: 'bg-muted-foreground',
  warning: 'bg-warning',
  critical: 'bg-critical',
};

const TEXT: Record<Tone, string> = {
  ok: '',
  warning: 'text-warning',
  critical: 'text-critical',
};

/** One decimal at most, and never rounded up to a full 100%. */
function percentText(percent: number): string {
  return `${Math.floor(percent * 10) / 10}%`;
}

export function hasQuota(account: Account): boolean {
  return account.providerPreset === 'opencode-go' || Boolean(account.runtime.upstreamQuota);
}

/** Asks OpenCode for one account's usage, then reloads the account list. */
function useCheckUsage(account: Account): [boolean, () => void] {
  const { accounts } = useRouterData();
  const [busy, run] = useAction();
  const check = () =>
    void run(async () => {
      if (!account.hasApiKey) throw new Error(`${account.label} needs an API key first.`);
      const { supported, quota } = await api.refreshAccountUsage(account.id);
      await accounts.refresh();
      if (!supported) throw new Error(`${account.label} doesn't report its usage.`);
      if (quota?.error) throw new Error(`${account.label}: ${quota.error}`);
      toast.success(`${account.label}: usage updated`);
    });
  return [busy, check];
}

export function RefreshUsageButton({ account, className }: { account: Account; className?: string }) {
  const [busy, check] = useCheckUsage(account);
  return (
    <Hint content="Refresh usage">
      <Button
        variant="ghost"
        size="icon-sm"
        className={className}
        aria-label={`Refresh ${account.label} usage`}
        disabled={busy}
        onClick={check}
      >
        <RefreshCwIcon className={busy ? 'animate-spin' : undefined} />
      </Button>
    </Hint>
  );
}

/** The three OpenCode Go windows with their reset times. */
export function OpenCodeQuotaBars({ account }: { account: Account }) {
  const quota = account.runtime.upstreamQuota;
  const now = useNow(Boolean(quota));
  const [busy, check] = useCheckUsage(account);

  if (!quota) {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px] text-muted-foreground">
        Usage not checked yet
        <Button variant="outline" size="sm" className="h-7 px-2 text-xs" disabled={busy} onClick={check}>
          <RefreshCwIcon className={busy ? 'animate-spin' : undefined} /> Check now
        </Button>
      </div>
    );
  }

  const hasWindows = WINDOWS.some(({ key }) => quota[key]);
  return (
    <div className="grid gap-3">
      {quota.error && (
        <div className="flex items-start gap-2 text-[13px] text-critical">
          <CircleAlertIcon className="mt-0.5 size-4 shrink-0" />
          <div className="min-w-0">
            Couldn’t check usage{hasWindows && ', so these are the last known numbers'}:{' '}
            <UpstreamError {...humanizeUpstreamError(quota.error)} />
          </div>
        </div>
      )}
      {(hasWindows || !quota.error) && (
        <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-3">
          {WINDOWS.map(({ key, label }) => (
            <QuotaBar key={key} label={label} window={quota[key]} now={now} />
          ))}
        </dl>
      )}
      <p className="text-xs text-muted-foreground tabular-nums">Checked {formatAgo(quota.fetchedAt)}</p>
    </div>
  );
}

function QuotaBar({
  label,
  window,
  now,
}: {
  label: string;
  window: QuotaWindowStatus | null;
  now: number;
}) {
  if (!window || window.status === 'unknown') {
    return (
      <div className="grid content-start gap-1.5">
        <dt className="text-xs text-muted-foreground">{label}</dt>
        <dd className="text-[13px] text-muted-foreground">Not reported</dd>
      </div>
    );
  }
  const tone = toneOf(window, now);
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <dt className="flex min-h-[22px] items-center justify-between gap-2 text-xs text-muted-foreground">
        {label}
        {window.status === 'rate-limited' && !isStale(window, now) && <Badge variant="critical">Rate-limited</Badge>}
      </dt>
      <dd className="grid gap-1.5">
        <Progress
          aria-label={`${label} usage`}
          value={Math.min(100, Math.max(0, window.percent))}
          indicatorClassName={BAR[tone]}
        />
        <span className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs tabular-nums">
          <span className={cn('font-medium', TEXT[tone])}>{percentText(window.percent)} used</span>
          {window.resetsAt && (
            <span className="text-muted-foreground">{formatReset(window.resetsAt, now)}</span>
          )}
        </span>
      </dd>
    </div>
  );
}

/** One line for tables and group members: 5h 30% · W 45% · M 50%. */
export function OpenCodeQuotaPill({ quota }: { quota: AccountUpstreamQuota }) {
  const now = useNow(true);
  const reported = WINDOWS.flatMap(({ key, label, short }) => {
    const window = quota[key];
    return window && window.status !== 'unknown' ? [{ label, short, window }] : [];
  });

  return (
    <Hint
      content={
        <div className="grid gap-1 tabular-nums">
          {quota.error && <p className="wrap-anywhere text-critical">Couldn’t check usage: {humanizeUpstreamError(quota.error).summary}</p>}
          {reported.map(({ label, window }) => (
            <p key={label}>
              {label}: {percentText(window.percent)} used
              {window.resetsAt && `, ${formatReset(window.resetsAt, now)}`}
            </p>
          ))}
          <p className="text-muted-foreground">Checked {formatAgo(quota.fetchedAt)}</p>
        </div>
      }
    >
      <Badge
        tabIndex={0}
        variant={quota.exhausted ? 'critical' : 'outline'}
        className="font-normal tabular-nums"
      >
        {reported.length === 0 ? (
          <span className={cn(quota.error && 'text-critical')}>
            {quota.error ? 'Usage check failed' : 'Usage not reported'}
          </span>
        ) : (
          reported.map(({ short, window }, i) => (
            <span key={short} className="flex gap-1">
              {i > 0 && <span aria-hidden>·</span>}
              {short}
              <span className={cn('font-medium', TEXT[toneOf(window, now)] || 'text-foreground')}>
                {percentText(window.percent)}
              </span>
            </span>
          ))
        )}
      </Badge>
    </Hint>
  );
}
