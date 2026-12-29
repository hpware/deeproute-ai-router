import { useDeferredValue, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  DEFAULT_OFF_PEAK_SCHEDULE,
  DEFAULT_PROVIDER_DATA_POLICY,
  DEFAULT_RATE_LIMITS,
  type OffPeakMode,
  type OffPeakSchedule,
  type Provider,
  type ProviderCategory,
  type ProviderDataPolicy,
  type ProviderPresetDefinition,
  type ProviderTierPreset,
  type RateLimitConfig,
} from '@deeproute/shared';
import { ClockIcon, PlusIcon, RefreshCwIcon, SearchIcon, Trash2Icon } from 'lucide-react';
import { LimitsFields } from '@/components/limits-fields';
import { MODEL_WINDOW, ModelId, SimpleModelPicker } from '@/components/model-picker';
import { useRouterData } from '@/components/router-data';
import { TierPicker } from '@/components/tier-picker';
import {
  Field,
  fromPairs,
  NumberInput,
  PairEditor,
  Section,
  SwitchField,
  toPairs,
  UpstreamError,
} from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useAction } from '@/hooks/use-action';
import { useActiveTier } from '@/hooks/use-active-tier';
import { api, type ProviderInput } from '@/lib/api';
import { formatInt, humanizeUpstreamError, slugify } from '@/lib/format';
import { rankModelItems, toPickerModels } from '@/lib/models';
import { tierLimits } from '@/lib/tiers';

export const CATEGORY_LABELS: Record<ProviderCategory, string> = {
  'deepseek-free': 'Free tier',
  'cloud-api': 'Cloud API',
  local: 'Local',
};

const ALIAS_VALUE_LABEL = 'Provider model ID';

