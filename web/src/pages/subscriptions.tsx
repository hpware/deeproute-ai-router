import { useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import type {
  Account,
  GroupRoutingStrategy,
  SubscriptionFamily,
  SubscriptionGroup,
} from '@deeproute/shared';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ClockIcon,
  FileJsonIcon,
  LayersIcon,
  PencilIcon,
  PlusIcon,
  SparklesIcon,
  Trash2Icon,
  UploadIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { uniqueSlug } from '@/components/provider-dialog';
import { useRouterData } from '@/components/router-data';
import {
  ConfirmButton,
  EmptyState,
  Field,
  LoadState,
  NumberInput,
  PageHeader,
  Section,
  SwitchField,
} from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter } from '@/components/ui/card';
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
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useAction } from '@/hooks/use-action';
import { api, type SubscriptionGroupInput } from '@/lib/api';
import { formatCompact, formatDuration, plural, slugify } from '@/lib/format';
import { cn } from '@/lib/utils';

const FAMILY_META: Record<
  SubscriptionFamily,
  { label: string; badge: string; defaultPatterns: string[] }
> = {
  claude: {
    label: 'Claude Subs',
    badge: 'Claude',
    defaultPatterns: ['claude-*'],
  },
  gpt: {
    label: 'GPT / Codex Subs',
    badge: 'GPT / Codex',
    defaultPatterns: ['gpt-*', 'o1*', 'o3*', 'o4*', 'codex*'],
  },
  deepseek: {
    label: 'DeepSeek Pool',
    badge: 'DeepSeek',
    defaultPatterns: ['deepseek-*'],
  },
  mixed: {
    label: 'Custom / Mixed',
    badge: 'Mixed',
    defaultPatterns: ['*'],
  },
};

const GROUP_STRATEGIES: Record<GroupRoutingStrategy, { label: string; hint: string }> = {
  'fill-first': {
    label: 'Fill first',
    hint: 'CLIProxyAPI style: drain account #1 for prompt-cache hits, spill to #2 on 429 or limit.',
  },
  'round-robin': {
    label: 'Round robin',
    hint: 'Spread requests evenly across every subscription in this group.',
  },
  alternating: {
    label: 'Alternating',
    hint: 'Strict every-other-request rotation across member subscriptions.',
  },
  'least-loaded': {
    label: 'Least loaded',
    hint: 'Pick the subscription with the most remaining headroom and lowest latency.',
  },
};

type GroupEditorState =
  | { mode: 'edit'; group: SubscriptionGroup }
  | { mode: 'new'; family: SubscriptionFamily }
  | null;

export default function SubscriptionsPage() {
  const { subscriptionGroups } = useRouterData();
  const [editor, setEditor] = useState<GroupEditorState>(null);
  const [importOpen, setImportOpen] = useState(false);

  return (
    <>
      <PageHeader
        title="Subscription groups"
        description="Group Claude and GPT/Codex subscriptions like CLIProxyAPI with fill-first prompt-cache draining, sticky multi-turn sessions, and automatic 429 spillover. Attach groups to any Virtual API to route /v1/messages, /v1/responses, and /v1/chat/completions from one endpoint."
      >
        <Button variant="outline" onClick={() => setImportOpen(true)}>
          <UploadIcon /> Import CLIProxyAPI JSON
        </Button>
        <Button variant="outline" onClick={() => setEditor({ mode: 'new', family: 'claude' })}>
          <PlusIcon /> Claude Subs
        </Button>
        <Button variant="outline" onClick={() => setEditor({ mode: 'new', family: 'gpt' })}>
          <PlusIcon /> GPT / Codex Subs
        </Button>
        <Button onClick={() => setEditor({ mode: 'new', family: 'mixed' })}>
          <PlusIcon /> New group
        </Button>
      </PageHeader>

      {!subscriptionGroups.data ? (
        <LoadState error={subscriptionGroups.error} what="subscription groups" />
      ) : subscriptionGroups.data.length === 0 ? (
        <EmptyState
          title="No subscription groups yet"
          action={
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => setImportOpen(true)}>
                <UploadIcon /> Import CLIProxyAPI auth files
              </Button>
              <Button variant="outline" onClick={() => setEditor({ mode: 'new', family: 'claude' })}>
                <SparklesIcon /> Create Claude Subs group
              </Button>
              <Button variant="outline" onClick={() => setEditor({ mode: 'new', family: 'gpt' })}>
                <LayersIcon /> Create GPT / Codex Subs group
              </Button>
            </div>
          }
        >
          Import your existing CLIProxyAPI auth JSON files (<code>claude-*.json</code>,{' '}
          <code>codex-*.json</code>) or create a Claude Subs / GPT Subs group manually, then attach it to
          a Virtual API.
        </EmptyState>
      ) : (
        <div className="grid gap-4">
          {subscriptionGroups.data.map((group) => (
            <SubscriptionGroupCard
              key={group.id}
              group={group}
              onEdit={() => setEditor({ mode: 'edit', group })}
            />
          ))}
        </div>
      )}

      {editor && (
        <SubscriptionGroupDialog
          group={editor.mode === 'edit' ? editor.group : undefined}
          initialFamily={editor.mode === 'new' ? editor.family : undefined}
          onClose={() => setEditor(null)}
        />
      )}

      {importOpen && <CliProxyImportDialog onClose={() => setImportOpen(false)} />}
    </>
  );
}

