import { lazy, Suspense, useEffect, useState, type ComponentType, type FormEvent } from 'react';
import { Toaster, toast } from 'sonner';
import { AppShell } from '@/components/app-shell';
import { RouterDataProvider, useRouterData } from '@/components/router-data';
import { Field } from '@/components/shared';
import { Button } from '@/components/ui/button';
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
import { api, clearAdminToken, getAdminToken, onAdminAuthRequired, setAdminToken } from '@/lib/api';

const Overview = lazy(() => import('@/pages/overview'));
const Traffic = lazy(() => import('@/pages/traffic'));

const PAGES: Record<string, ComponentType> = {
  overview: Overview,
  'virtual-apis': lazy(() => import('@/pages/virtual-apis')),
  subscriptions: lazy(() => import('@/pages/subscriptions')),
  providers: lazy(() => import('@/pages/providers')),
  egress: lazy(() => import('@/pages/egress')),
  local: lazy(() => import('@/pages/local-models')),
  safety: lazy(() => import('@/pages/safety')),
  playground: Traffic,
  logs: Traffic,
};

export function App() {
  const route = useHashRoute();
  const [theme, toggleTheme] = useTheme();
  const path = Object.hasOwn(PAGES, route.path) ? route.path : 'overview';
  const Page = PAGES[path] ?? Overview;

  return (
    <TooltipProvider delayDuration={250}>
      <RouterDataProvider>
        <AppShell path={path} theme={theme} onToggleTheme={toggleTheme}>
          <Suspense fallback={null}>
            <Page />
          </Suspense>
        </AppShell>
        <AdminTokenGate />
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

function AdminTokenGate() {
  const { refreshAll } = useRouterData();
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState(() => getAdminToken());
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    return onAdminAuthRequired(() => {
      setOpen(true);
    });
  }, []);

  if (!open) return null;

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
      await refreshAll();
      setOpen(false);
      toast.success('Admin session unlocked');
    } catch {
      clearAdminToken();
      setError('That token was rejected by the router. Check DEEPROUTE_ADMIN_TOKEN and try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && setOpen(false)}>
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
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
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
