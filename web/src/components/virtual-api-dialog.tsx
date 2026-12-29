import { useMemo, useState, type FormEvent } from 'react';
import { DEFAULT_RATE_LIMITS, type PrivacyMode, type RoutingStrategy, type VirtualApi, type VirtualApiTarget } from '@deeproute/shared';
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from 'lucide-react';
import { LimitsFields } from '@/components/limits-fields';
import { SimpleModelPicker, useRefreshModels } from '@/components/model-picker';
import { uniqueSlug } from '@/components/provider-dialog';
import { RouteMap } from '@/components/route-map';
import { useRouterData } from '@/components/router-data';
import { Field, NumberInput, Section, SwitchField } from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Hint } from '@/components/ui/tooltip';
import { useAction } from '@/hooks/use-action';
import { api, type VirtualApiInput } from '@/lib/api';
import { plural, slugify } from '@/lib/format';
import { upstreamModelIds } from '@/lib/models';
import { GROUP_STRATEGIES, laneColor, STRATEGIES, STRATEGY_ORDER } from '@/lib/routing';
import { cn } from '@/lib/utils';

const NO_MODELS: string[] = [];

const NEW_ROUTE: VirtualApiInput = {
  name: '',
  slug: '',
  description: null,
  strategy: 'alternating',
  alternateEvery: 1,
  targets: [],
  groupIds: [],
  egressRotationIds: [],
  fallbackToLocal: true,
  privacyMode: 'any',
  requireAuth: true,
  maxRetries: 3,
  limits: DEFAULT_RATE_LIMITS,
  enabled: true,
};

