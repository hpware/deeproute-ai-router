import { lazy, Suspense, type ComponentType } from 'react';
import { Toaster } from 'sonner';
import { AppShell } from '@/components/app-shell';
import { RouterDataProvider } from '@/components/router-data';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useHashRoute } from '@/hooks/use-hash-route';
import { useTheme } from '@/hooks/use-theme';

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
        <Toaster
          theme={theme}
          position="top-center"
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
