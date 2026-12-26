import { OctagonPauseIcon, PlayIcon } from 'lucide-react';
import { useRouterData } from '@/components/router-data';
import { ConfirmButton } from '@/components/shared';
import { Button, type ButtonProps } from '@/components/ui/button';
import { useAction } from '@/hooks/use-action';
import { api } from '@/lib/api';

/** One control for both directions: pausing asks first, resuming doesn't. */
export function KillSwitchButton({
  className,
  size,
  variant = 'destructive',
}: Pick<ButtonProps, 'className' | 'size' | 'variant'>) {
  const { safety, overview } = useRouterData();
  const [busy, run] = useAction();
  if (!safety.data) return null;

  const set = (on: boolean) =>
    run(async () => {
      await api.updateSafety({ globalKillSwitch: on });
      await Promise.all([safety.refresh(), overview.refresh()]);
    }, on ? 'Routing paused' : 'Routing resumed');

  if (safety.data.globalKillSwitch) {
    return (
      <Button className={className} size={size} disabled={busy} onClick={() => set(false)}>
        <PlayIcon /> Resume routing
      </Button>
    );
  }
  return (
    <ConfirmButton
      variant={variant}
      size={size}
      className={className}
      disabled={busy}
      title="Pause all routing?"
      description="Every new request to every Virtual API gets a 503 until you resume. Requests already in flight finish."
      action="Pause routing"
      onConfirm={() => set(true)}
    >
      <OctagonPauseIcon /> Pause routing
    </ConfirmButton>
  );
}
