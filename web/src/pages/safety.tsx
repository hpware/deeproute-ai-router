import type { FormEvent, ReactNode } from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import { KillSwitchButton } from '@/components/kill-switch';
import { useRouterData } from '@/components/router-data';
import { Field, LoadState, NumberInput, PageHeader } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { useAction } from '@/hooks/use-action';
import {
  discardSafetyDraft,
  editSafetyDraft as set,
  settleSafetyDraft,
  useSafetyDraft,
} from '@/hooks/use-safety-draft';
import { api } from '@/lib/api';
import { formatCompact, formatInt, plural } from '@/lib/format';
import { cn } from '@/lib/utils';

const TPD_PRESETS = [100_000_000, 500_000_000, 1_000_000_000, 5_000_000_000, 0];
const MB = 1024 * 1024;

export default function SafetyPage() {
  const { safety, overview } = useRouterData();
  const { draft, changed } = useSafetyDraft();
  const [busy, run] = useAction();
  const dirty = changed.length > 0;

  if (!safety.data) return <LoadState error={safety.error} what="safety limits" />;
  const saved = safety.data;
  const form = { ...saved, ...draft };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(async () => {
      await api.updateSafety(Object.fromEntries(changed.map((k) => [k, draft[k]])));
      await safety.refresh();
    }, 'Safety limits saved');
    if (ok) settleSafetyDraft(draft);
  };

  const paused = saved.globalKillSwitch;
  const live = overview.data;
  const dailyAtTpm = form.globalTpm * 1440;

  return (
    <>
      <PageHeader
        title="Safety limits"
        description="Hard stops across every route and account. Requests over a limit are refused before they reach a provider."
      />

      <Card className={cn(paused && 'border-critical/50 bg-critical/5')}>
        <CardHeader className="items-center pb-5">
          <div>
            <CardTitle>Emergency kill switch</CardTitle>
            <CardDescription>
              {paused
                ? 'Routing is paused. Every new request gets a 503.'
                : 'Stops all new requests at once, on every route. Use it if a client runs away or a key leaks.'}
            </CardDescription>
          </div>
          <KillSwitchButton />
        </CardHeader>
      </Card>

      <form onSubmit={submit} className="grid gap-5 [&_input]:scroll-mt-36 md:[&_input]:scroll-mt-24">
        {/* On top because toasts cover the bottom, and always there so the first edit moves nothing. */}
        <div
          className={cn(
            'sticky top-14 z-10 flex flex-wrap items-center justify-end gap-2 rounded-xl border bg-popover px-5 py-3 md:top-2',
            dirty && 'border-warning/50 shadow-lg'
          )}
        >
          <p role="status" className="mr-auto flex items-center gap-2 text-sm">
            {dirty ? (
              <>
                <TriangleAlertIcon className="size-4 shrink-0 text-warning" />
                {plural(changed.length, 'unsaved change')}. The old limits apply until you save.
              </>
            ) : (
              <span className="text-muted-foreground">No unsaved changes.</span>
            )}
          </p>
          <Button variant="outline" disabled={!dirty || busy} onClick={discardSafetyDraft}>
            Discard
          </Button>
          <Button type="submit" disabled={!dirty || busy}>
            Save limits
          </Button>
        </div>

        <Group title="Traffic" description="Totals for the whole router. Leave a field empty for no limit.">
          <Field label="Requests / minute">
            {(id) => <NumberInput id={id} value={form.globalRpm} onChange={(globalRpm) => set({ globalRpm })} />}
          </Field>
          <Field
            label="Tokens / minute"
            hint={
              form.globalTpm > 0
                ? `= ${formatCompact(form.globalTpm)}. At most ${formatCompact(dailyAtTpm)} a day at this rate.`
                : undefined
            }
          >
            {(id) => <NumberInput id={id} value={form.globalTpm} onChange={(globalTpm) => set({ globalTpm })} />}
          </Field>
          <Field label="Requests at once">
            {(id) => (
              <NumberInput
                id={id}
                value={form.globalMaxConcurrency}
                onChange={(globalMaxConcurrency) => set({ globalMaxConcurrency })}
              />
            )}
          </Field>
          <Field
            label="Tokens / day"
            className="sm:col-span-2 lg:col-span-3"
            hint={
              form.globalTpd > 0 && form.globalTpm > 0 && dailyAtTpm < form.globalTpd ? (
                <span className="text-warning">
                  The per-minute limit tops out at {formatCompact(dailyAtTpm)} a day, so this is never reached.
                </span>
              ) : (
                'Counts from midnight UTC. Restarting the router resets it.'
              )
            }
          >
            {(id) => (
              <div className="flex flex-wrap items-center gap-2">
                <NumberInput
                  id={id}
                  className="w-full sm:w-52"
                  value={form.globalTpd}
                  onChange={(globalTpd) => set({ globalTpd })}
                />
                {TPD_PRESETS.map((preset) => (
                  <Button
                    key={preset}
                    size="sm"
                    variant={form.globalTpd === preset ? 'secondary' : 'outline'}
                    aria-pressed={form.globalTpd === preset}
                    onClick={() => set({ globalTpd: preset })}
                  >
                    {preset ? formatCompact(preset) : 'Unlimited'}
                  </Button>
                ))}
              </div>
            )}
          </Field>
          {live && (
            <div className="grid gap-3 border-t pt-4 sm:col-span-2 sm:grid-cols-3 lg:col-span-3">
              <LiveMeter label="Requests this minute" used={live.requestsPerMinuteCurrent} limit={saved.globalRpm} />
              <LiveMeter label="Tokens this minute" used={live.tokensPerMinuteCurrent} limit={saved.globalTpm} />
              <LiveMeter label="In flight" used={live.activeConcurrency} limit={saved.globalMaxConcurrency} />
            </div>
          )}
        </Group>

        <Group
          title="Single request"
          description="Defaults for every request. A route or account can set its own token cap and timeouts."
        >
          <Field label="Max body size (MB)" hint="The server refuses anything over 16 MB whatever you set.">
            {(id) => (
              <NumberInput
                id={id}
                scale={MB}
                min={1024}
                max={16 * MB}
                value={form.maxRequestBodyBytes}
                onChange={(maxRequestBodyBytes) => set({ maxRequestBodyBytes })}
              />
            )}
          </Field>
          <Field label="Max tokens per reply" hint="Lowers a larger max_tokens sent by a client.">
            {(id) => (
              <NumberInput
                id={id}
                value={form.maxTokensClamp}
                onChange={(maxTokensClamp) => set({ maxTokensClamp })}
              />
            )}
          </Field>
          <div className="hidden lg:block" />
          <Seconds
            label="Total timeout (s)"
            value={form.defaultTimeoutMs}
            onChange={(defaultTimeoutMs) => set({ defaultTimeoutMs })}
          />
          <Seconds
            label="First-token timeout (s)"
            hint="Moves on to the next account if nothing arrives in time."
            value={form.defaultTtftTimeoutMs}
            onChange={(defaultTtftTimeoutMs) => set({ defaultTtftTimeoutMs })}
          />
        </Group>

        <Group title="Failing accounts" description="When to stop sending traffic to an account, and for how long.">
          <Field label="Failures before the circuit opens" hint="In a row, on one account.">
            {(id) => (
              <NumberInput
                id={id}
                min={1}
                value={form.circuitBreakerThreshold}
                onChange={(circuitBreakerThreshold) => set({ circuitBreakerThreshold })}
              />
            )}
          </Field>
          <Seconds
            label="Circuit cooldown (s)"
            hint="Then one trial request decides."
            value={form.circuitBreakerCooldownMs}
            onChange={(circuitBreakerCooldownMs) => set({ circuitBreakerCooldownMs })}
          />
          <Seconds
            label="Cooldown after a 429 (s)"
            hint="Used when the provider doesn’t say how long to wait."
            value={form.rateLimitCooldownMs}
            onChange={(rateLimitCooldownMs) => set({ rateLimitCooldownMs })}
          />
        </Group>

        <Group title="Storage and probes">
          <Field
            label="Request logs to keep"
            hint={`${formatInt(form.logRetentionRows)} rows. Token totals are stored separately and never pruned.`}
          >
            {(id) => (
              <NumberInput
                id={id}
                min={1000}
                value={form.logRetentionRows}
                onChange={(logRetentionRows) => set({ logRetentionRows })}
              />
            )}
          </Field>
          <Field
            label="IP probe URL"
            className="sm:col-span-1 lg:col-span-2"
            hint="Returns the caller’s IP, as JSON with an ip field or as plain text."
          >
            {(id) => (
              <Input
                id={id}
                type="url"
                required
                className="font-mono text-[13px]"
                value={form.ipProbeUrl}
                onChange={(e) => set({ ipProbeUrl: e.target.value })}
              />
            )}
          </Field>
        </Group>
      </form>
    </>
  );
}

function Group({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>{title}</CardTitle>
          {description && <CardDescription>{description}</CardDescription>}
        </div>
      </CardHeader>
      <CardContent className="grid gap-x-4 gap-y-5 sm:grid-cols-2 lg:grid-cols-3">{children}</CardContent>
    </Card>
  );
}

function Seconds({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  onChange: (ms: number) => void;
}) {
  return (
    <Field label={label} hint={hint}>
      {(id) => <NumberInput id={id} scale={1000} min={1000} value={value} onChange={onChange} />}
    </Field>
  );
}

function LiveMeter({ label, used, limit }: { label: string; used: number; limit: number }) {
  const pct = limit > 0 ? (used / limit) * 100 : 0;
  return (
    <div className="grid gap-1.5">
      <div className="flex justify-between text-[13px]">
        <span className="text-muted-foreground">{label}</span>
        <span className="tabular-nums">
          {formatCompact(used)} / {limit > 0 ? formatCompact(limit) : 'no limit'}
        </span>
      </div>
      <Progress
        value={pct}
        aria-label={label}
        indicatorClassName={pct >= 90 ? 'bg-critical' : pct >= 70 ? 'bg-warning' : undefined}
      />
    </div>
  );
}
