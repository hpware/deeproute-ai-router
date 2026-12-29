import { Fragment, useCallback, useState } from 'react';
import type { RequestLogEntry } from '@deeproute/shared';
import { ChevronDownIcon, ChevronRightIcon, CircleAlertIcon, CircleCheckIcon, SearchIcon, Trash2Icon } from 'lucide-react';
import { useRouterData } from '@/components/router-data';
import { ConfirmButton, EmptyState, LoadState } from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useAction } from '@/hooks/use-action';
import { useResource } from '@/hooks/use-resource';
import { api } from '@/lib/api';
import { formatCompact, formatInt, formatMs, plural } from '@/lib/format';

const PAGE = 200;
const TIME = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

type Outcome = 'all' | 'ok' | 'failed' | 'failover';
type Source = 'all' | 'cloud' | 'local';

function matches(log: RequestLogEntry, term: string, outcome: Outcome, source: Source): boolean {
  if (outcome === 'ok' && log.statusCode >= 400) return false;
  if (outcome === 'failed' && log.statusCode < 400) return false;
  if (outcome === 'failover' && !log.failoverReason) return false;
  if (source === 'local' && !log.isLocal) return false;
  // Requests no upstream answered are neither cloud nor local.
  if (source === 'cloud' && (log.isLocal || !log.providerId)) return false;
  if (!term) return true;
  return [
    log.requestId,
    log.virtualApiSlug,
    log.providerName,
    log.accountLabel,
    log.egressName,
    log.requestedModel,
    log.upstreamModel,
    log.errorMessage,
    log.failoverReason,
    String(log.statusCode),
  ].some((field) => field?.toLowerCase().includes(term));
}

