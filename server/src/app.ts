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
import { RoutingEngine } from './engine/router.js';
import { VpnManager } from './engine/vpn.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerOpenAIRoutes } from './routes/openai.js';

export interface RouterAppContext {
  app: FastifyInstance;
  store: RouterDatabase;
  limiter: SafetyLimiter;
  egress: EgressManager;
  vpn: VpnManager;
  router: RoutingEngine;
  telemetry: TelemetryService;
  proxy: ProxyExecutor;
  close: () => Promise<void>;
}

export async function createRouterApp(options?: {
  dbPath?: string;
  seedDefaults?: boolean;
  telemetryFlushMs?: number;
  webDistPath?: string;
  logger?: boolean;
}): Promise<RouterAppContext> {
  const dbPath =
    options?.dbPath ??
    process.env.DEEPROUTE_DB_PATH ??
    path.resolve(process.cwd(), 'data', 'deeproute.sqlite');

  const store = new RouterDatabase(dbPath, { seedDefaults: options?.seedDefaults });
  const limiter = new SafetyLimiter();
  const egress = new EgressManager();
  const vpn = new VpnManager(store);
  const router = new RoutingEngine(store, limiter);
  const telemetry = new TelemetryService(store, limiter, options?.telemetryFlushMs ?? 1000);
  const proxy = new ProxyExecutor(store, limiter, egress, router, telemetry);

  const app = Fastify({
    logger: options?.logger ?? false,
    bodyLimit: 16 * 1024 * 1024, // Hard ceiling; finer limit enforced by GlobalSafetyConfig
    keepAliveTimeout: 65_000,
    requestTimeout: 0, // Streaming LLM reasoning responses can stay open for minutes
    connectionTimeout: 30_000,
  });

  await app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposedHeaders: [
      'x-deeproute-request-id',
      'x-deeproute-provider',
      'x-deeproute-account',
      'x-deeproute-egress',
      'x-deeproute-egress-ip',
      'x-deeproute-attempts',
      'x-deeproute-model',
      'x-deeproute-data-trains',
      'x-deeproute-data-stores',
      'x-deeproute-off-peak',
    ],
  });

  registerAdminRoutes(app, { store, limiter, egress, vpn, telemetry });
  registerOpenAIRoutes(app, { store, proxy });

  // Serve built shadcn/ui web frontend in production if present
  const webDist = options?.webDistPath;
  if (webDist && fs.existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: '/',
      wildcard: false,
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/v1/') || req.url.startsWith('/r/')) {
        return reply.status(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return {
    app,
    store,
    limiter,
    egress,
    vpn,
    router,
    telemetry,
    proxy,
    close: async () => {
      router.stop();
      telemetry.stop();
      egress.destroyAll();
      await app.close();
      store.close();
    },
  };
}
