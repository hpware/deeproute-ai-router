import { useState } from 'react';
import type { VirtualApi } from '@deeproute/shared';
import { CodeXmlIcon, KeyRoundIcon, PencilIcon, PlayIcon, PlusIcon, Trash2Icon } from 'lucide-react';
import { RouteMap } from '@/components/route-map';
import { useRouterData } from '@/components/router-data';
import { ConfirmButton, CopyButton, EmptyState, LoadState, PageHeader, SecretValue } from '@/components/shared';
import { SnippetsDialog } from '@/components/snippets-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { VirtualApiDialog } from '@/components/virtual-api-dialog';
import { useAction } from '@/hooks/use-action';
import { api, resolvePublicOrigin } from '@/lib/api';
import { formatCompact, plural } from '@/lib/format';
import { STRATEGIES, usesAccountPool } from '@/lib/routing';

export default function VirtualApisPage() {
  const { virtualApis } = useRouterData();
  const [editing, setEditing] = useState<VirtualApi | 'new' | null>(null);

  return (
    <>
      <PageHeader
        title="Virtual APIs"
        description="Every Virtual API shares one unified /v1 endpoint — the API key you pass in Authorization: Bearer or x-api-key selects which pool, subscription groups, and privacy limits handle the request."
      >
        <Button onClick={() => setEditing('new')}>
          <PlusIcon /> New Virtual API
        </Button>
      </PageHeader>

      {!virtualApis.data ? (
        <LoadState error={virtualApis.error} what="Virtual APIs" />
      ) : virtualApis.data.length === 0 ? (
        <EmptyState
          title="No Virtual APIs yet"
          action={<Button onClick={() => setEditing('new')}>New Virtual API</Button>}
        >
          Create one, point your OpenAI client at it, and the router spreads requests over your accounts.
        </EmptyState>
      ) : (
        virtualApis.data.map((v) => <VirtualApiCard key={v.id} vapi={v} onEdit={() => setEditing(v)} />)
      )}

      {editing && (
        <VirtualApiDialog vapi={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />
      )}
    </>
  );
}

function VirtualApiCard({ vapi, onEdit }: { vapi: VirtualApi; onEdit: () => void }) {
  const { virtualApis, subscriptionGroups, health } = useRouterData();
  const [showCode, setShowCode] = useState(false);
  const [busy, run] = useAction();
  const mutate = (fn: () => Promise<unknown>, message: string) =>
    run(async () => {
      await fn();
      await virtualApis.refresh();
    }, message);

  const baseUrl = `${resolvePublicOrigin(health.data)}/v1`;
  const strategy =
    vapi.strategy === 'alternating'
      ? vapi.alternateEvery === 1
        ? 'Alternating, every other request'
        : `Alternating, every ${vapi.alternateEvery} requests`
      : STRATEGIES[vapi.strategy].label;

  return (
    <Card>
      <CardContent className="grid gap-5 pt-5">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="min-w-0 text-[15px] font-semibold wrap-anywhere">{vapi.name}</h2>
              {/* Groups bring their own strategy, so the route's only matters for its own pool. */}
              {usesAccountPool(vapi, subscriptionGroups.data ?? []) && <Badge>{strategy}</Badge>}
              {vapi.privacyMode === 'no-training' && <Badge variant="good">No-training lock</Badge>}
              {vapi.privacyMode === 'zdr-only' && <Badge variant="good">ZDR / local only</Badge>}
              {!vapi.requireAuth && <Badge variant="warning">No key required</Badge>}
            </div>
            {vapi.description && (
              <p className="mt-1 max-w-[75ch] text-[13px] text-pretty text-muted-foreground">{vapi.description}</p>
            )}
          </div>
          <Switch
            aria-label={`${vapi.name} on`}
            checked={vapi.enabled}
            disabled={busy}
            onCheckedChange={(enabled) =>
              mutate(() => api.updateVirtualApi(vapi.id, { enabled }), `${vapi.name} turned ${enabled ? 'on' : 'off'}`)
            }
          />
        </div>

        {/* Fixed side column: sized to its content, a long base URL would squeeze the map. */}
        <div className="@container">
          <div className="grid grid-cols-1 items-start gap-x-10 gap-y-5 @4xl:grid-cols-[minmax(0,1fr)_27rem]">
            {vapi.enabled ? (
              <RouteMap route={vapi} counter={vapi.requestCounter} />
            ) : (
              <p className="text-[13px] text-muted-foreground">Off. Requests to this route get a 503.</p>
            )}

            <dl className="grid items-center grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
              <dt className="text-[13px] text-muted-foreground">Base URL</dt>
              <dd className="flex min-w-0 items-center">
                <code className="truncate font-mono text-[13px]" title={baseUrl}>
                  {baseUrl}
                </code>
                <CopyButton text={baseUrl} label="Copy base URL" className="ml-1" />
              </dd>
              <dt className="text-[13px] text-muted-foreground">API key</dt>
              <dd className="flex min-w-0 flex-wrap items-center">
                <SecretValue value={vapi.apiKey} label="API key" />
                <ConfirmButton
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  title={`Rotate the key for ${vapi.name}?`}
                  description="The current key stops working right away. Clients using it get a 401 until you give them the new one."
                  action="Rotate key"
                  onConfirm={() => mutate(() => api.rotateVirtualApiKey(vapi.id), 'Key rotated')}
                >
                  <KeyRoundIcon /> Rotate key
                </ConfirmButton>
              </dd>
            </dl>
          </div>
        </div>
      </CardContent>
      <CardFooter>
        <span className="mr-auto text-[13px] text-muted-foreground tabular-nums">
          {plural(vapi.totalRequests, 'request')} · {formatCompact(vapi.totalTokens)} tokens ·{' '}
          {plural(vapi.maxRetries, 'retry', 'retries')}
        </span>
        <Button variant="outline" size="sm" asChild>
          <a href={`#/playground?route=${encodeURIComponent(vapi.slug)}`}>
            <PlayIcon /> Try it
          </a>
        </Button>
        <Button variant="outline" size="sm" onClick={() => setShowCode(true)}>
          <CodeXmlIcon /> Code
        </Button>
        <Button variant="outline" size="sm" onClick={onEdit}>
          <PencilIcon /> Edit
        </Button>
        <ConfirmButton
          variant="ghost"
          size="icon-sm"
          aria-label={`Delete ${vapi.name}`}
          title={`Delete ${vapi.name}?`}
          description="Its URL and key stop working right away. Its accounts stay."
          action="Delete Virtual API"
          onConfirm={() => mutate(() => api.deleteVirtualApi(vapi.id), 'Virtual API deleted')}
        >
          <Trash2Icon />
        </ConfirmButton>
      </CardFooter>
      {showCode && <SnippetsDialog vapi={vapi} onClose={() => setShowCode(false)} />}
    </Card>
  );
}
