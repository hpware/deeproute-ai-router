import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { VirtualApi } from '@deeproute/shared';
import { CheckIcon, ChevronsUpDownIcon, SearchIcon, SendIcon, SquareIcon, ZapIcon } from 'lucide-react';
import { useRouterData } from '@/components/router-data';
import { EmptyState, Field, LoadState, NumberInput, SwitchField } from '@/components/shared';
import { SwitchMap } from '@/components/switch-map';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { ApiError, api, sendChat, type ChatUsage, type ModelsCatalog, type ServedBy } from '@/lib/api';
import { formatInt, formatMs, plural } from '@/lib/format';
import { attachedGroups, laneColor, resolveLanes, usesAccountPool } from '@/lib/routing';
import { cn } from '@/lib/utils';

const BURST = 4;
const MAX_RUNS = 24;
const COMMON_MODELS = [
  'deepseek-r1',
  'deepseek-chat',
  'deepseek-reasoner',
  'deepseek-v3',
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-train',
];

interface Run {
  id: number;
  slug: string;
  model: string;
  state: 'waiting' | 'answering' | 'done' | 'failed' | 'stopped';
  servedBy: ServedBy | null;
  content: string;
  reasoning: string;
  usage: ChatUsage | null;
  firstTokenMs: number | null;
  totalMs: number | null;
  error: string | null;
  /** Accounts the router tried or skipped before giving up. */
  errorDetails: string[];
}

