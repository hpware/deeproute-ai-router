import { useMemo, useState, type FormEvent } from 'react';
import {
  DEFAULT_RATE_LIMITS,
  type Account,
  type Provider,
  type ProviderPresetDefinition,
  type SubscriptionFamily,
} from '@deeproute/shared';
import { toast } from 'sonner';
import { LimitsFields } from '@/components/limits-fields';
import { SimpleModelPicker, useRefreshModels } from '@/components/model-picker';
import { providerFromPreset } from '@/components/provider-dialog';
import { useRouterData } from '@/components/router-data';
import { Field, fromPairs, NumberInput, PairEditor, Section, SwitchField, toPairs } from '@/components/shared';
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useAction } from '@/hooks/use-action';
import { useActiveTier } from '@/hooks/use-active-tier';
import { api, type AccountInput } from '@/lib/api';
import { upstreamModelIds } from '@/lib/models';
import { detectAuthType, type AuthType } from '@/lib/provider-kinds';
import { formatLimits, starterTier, tierLimits } from '@/lib/tiers';

const NO_PIN = 'none';
const CHATGPT_ID_HEADER = 'ChatGPT-Account-Id';

const PLAN_NAMES: Partial<Record<Provider['preset'], string>> = { anthropic: 'Claude', openai: 'GPT' };

type AccountDialogProps = {
  account?: Account;
  /** Offers a new account to this family's routing group, when there is one. */
  joinFamily?: SubscriptionFamily;
  onClose: () => void;
  onSaved?: () => void;
} & (
  | { provider: Provider; pendingPreset?: undefined }
  /** No provider yet: it is created on save, so cancelling leaves nothing behind. */
  | { provider?: undefined; pendingPreset: ProviderPresetDefinition }
);