export function RequestLogs({ active }: { active: boolean }) {
  const { overview } = useRouterData();
  const [page, setPage] = useState(0);
  const [live, setLive] = useState(true);
  const [search, setSearch] = useState('');
  const [outcome, setOutcome] = useState<Outcome>('all');
  const [source, setSource] = useState<Source>('all');
  const [open, setOpen] = useState<number | null>(null);
  const [busy, run] = useAction();
  const load = useCallback(() => api.logs(PAGE, page * PAGE), [page]);
  const logs = useResource(active ? load : null, live ? 3000 : 0);

  // Until a new page loads, `logs` still holds the previous one.
  const loaded = logs.stale ? null : logs.data;
  const term = search.trim().toLowerCase();
  const rows = (loaded ?? []).filter((l) => matches(l, term, outcome, source));

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-72">
          <SearchIcon className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
          <Input
            type="search"
            aria-label="Search this page of logs"
            placeholder="Account, model, error, request ID"
            className="pl-9"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <Select value={outcome} onValueChange={(v) => setOutcome(v as Outcome)}>
          <SelectTrigger className="w-40" aria-label="Filter by outcome">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Any outcome</SelectItem>
            <SelectItem value="ok">Succeeded</SelectItem>
            <SelectItem value="failed">Failed</SelectItem>
            <SelectItem value="failover">Had a failover</SelectItem>
          </SelectContent>
        </Select>
        <Select value={source} onValueChange={(v) => setSource(v as Source)}>
          <SelectTrigger className="w-40" aria-label="Filter by source">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Cloud and local</SelectItem>
            <SelectItem value="cloud">Cloud only</SelectItem>
            <SelectItem value="local">Local only</SelectItem>
          </SelectContent>
        </Select>
        <div className="flex items-center gap-2 px-1">
          <Switch id="logs-live" checked={live} onCheckedChange={setLive} />
          <Label htmlFor="logs-live">Auto-refresh</Label>
        </div>
        <ConfirmButton
          variant="outline"
          size="sm"
          className="sm:ml-auto"
          disabled={busy || !loaded || (page === 0 && loaded.length === 0)}
          title="Clear all request logs?"
          description="Every log row is deleted for good. Token totals and charts stay."
          action="Clear logs"
          onConfirm={() =>
            run(async () => {
              await api.clearLogs();
              setPage(0);
              await Promise.all([logs.refresh(), overview.refresh()]);
            }, 'Logs cleared')
          }
        >
          <Trash2Icon /> Clear logs
        </ConfirmButton>
      </div>

      {!loaded ? (
        <LoadState
          error={logs.stale ? null : logs.error}
          what="request logs"
          onRetry={logs.refresh}
          className="h-96"
        />
      ) : rows.length === 0 ? (
        <EmptyState title={loaded.length === 0 ? 'No requests logged' : 'Nothing on this page matches'}>
          {loaded.length === 0
            ? 'Send one from the playground, or point a client at a Virtual API.'
            : `Filters look at the ${plural(loaded.length, 'request')} loaded here. Try an older page or a wider filter.`}
        </EmptyState>
      ) : (
        <Card className="overflow-hidden">
          <Table className="[&_td]:px-2 [&_th]:px-2">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-8">
                  <span className="sr-only">Details</span>
                </TableHead>
                <TableHead>Time</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Route</TableHead>
                <TableHead>Served by</TableHead>
                <TableHead>Model</TableHead>
                <TableHead>Egress</TableHead>
                <TableHead className="text-right">Tokens</TableHead>
                <TableHead className="text-right">Latency</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((log) => (
                <LogRow
                  key={log.id}
                  log={log}
                  open={open === log.id}
                  onToggle={() => setOpen(open === log.id ? null : log.id)}
                />
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      {(page > 0 || loaded?.length === PAGE) && (
        <div className="flex items-center justify-end gap-2 text-[13px] text-muted-foreground">
          <span className="tabular-nums">
            {!loaded
              ? `Page ${formatInt(page + 1)}`
              : loaded.length === 0
                ? 'No older requests'
                : `Requests ${formatInt(page * PAGE + 1)}–${formatInt(page * PAGE + loaded.length)}, newest first`}
          </span>
          <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage(page - 1)}>
            Newer
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!loaded || loaded.length < PAGE}
            onClick={() => setPage(page + 1)}
          >
            Older
          </Button>
        </div>
      )}
    </div>
  );
}

function LogRow({ log, open, onToggle }: { log: RequestLogEntry; open: boolean; onToggle: () => void }) {
  const ok = log.statusCode < 400;
  return (
    <Fragment>
      <TableRow className="cursor-pointer" onClick={onToggle}>
        <TableCell>
          <button
            type="button"
            aria-expanded={open}
            aria-label={`Details for ${log.requestId}`}
            className="rounded-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
          >
            {open ? <ChevronDownIcon className="size-4" /> : <ChevronRightIcon className="size-4 text-muted-foreground" />}
          </button>
        </TableCell>
        <TableCell className="text-[13px] whitespace-nowrap tabular-nums">
          {TIME.format(new Date(log.timestamp))}
        </TableCell>
        <TableCell>
          <div className="flex flex-col items-start gap-1">
            <Badge variant={ok ? 'good' : 'critical'}>
              {ok ? <CircleCheckIcon /> : <CircleAlertIcon />} {log.statusCode}
            </Badge>
            {log.attempts > 1 ? (
              <Badge variant="warning">{log.attempts} attempts</Badge>
            ) : (
              log.failoverReason && <Badge variant="outline">Skipped some</Badge>
            )}
          </div>
        </TableCell>
        <TableCell className="font-mono text-[13px] whitespace-nowrap">{log.virtualApiSlug ?? '–'}</TableCell>
        <TableCell className="max-w-56">
          {log.accountLabel ? (
            <>
              <div className="truncate">{log.accountLabel}</div>
              <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Badge variant="outline">{log.isLocal ? 'Local' : 'Cloud'}</Badge>
                <span className="truncate">{log.providerName}</span>
              </div>
            </>
          ) : (
            <span className="text-muted-foreground">No upstream</span>
          )}
        </TableCell>
        <TableCell className="max-w-52 font-mono text-xs" title={log.upstreamModel ?? log.requestedModel}>
          <div className="truncate">{log.requestedModel}</div>
          {log.upstreamModel && log.upstreamModel !== log.requestedModel && (
            <div className="truncate text-muted-foreground">→ {log.upstreamModel}</div>
          )}
        </TableCell>
        <TableCell className="max-w-40 truncate text-[13px]">{log.egressName ?? '–'}</TableCell>
        <TableCell className="text-right tabular-nums">{formatCompact(log.totalTokens)}</TableCell>
        <TableCell className="text-right whitespace-nowrap tabular-nums">
          {formatMs(log.latencyMs)}
          {log.ttftMs !== null && (
            <div className="text-xs text-muted-foreground">first {formatMs(log.ttftMs)}</div>
          )}
        </TableCell>
      </TableRow>
      {open && (
        <TableRow className="bg-muted/40 hover:bg-muted/40">
          <TableCell colSpan={9} className="pl-12">
            <dl className="grid gap-x-6 gap-y-1 text-[13px] sm:grid-cols-[auto_minmax(0,1fr)]">
              <Detail label="Request ID">
                <span className="font-mono text-xs">{log.requestId}</span>
              </Detail>
              <Detail label="Tokens">
                {formatInt(log.promptTokens)} prompt, {formatInt(log.completionTokens)} completion
              </Detail>
              <Detail label="Mode">{log.stream ? 'Streaming' : 'Single response'}</Detail>
              {log.failoverReason && (
                <Detail label="Tried or skipped first">
                  <span className="font-mono text-xs break-words">{log.failoverReason}</span>
                </Detail>
              )}
              {log.errorMessage && (
                <Detail label="Error">
                  <span className="font-mono text-xs break-words text-critical">{log.errorMessage}</span>
                </Detail>
              )}
            </dl>
          </TableCell>
        </TableRow>
      )}
    </Fragment>
  );
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd>{children}</dd>
    </>
  );
}