export function Playground({ initialSlug }: { initialSlug: string | null }) {
  const { virtualApis, providers, accounts, subscriptionGroups, overview } = useRouterData();
  const [slug, setSlug] = useState(initialSlug ?? '');
  const [model, setModel] = useState('deepseek-r1');
  const [prompt, setPrompt] = useState('In one sentence, why is the sky blue?');
  const [stream, setStream] = useState(true);
  const [maxTokens, setMaxTokens] = useState(512);
  const [runs, setRuns] = useState<Run[]>([]);
  const [catalog, setCatalog] = useState<ModelsCatalog | null>(null);
  const nextId = useRef(1);
  const controllers = useRef(new Map<number, AbortController>());

  useEffect(() => {
    let active = true;
    api
      .models()
      .then((res) => {
        if (active) setCatalog(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [providers.data]);

  useEffect(() => {
    if (initialSlug) setSlug(initialSlug);
  }, [initialSlug]);

  useEffect(() => {
    const active = controllers.current;
    return () => active.forEach((c) => c.abort());
  }, []);

  if (!virtualApis.data) return <LoadState error={virtualApis.error} what="Virtual APIs" />;
  const route = virtualApis.data.find((v) => v.slug === slug) ?? virtualApis.data[0];
  if (!route) {
    return (
      <EmptyState
        title="Nothing to test yet"
        action={
          <Button asChild>
            <a href="#/virtual-apis">Go to Virtual APIs</a>
          </Button>
        }
      >
        Create a Virtual API first, then send it requests from here.
      </EmptyState>
    );
  }

  const patch = (id: number, change: (run: Run) => Partial<Run>) =>
    setRuns((all) => all.map((r) => (r.id === id ? { ...r, ...change(r) } : r)));

  const start = async (id: number, target: VirtualApi) => {
    const controller = new AbortController();
    controllers.current.set(id, controller);
    const startedAt = performance.now();
    const elapsed = () => performance.now() - startedAt;
    try {
      await sendChat({
        slug: target.slug,
        apiKey: target.requireAuth ? target.apiKey : null,
        model: model.trim(),
        prompt,
        maxTokens,
        stream,
        signal: controller.signal,
        onServedBy: (servedBy) => patch(id, () => ({ servedBy })),
        onText: (piece) =>
          patch(id, (r) => ({
            state: 'answering',
            content: r.content + piece.content,
            reasoning: r.reasoning + piece.reasoning,
            firstTokenMs: r.firstTokenMs ?? (stream ? elapsed() : null),
          })),
        onUsage: (usage) => patch(id, () => ({ usage })),
      });
      patch(id, () => ({ state: 'done', totalMs: elapsed() }));
    } catch (err) {
      if (controller.signal.aborted) {
        patch(id, () => ({ state: 'stopped', totalMs: elapsed() }));
      } else {
        patch(id, () => ({
          state: 'failed',
          totalMs: elapsed(),
          error: err instanceof Error ? err.message : String(err),
          errorDetails: err instanceof ApiError ? err.details : [],
        }));
      }
    } finally {
      controllers.current.delete(id);
      void virtualApis.refresh();
      void accounts.refresh();
    }
  };

  const send = (count: number) => {
    const fresh = Array.from({ length: count }, (): Run => ({
      id: nextId.current++,
      slug: route.slug,
      model: model.trim(),
      state: 'waiting',
      servedBy: null,
      content: '',
      reasoning: '',
      usage: null,
      firstTokenMs: null,
      totalMs: null,
      error: null,
      errorDetails: [],
    }));
    setRuns((all) => [...all, ...fresh].slice(-MAX_RUNS));
    // A short stagger keeps arrival order equal to send order, so the map reads true.
    fresh.forEach((run, i) => setTimeout(() => void start(run.id, route), i * 40));
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    send(1);
  };

  const busy = runs.some((r) => r.state === 'waiting' || r.state === 'answering');

  // Group available models by provider, prioritizing providers attached to this Virtual API
  const modelGroups = useMemo(() => {
    const accountById = new Map((accounts.data ?? []).map((a) => [a.id, a]));
    const routeProviderIds = new Set<string>();
    const lanes = resolveLanes(route.targets, accounts.data ?? [], providers.data ?? []);
    for (const l of lanes) routeProviderIds.add(l.account.providerId);
    for (const gid of route.groupIds ?? []) {
      const grp = subscriptionGroups.data?.find((g) => g.id === gid);
      if (!grp) continue;
      for (const accId of grp.accountIds) {
        const acc = accountById.get(accId);
        if (acc) routeProviderIds.add(acc.providerId);
      }
    }

    const byProvider = catalog?.byProvider ?? [];
    const groups: Array<{ label: string; inRoute: boolean; models: string[] }> = [];
    const seenInProviders = new Set<string>();

    for (const p of byProvider) {
      const list = Array.from(
        new Set([
          ...p.discoveredModels,
          ...(p.defaultModel ? [p.defaultModel] : []),
          ...Object.keys(p.modelMap),
        ])
      ).filter(Boolean);
      if (list.length === 0) continue;
      for (const m of list) seenInProviders.add(m);
      groups.push({
        label: p.providerName,
        inRoute: routeProviderIds.has(p.providerId),
        models: list,
      });
    }

    // Sort: providers in this Virtual API first, then alphabetical
    groups.sort((a, b) => Number(b.inRoute) - Number(a.inRoute) || a.label.localeCompare(b.label));

    const extraCommon = COMMON_MODELS.filter((m) => !seenInProviders.has(m));
    if (extraCommon.length > 0) {
      groups.push({ label: 'Common aliases', inRoute: false, models: extraCommon });
    }
    return groups;
  }, [catalog, route, accounts.data, providers.data, subscriptionGroups.data]);

  // Lanes follow the router's order: group members, then the route's own pool, then whoever
  // else served a request through fallback.
  const shown = runs.filter((r) => r.slug === route.slug);
  const groups = subscriptionGroups.data ?? [];
  const members = attachedGroups(route, groups).flatMap((g) => (g.enabled ? g.accountIds : []));
  const enabledProviders = new Set(providers.data?.filter((p) => p.enabled).map((p) => p.id));
  const labels = [
    ...new Set([
      ...members.flatMap((id) => {
        const account = accounts.data?.find((a) => a.id === id);
        return account?.enabled && enabledProviders.has(account.providerId) ? [account.label] : [];
      }),
      ...(usesAccountPool(route, groups)
        ? resolveLanes(route.targets, accounts.data ?? [], providers.data ?? []).map((l) => l.account.label)
        : []),
      ...shown.flatMap((r) => (r.servedBy ? [r.servedBy.account] : [])),
    ]),
  ];
  const settled = shown.filter((r) => r.servedBy || r.state === 'failed');

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[20rem_minmax(0,1fr)]">
      <Card className="lg:sticky lg:top-5">
        <form onSubmit={submit} className="grid gap-4 p-5">
          <Field label="Virtual API">
            {(id) => (
              <Select value={route.slug} onValueChange={setSlug}>
                <SelectTrigger id={id}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {virtualApis.data!.map((v) => (
                    <SelectItem key={v.id} value={v.slug}>
                      {v.name}
                      {v.enabled ? '' : ' (off)'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
          <Field label="Model">
            {(id) => (
              <ModelSelector
                id={id}
                value={model}
                onChange={setModel}
                groups={modelGroups}
              />
            )}
          </Field>
          <Field label="Prompt">
            {(id) => (
              <Textarea
                id={id}
                required
                rows={4}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit();
                }}
              />
            )}
          </Field>
          <Field label="Max tokens">
            {(id) => (
              <NumberInput id={id} value={maxTokens} placeholder="Provider default" onChange={setMaxTokens} />
            )}
          </Field>
          <SwitchField label="Stream the reply" checked={stream} onChange={setStream} />
          <div className="grid grid-cols-2 gap-2">
            <Button type="submit">
              <SendIcon /> Send
            </Button>
            <Button
              variant="outline"
              onClick={(e) => e.currentTarget.form?.reportValidity() && send(BURST)}
            >
              <ZapIcon /> Burst {BURST}x
            </Button>
          </div>
          {busy && (
            <Button variant="outline" onClick={() => controllers.current.forEach((c) => c.abort())}>
              <SquareIcon /> Stop
            </Button>
          )}
          <p className="text-xs text-pretty text-muted-foreground">
            These are real requests. They use your accounts’ quota.
          </p>
          {overview.data?.globalKillSwitch && (
            <p className="text-xs text-critical">Routing is paused, so requests will get a 503.</p>
          )}
        </form>
      </Card>

      <div className="grid min-w-0 gap-5">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Where requests went</CardTitle>
              <CardDescription>
                Each dot is one request, oldest on the left. Send a burst to watch {route.name} switch accounts.
              </CardDescription>
            </div>
            {shown.length > 0 && !busy && (
              <Button variant="ghost" size="sm" onClick={() => setRuns([])}>
                Clear
              </Button>
            )}
          </CardHeader>
          <CardContent>
            {labels.length > 0 || settled.length > 0 ? (
              <SwitchMap
                lanes={labels.map((label) => ({ key: label, label }))}
                stops={settled.map((r) => ({
                  lane: r.servedBy ? labels.indexOf(r.servedBy.account) : null,
                  state: r.state === 'failed' ? 'failed' : 'done',
                  title: `Request ${r.id}: ${r.servedBy ? `${r.servedBy.account} via ${r.servedBy.egress}` : 'no upstream answered'}`,
                }))}
              />
            ) : (
              <p className="text-[13px] text-warning">This route has no account that can take traffic.</p>
            )}
          </CardContent>
        </Card>

        <ol className="grid gap-4 xl:grid-cols-2">
          {[...shown].reverse().map((run) => (
            <RunCard
              key={run.id}
              run={run}
              color={run.servedBy ? laneColor(labels.indexOf(run.servedBy.account)) : 'var(--input)'}
            />
          ))}
        </ol>
      </div>
    </div>
  );
}

const STATE_BADGE = {
  waiting: { variant: 'outline', text: 'Waiting' },
  answering: { variant: 'secondary', text: 'Answering' },
  done: { variant: 'good', text: 'Done' },
  failed: { variant: 'critical', text: 'Failed' },
  stopped: { variant: 'outline', text: 'Stopped' },
} as const;

/** Some local servers put reasoning inline as <think>…</think> instead of in its own field. */
function splitThinking(run: Run): { reasoning: string; answer: string } {
  const match = /^\s*<think>([\s\S]*?)(?:<\/think>|$)/.exec(run.content);
  if (!match) return { reasoning: run.reasoning, answer: run.content };
  return { reasoning: run.reasoning + match[1], answer: run.content.slice(match[0].length) };
}

function RunCard({ run, color }: { run: Run; color: string }) {
  const { reasoning, answer } = splitThinking(run);
  const badge = STATE_BADGE[run.state];
  const served = run.servedBy;

  return (
    <li className="animate-fade-in min-w-0 overflow-hidden rounded-xl border bg-card">
      <div className="h-[3px]" style={{ background: color }} />
      <div className="flex items-start justify-between gap-3 px-4 pt-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">
            <span className="font-mono text-xs text-muted-foreground">#{run.id}</span>{' '}
            {served?.account ?? (run.state === 'failed' ? 'No upstream answered' : 'Routing…')}
          </p>
          {served && <p className="truncate text-xs text-muted-foreground">{served.provider}</p>}
        </div>
        <div className="flex gap-1.5">
          {served && served.attempts > 1 && (
            <Badge variant="warning">{plural(served.attempts, 'attempt')}</Badge>
          )}
          <Badge variant={badge.variant}>{badge.text}</Badge>
        </div>
      </div>

      {served && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 px-4 pt-2 text-xs">
          <dt className="text-muted-foreground">Egress</dt>
          <dd className="truncate">
            {served.egress}
            {served.egressIp && served.egressIp !== 'direct' && (
              <span className="font-mono text-muted-foreground"> {served.egressIp}</span>
            )}
          </dd>
          <dt className="text-muted-foreground">Model</dt>
          <dd className="truncate font-mono">{served.model}</dd>
        </dl>
      )}

      <div className="grid gap-3 px-4 py-3 text-sm">
        {reasoning && (
          <details open={!answer} className="rounded-md bg-muted/60 px-3 py-2">
            <summary className="cursor-pointer text-xs font-medium text-muted-foreground">Reasoning</summary>
            <p className="mt-2 max-h-48 overflow-y-auto text-[13px] break-words whitespace-pre-wrap text-muted-foreground">
              {reasoning.trim()}
            </p>
          </details>
        )}
        {answer && <p className="max-h-72 overflow-y-auto break-words whitespace-pre-wrap">{answer.trim()}</p>}
        {run.error && <p className="text-[13px] break-words text-critical">{run.error}</p>}
        {run.errorDetails.length > 0 && (
          <ul className="grid gap-0.5 font-mono text-xs break-words text-muted-foreground">
            {run.errorDetails.map((d, i) => (
              <li key={i}>{d}</li>
            ))}
          </ul>
        )}
        {run.state === 'done' && !answer && !reasoning && (
          <p className="text-[13px] text-muted-foreground">The model returned an empty reply.</p>
        )}
      </div>

      <p className="flex flex-wrap gap-x-4 border-t px-4 py-2 text-xs text-muted-foreground tabular-nums">
        {run.firstTokenMs !== null && <span>First token {formatMs(run.firstTokenMs)}</span>}
        <span>Total {formatMs(run.totalMs)}</span>
        {run.usage?.total_tokens !== undefined && <span>{formatInt(run.usage.total_tokens)} tokens</span>}
      </p>
    </li>
  );
}

function ModelSelector({
  id,
  value,
  onChange,
  groups,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  groups: Array<{ label: string; inRoute: boolean; models: string[] }>;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus();
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const q = query.trim().toLowerCase();
  const filteredGroups = useMemo(
    () =>
      groups
        .map((g) => ({
          ...g,
          models: q
            ? g.models.filter(
                (m) => m.toLowerCase().includes(q) || g.label.toLowerCase().includes(q)
              )
            : g.models,
        }))
        .filter((g) => g.models.length > 0),
    [groups, q]
  );

  const exactMatch =
    q.length > 0 &&
    filteredGroups.some((g) => g.models.some((m) => m.toLowerCase() === q));

  const pick = (selected: string) => {
    onChange(selected);
    setQuery('');
    setOpen(false);
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        id={id}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => setOpen((o) => !o)}
        className="flex h-9 w-full items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 text-left font-mono text-[13px] outline-none transition-colors hover:bg-accent/40 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40 dark:bg-background/50"
      >
        <span className={cn('min-w-0 flex-1 truncate', !value && 'text-muted-foreground')}>
          {value || 'Select a model…'}
        </span>
        <ChevronsUpDownIcon className="size-4 shrink-0 text-muted-foreground" />
      </button>

      {open && (
        <div
          role="listbox"
          className="absolute left-0 right-0 z-50 mt-1.5 overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-lg"
        >
          <div className="flex items-center gap-2 border-b px-2.5 py-2">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <Input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  const first = filteredGroups[0]?.models[0];
                  if (first) pick(first);
                  else if (query.trim()) pick(query.trim());
                }
              }}
              placeholder="Search models or type custom ID…"
              className="h-7 border-0 bg-transparent px-0 font-mono text-xs shadow-none focus-visible:ring-0 dark:bg-transparent"
            />
          </div>

          <div className="max-h-72 overflow-y-auto p-1">
            {query.trim() && !exactMatch && (
              <button
                type="button"
                onClick={() => pick(query.trim())}
                className="flex w-full items-center justify-between gap-2 rounded-sm px-2.5 py-1.5 text-left font-mono text-xs hover:bg-accent hover:text-accent-foreground"
              >
                <span className="truncate">Use &ldquo;{query.trim()}&rdquo;</span>
                <span className="shrink-0 font-sans text-[11px] text-muted-foreground">Custom</span>
              </button>
            )}

            {filteredGroups.length === 0 ? (
              <p className="px-3 py-4 text-center text-xs text-muted-foreground">
                No matching models. Press Enter to use &ldquo;{query.trim()}&rdquo;.
              </p>
            ) : (
              filteredGroups.map((group) => (
                <div key={group.label} className="mb-1 last:mb-0">
                  <div className="flex items-center justify-between px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                    <span className="truncate">{group.label}</span>
                    {group.inRoute && (
                      <span className="shrink-0 rounded bg-accent px-1.5 py-0.5 text-[10px] text-accent-foreground">
                        In route
                      </span>
                    )}
                  </div>
                  {group.models.map((m) => {
                    const selected = m === value;
                    return (
                      <button
                        key={`${group.label}-${m}`}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        onClick={() => pick(m)}
                        className={cn(
                          'flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left font-mono text-xs transition-colors hover:bg-accent hover:text-accent-foreground',
                          selected && 'bg-accent/70 font-medium text-accent-foreground'
                        )}
                      >
                        <CheckIcon
                          className={cn('size-3.5 shrink-0', selected ? 'opacity-100' : 'opacity-0')}
                        />
                        <span className="min-w-0 flex-1 truncate">{m}</span>
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
