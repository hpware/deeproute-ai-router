import { useState, type ReactNode } from 'react';
import { ChartColumnIcon, TableIcon } from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  LabelList,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipProps,
} from 'recharts';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import type { ChartPoint } from '@/lib/buckets';
import { formatCompact, formatInt } from '@/lib/format';
import { cn } from '@/lib/utils';

const TICK = { fill: 'var(--muted-foreground)', fontSize: 11 };
const HOUR = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
const DAY = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const FULL = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

interface Series {
  key: 'promptTokens' | 'completionTokens' | 'requests' | 'errors';
  label: string;
  color: string;
}

const TOKEN_SERIES: Series[] = [
  { key: 'promptTokens', label: 'Prompt', color: 'var(--lane-1)' },
  { key: 'completionTokens', label: 'Completion', color: 'var(--lane-2)' },
];
const REQUEST_SERIES: Series[] = [
  { key: 'requests', label: 'Requests', color: 'var(--lane-1)' },
  { key: 'errors', label: 'Failed', color: 'var(--critical-mark)' },
];

function TooltipBox({ title, rows }: { title: string; rows: Array<{ label: string; value: string; color?: string }> }) {
  return (
    <div className="min-w-40 rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg">
      <p className="mb-1.5 text-muted-foreground">{title}</p>
      {rows.map((r) => (
        <p key={r.label} className="flex items-center gap-2 leading-5">
          {r.color && <span className="h-2.5 w-1 rounded-full" style={{ background: r.color }} />}
          <span className="mr-auto">{r.label}</span>
          <span className="font-medium tabular-nums">{r.value}</span>
        </p>
      ))}
    </div>
  );
}

