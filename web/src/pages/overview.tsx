import { memo, useMemo, useState, type ReactNode } from 'react';
import type { AnalyticsOverview } from '@deeproute/shared';
import { RequestChart, ShareChart, TokenChart } from '@/components/charts';
import { EGRESS_KINDS } from '@/components/egress-dialog';
import { matchesStatus, useRoutingState } from '@/components/account-status';
import { useRouterData } from '@/components/router-data';
import { LoadState, PageHeader } from '@/components/shared';
import { Card } from '@/components/ui/card';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useResource } from '@/hooks/use-resource';
import { api } from '@/lib/api';
import { hoursFor, RANGES, toPoints, type Range } from '@/lib/buckets';
import { formatCompact, formatInt, formatMs, formatPercent, plural } from '@/lib/format';
import { cn } from '@/lib/utils';

export default function OverviewPage() {
  const { overview, accounts } = useRouterData();
  const routing = useRoutingState();
  // Counted here, with the rules behind the status badges, so it matches the page it links to.
  const cloud = accounts.data?.filter((a) => !a.isLocal) ?? [];
  // Health uptime changes every five seconds. Only refresh idle chart time slots once a minute.
  return (
    <OverviewContent
      data={overview.data}
      error={overview.error}
      minute={Math.floor(Date.now() / 60_000)}
      healthy={cloud.filter((a) => matchesStatus(a, 'healthy', routing)).length}
      attention={cloud.filter((a) => matchesStatus(a, 'attention', routing)).length}
      accountCount={accounts.data ? cloud.length : null}
    />
  );
}

interface AccountCounts {
  healthy: number;
  attention: number;
  /** Null while accounts load. */
  accountCount: number | null;
}

