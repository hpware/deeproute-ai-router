import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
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
const PAD = 14;
const MIN_STEP = 18;
const MAX_STEP = 40;

/**
 * Requests run left to right, accounts are rows, and the line shows where each request
 * switches to. Alternating routing reads as a zigzag, failover as a jump.
 *
 * The map never scrolls: dots move closer together as the space shrinks, and once they
 * would touch, it shows only the soonest planned requests or the most recent past ones.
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
  const track = useRef<HTMLDivElement>(null);
  const hasStops = stops.length > 0;
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    const el = track.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasStops]);

  const hasUnserved = stops.some((s) => s.lane === null);
  const rows = lanes.length + (hasUnserved ? 1 : 0);
  const planned = stops.every((s) => s.state === 'planned');

  const room = Math.max(0, width - PAD * 2);
  const fits = width === 0 ? 0 : Math.floor(room / MIN_STEP) + 1;
  const visible = stops.length <= fits ? stops : planned ? stops.slice(0, fits) : stops.slice(stops.length - fits);
  const step = Math.min(MAX_STEP, room / Math.max(1, visible.length - 1));
  const x = (i: number) => PAD + i * step;
  const y = (lane: number | null) => (lane ?? lanes.length) * ROW + ROW / 2;

  const summary = visible
    .map((s) => (s.lane === null ? 'no upstream' : (lanes[s.lane]?.label ?? '?')))
    .join(', then ');

  return (
    <div
      className={cn(
        'grid gap-x-2',
        hasStops ? 'grid-cols-[fit-content(55%)_minmax(0,1fr)]' : 'grid-cols-1',
        className
      )}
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
            <span className="truncate text-[13px]" title={lane.label}>
              {lane.label}
            </span>
            {lane.sub && <span className="shrink-0 text-xs text-muted-foreground">{lane.sub}</span>}
          </li>
        ))}
        {hasUnserved && (
          <li className="flex items-center gap-2 pr-3 text-[13px] text-critical" style={{ height: ROW }}>
            <span className="w-4 shrink-0 text-center">×</span>
            <span className="truncate">No upstream</span>
          </li>
        )}
      </ol>
      {hasStops && (
        <div ref={track} className="min-w-0">
          <svg
            role="img"
            aria-label={`${planned ? 'Upcoming' : 'Past'} requests: ${summary}`}
            height={rows * ROW}
            className="block w-full"
          >
            {Array.from({ length: rows }, (_, i) => (
              <line key={i} x1={0} x2="100%" y1={y(i)} y2={y(i)} stroke="var(--grid)" />
            ))}
            <polyline
              points={visible.map((s, i) => `${x(i)},${y(s.lane)}`).join(' ')}
              fill="none"
              stroke="var(--muted-foreground)"
              strokeOpacity={0.55}
              strokeWidth={2}
              strokeLinejoin="round"
            />
            {visible.map((s, i) => {
              const failed = s.state === 'failed';
              const color = s.lane === null ? 'var(--critical-mark)' : laneColor(s.lane);
              return (
                <g key={i} className={planned ? undefined : 'animate-fade-in'}>
                  {s.title && <title>{s.title}</title>}
                  <circle cx={x(i)} cy={y(s.lane)} r={MIN_STEP / 2} fill="transparent" />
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
      )}
    </div>
  );
}
