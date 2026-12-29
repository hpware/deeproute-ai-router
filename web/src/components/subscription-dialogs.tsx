import { useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import type { GroupRoutingStrategy, SubscriptionFamily, SubscriptionGroup } from '@deeproute/shared';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  FileJsonIcon,
  PlusIcon,
  Trash2Icon,
  UploadIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { uniqueSlug } from '@/components/provider-dialog';
import { useRouterData } from '@/components/router-data';
import { Field, NumberInput, Section, SwitchField } from '@/components/shared';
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
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useAction } from '@/hooks/use-action';
import { ApiError, api, type SubImportFamily, type SubscriptionGroupInput } from '@/lib/api';
import { plural, slugify } from '@/lib/format';
import { FAMILY_META, detectAuthType } from '@/lib/provider-kinds';
import { GROUP_STRATEGIES } from '@/lib/routing';
import { cn } from '@/lib/utils';

function toGroupInput(form: SubscriptionGroupInput, patternsText: string): SubscriptionGroupInput {
  const patterns = patternsText
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    ...form,
    name: form.name.trim(),
    slug: form.slug.trim(),
    description: form.description?.trim() || null,
    modelPatterns: patterns.length > 0 ? patterns : ['*'],
  };
}

/** Only the fields that differ, so saving leaves everything else as the router has it now. */
function changedFields(
  before: SubscriptionGroupInput,
  after: SubscriptionGroupInput
): Partial<SubscriptionGroupInput> {
  const keys = Object.keys(after) as Array<keyof SubscriptionGroupInput>;
  return Object.fromEntries(
    keys
      .filter((key) => JSON.stringify(after[key]) !== JSON.stringify(before[key]))
      .map((key) => [key, after[key]])
  );
}

/** Keeps the edited order and removals, plus whatever was added or removed elsewhere since `before`. */
function mergeMembers(before: string[], edited: string[], latest: string[]): string[] {
  const kept = edited.filter((id) => latest.includes(id) || !before.includes(id));
  const addedElsewhere = latest.filter((id) => !before.includes(id) && !edited.includes(id));
  return [...kept, ...addedElsewhere];
}

/** The router refuses larger imports. */
const MAX_IMPORT = 50;