const OverviewContent = memo(function OverviewContent({ data, error, minute, ...counts }: AccountCounts & {
  data: AnalyticsOverview | null;
  error: string | null;
  minute: number;
}) {
  const [range, setRange] = useState<Range>('24h');
  const loadRange = useMemo(
    () => (range === '24h' ? null : () => api.overview(hoursFor(range))),
    [range]
  );
  const ranged = useResource(loadRange, 15_000);

  if (!data) return <LoadState error={error} what="analytics" />;

  // Until a new range loads, `ranged` still holds the previous one.
  const buckets = range === '24h' ? data.buckets : ranged.stale ? undefined : ranged.data?.buckets;
  const points = toPoints(buckets ?? [], range, minute * 60_000);
  const daily = RANGES[range].daily;

  return (
    <>
      <PageHeader title="Overview" description="What the router has carried so far, and what it’s doing now." />
      <TokenOdometer data={data} />
      <Vitals data={data} {...counts} />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-[15px] font-semibold">Traffic</h2>
        <Tabs value={range} onValueChange={(v) => setRange(v as Range)}>
          <TabsList aria-label="Time range">
            {(Object.keys(RANGES) as Range[]).map((r) => (
              <TabsTrigger key={r} value={r}>
                {RANGES[r].label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      <div className="grid gap-5 xl:grid-cols-2">
        {buckets ? (
          <>
            <TokenChart points={points} daily={daily} />
            <RequestChart points={points} daily={daily} />
          </>
        ) : (
          <div className="xl:col-span-2">
            <LoadState
              error={ranged.stale ? null : ranged.error}
              what={`traffic for the last ${RANGES[range].label}`}
              onRetry={ranged.refresh}
              className="h-[21rem]"
            />
          </div>
        )}
        <ShareChart
          title="Tokens by provider"
          description="All time, largest first."
          empty="No provider has served a request yet."
          rows={data.byProvider.map((p) => ({
            id: p.providerId,
            name: p.providerName,
            detail: `${p.isLocal ? 'local' : 'cloud'}, avg ${formatMs(p.avgLatencyMs)}`,
            tokens: p.totalTokens,
            requests: p.requests,
            errors: p.errors,
          }))}
        />
        <ShareChart
          title="Tokens by egress IP"
          description="All time, by the IP, VPN or proxy requests left through."
          empty="No request has left the router yet."
          rows={data.byEgress
            // Requests that never reached an upstream are booked under "_direct".
            .filter((e) => e.egressProfileId !== '_direct')
            .map((e) => ({
              id: e.egressProfileId,
              name: e.egressName,
              detail: e.lastObservedIp ?? EGRESS_KINDS[e.kind].label,
              tokens: e.totalTokens,
              requests: e.requests,
              errors: e.errors,
            }))}
        />
      </div>
    </>
  );
});

/** Progress to one billion, split into prompt and completion. Past the target the bar rescales. */
function TokenOdometer({ data }: { data: AnalyticsOverview }) {
  const total = data.totalTokensAllTime;
  const prompt = data.totalPromptTokensAllTime;
  const completion = data.totalCompletionTokensAllTime;
  const target = data.billionTokenTarget;
  const scale = Math.max(target, total);
  const lastDay = data.buckets.reduce((sum, b) => sum + b.totalTokens, 0);
  const daysLeft = lastDay > 0 ? Math.ceil((target - total) / lastDay) : null;

  const pace =
    total >= target
      ? `Passed ${formatCompact(target)}. ${formatCompact(lastDay)} routed in the last 24 hours.`
      : daysLeft === null
        ? 'No tokens in the last 24 hours, so there’s no pace to project.'
        : `${formatCompact(lastDay)} in the last 24 hours. At that pace, ${formatCompact(target)} is ${
            daysLeft > 3650 ? 'more than 10 years' : plural(daysLeft, 'day')
          } away.`;

  return (
    <Card className="p-5 sm:p-6">
      <div className="flex flex-wrap items-end justify-between gap-x-10 gap-y-5">
        <div>
          <p className="text-[13px] text-muted-foreground">Tokens routed, all time</p>
          <p className="mt-1 text-5xl leading-none font-semibold tracking-tight sm:text-6xl">
            {formatCompact(total)}
          </p>
          <p className="mt-2 text-[13px] text-muted-foreground tabular-nums">{formatInt(total)} exactly</p>
        </div>
        <dl className="flex gap-8">
          <Live label="Tokens / min" value={formatCompact(data.tokensPerMinuteCurrent)} />
          <Live label="Requests / min" value={formatCompact(data.requestsPerMinuteCurrent)} />
          <Live label="In flight" value={formatInt(data.activeConcurrency)} />
        </dl>
      </div>

      <div
        role="progressbar"
        aria-label="Progress to one billion tokens"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={data.billionTokenProgressPct}
        aria-valuetext={`${formatPercent(data.billionTokenProgressPct)} of ${formatCompact(target)}`}
        className="mt-6 flex h-4 gap-0.5 overflow-hidden rounded-[4px] bg-secondary"
      >
        {prompt > 0 && <div style={{ width: `${(prompt / scale) * 100}%`, background: 'var(--lane-1)' }} />}
        {completion > 0 && (
          <div
            className="rounded-r-[4px]"
            style={{ width: `${(completion / scale) * 100}%`, background: 'var(--lane-2)' }}
          />
        )}
      </div>
      <div className="relative mt-1.5 h-4 text-[11px] text-muted-foreground tabular-nums" aria-hidden>
        {[0.25, 0.5, 0.75, 1].map((f) => {
          const left = ((target * f) / scale) * 100;
          return (
            <span
              key={f}
              className={cn(
                'absolute border-l border-input pl-1 leading-4',
                left > 97 && 'border-r border-l-0 pr-1 pl-0 -translate-x-full'
              )}
              style={{ left: `${left}%` }}
            >
              {formatCompact(target * f)}
            </span>
          );
        })}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-1.5 text-[13px]">
        <span className="font-medium tabular-nums">
          {formatPercent(data.billionTokenProgressPct)} of {formatCompact(target)}
        </span>
        <Split color="var(--lane-1)" label="Prompt" value={prompt} total={total} />
        <Split color="var(--lane-2)" label="Completion" value={completion} total={total} />
        <span className="text-muted-foreground lg:ml-auto">{pace}</span>
      </div>
    </Card>
  );
}

function Live({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col-reverse">
      <dt className="text-xs whitespace-nowrap text-muted-foreground">{label}</dt>
      <dd className="text-2xl font-semibold tracking-tight">{value}</dd>
    </div>
  );
}

function Split({ color, label, value, total }: { color: string; label: string; value: number; total: number }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="size-2.5 rounded-[3px]" style={{ background: color }} />
      <span className="text-muted-foreground">{label}</span>
      <span className="tabular-nums">
        {formatCompact(value)}
        {total > 0 && ` (${Math.round((value / total) * 100)}%)`}
      </span>
    </span>
  );
}

function Vitals({ data, healthy, attention, accountCount }: AccountCounts & { data: AnalyticsOverview }) {
  const requests24h = data.buckets.reduce((sum, b) => sum + b.requests, 0);
  const perRequest = data.totalRequestsAllTime > 0 ? data.totalTokensAllTime / data.totalRequestsAllTime : 0;

  return (
    // The 1px gap over a border-colored background draws the dividers at any column count.
    <Card className="grid gap-px overflow-hidden bg-border sm:grid-cols-2 xl:grid-cols-5">
      <Vital label="Requests routed" value={formatCompact(data.totalRequestsAllTime)}>
        {formatCompact(Math.round(perRequest))} tokens each on average
      </Vital>
      <Vital
        label="Success, last 24 h"
        value={requests24h > 0 ? formatPercent(data.successRate24h) : '–'}
      >
        {requests24h > 0 ? `${plural(requests24h, 'request')}, avg ${formatMs(data.avgLatencyMs24h)}` : 'No requests yet'}
      </Vital>
      <Vital label="Failovers, last 24 h" value={formatCompact(data.failoverCount24h)}>
        Extra attempts after a failure
      </Vital>
      <Vital
        label="Healthy accounts"
        value={accountCount === null ? '–' : formatInt(healthy)}
        href="#/providers?all=1"
      >
        of {plural(accountCount ?? 0, 'cloud account')}
        {attention > 0 && (
          <span className="text-warning">
            , {formatInt(attention)} {attention === 1 ? 'needs' : 'need'} attention
          </span>
        )}
      </Vital>
      <Vital label="Egress IPs & VPNs" value={formatInt(data.activeEgressProfiles)} href="#/egress">
        {plural(data.localAccounts, 'local model slot')}, {plural(data.activeProviders, 'provider')} on
      </Vital>
    </Card>
  );
}

function Vital({
  label,
  value,
  href,
  children,
}: {
  label: string;
  value: string;
  href?: string;
  children: ReactNode;
}) {
  const body = (
    <>
      <p className="text-[13px] text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tracking-tight">{value}</p>
      <p className="mt-1 text-xs text-muted-foreground">{children}</p>
    </>
  );
  const className = 'bg-card px-5 py-4 sm:last:col-span-2 xl:last:col-span-1';
  return href ? (
    <a
      href={href}
      className={cn(className, 'outline-none hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset')}
    >
      {body}
    </a>
  ) : (
    <div className={className}>{body}</div>
  );
}
