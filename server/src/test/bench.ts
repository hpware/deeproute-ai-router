// Run the compiled benchmark via pnpm bench. Keep mock and client CPU out of router metrics.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createRouterApp } from '../app.js';

const concurrency = 80;
const warmup = 240;
const requests = 2400;
const usage = { prompt_tokens: 1024, completion_tokens: 32, total_tokens: 1056 };
const json = JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage });
const deltas = 'data: {"choices":[{"delta":{"content":"text"}}]}\n\n'.repeat(32);
const trailer = `data: ${JSON.stringify({ usage })}\n\ndata: [DONE]\n\n`;
const round = (n: number) => Number(n.toFixed(2));

async function load(url: string, count: number) {
  const times: number[] = [];
  const bodies = [false, true].map(stream => JSON.stringify({
    model: 'deepseek-chat', stream, messages: [{ role: 'user', content: 'a'.repeat(4096) }],
  }));
  const begin = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async (_, lane) => {
    for (let i = lane; i < count; i += concurrency) {
      const stream = i % 2;
      const start = performance.now();
      const res = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: bodies[stream],
        signal: AbortSignal.timeout(15000),
      });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), stream ? deltas + trailer : json);
      times.push(performance.now() - start);
    }
  }));
  const rps = count * 1000 / (performance.now() - begin);
  times.sort((a, b) => a - b);
  const percentile = (p: number) => round(times[Math.ceil(count * p) - 1]!);
  return { rps: round(rps), p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
}

async function client() {
  const mock = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (JSON.parse(body).stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(deltas);
        setImmediate(() => res.end(trailer));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(json);
      }
    });
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const addr = mock.address();
  assert(addr && typeof addr === 'object');
  process.send!(`http://127.0.0.1:${addr.port}/v1`);
  const [url] = await once(process, 'message');
  await load(url, warmup);
  process.send!('ready');
  await once(process, 'message');
  process.send!(await load(url, requests));
  mock.close();
}

async function benchmark() {
  const ctx = await createRouterApp({ dbPath: ':memory:', seedDefaults: false });
  const worker = fork(new URL(import.meta.url), ['client']);
  const message = async () => (await once(worker, 'message'))[0];
  worker.on('exit', code => {
    if (code) throw new Error(`Benchmark client exited with code ${code}`);
  });
  const lag = monitorEventLoopDelay({ resolution: 1 });
  let rss = 0, heap = 0;
  const sample = () => {
    const mem = process.memoryUsage();
    rss = Math.max(rss, mem.rss);
    heap = Math.max(heap, mem.heapUsed);
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    const baseUrl: string = await message();
    for (let i = 0; i < 8; i++) {
      const provider = ctx.store.createProvider({
        name: `Mock ${i}`, slug: `mock-${i}`, category: 'deepseek-free', preset: 'openrouter',
        baseUrl, defaultModel: 'mock-chat',
      });
      for (let j = 0; j < 3; j++) {
        ctx.store.createAccount({ providerId: provider.id, label: `account-${i}-${j}` });
      }
    }
    for (let i = 0; i < 5; i++) ctx.store.createEgressProfile({ name: `Direct ${i}`, kind: 'direct' });
    ctx.store.createVirtualApi({ name: 'Bench', slug: 'bench', strategy: 'alternating', requireAuth: false });
    const host = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    worker.send(`${host}/r/bench/v1/chat/completions`);
    assert.equal(await message(), 'ready');
    ctx.telemetry.flush();
    sample();
    timer = setInterval(sample, 5);
    lag.enable();
    const start = process.cpuUsage();
    worker.send('run');
    const latency = await message();
    ctx.telemetry.flush();
    const cpu = process.cpuUsage(start);
    sample();
    assert.equal(ctx.limiter.getGlobalRuntime().activeConcurrency, 0);
    assert.equal(ctx.store.getAllTimeStats().totalTokens, (requests + warmup) * usage.total_tokens);
    console.log(JSON.stringify({
      concurrency, requests, ...latency, cpuMs: round((cpu.user + cpu.system) / 1000),
      peakRssMiB: round(rss / 2 ** 20), peakHeapMiB: round(heap / 2 ** 20),
      lagP95Ms: round(lag.percentile(95) / 1e6), lagMaxMs: round(lag.max / 1e6),
    }));
  } finally {
    clearInterval(timer);
    lag.disable();
    worker.kill();
    await ctx.close();
  }
}

if (process.argv[2] === 'client') await client();
else await benchmark();
