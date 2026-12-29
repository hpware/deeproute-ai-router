import { useState } from 'react';
import type { Account, Provider } from '@deeproute/shared';
import { PencilIcon, RotateCcwIcon, Trash2Icon } from 'lucide-react';
import { AccountDialog } from '@/components/account-dialog';
import { AccountStatusBadge } from '@/components/account-status';
import { OpenCodeQuotaPill, RefreshUsageButton, hasQuota } from '@/components/opencode-quota';
import { useRouterData } from '@/components/router-data';
import { ConfirmButton } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Hint } from '@/components/ui/tooltip';
import { useAction } from '@/hooks/use-action';
import { api } from '@/lib/api';
import { formatCompact, formatMs } from '@/lib/format';
import { cn } from '@/lib/utils';

function Usage({ used, limit }: { used: number; limit: number }) {
  const ratio = limit > 0 ? used / limit : 0;
  return (
    <span className={cn('whitespace-nowrap tabular-nums', ratio >= 1 ? 'text-critical' : ratio >= 0.8 && 'text-warning')}>
      {formatCompact(used)}
      {limit > 0 && <span className="text-muted-foreground"> / {formatCompact(limit)}</span>}
    </span>
  );
}

export function AccountTable({ provider, accounts }: { provider: Provider; accounts: Account[] }) {
  const { accounts: resource, virtualApis } = useRouterData();
  const [editing, setEditing] = useState<Account | null>(null);
  const [busy, run] = useAction();
  const mutate = (fn: () => Promise<unknown>, message: string) =>
    run(async () => {
      await fn();
      await resource.refresh();
    }, message);

  return (
    <>
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Account</TableHead>
            <TableHead>Status</TableHead>
            {!provider.isLocal && <TableHead>Sends through</TableHead>}
            <TableHead className="text-right">At once</TableHead>
            <TableHead className="text-right">Req / min</TableHead>
            <TableHead className="text-right">Tokens / min</TableHead>
            <TableHead className="text-right">Total</TableHead>
            <TableHead className="text-right">Latency</TableHead>
            <TableHead>
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {accounts.map((a) => {
            const { runtime, limits } = a;
            const tripped =
              runtime.circuitState !== 'closed' || runtime.cooldownUntil !== null || runtime.lastError !== null;
            const usedBy = virtualApis.data?.filter((v) => v.targets.some((t) => t.accountId === a.id)) ?? [];
            return (
              <TableRow key={a.id}>
                <TableCell className="min-w-44">
                  <div className="font-medium">{a.label}</div>
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    {a.hasApiKey ? (
                      <span className="font-mono">{a.apiKeyMasked}</span>
                    ) : provider.isLocal ? (
                      'No key needed'
                    ) : (
                      <span className="text-warning">No API key</span>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    Priority {a.priority}, weight {a.weight}
                  </div>
                  {a.modelOverride && (
                    <div className="mt-0.5 font-mono text-xs text-muted-foreground">→ {a.modelOverride}</div>
                  )}
                  {hasQuota(a) && (
                    <div className="mt-1 flex items-center gap-1">
                      {runtime.upstreamQuota ? (
                        <OpenCodeQuotaPill quota={runtime.upstreamQuota} />
                      ) : (
                        <span className="text-xs text-muted-foreground">Usage not checked yet</span>
                      )}
                      <RefreshUsageButton account={a} className="size-7" />
                    </div>
                  )}
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-1">
                    <AccountStatusBadge account={a} />
                    {tripped && (
                      <Hint content="Clear the cooldown and circuit, and try this account again now">
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2"
                          aria-label={`Reset ${a.label}`}
                          disabled={busy}
                          onClick={() => mutate(() => api.resetAccount(a.id), `${a.label} reset`)}
                        >
                          <RotateCcwIcon /> Reset
                        </Button>
                      </Hint>
                    )}
                  </div>
                </TableCell>
                {!provider.isLocal && (
                  <TableCell className="max-w-44 truncate whitespace-nowrap">
                    {a.egressProfileName ?? <span className="text-muted-foreground">Not pinned</span>}
                  </TableCell>
                )}
                <TableCell className="text-right">
                  <Usage used={runtime.activeConcurrency} limit={limits.maxConcurrency} />
                </TableCell>
                <TableCell className="text-right">
                  <Usage used={runtime.rpmUsed} limit={limits.rpm} />
                </TableCell>
                <TableCell className="text-right">
                  <Usage used={runtime.tpmUsed} limit={limits.tpm} />
                </TableCell>
                <TableCell className="text-right tabular-nums">{formatCompact(runtime.totalTokens)}</TableCell>
                <TableCell className="text-right whitespace-nowrap tabular-nums">
                  {formatMs(runtime.emaLatencyMs)}
                </TableCell>
                <TableCell>
                  <div className="flex items-center justify-end">
                    <Switch
                      className="mx-1.5"
                      aria-label={`${a.label} on`}
                      checked={a.enabled}
                      disabled={busy}
                      onCheckedChange={(enabled) =>
                        mutate(() => api.updateAccount(a.id, { enabled }), `${a.label} turned ${enabled ? 'on' : 'off'}`)
                      }
                    />
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Edit ${a.label}`}
                      onClick={() => setEditing(a)}
                    >
                      <PencilIcon />
                    </Button>
                    <ConfirmButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Delete ${a.label}`}
                      title={`Delete ${a.label}?`}
                      description={
                        usedBy.length > 0
                          ? `Its key is removed for good, and it drops out of ${usedBy.map((v) => v.name).join(', ')}.`
                          : 'Its key is removed for good. Request logs stay.'
                      }
                      action="Delete account"
                      onConfirm={() => mutate(() => api.deleteAccount(a.id), 'Account deleted')}
                    >
                      <Trash2Icon />
                    </ConfirmButton>
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {editing && (
        <AccountDialog provider={provider} account={editing} onClose={() => setEditing(null)} />
      )}
    </>
  );
}
