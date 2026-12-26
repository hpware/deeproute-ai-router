import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRouterApp } from './app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_PORT = Number(process.env.PORT ?? 8787);
const PUBLIC_HOST = process.env.HOST ?? '127.0.0.1';

// Private Admin Dashboard & REST API runs on a separate port by default (8788)
// so you can safely expose PORT (8787) to the public internet for OpenAI clients.
// Set ADMIN_PORT equal to PORT only if you explicitly want a single combined listener.
const ADMIN_PORT = process.env.ADMIN_PORT !== undefined ? Number(process.env.ADMIN_PORT) : 8788;
const ADMIN_HOST = process.env.ADMIN_HOST ?? '127.0.0.1';
const PUBLIC_URL = process.env.DEEPROUTE_PUBLIC_URL?.trim().replace(/\/+$/, '') || null;
const SPLIT_SERVERS = ADMIN_PORT !== PUBLIC_PORT;

// Resolve web/dist from env override or relative to both src/ (tsx dev) and dist/ (built)
const candidateDistPaths = [
  ...(process.env.DEEPROUTE_WEB_DIST ? [path.resolve(process.env.DEEPROUTE_WEB_DIST)] : []),
  path.resolve(__dirname, '../../web/dist'),
  path.resolve(__dirname, '../../../web/dist'),
  path.resolve(__dirname, '../../../../web/dist'),
  path.resolve(process.cwd(), 'web/dist'),
  path.resolve(process.cwd(), '../web/dist'),
];

const webDistPath = candidateDistPaths.find((p) => fs.existsSync(p));

const ctx = await createRouterApp({
  dbPath: process.env.DEEPROUTE_DB_PATH ?? path.resolve(process.cwd(), 'data', 'deeproute.sqlite'),
  webDistPath,
  splitServers: SPLIT_SERVERS,
  publicPort: PUBLIC_PORT,
  adminPort: ADMIN_PORT,
  publicUrl: PUBLIC_URL,
  logger: false,
});

const shutdown = async () => {
  await ctx.close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await ctx.app.listen({ port: PUBLIC_PORT, host: PUBLIC_HOST });

if (SPLIT_SERVERS && ctx.adminApp) {
  await ctx.adminApp.listen({ port: ADMIN_PORT, host: ADMIN_HOST });
  console.log(`DeepRoute AI Router (Split Public/Private Mode):`);
  console.log(`  Public OpenAI Proxy:   http://${PUBLIC_HOST}:${PUBLIC_PORT}/v1/chat/completions`);
  console.log(`  Public Named Routes:   http://${PUBLIC_HOST}:${PUBLIC_PORT}/r/<slug>/v1/chat/completions`);
  console.log(`  Private Admin UI/API:  http://${ADMIN_HOST}:${ADMIN_PORT}`);
  if (PUBLIC_URL) {
    console.log(`  Advertised Public URL: ${PUBLIC_URL}`);
  }
} else {
  console.log(`DeepRoute AI Router listening on http://${PUBLIC_HOST}:${PUBLIC_PORT}`);
  console.log(`  OpenAI Proxy:  http://${PUBLIC_HOST}:${PUBLIC_PORT}/v1/chat/completions`);
  console.log(`  Named Routes:  http://${PUBLIC_HOST}:${PUBLIC_PORT}/r/<slug>/v1/chat/completions`);
  console.log(`  Admin API:     http://${PUBLIC_HOST}:${PUBLIC_PORT}/api/health`);
}
