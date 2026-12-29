import { useId, useState, type ReactNode } from 'react';
import { CheckIcon, CopyIcon, EyeIcon, EyeOffIcon, PlusIcon, Trash2Icon } from 'lucide-react';
import { toast } from 'sonner';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button, buttonVariants, type ButtonProps } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

export function PageHeader({
  title,
  description,
  children,
}: {
  title: string;
  description: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        <p className="mt-1 max-w-[85ch] text-sm text-pretty text-muted-foreground">{description}</p>
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </header>
  );
}

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-start gap-3 rounded-xl border border-dashed border-input p-8">
      <div>
        <p className="font-medium">{title}</p>
        <p className="mt-1 max-w-prose text-sm text-muted-foreground">{children}</p>
      </div>
      {action}
    </div>
  );
}

export function LoadState({
  error,
  what,
  onRetry,
  className,
}: {
  error: string | null;
  what: string;
  /** Adds a button for people who don't want to wait for the next automatic try. */
  onRetry?: () => Promise<void>;
  /** Sizes the placeholder like the content it stands in for. */
  className?: string;
}) {
  const [retrying, setRetrying] = useState(false);
  if (!error) {
    return (
      <div
        className={cn('h-40 animate-pulse rounded-xl border bg-card', className)}
        role="status"
        aria-label={`Loading ${what}`}
      />
    );
  }
  const retry = async () => {
    setRetrying(true);
    await onRetry?.();
    setRetrying(false);
  };
  return (
    <EmptyState
      title={`Couldn't load ${what}`}
      action={
        onRetry && (
          <Button variant="outline" size="sm" disabled={retrying} onClick={() => void retry()}>
            {retrying ? 'Retrying…' : 'Retry'}
          </Button>
        )
      }
    >
      {error} Retrying automatically.
    </EmptyState>
  );
}

/** One readable line, with the raw upstream reply a click away. Takes humanizeUpstreamError's result. */
export function UpstreamError({ summary, detail }: { summary: string; detail?: string }) {
  return (
    <>
      <span className="wrap-anywhere">{summary}</span>
      {detail && (
        <details className="mt-1 text-xs text-muted-foreground">
          <summary className="w-fit cursor-pointer rounded-sm outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50">
            Raw response
          </summary>
          <pre className="mt-1 max-h-40 overflow-y-auto rounded-md bg-muted/60 px-2.5 py-2 font-mono text-[11px] whitespace-pre-wrap wrap-anywhere">
            {detail}
          </pre>
        </details>
      )}
    </>
  );
}

export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    return;
  }
  // navigator.clipboard is missing on plain-HTTP LAN addresses.
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  // Append inside an open dialog, otherwise its focus trap steals the selection.
  (document.querySelector('[role=dialog]') ?? document.body).append(area);
  area.select();
  const ok = document.execCommand('copy');
  area.remove();
  if (!ok) throw new Error('Copy failed');
}

export function CopyButton({
  text,
  label,
  children,
  ...props
}: Omit<ButtonProps, 'onClick'> & { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const onClick = async () => {
    try {
      await copyText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('The browser blocked copying. Select the text and copy it by hand.');
    }
  };
  return (
    <Button
      variant="ghost"
      size={children ? 'sm' : 'icon-sm'}
      onClick={onClick}
      aria-label={children ? undefined : label}
      title={label}
      {...props}
    >
      {copied ? <CheckIcon className="text-good" /> : <CopyIcon />}
      {children}
      <span role="status" className="sr-only">
        {copied ? 'Copied' : ''}
      </span>
    </Button>
  );
}

export function SecretValue({ value, label }: { value: string; label: string }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="flex min-w-0 items-center">
      <code className="min-w-0 truncate font-mono text-[13px]">
        {shown ? value : `${value.slice(0, 6)}${'•'.repeat(10)}${value.slice(-4)}`}
      </code>
      <Button
        variant="ghost"
        size="icon-sm"
        className="ml-1"
        onClick={() => setShown(!shown)}
        aria-label={shown ? `Hide ${label}` : `Show ${label}`}
        aria-pressed={shown}
      >
        {shown ? <EyeOffIcon /> : <EyeIcon />}
      </Button>
      <CopyButton text={value} label={`Copy ${label}`} />
    </div>
  );
}

