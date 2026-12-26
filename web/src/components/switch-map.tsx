import type { ReactNode } from 'react';
import { laneColor } from '@/lib/routing';
import { cn } from '@/lib/utils';

export interface SwitchLane {
  key: string;
  label: string;
  sub?: ReactNode;
}

export interface SwitchStop {
  /** Lane index, or null when no upstream answered. */
  lane: number | null;
  state?: 'planned' | 'done' | 'failed';
  title?: string;
}

const ROW = 26;
const STEP = 26;
const PAD = 14;

/**
 * Requests run left to right, accounts are rows, and the line shows where each request
 * switches to. Alternating routing reads as a zigzag, failover as a jump.
 */
export function SwitchMap({
  lanes,
  stops,
  className,
}: {
  lanes: SwitchLane[];
  stops: SwitchStop[];
  className?: string;
}) {
  const hasUnserved = stops.some((s) => s.lane === null);
  const rows = lanes.length + (hasUnserved ? 1 : 0);
  const width = PAD * 2 + Math.max(0, stops.length - 1) * STEP;
  const height = rows * ROW;
  const x = (i: number) => PAD + i * STEP;
  const y = (lane: number | null) => (lane ?? lanes.length) * ROW + ROW / 2;
  const planned = stops.every((s) => s.state === 'planned');

  const summary = stops
    .map((s) => (s.lane === null ? 'no upstream' : (lanes[s.lane]?.label ?? '?')))
    .join(', then ');

  return (
    <div
      className={cn('grid grid-cols-[fit-content(55%)_minmax(0,1fr)] gap-x-2', className)}
    >
      <ol className="min-w-0">
        {lanes.map((lane, i) => (
          <li key={lane.key} className="flex items-center gap-2 pr-3" style={{ height: ROW }}>
            <span
              className="w-4 shrink-0 border-b-2 text-center font-mono text-xs leading-4"
              style={{ borderColor: laneColor(i) }}
            >
              {i + 1}
            </span>
            <span className="truncate text-[13px]">{lane.label}</span>
            {lane.sub && <span className="shrink-0 text-xs text-muted-foreground">{lane.sub}</span>}
          </li>
        ))}
        {hasUnserved && (
          <li className="flex items-center gap-2 pr-3 text-[13px] text-critical" style={{ height: ROW }}>
            <span className="w-4 text-center">×</span> No upstream
          </li>
        )}
      </ol>
      <div className="overflow-x-auto">
        <svg
          role="img"
          aria-label={`${planned ? 'Upcoming' : 'Past'} requests: ${summary || 'none'}`}
          width={width}
          height={height}
          className="block"
        >
          {Array.from({ length: rows }, (_, i) => (
            <line key={i} x1={0} x2={width} y1={y(i)} y2={y(i)} stroke="var(--grid)" />
          ))}
          <polyline
            points={stops.map((s, i) => `${x(i)},${y(s.lane)}`).join(' ')}
            fill="none"
            stroke="var(--muted-foreground)"
            strokeOpacity={0.55}
            strokeWidth={2}
            strokeLinejoin="round"
          />
          {stops.map((s, i) => {
            const failed = s.state === 'failed';
            const color = s.lane === null ? 'var(--critical-mark)' : laneColor(s.lane);
            return (
              <g key={i} className="animate-fade-in">
                {s.title && <title>{s.title}</title>}
                <circle cx={x(i)} cy={y(s.lane)} r={13} fill="transparent" />
                <circle cx={x(i)} cy={y(s.lane)} r={7} fill="var(--card)" />
                <circle
                  cx={x(i)}
                  cy={y(s.lane)}
                  r={failed ? 4 : 5}
                  fill={failed ? 'var(--card)' : color}
                  stroke={failed ? 'var(--critical-mark)' : 'none'}
                  strokeWidth={2}
                />
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
