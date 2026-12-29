import { lazy, Suspense, useEffect, useRef, useState, type ComponentType, type FormEvent } from 'react';
import { Toaster, toast } from 'sonner';
import { AppShell } from '@/components/app-shell';
import { RouterDataProvider, useRouterData } from '@/components/router-data';
import { Field } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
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
import { TooltipProvider } from '@/components/ui/tooltip';
import { useHashRoute } from '@/hooks/use-hash-route';
import { useTheme } from '@/hooks/use-theme';
import {
  api,
  ApiError,
  clearAdminToken,
  getAdminToken,
  notifyAdminUnlocked,
  onAdminAuthRequired,
  setAdminToken,
} from '@/lib/api';

const Overview = lazy(() => import('@/pages/overview'));
const Traffic = lazy(() => import('@/pages/traffic'));

const HOME = { title: 'Overview', Page: Overview };

const PAGES: Record<string, { title: string; Page: ComponentType }> = {
  overview: HOME,
  'virtual-apis': { title: 'Virtual APIs', Page: lazy(() => import('@/pages/virtual-apis')) },
  subscriptions: { title: 'Subscriptions', Page: lazy(() => import('@/pages/subscriptions')) },
  providers: { title: 'API providers', Page: lazy(() => import('@/pages/providers')) },
  egress: { title: 'Egress & VPN', Page: lazy(() => import('@/pages/egress')) },
  local: { title: 'Local models', Page: lazy(() => import('@/pages/local-models')) },
  safety: { title: 'Safety', Page: lazy(() => import('@/pages/safety')) },
  playground: { title: 'Playground', Page: Traffic },
  logs: { title: 'Request logs', Page: Traffic },
};

export function App() {
  const route = useHashRoute();
  const [theme, toggleTheme] = useTheme();
  const path = Object.hasOwn(PAGES, route.path) ? route.path : 'overview';
  const { title, Page } = PAGES[path] ?? HOME;

  useEffect(() => {
    document.title = `${title} · DeepRoute`;
  }, [title]);

  return (
    <TooltipProvider delayDuration={250}>
      <RouterDataProvider>
        <AppShell path={path} theme={theme} onToggleTheme={toggleTheme}>
          <AdminTokenGate />
          <Suspense fallback={null}>
            <Page />
          </Suspense>
        </AppShell>
        <Toaster
          theme={theme}
          position="bottom-right"
          toastOptions={{
            style: {
              background: 'var(--popover)',
              color: 'var(--popover-foreground)',
              borderColor: 'var(--border)',
            },
          }}
        />
      </RouterDataProvider>
    </TooltipProvider>
  );
}

/** Asks for the token once. After a dismissal it waits as a notice instead of popping up on every poll. */
function AdminTokenGate() {
  const { accounts, refreshAll } = useRouterData();
  const [locked, setLocked] = useState(false);
  const dismissed = useRef(false);
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState(() => getAdminToken());
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    return onAdminAuthRequired((background) => {
      setLocked(true);
      if (!background || !dismissed.current) setOpen(true);
    });
  }, []);

  const dismiss = () => {
    dismissed.current = true;
    setOpen(false);
  };

  if (!open) {
    // Accounts are polled constantly, so once they load the token is no longer missing.
    if (!locked || !accounts.error) return null;
    return (
      <Card role="alert" className="flex flex-wrap items-center gap-3 border-warning/50 px-5 py-3 text-sm">
        <p className="mr-auto">
          <span className="font-medium">Admin token required.</span> Nothing here loads or saves until you enter it.
        </p>
        <Button size="sm" onClick={() => setOpen(true)}>
          Enter token
        </Button>
      </Card>
    );
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setError('Enter the admin token configured in DEEPROUTE_ADMIN_TOKEN.');
      return;
    }
    setSubmitting(true);
    setError(null);
    setAdminToken(trimmed);
    try {
      await api.providers();
      notifyAdminUnlocked();
      await refreshAll();
      dismissed.current = false;
      setLocked(false);
      setOpen(false);
      toast.success('Admin session unlocked');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearAdminToken();
        setError('That token was rejected by the router. Check DEEPROUTE_ADMIN_TOKEN and try again.');
      } else {
        const reason = err instanceof ApiError ? err.message : 'Can’t reach the router.';
        setError(`Couldn’t check the token: ${reason} It’s still saved in this tab, so try again in a moment.`);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && dismiss()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Admin token required</DialogTitle>
          <DialogDescription>
            This DeepRoute instance requires <code className="font-mono text-xs">DEEPROUTE_ADMIN_TOKEN</code> for
            admin API access. The token is kept only in this browser tab’s session storage.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <DialogBody className="grid gap-3">
            <Field label="Admin token">
              {(id) => (
                <Input
                  id={id}
                  type="password"
                  autoFocus
                  required
                  placeholder="Enter DEEPROUTE_ADMIN_TOKEN"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                />
              )}
            </Field>
            {error && <p className="text-[13px] text-critical">{error}</p>}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={dismiss}>
              Dismiss
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? 'Verifying…' : 'Unlock admin UI'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
