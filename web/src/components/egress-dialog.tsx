import { useState, type FormEvent } from 'react';
import type { EgressKind, EgressProfile } from '@deeproute/shared';
import { useRouterData } from '@/components/router-data';
import { Field, SwitchField } from '@/components/shared';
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
import { Textarea } from '@/components/ui/textarea';
import { useAction } from '@/hooks/use-action';
import { api, type EgressInput, type HostInterface } from '@/lib/api';

export const EGRESS_KINDS: Record<EgressKind, { label: string; hint: string }> = {
  direct: { label: 'Direct', hint: 'Uses the host’s default network route.' },
  'bind-ip': {
    label: 'Local IP or VPN interface',
    hint: 'Sends from one address on this machine, such as a VPN tunnel.',
  },
  'http-proxy': {
    label: 'HTTP/HTTPS proxy',
    hint: 'For example a Gluetun or other VPN container’s proxy port.',
  },
  'socks5-proxy': { label: 'SOCKS5 proxy', hint: 'Use socks5h:// to resolve DNS through the proxy too.' },
};

const PROXY = {
  'http-proxy': { placeholder: 'http://127.0.0.1:8888', pattern: 'https?://.+' },
  'socks5-proxy': { placeholder: 'socks5h://127.0.0.1:1080', pattern: 'socks[45]?[ah]?://.+' },
};

export function EgressDialog({
  profile,
  initial,
  interfaces,
  onClose,
}: {
  profile?: EgressProfile;
  initial?: Partial<EgressInput>;
  interfaces: HostInterface[];
  onClose: () => void;
}) {
  const { egress, accounts } = useRouterData();
  const [form, setForm] = useState<EgressInput>(() => ({
    name: profile?.name ?? '',
    kind: profile?.kind ?? 'bind-ip',
    proxyUrl: profile?.proxyUrl ?? null,
    bindIp: profile?.bindIp ?? null,
    region: profile?.region ?? null,
    notes: profile?.notes ?? null,
    enabled: profile?.enabled ?? true,
    ...initial,
  }));
  const [busy, run] = useAction();
  const set = (patch: Partial<EgressInput>) => setForm((f) => ({ ...f, ...patch }));
  const usesProxy = form.kind === 'http-proxy' || form.kind === 'socks5-proxy';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const input: EgressInput = {
      ...form,
      name: form.name.trim(),
      proxyUrl: usesProxy ? (form.proxyUrl?.trim() ?? null) : null,
      bindIp: form.kind === 'bind-ip' ? (form.bindIp?.trim() ?? null) : null,
      region: form.region?.trim() || null,
      notes: form.notes?.trim() || null,
    };
    const ok = await run(
      async () => {
        if (profile) await api.updateEgress(profile.id, input);
        else await api.createEgress(input);
        await Promise.all([egress.refresh(), accounts.refresh()]);
      },
      profile ? 'Egress saved' : 'Egress added'
    );
    if (ok) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{profile ? `Edit ${profile.name}` : 'Add egress'}</DialogTitle>
          <DialogDescription>One way for requests to leave this machine.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <DialogBody className="grid gap-4">
            <Field label="Kind" hint={EGRESS_KINDS[form.kind].hint}>
              {(id) => (
                <Select value={form.kind} onValueChange={(v) => set({ kind: v as EgressKind })}>
                  <SelectTrigger id={id}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(EGRESS_KINDS).map(([kind, { label }]) => (
                      <SelectItem key={kind} value={kind}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>

            {form.kind === 'bind-ip' && (
              <>
                {interfaces.length > 0 && (
                  <Field label="Interface on this machine">
                    {(id) => (
                      <Select
                        value={interfaces.some((i) => i.address === form.bindIp) ? (form.bindIp ?? '') : ''}
                        onValueChange={(bindIp) => set({ bindIp })}
                      >
                        <SelectTrigger id={id}>
                          <SelectValue placeholder="Pick one to fill in the address" />
                        </SelectTrigger>
                        <SelectContent>
                          {interfaces.map((i) => (
                            <SelectItem key={`${i.name}-${i.address}`} value={i.address}>
                              {i.name} · {i.address}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </Field>
                )}
                <Field
                  label="Bind address"
                  hint="An IP, or an interface name like wg0 if its address changes."
                >
                  {(id) => (
                    <Input
                      id={id}
                      required
                      className="font-mono text-[13px]"
                      placeholder="10.8.0.2"
                      value={form.bindIp ?? ''}
                      onChange={(e) => set({ bindIp: e.target.value })}
                    />
                  )}
                </Field>
              </>
            )}

            {(form.kind === 'http-proxy' || form.kind === 'socks5-proxy') && (
              <Field label="Proxy URL" hint="Put the login in the URL if it needs one: user:password@host">
                {(id) => (
                  <Input
                    id={id}
                    required
                    className="font-mono text-[13px]"
                    title={`Looks like ${PROXY[form.kind as keyof typeof PROXY].placeholder}`}
                    {...PROXY[form.kind as keyof typeof PROXY]}
                    value={form.proxyUrl ?? ''}
                    onChange={(e) => set({ proxyUrl: e.target.value })}
                  />
                )}
              </Field>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Name">
                {(id) => (
                  <Input
                    id={id}
                    required
                    maxLength={120}
                    placeholder="Mullvad Tokyo"
                    value={form.name}
                    onChange={(e) => set({ name: e.target.value })}
                  />
                )}
              </Field>
              <Field label="Region (optional)">
                {(id) => (
                  <Input
                    id={id}
                    placeholder="jp-tyo"
                    value={form.region ?? ''}
                    onChange={(e) => set({ region: e.target.value })}
                  />
                )}
              </Field>
            </div>
            <Field label="Notes (optional)">
              {(id) => (
                <Textarea id={id} value={form.notes ?? ''} onChange={(e) => set({ notes: e.target.value })} />
              )}
            </Field>
            <SwitchField label="Egress on" checked={form.enabled} onChange={(enabled) => set({ enabled })} />
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {profile ? 'Save egress' : 'Add egress'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