export function AccountDialog({
  provider,
  pendingPreset,
  account,
  joinFamily,
  onClose,
  onSaved,
}: AccountDialogProps) {
  const { accounts, egress, presets, providers, subscriptionGroups } = useRouterData();
  const refreshModels = useRefreshModels();
  const [target] = useState(() =>
    pendingPreset ? providerFromPreset(pendingPreset, providers.data ?? []) : provider
  );
  // The prop is a snapshot from when the dialog opened; a refresh lands in the shared list.
  const liveProvider = providers.data?.find((p) => p.id === provider?.id) ?? target;
  const models = useMemo(() => upstreamModelIds(liveProvider), [liveProvider]);
  const siblings = accounts.data?.filter((a) => a.providerId === provider?.id).length ?? 0;
  const [label, setLabel] = useState(
    account?.label ?? `${PLAN_NAMES[target.preset] ?? target.name} #${siblings + 1}`
  );
  const [apiKey, setApiKey] = useState('');
  const [externalAccountId, setExternalAccountId] = useState(account?.externalAccountId ?? '');
  const [clearApiKey, setClearApiKey] = useState(false);
  const isPlanAccount = target.preset in PLAN_NAMES || account?.authType === 'oauth-sub';
  const [accountEmail, setAccountEmail] = useState(account?.accountEmail ?? '');
  const [authType, setAuthType] = useState<AuthType>(account?.authType ?? 'api-key');
  const needsChatGptId = target.preset === 'openai' && authType === 'oauth-sub';
  const needsExternalAccountId =
    target.preset === 'cloudflare' || target.baseUrl.includes('{accountId}');
  const [egressId, setEgressId] = useState(account?.egressProfileId ?? NO_PIN);
  const [modelOverride, setModelOverride] = useState(account?.modelOverride ?? '');
  const [priority, setPriority] = useState(account?.priority ?? 10);
  const [weight, setWeight] = useState(account?.weight ?? 1);
  const [enabled, setEnabled] = useState(account?.enabled ?? true);
  const [headers, setHeaders] = useState(() => toPairs(account?.customHeaders ?? {}));
  const tierPresets =
    (pendingPreset ?? presets.data?.find((p) => p.preset === target.preset))?.tierPresets ?? [];
  const [limits, setLimits] = useState(() => {
    if (account) return account.limits;
    if (target.isLocal) return { ...DEFAULT_RATE_LIMITS, maxConcurrency: 1 };
    const tier = starterTier(tierPresets, target);
    return tier ? tierLimits(tier) : DEFAULT_RATE_LIMITS;
  });
  const [activeTier, setActiveTier] = useActiveTier(tierPresets, limits, liveProvider.category);
  const providerCaps = formatLimits(liveProvider.limits);
  const group =
    joinFamily && !account ? subscriptionGroups.data?.find((g) => g.family === joinFamily) : undefined;
  const [joinGroup, setJoinGroup] = useState(true);
  const [busy, run] = useAction();

  /** Undoes the provider if the account is refused, so a failed save leaves nothing behind either. */
  const createAccount = async (input: Omit<AccountInput, 'providerId'>): Promise<Account> => {
    if (provider) return api.createAccount({ ...input, providerId: provider.id });
    const created = await api.createProvider(target);
    try {
      return await api.createAccount({ ...input, providerId: created.id });
    } catch (err) {
      await api.deleteProvider(created.id).catch(() => undefined);
      throw err;
    }
  };

  const addToGroup = async (groupId: string, accountId: string) => {
    try {
      // The shared list can be seconds old, and this replaces every member.
      const current = (await api.subscriptionGroups()).find((g) => g.id === groupId);
      if (!current) throw new Error('that group was deleted');
      await api.updateSubscriptionGroup(groupId, { accountIds: [...current.accountIds, accountId] });
    } catch (err) {
      // The account itself is saved, so don't fail the form and invite a duplicate.
      toast.warning(
        `Account added, but it couldn’t join ${group?.name ?? 'its group'}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const newKey = apiKey.trim();
    const customHeaders = fromPairs(headers);
    const externalId = externalAccountId.trim() || null;
    // ChatGPT tokens only work with this header, so it follows the field above.
    if (needsChatGptId && externalId !== (account?.externalAccountId ?? null)) {
      for (const name of Object.keys(customHeaders)) {
        if (name.toLowerCase() === CHATGPT_ID_HEADER.toLowerCase()) delete customHeaders[name];
      }
      if (externalId) customHeaders[CHATGPT_ID_HEADER] = externalId;
    }
    const input = {
      label: label.trim(),
      externalAccountId: externalId,
      egressProfileId: egressId === NO_PIN ? null : egressId,
      customHeaders,
      modelOverride: modelOverride.trim() || null,
      priority,
      weight,
      enabled,
      limits,
      ...(isPlanAccount ? { authType, accountEmail: accountEmail.trim() || null } : {}),
      // A stored expiry belongs to the old token.
      ...(newKey ? { apiKey: newKey, tokenExpiresAt: null } : {}),
    };
    const ok = await run(
      async () => {
        if (account) {
          await api.updateAccount(account.id, { ...input, clearApiKey });
        } else {
          const created = await createAccount(input);
          if (group && joinGroup) await addToGroup(group.id, created.id);
          await Promise.all([providers.refresh(), subscriptionGroups.refresh()]);
        }
        await accounts.refresh();
      },
      account ? 'Account saved' : 'Account added'
    );
    if (!ok) return;
    onClose();
    onSaved?.();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{account ? `Edit ${account.label}` : 'Add account'}</DialogTitle>
          <DialogDescription>
            {target.name} · <span className="font-mono text-xs">{target.baseUrl}</span>
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <DialogBody className="grid gap-6">
            <Section title="Account">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Label" hint="Shown in logs and response headers.">
                  {(id) => (
                    <Input
                      id={id}
                      required
                      maxLength={120}
                      value={label}
                      onChange={(e) => setLabel(e.target.value)}
                    />
                  )}
                </Field>
                {isPlanAccount && (
                  <>
                    <Field label="Account email (optional)" hint="Tells your accounts apart. Never sent upstream.">
                      {(id) => (
                        <Input
                          id={id}
                          maxLength={160}
                          autoComplete="off"
                          placeholder="alice@example.com"
                          value={accountEmail}
                          onChange={(e) => setAccountEmail(e.target.value)}
                        />
                      )}
                    </Field>
                    <Field label="Credential type" hint="Picked for you when you paste a key it recognizes.">
                      {(id) => (
                        <Select value={authType} onValueChange={(v) => setAuthType(v as AuthType)}>
                          <SelectTrigger id={id}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="api-key">API key</SelectItem>
                            <SelectItem value="oauth-sub">OAuth / Subscription token</SelectItem>
                          </SelectContent>
                        </Select>
                      )}
                    </Field>
                  </>
                )}
                <Field
                  label={isPlanAccount && authType === 'oauth-sub' ? 'Access token' : 'API key'}
                  hint={
                    account?.hasApiKey ? (
                      <>
                        Stored: <span className="font-mono">{account.apiKeyMasked}</span>. Leave empty to keep it.
                      </>
                    ) : target.isLocal ? (
                      'Local servers usually need none.'
                    ) : undefined
                  }
                >
                  {(id) => (
                    <Input
                      id={id}
                      type="password"
                      autoComplete="off"
                      className="font-mono text-[13px]"
                      placeholder={account?.hasApiKey ? 'Paste a new key to replace it' : 'Paste the key'}
                      disabled={clearApiKey}
                      value={apiKey}
                      onChange={(e) => {
                        setApiKey(e.target.value);
                        const detected = isPlanAccount && detectAuthType(e.target.value.trim());
                        if (detected) setAuthType(detected);
                      }}
                    />
                  )}
                </Field>
                {needsExternalAccountId && (
                  <Field
                    label={target.preset === 'cloudflare' ? 'Cloudflare Account ID' : 'Provider Account ID'}
                    hint="Replaces {accountId} in this provider's Base URL so each account uses its own endpoint."
                    className="sm:col-span-2"
                  >
                    {(id) => (
                      <Input
                        id={id}
                        required
                        maxLength={120}
                        pattern={target.preset === 'cloudflare' ? '[0-9a-fA-F]{32}' : '[A-Za-z0-9_\\-]+'}
                        title={
                          target.preset === 'cloudflare'
                            ? '32-character hexadecimal Cloudflare Account ID'
                            : 'Letters, numbers, hyphens, and underscores only'
                        }
                        className="font-mono text-[13px]"
                        placeholder="e.g. 023e105f4ecef8ad9ca31a8372d0c353"
                        value={externalAccountId}
                        onChange={(e) => setExternalAccountId(e.target.value)}
                      />
                    )}
                  </Field>
                )}
                {needsChatGptId && (
                  <Field
                    label="ChatGPT account ID (optional)"
                    hint={
                      <>
                        Sent as <span className="font-mono">{CHATGPT_ID_HEADER}</span>. It’s{' '}
                        <span className="font-mono">account_id</span> in your Codex auth file.
                      </>
                    }
                    className="sm:col-span-2"
                  >
                    {(id) => (
                      <Input
                        id={id}
                        maxLength={120}
                        pattern="[A-Za-z0-9_\-]+"
                        title="Letters, numbers, hyphens, and underscores only"
                        className="font-mono text-[13px]"
                        value={externalAccountId}
                        onChange={(e) => setExternalAccountId(e.target.value)}
                      />
                    )}
                  </Field>
                )}
                {account?.hasApiKey && (
                  <label className="flex items-center gap-2 text-[13px] sm:col-start-2">
                    <Checkbox
                      checked={clearApiKey}
                      onCheckedChange={(v) => setClearApiKey(v === true)}
                    />
                    Remove the stored key
                  </label>
                )}
              </div>
              {group && (
                <label className="flex items-start gap-2 text-[13px]">
                  <Checkbox
                    className="mt-0.5"
                    checked={joinGroup}
                    onCheckedChange={(v) => setJoinGroup(v === true)}
                  />
                  <span className="min-w-0 wrap-anywhere">
                    Also add to <span className="font-medium">{group.name}</span>
                    <span className="block text-xs text-muted-foreground">
                      Virtual APIs that use this group can then route to the account.
                    </span>
                  </span>
                </label>
              )}
            </Section>

            <Section title="Routing">
              <div className="grid gap-4 sm:grid-cols-2">
                {!target.isLocal && (
                  <Field
                    label="Send through"
                    hint={
                      egressId === 'egress_direct'
                        ? 'If a route has a rotation pool, the pool is used instead of the host IP.'
                        : 'Pin this account to one IP, VPN or proxy so its traffic always leaves the same way.'
                    }
                    className="sm:col-span-2"
                  >
                    {(id) => (
                      <Select value={egressId} onValueChange={setEgressId}>
                        <SelectTrigger id={id}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NO_PIN}>Not pinned (route’s rotation pool, or host IP)</SelectItem>
                          {egress.data?.map((e) => (
                            <SelectItem key={e.id} value={e.id}>
                              {e.name}
                              {e.lastObservedIp ? ` · ${e.lastObservedIp}` : ''}
                              {e.enabled ? '' : ' (off)'}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </Field>
                )}
                <Field label="Priority" hint="Lower goes first with priority failover.">
                  {(id) => (
                    <NumberInput
                      id={id}
                      value={priority}
                      max={1000}
                      placeholder="0"
                      onChange={setPriority}
                    />
                  )}
                </Field>
                <Field label="Weight" hint="Default share when a route picks accounts automatically.">
                  {(id) => <NumberInput id={id} value={weight} min={1} max={1000} onChange={setWeight} />}
                </Field>
                <Field
                  label="Model override"
                  className="sm:col-span-2"
                  hint="Always use this model ID here, whatever the client asks for."
                >
                  {(id) => (
                    <SimpleModelPicker
                      id={id}
                      placeholder="As requested"
                      clearLabel="As requested"
                      value={modelOverride}
                      onChange={setModelOverride}
                      models={models}
                      defaultModel={liveProvider.defaultModel}
                      onRefresh={provider && (() => refreshModels(provider.id))}
                    />
                  )}
                </Field>
              </div>
            </Section>

            <Section
              title="Limits"
              description={
                target.isLocal
                  ? 'Keep “Max at once” at 1 or 2 so a single GPU doesn’t run out of memory.'
                  : 'Set these just under the provider’s own limits. The router moves to the next account instead of hitting a 429.'
              }
            >
              <LimitsFields
                value={limits}
                onChange={setLimits}
                tierPresets={tierPresets}
                activeTier={activeTier}
                onSelectTier={setActiveTier}
              />
              {providerCaps && !target.isLocal && (
                <p className="text-xs text-pretty text-muted-foreground">
                  {target.name} also has a provider-wide lock of{' '}
                  <span className="font-medium text-foreground tabular-nums">{providerCaps}</span>, shared by all of
                  its accounts. Raise it by editing the provider if this account’s plan allows more.
                </p>
              )}
            </Section>

            <Section title="Extra headers" description="Added on top of the provider’s headers for this account only.">
              <PairEditor
                pairs={headers}
                onChange={setHeaders}
                keyLabel="Header"
                valueLabel="Value"
                addLabel="Add header"
              />
            </Section>

            <SwitchField
              label="Account on"
              hint="Off keeps the settings but sends no traffic here."
              checked={enabled}
              onChange={setEnabled}
            />
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {account ? 'Save account' : 'Add account'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
