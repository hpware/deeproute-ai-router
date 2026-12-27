import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { CheckIcon, ChevronsUpDownIcon, RefreshCwIcon, SearchIcon } from 'lucide-react';
import { useRouterData } from '@/components/router-data';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { api } from '@/lib/api';
import { formatInt } from '@/lib/format';
import { rankModelItems, serverLabel, splitModelId, toPickerModels, type RouteModel } from '@/lib/models';
import { cn } from '@/lib/utils';

/** Rows rendered before "Show all", so catalogs with hundreds of models open instantly. */
export const MODEL_WINDOW = 60;
const ALL_PROVIDERS = 'all';

/** Resolves to one message per provider that could not be reached. */
type RefreshModels = (providerId: string | null) => Promise<string[]>;

/** Fetches model lists again, for one provider or all of them, and reloads the shared data. */
export function useRefreshModels(): RefreshModels {
  const { providers } = useRouterData();
  const { data, refresh } = providers;
  return useCallback(
    async (providerId) => {
      const results = providerId
        ? [await api.discoverModels(providerId)]
        : (await api.refreshAllModels()).results;
      await refresh();
      return results
        .filter((r) => !r.reachable)
        .map((r) => {
          const name = data?.find((p) => p.id === r.providerId)?.name ?? 'Provider';
          return `${name}: ${r.error ?? 'could not fetch models'}`;
        });
    },
    [data, refresh]
  );
}

/** Model ID that loses its middle, not its end, when space runs out. */
export function ModelId({ id, className }: { id: string; className?: string }) {
  const [head, tail] = splitModelId(id);
  return (
    // Inline boxes rather than flex items, which would put a line break in copied IDs.
    <span
      title={id}
      className={cn('block min-w-0 overflow-hidden font-mono text-ellipsis whitespace-nowrap', className)}
    >
      {tail ? (
        <>
          <span className="inline-block truncate align-bottom" style={{ maxWidth: `calc(100% - ${tail.length}ch)` }}>
            {head}
          </span>
          {tail}
        </>
      ) : (
        head
      )}
    </span>
  );
}

interface PickerProps {
  value: string;
  onChange: (model: string) => void;
  models: RouteModel[];
  /** Adds the "On this route / All" switch. */
  scoped?: boolean;
  /** Adds a first row that empties the value, e.g. "As requested". */
  clearLabel?: string;
  onRefresh?: RefreshModels;
  /** Shown above the list. */
  guidance?: ReactNode;
}

