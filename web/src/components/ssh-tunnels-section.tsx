import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import type { SshAuthMethod, SshTunnelProfile } from '@deeproute/shared';
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  KeyRoundIcon,
  LoaderCircleIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  TerminalIcon,
  Trash2Icon,
  UnplugIcon,
  UploadIcon,
} from 'lucide-react';
import { useRouterData } from '@/components/router-data';
import { ConfirmButton, CopyButton, Field, NumberInput, SwitchField } from '@/components/shared';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useAction } from '@/hooks/use-action';
import { useResource } from '@/hooks/use-resource';
import { api, onAdminUnlocked, type GeneratedSshKeypair, type SshTunnelInput } from '@/lib/api';
import { cn } from '@/lib/utils';

const STATUS = {
  connected: { variant: 'good', icon: <CircleCheckIcon />, text: 'Connected' },
  connecting: {
    variant: 'warning',
    icon: <LoaderCircleIcon className="animate-spin" />,
    text: 'Connecting',
  },
  error: { variant: 'critical', icon: <CircleAlertIcon />, text: 'Error' },
  disconnected: { variant: 'outline', icon: <CircleDashedIcon />, text: 'Disconnected' },
} as const;

export function SshTunnelsSection() {
  const { egress } = useRouterData();
  const tunnels = useResource(api.sshTunnels, 5000);
  const reloadTunnels = tunnels.refresh;
  useEffect(() => onAdminUnlocked(() => void reloadTunnels()), [reloadTunnels]);
  const [editing, setEditing] = useState<SshTunnelProfile | 'new' | null>(null);

  const refresh = async () => {
    await Promise.all([tunnels.refresh(), egress.refresh()]);
  };

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>SSH SOCKS5 tunnels</CardTitle>
          <CardDescription>
            Turn any remote VPS or jump host into a managed local SOCKS5 exit (
            <code className="font-mono text-xs">ssh -N -D 127.0.0.1:&lt;port&gt;</code>) with
            auto-reconnect and a linked <code className="font-mono text-xs">socks5h://</code> egress.
          </CardDescription>
        </div>
        <Button variant="outline" size="sm" onClick={() => setEditing('new')}>
          <PlusIcon /> Add SSH SOCKS5
        </Button>
      </CardHeader>

      {tunnels.data && tunnels.data.length > 0 ? (
        <ul className="border-t">
          {tunnels.data.map((tunnel) => (
            <SshTunnelRow
              key={tunnel.id}
              tunnel={tunnel}
              onRefresh={refresh}
              onEdit={() => setEditing(tunnel)}
            />
          ))}
        </ul>
      ) : (
        <CardContent className="text-[13px] text-muted-foreground">
          {tunnels.error ??
            (tunnels.data
              ? 'No SSH SOCKS5 tunnels yet. Add an SSH server to route AI traffic through its IP.'
              : 'Loading…')}
        </CardContent>
      )}

      {editing && (
        <SshTunnelDialog
          tunnel={editing === 'new' ? undefined : editing}
          onClose={() => setEditing(null)}
          onSaved={refresh}
        />
      )}
    </Card>
  );
}

