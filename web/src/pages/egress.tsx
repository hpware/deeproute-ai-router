import { useEffect, useState } from 'react';
import type { EgressProfile } from '@deeproute/shared';
import {
  ActivityIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { EGRESS_KINDS, EgressDialog } from '@/components/egress-dialog';
import { useRouterData } from '@/components/router-data';
import { ConfirmButton, LoadState, PageHeader } from '@/components/shared';
import { SshTunnelsSection } from '@/components/ssh-tunnels-section';
import { VpnSection } from '@/components/vpn-section';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useAction } from '@/hooks/use-action';
import { useResource } from '@/hooks/use-resource';
import { api, onAdminUnlocked, type EgressInput } from '@/lib/api';
import { formatAgo, formatMs, maskProxyUrl, plural } from '@/lib/format';

const STATUS = {
  healthy: { variant: 'good', icon: <CircleCheckIcon />, text: 'Healthy' },
  degraded: { variant: 'warning', icon: <TriangleAlertIcon />, text: 'Degraded' },
  offline: { variant: 'critical', icon: <CircleAlertIcon />, text: 'Offline' },
  unknown: { variant: 'outline', icon: <CircleDashedIcon />, text: 'Not probed' },
} as const;

export default function EgressPage() {
  const { egress } = useRouterData();
  const interfaces = useResource(api.egressInterfaces);
  const reloadInterfaces = interfaces.refresh;
  useEffect(() => onAdminUnlocked(() => void reloadInterfaces()), [reloadInterfaces]);
  const [dialog, setDialog] = useState<{ profile?: EgressProfile; initial?: Partial<EgressInput> } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [probing, setProbing] = useState<string[]>([]);
  const [busy, run] = useAction();

  const probe = async (profile: EgressProfile) => {
    setProbing((ids) => [...ids, profile.id]);
    try {
      const result = await api.probeEgress(profile.id);
      setErrors(({ [profile.id]: _, ...rest }) =>
        result.healthy ? rest : { ...rest, [profile.id]: result.error ?? 'The probe failed.' }
      );
      await egress.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setProbing((ids) => ids.filter((id) => id !== profile.id));
    }
  };

  const probeAll = async (ids: string[]) => {
    setProbing(ids);
    try {
      const results = await api.probeAllEgress();
      setErrors(
        Object.fromEntries(
          results.filter((r) => !r.healthy).map((r) => [r.egressProfileId, r.error ?? 'The probe failed.'])
        )
      );
      await egress.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setProbing([]);
    }
  };

  const syncInterfaces = () =>
    run(async () => {
      const { createdCount } = await api.syncInterfaces();
      await egress.refresh();
      toast.success(createdCount ? `${plural(createdCount, 'egress', 'egresses')} added` : 'All of them were already added');
    });

  const enabled = egress.data?.filter((e) => e.enabled) ?? [];
  // Link-local IPv6 addresses can't reach the internet, and macOS lists dozens of them.
  const external = (interfaces.data ?? [])
    .filter((i) => !i.internal && !i.address.toLowerCase().startsWith('fe80'))
    .sort((a, b) => a.family.localeCompare(b.family) || a.name.localeCompare(b.name));

  return (
    <>
      <PageHeader
        title="Egress, IPs & VPNs"
        description="The ways requests can leave this machine. Pin one to an account, or let a Virtual API rotate through several."
      >
        <Button
          variant="outline"
          disabled={probing.length > 0 || enabled.length === 0}
          onClick={() => void probeAll(enabled.map((e) => e.id))}
        >
          <ActivityIcon /> Probe all
        </Button>
        <Button onClick={() => setDialog({})}>
          <PlusIcon /> Add egress
        </Button>
      </PageHeader>

      {!egress.data ? (
        <LoadState error={egress.error} what="egress profiles" />
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {egress.data.map((profile) => (
            <EgressCard
              key={profile.id}
              profile={profile}
              sameIpAs={
                profile.lastObservedIp
                  ? egress.data!.find((e) => e.id !== profile.id && e.lastObservedIp === profile.lastObservedIp)
                  : undefined
              }
              error={errors[profile.id] ?? (profile.lastStatus === 'offline' ? profile.lastError ?? undefined : undefined)}
              probing={probing.includes(profile.id)}
              onProbe={() => void probe(profile)}
              onEdit={() => setDialog({ profile })}
            />
          ))}
        </div>
      )}

      <SshTunnelsSection />

      <VpnSection onChanged={() => void interfaces.refresh()} />

      <Card>
        <CardHeader>
          <div>
            <CardTitle>Interfaces on this machine</CardTitle>
            <CardDescription>
              VPN tunnels usually show up as utun, tun or wg. Connect the VPN first, then add its address.
            </CardDescription>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => void interfaces.refresh()}>
              Refresh
            </Button>
            <Button size="sm" disabled={busy} onClick={syncInterfaces}>
              <PlusIcon /> Add all IPv4
            </Button>
          </div>
        </CardHeader>
        {external.length > 0 ? (
          <div className="border-t pb-1">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>Interface</TableHead>
                  <TableHead>Address</TableHead>
                  <TableHead>Family</TableHead>
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {external.map((i) => {
                  const used = egress.data?.find((e) => e.bindIp === i.address || e.bindIp === i.name);
                  return (
                    <TableRow key={`${i.name}-${i.address}`}>
                      <TableCell className="font-mono text-[13px]">{i.name}</TableCell>
                      <TableCell className="font-mono text-[13px]">{i.address}</TableCell>
                      <TableCell>{i.family}</TableCell>
                      <TableCell className="text-right">
                        {used ? (
                          <span className="text-[13px] text-muted-foreground">Used by {used.name}</span>
                        ) : (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              setDialog({
                                initial: { kind: 'bind-ip', bindIp: i.address, name: `${i.name} ${i.address}` },
                              })
                            }
                          >
                            <PlusIcon /> Add as egress
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        ) : (
          <CardContent className="text-[13px] text-muted-foreground">
            {interfaces.error ?? (interfaces.data ? 'No usable addresses found.' : 'Looking…')}
          </CardContent>
        )}
      </Card>

      {dialog && (
        <EgressDialog {...dialog} interfaces={external} onClose={() => setDialog(null)} />
      )}
    </>
  );
}

function EgressCard({
  profile,
  sameIpAs,
  error,
  probing,
  onProbe,
  onEdit,
}: {
  profile: EgressProfile;
  sameIpAs: EgressProfile | undefined;
  error: string | undefined;
  probing: boolean;
  onProbe: () => void;
  onEdit: () => void;
}) {
  const { egress, accounts, virtualApis } = useRouterData();
  const [busy, run] = useAction();
  const pinned = accounts.data?.filter((a) => a.egressProfileId === profile.id && !a.isLocal).length ?? 0;
  const rotating = virtualApis.data?.filter((v) => v.egressRotationIds.includes(profile.id)).length ?? 0;
  const status = STATUS[profile.lastStatus];
  const builtIn = profile.id === 'egress_direct';
  const address = profile.proxyUrl ? maskProxyUrl(profile.proxyUrl) : profile.bindIp;

  return (
    <Card className="flex flex-col">
      <CardContent className="grid flex-1 content-start gap-4 pt-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[15px] font-semibold">{profile.name}</h2>
              {profile.region && <Badge variant="outline">{profile.region}</Badge>}
            </div>
            <p className="mt-0.5 text-[13px] break-all text-muted-foreground">
              {EGRESS_KINDS[profile.kind].label}
              {address && <span className="font-mono text-xs"> · {address}</span>}
            </p>
          </div>
          <Switch
            aria-label={`${profile.name} on`}
            checked={profile.enabled}
            disabled={busy}
            onCheckedChange={(enabled) =>
              run(async () => {
                await api.updateEgress(profile.id, { enabled });
                await egress.refresh();
              }, `${profile.name} turned ${enabled ? 'on' : 'off'}`)
            }
          />
        </div>

        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <Badge variant={status.variant}>
            {status.icon} {status.text}
          </Badge>
          {profile.lastCheckedAt && (
            <>
              {profile.lastObservedIp && <span className="font-mono text-sm">{profile.lastObservedIp}</span>}
              {profile.lastStatus !== 'offline' && (
                <span className="text-sm tabular-nums">{formatMs(profile.lastLatencyMs)}</span>
              )}
              <span className="text-xs text-muted-foreground">Checked {formatAgo(profile.lastCheckedAt)}</span>
            </>
          )}
        </div>

        {error && <p className="font-mono text-xs break-words text-critical">{error}</p>}
        {sameIpAs && (
          <p className="text-[13px] text-warning">
            Comes out as the same IP as {sameIpAs.name}, so the two aren’t really separate.
          </p>
        )}
        {!profile.enabled && !builtIn && pinned > 0 && (
          <p className="text-[13px] text-warning">
            {plural(pinned, 'account')} pinned here {pinned === 1 ? 'gets' : 'get'} no traffic until you turn
            this on or re-pin {pinned === 1 ? 'it' : 'them'}.
          </p>
        )}
        {profile.notes && <p className="text-[13px] text-pretty text-muted-foreground">{profile.notes}</p>}
      </CardContent>
      <div className="flex flex-wrap items-center gap-1 border-t px-5 py-3">
        <span className="mr-auto text-[13px] text-muted-foreground">
          {plural(pinned, 'pinned account')} · in {plural(rotating, 'rotation')}
        </span>
        <Button variant="outline" size="sm" disabled={probing} onClick={onProbe}>
          <ActivityIcon /> {probing ? 'Probing…' : 'Probe IP & latency'}
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label={`Edit ${profile.name}`} onClick={onEdit}>
          <PencilIcon />
        </Button>
        {!builtIn && (
          <ConfirmButton
            variant="ghost"
            size="icon-sm"
            aria-label={`Delete ${profile.name}`}
            title={`Delete ${profile.name}?`}
            description={
              pinned > 0
                ? `Unpin or re-pin ${plural(pinned, 'account')} before deleting this egress — deletion is blocked while accounts depend on it.`
                : 'No accounts are pinned here.'
            }
            action="Delete egress"
            onConfirm={() =>
              run(async () => {
                await api.deleteEgress(profile.id);
                await Promise.all([egress.refresh(), accounts.refresh()]);
              }, 'Egress deleted')
            }
          >
            <Trash2Icon />
          </ConfirmButton>
        )}
      </div>
    </Card>
  );
}
