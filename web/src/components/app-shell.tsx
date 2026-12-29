import { useEffect, useState, type ReactNode } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import {
  ChartColumnIcon,
  CpuIcon,
  GlobeIcon,
  KeyRoundIcon,
  LayersIcon,
  MenuIcon,
  MoonIcon,
  OctagonPauseIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  ShieldIcon,
  SplitIcon,
  SquareTerminalIcon,
  SunIcon,
  TriangleAlertIcon,
  UnplugIcon,
  type LucideIcon,
} from 'lucide-react';
import { KillSwitchButton } from '@/components/kill-switch';
import { useRouterData } from '@/components/router-data';
import { Button } from '@/components/ui/button';
import { DialogOverlay } from '@/components/ui/dialog';
import { Hint } from '@/components/ui/tooltip';
import { discardSafetyDraft, useSafetyDraft } from '@/hooks/use-safety-draft';
import type { Theme } from '@/hooks/use-theme';
import { formatDuration, plural } from '@/lib/format';
import { cn } from '@/lib/utils';

const NAV: Array<{ path: string; label: string; icon: LucideIcon; also?: string }> = [
  { path: 'overview', label: 'Overview', icon: ChartColumnIcon },
  { path: 'virtual-apis', label: 'Virtual APIs', icon: SplitIcon },
  { path: 'subscriptions', label: 'Subscriptions', icon: LayersIcon },
  { path: 'providers', label: 'API providers', icon: KeyRoundIcon },
  { path: 'egress', label: 'Egress & VPN', icon: GlobeIcon },
  { path: 'local', label: 'Local models', icon: CpuIcon },
  { path: 'safety', label: 'Safety', icon: ShieldIcon },
  { path: 'playground', label: 'Playground', icon: SquareTerminalIcon, also: 'logs' },
];

const COLLAPSE_KEY = 'deeproute-sidebar';

export function AppShell({
  path,
  theme,
  onToggleTheme,
  children,
}: {
  path: string;
  theme: Theme;
  onToggleTheme: () => void;
  children: ReactNode;
}) {
  const { health, overview } = useRouterData();
  const unsavedLimits = useSafetyDraft().changed.length;
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(COLLAPSE_KEY) === 'collapsed';
    } catch {
      return false;
    }
  });
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => setMenuOpen(false), [path]);

  // Moving between pages keeps the draft, closing the tab doesn't.
  useEffect(() => {
    if (unsavedLimits === 0) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsavedLimits]);

  const toggleCollapsed = () => {
    setCollapsed(!collapsed);
    try {
      localStorage.setItem(COLLAPSE_KEY, collapsed ? 'open' : 'collapsed');
    } catch {
      // Private mode: the choice just won't survive a reload.
    }
  };

  return (
    <div className="flex min-h-dvh">
      <aside
        className={cn(
          'sticky top-0 hidden h-dvh shrink-0 border-r bg-sidebar transition-[width] md:block',
          collapsed ? 'w-14' : 'w-60'
        )}
      >
        <Sidebar
          path={path}
          collapsed={collapsed}
          theme={theme}
          onToggleTheme={onToggleTheme}
          onToggleCollapsed={toggleCollapsed}
        />
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-12 items-center gap-2 border-b bg-sidebar px-3 md:hidden">
          <DialogPrimitive.Root open={menuOpen} onOpenChange={setMenuOpen}>
            <DialogPrimitive.Trigger asChild>
              <Button variant="ghost" size="icon" aria-label="Open menu">
                <MenuIcon />
              </Button>
            </DialogPrimitive.Trigger>
            <DialogPrimitive.Portal>
              <DialogOverlay />
              <DialogPrimitive.Content
                aria-describedby={undefined}
                className="fixed inset-y-0 left-0 z-50 w-64 border-r bg-sidebar outline-none data-[state=open]:animate-slide-in"
              >
                <DialogPrimitive.Title className="sr-only">Menu</DialogPrimitive.Title>
                <Sidebar
                  path={path}
                  collapsed={false}
                  theme={theme}
                  onToggleTheme={onToggleTheme}
                  onNavigate={() => setMenuOpen(false)}
                />
              </DialogPrimitive.Content>
            </DialogPrimitive.Portal>
          </DialogPrimitive.Root>
          <Brand collapsed={false} />
        </header>

        {health.error && (
          <Banner icon={UnplugIcon} title="Can’t reach the router.">
            Numbers below may be out of date. Retrying every few seconds.
          </Banner>
        )}
        {overview.data?.globalKillSwitch && (
          <Banner icon={OctagonPauseIcon} title="Routing is paused." action={<KillSwitchButton size="sm" />}>
            Every new request gets a 503.
          </Banner>
        )}
        {unsavedLimits > 0 && path !== 'safety' && (
          <Banner
            tone="warning"
            icon={TriangleAlertIcon}
            title="Your safety limits aren’t saved."
            action={
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={discardSafetyDraft}>
                  Discard
                </Button>
                <Button size="sm" asChild>
                  <a href="#/safety">Review</a>
                </Button>
              </div>
            }
          >
            {plural(unsavedLimits, 'change')} kept. The old limits apply until you save.
          </Banner>
        )}

        <main className="mx-auto grid w-full max-w-[88rem] min-w-0 content-start gap-5 p-4 sm:p-6 lg:p-8 [&>*]:min-w-0">
          {children}
        </main>
      </div>
    </div>
  );
}

