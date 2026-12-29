import { useEffect, useState, type FormEvent } from 'react';
import type { VpnProfile, VpnProtocol } from '@deeproute/shared';
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  FileCodeIcon,
  PlugIcon,
  PlusIcon,
  Trash2Icon,
  UnplugIcon,
} from 'lucide-react';
import { useRouterData } from '@/components/router-data';
import { ConfirmButton, CopyButton, Field } from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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
import { useResource } from '@/hooks/use-resource';
import { api, onAdminUnlocked, type VpnExport } from '@/lib/api';
import { maskProxyUrl, plural } from '@/lib/format';

const PROTOCOLS: Record<VpnProtocol, { label: string; hint: string }> = {
  wireguard: { label: 'WireGuard', hint: 'The router can connect it for you, next to your other tunnels.' },
  openvpn: { label: 'OpenVPN', hint: 'Runs in a Gluetun container. The router exports the compose file for it.' },
  'gluetun-proxy': { label: 'Gluetun container', hint: 'A VPN container that’s already running, with its HTTP proxy on.' },
};

const STATUS = {
  connected: { variant: 'good', icon: <CircleCheckIcon />, text: 'Connected' },
  error: { variant: 'critical', icon: <CircleAlertIcon />, text: 'Couldn’t connect' },
  disconnected: { variant: 'outline', icon: <CircleDashedIcon />, text: 'Disconnected' },
  saved: { variant: 'outline', icon: <CircleDashedIcon />, text: 'Saved' },
} as const;

/** `onChanged` runs after anything that can add or remove a network interface. */
export function VpnSection({ onChanged }: { onChanged: () => void }) {
  const { egress } = useRouterData();
  const vpns = useResource(api.vpnProfiles, 15_000);
  const reloadVpns = vpns.refresh;
  useEffect(() => onAdminUnlocked(() => void reloadVpns()), [reloadVpns]);
  const [adding, setAdding] = useState(false);
  const [exported, setExported] = useState<VpnExport | null>(null);

  const refresh = async () => {
    await Promise.all([vpns.refresh(), egress.refresh()]);
    onChanged();
  };

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>VPN profiles</CardTitle>
          <CardDescription>
            Paste a WireGuard or OpenVPN config and the router sets up an egress for it.
          </CardDescription>
        </div>
        <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
          <PlusIcon /> Add VPN
        </Button>
      </CardHeader>
      {vpns.data && vpns.data.length > 0 ? (
        <ul className="border-t">
          {vpns.data.map((vpn) => (
            <VpnRow key={vpn.id} vpn={vpn} onRefresh={refresh} onExport={setExported} />
          ))}
        </ul>
      ) : (
        <CardContent className="text-[13px] text-muted-foreground">
          {vpns.error ?? (vpns.data ? 'No VPN profiles yet.' : 'Loading…')}
        </CardContent>
      )}
      {adding && <VpnDialog onClose={() => setAdding(false)} onSaved={refresh} />}
      {exported && <ExportDialog data={exported} onClose={() => setExported(null)} />}
    </Card>
  );
}