function SubscriptionGroupCard({
  group,
  onEdit,
}: {
  group: SubscriptionGroup;
  onEdit: () => void;
}) {
  const { subscriptionGroups, accounts, egress, virtualApis } = useRouterData();
  const [busy, run] = useAction();

  const mutate = (fn: () => Promise<unknown>, message: string) =>
    run(async () => {
      await fn();
      await Promise.all([subscriptionGroups.refresh(), virtualApis.refresh()]);
    }, message);

  const accountMap = new Map((accounts.data ?? []).map((a) => [a.id, a]));
  const egressMap = new Map((egress.data ?? []).map((e) => [e.id, e]));
  const members = group.accountIds
    .map((id) => accountMap.get(id))
    .filter((a): a is Account => Boolean(a));
  const attachedRoutes = (virtualApis.data ?? []).filter((v) => v.groupIds?.includes(group.id));
  const familyMeta = FAMILY_META[group.family] ?? FAMILY_META.mixed;

  return (
    <Card>
      <CardContent className="grid gap-4 pt-5">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[15px] font-semibold">{group.name}</h2>
              <Badge variant={group.family === 'claude' || group.family === 'gpt' ? 'good' : 'outline'}>
                {familyMeta.badge}
              </Badge>
              <Badge>{GROUP_STRATEGIES[group.strategy]?.label ?? group.strategy}</Badge>
              {group.sessionAffinity && (
                <Badge variant="outline">
                  <ClockIcon className="mr-1 size-3" />
                  Sticky {formatDuration(group.sessionAffinityTtlSec)}
                </Badge>
              )}
              <Badge variant="outline">429 cooldown {group.cooldownSec}s</Badge>
              {!group.enabled && <Badge variant="warning">Paused</Badge>}
            </div>
            {group.description && (
              <p className="mt-1 max-w-[75ch] text-[13px] text-pretty text-muted-foreground">
                {group.description}
              </p>
            )}
          </div>
          <Switch
            aria-label={`${group.name} enabled`}
            checked={group.enabled}
            disabled={busy}
            onCheckedChange={(enabled) =>
              mutate(
                () => api.updateSubscriptionGroup(group.id, { enabled }),
                `${group.name} ${enabled ? 'enabled' : 'paused'}`
              )
            }
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="mr-1 text-muted-foreground">Model match:</span>
          {group.modelPatterns.length > 0 ? (
            group.modelPatterns.map((pat) => (
              <code
                key={pat}
                className="rounded border bg-muted/60 px-1.5 py-0.5 font-mono text-[11px]"
              >
                {pat}
              </code>
            ))
          ) : (
            <span className="text-muted-foreground">All models (*)</span>
          )}
        </div>

        {members.length === 0 ? (
          <p className="rounded-lg border border-dashed px-4 py-3 text-[13px] text-muted-foreground">
            No subscription accounts assigned yet. Edit this group or import CLIProxyAPI JSON files to
            populate it.
          </p>
        ) : (
          <ol className="grid gap-2">
            {members.map((acc, idx) => {
              const pinnedEgress = acc.egressProfileId ? egressMap.get(acc.egressProfileId) : null;
              const coolingDown = Boolean(
                acc.runtime.cooldownUntil && acc.runtime.cooldownUntil > Date.now()
              );
              const circuitOpen = acc.runtime.circuitState === 'open';
              const statusVariant = !acc.enabled
                ? 'outline'
                : circuitOpen || coolingDown
                  ? 'warning'
                  : 'good';
              const statusLabel = !acc.enabled
                ? 'Off'
                : circuitOpen
                  ? 'Circuit open'
                  : coolingDown
                    ? 'Cooling down'
                    : 'Ready';

              return (
                <li
                  key={acc.id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border bg-muted/20 px-3 py-2 text-sm"
                >
                  <span className="w-5 text-center font-mono text-xs text-muted-foreground">
                    #{idx + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{acc.label}</span>
                      <span className="text-xs text-muted-foreground">{acc.providerName}</span>
                      {acc.authType === 'oauth-sub' && <Badge variant="outline">OAuth Sub</Badge>}
                      {acc.accountEmail && (
                        <span className="font-mono text-xs text-muted-foreground">
                          {acc.accountEmail}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                    {pinnedEgress && (
                      <span className="font-mono">
                        {pinnedEgress.name}
                        {pinnedEgress.lastObservedIp ? ` (${pinnedEgress.lastObservedIp})` : ''}
                      </span>
                    )}
                    <span>{formatCompact(acc.runtime.tpdUsed)} tok today</span>
                    <Badge variant={statusVariant}>{statusLabel}</Badge>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </CardContent>

      <CardFooter>
        <span className="mr-auto text-[13px] text-muted-foreground tabular-nums">
          {plural(members.length, 'subscription')} ·{' '}
          {attachedRoutes.length > 0
            ? `Attached to ${attachedRoutes.map((r) => r.name).join(', ')}`
            : 'Not attached to a Virtual API yet'}
        </span>
        <Button variant="outline" size="sm" onClick={onEdit}>
          <PencilIcon /> Edit
        </Button>
        <ConfirmButton
          variant="ghost"
          size="icon-sm"
          aria-label={`Delete ${group.name}`}
          title={`Delete ${group.name}?`}
          description="Removes this subscription group. Its underlying accounts stay intact under Providers & accounts."
          action="Delete group"
          onConfirm={() => mutate(() => api.deleteSubscriptionGroup(group.id), 'Subscription group deleted')}
        >
          <Trash2Icon />
        </ConfirmButton>
      </CardFooter>
    </Card>
  );
}

function SubscriptionGroupDialog({
  group,
  initialFamily = 'claude',
  onClose,
}: {
  group?: SubscriptionGroup;
  initialFamily?: SubscriptionFamily;
  onClose: () => void;
}) {
  const { subscriptionGroups, accounts, providers } = useRouterData();
  const [busy, run] = useAction();

  const defaultFamily = group?.family ?? initialFamily;
  const preset = FAMILY_META[defaultFamily];

  const [form, setForm] = useState<SubscriptionGroupInput>(() =>
    group
      ? {
          name: group.name,
          slug: group.slug,
          family: group.family,
          description: group.description,
          strategy: group.strategy,
          modelPatterns: group.modelPatterns,
          accountIds: group.accountIds,
          sessionAffinity: group.sessionAffinity,
          sessionAffinityTtlSec: group.sessionAffinityTtlSec,
          cooldownSec: group.cooldownSec,
          enabled: group.enabled,
        }
      : {
          name: preset.label,
          slug: uniqueSlug(slugify(preset.label), subscriptionGroups.data ?? []),
          family: defaultFamily,
          description:
            defaultFamily === 'claude'
              ? 'Grouped Claude subscriptions using fill-first + sticky sessions for Claude Code prompt-cache reuse.'
              : defaultFamily === 'gpt'
                ? 'Grouped ChatGPT / Codex subscriptions using fill-first + sticky sessions.'
                : null,
          strategy: 'fill-first',
          modelPatterns: [...preset.defaultPatterns],
          accountIds: [],
          sessionAffinity: true,
          sessionAffinityTtlSec: 1800,
          cooldownSec: 60,
          enabled: true,
        }
  );

  const [patternsText, setPatternsText] = useState(() => form.modelPatterns.join(', '));
  const [slugEdited, setSlugEdited] = useState(Boolean(group));

  const set = (patch: Partial<SubscriptionGroupInput>) => setForm((f) => ({ ...f, ...patch }));

  const accountById = new Map((accounts.data ?? []).map((a) => [a.id, a]));
  const chosenSet = new Set(form.accountIds);
  const availableByProvider = (providers.data ?? [])
    .map((p) => ({
      provider: p,
      accounts: (accounts.data ?? []).filter((a) => a.providerId === p.id && !chosenSet.has(a.id)),
    }))
    .filter((g) => g.accounts.length > 0);
  const availableAccounts = availableByProvider.flatMap((g) => g.accounts);

  const moveMember = (index: number, delta: number) => {
    const next = [...form.accountIds];
    const [item] = next.splice(index, 1);
    next.splice(index + delta, 0, item!);
    set({ accountIds: next });
  };

  const handleFamilyChange = (family: SubscriptionFamily) => {
    const meta = FAMILY_META[family];
    set({ family });
    if (!group) {
      setPatternsText(meta.defaultPatterns.join(', '));
      set({
        family,
        modelPatterns: [...meta.defaultPatterns],
      });
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const patterns = patternsText
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const payload: SubscriptionGroupInput = {
      ...form,
      name: form.name.trim(),
      slug: form.slug.trim(),
      description: form.description?.trim() || null,
      modelPatterns: patterns.length > 0 ? patterns : ['*'],
    };

    const ok = await run(
      async () => {
        if (group) await api.updateSubscriptionGroup(group.id, payload);
        else await api.createSubscriptionGroup(payload);
        await subscriptionGroups.refresh();
      },
      group ? 'Subscription group saved' : 'Subscription group created'
    );
    if (ok) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{group ? `Edit ${group.name}` : 'New subscription group'}</DialogTitle>
          <DialogDescription>
            Pool multiple Claude or GPT/Codex subscription accounts under one model-matched group.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <DialogBody className="grid gap-6">
            <Section title="Identity & matching">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Name">
                  {(id) => (
                    <Input
                      id={id}
                      required
                      maxLength={120}
                      placeholder="Claude Subs"
                      value={form.name}
                      onChange={(e) => {
                        const name = e.target.value;
                        set({
                          name,
                          ...(slugEdited
                            ? {}
                            : {
                                slug: name
                                  ? uniqueSlug(slugify(name), subscriptionGroups.data ?? [])
                                  : '',
                              }),
                        });
                      }}
                    />
                  )}
                </Field>
                <Field label="Slug">
                  {(id) => (
                    <Input
                      id={id}
                      required
                      maxLength={80}
                      pattern="[A-Za-z0-9\-]+"
                      className="font-mono text-[13px]"
                      value={form.slug}
                      onChange={(e) => {
                        setSlugEdited(true);
                        set({ slug: e.target.value });
                      }}
                    />
                  )}
                </Field>
                <Field label="Subscription family">
                  {(id) => (
                    <Select
                      value={form.family}
                      onValueChange={(v) => handleFamilyChange(v as SubscriptionFamily)}
                    >
                      <SelectTrigger id={id}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="claude">Claude Subs (Anthropic / Claude Code)</SelectItem>
                        <SelectItem value="gpt">GPT / Codex Subs (ChatGPT / OpenAI)</SelectItem>
                        <SelectItem value="deepseek">DeepSeek Pool</SelectItem>
                        <SelectItem value="mixed">Custom / Mixed</SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                </Field>
                <Field label="Group strategy">
                  {(id) => (
                    <Select
                      value={form.strategy}
                      onValueChange={(v) => set({ strategy: v as GroupRoutingStrategy })}
                    >
                      <SelectTrigger id={id}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {(Object.keys(GROUP_STRATEGIES) as GroupRoutingStrategy[]).map((key) => (
                          <SelectItem key={key} value={key}>
                            {GROUP_STRATEGIES[key].label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </Field>
                <Field
                  label="Model glob patterns"
                  hint="Comma-separated globs routed to this group (e.g. claude-* or gpt-*, o1*, o3*, o4*, codex*)."
                  className="sm:col-span-2"
                >
                  {(id) => (
                    <Input
                      id={id}
                      className="font-mono text-[13px]"
                      placeholder="claude-*"
                      value={patternsText}
                      onChange={(e) => setPatternsText(e.target.value)}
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
              <p className="text-xs text-muted-foreground">
                {GROUP_STRATEGIES[form.strategy].hint}
              </p>
            </Section>

            <Section
              title="Member subscriptions"
              description="Order sets the drain priority for fill-first routing (#1 is filled until 429 or limit, then #2)."
            >
              {form.accountIds.length > 0 && (
                <ol className="grid gap-2">
                  {form.accountIds.map((accId, idx) => {
                    const acc = accountById.get(accId);
                    const name = acc?.label ?? 'Deleted account';
                    return (
                      <li
                        key={accId}
                        className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm"
                      >
                        <span className="w-6 font-mono text-xs text-muted-foreground">
                          #{idx + 1}
                        </span>
                        <div className="min-w-0 flex-1">
                          <span className={cn('font-medium', !acc && 'text-critical')}>{name}</span>
                          {acc?.providerName && (
                            <span className="ml-2 text-xs text-muted-foreground">
                              {acc.providerName}
                            </span>
                          )}
                        </div>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          disabled={idx === 0}
                          aria-label={`Move ${name} up`}
                          onClick={() => moveMember(idx, -1)}
                        >
                          <ArrowUpIcon />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          disabled={idx === form.accountIds.length - 1}
                          aria-label={`Move ${name} down`}
                          onClick={() => moveMember(idx, 1)}
                        >
                          <ArrowDownIcon />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Remove ${name}`}
                          onClick={() =>
                            set({ accountIds: form.accountIds.filter((_, j) => j !== idx) })
                          }
                        >
                          <Trash2Icon />
                        </Button>
                      </li>
                    );
                  })}
                </ol>
              )}

              {availableAccounts.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  <Select
                    value=""
                    onValueChange={(id) => set({ accountIds: [...form.accountIds, id] })}
                  >
                    <SelectTrigger className="w-full sm:w-72" aria-label="Add subscription account">
                      <SelectValue placeholder="Add a subscription account…" />
                    </SelectTrigger>
                    <SelectContent>
                      {availableByProvider.map((g) => (
                        <SelectGroup key={g.provider.id}>
                          <SelectLabel>{g.provider.name}</SelectLabel>
                          {g.accounts.map((a) => (
                            <SelectItem key={a.id} value={a.id}>
                              {a.label}
                              {a.accountEmail ? ` (${a.accountEmail})` : ''}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : (
                form.accountIds.length === 0 && (
                  <p className="text-[13px] text-muted-foreground">
                    No accounts yet. Use &ldquo;Import CLIProxyAPI JSON&rdquo; or add accounts under
                    Providers &amp; accounts.
                  </p>
                )
              )}
            </Section>

            <Section title="Session affinity & cooldown">
              <SwitchField
                label="Sticky session affinity"
                hint="Keeps multi-turn sessions (x-session-id, anthropic-session-id, prompt_cache_key, metadata.user_id) pinned to the same subscription for Anthropic/OpenAI prompt-cache hits."
                checked={form.sessionAffinity}
                onChange={(sessionAffinity) => set({ sessionAffinity })}
              />
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Session TTL (seconds)" hint="Default 1800s (30 minutes).">
                  {(id) => (
                    <NumberInput
                      id={id}
                      min={30}
                      max={86400}
                      value={form.sessionAffinityTtlSec}
                      onChange={(sessionAffinityTtlSec) => set({ sessionAffinityTtlSec })}
                    />
                  )}
                </Field>
                <Field
                  label="429 cooldown (seconds)"
                  hint="How long to skip a rate-limited subscription before retrying it."
                >
                  {(id) => (
                    <NumberInput
                      id={id}
                      min={5}
                      max={3600}
                      value={form.cooldownSec}
                      onChange={(cooldownSec) => set({ cooldownSec })}
                    />
                  )}
                </Field>
              </div>
              <SwitchField
                label="Group enabled"
                checked={form.enabled}
                onChange={(enabled) => set({ enabled })}
              />
            </Section>
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {group ? 'Save group' : 'Create group'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CliProxyImportDialog({ onClose }: { onClose: () => void }) {
  const { subscriptionGroups, providers, accounts, egress } = useRouterData();
  const [busy, run] = useAction();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [files, setFiles] = useState<Array<{ filename: string; content: string }>>([]);
  const [rawJson, setRawJson] = useState('');
  const [familyOverride, setFamilyOverride] = useState<'auto' | 'claude' | 'gpt'>('auto');
  const [groupId, setGroupId] = useState<string>('auto');
  const [providerId, setProviderId] = useState<string>('auto');
  const [egressProfileId, setEgressProfileId] = useState<string>('none');

  const handleFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(e.target.files ?? []);
    if (selected.length === 0) return;
    const loaded = await Promise.all(
      selected.map(async (f) => ({
        filename: f.name,
        content: await f.text(),
      }))
    );
    setFiles((prev) => [...prev, ...loaded]);
    e.target.value = '';
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const items = [...files];
    if (rawJson.trim()) {
      items.push({ filename: 'pasted-auth.json', content: rawJson.trim() });
    }
    if (items.length === 0) {
      toast.error('Select at least one CLIProxyAPI JSON file or paste JSON below.');
      return;
    }

    const ok = await run(async () => {
      const result = await api.importCliProxyAuth({
        items,
        familyOverride,
        groupId: groupId === 'auto' ? null : groupId,
        providerId: providerId === 'auto' ? null : providerId,
        egressProfileId: egressProfileId === 'none' ? null : egressProfileId,
      });
      await Promise.all([
        subscriptionGroups.refresh(),
        providers.refresh(),
        accounts.refresh(),
      ]);
      if (result.errors.length > 0) {
        toast.warning(
          `Imported ${result.importedCount}, skipped ${result.errors.length}: ${result.errors[0]!.filename} (${result.errors[0]!.error})`
        );
      } else {
        toast.success(
          `Imported ${plural(result.importedCount, 'subscription')} into DeepRoute`
        );
      }
    });
    if (ok) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Import CLIProxyAPI auth JSON</DialogTitle>
          <DialogDescription>
            Drop your <code>claude-*.json</code>, <code>codex-*.json</code>, or{' '}
            <code>chatgpt-*.json</code> auth files from CLIProxyAPI’s <code>auth-dir</code>. DeepRoute
            auto-detects Claude vs GPT subscriptions, creates their group if needed, and wires them up.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <DialogBody className="grid gap-5">
            <div className="grid gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                multiple
                className="hidden"
                onChange={(e) => void handleFiles(e)}
              />
              <Button
                type="button"
                variant="outline"
                className="h-20 border-dashed"
                onClick={() => fileInputRef.current?.click()}
              >
                <FileJsonIcon className="mr-2 size-5" />
                Choose CLIProxyAPI .json auth files (multi-select supported)
              </Button>
              {files.length > 0 && (
                <ul className="grid gap-1.5">
                  {files.map((f, idx) => (
                    <li
                      key={`${f.filename}-${idx}`}
                      className="flex items-center justify-between rounded-md border bg-muted/30 px-3 py-1.5 text-xs"
                    >
                      <span className="truncate font-mono">{f.filename}</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Remove ${f.filename}`}
                        onClick={() => setFiles((prev) => prev.filter((_, j) => j !== idx))}
                      >
                        <Trash2Icon />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <Field
              label="Or paste a CLIProxyAPI auth JSON payload"
              hint='Supports access_token, token.access_token, api_key, email, type ("claude" / "codex"), and expired.'
            >
              {(id) => (
                <Textarea
                  id={id}
                  className="min-h-28 font-mono text-xs"
                  placeholder='{"type":"claude","email":"sub1@example.com","access_token":"..."}'
                  value={rawJson}
                  onChange={(e) => setRawJson(e.target.value)}
                />
              )}
            </Field>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Subscription family">
                {(id) => (
                  <Select
                    value={familyOverride}
                    onValueChange={(v) => setFamilyOverride(v as 'auto' | 'claude' | 'gpt')}
                  >
                    <SelectTrigger id={id}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">Auto-detect from JSON / filename</SelectItem>
                      <SelectItem value="claude">Force Claude Subs</SelectItem>
                      <SelectItem value="gpt">Force GPT / Codex Subs</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </Field>

              <Field label="Target subscription group">
                {(id) => (
                  <Select value={groupId} onValueChange={setGroupId}>
                    <SelectTrigger id={id}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">Auto-create / match by family</SelectItem>
                      {(subscriptionGroups.data ?? []).map((g) => (
                        <SelectItem key={g.id} value={g.id}>
                          {g.name} ({FAMILY_META[g.family]?.badge ?? g.family})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>

              <Field label="Upstream provider (optional)">
                {(id) => (
                  <Select value={providerId} onValueChange={setProviderId}>
                    <SelectTrigger id={id}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">Auto (Anthropic / OpenAI direct)</SelectItem>
                      {(providers.data ?? []).map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name} ({p.preset})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>

              <Field label="Pin exit IP / VPN (optional)">
                {(id) => (
                  <Select value={egressProfileId} onValueChange={setEgressProfileId}>
                    <SelectTrigger id={id}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">No pin (use route egress rotation)</SelectItem>
                      {(egress.data ?? []).map((eg) => (
                        <SelectItem key={eg.id} value={eg.id}>
                          {eg.name}
                          {eg.lastObservedIp ? ` (${eg.lastObservedIp})` : ''}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              <UploadIcon /> Import subscriptions
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