function Banner({
  icon: Icon,
  title,
  tone = 'critical',
  action,
  children,
}: {
  icon: LucideIcon;
  title: string;
  tone?: 'critical' | 'warning';
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      role="alert"
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2.5 text-sm sm:px-6 lg:px-8',
        tone === 'critical' ? 'border-critical/40 bg-critical/12' : 'border-warning/40 bg-warning/12'
      )}
    >
      <Icon className={cn('size-4 shrink-0', tone === 'critical' ? 'text-critical' : 'text-warning')} />
      <p className="mr-auto">
        <span className="font-medium">{title}</span> {children}
      </p>
      {action}
    </div>
  );
}

/** Two lanes and the line switching between them: the product in one mark. */
function Brand({ collapsed, onClick }: { collapsed: boolean; onClick?: () => void }) {
  return (
    <a
      href="#/overview"
      onClick={onClick}
      aria-label="DeepRoute overview"
      className="flex items-center gap-2.5 rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      <svg viewBox="0 0 28 20" className="h-5 w-7 shrink-0" aria-hidden>
        <path d="M4 15 11 5l7 10 6-10" fill="none" stroke="var(--muted-foreground)" strokeWidth="2" />
        <circle cx="4" cy="15" r="3" fill="var(--lane-2)" />
        <circle cx="11" cy="5" r="3" fill="var(--lane-1)" />
        <circle cx="18" cy="15" r="3" fill="var(--lane-2)" />
        <circle cx="24" cy="5" r="3" fill="var(--lane-1)" />
      </svg>
      {!collapsed && <span className="text-[15px] font-semibold tracking-tight">DeepRoute</span>}
    </a>
  );
}

function Sidebar({
  path,
  collapsed,
  theme,
  onToggleTheme,
  onToggleCollapsed,
  onNavigate,
}: {
  path: string;
  collapsed: boolean;
  theme: Theme;
  onToggleTheme: () => void;
  onToggleCollapsed?: () => void;
  /** Fires on every link, the current page's included, since that one changes no route. */
  onNavigate?: () => void;
}) {
  const { health, overview } = useRouterData();
  const paused = overview.data?.globalKillSwitch ?? false;
  const status = health.error
    ? { dot: 'bg-critical', text: 'Offline' }
    : paused
      ? { dot: 'bg-warning', text: 'Paused' }
      : health.data
        ? { dot: 'bg-good', text: `Live, up ${formatDuration(health.data.uptimeSec)}` }
        : { dot: 'bg-input', text: 'Connecting' };

  const themeLabel = theme === 'dark' ? 'Use light theme' : 'Use dark theme';
  const collapseLabel = collapsed ? 'Expand sidebar' : 'Collapse sidebar';

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <div className={cn('grid gap-2 px-4 pt-4 pb-5', collapsed && 'justify-items-center px-0')}>
        <Brand collapsed={collapsed} onClick={onNavigate} />
        <p
          className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums"
          title={collapsed ? status.text : undefined}
        >
          <span className={cn('size-2 rounded-full', status.dot)} />
          <span className={cn(collapsed && 'sr-only')}>{status.text}</span>
        </p>
      </div>

      <nav aria-label="Main" className="grid gap-0.5 px-2">
        {NAV.map(({ path: target, label, icon: Icon, also }) => {
          const active = path === target || path === also;
          const link = (
            <a
              key={target}
              href={`#/${target}`}
              onClick={onNavigate}
              aria-current={active ? 'page' : undefined}
              aria-label={collapsed ? label : undefined}
              className={cn(
                'flex h-9 items-center gap-2.5 rounded-md px-3 text-sm outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50',
                collapsed && 'justify-center px-0',
                active
                  ? 'bg-card font-medium text-foreground shadow-sm ring-1 ring-input dark:bg-accent dark:ring-border'
                  : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
              )}
            >
              <Icon className="size-4 shrink-0" />
              {!collapsed && label}
            </a>
          );
          return collapsed ? (
            <Hint key={target} content={label}>
              {link}
            </Hint>
          ) : (
            link
          );
        })}
      </nav>

      <div className={cn('mt-auto grid gap-2 p-3', collapsed && 'justify-items-center px-0')}>
        {!collapsed && !paused && <KillSwitchButton size="sm" variant="outline" className="w-full" />}
        <div className={cn('flex gap-1', collapsed && 'flex-col')}>
          <Button variant="ghost" size="icon-sm" aria-label={themeLabel} title={themeLabel} onClick={onToggleTheme}>
            {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
          </Button>
          {onToggleCollapsed && (
            <Button
              variant="ghost"
              size="icon-sm"
              className={cn(!collapsed && 'ml-auto')}
              aria-label={collapseLabel}
              title={collapseLabel}
              onClick={onToggleCollapsed}
            >
              {collapsed ? <PanelLeftOpenIcon /> : <PanelLeftCloseIcon />}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
