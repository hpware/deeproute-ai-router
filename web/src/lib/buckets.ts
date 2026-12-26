import type { UsageBucket } from '@deeproute/shared';

export interface ChartPoint {
  ts: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  requests: number;
  errors: number;
}

export type Range = '24h' | '3d' | '7d' | '30d';

export const RANGES: Record<Range, { label: string; days: number; daily: boolean }> = {
  '24h': { label: '24 hours', days: 1, daily: false },
  '3d': { label: '3 days', days: 3, daily: false },
  '7d': { label: '7 days', days: 7, daily: true },
  '30d': { label: '30 days', days: 30, daily: true },
};

function localDay(ts: number, offsetDays = 0): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offsetDays).getTime();
}

/** How far back to ask the API so that the first bar is a complete hour or local day. */
export function hoursFor(range: Range, now = Date.now()): number {
  const { days, daily } = RANGES[range];
  if (!daily) return days * 24;
  return Math.ceil((now - localDay(now, 1 - days)) / 3_600_000);
}

/** The API skips idle hours. Put them back as zeros so gaps in traffic look like gaps. */
export function toPoints(buckets: UsageBucket[], range: Range, now = Date.now()): ChartPoint[] {
  const { days, daily } = RANGES[range];
  const hour = 3_600_000;
  const slots = daily
    ? Array.from({ length: days }, (_, i) => localDay(now, i + 1 - days))
    : Array.from({ length: days * 24 }, (_, i) => (Math.floor(now / hour) - days * 24 + 1 + i) * hour);
  const points = new Map<number, ChartPoint>(
    slots.map((ts) => [
      ts,
      { ts, promptTokens: 0, completionTokens: 0, totalTokens: 0, requests: 0, errors: 0 },
    ])
  );
  for (const b of buckets) {
    const ts = Date.parse(b.bucketTs);
    const point = points.get(daily ? localDay(ts) : ts);
    if (!point) continue;
    point.promptTokens += b.promptTokens;
    point.completionTokens += b.completionTokens;
    point.totalTokens += b.totalTokens;
    point.requests += b.requests;
    point.errors += b.errors;
  }
  return [...points.values()];
}