function SshTunnelRow({
  tunnel,
  onRefresh,
  onEdit,
}: {
  tunnel: SshTunnelProfile;
  onRefresh: () => Promise<void>;
  onEdit: () => void;
}) {
  const { egress } = useRouterData();
  const [busy, run] = useAction();
  const status = STATUS[tunnel.status] ?? STATUS.disconnected;
  const linked = egress.data?.find((e) => e.id === tunnel.egressProfileId);

  const connect = () =>
    run(async () => {
      await api.connectSshTunnel(tunnel.id);
      await onRefresh();
    });

  const disconnect = () =>
    run(async () => {
      await api.disconnectSshTunnel(tunnel.id);
      await onRefresh();
    }, `${tunnel.name} disconnected`);

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-5 py-3 last:border-0">
      <div className="min-w-0 flex-1 basis-80">
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 font-medium wrap-anywhere">{tunnel.name}</span>
          <Badge variant="outline">
            <TerminalIcon />
            {tunnel.authMethod === 'password' ? 'Password' : 'SSH Key'}
          </Badge>
          <Badge variant={status.variant}>
            {status.icon} {status.text}
          </Badge>
          {tunnel.region && <Badge variant="outline">{tunnel.region}</Badge>}
          {tunnel.autoConnect && <Badge variant="outline">Auto-reconnect</Badge>}
        </div>
        <p className="mt-1 font-mono text-xs break-all text-muted-foreground">
          {tunnel.username}@{tunnel.host}:{tunnel.port} → {tunnel.socksUrl}
          {tunnel.proxyJump ? ` (via ${tunnel.proxyJump})` : ''}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          {linked ? (
            <>
              Egress: <span className="font-medium text-foreground">{linked.name}</span>
              {linked.lastObservedIp ? ` · Exit IP ${linked.lastObservedIp}` : ''}
            </>
          ) : (
            'No linked egress profile'
          )}
          {tunnel.pid ? ` · PID ${tunnel.pid}` : ''}
        </p>
        {tunnel.lastError && (
          <p className="mt-1 max-w-prose text-[13px] wrap-anywhere text-critical">{tunnel.lastError}</p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1">
        {tunnel.publicKey && (
          <CopyButton text={tunnel.publicKey} label="Copy SSH public key" variant="outline" size="sm">
            Pubkey
          </CopyButton>
        )}
        <CopyButton text={tunnel.commandPreview} label="Copy equivalent ssh -D command" />
        {tunnel.status === 'connected' || tunnel.status === 'connecting' ? (
          <Button variant="outline" size="sm" disabled={busy} onClick={disconnect}>
            <UnplugIcon /> Disconnect
          </Button>
        ) : (
          <Button variant="outline" size="sm" disabled={busy} onClick={connect}>
            <PlugIcon /> {busy ? 'Connecting…' : 'Connect'}
          </Button>
        )}
        <Button variant="outline" size="sm" disabled={busy} onClick={onEdit}>
          <PencilIcon /> Edit
        </Button>
        <ConfirmButton
          variant="ghost"
          size="icon-sm"
          disabled={busy}
          aria-label={`Delete ${tunnel.name}`}
          title={`Delete ${tunnel.name}?`}
          description={
            linked
              ? `Stops the SSH tunnel, deletes its credentials, and disables the linked egress “${linked.name}” so no pinned traffic leaks.`
              : 'Stops the SSH tunnel and deletes its credentials.'
          }
          action="Delete SSH tunnel"
          onConfirm={() =>
            run(async () => {
              await api.deleteSshTunnel(tunnel.id);
              await onRefresh();
            }, 'SSH tunnel deleted')
          }
        >
          <Trash2Icon />
        </ConfirmButton>
      </div>
    </li>
  );
}

function SshTunnelDialog({
  tunnel,
  onClose,
  onSaved,
}: {
  tunnel?: SshTunnelProfile;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [busy, run] = useAction();
  const [generating, runGenerate] = useAction();
  const keyFileRef = useRef<HTMLInputElement>(null);
  const keyTextRef = useRef<HTMLTextAreaElement>(null);
  const [keyMissing, setKeyMissing] = useState(false);
  const [generated, setGenerated] = useState<GeneratedSshKeypair | null>(null);

  const [form, setForm] = useState<SshTunnelInput>(() =>
    tunnel
      ? {
          name: tunnel.name,
          host: tunnel.host,
          port: tunnel.port,
          username: tunnel.username,
          authMethod: tunnel.authMethod,
          privateKey: '',
          publicKey: tunnel.publicKey ?? null,
          password: '',
          localPort: tunnel.localPort,
          proxyJump: tunnel.proxyJump,
          region: tunnel.region,
          autoConnect: tunnel.autoConnect,
          autoCreateEgress: true,
        }
      : {
          name: '',
          host: '',
          port: 22,
          username: 'root',
          authMethod: 'key',
          privateKey: '',
          publicKey: null,
          password: '',
          localPort: 0,
          proxyJump: null,
          region: null,
          autoConnect: true,
          autoCreateEgress: true,
          connectNow: true,
        }
  );

  const set = (patch: Partial<SshTunnelInput>) => {
    setKeyMissing(false);
    setForm((f) => ({ ...f, ...patch }));
  };

  const handleGenerateKeypair = () =>
    void runGenerate(async () => {
      const comment = form.name.trim() ? `deeproute-${form.name.trim()}` : 'deeproute-socks5';
      const pair = await api.generateSshKeypair(comment);
      setGenerated(pair);
      set({
        authMethod: 'key',
        privateKey: pair.privateKey,
        publicKey: pair.publicKey,
        ...(tunnel ? {} : { connectNow: false }),
      });
    }, 'Generated Ed25519 keypair — copy the public key to your server');

  const handleKeyUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setGenerated(null);
    set({ privateKey: text, publicKey: null });
    e.target.value = '';
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (form.authMethod === 'key' && !form.privateKey?.trim() && !tunnel?.hasPrivateKey) {
      setKeyMissing(true);
      keyTextRef.current?.focus();
      return;
    }
    // Secrets are left out unless one was entered for the chosen method, which keeps the saved ones.
    const { privateKey, publicKey, password, ...settings } = form;
    const payload: SshTunnelInput = {
      ...settings,
      name: form.name.trim(),
      host: form.host.trim(),
      username: form.username.trim(),
      proxyJump: form.proxyJump?.trim() || null,
      region: form.region?.trim() || null,
      ...(form.authMethod === 'key' && privateKey?.trim() ? { privateKey, publicKey } : {}),
      ...(form.authMethod === 'password' && password ? { password } : {}),
    };

    const ok = await run(
      async () => {
        if (tunnel) await api.updateSshTunnel(tunnel.id, { ...payload, localPort: payload.localPort || null });
        else await api.createSshTunnel(payload);
        await onSaved();
      },
      tunnel ? 'SSH SOCKS5 tunnel saved' : 'SSH SOCKS5 tunnel added'
    );
    if (ok) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{tunnel ? `Edit ${tunnel.name}` : 'Add SSH SOCKS5 tunnel'}</DialogTitle>
          <DialogDescription>
            Opens a managed <code className="font-mono text-xs">ssh -N -D</code> dynamic SOCKS5
            proxy on loopback and links it to a <code className="font-mono text-xs">socks5h://</code>{' '}
            egress profile.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <DialogBody className="grid gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Name">
                {(id) => (
                  <Input
                    id={id}
                    required
                    maxLength={120}
                    placeholder="Tokyo VPS Exit"
                    value={form.name}
                    onChange={(e) => set({ name: e.target.value })}
                  />
                )}
              </Field>
              <Field label="Region (optional)">
                {(id) => (
                  <Input
                    id={id}
                    maxLength={80}
                    placeholder="jp-tyo"
                    value={form.region ?? ''}
                    onChange={(e) => set({ region: e.target.value })}
                  />
                )}
              </Field>
            </div>

            <div className="grid gap-4 sm:grid-cols-[1fr_6rem]">
              <Field label="SSH host or IP">
                {(id) => (
                  <Input
                    id={id}
                    required
                    className="font-mono text-[13px]"
                    placeholder="203.0.113.10"
                    value={form.host}
                    onChange={(e) => set({ host: e.target.value })}
                  />
                )}
              </Field>
              <Field label="SSH port">
                {(id) => (
                  <NumberInput
                    id={id}
                    min={1}
                    max={65535}
                    value={form.port}
                    onChange={(port) => set({ port })}
                  />
                )}
              </Field>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Username">
                {(id) => (
                  <Input
                    id={id}
                    required
                    className="font-mono text-[13px]"
                    placeholder="root"
                    value={form.username}
                    onChange={(e) => set({ username: e.target.value })}
                  />
                )}
              </Field>
              <Field label="Authentication">
                {(id) => (
                  <Select
                    value={form.authMethod}
                    onValueChange={(v) => set({ authMethod: v as SshAuthMethod })}
                  >
                    <SelectTrigger id={id}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="key">SSH Private Key (recommended)</SelectItem>
                      <SelectItem value="password">Password (via sshpass)</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </Field>
            </div>

            {form.authMethod === 'key' ? (
              <Field
                label="SSH Private Key (PEM / OpenSSH)"
                hint={
                  tunnel?.hasPrivateKey
                    ? 'Leave blank to keep the currently saved private key.'
                    : 'Stored with 0600 permissions inside /data/ssh-keys and never shown again.'
                }
              >
                {(id) => (
                  <div className="grid gap-2">
                    <input
                      ref={keyFileRef}
                      type="file"
                      className="hidden"
                      onChange={(e) => void handleKeyUpload(e)}
                    />
                    <Textarea
                      id={id}
                      ref={keyTextRef}
                      aria-invalid={keyMissing}
                      aria-describedby={keyMissing ? `${id}-error` : undefined}
                      className={cn('min-h-24 font-mono text-xs', keyMissing && 'border-critical')}
                      placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                      value={form.privateKey ?? ''}
                      onChange={(e) => {
                        setGenerated(null);
                        // Emptied again means the saved key stays, and so does its public half.
                        const saved = e.target.value.trim() ? null : (tunnel?.publicKey ?? null);
                        set({ privateKey: e.target.value, publicKey: saved });
                      }}
                    />
                    {keyMissing && (
                      <p id={`${id}-error`} role="alert" className="text-xs text-critical">
                        Add a private key first: paste one, load a key file or generate a keypair.
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={generating}
                        onClick={handleGenerateKeypair}
                      >
                        <KeyRoundIcon /> {generating ? 'Generating…' : 'Generate Ed25519 keypair'}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => keyFileRef.current?.click()}
                      >
                        <UploadIcon /> Load key file
                      </Button>
                    </div>
                    {(generated?.publicKey || form.publicKey) && (
                      <div className="grid gap-2 rounded-lg border bg-muted/40 p-3 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium">
                            Public key (add to remote{' '}
                            <code className="font-mono">~/.ssh/authorized_keys</code>)
                          </span>
                          <CopyButton
                            text={generated?.publicKey ?? form.publicKey ?? ''}
                            label="Copy public key"
                            variant="outline"
                            size="sm"
                          >
                            Copy public key
                          </CopyButton>
                        </div>
                        <code className="block break-all rounded border bg-background px-2.5 py-2 font-mono text-[11px]">
                          {generated?.publicKey ?? form.publicKey}
                        </code>
                        {generated?.fingerprint && (
                          <p className="font-mono text-[11px] break-all text-muted-foreground">
                            Fingerprint: {generated.fingerprint}
                          </p>
                        )}
                        {generated?.installCommand && (
                          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
                            <span className="text-muted-foreground">
                              One-liner to authorize on your VPS:
                            </span>
                            <CopyButton
                              text={generated.installCommand}
                              label="Copy authorized_keys command"
                              variant="outline"
                              size="sm"
                            >
                              Copy command
                            </CopyButton>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </Field>
            ) : (
              <Field
                label="SSH Password"
                hint={
                  tunnel?.hasPassword
                    ? 'Leave blank to keep the currently saved password.'
                    : 'Passed via SSHPASS environment variable (never exposed in process arguments).'
                }
              >
                {(id) => (
                  <Input
                    id={id}
                    type="password"
                    required={!tunnel?.hasPassword}
                    value={form.password ?? ''}
                    onChange={(e) => set({ password: e.target.value })}
                  />
                )}
              </Field>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label="Local SOCKS5 port"
                hint="Leave blank for automatic port (10810+)."
              >
                {(id) => (
                  <NumberInput
                    id={id}
                    min={0}
                    max={65535}
                    placeholder="Auto (10810+)"
                    value={form.localPort}
                    onChange={(localPort) => set({ localPort })}
                  />
                )}
              </Field>
              <Field label="ProxyJump (optional)" hint="e.g. user@bastion.example.com">
                {(id) => (
                  <Input
                    id={id}
                    className="font-mono text-[13px]"
                    placeholder="None"
                    value={form.proxyJump ?? ''}
                    onChange={(e) => set({ proxyJump: e.target.value })}
                  />
                )}
              </Field>
            </div>

            <SwitchField
              label="Auto-connect & keep alive"
              hint="Starts this SSH tunnel automatically on boot and reconnects if the remote drops."
              checked={form.autoConnect}
              onChange={(autoConnect) => set({ autoConnect })}
            />
            {!tunnel && (
              <>
                <SwitchField
                  label="Create linked SOCKS5 egress profile"
                  hint="Adds a socks5h://127.0.0.1:<port> egress profile you can pin to accounts or rotate."
                  checked={form.autoCreateEgress}
                  onChange={(autoCreateEgress) => set({ autoCreateEgress })}
                />
                <SwitchField
                  label="Connect immediately after saving"
                  checked={Boolean(form.connectNow)}
                  onChange={(connectNow) => set({ connectNow })}
                />
              </>
            )}
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {tunnel ? 'Save SSH tunnel' : 'Create SSH tunnel'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