function VpnRow({
  vpn,
  onRefresh,
  onExport,
}: {
  vpn: VpnProfile;
  onRefresh: () => Promise<void>;
  onExport: (data: VpnExport) => void;
}) {
  const { egress, accounts } = useRouterData();
  const [busy, run] = useAction();
  const status = STATUS[vpn.status];
  const linked = egress.data?.find((e) => e.id === vpn.egressProfileId);
  const pinned = accounts.data?.filter((a) => linked && a.egressProfileId === linked.id && !a.isLocal) ?? [];
  const facts = [vpn.region, vpn.tunnelIp, vpn.endpoint].filter(Boolean).join(' · ');

  // Connecting reports failure through the returned status, not an HTTP error.
  const connect = () =>
    run(async () => {
      await api.connectVpn(vpn.id);
      await onRefresh();
    });
  const disconnect = () =>
    run(async () => {
      await api.disconnectVpn(vpn.id);
      await onRefresh();
    }, `${vpn.name} disconnected`);

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-5 py-3 last:border-0">
      <div className="min-w-0 flex-1 basis-72">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{vpn.name}</span>
          <Badge variant="outline">{PROTOCOLS[vpn.protocol].label}</Badge>
          <Badge variant={status.variant}>
            {status.icon} {status.text}
          </Badge>
        </div>
        {facts && <p className="mt-1 font-mono text-xs break-all text-muted-foreground">{facts}</p>}
        <p className="mt-1 text-xs text-muted-foreground">
          {linked ? `Egress: ${linked.name}` : 'No egress uses this yet.'}
          {vpn.protocol === 'wireguard' && ` · ${vpn.interfaceName}, routing table ${vpn.routingTable}`}
        </p>
        {vpn.lastError && (
          <p className="mt-1 max-w-prose text-[13px] break-words text-critical">{vpn.lastError}</p>
        )}
      </div>
      <div className="flex items-center gap-1">
        {vpn.protocol === 'wireguard' &&
          (vpn.status === 'connected' ? (
            <Button variant="outline" size="sm" disabled={busy} onClick={disconnect}>
              <UnplugIcon /> Disconnect
            </Button>
          ) : (
            <Button variant="outline" size="sm" disabled={busy} onClick={connect}>
              <PlugIcon /> {busy ? 'Connecting…' : 'Connect'}
            </Button>
          ))}
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => run(async () => onExport(await api.exportVpn(vpn.id)))}
        >
          <FileCodeIcon /> Export
        </Button>
        <ConfirmButton
          variant="ghost"
          size="icon-sm"
          disabled={busy}
          aria-label={`Delete ${vpn.name}`}
          title={`Delete ${vpn.name}?`}
          description={
            linked
              ? `Its config is removed for good, and its egress “${linked.name}” is turned off. ${
                  pinned.length > 0
                    ? `${plural(pinned.length, 'account')} pinned to it will get no traffic until you re-pin ${
                        pinned.length === 1 ? 'it' : 'them'
                      }: ${pinned.map((a) => a.label).join(', ')}.`
                    : 'No accounts are pinned to it.'
                }`
              : 'Its config is removed for good.'
          }
          action="Delete VPN"
          onConfirm={() =>
            run(async () => {
              await api.deleteVpnProfile(vpn.id);
              await onRefresh();
            }, 'VPN deleted')
          }
        >
          <Trash2Icon />
        </ConfirmButton>
      </div>
    </li>
  );
}

function VpnDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => Promise<void> }) {
  const [protocol, setProtocol] = useState<VpnProtocol>('wireguard');
  const [name, setName] = useState('');
  const [config, setConfig] = useState('');
  const [region, setRegion] = useState('');
  const [provider, setProvider] = useState('');
  const [proxyUrl, setProxyUrl] = useState('');
  const [busy, run] = useAction();
  const proxied = protocol !== 'wireguard';
  const needsConfig = protocol !== 'gluetun-proxy';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const proxy = proxied ? proxyUrl.trim() : '';
    const ok = await run(async () => {
      await api.createVpnProfile({
        name: name.trim(),
        protocol,
        // The API wants some text even when the container holds the real config.
        rawConfig: needsConfig ? config : `HTTP proxy: ${maskProxyUrl(proxy)}`,
        region: region.trim() || null,
        providerHint: provider.trim() || null,
        proxyUrl: proxy || null,
        // OpenVPN never gets a local interface, so without a proxy there is nothing to send through.
        autoCreateEgress: protocol !== 'openvpn' || proxy !== '',
      });
      await onSaved();
    }, 'VPN added');
    if (ok) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add VPN</DialogTitle>
          <DialogDescription>The config, private key included, is stored on this machine.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <DialogBody className="grid gap-4">
            <Field label="Kind" hint={PROTOCOLS[protocol].hint}>
              {(id) => (
                <Select value={protocol} onValueChange={(v) => setProtocol(v as VpnProtocol)}>
                  <SelectTrigger id={id}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(PROTOCOLS).map(([value, { label }]) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Name">
                {(id) => (
                  <Input
                    id={id}
                    required
                    maxLength={120}
                    placeholder="Mullvad Tokyo"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                )}
              </Field>
              <Field label="Region (optional)">
                {(id) => (
                  <Input id={id} placeholder="jp-tyo" value={region} onChange={(e) => setRegion(e.target.value)} />
                )}
              </Field>
            </div>
            {needsConfig && (
              <Field
                label={protocol === 'wireguard' ? 'WireGuard config (.conf)' : 'OpenVPN config (.ovpn)'}
                hint={
                  protocol === 'wireguard'
                    ? 'PostUp, PreDown and other shell hooks are removed.'
                    : undefined
                }
              >
                {(id) => (
                  <div className="grid gap-2">
                    <Textarea
                      id={id}
                      required
                      rows={8}
                      maxLength={65_536}
                      spellCheck={false}
                      className="font-mono text-xs"
                      placeholder={protocol === 'wireguard' ? '[Interface]\nPrivateKey = …\nAddress = 10.66.0.2/32\n\n[Peer]\n…' : 'client\ndev tun\nremote …'}
                      value={config}
                      onChange={(e) => setConfig(e.target.value)}
                    />
                    <input
                      type="file"
                      accept=".conf,.ovpn,.txt"
                      aria-label="Load the config from a file"
                      className="text-xs text-muted-foreground file:mr-3 file:h-8 file:cursor-pointer file:rounded-md file:border file:border-input file:bg-transparent file:px-3 file:text-[13px] file:font-medium file:text-foreground"
                      onChange={async (e) => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        setConfig(await file.text());
                        if (!name) setName(file.name.replace(/\.[^.]+$/, ''));
                      }}
                    />
                  </div>
                )}
              </Field>
            )}
            {proxied && (
              <Field
                label={needsConfig ? 'Gluetun proxy URL (optional)' : 'Gluetun proxy URL'}
                hint={
                  needsConfig
                    ? 'Fill this in to create the egress now, or add it later once the container runs.'
                    : undefined
                }
              >
                {(id) => (
                  <Input
                    id={id}
                    required={!needsConfig}
                    pattern="https?://.+"
                    title="Looks like http://127.0.0.1:8888"
                    placeholder="http://127.0.0.1:8888"
                    className="font-mono text-[13px]"
                    value={proxyUrl}
                    onChange={(e) => setProxyUrl(e.target.value)}
                  />
                )}
              </Field>
            )}
            <Field label="VPN provider (optional)" hint="Gluetun’s name for it, used in the exported compose file.">
              {(id) => (
                <Input id={id} placeholder="mullvad" value={provider} onChange={(e) => setProvider(e.target.value)} />
              )}
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              Add VPN
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ExportDialog({ data, onClose }: { data: VpnExport; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Export {data.name}</DialogTitle>
          <DialogDescription>
            {data.wgQuickConfig
              ? 'The wg-quick file contains your private key. The compose service leaves a placeholder for it.'
              : 'Add this service to your compose file.'}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="grid gap-6">
          <CodeBlock title="Gluetun service for Docker Compose" code={data.gluetunComposeYaml} />
          {data.wgQuickConfig && (
            <CodeBlock
              title={`${data.interfaceName}.conf for wg-quick`}
              code={data.wgQuickConfig}
              shown={data.wgQuickConfig.replace(/^(\s*(?:PrivateKey|PresharedKey)\s*=\s*).+$/gim, '$1••••••••')}
            />
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/** `shown` hides secrets on screen; copying always gives the real text. */
function CodeBlock({ title, code, shown = code }: { title: string; code: string; shown?: string }) {
  return (
    <div className="min-w-0">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h3 className="text-[13px] font-medium">{title}</h3>
        <CopyButton text={code} label={`Copy ${title}`}>
          Copy
        </CopyButton>
      </div>
      <pre className="overflow-x-auto rounded-lg border bg-background p-4 font-mono text-xs leading-relaxed">
        {shown}
      </pre>
    </div>
  );
}