/** Edits a provider, or creates one from a preset. */
export function ProviderDialog({
  source,
  onClose,
  onCreated,
}: {
  source: { provider: Provider } | { preset: ProviderPresetDefinition };
  onClose: () => void;
  onCreated?: (provider: Provider) => void;
}) {
  const { providers, presets } = useRouterData();
  const existing = 'provider' in source ? source.provider : null;
  const initial = 'provider' in source ? source.provider : source.preset;
  const preset =
    'preset' in source ? source.preset : presets.data?.find((p) => p.preset === source.provider.preset);
  const tierPresets = preset?.tierPresets ?? [];

  const [form, setForm] = useState<ProviderInput>(() =>
    'preset' in source
      ? providerFromPreset(source.preset, providers.data ?? [])
      : {
          name: source.provider.name,
          slug: source.provider.slug,
          category: source.provider.category,
          preset: source.provider.preset,
          baseUrl: source.provider.baseUrl,
          defaultModel: source.provider.defaultModel,
          modelMap: source.provider.modelMap,
          defaultHeaders: source.provider.defaultHeaders,
          supportsStreaming: source.provider.supportsStreaming,
          isLocal: source.provider.isLocal,
          enabled: source.provider.enabled,
          limits: { ...DEFAULT_RATE_LIMITS, ...source.provider.limits },
          dataPolicy: { ...DEFAULT_PROVIDER_DATA_POLICY, ...source.provider.dataPolicy },
          offPeak: { ...DEFAULT_OFF_PEAK_SCHEDULE, ...source.provider.offPeak },
        }
  );
  const [modelPairs, setModelPairs] = useState(() => toPairs(initial.modelMap));
  const [headerPairs, setHeaderPairs] = useState(() => toPairs(initial.defaultHeaders));
  const [liveModels, setLiveModels] = useState<string[]>(() => existing?.discoveredModels ?? []);
  const [modelsFetched, setModelsFetched] = useState(false);
  const [aliasNote, setAliasNote] = useState<string | null>(null);
  const modelsRef = useRef<HTMLDivElement>(null);
  const [modelSearch, setModelSearch] = useState('');
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probing, runProbe] = useAction();
  const [busy, run] = useAction();

  /** Lists what the form's endpoint offers. Nothing is stored until Save. */
  const probeModels = async (): Promise<string | null> => {
    const res = await api.probeModelsUrl({
      baseUrl: form.baseUrl,
      providerId: existing?.id,
      preset: form.preset,
      category: form.category,
      headers: fromPairs(headerPairs),
    });
    if (!res.reachable) return res.error || 'Could not fetch models from endpoint';
    setLiveModels(res.models);
    setModelsFetched(true);
    setProbeError(null);
    return null;
  };

  const fetchLiveModels = () =>
    void runProbe(async () => {
      setProbeError(null);
      const error = await probeModels();
      if (!error) return;
      setProbeError(error);
      throw new Error(error);
    }, 'Fetched live models');

  /** Points at the row an alias click made or found, so it is never silently overwritten. */
  const focusAlias = (index: number) =>
    requestAnimationFrame(() => {
      const input = modelsRef.current?.querySelector<HTMLInputElement>(
        `[aria-label="${ALIAS_VALUE_LABEL} ${index + 1}"]`
      );
      input?.focus();
      input?.scrollIntoView({ block: 'nearest' });
    });

  const addAlias = (model: string) => {
    const key = model.split('/').pop() ?? model;
    let index = modelPairs.findIndex((p) => p.value.trim() === model);
    setAliasNote(null);
    if (index === -1) index = modelPairs.findIndex((p) => p.key.trim() === key);
    if (index === -1) {
      index = modelPairs.length;
      setModelPairs([...modelPairs, { key, value: model }]);
    } else if (!modelPairs[index]!.value.trim()) {
      setModelPairs(modelPairs.map((p, i) => (i === index ? { ...p, value: model } : p)));
    } else if (modelPairs[index]!.value.trim() !== model) {
      setAliasNote(
        `“${key}” already points to ${modelPairs[index]!.value}. Change that row, or rename it and add this alias again.`
      );
    }
    focusAlias(index);
  };

  const cannotProbe = !form.baseUrl || (!existing && form.baseUrl.includes('{accountId}'));

  const limits: RateLimitConfig = form.limits ?? DEFAULT_RATE_LIMITS;
  const dataPolicy: ProviderDataPolicy = form.dataPolicy ?? DEFAULT_PROVIDER_DATA_POLICY;
  const offPeak: OffPeakSchedule = form.offPeak ?? DEFAULT_OFF_PEAK_SCHEDULE;

  const set = (patch: Partial<ProviderInput>) => setForm((f) => ({ ...f, ...patch }));
  const setPolicy = (patch: Partial<ProviderDataPolicy>) =>
    set({ dataPolicy: { ...dataPolicy, ...patch } });
  const setOffPeak = (patch: Partial<OffPeakSchedule>) =>
    set({ offPeak: { ...offPeak, ...patch } });

  const [activeTier, setActiveTier] = useActiveTier(tierPresets, limits, form.category);
  const limitsRef = useRef<HTMLDivElement>(null);

  /**
   * A setting any tier overrides falls back to the preset's own value on tiers that don't,
   * so a paid tier's zero retention never sticks to the free one.
   */
  const applyTier = (tier: ProviderTierPreset | null) => {
    setActiveTier(tier);
    if (!tier || !preset) return;
    const overridden = (key: 'category' | 'dataPolicy' | 'offPeak') => tierPresets.some((t) => t[key]);
    const category = overridden('category') ? (tier.category ?? preset.category) : form.category;
    if (category !== form.category && modelsFetched) {
      // Free tiers list fewer models, so what was fetched no longer fits.
      setLiveModels(existing?.discoveredModels ?? []);
      setModelsFetched(false);
    }
    set({
      limits: tierLimits(tier),
      category,
      ...(overridden('dataPolicy') && {
        dataPolicy: { ...DEFAULT_PROVIDER_DATA_POLICY, ...(tier.dataPolicy ?? preset.dataPolicy) },
      }),
      ...(overridden('offPeak') && {
        offPeak: { ...DEFAULT_OFF_PEAK_SCHEDULE, ...(tier.offPeak ?? preset.offPeak) },
      }),
    });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const input: ProviderInput = {
      ...form,
      defaultModel: form.defaultModel.trim(),
      modelMap: fromPairs(modelPairs),
      ...(modelsFetched ? { discoveredModels: liveModels } : {}),
      defaultHeaders: fromPairs(headerPairs),
      limits,
      dataPolicy: { ...dataPolicy, notes: dataPolicy.notes?.trim() || null },
      offPeak,
    };
    let created: Provider | null = null;
    const ok = await run(
      async () => {
        if (existing) await api.updateProvider(existing.id, input);
        else created = await api.createProvider(input);
        await providers.refresh();
      },
      existing ? 'Provider saved' : 'Provider added'
    );
    if (!ok) return;
    onClose();
    if (created) onCreated?.(created);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{existing ? `Edit ${existing.name}` : `Add ${initial.name}`}</DialogTitle>
          <DialogDescription>
            {'preset' in source
              ? source.preset.notes
              : 'Changes apply to every account under this provider.'}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <DialogBody className="grid gap-6">
            {!existing && tierPresets.length > 1 && (
              <Section
                title="Which plan are you on?"
                description="Sets the limits, type and privacy below. You can change any of them after."
              >
                <TierPicker
                  compact
                  tiers={tierPresets}
                  active={activeTier}
                  onSelect={(tier) => {
                    applyTier(tier);
                    if (!tier) limitsRef.current?.querySelector('input')?.focus();
                  }}
                />
              </Section>
            )}

            <Section title="Endpoint">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Name">
                  {(id) => (
                    <Input
                      id={id}
                      required
                      maxLength={120}
                      value={form.name}
                      onChange={(e) => set({ name: e.target.value })}
                    />
                  )}
                </Field>
                <Field label="Slug" hint="Letters, numbers and hyphens. Must be unique.">
                  {(id) => (
                    <Input
                      id={id}
                      required
                      maxLength={80}
                      pattern="[A-Za-z0-9\-]+"
                      className="font-mono text-[13px]"
                      value={form.slug}
                      onChange={(e) => set({ slug: e.target.value })}
                    />
                  )}
                </Field>
                <Field
                  label="Base URL"
                  className="sm:col-span-2"
                  hint="The OpenAI-compatible root (usually ending in /v1). Use {accountId} for per-account paths like Cloudflare Workers AI."
                >
                  {(id) => (
                    <Input
                      id={id}
                      type="text"
                      required
                      placeholder="https://api.example.com/v1"
                      className="font-mono text-[13px]"
                      value={form.baseUrl}
                      onChange={(e) => set({ baseUrl: e.target.value.trim() })}
                    />
                  )}
                </Field>
                {!form.isLocal && (
                  <Field label="Type">
                    {(id) => (
                      <Select
                        value={form.category}
                        onValueChange={(v) => set({ category: v as ProviderCategory })}
                      >
                        <SelectTrigger id={id}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="deepseek-free">{CATEGORY_LABELS['deepseek-free']}</SelectItem>
                          <SelectItem value="cloud-api">{CATEGORY_LABELS['cloud-api']}</SelectItem>
                        </SelectContent>
                      </Select>
                    )}
                  </Field>
                )}
              </div>
            </Section>

            <Section
              title="Models"
              description="Leave Default model blank to pass requested model IDs through as-is, or fetch live models from this provider to set a default or alias."
            >
              <div className="flex flex-wrap items-end gap-2">
                <Field label="Default model (optional)" className="min-w-0 flex-1">
                  {(id) => (
                    <SimpleModelPicker
                      id={id}
                      placeholder="Pass through requested model"
                      clearLabel="Pass through requested model"
                      value={form.defaultModel}
                      onChange={(defaultModel) => set({ defaultModel })}
                      models={liveModels}
                      onRefresh={
                        cannotProbe
                          ? undefined
                          : async () => {
                              const error = await probeModels();
                              return error ? [error] : [];
                            }
                      }
                    />
                  )}
                </Field>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={probing || cannotProbe}
                  onClick={fetchLiveModels}
                >
                  <RefreshCwIcon className={probing ? 'animate-spin' : ''} /> Fetch live models
                </Button>
              </div>
              {!existing && form.baseUrl.includes('{accountId}') && (
                <p className="text-xs text-muted-foreground">
                  Save this provider and add an account with its Account ID first, then click Sync on its card.
                </p>
              )}

              {probeError && (
                <div className="text-xs text-critical">
                  <UpstreamError {...humanizeUpstreamError(probeError)} />
                </div>
              )}

              {liveModels.length > 0 && (
                <div className="grid gap-2 rounded-lg border bg-muted/30 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      {liveModels.length} live models from provider
                    </span>
                    <div className="relative w-48">
                      <SearchIcon className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
                      <Input
                        type="search"
                        aria-label="Filter live models"
                        placeholder="Filter (e.g. deepseek)"
                        className="h-7 pl-8 text-xs"
                        value={modelSearch}
                        onChange={(e) => setModelSearch(e.target.value)}
                        // Enter would otherwise save the whole form.
                        onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
                      />
                    </div>
                  </div>
                  <LiveModelList
                    models={liveModels}
                    query={modelSearch}
                    defaultModel={form.defaultModel}
                    aliased={new Set(modelPairs.map((p) => p.value.trim()))}
                    onSetDefault={(defaultModel) => set({ defaultModel })}
                    onAlias={addAlias}
                  />
                </div>
              )}

              {aliasNote && (
                <p role="status" className="text-xs text-warning">
                  {aliasNote}
                </p>
              )}
              <div ref={modelsRef}>
                <PairEditor
                  pairs={modelPairs}
                  onChange={(pairs) => {
                    setAliasNote(null);
                    setModelPairs(pairs);
                  }}
                  keyLabel="Requested model"
                  valueLabel={ALIAS_VALUE_LABEL}
                  addLabel="Add model alias"
                />
              </div>
              {modelPairs.length > 0 && (
                <div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs text-muted-foreground"
                    onClick={() => {
                      setAliasNote(null);
                      setModelPairs([]);
                    }}
                  >
                    <Trash2Icon className="size-3.5" /> Clear all aliases
                  </Button>
                </div>
              )}
            </Section>

            <Section
              title="Data privacy & training"
              description="Track whether this provider logs prompts or trains models on your data. Virtual APIs can automatically block training or data-storing providers."
            >
              <SwitchField
                label="Trains on your data"
                hint="Enable for free or training-opted-in models (e.g. deepseek-v4.1-flash-train). Blocked on No-Training and ZDR routes."
                checked={dataPolicy.trainsOnData}
                onChange={(trainsOnData) =>
                  setPolicy({
                    trainsOnData,
                    ...(trainsOnData ? { storesData: true, zeroDataRetention: false } : {}),
                  })
                }
              />
              <SwitchField
                label="Stores prompts & outputs"
                hint="Enable if this provider logs or retains request/response content."
                checked={dataPolicy.storesData}
                onChange={(storesData) =>
                  setPolicy({
                    storesData,
                    ...(storesData ? { zeroDataRetention: false } : { trainsOnData: false }),
                  })
                }
              />
              <SwitchField
                label="Zero Data Retention (ZDR)"
                hint="Provider guarantees zero retention (always true for local models)."
                checked={dataPolicy.zeroDataRetention}
                onChange={(zeroDataRetention) =>
                  setPolicy({
                    zeroDataRetention,
                    ...(zeroDataRetention ? { storesData: false, trainsOnData: false } : {}),
                  })
                }
              />
              <Field label="Privacy notes (optional)">
                {(id) => (
                  <Input
                    id={id}
                    placeholder="e.g. Free tier trains on prompts; paid tier is ZDR"
                    value={dataPolicy.notes ?? ''}
                    onChange={(e) => setPolicy({ notes: e.target.value })}
                  />
                )}
              </Field>
            </Section>

            <Section
              title="Provider rate & token locks"
              description="Hard caps across every account on this provider (e.g. 30 RPM or 200k tokens/day). When locked, requests fail over to the next provider."
            >
              <div ref={limitsRef}>
                <LimitsFields
                  value={limits}
                  onChange={(next) => set({ limits: next })}
                  tierPresets={tierPresets}
                  activeTier={activeTier}
                  onSelectTier={applyTier}
                />
              </div>
            </Section>

            <Section
              title="Off-peak hours (UTC)"
              description="Restrict or prioritize this provider during a UTC time window (wraps across midnight cleanly, like DeepSeek's 16:30–00:30 UTC off-peak)."
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <SwitchField
                  label="Enable off-peak schedule"
                  checked={offPeak.enabled}
                  onChange={(enabled) => setOffPeak({ enabled })}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() =>
                    setOffPeak({
                      enabled: true,
                      startUtc: '16:30',
                      endUtc: '00:30',
                      mode: 'off-peak-only',
                    })
                  }
                >
                  <ClockIcon className="size-3.5" /> DeepSeek Off-Peak (16:30–00:30 UTC)
                </Button>
              </div>
              {offPeak.enabled && (
                <div className="grid gap-4 sm:grid-cols-4">
                  <Field label="Start (UTC)" hint="24h HH:MM">
                    {(id) => (
                      <Input
                        id={id}
                        required
                        pattern="\d{1,2}:\d{2}"
                        placeholder="16:30"
                        className="font-mono text-[13px]"
                        value={offPeak.startUtc}
                        onChange={(e) => setOffPeak({ startUtc: e.target.value })}
                      />
                    )}
                  </Field>
                  <Field label="End (UTC)" hint="24h HH:MM">
                    {(id) => (
                      <Input
                        id={id}
                        required
                        pattern="\d{1,2}:\d{2}"
                        placeholder="00:30"
                        className="font-mono text-[13px]"
                        value={offPeak.endUtc}
                        onChange={(e) => setOffPeak({ endUtc: e.target.value })}
                      />
                    )}
                  </Field>
                  <Field label="Window behavior" className="sm:col-span-2">
                    {(id) => (
                      <Select
                        value={offPeak.mode}
                        onValueChange={(v) => setOffPeak({ mode: v as OffPeakMode })}
                      >
                        <SelectTrigger id={id}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="off-peak-only">Off-peak only (lock outside window)</SelectItem>
                          <SelectItem value="prefer-off-peak">Prefer during off-peak (boost priority)</SelectItem>
                          <SelectItem value="always">Ignore schedule</SelectItem>
                        </SelectContent>
                      </Select>
                    )}
                  </Field>
                  <Field
                    label="Off-peak limit multiplier"
                    className="sm:col-span-2"
                    hint="Multiply RPM/TPM/TPD locks during off-peak (1 = unchanged, 2 = double)."
                  >
                    {(id) => (
                      <NumberInput
                        id={id}
                        value={offPeak.offPeakLimitMultiplier}
                        max={20}
                        placeholder="1"
                        onChange={(n) => setOffPeak({ offPeakLimitMultiplier: Math.max(1, n || 1) })}
                      />
                    )}
                  </Field>
                </div>
              )}
            </Section>

            <Section title="Extra headers" description="Sent with every request to this provider.">
              <PairEditor
                pairs={headerPairs}
                onChange={setHeaderPairs}
                keyLabel="Header"
                valueLabel="Value"
                addLabel="Add header"
              />
            </Section>

            <SwitchField
              label="Provider on"
              hint="Off removes all of its accounts from routing without deleting them."
              checked={form.enabled}
              onChange={(enabled) => set({ enabled })}
            />
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {existing ? 'Save provider' : 'Add provider'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function LiveModelList({
  models,
  query,
  defaultModel,
  aliased,
  onSetDefault,
  onAlias,
}: {
  models: string[];
  query: string;
  defaultModel: string;
  aliased: Set<string>;
  onSetDefault: (model: string) => void;
  onAlias: (model: string) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const deferredQuery = useDeferredValue(query);
  const items = useMemo(() => toPickerModels(models), [models]);
  const matches = useMemo(() => rankModelItems(items, deferredQuery), [items, deferredQuery]);
  const shown = showAll ? matches : matches.slice(0, MODEL_WINDOW);

  return (
    <div className="flex max-h-56 flex-col gap-1 overflow-y-auto pr-1">
      {shown.map(({ id }) => (
        <div
          key={id}
          className="flex items-center gap-2 rounded px-2 py-1 text-xs hover:bg-accent/50"
        >
          <ModelId id={id} className="flex-1" />
          <div className="flex shrink-0 items-center gap-1">
            {aliased.has(id) && <Badge variant="outline">Aliased</Badge>}
            {id === defaultModel ? (
              <Badge variant="outline">Default</Badge>
            ) : (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-[11px]"
                onClick={() => onSetDefault(id)}
              >
                Set default
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() => onAlias(id)}
            >
              <PlusIcon className="size-3" /> Alias
            </Button>
          </div>
        </div>
      ))}
      {matches.length === 0 && (
        <p className="py-2 text-center text-xs text-muted-foreground">No matching models</p>
      )}
      {shown.length < matches.length && (
        <Button variant="ghost" size="sm" className="shrink-0" onClick={() => setShowAll(true)}>
          Show all {formatInt(matches.length)}
        </Button>
      )}
    </div>
  );
}

/** Everything a preset defines, ready to save. A second copy gets its own name and slug. */
export function providerFromPreset(preset: ProviderPresetDefinition, taken: Provider[]): ProviderInput {
  return {
    name: uniqueName(preset.name, taken),
    slug: uniqueSlug(slugify(preset.preset), taken),
    category: preset.category,
    preset: preset.preset,
    apiFormat: preset.apiFormat,
    baseUrl: preset.baseUrl,
    defaultModel: preset.defaultModel,
    modelMap: preset.modelMap,
    defaultHeaders: preset.defaultHeaders,
    supportsStreaming: true,
    isLocal: preset.isLocal,
    enabled: true,
    limits: { ...DEFAULT_RATE_LIMITS, ...preset.limits },
    dataPolicy: { ...DEFAULT_PROVIDER_DATA_POLICY, ...preset.dataPolicy },
    offPeak: { ...DEFAULT_OFF_PEAK_SCHEDULE, ...preset.offPeak },
  };
}

/** "OpenRouter", then "OpenRouter #2", so two cards never look the same. */
function uniqueName(base: string, taken: Array<{ name: string }>): string {
  const used = new Set(taken.map((t) => t.name.trim().toLowerCase()));
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} #${n}`;
  return name;
}

export function uniqueSlug(base: string, taken: Array<{ slug: string }>): string {
  const used = new Set(taken.map((t) => t.slug));
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}
