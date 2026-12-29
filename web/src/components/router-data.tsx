import { createContext, use, useCallback, useEffect, useMemo, type ReactNode } from 'react';
import type {
  Account,
  AnalyticsOverview,
  EgressProfile,
  GlobalSafetyConfig,
  Provider,
  ProviderPresetDefinition,
  SubscriptionGroup,
  VirtualApi,
} from '@deeproute/shared';
import { useResource, type Resource } from '@/hooks/use-resource';
import { api, type HealthInfo } from '@/lib/api';

interface RouterData {
  health: Resource<HealthInfo>;
  /** Always the last 24 hours; the chart range is loaded separately. */
  overview: Resource<AnalyticsOverview>;
  presets: Resource<ProviderPresetDefinition[]>;
  providers: Resource<Provider[]>;
  accounts: Resource<Account[]>;
  egress: Resource<EgressProfile[]>;
  virtualApis: Resource<VirtualApi[]>;
  subscriptionGroups: Resource<SubscriptionGroup[]>;
  safety: Resource<GlobalSafetyConfig>;
  refreshAll: () => Promise<void>;
}

const RouterDataContext = createContext<RouterData | null>(null);

const LIVE_MS = 3000;
const CONFIG_MS = 15_000;

const loadOverview = () => api.overview(24);

export function RouterDataProvider({ children }: { children: ReactNode }) {
  const health = useResource(api.health, 5000);
  const overview = useResource(loadOverview, LIVE_MS);
  const presets = useResource(api.presets);
  const providers = useResource(api.providers, CONFIG_MS);
  const accounts = useResource(api.accounts, LIVE_MS);
  const egress = useResource(api.egress, CONFIG_MS);
  const virtualApis = useResource(api.virtualApis, LIVE_MS);
  const subscriptionGroups = useResource(api.subscriptionGroups, CONFIG_MS);
  const safety = useResource(api.safety, CONFIG_MS);

  // Presets load once because they never change, so only a failed load is tried again.
  useEffect(() => {
    if (!presets.error) return;
    const timer = setInterval(() => void presets.refresh(), LIVE_MS);
    return () => clearInterval(timer);
  }, [presets.error, presets.refresh]);

  const refreshAll = useCallback(async () => {
    await Promise.all([
      health.refresh(),
      overview.refresh(),
      presets.refresh(),
      providers.refresh(),
      accounts.refresh(),
      egress.refresh(),
      virtualApis.refresh(),
      subscriptionGroups.refresh(),
      safety.refresh(),
    ]);
  }, [
    health.refresh,
    overview.refresh,
    presets.refresh,
    providers.refresh,
    accounts.refresh,
    egress.refresh,
    virtualApis.refresh,
    subscriptionGroups.refresh,
    safety.refresh,
  ]);

  const value = useMemo(
    () => ({
      health,
      overview,
      presets,
      providers,
      accounts,
      egress,
      virtualApis,
      subscriptionGroups,
      safety,
      refreshAll,
    }),
    [
      health,
      overview,
      presets,
      providers,
      accounts,
      egress,
      virtualApis,
      subscriptionGroups,
      safety,
      refreshAll,
    ]
  );
  return <RouterDataContext value={value}>{children}</RouterDataContext>;
}

export function useRouterData(): RouterData {
  const data = use(RouterDataContext);
  if (!data) throw new Error('useRouterData must be used inside RouterDataProvider');
  return data;
}