function TimeChartCard({
  title,
  description,
  points,
  series,
  daily,
  children,
}: {
  title: string;
  description: string;
  points: ChartPoint[];
  series: Series[];
  daily: boolean;
  children: ReactNode;
}) {
  const [asTable, setAsTable] = useState(false);
  const empty = points.every((p) => p.requests === 0);
  return (
    <Card>
      <CardHeader>
        <div className="flex-1 basis-56">
          <CardTitle>{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </div>
        <div className="flex items-center gap-3">
          <ul className="flex gap-3 text-xs text-muted-foreground">
            {series.map((s) => (
              <li key={s.key} className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-[3px]" style={{ background: s.color }} /> {s.label}
              </li>
            ))}
          </ul>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={asTable ? `Show ${title} as a chart` : `Show ${title} as a table`}
            onClick={() => setAsTable(!asTable)}
          >
            {asTable ? <ChartColumnIcon /> : <TableIcon />}
          </Button>
        </div>
      </CardHeader>
      <CardContent className={cn(asTable && 'px-0')}>
        {asTable ? (
          <ScrollArea className="h-60">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>{daily ? 'Day' : 'Hour'}</TableHead>
                  {series.map((s) => (
                    <TableHead key={s.key} className="text-right">
                      {s.label}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {[...points].reverse().map((p) => (
                  <TableRow key={p.ts}>
                    <TableCell className="py-1.5">{(daily ? DAY : FULL).format(p.ts)}</TableCell>
                    {series.map((s) => (
                      <TableCell key={s.key} className="py-1.5 text-right tabular-nums">
                        {formatInt(p[s.key])}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </ScrollArea>
        ) : empty ? (
          <p className="flex h-60 items-center justify-center rounded-lg border border-dashed text-[13px] text-muted-foreground">
            No requests in this period.
          </p>
        ) : (
          <div className="h-60">
            <ResponsiveContainer width="100%" height="100%">
              {children as React.ReactElement}
            </ResponsiveContainer>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function timeAxis(points: ChartPoint[], daily: boolean) {
  const multiDay = !daily && points.length > 24;
  return {
    dataKey: 'ts',
    tickFormatter: (ts: number) => (daily || multiDay ? DAY : HOUR).format(ts),
    // Hourly multi-day charts get one tick per local midnight.
    ticks: multiDay ? points.filter((p) => new Date(p.ts).getHours() === 0).map((p) => p.ts) : undefined,
    tick: TICK,
    tickLine: false,
    axisLine: { stroke: 'var(--input)' },
    minTickGap: 24,
  };
}

/** Ticks on 1/2/5 steps, so labels stay exact after compacting (500K, 1M, 1.5M). */
function valueAxis(max: number) {
  const rough = Math.max(1, max / 4);
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].find((m) => m * magnitude >= rough)! * magnitude;
  const ticks = Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => i * step);
  return {
    tick: TICK,
    tickLine: false,
    axisLine: false,
    width: 44,
    ticks,
    domain: [0, ticks[ticks.length - 1]!],
    tickFormatter: formatCompact,
  };
}

function timeTooltip(series: Series[], daily: boolean) {
  return function TimeTooltip({ active, payload }: TooltipProps<number, string>) {
    const point = payload?.[0]?.payload as ChartPoint | undefined;
    if (!active || !point) return null;
    return (
      <TooltipBox
        title={(daily ? DAY : FULL).format(point.ts)}
        rows={[
          ...series.map((s) => ({ label: s.label, color: s.color, value: formatInt(point[s.key]) })),
          ...(series === TOKEN_SERIES ? [{ label: 'Total', value: formatInt(point.totalTokens) }] : []),
        ]}
      />
    );
  };
}

export function TokenChart({ points, daily }: { points: ChartPoint[]; daily: boolean }) {
  return (
    <TimeChartCard
      title="Token volume"
      description={`Prompt and completion tokens per ${daily ? 'day' : 'hour'}.`}
      points={points}
      series={TOKEN_SERIES}
      daily={daily}
    >
      <BarChart data={points} margin={{ top: 4, right: 4, bottom: 0, left: 0 }} barCategoryGap={2}>
        <CartesianGrid vertical={false} stroke="var(--grid)" />
        <XAxis {...timeAxis(points, daily)} />
        <YAxis {...valueAxis(Math.max(...points.map((p) => p.totalTokens)))} />
        <Tooltip cursor={{ fill: 'var(--accent)', opacity: 0.6 }} content={timeTooltip(TOKEN_SERIES, daily)} />
        <Bar
          dataKey="promptTokens"
          stackId="t"
          fill="var(--lane-1)"
          stroke="var(--card)"
          strokeWidth={1}
          maxBarSize={24}
          isAnimationActive={false}
        />
        <Bar
          dataKey="completionTokens"
          stackId="t"
          fill="var(--lane-2)"
          stroke="var(--card)"
          strokeWidth={1}
          maxBarSize={24}
          radius={[4, 4, 0, 0]}
          isAnimationActive={false}
        />
      </BarChart>
    </TimeChartCard>
  );
}

export function RequestChart({ points, daily }: { points: ChartPoint[]; daily: boolean }) {
  return (
    <TimeChartCard
      title="Requests and errors"
      description={`Requests per ${daily ? 'day' : 'hour'}, and how many of them failed.`}
      points={points}
      series={REQUEST_SERIES}
      daily={daily}
    >
      <AreaChart data={points} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
        <CartesianGrid vertical={false} stroke="var(--grid)" />
        <XAxis {...timeAxis(points, daily)} />
        <YAxis {...valueAxis(Math.max(...points.map((p) => p.requests)))} />
        <Tooltip cursor={{ stroke: 'var(--muted-foreground)' }} content={timeTooltip(REQUEST_SERIES, daily)} />
        {REQUEST_SERIES.map((s) => (
          <Area
            key={s.key}
            type="linear"
            dataKey={s.key}
            stroke={s.color}
            strokeWidth={2}
            strokeLinejoin="round"
            fill={s.color}
            fillOpacity={0.1}
            activeDot={{ r: 4, stroke: 'var(--card)', strokeWidth: 2 }}
            isAnimationActive={false}
          />
        ))}
      </AreaChart>
    </TimeChartCard>
  );
}

export interface ShareRow {
  id: string;
  name: string;
  detail: string;
  tokens: number;
  requests: number;
  errors: number;
}

/** Ranked tokens per provider or egress. One hue: length is the message, names carry identity. */
export function ShareChart({
  title,
  description,
  rows,
  empty,
}: {
  title: string;
  description: string;
  rows: ShareRow[];
  empty: string;
}) {
  const total = rows.reduce((sum, r) => sum + r.tokens, 0);
  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </div>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <p className="rounded-lg border border-dashed px-4 py-8 text-center text-[13px] text-muted-foreground">
            {empty}
          </p>
        ) : (
          <div style={{ height: rows.length * 40 }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={rows} layout="vertical" margin={{ top: 0, right: 56, bottom: 0, left: 0 }}>
                <XAxis type="number" hide domain={[0, 'dataMax']} />
                <YAxis
                  type="category"
                  dataKey="name"
                  width={170}
                  tickLine={false}
                  axisLine={{ stroke: 'var(--input)' }}
                  tick={({ y, payload }: { y: number; payload: { value: string } }) => (
                    <text x={0} y={y} dy="0.35em" fontSize={12} fill="var(--foreground)">
                      {payload.value.length > 25 ? `${payload.value.slice(0, 24)}…` : payload.value}
                    </text>
                  )}
                />
                <Tooltip
                  cursor={{ fill: 'var(--accent)', opacity: 0.6 }}
                  content={({ active, payload }: TooltipProps<number, string>) => {
                    const row = payload?.[0]?.payload as ShareRow | undefined;
                    if (!active || !row) return null;
                    return (
                      <TooltipBox
                        title={`${row.name} · ${row.detail}`}
                        rows={[
                          { label: 'Tokens', value: formatInt(row.tokens) },
                          { label: 'Share', value: `${total ? Math.round((row.tokens / total) * 100) : 0}%` },
                          { label: 'Requests', value: formatInt(row.requests) },
                          { label: 'Failed', value: formatInt(row.errors) },
                        ]}
                      />
                    );
                  }}
                />
                <Bar dataKey="tokens" fill="var(--lane-1)" barSize={16} radius={[0, 4, 4, 0]} isAnimationActive={false}>
                  <LabelList
                    dataKey="tokens"
                    position="right"
                    formatter={formatCompact}
                    style={{ fill: 'var(--foreground)', fontSize: 12 }}
                  />
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