export function SubscriptionGroupDialog({
  group,
  initialFamily = 'claude',
  initialAccountIds = [],
  onClose,
}: {
  group?: SubscriptionGroup;
  initialFamily?: SubscriptionFamily;
  /** Members a new group starts with. */
  initialAccountIds?: string[];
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
          description: preset.description,
          strategy: 'fill-first',
          modelPatterns: [...preset.defaultPatterns],
          accountIds: initialAccountIds,
          sessionAffinity: true,
          sessionAffinityTtlSec: 1800,
          cooldownSec: 60,
          enabled: true,
        }
  );

  const [patternsText, setPatternsText] = useState(() => form.modelPatterns.join(', '));
  /** What the dialog opened with, to tell what was edited. */
  const [initial] = useState(() => toGroupInput(form, patternsText));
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
    if (!group) {
      setPatternsText(meta.defaultPatterns.join(', '));
      set({
        family,
        name: meta.label,
        ...(slugEdited
          ? {}
          : { slug: uniqueSlug(slugify(meta.label), subscriptionGroups.data ?? []) }),
        description: meta.description,
        modelPatterns: [...meta.defaultPatterns],
      });
    } else {
      set({ family });
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const payload = toGroupInput(form, patternsText);

    const ok = await run(
      async () => {
        if (group) {
          const patch = changedFields(initial, payload);
          if (patch.accountIds) {
            const latest = (await api.subscriptionGroups()).find((g) => g.id === group.id);
            if (!latest) throw new Error('This group was deleted while you were editing it.');
            patch.accountIds = mergeMembers(initial.accountIds, patch.accountIds, latest.accountIds);
          }
          if (Object.keys(patch).length > 0) await api.updateSubscriptionGroup(group.id, patch);
        } else await api.createSubscriptionGroup(payload);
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
                        <SelectItem value="opencode-go">OpenCode Go Subs (opencode.ai/zen/go/v1)</SelectItem>
                        <SelectItem value="opendesign-go">OpenDesign Go Subs (amr-link.open-design.ai/v1)</SelectItem>
                        <SelectItem value="vercel-token-pass">Vercel Token Pass (ai-gateway.vercel.sh/v1)</SelectItem>
                        <SelectItem value="cloudflare">Cloudflare Free Pool (10k Neurons/day each)</SelectItem>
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
                  label="Model patterns (e.g. claude-*)"
                  hint="Requests for a matching model go to this group. * stands for anything; separate patterns with commas."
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
              description="Fill first works down this list, so put the account to use up first at the top."
            >
              {form.accountIds.length > 0 && (
                <ol className="grid grid-cols-1 gap-2">
                  {form.accountIds.map((accId, idx) => {
                    const acc = accountById.get(accId);
                    const name = acc?.label ?? 'Deleted account';
                    return (
                      <li
                        key={accId}
                        className="flex min-w-0 items-center gap-1 rounded-lg border px-3 py-2 text-sm"
                      >
                        <span className="w-6 shrink-0 font-mono text-xs text-muted-foreground">
                          #{idx + 1}
                        </span>
                        <div className="min-w-0 flex-1" title={name}>
                          <p className={cn('truncate font-medium', !acc && 'text-critical')}>{name}</p>
                          {acc?.providerName && (
                            <p className="truncate text-xs text-muted-foreground">{acc.providerName}</p>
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
                    No accounts yet. Add one from the Claude, GPT / Codex, OpenCode Go or Other plans tab
                    first.
                  </p>
                )
              )}
            </Section>

            <Section title="Sticky sessions & cooldown">
              <SwitchField
                label="Keep a conversation on one account"
                hint="Follow-up messages stay on the account that answered first, so its prompt cache keeps saving you quota."
                checked={form.sessionAffinity}
                onChange={(sessionAffinity) => set({ sessionAffinity })}
              />
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Forget a conversation after (seconds)" hint="Counted from its last message. Default 1800 (30 minutes).">
                  {(id) => (
                    <NumberInput
                      id={id}
                      min={60}
                      max={86400}
                      value={form.sessionAffinityTtlSec}
                      onChange={(sessionAffinityTtlSec) => set({ sessionAffinityTtlSec })}
                    />
                  )}
                </Field>
                <Field
                  label="Rate-limit cooldown (seconds)"
                  hint="How long to skip an account after a 429 before trying it again."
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

/** What pasted JSON is called in import results. */
const PASTED_FILENAME = 'pasted-auth.json';

interface AuthFile {
  filename: string;
  content: string;
}

/** Results name files, not positions, so two picks with one name have to be told apart. */
function withUniqueNames(current: AuthFile[], added: AuthFile[]): AuthFile[] {
  const used = new Set([PASTED_FILENAME, ...current.map((f) => f.filename)]);
  const renamed = added.map((file) => {
    let filename = file.filename;
    for (let n = 2; used.has(filename); n++) filename = file.filename.replace(/(\.json)?$/i, `-${n}$1`);
    used.add(filename);
    return { ...file, filename };
  });
  return [...current, ...renamed];
}

export function CliProxyImportDialog({
  hint,
  onClose,
}: {
  /** Which files to look for, from the tab this was opened on. */
  hint?: 'claude' | 'gpt';
  onClose: () => void;
}) {
  const { subscriptionGroups, providers, accounts, egress } = useRouterData();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [files, setFiles] = useState<AuthFile[]>([]);
  const [rawJson, setRawJson] = useState('');
  const [familyOverride, setFamilyOverride] = useState<'auto' | SubImportFamily>('auto');
  const [groupId, setGroupId] = useState<string>('auto');
  const [providerId, setProviderId] = useState<string>('auto');
  const [egressProfileId, setEgressProfileId] = useState<string>('none');
  const [importErrors, setImportErrors] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const handleFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(e.target.files ?? []);
    if (selected.length === 0) return;
    const loaded = await Promise.all(
      selected.map(async (f) => ({
        filename: f.name,
        content: await f.text(),
      }))
    );
    setFiles((prev) => withUniqueNames(prev, loaded));
    setImportErrors([]);
    e.target.value = '';
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const items = [...files];
    if (rawJson.trim()) {
      items.push({ filename: PASTED_FILENAME, content: rawJson.trim() });
    }
    if (items.length === 0) {
      toast.error('Select at least one CLIProxyAPI JSON file or paste JSON below.');
      return;
    }
    if (items.length > MAX_IMPORT) {
      toast.error(`That’s ${items.length} files. Import up to ${MAX_IMPORT} at a time.`);
      return;
    }

    setImportErrors([]);
    setSubmitting(true);
    try {
      const result = await api.importCliProxyAuth({
        items,
        familyOverride,
        ...(groupId !== 'auto' ? { groupId } : {}),
        ...(providerId !== 'auto' ? { providerId } : {}),
        ...(egressProfileId !== 'none' ? { egressProfileId } : {}),
      });
      await Promise.all([
        subscriptionGroups.refresh(),
        providers.refresh(),
        accounts.refresh(),
      ]);
      if (result.errors.length > 0) {
        const formatted = result.errors.map((err) => `${err.filename}: ${err.error}`);
        setImportErrors(formatted);
        // Keep only what failed, so trying again can't import the rest twice.
        const failed = new Set(result.errors.map((err) => err.filename));
        setFiles((prev) => prev.filter((f) => failed.has(f.filename)));
        if (!failed.has(PASTED_FILENAME)) setRawJson('');
        toast.warning(
          `Imported ${result.importedCount}. Only the ${result.errors.length} that failed ${result.errors.length === 1 ? 'is' : 'are'} still listed.`
        );
        return;
      }
      // Say where they landed: a Codex file picked on the Claude tab still goes to GPT.
      const families = [...new Set(result.imported.map((i) => i.family))];
      toast.success(
        `Imported ${families
          .map(
            (f) => `${result.imported.filter((i) => i.family === f).length} ${FAMILY_META[f].badge}`
          )
          .join(' and ')} ${result.importedCount === 1 ? 'account' : 'accounts'}`
      );
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.details.length > 0) {
        setImportErrors(err.details);
        toast.error(err.message);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        setImportErrors([message]);
        toast.error(message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Import CLIProxyAPI auth JSON</DialogTitle>
          <DialogDescription>
            Pick your{' '}
            {hint !== 'gpt' && <code>claude-*.json</code>}
            {!hint && ', '}
            {hint !== 'claude' && (
              <>
                <code>codex-*.json</code> or <code>chatgpt-*.json</code>
              </>
            )}{' '}
            files from CLIProxyAPI’s <code>auth-dir</code>. Claude and GPT accounts are told apart
            automatically, and each joins its own group.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <DialogBody className="grid gap-5">
            <div className="grid grid-cols-1 gap-2">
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
                className="h-auto min-h-20 border-dashed py-3 whitespace-normal"
                onClick={() => fileInputRef.current?.click()}
              >
                <FileJsonIcon className="size-5" />
                Choose{' '}
                {hint === 'claude' ? 'claude-*.json' : hint === 'gpt' ? 'codex-*.json / chatgpt-*.json' : '.json auth'}{' '}
                files (up to {MAX_IMPORT})
              </Button>
              {files.length > 0 && (
                <ul className="grid grid-cols-1 gap-1.5">
                  {files.map((f, idx) => (
                    <li
                      key={`${f.filename}-${idx}`}
                      className="flex min-w-0 items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 py-1.5 text-xs"
                    >
                      <span className="min-w-0 truncate font-mono">{f.filename}</span>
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
                  placeholder={`{"type":"${hint === 'gpt' ? 'codex' : 'claude'}","email":"sub1@example.com","access_token":"..."}`}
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
                    onValueChange={(v) => setFamilyOverride(v as 'auto' | SubImportFamily)}
                  >
                    <SelectTrigger id={id}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">Auto-detect from JSON / filename</SelectItem>
                      <SelectItem value="claude">Force Claude Subs</SelectItem>
                      <SelectItem value="gpt">Force GPT / Codex Subs</SelectItem>
                      <SelectItem value="opencode-go">Force OpenCode Go</SelectItem>
                      <SelectItem value="opendesign-go">Force OpenDesign Go</SelectItem>
                      <SelectItem value="vercel-token-pass">Force Vercel Token Pass</SelectItem>
                      <SelectItem value="cloudflare">Force Cloudflare Free</SelectItem>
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
                      <SelectItem value="auto">Automatic (the plan’s own group)</SelectItem>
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
            <p className="rounded-lg border bg-muted/30 px-3.5 py-2.5 text-xs text-pretty text-muted-foreground">
              Imported OAuth access tokens stop working on the expiry date set by Claude or OpenAI. DeepRoute
              can’t renew them, so import the file again when an account shows “Token expired”.
            </p>
            {importErrors.length > 0 && (
              <div
                role="alert"
                className="grid gap-1.5 rounded-lg border border-critical/40 bg-critical/10 px-3.5 py-2.5 text-xs text-critical"
              >
                <p className="font-medium">
                  {importErrors.length === 1
                    ? 'Import failed for 1 file:'
                    : `Import failed for ${importErrors.length} files:`}
                </p>
                <ul className="grid gap-1 font-mono text-[11px] break-all">
                  {importErrors.map((msg, i) => (
                    <li key={i}>{msg}</li>
                  ))}
                </ul>
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              <UploadIcon /> {submitting ? 'Importing…' : 'Import subscriptions'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const BULK_ENDPOINTS: Record<SubImportFamily, string> = {
  'vercel-token-pass': 'https://ai-gateway.vercel.sh/v1',
  cloudflare: 'https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/v1',
  'opencode-go': 'https://opencode.ai/zen/go/v1',
  'opendesign-go': 'https://amr-link.open-design.ai/v1',
  claude: 'https://api.anthropic.com/v1',
  gpt: 'https://api.openai.com/v1',
};

export function BulkKeysImportDialog({
  initialFamily,
  onClose,
}: {
  initialFamily: SubImportFamily;
  onClose: () => void;
}) {
  const { subscriptionGroups, providers, accounts, egress } = useRouterData();
  const [busy, run] = useAction();

  const [family, setFamily] = useState<SubImportFamily>(initialFamily);
  const [keysText, setKeysText] = useState('');
  const [rpdLimit, setRpdLimit] = useState<number>(initialFamily === 'cloudflare' ? 650 : 0);
  const [groupId, setGroupId] = useState<string>('auto');
  const [providerId, setProviderId] = useState<string>('auto');
  const [egressProfileId, setEgressProfileId] = useState<string>('none');

  const isCloudflare = family === 'cloudflare';
  const familyGroups = subscriptionGroups.data?.filter((g) => g.family === family) ?? [];

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const lines = keysText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));

    const entries = lines
      .map((line) => {
        if (isCloudflare) {
          // Support "Label | accountId | apiToken", "accountId | apiToken", or whitespace/comma separated
          const parts = line
            .split(line.includes('|') ? '|' : line.includes(',') ? ',' : /\s+/)
            .map((p) => p.trim())
            .filter(Boolean);
          if (parts.length >= 3) {
            return { label: parts[0], externalAccountId: parts[1], apiKey: parts[2]! };
          }
          if (parts.length === 2) {
            return { externalAccountId: parts[0], apiKey: parts[1]! };
          }
          return { apiKey: line };
        }
        // Support "Label | key", "Label: key", or raw key per line
        const pipeIdx = line.indexOf('|');
        if (pipeIdx > 0) {
          return {
            label: line.slice(0, pipeIdx).trim(),
            apiKey: line.slice(pipeIdx + 1).trim(),
          };
        }
        const colonIdx = line.indexOf(':');
        if (
          colonIdx > 0 &&
          !line.slice(0, colonIdx).includes(' ') &&
          line.slice(colonIdx + 1).trim().length > 6
        ) {
          return {
            label: line.slice(0, colonIdx).trim(),
            apiKey: line.slice(colonIdx + 1).trim(),
          };
        }
        return { apiKey: line };
      })
      .filter((entry) => entry.apiKey.length > 0);

    if (entries.length === 0) {
      toast.error(
        isCloudflare
          ? 'Paste at least one Cloudflare account line: accountId | apiToken'
          : 'Paste at least one API key (one per line).'
      );
      return;
    }
    if (entries.length > MAX_IMPORT) {
      toast.error(`That’s ${entries.length} accounts. Add up to ${MAX_IMPORT} at a time.`);
      return;
    }

    const ok = await run(async () => {
      const res = await api.importSubscriptionKeys({
        family,
        entries:
          family === 'claude' || family === 'gpt'
            ? entries.map((en) => ({ ...en, authType: detectAuthType(en.apiKey) ?? 'api-key' }))
            : entries,
        ...(groupId !== 'auto' ? { groupId } : {}),
        ...(providerId !== 'auto' ? { providerId } : {}),
        ...(egressProfileId !== 'none' ? { egressProfileId } : {}),
        ...(rpdLimit > 0 ? { rpdLimit } : {}),
      });
      await Promise.all([subscriptionGroups.refresh(), providers.refresh(), accounts.refresh()]);
      toast.success(
        `Added ${plural(res.importedCount, 'account')} to ${FAMILY_META[family].label}`
      );
    });
    if (ok) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Bulk-add {FAMILY_META[family].label} accounts</DialogTitle>
          <DialogDescription>
            {isCloudflare ? (
              <>
                Pool multiple free Cloudflare Workers AI accounts (10,000 Neurons/day each, resets
                00:00 UTC). Paste one per line as <code>accountId | apiToken</code> or{' '}
                <code>Label | accountId | apiToken</code>.
              </>
            ) : (
              <>
                Paste one API key per line (optionally <code>Account Name | sk-...</code>).
                They join a group that uses the first account until it hits a limit, then the next. The
                provider and group are set up for you if they’re missing.
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <DialogBody className="grid gap-5">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Subscription plan">
                {(id) => (
                  <Select
                    value={family}
                    onValueChange={(v) => {
                      const next = v as SubImportFamily;
                      setFamily(next);
                      // The picked group may belong to the plan being left.
                      setGroupId('auto');
                      setRpdLimit(next === 'cloudflare' ? 650 : 0);
                    }}
                  >
                    <SelectTrigger id={id}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="vercel-token-pass">Vercel Token Pass (ai-gateway.vercel.sh/v1)</SelectItem>
                      <SelectItem value="cloudflare">Cloudflare Free (10k Neurons/day each)</SelectItem>
                      <SelectItem value="opencode-go">OpenCode Go (opencode.ai/zen/go/v1)</SelectItem>
                      <SelectItem value="opendesign-go">OpenDesign Go (amr-link.open-design.ai/v1)</SelectItem>
                      <SelectItem value="claude">Claude Subs (api.anthropic.com/v1)</SelectItem>
                      <SelectItem value="gpt">GPT / Codex Subs (api.openai.com/v1)</SelectItem>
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
                      <SelectItem value="auto">Automatic (the plan’s own group)</SelectItem>
                      {familyGroups.map((g) => (
                        <SelectItem key={g.id} value={g.id}>
                          {g.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
            </div>

            <Field
              label={
                isCloudflare
                  ? `Cloudflare Accounts (accountId | apiToken per line, up to ${MAX_IMPORT})`
                  : `API keys (one account per line, up to ${MAX_IMPORT})`
              }
              hint={
                isCloudflare
                  ? 'Find your 32-hex Account ID in the Cloudflare Workers AI dashboard and create a Workers AI Read/Edit API token. Format: accountId | apiToken or Label | accountId | apiToken.'
                  : 'Formats accepted: raw key, or Label | key (e.g. Go Sub 1 | sk-...). Lines starting with # are ignored.'
              }
            >
              {(id) => (
                <Textarea
                  id={id}
                  required
                  className="min-h-36 font-mono text-xs"
                  placeholder={
                    isCloudflare
                      ? `CF Personal | 0123456789abcdef0123456789abcdef | cf_api_token_1\nCF Alt | fedcba9876543210fedcba9876543210 | cf_api_token_2`
                      : family === 'vercel-token-pass'
                        ? `Vercel Team 1 | vck_...\nVercel Team 2 | vck_...`
                        : family === 'claude'
                          ? `Claude 1 | sk-ant-...\nClaude 2 | sk-ant-...`
                          : family === 'gpt'
                            ? `GPT 1 | sk-...\nGPT 2 | sk-...`
                            : `Go Sub 1 | sk-...\nGo Sub 2 | sk-...`
                  }
                  value={keysText}
                  onChange={(e) => setKeysText(e.target.value)}
                />
              )}
            </Field>

            {isCloudflare && (
              <Field
                label="Daily request cap per CF account (RPD, optional)"
                hint="Default 650/day keeps each free account safely inside ~10,000 Neurons/day (~687 calls/day on Gemma 4 26B) before spilling to the next CF account. Leave blank for no local cap."
              >
                {(id) => (
                  <NumberInput
                    id={id}
                    min={0}
                    max={100000}
                    placeholder="Unlimited (rely on CF 429)"
                    value={rpdLimit}
                    onChange={setRpdLimit}
                  />
                )}
              </Field>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Upstream provider (optional)">
                {(id) => (
                  <Select value={providerId} onValueChange={setProviderId}>
                    <SelectTrigger id={id}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">Auto ({BULK_ENDPOINTS[family]})</SelectItem>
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
              <PlusIcon /> Add &amp; group accounts
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