export const ModelPicker = memo(function ModelPicker({
  id,
  placeholder = 'Select a model…',
  disabled,
  className,
  'aria-label': ariaLabel,
  ...panel
}: PickerProps & {
  id?: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
}) {
  const [open, setOpen] = useState(false);
  const valueId = useId();
  return (
    // Modal so the list still scrolls when the picker sits inside a dialog.
    <Popover open={open} onOpenChange={setOpen} modal>
      <PopoverTrigger asChild>
        <button
          id={id}
          type="button"
          disabled={disabled}
          aria-label={ariaLabel}
          aria-describedby={valueId}
          className={cn(
            'flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 text-left text-[13px] outline-none transition-colors hover:bg-accent/50 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-background/50',
            className
          )}
        >
          <span id={valueId} className="min-w-0 flex-1">
            {panel.value ? (
              <ModelId id={panel.value} />
            ) : (
              <span className="block truncate text-muted-foreground">{placeholder}</span>
            )}
          </span>
          <ChevronsUpDownIcon className="size-4 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        aria-label="Choose a model"
        className="flex max-h-[min(26rem,var(--radix-popover-content-available-height))] w-[min(32rem,calc(100vw-2rem))] flex-col"
        // Escape during IME composition cancels the composition, not the picker.
        onEscapeKeyDown={(e) => e.isComposing && e.preventDefault()}
      >
        {/* Unmounts on close, which also resets the query and filters. */}
        <PickerPanel {...panel} onClose={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
});

/** Compact picker for one provider's own models. */
export function SimpleModelPicker({
  models,
  defaultModel,
  ...props
}: Omit<Parameters<typeof ModelPicker>[0], 'models' | 'scoped' | 'guidance'> & {
  models: string[];
  defaultModel?: string;
}) {
  const items = useMemo(() => toPickerModels(models, defaultModel), [models, defaultModel]);
  return <ModelPicker {...props} models={items} />;
}

type Option =
  | { key: string; kind: 'clear'; value: '' }
  | { key: string; kind: 'custom'; value: string }
  | { key: string; kind: 'model'; value: string; model: RouteModel };

function PickerPanel({
  value,
  onChange,
  models,
  scoped = false,
  clearLabel,
  onRefresh,
  guidance,
  onClose,
}: PickerProps & { onClose: () => void }) {
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const scrollToActive = useRef(false);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [scope, setScope] = useState<'route' | 'all'>(() =>
    scoped && models.some((m) => m.onRoute) ? 'route' : 'all'
  );
  const [providerId, setProviderId] = useState(ALL_PROVIDERS);
  const [showAll, setShowAll] = useState(false);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshErrors, setRefreshErrors] = useState<string[]>([]);

  const onRoute = useMemo(() => models.filter((m) => m.onRoute), [models]);
  const inScope = scope === 'route' ? onRoute : models;
  const providers = useMemo(() => {
    const names = new Map<string, string>();
    for (const m of models) for (const s of m.servers) if (s.native) names.set(s.providerId, s.providerName);
    return [...names].sort((a, b) => a[1].localeCompare(b[1]));
  }, [models]);
  const showFilters = models.length > 8 || providers.length > 1;
  const activeProvider = providers.some(([id]) => id === providerId) ? providerId : ALL_PROVIDERS;

  const filtered = useMemo(
    () =>
      activeProvider === ALL_PROVIDERS
        ? inScope
        : inScope.filter((m) => m.servers.some((s) => s.native && s.providerId === activeProvider)),
    [inScope, activeProvider]
  );

  const buildOptions = useCallback(
    (text: string): Option[] => {
      const typed = text.trim();
      const toOption = (model: RouteModel): Option => ({
        key: `m:${model.id}`,
        kind: 'model',
        value: model.id,
        model,
      });
      if (typed) {
        const matches = rankModelItems(filtered, typed).map(toOption);
        return models.some((m) => m.id === typed)
          ? matches
          : [{ key: 'custom', kind: 'custom', value: typed }, ...matches];
      }
      // The current value goes first, so it is visible however long the list is.
      const current = models.find((m) => m.id === value);
      return [
        ...(clearLabel ? [{ key: 'clear', kind: 'clear', value: '' } as const] : []),
        ...(current ? [toOption(current)] : []),
        ...(value && !current ? [{ key: 'custom', kind: 'custom', value } as const] : []),
        ...filtered.filter((m) => m !== current).map(toOption),
      ];
    },
    [filtered, models, value, clearLabel]
  );

  /** The best match, or the current value when nothing is typed. Custom only when nothing matches. */
  const initialOption = (list: Option[], text: string): Option | undefined =>
    text.trim()
      ? (list.find((o) => o.kind === 'model') ?? list[0])
      : (list.find((o) => o.value === value) ?? list[0]);

  const options = useMemo(() => buildOptions(deferredQuery), [buildOptions, deferredQuery]);
  const visible = showAll ? options : options.slice(0, MODEL_WINDOW);
  const active = visible.find((o) => o.key === activeKey) ?? initialOption(visible, deferredQuery);
  const matchCount = options.filter((o) => o.kind === 'model').length;
  const optionId = (key: string) => `${listId}-${encodeURIComponent(key)}`;
  const currentActiveId = active && optionId(active.key);

  useEffect(() => {
    if (!scrollToActive.current || !currentActiveId) return;
    scrollToActive.current = false;
    document.getElementById(currentActiveId)?.scrollIntoView({ block: 'nearest' });
  }, [currentActiveId]);

  const resetList = () => {
    setActiveKey(null);
    setShowAll(false);
    listRef.current?.scrollTo({ top: 0 });
  };

  const commit = (model: string) => {
    onChange(model);
    onClose();
  };

  const moveTo = (index: number) => {
    const next = options[Math.max(0, Math.min(options.length - 1, index))];
    if (!next) return;
    if (index >= visible.length) setShowAll(true);
    scrollToActive.current = true;
    setActiveKey(next.key);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    const index = active ? visible.indexOf(active) : -1;
    switch (e.key) {
      case 'ArrowDown':
        moveTo(index + 1);
        break;
      case 'ArrowUp':
        moveTo(index - 1);
        break;
      case 'Home':
        moveTo(0);
        break;
      case 'End':
        moveTo(visible.length - 1);
        break;
      case 'Enter': {
        if (e.metaKey || e.ctrlKey) {
          if (query.trim()) commit(query.trim());
          break;
        }
        // Typing can outrun the deferred list; never commit a row from an older query.
        const target = query === deferredQuery ? active : initialOption(buildOptions(query), query);
        if (target) commit(target.value);
        break;
      }
      default:
        return;
    }
    e.preventDefault();
  };

  const refresh = async () => {
    if (!onRefresh) return;
    setRefreshing(true);
    setRefreshErrors([]);
    try {
      setRefreshErrors(await onRefresh(activeProvider === ALL_PROVIDERS ? null : activeProvider));
    } catch (err) {
      setRefreshErrors([err instanceof Error ? err.message : String(err)]);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <>
      <div className="flex shrink-0 items-center gap-2 border-b py-1.5 pr-1.5 pl-3">
        <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
        <input
          type="text"
          role="combobox"
          aria-label="Search models or type a model ID"
          aria-expanded
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={currentActiveId}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder="Search or type a model ID"
          // 16px on phones, or iOS zooms the page in on focus.
          className="h-8 min-w-0 flex-1 bg-transparent font-mono text-base outline-none placeholder:font-sans placeholder:text-muted-foreground/80 sm:text-[13px]"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            resetList();
          }}
          onKeyDown={onKeyDown}
        />
        {onRefresh && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Fetch the latest models"
            title="Fetch the latest models"
            aria-disabled={refreshing}
            onClick={() => !refreshing && void refresh()}
          >
            <RefreshCwIcon className={cn(refreshing && 'animate-spin')} />
          </Button>
        )}
      </div>

      {showFilters && (scoped || providers.length > 1) && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-2 py-1.5">
          {scoped && (
            <div role="group" aria-label="Which models to show" className="flex gap-0.5">
              {(
                [
                  ['route', 'On this route', onRoute.length],
                  ['all', 'All', models.length],
                ] as const
              ).map(([key, label, count]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={scope === key}
                  onClick={() => {
                    setScope(key);
                    resetList();
                  }}
                  className={cn(
                    'rounded-sm px-2 py-1 text-xs whitespace-nowrap text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    scope === key && 'bg-accent font-medium text-accent-foreground'
                  )}
                >
                  {label} ({formatInt(count)})
                </button>
              ))}
            </div>
          )}
          {providers.length > 1 && (
            <Select
              value={activeProvider}
              onValueChange={(next) => {
                setProviderId(next);
                resetList();
              }}
            >
              <SelectTrigger aria-label="Filter by provider" className="ml-auto h-7 max-w-40 min-w-24 flex-1 px-2 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_PROVIDERS}>All providers</SelectItem>
                {providers.map(([id, name]) => (
                  <SelectItem key={id} value={id}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
      )}

      {refreshErrors.length > 0 && (
        <div role="alert" className="max-h-24 shrink-0 overflow-y-auto border-b bg-critical/10 px-3 py-2 text-xs break-words text-critical">
          {refreshErrors.map((message) => (
            <p key={message}>{message}</p>
          ))}
        </div>
      )}
      {guidance && (
        <div className="shrink-0 border-b px-3 py-2 text-xs text-pretty text-muted-foreground">{guidance}</div>
      )}

      {/* tabIndex -1: Chrome would otherwise make the scroller itself a tab stop. */}
      <div ref={listRef} tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1 outline-none">
        <div id={listId} role="listbox" aria-label="Models">
          {visible.map((option) => (
            <OptionRow
              key={option.key}
              id={optionId(option.key)}
              option={option}
              clearLabel={clearLabel}
              active={option === active}
              selected={option.value === value}
              showRoute={scoped}
              onActivate={setActiveKey}
              onPick={commit}
            />
          ))}
        </div>
        {matchCount === 0 && (
          <div className="grid justify-items-center gap-2 px-3 py-4 text-center text-xs text-muted-foreground">
            {deferredQuery.trim()
              ? `No ${scope === 'route' ? 'models on this route match' : 'models match'}. Press Enter to use what you typed.`
              : 'No models fetched yet. Type an ID, or fetch the list from the provider.'}
            {scope === 'route' && models.length > onRoute.length && (
              <Button variant="outline" size="sm" onClick={() => setScope('all')}>
                Search all models
              </Button>
            )}
          </div>
        )}
        {visible.length < options.length && (
          <Button variant="ghost" size="sm" className="w-full" onClick={() => setShowAll(true)}>
            Show all {formatInt(options.length)}
          </Button>
        )}
      </div>
      <p role="status" className="sr-only">
        {matchCount} {matchCount === 1 ? 'model' : 'models'}
      </p>
    </>
  );
}

const OptionRow = memo(function OptionRow({
  id,
  option,
  clearLabel,
  active,
  selected,
  showRoute,
  onActivate,
  onPick,
}: {
  id: string;
  option: Option;
  clearLabel?: string;
  active: boolean;
  selected: boolean;
  showRoute: boolean;
  onActivate: (key: string) => void;
  onPick: (model: string) => void;
}) {
  const model = option.kind === 'model' ? option.model : null;
  const servedBy = model?.servers.filter((s) => s.native).map(serverLabel).join(', ');
  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      data-active={active || undefined}
      // Keeps focus in the search box.
      onMouseDown={(e) => e.preventDefault()}
      onPointerMove={() => !active && onActivate(option.key)}
      onClick={() => onPick(option.value)}
      className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-[13px] [contain-intrinsic-size:auto_2.25rem] [content-visibility:auto] data-active:bg-accent data-active:text-accent-foreground"
    >
      <CheckIcon className={cn('size-3.5 shrink-0', !selected && 'invisible')} />
      <span className="min-w-0 flex-1">
        {option.kind === 'clear' && clearLabel}
        {option.kind === 'custom' && <ModelId id={option.value} />}
        {model && <ModelId id={model.id} />}
        {(servedBy || model?.upstreamId) && (
          <span className="block truncate text-xs text-muted-foreground">
            {model?.upstreamId && <span className="font-mono">→ {model.upstreamId} </span>}
            {servedBy}
          </span>
        )}
      </span>
      {option.kind === 'custom' && (
        <span className="shrink-0 text-xs text-muted-foreground">{selected ? 'Custom ID' : 'Use this ID'}</span>
      )}
      {model?.isDefault && <Badge variant="outline">Default</Badge>}
      {model?.fallbackOnly && <Badge variant="outline">Fallback</Badge>}
      {showRoute && model && !model.onRoute && <Badge variant="outline">Not on route</Badge>}
    </div>
  );
});
