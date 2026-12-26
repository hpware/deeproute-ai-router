import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRouterApp } from './app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? '127.0.0.1';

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
  logger: false,
});

const shutdown = async () => {
  await ctx.close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await ctx.app.listen({ port: PORT, host: HOST });
console.log(`DeepRoute AI Router listening on http://127.0.0.1:${PORT}`);
console.log(`  OpenAI Proxy:  http://127.0.0.1:${PORT}/v1/chat/completions`);
console.log(`  Named Routes:  http://127.0.0.1:${PORT}/r/<slug>/v1/chat/completions`);
console.log(`  Admin API:     http://127.0.0.1:${PORT}/api/health`);
