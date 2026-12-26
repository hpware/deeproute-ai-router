import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { VirtualApi } from '@deeproute/shared';
import { SendIcon, SquareIcon, ZapIcon } from 'lucide-react';
import { useRouterData } from '@/components/router-data';
import { EmptyState, Field, LoadState, NumberInput, SwitchField } from '@/components/shared';
import { SwitchMap } from '@/components/switch-map';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { ApiError, api, sendChat, type ChatUsage, type ServedBy } from '@/lib/api';
import { formatInt, formatMs, plural } from '@/lib/format';
import { laneColor, resolveLanes } from '@/lib/routing';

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
  const { virtualApis, providers, accounts, overview } = useRouterData();
  const [slug, setSlug] = useState(initialSlug ?? '');
  const [model, setModel] = useState('deepseek-r1');
  const [prompt, setPrompt] = useState('In one sentence, why is the sky blue?');
  const [stream, setStream] = useState(true);
  const [maxTokens, setMaxTokens] = useState(512);
  const [runs, setRuns] = useState<Run[]>([]);
  const [apiModels, setApiModels] = useState<string[]>([]);
  const nextId = useRef(1);
  const controllers = useRef(new Map<number, AbortController>());

  useEffect(() => {
    let active = true;
    api
      .models()
      .then((res) => {
        if (active) setApiModels(res.models);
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
  const models = [
    ...new Set([
      ...COMMON_MODELS,
      ...apiModels,
      ...(providers.data ?? []).flatMap((p) => [...Object.keys(p.modelMap), ...p.discoveredModels]),
    ]),
  ];

  // Lanes follow the route's own order; accounts that joined through fallback go after them.
  const shown = runs.filter((r) => r.slug === route.slug);
  const labels = [
    ...new Set([
      ...resolveLanes(route.targets, accounts.data ?? [], providers.data ?? []).map((l) => l.account.label),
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
              <>
                <Input
                  id={id}
                  required
                  list="playground-models"
                  className="font-mono text-[13px]"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                />
                <datalist id="playground-models">
                  {models.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </>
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