export function VirtualApiDialog({ vapi, onClose }: { vapi?: VirtualApi; onClose: () => void }) {
  const { virtualApis } = useRouterData();
  const [form, setForm] = useState<VirtualApiInput>(() =>
    vapi
      ? {
          name: vapi.name,
          slug: vapi.slug,
          description: vapi.description,
          strategy: vapi.strategy,
          alternateEvery: vapi.alternateEvery,
          targets: [...vapi.targets].sort((a, b) => a.order - b.order),
          groupIds: vapi.groupIds ?? [],
          egressRotationIds: vapi.egressRotationIds,
          fallbackToLocal: vapi.fallbackToLocal,
          privacyMode: vapi.privacyMode ?? 'any',
          requireAuth: vapi.requireAuth,
          maxRetries: vapi.maxRetries,
          limits: vapi.limits,
          enabled: vapi.enabled,
        }
      : NEW_ROUTE
  );
  const [slugEdited, setSlugEdited] = useState(Boolean(vapi));
  const [busy, run] = useAction();
  const set = (patch: Partial<VirtualApiInput>) => setForm((f) => ({ ...f, ...patch }));
  // List position is the order, so renumber on every change.
  const setTargets = (targets: VirtualApiTarget[]) =>
    set({ targets: targets.map((t, order) => ({ ...t, order })) });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const input: VirtualApiInput = {
      ...form,
      name: form.name.trim(),
      description: form.description?.trim() || null,
      targets: form.targets.map((t) => ({ ...t, modelOverride: t.modelOverride?.trim() || null })),
    };
    const ok = await run(
      async () => {
        if (vapi) await api.updateVirtualApi(vapi.id, input);
        else await api.createVirtualApi(input);
        await virtualApis.refresh();
      },
      vapi ? 'Virtual API saved' : 'Virtual API created'
    );
    if (ok) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{vapi ? `Edit ${vapi.name}` : 'New Virtual API'}</DialogTitle>
          <DialogDescription>
            Each Virtual API gets its own API key on the shared /v1 endpoint so one key controls its
            account pool, subscription groups, and safety limits.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <DialogBody className="grid gap-6">
            <Section title="Endpoint">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Name">
                  {(id) => (
                    <Input
                      id={id}
                      required
                      maxLength={120}
                      placeholder="DeepSeek pool"
                      value={form.name}
                      onChange={(e) => {
                        const name = e.target.value;
                        set({
                          name,
                          ...(slugEdited ? {} : { slug: name ? uniqueSlug(slugify(name), virtualApis.data ?? []) : '' }),
                        });
                      }}
                    />
                  )}
                </Field>
                <Field
                  label="Internal slug"
                  hint="Identifier for logs & legacy /r/<slug>/v1 alias. Clients select this Virtual API via its API key on /v1."
                >
                  {(id) => (
                    <Input
                      id={id}
                      required
                      maxLength={80}
                      pattern="[A-Za-z0-9\-]+"
                      title="Letters, numbers and hyphens"
                      className="font-mono text-[13px]"
                      value={form.slug}
                      onChange={(e) => {
                        setSlugEdited(true);
                        set({ slug: e.target.value });
                      }}
                    />
                  )}
                </Field>
                <Field label="Description (optional)" className="sm:col-span-2">
                  {(id) => (
                    <Input
                      id={id}
                      value={form.description ?? ''}
                      onChange={(e) => set({ description: e.target.value })}
                    />
                  )}
                </Field>
              </div>
            </Section>

            <Section title="Routing strategy">
              <StrategyPicker
                strategy={form.strategy}
                alternateEvery={form.alternateEvery}
                onStrategy={(strategy) => set({ strategy })}
                onAlternateEvery={(alternateEvery) => set({ alternateEvery })}
              />
            </Section>

            <Section
              title="Subscription groups"
              description="Attach Claude Subs, GPT/Codex Subs, or custom groups. Incoming requests automatically match by model pattern (e.g. claude-* → Claude Subs, gpt-* → GPT Subs)."
            >
              <SubscriptionGroupPicker
                selected={form.groupIds}
                onChange={(groupIds) => set({ groupIds })}
              />
            </Section>

            <Section
              title="Account pool"
              description="Order matters for alternating and round robin: requests go down this list, then start over."
            >
              <TargetEditor targets={form.targets} onChange={setTargets} />
              <div className="rounded-lg border bg-muted/40 p-4">
                <RouteMap route={form} counter={vapi?.requestCounter ?? 0} />
              </div>
            </Section>

            <Section
              title="Egress rotation"
              description="Accounts with no pinned IP or VPN take turns through the ones you pick here."
            >
              <EgressPicker
                selected={form.egressRotationIds}
                onChange={(egressRotationIds) => set({ egressRotationIds })}
              />
            </Section>

            <Section title="Failover, privacy and access">
              <Field
                label="Data privacy lock"
                hint="Control whether this Virtual API may route to providers that store prompts or train models on your data."
              >
                {(id) => (
                  <Select
                    value={form.privacyMode}
                    onValueChange={(v) => set({ privacyMode: v as PrivacyMode })}
                  >
                    <SelectTrigger id={id}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="any">Allow all providers (including -train free tiers)</SelectItem>
                      <SelectItem value="no-training">Block training providers (no trainsOnData)</SelectItem>
                      <SelectItem value="zdr-only">Zero retention / local models only</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </Field>
              <SwitchField
                label="Fall back to local models"
                hint="When every cloud account fails or hits a limit, send the request to a local model instead of returning an error."
                checked={form.fallbackToLocal}
                onChange={(fallbackToLocal) => set({ fallbackToLocal })}
              />
              <SwitchField
                label="Require the API key"
                hint={
                  form.requireAuth ? (
                    'Callers must send this route’s Bearer key.'
                  ) : (
                    <span className="text-warning">
                      Anyone who can reach this machine can use this route and spend its accounts’ quota.
                    </span>
                  )
                }
                checked={form.requireAuth}
                onChange={(requireAuth) => set({ requireAuth })}
              />
              <SwitchField
                label="Route on"
                checked={form.enabled}
                onChange={(enabled) => set({ enabled })}
              />
              <Field
                label="Retries"
                className="max-w-56"
                hint="How many more accounts to try after the first one fails, local fallback included. Up to 20."
              >
                {(id) => (
                  <NumberInput
                    id={id}
                    value={form.maxRetries}
                    max={20}
                    placeholder="0"
                    onChange={(maxRetries) => set({ maxRetries })}
                  />
                )}
              </Field>
            </Section>

            <Section title="Limits" description="Caps for this route as a whole, across all its accounts.">
              <LimitsFields value={form.limits} onChange={(limits) => set({ limits })} />
            </Section>
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {vapi ? 'Save Virtual API' : 'Create Virtual API'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function StrategyPicker({
  strategy,
  alternateEvery,
  onStrategy,
  onAlternateEvery,
}: {
  strategy: RoutingStrategy;
  alternateEvery: number;
  onStrategy: (strategy: RoutingStrategy) => void;
  onAlternateEvery: (every: number) => void;
}) {
  return (
    <fieldset className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
      <legend className="sr-only">Routing strategy</legend>
      {STRATEGY_ORDER.map((key) => {
        const active = key === strategy;
        const alternating = key === 'alternating';
        return (
          <div
            key={key}
            className={cn(
              'rounded-lg border transition-colors has-focus-visible:ring-[3px] has-focus-visible:ring-ring/50',
              alternating && 'sm:col-span-2',
              active ? 'border-foreground/70 bg-accent/60' : 'hover:border-input hover:bg-accent/30'
            )}
          >
            <label className="flex cursor-pointer items-start gap-3 p-3">
              <input
                type="radio"
                name="strategy"
                className="mt-1 accent-(--primary) outline-none"
                checked={active}
                onChange={() => onStrategy(key)}
              />
              <span>
                <span className="text-sm font-medium">
                  {alternating ? 'Alternating (every other request)' : STRATEGIES[key].label}
                </span>
                <span className="mt-0.5 block text-[13px] text-muted-foreground">
                  {STRATEGIES[key].summary}
                </span>
              </span>
            </label>
            {alternating && active && (
              <div className="flex flex-wrap items-center gap-2 px-3 pb-3 pl-9 text-sm">
                <label htmlFor="alternate-every">Switch account after every</label>
                <NumberInput
                  id="alternate-every"
                  className="h-8 w-16 text-center"
                  min={1}
                  max={1000}
                  value={alternateEvery}
                  onChange={onAlternateEvery}
                />
                <span>{alternateEvery === 1 ? 'request' : 'requests'}</span>
              </div>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}

function TargetEditor({
  targets,
  onChange,
}: {
  targets: VirtualApiTarget[];
  onChange: (targets: VirtualApiTarget[]) => void;
}) {
  const { accounts, providers } = useRouterData();
  const refreshModels = useRefreshModels();
  const catalog = useMemo(
    () =>
      new Map(
        providers.data?.map((p) => [p.id, { models: upstreamModelIds(p), defaultModel: p.defaultModel }])
      ),
    [providers.data]
  );
  const byId = new Map(accounts.data?.map((a) => [a.id, a]));
  const chosen = new Set(targets.map((t) => t.accountId));
  const groups = (providers.data ?? [])
    .map((p) => ({
      provider: p,
      accounts: (accounts.data ?? []).filter((a) => a.providerId === p.id && !chosen.has(a.id)),
    }))
    .filter((g) => g.accounts.length > 0);
  const available = groups.flatMap((g) => g.accounts);

  const patch = (index: number, change: Partial<VirtualApiTarget>) =>
    onChange(targets.map((t, i) => (i === index ? { ...t, ...change } : t)));
  const move = (index: number, by: number) => {
    const next = [...targets];
    const [item] = next.splice(index, 1);
    next.splice(index + by, 0, item!);
    onChange(next);
  };
  const add = (ids: string[]) =>
    onChange([
      ...targets,
      ...ids.map((accountId) => ({
        accountId,
        weight: byId.get(accountId)?.weight ?? 1,
        order: 0,
        modelOverride: null,
        fallbackOnly: false,
      })),
    ]);

  return (
    <div className="grid grid-cols-1 gap-2">
      {targets.length > 0 && (
        <ol className="grid grid-cols-1 gap-2">
          {targets.map((t, i) => {
            const account = byId.get(t.accountId);
            const name = account?.label ?? 'Deleted account';
            const offered = account && catalog.get(account.providerId);
            return (
              <li key={t.accountId} className="grid grid-cols-1 gap-3 rounded-lg border p-3">
                <div className="flex items-center gap-2">
                  <span
                    className="w-5 shrink-0 border-b-2 text-center font-mono text-xs leading-5"
                    style={{ borderColor: laneColor(i) }}
                  >
                    {i + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <span className={cn('text-sm font-medium', !account && 'text-critical')}>{name}</span>
                    <span className="ml-2 text-xs text-muted-foreground">{account?.providerName}</span>
                  </div>
                  {account?.isLocal && <Badge variant="outline">Local</Badge>}
                  {account && !account.enabled && <Badge variant="outline">Off</Badge>}
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    disabled={i === 0}
                    aria-label={`Move ${name} up`}
                    onClick={() => move(i, -1)}
                  >
                    <ArrowUpIcon />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    disabled={i === targets.length - 1}
                    aria-label={`Move ${name} down`}
                    onClick={() => move(i, 1)}
                  >
                    <ArrowDownIcon />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove ${name} from the pool`}
                    onClick={() => onChange(targets.filter((_, j) => j !== i))}
                  >
                    <Trash2Icon />
                  </Button>
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pl-7 text-[13px]">
                  <label className="flex items-center gap-2">
                    Weight
                    <NumberInput
                      className="h-8 w-16"
                      min={1}
                      max={1000}
                      value={t.weight}
                      onChange={(weight) => patch(i, { weight })}
                    />
                  </label>
                  <div className="flex min-w-56 flex-1 items-center gap-2">
                    Model
                    <SimpleModelPicker
                      aria-label={`Model for ${name}`}
                      className="h-8 px-2 text-xs"
                      placeholder="As requested"
                      clearLabel="As requested"
                      value={t.modelOverride ?? ''}
                      onChange={(model) => patch(i, { modelOverride: model || null })}
                      models={offered?.models ?? NO_MODELS}
                      defaultModel={offered?.defaultModel}
                      onRefresh={account && (() => refreshModels(account.providerId))}
                    />
                  </div>
                  <Hint content="Skip in normal rotation. Use only when the others fail.">
                    <label className="flex items-center gap-2">
                      <Checkbox
                        checked={Boolean(t.fallbackOnly)}
                        onCheckedChange={(v) => patch(i, { fallbackOnly: v === true })}
                      />
                      Fallback only
                    </label>
                  </Hint>
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {available.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          <Select value="" onValueChange={(id) => add([id])}>
            <SelectTrigger className="w-full sm:w-64" aria-label="Add an account to the pool">
              <SelectValue placeholder="Add an account…" />
            </SelectTrigger>
            <SelectContent>
              {groups.map((g) => (
                <SelectGroup key={g.provider.id}>
                  <SelectLabel>{g.provider.name}</SelectLabel>
                  {g.accounts.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              ))}
            </SelectContent>
          </Select>
          {available.length > 1 && (
            <Button variant="outline" onClick={() => add(available.map((a) => a.id))}>
              <PlusIcon /> Add all {available.length}
            </Button>
          )}
        </div>
      ) : (
        targets.length === 0 && (
          <p className="text-[13px] text-muted-foreground">
            There are no accounts yet. Add one under Subscriptions or API providers first.
          </p>
        )
      )}
    </div>
  );
}

function SubscriptionGroupPicker({
  selected,
  onChange,
}: {
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const { subscriptionGroups } = useRouterData();
  const list = subscriptionGroups.data ?? [];

  if (list.length === 0) {
    return (
      <p className="text-[13px] text-muted-foreground">
        No subscription groups created yet. Add Claude Subs or GPT/Codex Subs under{' '}
        <a href="#/subscriptions?tab=groups" className="underline underline-offset-2">
          Subscriptions
        </a>
        .
      </p>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {list.map((g) => {
        const checked = selected.includes(g.id);
        return (
          <label
            key={g.id}
            className="flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 hover:bg-accent/30"
          >
            <Checkbox
              className="mt-0.5"
              checked={checked}
              onCheckedChange={(v) =>
                onChange(v === true ? [...selected, g.id] : selected.filter((id) => id !== g.id))
              }
            />
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium">
                <span className="truncate">{g.name}</span>
                <Badge variant="outline">{GROUP_STRATEGIES[g.strategy].label}</Badge>
              </span>
              <span className="mt-0.5 block truncate font-mono text-xs text-muted-foreground">
                {plural(g.accountIds.length, 'account')} · {g.modelPatterns.join(', ') || '*'}
              </span>
            </span>
            {!g.enabled && <Badge variant="outline">Off</Badge>}
          </label>
        );
      })}
    </div>
  );
}

function EgressPicker({
  selected,
  onChange,
}: {
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const { egress } = useRouterData();
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {egress.data?.map((e) => {
        const position = selected.indexOf(e.id);
        return (
          <label
            key={e.id}
            className="flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 hover:bg-accent/30"
          >
            <Checkbox
              checked={position >= 0}
              onCheckedChange={(v) =>
                onChange(v === true ? [...selected, e.id] : selected.filter((id) => id !== e.id))
              }
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium">{e.name}</span>
              <span className="block font-mono text-xs text-muted-foreground">
                {e.lastObservedIp ?? 'IP not probed yet'}
              </span>
            </span>
            {!e.enabled && <Badge variant="outline">Off, skipped</Badge>}
            {position >= 0 && selected.length > 1 && (
              <span className="font-mono text-xs text-muted-foreground">{position + 1}</span>
            )}
          </label>
        );
      })}
    </div>
  );
}
