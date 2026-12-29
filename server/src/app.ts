import fs from 'node:fs';
import path from 'node:path';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { RouterDatabase } from './db/database.js';
import { TelemetryService } from './db/telemetry.js';
import { EgressManager } from './engine/egress.js';
import { SafetyLimiter } from './engine/limiter.js';
import { ProxyExecutor } from './engine/proxy.js';
import { QuotaMonitor } from './engine/quota.js';
import { RoutingEngine } from './engine/router.js';
import { SshTunnelManager } from './engine/ssh-tunnel.js';
import { VpnManager, type CommandRunner } from './engine/vpn.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerOpenAIRoutes } from './routes/openai.js';

export interface RouterAppContext {
  /** Primary listener: Public OpenAI proxy when splitServers=true, or combined server otherwise */
  app: FastifyInstance;
  /** Private Admin Dashboard & REST API listener when splitServers=true */
  adminApp: FastifyInstance | null;
  store: RouterDatabase;
  limiter: SafetyLimiter;
  egress: EgressManager;
  vpn: VpnManager;
  sshTunnels: SshTunnelManager;
  router: RoutingEngine;
  telemetry: TelemetryService;
  proxy: ProxyExecutor;
  quota: QuotaMonitor;
  close: () => Promise<void>;
}

const EXPOSED_PROXY_HEADERS = [
  'x-deeproute-request-id',
  'x-deeproute-provider',
  'x-deeproute-account',
  'x-deeproute-group',
  'x-deeproute-egress',
  'x-deeproute-egress-ip',
  'x-deeproute-attempts',
  'x-deeproute-model',
  'x-deeproute-data-trains',
  'x-deeproute-data-stores',
  'x-deeproute-off-peak',
];

function createFastifyInstance(logger: boolean): FastifyInstance {
  return Fastify({
    logger,
    bodyLimit: 16 * 1024 * 1024, // Hard ceiling; finer limit enforced by GlobalSafetyConfig
    keepAliveTimeout: 65_000,
    requestTimeout: 0, // Streaming LLM reasoning responses can stay open for minutes
    // Disable raw socket inactivity reaper (server.timeout): ProxyExecutor enforces
    // per-account/route ttftTimeoutMs & totalTimeoutMs and returns clean JSON or failover
    // instead of dropping slow reasoning/local-GPU clients with RemoteDisconnected at 30s.
    connectionTimeout: 0,
  });
}

/** How long in-flight requests (long SSE streams included) get to finish before being cut. */
const SHUTDOWN_GRACE_MS = 5000;

/** How long aborted requests get to record their telemetry before the database closes. */
const SHUTDOWN_DRAIN_MS = 2000;

/**
 * Cutting a connection does not finish its request: the executor records the abort on a later
 * tick. Track the calls so shutdown can wait for them.
 */
function trackProxyRequests(proxy: ProxyExecutor): Set<Promise<void>> {
  const inFlight = new Set<Promise<void>>();
  const handle = proxy.handleProxyRequest.bind(proxy);
  proxy.handleProxyRequest = (...args) => {
    const request: Promise<void> = handle(...args).finally(() => inFlight.delete(request));
    inFlight.add(request);
    return request;
  };
  return inFlight;
}

async function settleWithin(requests: Set<Promise<void>>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.allSettled(requests),
    new Promise((resolve) => (timer = setTimeout(resolve, ms))),
  ]);
  clearTimeout(timer);
}

/**
 * Builds the shutdown routine. Repeated calls (e.g. SIGINT then SIGTERM) share one run.
 * Listeners close first so no new request can touch a torn-down tunnel or a closed database.
 */
function createShutdown(
  apps: FastifyInstance[],
  deps: {
    quota: QuotaMonitor;
    router: RoutingEngine;
    sshTunnels: SshTunnelManager;
    egress: EgressManager;
    telemetry: TelemetryService;
    store: RouterDatabase;
    inFlight: Set<Promise<void>>;
  }
): () => Promise<void> {
  let closing: Promise<void> | null = null;
  const run = async () => {
    deps.quota.stop();
    deps.router.stop();
    const force = setTimeout(() => {
      for (const app of apps) app.server.closeAllConnections();
    }, SHUTDOWN_GRACE_MS);
    try {
      await Promise.all(apps.map((app) => app.close()));
    } finally {
      clearTimeout(force);
    }
    await settleWithin(deps.inFlight, SHUTDOWN_DRAIN_MS);
    await deps.sshTunnels.stopAll();
    deps.egress.destroyAll();
    await settleWithin(deps.inFlight, SHUTDOWN_DRAIN_MS); // anything only a dead socket could unblock
    deps.telemetry.stop(); // flushes what the drained requests recorded
    deps.store.close();
  };
  return () => (closing ??= run());
}