export function ConfirmButton({
  title,
  description,
  action,
  onConfirm,
  destructive = true,
  ...button
}: Omit<ButtonProps, 'onClick' | 'title'> & {
  title: string;
  description: ReactNode;
  action: string;
  onConfirm: () => unknown;
  destructive?: boolean;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button {...button} />
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className={destructive ? buttonVariants({ variant: 'destructive' }) : undefined}
            onClick={() => void onConfirm()}
          >
            {action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Label + control + hint. `children` receives the id to put on the control. */
export function Field({
  label,
  hint,
  className,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  className?: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className={cn('grid min-w-0 content-start gap-1.5', className)}>
      <Label htmlFor={id}>{label}</Label>
      {children(id)}
      {hint && <p className="text-xs text-pretty text-muted-foreground">{hint}</p>}
    </div>
  );
}

export function SwitchField({
  label,
  hint,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  hint?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div>
        <Label htmlFor={id}>{label}</Label>
        {hint && (
          <p id={`${id}-hint`} className="mt-0.5 max-w-prose text-xs text-pretty text-muted-foreground">
            {hint}
          </p>
        )}
      </div>
      <Switch
        id={id}
        aria-describedby={hint ? `${id}-hint` : undefined}
        checked={checked}
        onCheckedChange={onChange}
        disabled={disabled}
      />
    </div>
  );
}

/**
 * Whole-number input where 0 shows as empty, so "no limit" reads as a placeholder.
 * `scale` lets a field show seconds or megabytes while storing ms or bytes.
 */
export function NumberInput({
  value,
  onChange,
  min = 0,
  max,
  scale = 1,
  placeholder = 'Unlimited',
  ...props
}: {
  id?: string;
  value: number;
  onChange: (value: number) => void;
  /** In stored units. Above 0 makes the field required. */
  min?: number;
  max?: number;
  scale?: number;
  placeholder?: string;
  className?: string;
  'aria-label'?: string;
}) {
  return (
    <Input
      type="number"
      inputMode={scale === 1 ? 'numeric' : 'decimal'}
      step={scale === 1 ? 1 : 'any'}
      min={min / scale}
      max={max === undefined ? undefined : max / scale}
      required={min > 0}
      placeholder={min > 0 ? undefined : placeholder}
      value={value === 0 ? '' : value / scale}
      onChange={(e) => onChange(Math.max(0, Math.round((Number(e.target.value) || 0) * scale)))}
      {...props}
    />
  );
}

export type Pair = { key: string; value: string };

export function toPairs(record: Record<string, string>): Pair[] {
  return Object.entries(record).map(([key, value]) => ({ key, value }));
}

export function fromPairs(pairs: Pair[]): Record<string, string> {
  return Object.fromEntries(
    pairs.map((p) => [p.key.trim(), p.value.trim()]).filter(([k, v]) => k && v)
  );
}

export function PairEditor({
  pairs,
  onChange,
  keyLabel,
  valueLabel,
  addLabel,
}: {
  pairs: Pair[];
  onChange: (pairs: Pair[]) => void;
  keyLabel: string;
  valueLabel: string;
  addLabel: string;
}) {
  const update = (index: number, patch: Partial<Pair>) =>
    onChange(pairs.map((p, i) => (i === index ? { ...p, ...patch } : p)));
  return (
    <div className="grid gap-2">
      {pairs.map((pair, i) => (
        <div key={i} className="flex items-center gap-2">
          <Input
            aria-label={`${keyLabel} ${i + 1}`}
            placeholder={keyLabel}
            className="basis-2/5 font-mono text-[13px]"
            value={pair.key}
            onChange={(e) => update(i, { key: e.target.value })}
          />
          <span aria-hidden className="text-muted-foreground">
            →
          </span>
          <Input
            aria-label={`${valueLabel} ${i + 1}`}
            placeholder={valueLabel}
            className="flex-1 font-mono text-[13px]"
            value={pair.value}
            onChange={(e) => update(i, { value: e.target.value })}
          />
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Remove ${pair.key || `row ${i + 1}`}`}
            onClick={() => onChange(pairs.filter((_, j) => j !== i))}
          >
            <Trash2Icon />
          </Button>
        </div>
      ))}
      <Button
        variant="outline"
        size="sm"
        className="w-fit"
        onClick={() => onChange([...pairs, { key: '', value: '' }])}
      >
        <PlusIcon /> {addLabel}
      </Button>
    </div>
  );
}

export function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="grid grid-cols-1 gap-4 border-b pb-6 last:border-0 last:pb-0">
      <div>
        <h3 className="text-sm font-semibold">{title}</h3>
        {description && (
          <p className="mt-0.5 max-w-prose text-[13px] text-pretty text-muted-foreground">{description}</p>
        )}
      </div>
      {children}
    </section>
  );
}
