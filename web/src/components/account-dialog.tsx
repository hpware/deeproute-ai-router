import { useMemo, useState, type FormEvent } from 'react';
import { DEFAULT_RATE_LIMITS, type Account, type Provider } from '@deeproute/shared';
import { LimitsFields } from '@/components/limits-fields';
import { SimpleModelPicker, useRefreshModels } from '@/components/model-picker';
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
import { api } from '@/lib/api';
import { upstreamModelIds } from '@/lib/models';
import { detectAuthType, type AuthType } from '@/lib/provider-kinds';
import { formatLimits } from '@/lib/tiers';

const NO_PIN = 'none';
const CHATGPT_ID_HEADER = 'ChatGPT-Account-Id';

const PLAN_NAMES: Partial<Record<Provider['preset'], string>> = { anthropic: 'Claude', openai: 'GPT' };

export function AccountDialog({
  provider,
  account,
  onClose,
  onSaved,
}: {
  provider: Provider;
  account?: Account;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { accounts, egress, presets, providers } = useRouterData();
  const refreshModels = useRefreshModels();
  // The prop is a snapshot from when the dialog opened; a refresh lands in the shared list.
  const liveProvider = providers.data?.find((p) => p.id === provider.id) ?? provider;
  const models = useMemo(() => upstreamModelIds(liveProvider), [liveProvider]);
  const siblings = accounts.data?.filter((a) => a.providerId === provider.id).length ?? 0;
  const [label, setLabel] = useState(
    account?.label ?? `${PLAN_NAMES[provider.preset] ?? provider.name} #${siblings + 1}`
  );
  const [apiKey, setApiKey] = useState('');
  const [externalAccountId, setExternalAccountId] = useState(account?.externalAccountId ?? '');
  const [clearApiKey, setClearApiKey] = useState(false);
  const isPlanAccount = provider.preset in PLAN_NAMES || account?.authType === 'oauth-sub';
  const [accountEmail, setAccountEmail] = useState(account?.accountEmail ?? '');
  const [authType, setAuthType] = useState<AuthType>(account?.authType ?? 'api-key');
  const needsChatGptId = provider.preset === 'openai' && authType === 'oauth-sub';
  const needsExternalAccountId =
    provider.preset === 'cloudflare' || provider.baseUrl.includes('{accountId}');
  const [egressId, setEgressId] = useState(account?.egressProfileId ?? NO_PIN);
  const [modelOverride, setModelOverride] = useState(account?.modelOverride ?? '');
  const [priority, setPriority] = useState(account?.priority ?? 10);
  const [weight, setWeight] = useState(account?.weight ?? 1);
  const [enabled, setEnabled] = useState(account?.enabled ?? true);
  const [headers, setHeaders] = useState(() => toPairs(account?.customHeaders ?? {}));
  const [limits, setLimits] = useState(
    account?.limits ?? { ...DEFAULT_RATE_LIMITS, maxConcurrency: provider.isLocal ? 1 : 0 }
  );
  const tierPresets = presets.data?.find((p) => p.preset === provider.preset)?.tierPresets ?? [];
  const [activeTier, setActiveTier] = useActiveTier(tierPresets, limits, liveProvider.category);
  const providerCaps = formatLimits(liveProvider.limits);
  const [busy, run] = useAction();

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
      providerId: provider.id,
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
        if (account) await api.updateAccount(account.id, { ...input, clearApiKey });
        else await api.createAccount(input);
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
            {provider.name} · <span className="font-mono text-xs">{provider.baseUrl}</span>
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
                    ) : provider.isLocal ? (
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
                    label={provider.preset === 'cloudflare' ? 'Cloudflare Account ID' : 'Provider Account ID'}
                    hint="Replaces {accountId} in this provider's Base URL so each account uses its own endpoint."
                    className="sm:col-span-2"
                  >
                    {(id) => (
                      <Input
                        id={id}
                        required
                        maxLength={120}
                        pattern={provider.preset === 'cloudflare' ? '[0-9a-fA-F]{32}' : '[A-Za-z0-9_\\-]+'}
                        title={
                          provider.preset === 'cloudflare'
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
            </Section>

            <Section title="Routing">
              <div className="grid gap-4 sm:grid-cols-2">
                {!provider.isLocal && (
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
                      onRefresh={() => refreshModels(provider.id)}
                    />
                  )}
                </Field>
              </div>
            </Section>

            <Section
              title="Limits"
              description={
                provider.isLocal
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
              {providerCaps && !provider.isLocal && (
                <p className="text-xs text-pretty text-muted-foreground">
                  {provider.name} also has a provider-wide lock of{' '}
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