async function attachDashboardStatic(target: FastifyInstance, webDist?: string): Promise<void> {
  if (!webDist || !fs.existsSync(webDist)) return;
  await target.register(fastifyStatic, {
    root: webDist,
    prefix: '/',
    wildcard: false,
  });
  target.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/') || req.url.startsWith('/v1/') || req.url.startsWith('/r/')) {
      return reply.status(404).send({ error: 'Not found' });
    }
    return reply.sendFile('index.html');
  });
}

export async function createRouterApp(options?: {
  dbPath?: string;
  seedDefaults?: boolean;
  telemetryFlushMs?: number;
  quotaPollMs?: number;
  webDistPath?: string;
  logger?: boolean;
  /** When true, `app` serves ONLY OpenAI proxy routes (/v1, /r, /health) and `adminApp` serves the private dashboard & /api/* */
  splitServers?: boolean;
  publicPort?: number;
  adminPort?: number;
  publicUrl?: string | null;
  /** Replaces the wg-quick / ip executor (tests) */
  vpnRunner?: CommandRunner;
}): Promise<RouterAppContext> {
  const dbPath =
    options?.dbPath ??
    process.env.DEEPROUTE_DB_PATH ??
    path.resolve(process.cwd(), 'data', 'deeproute.sqlite');

  const store = new RouterDatabase(dbPath, { seedDefaults: options?.seedDefaults });
  const limiter = new SafetyLimiter();
  const egress = new EgressManager();
  const vpn = new VpnManager(store, options?.vpnRunner);
  const sshTunnels = new SshTunnelManager(store);
  const quota = new QuotaMonitor(store, egress);
  const router = new RoutingEngine(store, limiter, quota);
  const telemetry = new TelemetryService(store, limiter, options?.telemetryFlushMs ?? 1000);
  const proxy = new ProxyExecutor(store, limiter, egress, router, telemetry, quota);
  const inFlight = trackProxyRequests(proxy);
  const logger = options?.logger ?? false;
  await vpn.reconcileOnStartup();
  sshTunnels.startAutoConnect();
  const testing = dbPath === ':memory:' || process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT;
  const quotaPollMs = options?.quotaPollMs ?? (testing ? 0 : 120_000);
  if (quotaPollMs > 0) quota.startBackgroundPolling(quotaPollMs);

  const endpointMeta = {
    splitMode: Boolean(options?.splitServers),
    publicPort: options?.publicPort ?? null,
    adminPort: options?.adminPort ?? null,
    publicUrl: options?.publicUrl ?? null,
  };

  if (options?.splitServers) {
    // 1. Public OpenAI Proxy Listener (NO /api/* admin endpoints, NO dashboard UI)
    const publicApp = createFastifyInstance(logger);
    await publicApp.register(cors, {
      origin: true,
      methods: ['GET', 'POST', 'OPTIONS'],
      exposedHeaders: EXPOSED_PROXY_HEADERS,
    });
    publicApp.get('/health', async () => ({ status: 'ok' }));
    registerOpenAIRoutes(publicApp, { store, proxy, router });
    publicApp.setNotFoundHandler((_req, reply) =>
      reply.status(404).send({ error: { message: 'Not found', type: 'not_found' } })
    );

    // 2. Private Admin Dashboard Listener (Admin API + UI + same-origin Playground proxy)
    // Restrict CORS to same-origin (origin: false) so external websites in a browser cannot
    // read /api/* secrets or mutate router config cross-origin.
    const adminApp = createFastifyInstance(logger);
    await adminApp.register(cors, {
      origin: false,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      exposedHeaders: EXPOSED_PROXY_HEADERS,
    });
    registerAdminRoutes(adminApp, {
      store,
      quota,
      limiter,
      egress,
      vpn,
      sshTunnels,
      telemetry,
      endpointMeta,
    });
    registerOpenAIRoutes(adminApp, { store, proxy, router });
    await attachDashboardStatic(adminApp, options?.webDistPath);

    return {
      app: publicApp,
      adminApp,
      store,
      limiter,
      egress,
      vpn,
      sshTunnels,
      router,
      telemetry,
      proxy,
      quota,
      close: createShutdown([publicApp, adminApp], { quota, router, sshTunnels, egress, telemetry, store, inFlight }),
    };
  }

  // Combined single-listener mode (used by unit tests / single-port setups)
  const app = createFastifyInstance(logger);
  await app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposedHeaders: EXPOSED_PROXY_HEADERS,
  });
  app.get('/health', async () => ({ status: 'ok' }));
  registerAdminRoutes(app, {
    store,
    quota,
    limiter,
    egress,
    vpn,
    sshTunnels,
    telemetry,
    endpointMeta,
  });
  registerOpenAIRoutes(app, { store, proxy, router });
  await attachDashboardStatic(app, options?.webDistPath);

  return {
    app,
    adminApp: null,
    store,
    limiter,
    egress,
    vpn,
    sshTunnels,
    router,
    telemetry,
    proxy,
    quota,
    close: createShutdown([app], { quota, router, sshTunnels, egress, telemetry, store, inFlight }),
  };
}
