import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, type TestContext } from 'node:test';
import type {
  Account, AccountUpstreamQuota, LocalDiscoveryResult, ProviderPreset, ProviderPresetDefinition,
} from '@deeproute/shared';
import { createRouterApp, type RouterAppContext } from '../app.js';
import { RouterDatabase } from '../db/database.js';
import { PROVIDER_PRESETS } from '../db/presets.js';
import { isOffPeakActive } from '../engine/limiter.js';

interface MockServer {
  server: http.Server;
  url: string;
  hits: Array<{ path: string; auth?: string; body: Record<string, unknown> }>;
  setBehavior: (
    fn: (req: http.IncomingMessage, body: Record<string, unknown>, res: http.ServerResponse) => void
  ) => void;
  close: () => Promise<void>;
}

async function startMockUpstream(defaultName: string): Promise<MockServer> {
  const hits: MockServer['hits'] = [];
  let behavior: (
    req: http.IncomingMessage,
    body: Record<string, unknown>,
    res: http.ServerResponse
  ) => void = (_req, body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `chatcmpl_${defaultName}`,
        object: 'chat.completion',
        model: body.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: `hello from ${defaultName} (${String(body.model)})`,
            },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
        },
      })
    );
  };

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [{ name: 'deepseek-r1:32b' }, { name: 'deepseek-r1:70b' }],
        })
      );
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let parsed: Record<string, unknown> = {};
      try {
        parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        parsed = {};
      }
      hits.push({
        path: req.url || '',
        auth: req.headers.authorization,
        body: parsed,
      });
      behavior(req, parsed, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    server,
    url: `http://127.0.0.1:${port}`,
    hits,
    setBehavior: (fn) => {
      behavior = fn;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('DeepRoute AI Router End-to-End', () => {
  let ctx: RouterAppContext;
  let upstreamA: MockServer;
  let upstreamB: MockServer;
  let localOllama: MockServer;
  let routerUrl: string;

  before(async () => {
    upstreamA = await startMockUpstream('provider-A');
    upstreamB = await startMockUpstream('provider-B');
    localOllama = await startMockUpstream('local-ollama');

    ctx = await createRouterApp({
      dbPath: ':memory:',
      seedDefaults: false,
      telemetryFlushMs: 0,
    });
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = ctx.app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    routerUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await ctx.close();
    await upstreamA.close();
    await upstreamB.close();
    await localOllama.close();
  });

  it('returns provider names and pre-sync catalog sizes for individual and bulk discovery', async (t) => {
    // Isolate bulk refresh from the providers created by the routing tests.
    const { app, store, close } = await createRouterApp({ dbPath: ':memory:', seedDefaults: false });
    t.after(close);
    const local = store.createProvider({
      name: 'Office GPU',
      slug: 'office-gpu',
      category: 'local',
      preset: 'ollama',
      baseUrl: `${localOllama.url}/v1`,
      defaultModel: '',
      isLocal: true,
    });
    store.updateProvider(local.id, { discoveredModels: ['old-model'] });
    const offline = store.createProvider({
      name: 'Missing account ID',
      slug: 'missing-account',
      category: 'cloud-api',
      preset: 'cloudflare',
      baseUrl: `${localOllama.url}/accounts/{accountId}/ai/v1`,
      defaultModel: '',
    });
    store.updateProvider(offline.id, { discoveredModels: ['cached'] });

    const single = await app.inject({ method: 'POST', url: `/api/providers/${local.id}/discover` });
    assert.equal(single.statusCode, 200);
    const discovered = single.json<LocalDiscoveryResult>();
    assert.equal(discovered.providerName, local.name);
    assert.equal(discovered.previousCount, 1);
    assert.deepEqual(discovered.models, ['deepseek-r1:32b', 'deepseek-r1:70b']);

    const bulk = await app.inject({ method: 'POST', url: '/api/models/refresh' });
    assert.equal(bulk.statusCode, 200);
    const { results } = bulk.json<{ results: LocalDiscoveryResult[] }>();
    assert.equal(results.length, 2);
    const healthy = results.find((r) => r.providerId === local.id);
    assert.equal(healthy?.reachable, true);
    assert.equal(healthy.providerName, local.name);
    assert.equal(healthy.previousCount, 2);
    const failed = results.find((r) => r.providerId === offline.id);
    assert.equal(failed?.reachable, false);
    assert.equal(failed.providerName, offline.name);
    assert.equal(failed.previousCount, 1);
    assert.deepEqual(failed.models, []);
    assert.deepEqual(store.getProvider(offline.id)?.discoveredModels, ['cached']);
  });

  it('routes every other request (alternating) across providers/accounts with model mapping', async () => {
    const pA = ctx.store.createProvider({
      name: 'OpenRouter Free',
      slug: 'openrouter-a',
      category: 'deepseek-free',
      preset: 'openrouter',
      baseUrl: `${upstreamA.url}/v1`,
      defaultModel: 'deepseek/deepseek-r1:free',
      modelMap: { 'deepseek-r1': 'deepseek/deepseek-r1:free' },
    });
    const pB = ctx.store.createProvider({
      name: 'NVIDIA NIM',
      slug: 'nvidia-b',
      category: 'deepseek-free',
      preset: 'nvidia-nim',
      baseUrl: `${upstreamB.url}/v1`,
      defaultModel: 'deepseek-ai/deepseek-r1',
      modelMap: { 'deepseek-r1': 'deepseek-ai/deepseek-r1' },
    });

    const accA = ctx.store.createAccount({
      providerId: pA.id,
      label: 'OR-Acct-1',
      apiKey: 'sk-or-test-1',
    });
    const accB = ctx.store.createAccount({
      providerId: pB.id,
      label: 'NIM-Acct-1',
      apiKey: 'nvapi-test-2',
    });

    const vapi = ctx.store.createVirtualApi({
      name: 'DeepSeek Alternator',
      slug: 'ds-alt',
      strategy: 'alternating',
      alternateEvery: 1,
      targets: [
        { accountId: accA.id, weight: 1, order: 0 },
        { accountId: accB.id, weight: 1, order: 1 },
      ],
      fallbackToLocal: false,
    });

    const routedAccounts: string[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await fetch(`${routerUrl}/r/${vapi.slug}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${vapi.apiKey}`,
        },
        body: JSON.stringify({
          model: 'deepseek-r1',
          messages: [{ role: 'user', content: `Ping ${i}` }],
        }),
      });
      assert.equal(res.status, 200);
      routedAccounts.push(res.headers.get('x-deeproute-account') || '');
      const json = (await res.json()) as { model: string };
      if (i % 2 === 0) {
        assert.equal(json.model, 'deepseek/deepseek-r1:free');
      } else {
        assert.equal(json.model, 'deepseek-ai/deepseek-r1');
      }
    }

    assert.deepEqual(routedAccounts, ['OR-Acct-1', 'NIM-Acct-1', 'OR-Acct-1', 'NIM-Acct-1']);
    assert.equal(upstreamA.hits[0]?.auth, 'Bearer sk-or-test-1');
    assert.equal(upstreamB.hits[0]?.auth, 'Bearer nvapi-test-2');
  });

  it('fails over on HTTP 429, applies cooldown, and spills over to local models', async () => {
    const pLocal = ctx.store.createProvider({
      name: 'Ollama Local',
      slug: 'ollama-test',
      category: 'local',
      preset: 'ollama',
      baseUrl: `${localOllama.url}/v1`,
      defaultModel: 'deepseek-r1:32b',
      modelMap: { 'deepseek-r1': 'deepseek-r1:32b' },
      isLocal: true,
    });
    ctx.store.createAccount({
      providerId: pLocal.id,
      label: 'Local-GPU-1',
      apiKey: '',
    });

    // Test local model auto-discovery via /api/tags
    const discRes = await fetch(`${routerUrl}/api/providers/${pLocal.id}/discover`, {
      method: 'POST',
    });
    assert.equal(discRes.status, 200);
    const disc = (await discRes.json()) as { reachable: boolean; models: string[] };
    assert.equal(disc.reachable, true);
    assert.deepEqual(disc.models, ['deepseek-r1:32b', 'deepseek-r1:70b']);

    // Force BOTH cloud upstreams to return 429 so request must spill over to Local Ollama
    upstreamA.setBehavior((_req, _body, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '30' });
      res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
    });
    upstreamB.setBehavior((_req, _body, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '30' });
      res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
    });

    const vapi = ctx.store.getVirtualApiBySlug('ds-alt')!;
    ctx.store.updateVirtualApi(vapi.id, { fallbackToLocal: true, maxRetries: 4 });

    const res = await fetch(`${routerUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vapi.apiKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-r1',
        messages: [{ role: 'user', content: 'Need fallback to local!' }],
      }),
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-deeproute-account'), 'Local-GPU-1');
    assert.equal(res.headers.get('x-deeproute-attempts'), '3');

    // Reset accounts for subsequent tests
    ctx.limiter.resetAllAccounts();
    upstreamA.setBehavior((_req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_a_reset',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        })
      );
    });
  });

  it('streams SSE responses with DeepSeek reasoning_content and extracts usage', async () => {
    const pStream = ctx.store.createProvider({
      name: 'DeepSeek Stream Mock',
      slug: 'ds-stream',
      category: 'cloud-api',
      preset: 'deepseek',
      baseUrl: `${upstreamB.url}/v1`,
      defaultModel: 'deepseek-reasoner',
    });
    const accStream = ctx.store.createAccount({
      providerId: pStream.id,
      label: 'DS-Stream-Acct',
      apiKey: 'sk-ds-stream',
    });
    const vapiStream = ctx.store.createVirtualApi({
      name: 'Stream Route',
      slug: 'stream-route',
      targets: [{ accountId: accStream.id, weight: 1, order: 0 }],
      fallbackToLocal: false,
    });

    upstreamB.setBehavior((_req, _body, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Thinking...' } }] })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '42' } }] })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 200, completion_tokens: 300, total_tokens: 500 },
        })}\n\n`
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const res = await fetch(`${routerUrl}/r/stream-route/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vapiStream.apiKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-reasoner',
        stream: true,
        messages: [{ role: 'user', content: 'What is 6*7?' }],
      }),
    });

    assert.equal(res.status, 200);
    const sseText = await res.text();
    assert.ok(sseText.includes('reasoning_content'));
    assert.ok(sseText.includes('"42"'));
    assert.ok(sseText.includes('[DONE]'));

    ctx.telemetry.flush();
    const logs = ctx.store.listRequestLogs(5);
    assert.equal(logs[0]?.stream, true);
    assert.equal(logs[0]?.totalTokens, 500);
  });

  it('enforces max_tokens clamp, route RPM limits, global kill switch, and 1B+ token accounting', async () => {
    let observedMaxTokens: unknown = null;
    upstreamB.setBehavior((_req, body, res) => {
      observedMaxTokens = body.max_tokens;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_big',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'huge' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 750_000_000,
            completion_tokens: 500_000_000,
            total_tokens: 1_250_000_000, // 1.25 billion tokens!
          },
        })
      );
    });

    const vapiLimited = ctx.store.createVirtualApi({
      name: 'Limited Route',
      slug: 'limited-route',
      targets: ctx.store.getVirtualApiBySlug('stream-route')!.targets,
      fallbackToLocal: false,
      limits: { rpm: 1, maxTokensPerRequest: 2048 },
    });

    // First request succeeds, clamps max_tokens from 999999 -> 2048, records 1.25B tokens
    const res1 = await fetch(`${routerUrl}/r/limited-route/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vapiLimited.apiKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        max_tokens: 999_999,
        messages: [{ role: 'user', content: 'Clamp test' }],
      }),
    });
    assert.equal(res1.status, 200);
    assert.equal(observedMaxTokens, 2048);

    // Second request immediately triggers route RPM limit (429)
    const res2 = await fetch(`${routerUrl}/r/limited-route/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vapiLimited.apiKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'Should be rate limited' }],
      }),
    });
    assert.equal(res2.status, 429);

    // Verify 64-bit 1B+ token analytics overview
    const overview = ctx.telemetry.getOverview(24);
    assert.ok(overview.totalTokensAllTime >= 1_250_000_000);
    assert.equal(overview.billionTokenProgressPct, 100);

    // Verify global kill switch blocks requests with 503
    ctx.store.updateGlobalConfig({ globalKillSwitch: true });
    const resKill = await fetch(`${routerUrl}/r/stream-route/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ctx.store.getVirtualApiBySlug('stream-route')!.apiKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'Blocked' }],
      }),
    });
    assert.equal(resKill.status, 503);
    // Lift globalTpm for subsequent test since we just logged 1.25B tokens in the 60s window
    ctx.store.updateGlobalConfig({ globalKillSwitch: false, globalTpm: 0 });
  });

  it('routes outbound traffic through configured HTTP Proxy egress profile', async () => {
    // Spin up a real local HTTP forward proxy to verify proxy egress path
    let proxiedRequests = 0;
    const proxyServer = http.createServer((clientReq, clientRes) => {
      proxiedRequests += 1;
      const targetUrl = new URL(clientReq.url!);
      const fwd = http.request(
        targetUrl,
        {
          method: clientReq.method,
          headers: clientReq.headers,
        },
        (upstreamRes) => {
          clientRes.writeHead(upstreamRes.statusCode ?? 200, upstreamRes.headers);
          upstreamRes.pipe(clientRes);
        }
      );
      clientReq.pipe(fwd);
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxyServer.address() as { port: number }).port;

    try {
      const egress = ctx.store.createEgressProfile({
        name: 'VPN Gluetun HTTP Proxy',
        kind: 'http-proxy',
        proxyUrl: `http://127.0.0.1:${proxyPort}`,
        region: 'eu-central-vpn',
      });

      const pProxy = ctx.store.createProvider({
        name: 'Proxied DeepSeek',
        slug: 'proxied-ds',
        category: 'deepseek-free',
        preset: 'chutes',
        baseUrl: `${upstreamA.url}/v1`,
        defaultModel: 'deepseek-ai/DeepSeek-V3',
      });

      const accProxy = ctx.store.createAccount({
        providerId: pProxy.id,
        label: 'VPN-Account-1',
        apiKey: 'sk-vpn-1',
        egressProfileId: egress.id,
      });

      const vapiProxy = ctx.store.createVirtualApi({
        name: 'VPN Route',
        slug: 'vpn-route',
        targets: [{ accountId: accProxy.id, weight: 1, order: 0 }],
        fallbackToLocal: false,
      });

      const res = await fetch(`${routerUrl}/r/vpn-route/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${vapiProxy.apiKey}`,
        },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages: [{ role: 'user', content: 'Via VPN proxy!' }],
        }),
      });

      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-deeproute-egress'), 'VPN Gluetun HTTP Proxy');
      assert.equal(proxiedRequests, 1);
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });

  it('handles 60 simultaneous concurrent requests (streaming + JSON) with alternating split and zero leaked concurrency', async () => {
    const CONCURRENCY = 60;
    // Hold replies until all requests arrive, even on a busy CI worker.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const timeout = setTimeout(release, 5000);
    timeout.unref();
    let inFlight = 0;
    let peakInFlight = 0;

    const delayedResponder = (tag: string) => (_req: http.IncomingMessage, body: Record<string, unknown>, res: http.ServerResponse) => {
      inFlight += 1;
      if (inFlight > peakInFlight) peakInFlight = inFlight;

      if (inFlight === CONCURRENCY) {
        clearTimeout(timeout);
        release();
      }
      void gate.then(() => {
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `stream-${tag}` } }] })}\n\n`);
          res.write(
            `data: ${JSON.stringify({
              choices: [],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `chatcmpl_conc_${tag}`,
              object: 'chat.completion',
              model: body.model,
              choices: [{ index: 0, message: { role: 'assistant', content: `json-${tag}` }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            })
          );
        }
        inFlight -= 1;
      });
    };

    upstreamA.setBehavior(delayedResponder('A'));
    upstreamB.setBehavior(delayedResponder('B'));

    const accounts = ctx.store.listAccounts();
    const accA = accounts.find((a) => a.label === 'OR-Acct-1')!;
    const accB = accounts.find((a) => a.label === 'NIM-Acct-1')!;

    const vapiLoad = ctx.store.createVirtualApi({
      name: 'High Concurrency Alternator',
      slug: 'conc-60',
      strategy: 'alternating',
      alternateEvery: 1,
      targets: [
        { accountId: accA.id, weight: 1, order: 0 },
        { accountId: accB.id, weight: 1, order: 1 },
      ],
      fallbackToLocal: false,
      limits: { maxConcurrency: 100, rpm: 1000 },
    });

    const results = await Promise.all(
      Array.from({ length: CONCURRENCY }, async (_, i) => {
        const res = await fetch(`${routerUrl}/r/conc-60/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${vapiLoad.apiKey}`,
          },
          body: JSON.stringify({
            model: 'deepseek-r1',
            stream: i % 2 === 0,
            messages: [{ role: 'user', content: `Concurrent #${i}` }],
          }),
        });
        const text = await res.text();
        return {
          status: res.status,
          account: res.headers.get('x-deeproute-account'),
          bodyOk: text.length > 0,
        };
      })
    );

    assert.equal(results.length, CONCURRENCY);
    for (const r of results) {
      assert.equal(r.status, 200);
      assert.equal(r.bodyOk, true);
    }

    const countA = results.filter((r) => r.account === 'OR-Acct-1').length;
    const countB = results.filter((r) => r.account === 'NIM-Acct-1').length;
    assert.equal(countA, 30);
    assert.equal(countB, 30);
    assert.equal(peakInFlight, CONCURRENCY);

    // Ensure zero leaked concurrency counters after burst finishes
    assert.equal(ctx.limiter.getGlobalRuntime().activeConcurrency, 0);
    ctx.router.flushCounters();
    ctx.telemetry.flush();
  });

  it('rotates requests across 5 bind-ip egress interfaces and manages built-in WireGuard VPN profiles', async () => {
    // 1. Create 5 bind-ip egress profiles simulating 5 Proxmox node exit interfaces
    const fiveProfiles = Array.from({ length: 5 }, (_, i) =>
      ctx.store.createEgressProfile({
        name: `NIC ens${18 + i} (Exit #${i + 1})`,
        kind: 'bind-ip',
        bindIp: '127.0.0.1', // loopback valid on test host; verifies per-profile agent + rotation
        region: `ens${18 + i}`,
      })
    );

    const accounts = ctx.store.listAccounts();
    const accA = accounts.find((a) => a.label === 'OR-Acct-1')!;

    const vapiFiveNic = ctx.store.createVirtualApi({
      name: '5-Interface Exit Pool',
      slug: 'five-nic-pool',
      strategy: 'round-robin',
      targets: [{ accountId: accA.id, weight: 1, order: 0 }],
      egressRotationIds: fiveProfiles.map((p) => p.id),
      fallbackToLocal: false,
    });

    upstreamA.setBehavior((_req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_5nic',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        })
      );
    });

    const seenExits: string[] = [];
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${routerUrl}/r/five-nic-pool/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${vapiFiveNic.apiKey}`,
        },
        body: JSON.stringify({
          model: 'deepseek-r1',
          messages: [{ role: 'user', content: `NIC hop ${i}` }],
        }),
      });
      assert.equal(res.status, 200);
      seenExits.push(res.headers.get('x-deeproute-egress') || '');
    }

    assert.deepEqual(seenExits, [
      'NIC ens18 (Exit #1)',
      'NIC ens19 (Exit #2)',
      'NIC ens20 (Exit #3)',
      'NIC ens21 (Exit #4)',
      'NIC ens22 (Exit #5)',
      'NIC ens18 (Exit #1)',
      'NIC ens19 (Exit #2)',
      'NIC ens20 (Exit #3)',
      'NIC ens21 (Exit #4)',
      'NIC ens22 (Exit #5)',
    ]);

    // 2. Test built-in WireGuard VPN profile creation, sanitization, redaction & PBR export
    const sampleWgConf = [
      '[Interface]',
      'PrivateKey = SUPER_SECRET_WG_PRIVATE_KEY_123456=',
      'Address = 10.66.0.2/32',
      'DNS = 1.1.1.1',
      'PostUp = echo SHOULD_BE_STRIPPED',
      '[Peer]',
      'PublicKey = PEER_PUBLIC_KEY_ABCDEF=',
      'Endpoint = 198.51.100.10:51820',
      'AllowedIPs = 0.0.0.0/0',
    ].join('\n');

    const vpnCreateRes = await fetch(`${routerUrl}/api/vpn-profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Mullvad NL-01',
        protocol: 'wireguard',
        region: 'nl-ams',
        providerHint: 'mullvad',
        rawConfig: sampleWgConf,
        autoCreateEgress: true,
      }),
    });
    assert.equal(vpnCreateRes.status, 201);
    const createdVpn = (await vpnCreateRes.json()) as {
      id: string;
      interfaceName: string;
      routingTable: number;
      tunnelIp: string;
      endpoint: string;
      egressProfileId: string;
      configPreview: string;
    };
    assert.equal(createdVpn.tunnelIp, '10.66.0.2');
    assert.equal(createdVpn.endpoint, '198.51.100.10:51820');
    assert.ok(createdVpn.egressProfileId);
    assert.ok(!createdVpn.configPreview.includes('SUPER_SECRET_WG_PRIVATE_KEY'));
    assert.ok(!createdVpn.configPreview.includes('SHOULD_BE_STRIPPED'));

    const exportRes = await fetch(`${routerUrl}/api/vpn-profiles/${createdVpn.id}/export`);
    assert.equal(exportRes.status, 200);
    const exported = (await exportRes.json()) as {
      wgQuickConfig: string;
      gluetunComposeYaml: string;
    };
    assert.ok(exported.wgQuickConfig.includes(`Table = ${createdVpn.routingTable}`));
    assert.ok(exported.wgQuickConfig.includes(`ip rule add from 10.66.0.2/32 table ${createdVpn.routingTable}`));
    assert.ok(!exported.wgQuickConfig.includes('SHOULD_BE_STRIPPED'));
    assert.ok(exported.gluetunComposeYaml.includes('qmcgaw/gluetun:latest'));
    const deletion = await ctx.app.inject({ method: 'DELETE', url: '/api/vpn-profiles/' + createdVpn.id });
    assert.equal(deletion.statusCode, 200);
    assert.equal(ctx.store.getEgressProfile(createdVpn.egressProfileId)?.enabled, false);
  });

  it('safely encodes non-Latin account labels in response headers and fails closed on disabled pinned egress', async () => {
    const disabledEgress = ctx.store.createEgressProfile({
      name: 'Disabled VPN',
      kind: 'socks5-proxy',
      proxyUrl: 'socks5h://127.0.0.1:19999',
      enabled: false,
    });

    const prov = ctx.store.listProviders().find((p) => p.slug === 'openrouter-a')!;
    const accPinnedOff = ctx.store.createAccount({
      providerId: prov.id,
      label: 'Pinned-Off-VPN',
      apiKey: 'sk-pinned-off',
      egressProfileId: disabledEgress.id,
    });
    const accUnicode = ctx.store.createAccount({
      providerId: prov.id,
      label: '主要帳號',
      apiKey: 'sk-unicode',
    });

    const vapiFailClosed = ctx.store.createVirtualApi({
      name: 'Fail Closed Route',
      slug: 'fail-closed-test',
      strategy: 'priority-failover',
      targets: [{ accountId: accPinnedOff.id, weight: 1, order: 0 }],
      fallbackToLocal: false,
    });

    // Disabled pinned egress must NOT leak out host IP -> must return 503
    const resLeak = await fetch(`${routerUrl}/r/fail-closed-test/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vapiFailClosed.apiKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-r1',
        messages: [{ role: 'user', content: 'Must not leak' }],
      }),
    });
    assert.equal(resLeak.status, 503);

    // Non-Latin account label ("主要帳號") must succeed without ERR_INVALID_CHAR
    const vapiUnicode = ctx.store.createVirtualApi({
      name: 'Unicode Header Route',
      slug: 'unicode-test',
      targets: [{ accountId: accUnicode.id, weight: 1, order: 0 }],
      fallbackToLocal: false,
    });
    const resUni = await fetch(`${routerUrl}/r/unicode-test/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vapiUnicode.apiKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-r1',
        messages: [{ role: 'user', content: 'Hello unicode' }],
      }),
    });
    assert.equal(resUni.status, 200);
    assert.equal(decodeURIComponent(resUni.headers.get('x-deeproute-account') || ''), '主要帳號');
  });

  it('enforces provider RPM/TPD locks (e.g. 200k tokens/day), data privacy & -train aliases, and off-peak hours', async () => {
    // 1. Unit-verify off-peak midnight wrap-around (DeepSeek 16:30 -> 00:30 UTC)
    const dsSchedule = {
      enabled: true,
      startUtc: '16:30',
      endUtc: '00:30',
      mode: 'off-peak-only' as const,
      offPeakLimitMultiplier: 2,
    };
    assert.equal(isOffPeakActive(dsSchedule, Date.parse('2026-12-25T23:00:00Z')), true);
    assert.equal(isOffPeakActive(dsSchedule, Date.parse('2026-12-25T00:15:00Z')), true);
    assert.equal(isOffPeakActive(dsSchedule, Date.parse('2026-12-25T12:00:00Z')), false);

    // 2. Create a training provider with a 200k TPD lock + deepseek-v4.1-flash-train mapping
    const provTrain = ctx.store.createProvider({
      name: 'Free Train Provider',
      slug: 'free-train-prov',
      category: 'deepseek-free',
      preset: 'openrouter',
      baseUrl: `${upstreamA.url}/v1`,
      defaultModel: 'deepseek/deepseek-v4.1-flash-train:free',
      modelMap: {
        'deepseek-v4.1-flash-train': 'deepseek/deepseek-v4.1-flash-train:free',
        'deepseek-v4.1-flash': 'deepseek/deepseek-v4.1-flash-train:free',
      },
      limits: { rpm: 30, tpd: 200_000 },
      dataPolicy: {
        storesData: true,
        trainsOnData: true,
        zeroDataRetention: false,
        notes: 'Free tier trains on prompts',
      },
    });

    // And a ZDR / no-training backup provider
    const provZdr = ctx.store.createProvider({
      name: 'ZDR Private Provider',
      slug: 'zdr-private-prov',
      category: 'cloud-api',
      preset: 'nvidia-nim',
      baseUrl: `${upstreamB.url}/v1`,
      defaultModel: 'deepseek-v4.1-flash',
      modelMap: {
        'deepseek-v4.1-flash': 'nvidia/deepseek-v4.1-flash',
      },
      limits: { rpm: 30, tpd: 5_000_000 },
      dataPolicy: {
        storesData: false,
        trainsOnData: false,
        zeroDataRetention: true,
        notes: 'Zero retention',
      },
    });

    const accTrain = ctx.store.createAccount({
      providerId: provTrain.id,
      label: 'Train-Acct',
      apiKey: 'sk-train',
      priority: 1,
    });
    const accZdr = ctx.store.createAccount({
      providerId: provZdr.id,
      label: 'ZDR-Acct',
      apiKey: 'sk-zdr',
      priority: 2,
    });

    // Respond with 210,000 tokens from upstreamA so provTrain immediately hits its 200k TPD lock
    upstreamA.setBehavior((_req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_tpd',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'from train' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 150_000, completion_tokens: 60_000, total_tokens: 210_000 },
        })
      );
    });
    upstreamB.setBehavior((_req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_zdr',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'from zdr' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 50, completion_tokens: 50, total_tokens: 100 },
        })
      );
    });

    // Route allowing training: 1st request uses Train-Acct (deepseek-v4.1-flash-train), consumes 210k > 200k TPD lock
    const vapiAny = ctx.store.createVirtualApi({
      name: 'Priority Any Privacy',
      slug: 'priv-any',
      strategy: 'priority-failover',
      privacyMode: 'any',
      targets: [
        { accountId: accTrain.id, weight: 1, order: 0 },
        { accountId: accZdr.id, weight: 1, order: 1 },
      ],
      fallbackToLocal: false,
    });

    const r1 = await fetch(`${routerUrl}/r/priv-any/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapiAny.apiKey}` },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash-train',
        messages: [{ role: 'user', content: 'First call' }],
      }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-deeproute-account'), 'Train-Acct');
    assert.equal(r1.headers.get('x-deeproute-model'), 'deepseek/deepseek-v4.1-flash-train:free');
    assert.equal(r1.headers.get('x-deeproute-data-trains'), 'true');
    assert.equal(r1.headers.get('x-deeproute-data-stores'), 'true');

    // 2nd request: provTrain is now locked by its 200k TPD cap -> automatically fails over to ZDR-Acct!
    const r2 = await fetch(`${routerUrl}/r/priv-any/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapiAny.apiKey}` },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash-train',
        messages: [{ role: 'user', content: 'Second call after 200k TPD lock' }],
      }),
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-deeproute-account'), 'ZDR-Acct');
    assert.equal(r2.headers.get('x-deeproute-model'), 'nvidia/deepseek-v4.1-flash');
    assert.equal(r2.headers.get('x-deeproute-data-trains'), 'false');

    // 3. No-training Virtual API lock skips provTrain even with fresh limits
    const vapiNoTrain = ctx.store.createVirtualApi({
      name: 'No Training Route',
      slug: 'priv-no-train',
      strategy: 'priority-failover',
      privacyMode: 'no-training',
      targets: [
        { accountId: accTrain.id, weight: 1, order: 0 },
        { accountId: accZdr.id, weight: 1, order: 1 },
      ],
      fallbackToLocal: false,
    });
    const r3 = await fetch(`${routerUrl}/r/priv-no-train/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapiNoTrain.apiKey}` },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'Private prompt' }],
      }),
    });
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get('x-deeproute-account'), 'ZDR-Acct');
    assert.equal(r3.headers.get('x-deeproute-data-trains'), 'false');

    // 4. Off-peak-only lock skips a provider outside its UTC window
    const nowUtcHour = new Date().getUTCHours();
    // Pick a 1-hour window guaranteed to be outside the current UTC hour
    const lockedStart = `${String((nowUtcHour + 3) % 24).padStart(2, '0')}:00`;
    const lockedEnd = `${String((nowUtcHour + 4) % 24).padStart(2, '0')}:00`;
    const provOffPeakLocked = ctx.store.createProvider({
      name: 'Off-Peak Only Provider',
      slug: 'off-peak-locked',
      category: 'cloud-api',
      preset: 'deepseek',
      baseUrl: `${upstreamA.url}/v1`,
      defaultModel: 'deepseek-chat',
      offPeak: {
        enabled: true,
        startUtc: lockedStart,
        endUtc: lockedEnd,
        mode: 'off-peak-only',
        offPeakLimitMultiplier: 1,
      },
    });
    const accOffPeak = ctx.store.createAccount({
      providerId: provOffPeakLocked.id,
      label: 'OffPeak-Only-Acct',
      apiKey: 'sk-op',
    });
    const vapiOffPeak = ctx.store.createVirtualApi({
      name: 'Off-Peak Test Route',
      slug: 'off-peak-route',
      strategy: 'priority-failover',
      targets: [
        { accountId: accOffPeak.id, weight: 1, order: 0 },
        { accountId: accZdr.id, weight: 1, order: 1 },
      ],
      fallbackToLocal: false,
    });
    const r4 = await fetch(`${routerUrl}/r/off-peak-route/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapiOffPeak.apiKey}` },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'Outside off-peak' }],
      }),
    });
    assert.equal(r4.status, 200);
    assert.equal(r4.headers.get('x-deeproute-account'), 'ZDR-Acct');
  });

  it('rotates evenly across 5 exits with 5 unpinned targets and rejects invalid off-peak times', async () => {
    // 1. Regression for 5-target / 5-exit modulo skew
    const fiveExits = Array.from({ length: 5 }, (_, i) =>
      ctx.store.createEgressProfile({
        name: `MultiTarget-Exit-${i + 1}`,
        kind: 'bind-ip',
        bindIp: '127.0.0.1',
        region: `nic-${i + 1}`,
      })
    );
    const prov = ctx.store.listProviders().find((p) => p.slug === 'openrouter-a')!;
    const fiveAccounts = Array.from({ length: 5 }, (_, i) =>
      ctx.store.createAccount({
        providerId: prov.id,
        label: `Pool-Acct-${i + 1}`,
        apiKey: `sk-pool-${i + 1}`,
        priority: i + 1,
      })
    );

    const vapi5x5 = ctx.store.createVirtualApi({
      name: '5x5 Priority Exit Pool',
      slug: 'five-by-five',
      strategy: 'priority-failover',
      targets: fiveAccounts.map((a, order) => ({ accountId: a.id, weight: 1, order })),
      egressRotationIds: fiveExits.map((e) => e.id),
      fallbackToLocal: false,
    });

    upstreamA.setBehavior((_req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_5x5',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        })
      );
    });

    const exitsUsed: string[] = [];
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${routerUrl}/r/five-by-five/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapi5x5.apiKey}` },
        body: JSON.stringify({ model: 'deepseek-r1', messages: [{ role: 'user', content: `5x5 ${i}` }] }),
      });
      assert.equal(res.status, 200);
      exitsUsed.push(res.headers.get('x-deeproute-egress') || '');
    }

    assert.deepEqual(exitsUsed, [
      'MultiTarget-Exit-1',
      'MultiTarget-Exit-2',
      'MultiTarget-Exit-3',
      'MultiTarget-Exit-4',
      'MultiTarget-Exit-5',
      'MultiTarget-Exit-1',
      'MultiTarget-Exit-2',
      'MultiTarget-Exit-3',
      'MultiTarget-Exit-4',
      'MultiTarget-Exit-5',
    ]);

    // 2. Regression for invalid off-peak UTC times (e.g. "25:61", "24:00")
    assert.equal(
      isOffPeakActive({
        enabled: true,
        startUtc: '25:61',
        endUtc: '00:30',
        mode: 'off-peak-only',
        offPeakLimitMultiplier: 1,
      }),
      false
    );
    assert.equal(
      isOffPeakActive({
        enabled: true,
        startUtc: '16:30',
        endUtc: '24:00',
        mode: 'off-peak-only',
        offPeakLimitMultiplier: 1,
      }),
      false
    );

    const badOffPeakRes = await fetch(`${routerUrl}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad Schedule Provider',
        slug: 'bad-schedule-prov',
        category: 'cloud-api',
        preset: 'custom',
        baseUrl: `${upstreamA.url}/v1`,
        defaultModel: 'deepseek-chat',
        offPeak: {
          enabled: true,
          startUtc: '25:61',
          endUtc: '00:30',
          mode: 'off-peak-only',
          offPeakLimitMultiplier: 1,
        },
      }),
    });
    assert.equal(badOffPeakRes.status, 400);
  });

  it('isolates public OpenAI proxy from private admin dashboard & /api/* in split server mode', async () => {
    const splitCtx = await createRouterApp({
      dbPath: ':memory:',
      seedDefaults: true,
      telemetryFlushMs: 0,
      splitServers: true,
      publicPort: 8787,
      adminPort: 8788,
      publicUrl: 'https://ai.example.com',
    });

    try {
      await splitCtx.app.listen({ port: 0, host: '127.0.0.1' });
      await splitCtx.adminApp!.listen({ port: 0, host: '127.0.0.1' });
      const pubPort = (splitCtx.app.server.address() as { port: number }).port;
      const admPort = (splitCtx.adminApp!.server.address() as { port: number }).port;
      const pubUrl = `http://127.0.0.1:${pubPort}`;
      const admUrl = `http://127.0.0.1:${admPort}`;

      // Public port exposes /health and authenticated /v1/models, NEVER / or /api/*
      const defaultVapi = splitCtx.store.listVirtualApis()[0]!;
      assert.equal((await fetch(`${pubUrl}/health`)).status, 200);
      assert.equal((await fetch(`${pubUrl}/v1/models`)).status, 401);
      assert.equal(
        (
          await fetch(`${pubUrl}/v1/models`, {
            headers: { Authorization: `Bearer ${defaultVapi.apiKey}` },
          })
        ).status,
        200
      );
      assert.equal((await fetch(`${pubUrl}/`)).status, 404);
      assert.equal((await fetch(`${pubUrl}/api/health`)).status, 404);
      assert.equal((await fetch(`${pubUrl}/api/providers`)).status, 404);
      assert.equal((await fetch(`${pubUrl}/api/virtual-apis`)).status, 404);
      assert.equal((await fetch(`${pubUrl}/api/vpn-profiles`)).status, 404);

      // Private admin port serves /api/* and reports split metadata + publicUrl
      const adminHealthRes = await fetch(`${admUrl}/api/health`);
      assert.equal(adminHealthRes.status, 200);
      const adminHealth = (await adminHealthRes.json()) as {
        splitMode: boolean;
        publicPort: number;
        adminPort: number;
        publicUrl: string;
      };
      assert.equal(adminHealth.splitMode, true);
      assert.equal(adminHealth.publicPort, 8787);
      assert.equal(adminHealth.adminPort, 8788);
      assert.equal(adminHealth.publicUrl, 'https://ai.example.com');
      assert.equal((await fetch(`${admUrl}/api/providers`)).status, 200);
    } finally {
      await splitCtx.close();
    }
  });

  it('fetches upstream /api/models with account auth and serves GET /api/models', async () => {
    let seenAuth: string | undefined;
    const apiModelsServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/models') {
        seenAuth = req.headers.authorization;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [{ id: 'deepseek-v4.1-flash-train' }, { id: 'deepseek-r1-0528' }],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => apiModelsServer.listen(0, '127.0.0.1', resolve));
    const port = (apiModelsServer.address() as { port: number }).port;

    try {
      const prov = ctx.store.createProvider({
        name: 'Custom API Models Gateway',
        slug: 'custom-api-models',
        category: 'deepseek-free',
        preset: 'custom',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        defaultModel: 'deepseek-v4.1-flash-train',
      });
      ctx.store.createAccount({
        providerId: prov.id,
        label: 'Discovery-Auth-Acct',
        apiKey: 'sk-discover-secret',
      });

      const discRes = await fetch(`${routerUrl}/api/providers/${prov.id}/discover`, {
        method: 'POST',
      });
      assert.equal(discRes.status, 200);
      const disc = (await discRes.json()) as { reachable: boolean; models: string[] };
      assert.equal(disc.reachable, true);
      assert.deepEqual(disc.models, ['deepseek-v4.1-flash-train', 'deepseek-r1-0528']);
      assert.equal(seenAuth, 'Bearer sk-discover-secret');

      const catalogRes = await fetch(`${routerUrl}/api/models`);
      assert.equal(catalogRes.status, 200);
      const catalog = (await catalogRes.json()) as { models: string[]; byProvider: unknown[] };
      assert.ok(catalog.models.includes('deepseek-r1-0528'));
      assert.ok(catalog.models.includes('deepseek-v4.1-flash-train'));
      assert.ok(catalog.byProvider.length > 0);
    } finally {
      await new Promise<void>((resolve) => apiModelsServer.close(() => resolve()));
    }
  });

  it('supports Cloudflare Workers AI multi-account {accountId} routing, validation, and paginated /ai/models/search discovery', async () => {
    const seenPaths: string[] = [];
    const cfServer = http.createServer((req, res) => {
      seenPaths.push(req.url || '');
      if (req.method === 'GET' && req.url?.includes('/ai/models/search')) {
        const isPage2 = req.url.includes('page=2');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            result_info: { page: isPage2 ? 2 : 1, per_page: 100, total_pages: 2 },
            result: isPage2
              ? [
                  {
                    id: 'uuid-page2-qwen',
                    name: '@cf/qwen/qwen3-32b',
                    task: { name: 'Text Generation' },
                  },
                ]
              : [
                  {
                    id: 'uuid-opaque-1111',
                    name: '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b',
                    task: { name: 'Text Generation' },
                  },
                  {
                    id: 'uuid-opaque-2222',
                    name: '@cf/meta/llama-4-scout-17b-16e-instruct',
                    task: { name: 'Text Generation' },
                  },
                  {
                    id: 'uuid-opaque-img',
                    name: '@cf/stabilityai/stable-diffusion-xl-base-1.0',
                    task: { name: 'Text-to-Image' },
                  },
                ],
          })
        );
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl_cf',
            object: 'chat.completion',
            model: body.model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'cf ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          })
        );
      });
    });
    await new Promise<void>((resolve) => cfServer.listen(0, '127.0.0.1', resolve));
    const port = (cfServer.address() as { port: number }).port;

    try {
      const cfProv = ctx.store.createProvider({
        name: 'Cloudflare Workers AI',
        slug: 'cf-workers-ai',
        category: 'deepseek-free',
        preset: 'cloudflare',
        baseUrl: `http://127.0.0.1:${port}/client/v4/accounts/{accountId}/ai/v1`,
        defaultModel: '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b',
        modelMap: { 'deepseek-r1': '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b' },
      });

      // Validation: reject missing, malformed, and path-traversal Cloudflare Account IDs
      for (const badId of [undefined, 'not-hex', '..', '../admin']) {
        const badRes = await fetch(`${routerUrl}/api/accounts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: cfProv.id,
            label: 'Bad-CF',
            apiKey: 'cf-token',
            externalAccountId: badId,
          }),
        });
        assert.equal(badRes.status, 400);
      }

      const cfId1 = '0123456789abcdef0123456789abcdef';
      const cfId2 = 'fedcba9876543210fedcba9876543210';

      const acc1Res = await fetch(`${routerUrl}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: cfProv.id,
          label: 'CF-Acct-1',
          apiKey: 'cf-token-1',
          externalAccountId: cfId1,
        }),
      });
      assert.equal(acc1Res.status, 201);
      const cfAcc1 = (await acc1Res.json()) as { id: string };

      const acc2Res = await fetch(`${routerUrl}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: cfProv.id,
          label: 'CF-Acct-2',
          apiKey: 'cf-token-2',
          externalAccountId: cfId2,
        }),
      });
      assert.equal(acc2Res.status, 201);
      const cfAcc2 = (await acc2Res.json()) as { id: string };

      // Live paginated model discovery prefers @cf/... `name` over UUID `id` and filters out Text-to-Image
      const discRes = await fetch(`${routerUrl}/api/providers/${cfProv.id}/discover`, {
        method: 'POST',
      });
      assert.equal(discRes.status, 200);
      const disc = (await discRes.json()) as { reachable: boolean; models: string[] };
      assert.equal(disc.reachable, true);
      assert.deepEqual(disc.models, [
        '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b',
        '@cf/meta/llama-4-scout-17b-16e-instruct',
        '@cf/qwen/qwen3-32b',
      ]);

      // Pre-save probe-url supports externalAccountId explicitly
      const probeUrlRes = await fetch(`${routerUrl}/api/models/probe-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: `http://127.0.0.1:${port}/client/v4/accounts/{accountId}/ai/v1`,
          preset: 'cloudflare',
          externalAccountId: cfId2,
        }),
      });
      assert.equal(probeUrlRes.status, 200);
      const probed = (await probeUrlRes.json()) as { reachable: boolean; models: string[] };
      assert.equal(probed.reachable, true);
      assert.ok(probed.models.includes('@cf/qwen/qwen3-32b'));

      // Alternating Virtual API routes request #1 -> cfId1, #2 -> cfId2
      const cfVapi = ctx.store.createVirtualApi({
        name: 'CF Alternating',
        slug: 'cf-alt',
        strategy: 'alternating',
        alternateEvery: 1,
        targets: [
          { accountId: cfAcc1.id, weight: 1, order: 0 },
          { accountId: cfAcc2.id, weight: 1, order: 1 },
        ],
        fallbackToLocal: false,
      });

      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${routerUrl}/r/cf-alt/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfVapi.apiKey}` },
          body: JSON.stringify({ model: 'deepseek-r1', messages: [{ role: 'user', content: `hi ${i}` }] }),
        });
        assert.equal(res.status, 200);
      }

      assert.ok(seenPaths.includes(`/client/v4/accounts/${cfId1}/ai/v1/chat/completions`));
      assert.ok(seenPaths.includes(`/client/v4/accounts/${cfId2}/ai/v1/chat/completions`));
    } finally {
      await new Promise<void>((resolve) => cfServer.close(() => resolve()));
    }
  });

  it('groups Claude Subs and GPT/Codex Subs (CLIProxyAPI import, fill-first, session affinity, /v1/messages & /v1/responses)', async () => {
    // Mock upstream handling both Anthropic /v1/messages and OpenAI /v1/responses
    let claudeSub1429 = false;
    const claudeHits: Array<{ auth: string; version: string | undefined; model: string }> = [];
    const gptHits: Array<{ auth: string; path: string; model: string }> = [];

    const subUpstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        const auth = String(req.headers.authorization ?? req.headers['x-api-key'] ?? '');
        const urlPath = req.url ?? '';

        if (urlPath.endsWith('/messages')) {
          claudeHits.push({
            auth,
            version: req.headers['anthropic-version'] as string | undefined,
            model: String(body.model ?? ''),
          });
          // Simulate Sub #1 hitting rate limit once toggled
          if (claudeSub1429 && auth.includes('claude-oauth-sub-1')) {
            res.writeHead(429, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: '429 sub1' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'msg_123',
              type: 'message',
              role: 'assistant',
              model: body.model,
              content: [{ type: 'text', text: 'Hello from Claude Sub' }],
              usage: { input_tokens: 120, output_tokens: 45 },
            })
          );
          return;
        }

        if (urlPath.endsWith('/responses')) {
          gptHits.push({ auth, path: urlPath, model: String(body.model ?? '') });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'resp_456',
              object: 'response',
              model: body.model,
              output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hello from GPT Sub' }] }],
              usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 },
            })
          );
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => subUpstream.listen(0, '127.0.0.1', resolve));
    const port = (subUpstream.address() as { port: number }).port;

    try {
      // Create mock Anthropic & OpenAI providers pointing to local test server
      const claudeProv = ctx.store.createProvider({
        name: 'Anthropic / Claude Subs',
        slug: 'claude-subs-test',
        category: 'cloud-api',
        preset: 'anthropic',
        apiFormat: 'anthropic',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        defaultModel: '',
        defaultHeaders: { 'anthropic-version': '2023-06-01' },
      });
      const gptProv = ctx.store.createProvider({
        name: 'OpenAI / GPT Codex Subs',
        slug: 'gpt-subs-test',
        category: 'cloud-api',
        preset: 'openai',
        apiFormat: 'openai',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        defaultModel: '',
      });

      // 1. Import CLIProxyAPI auth JSON payloads for 2 Claude subs + 2 GPT/Codex subs
      const importClaudeRes = await fetch(`${routerUrl}/api/subscription-groups/import-cliproxy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: claudeProv.id,
          items: [
            {
              filename: 'claude-sub1.json',
              content: JSON.stringify({
                type: 'claude',
                email: 'alice@claude.test',
                access_token: 'claude-oauth-sub-1',
              }),
            },
            {
              filename: 'claude-sub2.json',
              content: JSON.stringify({
                type: 'claude',
                email: 'bob@claude.test',
                access_token: 'claude-oauth-sub-2',
              }),
            },
          ],
        }),
      });
      assert.equal(importClaudeRes.status, 201);
      const importClaude = (await importClaudeRes.json()) as {
        importedCount: number;
        imported: Array<{ groupId: string; family: string; accountId: string }>;
      };
      assert.equal(importClaude.importedCount, 2);
      assert.equal(importClaude.imported[0]!.family, 'claude');
      const claudeGroupId = importClaude.imported[0]!.groupId;
      assert.equal(importClaude.imported[1]!.groupId, claudeGroupId);

      const importGptRes = await fetch(`${routerUrl}/api/subscription-groups/import-cliproxy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: gptProv.id,
          groupId: null,
          egressProfileId: null,
          items: [
            {
              filename: 'codex-sub1.json',
              content: JSON.stringify({
                type: 'codex',
                email: 'dev1@openai.test',
                account_id: 'acct_codex_1',
                token: { access_token: 'gpt-oauth-sub-1' },
              }),
            },
            {
              filename: 'codex-sub2.json',
              content: JSON.stringify({
                type: 'codex',
                email: 'dev2@openai.test',
                token: { access_token: 'gpt-oauth-sub-2' },
              }),
            },
          ],
        }),
      });
      assert.equal(importGptRes.status, 201);

      // Also verify null providerId + null groupId works (exact UI auto-mode payload)
      const autoNullImportRes = await fetch(`${routerUrl}/api/subscription-groups/import-cliproxy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          familyOverride: 'auto',
          groupId: null,
          providerId: null,
          egressProfileId: null,
          items: [
            {
              filename: 'codex-auto-null.json',
              content: JSON.stringify({
                type: 'codex',
                email: 'auto@openai.test',
                access_token: 'gpt-oauth-auto',
              }),
            },
          ],
        }),
      });
      assert.equal(autoNullImportRes.status, 201);
      const importGpt = (await importGptRes.json()) as {
        importedCount: number;
        imported: Array<{ groupId: string; family: string }>;
      };
      assert.equal(importGpt.importedCount, 2);
      assert.equal(importGpt.imported[0]!.family, 'gpt');
      const gptGroupId = importGpt.imported[0]!.groupId;

      // 2. Attach BOTH Claude Subs and GPT Subs to one unified Virtual API
      const unifiedVapi = ctx.store.createVirtualApi({
        name: 'CLIProxy Unified Subs',
        slug: 'unified-subs',
        strategy: 'fill-first',
        groupIds: [claudeGroupId, gptGroupId],
        fallbackToLocal: false,
      });

      // 3. Claude Code /v1/messages requests -> route to Claude Subs, fill-first + sticky session on Sub #1
      for (let turn = 1; turn <= 2; turn++) {
        const res = await fetch(`${routerUrl}/r/unified-subs/v1/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${unifiedVapi.apiKey}`,
            'anthropic-version': '2023-06-01',
            'x-session-id': 'claude-code-sess-42',
          },
          body: JSON.stringify({
            model: 'claude-sonnet-4-6',
            max_tokens: 256,
            messages: [{ role: 'user', content: `Turn ${turn}` }],
          }),
        });
        assert.equal(res.status, 200);
        assert.equal(decodeURIComponent(res.headers.get('x-deeproute-group') || ''), 'Claude Subs');
        assert.equal(
          decodeURIComponent(res.headers.get('x-deeproute-account') || ''),
          'Claude (alice@claude.test)'
        );
      }
      assert.equal(claudeHits.length, 2);
      assert.equal(claudeHits[0]!.version, '2023-06-01');
      assert.equal(claudeHits[0]!.auth, 'Bearer claude-oauth-sub-1');
      assert.equal(claudeHits[1]!.auth, 'Bearer claude-oauth-sub-1');

      // 4. Simulate 429 on Claude Sub #1 -> automatic failover to Claude Sub #2 in the same request!
      claudeSub1429 = true;
      const spilloverRes = await fetch(`${routerUrl}/r/unified-subs/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${unifiedVapi.apiKey}`,
          'anthropic-version': '2023-06-01',
          'x-session-id': 'claude-code-sess-42',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 256,
          messages: [{ role: 'user', content: 'Turn 3 spillover' }],
        }),
      });
      assert.equal(spilloverRes.status, 200);
      assert.equal(
        decodeURIComponent(spilloverRes.headers.get('x-deeproute-account') || ''),
        'Claude (bob@claude.test)'
      );
      assert.equal(spilloverRes.headers.get('x-deeproute-attempts'), '2');

      // 5. Codex / OpenAI /v1/responses request on the SAME Virtual API -> matches GPT / Codex Subs!
      const codexRes = await fetch(`${routerUrl}/r/unified-subs/v1/responses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${unifiedVapi.apiKey}`,
          'x-session-id': 'codex-sess-99',
        },
        body: JSON.stringify({
          model: 'gpt-5.3-codex',
          input: 'Write a hello world',
        }),
      });
      assert.equal(codexRes.status, 200);
      assert.equal(decodeURIComponent(codexRes.headers.get('x-deeproute-group') || ''), 'GPT / Codex Subs');
      assert.equal(
        decodeURIComponent(codexRes.headers.get('x-deeproute-account') || ''),
        'GPT (dev1@openai.test)'
      );
      assert.equal(gptHits.length, 1);
      assert.equal(gptHits[0]!.auth, 'Bearer gpt-oauth-sub-1');
    } finally {
      await new Promise<void>((resolve) => subUpstream.close(() => resolve()));
    }
  });

  it('supports OpenCode Go and OpenDesign Go bulk key grouping across /v1/chat/completions, /v1/messages, and /v1/responses', async () => {
    const ocHits: Array<{
      path: string;
      auth: string;
      xApiKey: string;
      ocSession: string;
      model: string;
    }> = [];
    const odHits: Array<{ path: string; auth: string; xApiKey: string; model: string }> = [];
    let ocKey1RateLimited = false;

    const goServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/zen/go/v1/usage') {
        res.end(JSON.stringify({ usage: { rolling: { status: 'rate-limited', percent: 100 } } }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        const urlPath = req.url ?? '';
        const auth = String(req.headers.authorization ?? '');
        const xApiKey = String(req.headers['x-api-key'] ?? '');
        const ocSession = String(req.headers['x-opencode-session'] ?? '');
        const model = String(body.model ?? '');

        if (urlPath.startsWith('/zen/go/v1')) {
          ocHits.push({ path: urlPath, auth, xApiKey, ocSession, model });
          if (ocKey1RateLimited && auth.includes('oc-go-key-1')) {
            res.writeHead(429, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'OpenCode Go sub 1 rate limited' } }));
            return;
          }
          if (urlPath.endsWith('/messages')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'msg_oc',
                type: 'message',
                role: 'assistant',
                model,
                content: [{ type: 'text', text: 'ok from opencode go messages' }],
                usage: { input_tokens: 40, output_tokens: 15 },
              })
            );
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl_oc',
              object: 'chat.completion',
              model,
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok from opencode go' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
            })
          );
          return;
        }

        if (urlPath.startsWith('/amr/v1')) {
          odHits.push({ path: urlPath, auth, xApiKey, model });
          if (urlPath.endsWith('/responses')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'resp_od',
                object: 'response',
                model,
                output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok from opendesign go' }] }],
                usage: { input_tokens: 30, output_tokens: 10, total_tokens: 40 },
              })
            );
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl_od',
              object: 'chat.completion',
              model,
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok from opendesign go' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 25, completion_tokens: 15, total_tokens: 40 },
            })
          );
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => goServer.listen(0, '127.0.0.1', resolve));
    const port = (goServer.address() as { port: number }).port;

    try {
      // 1. Bulk-import 2 OpenCode Go accounts via /api/subscription-groups/import-keys
      const ocImportRes = await fetch(`${routerUrl}/api/subscription-groups/import-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          family: 'opencode-go',
          baseUrlOverride: `http://127.0.0.1:${port}/zen/go/v1`,
          entries: [
            { label: 'OC Go #1', apiKey: 'oc-go-key-1' },
            { label: 'OC Go #2', apiKey: 'oc-go-key-2' },
          ],
        }),
      });
      assert.equal(ocImportRes.status, 201);
      const ocImported = (await ocImportRes.json()) as { importedCount: number; groupId: string };
      assert.equal(ocImported.importedCount, 2);

      // 2. Bulk-import 2 OpenDesign Go accounts via /api/subscription-groups/import-keys
      const odImportRes = await fetch(`${routerUrl}/api/subscription-groups/import-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          family: 'opendesign-go',
          baseUrlOverride: `http://127.0.0.1:${port}/amr/v1`,
          entries: [
            { label: 'OD Go #1', apiKey: 'od-go-key-1' },
            { label: 'OD Go #2', apiKey: 'od-go-key-2' },
          ],
        }),
      });
      assert.equal(odImportRes.status, 201);
      const odImported = (await odImportRes.json()) as { importedCount: number; groupId: string };
      assert.equal(odImported.importedCount, 2);

      // 3. Attach both Go groups to one Virtual API (OpenCode Go matches deepseek/kimi/minimax/qwen, OpenDesign Go catches gpt-6-luna)
      const goVapi = ctx.store.createVirtualApi({
        name: 'Go Subs Pool',
        slug: 'go-subs-pool',
        strategy: 'fill-first',
        groupIds: [ocImported.groupId, odImported.groupId],
        fallbackToLocal: false,
      });

      // Chat completions to kimi-k2.7-code -> OpenCode Go #1
      const r1 = await fetch(`${routerUrl}/r/go-subs-pool/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${goVapi.apiKey}` },
        body: JSON.stringify({
          model: 'kimi-k2.7-code',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      assert.equal(r1.status, 200);
      assert.equal(decodeURIComponent(r1.headers.get('x-deeproute-group') || ''), 'OpenCode Go Subs');
      assert.equal(decodeURIComponent(r1.headers.get('x-deeproute-account') || ''), 'OC Go #1');
      // Auto-generated stable x-opencode-session must be sent even when caller omitted it
      assert.ok(ocHits[0]!.ocSession.startsWith('ses_dr_'));

      // Anthropic /v1/messages to minimax-m3 -> OpenCode Go #1 (with 429 spillover to #2 + x-api-key + x-opencode-session passthrough!)
      ocKey1RateLimited = true;
      const r2 = await fetch(`${routerUrl}/r/go-subs-pool/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${goVapi.apiKey}`,
          'anthropic-version': '2023-06-01',
          'x-opencode-session': 'ses_client_provided_123',
        },
        body: JSON.stringify({
          model: 'minimax-m3',
          max_tokens: 128,
          messages: [{ role: 'user', content: 'hi minimax' }],
        }),
      });
      assert.equal(r2.status, 200);
      assert.equal(decodeURIComponent(r2.headers.get('x-deeproute-account') || ''), 'OC Go #2');
      assert.equal(r2.headers.get('x-deeproute-attempts'), '2');
      const lastOcHit = ocHits[ocHits.length - 1]!;
      assert.equal(lastOcHit.auth, 'Bearer oc-go-key-2');
      assert.equal(lastOcHit.xApiKey, 'oc-go-key-2');
      assert.equal(lastOcHit.ocSession, 'ses_client_provided_123');

      // /v1/responses to gpt-6-luna -> OpenDesign Go #1 (catch-all '*' group)
      const r3 = await fetch(`${routerUrl}/r/go-subs-pool/v1/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${goVapi.apiKey}` },
        body: JSON.stringify({
          model: 'gpt-6-luna',
          input: 'design a dashboard card',
        }),
      });
      assert.equal(r3.status, 200);
      assert.equal(decodeURIComponent(r3.headers.get('x-deeproute-group') || ''), 'OpenDesign Go Subs');
      assert.equal(decodeURIComponent(r3.headers.get('x-deeproute-account') || ''), 'OD Go #1');
      assert.equal(odHits.length, 1);
      assert.equal(odHits[0]!.auth, 'Bearer od-go-key-1');
    } finally {
      await new Promise<void>((resolve) => goServer.close(() => resolve()));
    }
  });

  it('fails over to the next provider on HTTP 404 (retired/missing model) without tripping circuit breaker', async () => {
    upstreamA.setBehavior((_req, _body, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('404 page not found');
    });
    upstreamB.setBehavior((_req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_404_failover',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'served by backup' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        })
      );
    });

    const provA = ctx.store.listProviders().find((p) => p.slug === 'openrouter-a')!;
    const provB = ctx.store.listProviders().find((p) => p.slug === 'nvidia-b')!;
    const accA = ctx.store.createAccount({ providerId: provA.id, label: 'MissingModel-A', apiKey: 'sk-a', priority: 1 });
    const accB = ctx.store.createAccount({ providerId: provB.id, label: 'HasModel-B', apiKey: 'sk-b', priority: 2 });

    const vapi404 = ctx.store.createVirtualApi({
      name: '404 Failover Pool',
      slug: 'failover-404',
      strategy: 'priority-failover',
      targets: [
        { accountId: accA.id, weight: 1, order: 0 },
        { accountId: accB.id, weight: 1, order: 1 },
      ],
      fallbackToLocal: false,
    });

    const res = await fetch(`${routerUrl}/r/failover-404/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapi404.apiKey}` },
      body: JSON.stringify({ model: 'deepseek-r1', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-deeproute-account'), 'HasModel-B');
    assert.equal(res.headers.get('x-deeproute-attempts'), '2');

    // MissingModel-A's circuit breaker must still be closed (0 consecutive failures)
    const runtimeA = ctx.limiter.getAccountRuntime(accA.id, 0, 0);
    assert.equal(runtimeA.circuitState, 'closed');
    assert.equal(runtimeA.consecutiveFailures, 0);
  });

  it('manages SSH SOCKS5 tunnel profiles with auto-linked socks5h egress, secret redaction, and target validation', async () => {
    // Reject option-injection attempts on host / username / proxyJump
    const badHostRes = await fetch(`${routerUrl}/api/ssh-tunnels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad Host',
        host: '-oProxyCommand=id',
        username: 'root',
      }),
    });
    assert.equal(badHostRes.status, 400);

    // Generate a real Ed25519 SSH keypair via /api/ssh-tunnels/generate-keypair
    const genRes = await fetch(`${routerUrl}/api/ssh-tunnels/generate-keypair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ comment: 'deeproute-tokyo' }),
    });
    assert.equal(genRes.status, 200);
    const keypair = (await genRes.json()) as {
      algorithm: string;
      privateKey: string;
      publicKey: string;
      fingerprint: string;
      installCommand: string;
    };
    assert.equal(keypair.algorithm, 'ed25519');
    assert.ok(keypair.privateKey.includes('BEGIN OPENSSH PRIVATE KEY'));
    assert.ok(keypair.publicKey.startsWith('ssh-ed25519 '));
    assert.ok(keypair.publicKey.includes('deeproute-tokyo'));
    assert.ok(keypair.fingerprint.startsWith('SHA256:'));
    assert.ok(keypair.installCommand.includes('authorized_keys'));

    // Create an SSH SOCKS5 tunnel with the generated keypair (auto local port + auto socks5h egress)
    const createRes = await fetch(`${routerUrl}/api/ssh-tunnels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Tokyo VPS Exit',
        host: '203.0.113.42',
        port: 2222,
        username: 'relay',
        authMethod: 'key',
        privateKey: keypair.privateKey,
        publicKey: keypair.publicKey,
        region: 'jp-tyo',
        autoConnect: false,
        autoCreateEgress: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      id: string;
      localPort: number;
      socksUrl: string;
      egressProfileId: string | null;
      hasPrivateKey: boolean;
      hasPassword: boolean;
      publicKey?: string | null;
      commandPreview: string;
      privateKey?: string;
      password?: string;
    };
    assert.ok(created.localPort >= 10810);
    assert.equal(created.socksUrl, `socks5h://127.0.0.1:${created.localPort}`);
    assert.ok(created.egressProfileId);
    assert.equal(created.hasPrivateKey, true);
    assert.equal(created.hasPassword, false);
    assert.equal(created.privateKey, undefined);
    assert.equal(created.publicKey, keypair.publicKey);
    assert.ok(created.commandPreview.includes(`-D 127.0.0.1:${created.localPort}`));
    assert.ok(created.commandPreview.includes('relay@203.0.113.42'));

    // Linked egress profile must be a socks5-proxy pointing at socks5h://127.0.0.1:<localPort>
    const linkedEgress = ctx.store.getEgressProfile(created.egressProfileId!);
    assert.ok(linkedEgress);
    assert.equal(linkedEgress.kind, 'socks5-proxy');
    assert.equal(linkedEgress.proxyUrl, created.socksUrl);

    // Updating localPort keeps linked egress proxyUrl in sync and preserves privateKey
    const updateRes = await fetch(`${routerUrl}/api/ssh-tunnels/${created.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localPort: 10955 }),
    });
    assert.equal(updateRes.status, 200);
    const updated = (await updateRes.json()) as { localPort: number; hasPrivateKey: boolean };
    assert.equal(updated.localPort, 10955);
    assert.equal(updated.hasPrivateKey, true);
    assert.equal(ctx.store.getEgressProfile(created.egressProfileId!)?.proxyUrl, 'socks5h://127.0.0.1:10955');

    // Delete cleanly
    const delRes = await fetch(`${routerUrl}/api/ssh-tunnels/${created.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
  });

  it('bulk-imports free Cloudflare Workers AI token pools with 32-hex Account ID validation and daily RPD spillover', async () => {
    const cfPaths: string[] = [];
    const cfMock = http.createServer((req, res) => {
      cfPaths.push(req.url ?? '');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl_cf_pool',
            object: 'chat.completion',
            model: body.model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'free cf ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          })
        );
      });
    });
    await new Promise<void>((resolve) => cfMock.listen(0, '127.0.0.1', resolve));
    const port = (cfMock.address() as { port: number }).port;

    try {
      // Reject missing/invalid 32-hex Account ID
      const badCfRes = await fetch(`${routerUrl}/api/subscription-groups/import-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          family: 'cloudflare',
          entries: [{ label: 'Bad CF', externalAccountId: 'not-32-hex', apiKey: 'cf-tok' }],
        }),
      });
      assert.equal(badCfRes.status, 400);

      // Bulk-import 2 free CF tokens with rpdLimit=1 so request #1 fills CF Free #1 and #2 spills to CF Free #2
      const cfAcctA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const cfAcctB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const cfProvPool = ctx.store.createProvider({
        name: 'Cloudflare Free Mock',
        slug: 'cf-free-pool-mock',
        category: 'deepseek-free',
        preset: 'cloudflare',
        baseUrl: `http://127.0.0.1:${port}/client/v4/accounts/{accountId}/ai/v1`,
        defaultModel: '',
      });
      const importRes = await fetch(`${routerUrl}/api/subscription-groups/import-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          family: 'cloudflare',
          providerId: cfProvPool.id,
          rpdLimit: 1,
          entries: [
            { label: 'CF Free #1', externalAccountId: cfAcctA, apiKey: 'cf-free-tok-1' },
            { label: 'CF Free #2', externalAccountId: cfAcctB, apiKey: 'cf-free-tok-2' },
          ],
        }),
      });
      assert.equal(importRes.status, 201);
      const imported = (await importRes.json()) as { importedCount: number; groupId: string };
      assert.equal(imported.importedCount, 2);

      const vapiCf = ctx.store.createVirtualApi({
        name: 'Free CF Pool Route',
        slug: 'free-cf-pool',
        strategy: 'fill-first',
        groupIds: [imported.groupId],
        fallbackToLocal: false,
      });

      const r1 = await fetch(`${routerUrl}/r/free-cf-pool/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapiCf.apiKey}` },
        body: JSON.stringify({
          model: '@cf/google/gemma-4-26b-a4b-it',
          messages: [{ role: 'user', content: 'first free call' }],
        }),
      });
      assert.equal(r1.status, 200);
      assert.equal(decodeURIComponent(r1.headers.get('x-deeproute-group') || ''), 'Cloudflare Free Pool');
      assert.equal(decodeURIComponent(r1.headers.get('x-deeproute-account') || ''), 'CF Free #1');

      // 2nd request spills over to CF Free #2 automatically once CF Free #1 hits its daily RPD cap!
      const r2 = await fetch(`${routerUrl}/r/free-cf-pool/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapiCf.apiKey}` },
        body: JSON.stringify({
          model: '@cf/google/gemma-4-26b-a4b-it',
          messages: [{ role: 'user', content: 'second free call' }],
        }),
      });
      assert.equal(r2.status, 200);
      assert.equal(decodeURIComponent(r2.headers.get('x-deeproute-account') || ''), 'CF Free #2');
      assert.ok(cfPaths.includes(`/client/v4/accounts/${cfAcctA}/ai/v1/chat/completions`));
      assert.ok(cfPaths.includes(`/client/v4/accounts/${cfAcctB}/ai/v1/chat/completions`));
    } finally {
      await new Promise<void>((resolve) => cfMock.close(() => resolve()));
    }
  });

  it('filters OpenRouter discovered models to :free only when provider is Free tier (deepseek-free)', async () => {
    const orMock = http.createServer((req, res) => {
      if (req.url === '/api/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { id: 'anthropic/claude-opus-5.6' },
              { id: 'openai/gpt-6.3-astra' },
              { id: 'z-ai/glm-5.3:free' },
              { id: 'google/gemma-4-26b-a4b-it:free' },
              { id: 'openrouter/free' },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => orMock.listen(0, '127.0.0.1', resolve));
    const port = (orMock.address() as { port: number }).port;

    try {
      const freeOr = ctx.store.createProvider({
        name: 'OpenRouter Free Filter Test',
        slug: 'or-free-filter',
        category: 'deepseek-free',
        preset: 'openrouter',
        baseUrl: `http://127.0.0.1:${port}/api/v1`,
        defaultModel: '',
      });
      const paidOr = ctx.store.createProvider({
        name: 'OpenRouter Paid Filter Test',
        slug: 'or-paid-filter',
        category: 'cloud-api',
        preset: 'openrouter',
        baseUrl: `http://127.0.0.1:${port}/api/v1`,
        defaultModel: '',
      });

      const freeRes = await fetch(`${routerUrl}/api/providers/${freeOr.id}/discover`, { method: 'POST' });
      assert.equal(freeRes.status, 200);
      const freeBody = (await freeRes.json()) as { reachable: boolean; models: string[] };
      assert.equal(freeBody.reachable, true);
      assert.deepEqual(freeBody.models, [
        'z-ai/glm-5.3:free',
        'google/gemma-4-26b-a4b-it:free',
        'openrouter/free',
      ]);

      const paidRes = await fetch(`${routerUrl}/api/providers/${paidOr.id}/discover`, { method: 'POST' });
      assert.equal(paidRes.status, 200);
      const paidBody = (await paidRes.json()) as { reachable: boolean; models: string[] };
      assert.equal(paidBody.models.length, 5);
    } finally {
      await new Promise<void>((resolve) => orMock.close(() => resolve()));
    }
  });

  it('falls back to unauthenticated /v1/models on 401 (Chutes.ai) and preserves primary error over HTML 404 from /api/models', async () => {
    const chutesMock = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        if (req.headers.authorization) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'Invalid token' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'deepseek-ai/DeepSeek-V3-0324' }, { id: 'Qwen/Qwen3-235B' }] }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>404</title>404 Not Found');
    });
    await new Promise<void>((resolve) => chutesMock.listen(0, '127.0.0.1', resolve));
    const port = (chutesMock.address() as { port: number }).port;

    try {
      const chutesProv = ctx.store.createProvider({
        name: 'Chutes Mock',
        slug: 'chutes-401-fallback',
        category: 'deepseek-free',
        preset: 'chutes',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        defaultModel: '',
      });
      ctx.store.createAccount({
        providerId: chutesProv.id,
        label: 'Chutes Bad Token',
        apiKey: 'not-a-cpk-token',
      });

      const res = await fetch(`${routerUrl}/api/providers/${chutesProv.id}/discover`, { method: 'POST' });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { reachable: boolean; models: string[] };
      assert.equal(body.reachable, true);
      assert.deepEqual(body.models, ['deepseek-ai/DeepSeek-V3-0324', 'Qwen/Qwen3-235B']);
    } finally {
      await new Promise<void>((resolve) => chutesMock.close(() => resolve()));
    }
  });

  it('routes mixed-provider pools directly to the provider hosting the requested model and fails over on decommissioned 400', async () => {
    upstreamA.setBehavior((_req, _body, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'The model `deepseek-r1-distill-llama-70b` has been decommissioned.',
            code: 'model_decommissioned',
          },
        })
      );
    });
    upstreamB.setBehavior((_req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_smart_route',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'routed smartly' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        })
      );
    });

    const provGroq = ctx.store.createProvider({
      name: 'Groq Decomm Test',
      slug: 'groq-decomm-test',
      category: 'deepseek-free',
      preset: 'groq',
      baseUrl: `${upstreamA.url}/v1`,
      defaultModel: 'deepseek-r1-distill-llama-70b',
    });
    const provNvidia = ctx.store.createProvider({
      name: 'NVIDIA Smart Test',
      slug: 'nvidia-smart-test',
      category: 'deepseek-free',
      preset: 'nvidia-nim',
      baseUrl: `${upstreamB.url}/v1`,
      defaultModel: '',
    });
    ctx.store.updateProvider(provNvidia.id, {
      discoveredModels: ['moonshotai/kimi-k3.1-pro'],
    });

    const accGroq = ctx.store.createAccount({ providerId: provGroq.id, label: 'Groq-First', apiKey: 'sk-g', priority: 1 });
    const accNvidia = ctx.store.createAccount({ providerId: provNvidia.id, label: 'NVIDIA-Match', apiKey: 'sk-n', priority: 2 });

    const vapiSmart = ctx.store.createVirtualApi({
      name: 'Smart Mixed Pool',
      slug: 'smart-mixed-pool',
      strategy: 'priority-failover',
      targets: [
        { accountId: accGroq.id, weight: 1, order: 0 },
        { accountId: accNvidia.id, weight: 1, order: 1 },
      ],
      fallbackToLocal: false,
    });

    // 1. Requesting a model discovered on NVIDIA goes straight to NVIDIA on attempt #1 (skips Groq!)
    const r1 = await fetch(`${routerUrl}/r/smart-mixed-pool/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapiSmart.apiKey}` },
      body: JSON.stringify({ model: 'moonshotai/kimi-k3.1-pro', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-deeproute-account'), 'NVIDIA-Match');
    assert.equal(r1.headers.get('x-deeproute-attempts'), '1');

    // 2. Both providers claim the alias. Groq's decommissioned model must fail over to NVIDIA.
    ctx.store.updateProvider(provGroq.id, { modelMap: { 'some-other-model': provGroq.defaultModel } });
    ctx.store.updateProvider(provNvidia.id, { modelMap: { 'some-other-model': 'moonshotai/kimi-k3.1-pro' } });
    const r2 = await fetch(`${routerUrl}/r/smart-mixed-pool/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapiSmart.apiKey}` },
      body: JSON.stringify({ model: 'some-other-model', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-deeproute-account'), 'NVIDIA-Match');
    assert.equal(r2.headers.get('x-deeproute-attempts'), '2');
  });

  it('routes unified /v1/models and /v1/chat/completions strictly by API key (Virtual API key controls routing)', async () => {
    upstreamA.setBehavior((_req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_key_a',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'from key A' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        })
      );
    });
    upstreamB.setBehavior((_req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_key_b',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'from key B' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        })
      );
    });

    const provKeyA = ctx.store.createProvider({
      name: 'Key-Scoped Provider A',
      slug: 'key-scoped-a',
      category: 'cloud-api',
      preset: 'custom',
      baseUrl: `${upstreamA.url}/v1`,
      defaultModel: '',
    });
    ctx.store.updateProvider(provKeyA.id, { discoveredModels: ['model-only-on-a'] });

    const provKeyB = ctx.store.createProvider({
      name: 'Key-Scoped Provider B',
      slug: 'key-scoped-b',
      category: 'cloud-api',
      preset: 'custom',
      baseUrl: `${upstreamB.url}/v1`,
      defaultModel: '',
    });
    ctx.store.updateProvider(provKeyB.id, { discoveredModels: ['model-only-on-b'] });

    const accA = ctx.store.createAccount({ providerId: provKeyA.id, label: 'KeyA-Acct', apiKey: 'sk-a' });
    const accB = ctx.store.createAccount({ providerId: provKeyB.id, label: 'KeyB-Acct', apiKey: 'sk-b' });

    const vapiA = ctx.store.createVirtualApi({
      name: 'Key A Pool',
      slug: 'key-a-pool',
      targets: [{ accountId: accA.id, weight: 1, order: 0 }],
      fallbackToLocal: false,
    });
    const vapiB = ctx.store.createVirtualApi({
      name: 'Key B Pool',
      slug: 'key-b-pool',
      targets: [{ accountId: accB.id, weight: 1, order: 0 }],
      fallbackToLocal: false,
    });

    // Same URL (/v1/models), different API keys -> scoped model lists
    const mA = (await (
      await fetch(`${routerUrl}/v1/models`, { headers: { Authorization: `Bearer ${vapiA.apiKey}` } })
    ).json()) as { data: Array<{ id: string }> };
    assert.deepEqual(
      mA.data.map((m) => m.id),
      ['model-only-on-a']
    );

    const mB = (await (
      await fetch(`${routerUrl}/v1/models`, { headers: { 'x-api-key': vapiB.apiKey } })
    ).json()) as { data: Array<{ id: string }> };
    assert.deepEqual(
      mB.data.map((m) => m.id),
      ['model-only-on-b']
    );

    // Same URL (/v1/chat/completions), different API keys -> routed strictly to each key's Virtual API
    const cA = await fetch(`${routerUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapiA.apiKey}` },
      body: JSON.stringify({ model: 'model-only-on-a', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(cA.status, 200);
    assert.equal(cA.headers.get('x-deeproute-account'), 'KeyA-Acct');

    const cB = await fetch(`${routerUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': vapiB.apiKey },
      body: JSON.stringify({ model: 'model-only-on-b', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(cB.status, 200);
    assert.equal(cB.headers.get('x-deeproute-account'), 'KeyB-Acct');
  });

  it('fails closed when attached subscription groups are disabled/deleted (never leaks unrelated cloud accounts)', async () => {
    const prov = ctx.store.listProviders().find((p) => p.slug === 'openrouter-a')!;
    const acc = ctx.store.createAccount({
      providerId: prov.id,
      label: 'Paused-Group-Acct',
      apiKey: 'sk-paused',
    });
    const grp = ctx.store.createSubscriptionGroup({
      name: 'Temp Paused Group',
      slug: 'temp-paused-group',
      family: 'claude',
      strategy: 'fill-first',
      modelPatterns: ['claude-*'],
      accountIds: [acc.id],
      enabled: false,
    });
    const vapi = ctx.store.createVirtualApi({
      name: 'Group-Only Paused Route',
      slug: 'group-only-paused',
      strategy: 'fill-first',
      targets: [],
      groupIds: [grp.id],
      fallbackToLocal: false,
    });

    const chatRes = await fetch(`${routerUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapi.apiKey}` },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(chatRes.status, 503);

    const modelsRes = await fetch(`${routerUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${vapi.apiKey}` },
    });
    assert.equal(modelsRes.status, 200);
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
    assert.deepEqual(modelsJson.data, []);

    // Even if the group is deleted completely while still referenced in groupIds, stay fail-closed
    ctx.store.deleteSubscriptionGroup(grp.id);
    const chatAfterDelete = await fetch(`${routerUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapi.apiKey}` },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(chatAfterDelete.status, 503);
  });

  it('enforces fail-closed egress on deletion, disabled rotation pools, and model discovery', async () => {
    const prov = ctx.store.createProvider({
      name: 'Egress-Lock-Prov',
      slug: 'egress-lock-prov',
      category: 'cloud-api',
      preset: 'custom',
      baseUrl: `${upstreamA.url}/v1`,
      defaultModel: 'egress-lock-model',
    });
    const eg = ctx.store.createEgressProfile({
      name: 'Disabled Exit',
      kind: 'http-proxy',
      proxyUrl: 'http://127.0.0.1:19999',
      enabled: false,
    });
    const pinnedAcc = ctx.store.createAccount({
      providerId: prov.id,
      label: 'Pinned-To-Disabled-Egress',
      apiKey: 'sk-pin',
      egressProfileId: eg.id,
    });

    // 1. Deleting an egress profile pinned by an account returns 409 Conflict
    const delConflict = await fetch(`${routerUrl}/api/egress/${eg.id}`, { method: 'DELETE' });
    assert.equal(delConflict.status, 409);

    // 2. Discovering models on a provider whose account pins a disabled egress fails closed (never leaks direct IP)
    const discRes = await fetch(`${routerUrl}/api/providers/${prov.id}/discover`, { method: 'POST' });
    assert.equal(discRes.status, 200);
    const discBody = (await discRes.json()) as LocalDiscoveryResult;
    assert.equal(discBody.reachable, false);
    assert.equal(discBody.providerName, prov.name);
    assert.equal(discBody.previousCount, 0);
    assert.match(discBody.error ?? '', /disabled|missing/i);

    // 3. A Virtual API whose egressRotationIds are ALL disabled fails closed with 503
    const unpinnedAcc = ctx.store.createAccount({
      providerId: prov.id,
      label: 'Unpinned-Rotation-Acct',
      apiKey: 'sk-rot',
      egressProfileId: null,
    });
    const vapiRot = ctx.store.createVirtualApi({
      name: 'Disabled Rotation Route',
      slug: 'disabled-rotation-route',
      targets: [{ accountId: unpinnedAcc.id, weight: 1, order: 0 }],
      egressRotationIds: [eg.id],
      fallbackToLocal: false,
    });
    const rotRes = await fetch(`${routerUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapiRot.apiKey}` },
      body: JSON.stringify({ model: 'egress-lock-model', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(rotRes.status, 503);

    // Unpinning allows deletion
    ctx.store.updateAccount(pinnedAcc.id, { egressProfileId: null });
    const delOk = await fetch(`${routerUrl}/api/egress/${eg.id}`, { method: 'DELETE' });
    assert.equal(delOk.status, 200);
  });

  it('prevents cross-origin credential leakage in /api/models/probe-url and enforces auth on /v1/models', async () => {
    const receivedAuthHeaders: string[] = [];
    const probeTarget = http.createServer((req, res) => {
      receivedAuthHeaders.push(String(req.headers.authorization ?? ''));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'probe-model-1' }] }));
    });
    await new Promise<void>((resolve) => probeTarget.listen(0, '127.0.0.1', resolve));
    const probePort = (probeTarget.address() as { port: number }).port;

    try {
      const secretProv = ctx.store.createProvider({
        name: 'Secret Origin Provider',
        slug: 'secret-origin-prov',
        category: 'cloud-api',
        preset: 'custom',
        baseUrl: `${upstreamA.url}/v1`,
        defaultModel: 'm1',
      });
      ctx.store.createAccount({
        providerId: secretProv.id,
        label: 'Secret Origin Acct',
        apiKey: 'sk-top-secret-do-not-leak',
      });

      // Probing a DIFFERENT origin with providerId must NOT send the stored API key
      const probeRes = await fetch(`${routerUrl}/api/models/probe-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: secretProv.id,
          baseUrl: `http://127.0.0.1:${probePort}/v1`,
        }),
      });
      assert.equal(probeRes.status, 200);
      assert.ok(receivedAuthHeaders.length >= 1);
      assert.ok(
        receivedAuthHeaders.every((h) => !h.includes('sk-top-secret-do-not-leak')),
        `Expected secret key not to be sent to different origin, got: ${JSON.stringify(receivedAuthHeaders)}`
      );

      // Invalid URL scheme rejected with 400
      const badScheme = await fetch(`${routerUrl}/api/models/probe-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl: 'file:///etc/passwd' }),
      });
      assert.equal(badScheme.status, 400);

      // Unauthenticated GET /v1/models returns 401 when every enabled Virtual API requires auth
      const allVapis = ctx.store.listVirtualApis();
      const hadKeyless = allVapis.filter((v) => v.enabled && !v.requireAuth);
      for (const v of hadKeyless) ctx.store.updateVirtualApi(v.id, { requireAuth: true });
      try {
        const unauthModels = await fetch(`${routerUrl}/v1/models`);
        assert.equal(unauthModels.status, 401);
      } finally {
        for (const v of hadKeyless) ctx.store.updateVirtualApi(v.id, { requireAuth: false });
      }
    } finally {
      await new Promise<void>((resolve) => probeTarget.close(() => resolve()));
    }
  });

  it('keeps OpenRouter freeOnly fail-closed when only paid models exist and enforces Responses max_output_tokens clamp + SSH port & delete hardening', async () => {
    // 1. OpenRouter freeOnly with zero :free models returns [] instead of paid models
    const paidOnlyOr = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'anthropic/claude-opus-5.6' }, { id: 'openai/gpt-6' }] }));
    });
    await new Promise<void>((resolve) => paidOnlyOr.listen(0, '127.0.0.1', resolve));
    const orPort = (paidOnlyOr.address() as { port: number }).port;

    // 2. Responses upstream to verify max_output_tokens clamping + no 4xx session affinity binding
    let lastMaxOutputTokens: unknown = null;
    let firstAcctFail400 = true;
    const respUpstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        lastMaxOutputTokens = body.max_output_tokens;
        const auth = String(req.headers.authorization ?? '');
        if (firstAcctFail400 && auth.includes('sk-resp-1')) {
          firstAcctFail400 = false;
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'bad parameter on acct 1' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'resp_clamp_test',
            object: 'response',
            model: body.model,
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'clamped ok' }] }],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          })
        );
      });
    });
    await new Promise<void>((resolve) => respUpstream.listen(0, '127.0.0.1', resolve));
    const respPort = (respUpstream.address() as { port: number }).port;

    try {
      const freeOr = ctx.store.createProvider({
        name: 'OR Free Empty Test',
        slug: 'or-free-empty-test',
        category: 'deepseek-free',
        preset: 'openrouter',
        baseUrl: `http://127.0.0.1:${orPort}/api/v1`,
        defaultModel: '',
      });
      const disc = await fetch(`${routerUrl}/api/providers/${freeOr.id}/discover`, { method: 'POST' });
      assert.equal(disc.status, 200);
      const discBody = (await disc.json()) as { reachable: boolean; models: string[] };
      assert.equal(discBody.reachable, true);
      assert.deepEqual(discBody.models, []);

      // Responses max_output_tokens clamping (strictest limit = 128 across account/vapi)
      const respProv = ctx.store.createProvider({
        name: 'Responses Clamp Prov',
        slug: 'responses-clamp-prov',
        category: 'cloud-api',
        preset: 'openai',
        baseUrl: `http://127.0.0.1:${respPort}/v1`,
        defaultModel: 'gpt-5.3-codex',
        limits: { maxTokensPerRequest: 512 },
      });
      const respAcc1 = ctx.store.createAccount({
        providerId: respProv.id,
        label: 'Resp-Acct-1',
        apiKey: 'sk-resp-1',
        limits: { maxTokensPerRequest: 128 },
      });
      const respAcc2 = ctx.store.createAccount({
        providerId: respProv.id,
        label: 'Resp-Acct-2',
        apiKey: 'sk-resp-2',
        limits: { maxTokensPerRequest: 128 },
      });
      const respGroup = ctx.store.createSubscriptionGroup({
        name: 'Resp Sticky Group',
        slug: 'resp-sticky-group',
        family: 'gpt',
        strategy: 'round-robin',
        modelPatterns: ['gpt-*'],
        accountIds: [respAcc1.id, respAcc2.id],
        sessionAffinity: true,
      });
      const respVapi = ctx.store.createVirtualApi({
        name: 'Resp Clamp Route',
        slug: 'resp-clamp-route',
        groupIds: [respGroup.id],
        targets: [],
        limits: { maxTokensPerRequest: 256 },
        fallbackToLocal: false,
      });

      // Request #1 hits Resp-Acct-1 and fails 400 -> must NOT bind session affinity to Resp-Acct-1!
      const failedResp = await fetch(`${routerUrl}/v1/responses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${respVapi.apiKey}`,
          'x-session-id': 'sess-no-4xx-bind',
        },
        body: JSON.stringify({ model: 'gpt-5.3-codex', input: 'hi', max_output_tokens: 4000 }),
      });
      assert.equal(failedResp.status, 400);
      assert.equal(lastMaxOutputTokens, 128);

      // Request #2 with same session id advances to Resp-Acct-2 (since #1 was NOT pinned) and succeeds with clamp=128
      const okResp = await fetch(`${routerUrl}/v1/responses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${respVapi.apiKey}`,
          'x-session-id': 'sess-no-4xx-bind',
        },
        body: JSON.stringify({ model: 'gpt-5.3-codex', input: 'hi again', max_output_tokens: 4000 }),
      });
      assert.equal(okResp.status, 200);
      assert.equal(okResp.headers.get('x-deeproute-account'), 'Resp-Acct-2');
      assert.equal(lastMaxOutputTokens, 128);

      // SSH tunnel rejects privileged localPort (1..1023) and disables linked egress on delete
      const badPortRes = await fetch(`${routerUrl}/api/ssh-tunnels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Priv Port Tunnel',
          host: '203.0.113.99',
          username: 'relay',
          localPort: 900,
          autoConnect: false,
        }),
      });
      assert.equal(badPortRes.status, 400);

      const goodTunnelRes = await fetch(`${routerUrl}/api/ssh-tunnels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Delete Disables Egress Tunnel',
          host: '203.0.113.100',
          username: 'relay',
          authMethod: 'password',
          password: 'test-only',
          autoConnect: false,
          autoCreateEgress: true,
        }),
      });
      assert.equal(goodTunnelRes.status, 201);
      const goodTunnel = (await goodTunnelRes.json()) as { id: string; egressProfileId: string };
      assert.equal(ctx.store.getEgressProfile(goodTunnel.egressProfileId)?.enabled, true);

      const delTunnelRes = await fetch(`${routerUrl}/api/ssh-tunnels/${goodTunnel.id}`, {
        method: 'DELETE',
      });
      assert.equal(delTunnelRes.status, 200);
      assert.equal(ctx.store.getEgressProfile(goodTunnel.egressProfileId)?.enabled, false);
    } finally {
      await new Promise<void>((resolve) => paidOnlyOr.close(() => resolve()));
      await new Promise<void>((resolve) => respUpstream.close(() => resolve()));
    }
  });

  it('disables cross-origin CORS on split-mode admin server', async () => {
    const splitCtx = await createRouterApp({
      dbPath: ':memory:',
      seedDefaults: false,
      splitServers: true,
      publicPort: 18787,
      adminPort: 18788,
      logger: false,
    });
    try {
      assert.ok(splitCtx.adminApp);
      const res = await splitCtx.adminApp.inject({
        method: 'OPTIONS',
        url: '/api/providers',
        headers: {
          origin: 'https://evil.example',
          'access-control-request-method': 'GET',
        },
      });
      assert.equal(res.headers['access-control-allow-origin'], undefined);
    } finally {
      await splitCtx.close();
    }
  });

  it('fails over cleanly on HTTP 410 Gone, 400 invalid model ID, and plan-restricted 403 without cooling down the account, and never sprays strict namespaces when owner is filtered', async () => {
    // 1. HTTP 410 Gone (NVIDIA NIM EOL) fails over to backup without opening circuit breaker
    upstreamA.setBehavior((_req, _body, res) => {
      res.writeHead(410, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 410, detail: 'Model has reached its end of life' }));
    });
    upstreamB.setBehavior((_req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_410_ok',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'recovered after 410' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        })
      );
    });

    const prov410A = ctx.store.createProvider({
      name: 'EOL-410-Prov',
      slug: 'eol-410-prov',
      category: 'cloud-api',
      preset: 'nvidia-nim',
      baseUrl: `${upstreamA.url}/v1`,
      defaultModel: '',
      modelMap: { 'deepseek-v4.1-flash': 'deepseek-ai/deepseek-v4.1-flash' },
    });
    const prov410B = ctx.store.createProvider({
      name: 'Live-Backup-Prov',
      slug: 'live-backup-prov',
      category: 'cloud-api',
      preset: 'opencode-go',
      baseUrl: `${upstreamB.url}/v1`,
      defaultModel: '',
    });
    ctx.store.updateProvider(prov410B.id, { discoveredModels: ['deepseek-v4.1-flash'] });

    const acc410A = ctx.store.createAccount({ providerId: prov410A.id, label: 'EOL-Acct-A', apiKey: 'sk-a', priority: 1 });
    const acc410B = ctx.store.createAccount({ providerId: prov410B.id, label: 'Live-Acct-B', apiKey: 'sk-b', priority: 2 });

    const vapi410 = ctx.store.createVirtualApi({
      name: '410 Failover Route',
      slug: 'failover-410',
      strategy: 'priority-failover',
      targets: [
        { accountId: acc410A.id, weight: 1, order: 0 },
        { accountId: acc410B.id, weight: 1, order: 1 },
      ],
      fallbackToLocal: false,
    });

    const res410 = await fetch(`${routerUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapi410.apiKey}` },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res410.status, 200);
    assert.equal(res410.headers.get('x-deeproute-account'), 'Live-Acct-B');
    assert.equal(ctx.limiter.getAccountRuntime(acc410A.id).consecutiveFailures, 0);

    // 2. Plan-restricted HTTP 403 on Cloudflare model does NOT cool down the account for subsequent models
    upstreamA.setBehavior((_req, _body, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          errors: [
            {
              message:
                'AiError: Model @cf/thinkingmachines/inkling-2-small is not available on the Workers Free plan. Upgrade to access this model',
            },
          ],
        })
      );
    });
    const res403 = await fetch(`${routerUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapi410.apiKey}` },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res403.status, 200);
    assert.equal(ctx.limiter.getAccountRuntime(acc410A.id).cooldownUntil, null);
    assert.equal(ctx.limiter.getAccountRuntime(acc410A.id).consecutiveFailures, 0);

    // 3. HTTP 400 "invalid model ID" fails over cleanly
    upstreamA.setBehavior((_req, _body, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid model ID', type: 'invalid_request_error' } }));
    });
    const resInvalidModel = await fetch(`${routerUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapi410.apiKey}` },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(resInvalidModel.status, 200);
    assert.equal(resInvalidModel.headers.get('x-deeproute-account'), 'Live-Acct-B');

    // 4. Strictly namespaced model (openrouter/free) is NEVER sprayed to Groq/OpenAI when OpenRouter is filtered out by privacyMode
    const vapiStrict = ctx.store.createVirtualApi({
      name: 'Strict Namespace Privacy Route',
      slug: 'strict-namespace-privacy',
      strategy: 'priority-failover',
      privacyMode: 'no-training',
      targets: [{ accountId: acc410B.id, weight: 1, order: 0 }],
      fallbackToLocal: false,
    });
    const resStrict = await fetch(`${routerUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapiStrict.apiKey}` },
      body: JSON.stringify({ model: 'openrouter/free', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(resStrict.status, 503);
  });

  it('exposes selectable provider limits, privacy settings and schedules through /api/presets', async () => {
    const res = await fetch(`${routerUrl}/api/presets`);
    assert.equal(res.status, 200);
    const presets = (await res.json()) as ProviderPresetDefinition[];
    const byId = new Map(presets.map((p) => [p.preset, p]));
    const tier = (provider: ProviderPreset, id: string) => {
      const entry = byId.get(provider)?.tierPresets?.find((t) => t.id === id);
      assert.ok(entry, `Missing tier ${provider}/${id}`);
      return entry;
    };
    for (const { preset, category, limits, tierPresets } of presets) {
      if (!tierPresets) continue;
      // The picker infers the initial selection from these two fields.
      assert.equal(tierPresets[0]?.category, category, preset);
      assert.deepEqual(tierPresets[0]?.limits, limits ?? {}, preset);
      assert.equal(new Set(tierPresets.map((t) => t.id)).size, tierPresets.length, preset);
      for (const t of tierPresets) {
        assert.ok(t.label.trim() && t.summary.trim(), `Missing description for ${preset}/${t.id}`);
      }
    }

    assert.deepEqual(byId.get('openrouter')?.limits, { rpm: 20, rpd: 50 });
    assert.deepEqual(byId.get('openrouter')?.tierPresets?.map((t) => t.id), ['free-under-10', 'free-10-plus', 'paid']);
    assert.deepEqual(tier('openrouter', 'free-under-10').limits, { rpm: 20, rpd: 50 });
    assert.deepEqual(tier('openrouter', 'free-10-plus').limits, { rpm: 20, rpd: 1_000 });
    assert.deepEqual(tier('openrouter', 'paid').limits, {});
    for (const [provider, free, paid, zdr] of [
      ['openrouter', 'free-under-10', 'paid', false],
      ['openrouter', 'free-10-plus', 'paid', false],
      ['google-ai-studio', 'free', 'paid-tier-1', false],
      ['mistral', 'free', 'paid', false],
      ['cohere', 'trial', 'production', false],
    ] as const) {
      const trial = tier(provider, free);
      assert.equal(trial.category, 'deepseek-free');
      assert.equal(trial.dataPolicy?.storesData, true);
      assert.equal(trial.dataPolicy?.trainsOnData, true);
      assert.equal(trial.dataPolicy?.zeroDataRetention, false);
      const production = tier(provider, paid);
      assert.equal(production.category, 'cloud-api');
      assert.equal(production.dataPolicy?.storesData, false);
      assert.equal(production.dataPolicy?.trainsOnData, false);
      assert.equal(production.dataPolicy?.zeroDataRetention, zdr);
    }

    assert.deepEqual(tier('groq', 'free').limits, { rpm: 30, rpd: 1_000, tpm: 8_000, tpd: 200_000 });
    assert.deepEqual(tier('groq', 'developer').limits, { rpm: 1_000, tpm: 250_000 });
    assert.deepEqual(tier('cerebras', 'free').limits, { rpm: 30, rpd: 14_400, tpm: 60_000, tpd: 1_000_000 });
    assert.deepEqual(tier('cerebras', 'developer').limits, {});
    assert.deepEqual(tier('sambanova', 'free').limits, { rpm: 20, rpd: 20, tpd: 200_000 });
    assert.deepEqual(tier('sambanova', 'developer').limits, { rpm: 60, tpd: 20_000_000 });
    assert.deepEqual(tier('nvidia-nim', 'free').limits, { rpm: 40 });
    assert.deepEqual(tier('nvidia-nim', 'enterprise').limits, {});
    assert.deepEqual(tier('google-ai-studio', 'free').limits, { rpm: 15, rpd: 1_000, tpm: 250_000 });
    assert.deepEqual(tier('google-ai-studio', 'paid-tier-1').limits, { rpm: 150, tpm: 1_000_000 });
    assert.deepEqual(tier('mistral', 'free').limits, { rpm: 60, tpm: 500_000 });
    assert.deepEqual(tier('mistral', 'paid').limits, {});
    assert.deepEqual(tier('cohere', 'trial').limits, { rpm: 20, rpd: 33 });
    assert.deepEqual(tier('cohere', 'production').limits, { rpm: 500 });
    assert.deepEqual(tier('cloudflare', 'free-light').limits, { rpm: 20, rpd: 650, tpd: 200_000 });
    assert.deepEqual(tier('cloudflare', 'free-heavy').limits, { rpm: 10, rpd: 100, tpm: 8_000, tpd: 200_000 });
    assert.deepEqual(tier('cloudflare', 'paid').limits, { rpm: 60 });
    assert.deepEqual(tier('vercel-token-pass', 'token-pass').limits, { rpm: 30 });
    assert.deepEqual(tier('vercel-token-pass', 'token-pass-plus').limits, { rpm: 60 });
    assert.deepEqual(tier('vercel-token-pass', 'payg').limits, {});
    assert.equal(tier('vercel-token-pass', 'payg').dataPolicy?.zeroDataRetention, false);
    assert.deepEqual(tier('ovh-ai', 'anonymous').limits, { rpm: 2 });
    assert.deepEqual(tier('ovh-ai', 'authenticated').limits, { rpm: 400 });
    assert.deepEqual(tier('deepseek', 'standard').offPeak, { enabled: false });
    assert.deepEqual(tier('deepseek', 'off-peak').offPeak, {
      enabled: true,
      startUtc: '16:30',
      endUtc: '00:30',
      mode: 'off-peak-only',
      offPeakLimitMultiplier: 1,
    });
    assert.deepEqual(tier('inferaft', 'free').limits, { tpd: 5_000_000, maxConcurrency: 2 });
    assert.deepEqual(tier('aethercomputee', 'free').limits, { rpm: 5, tpd: 5_000_000, maxConcurrency: 5 });
    assert.deepEqual(tier('orcarouter', 'free').limits, { rpm: 10, rpd: 50 });
    assert.deepEqual(tier('beatapi', 'free').limits, { rpm: 1 });
    for (const provider of [
      'supertoken', 'amd-radeon', 'modelscope', 'scaleway',
      'zhipu', 'chutes', 'synthetic', 'cheapllm',
    ] as const) {
      assert.ok(byId.get(provider)?.tierPresets?.length, `Missing tiers for ${provider}`);
    }
  });

  it('exposes and validates all DeepSeek V4.1 Flash free/subsidized provider presets', async () => {
    const res = await fetch(`${routerUrl}/api/presets`);
    assert.equal(res.status, 200);
    const presets = (await res.json()) as Array<{
      preset: string;
      name: string;
      category: string;
      baseUrl: string;
      defaultModel: string;
      modelMap: Record<string, string>;
    }>;
    const byId = new Map(presets.map((p) => [p.preset, p]));
    for (const expected of [
      'inferaft',
      'aethercomputee',
      'ovh-ai',
      'modelscope',
      'amd-radeon',
      'orcarouter',
      'cheapllm',
      'supertoken',
      'beatapi',
      'synthetic',
      'fireworks',
      'deepinfra',
    ]) {
      const def = byId.get(expected);
      assert.ok(def, `Missing preset ${expected}`);
      const createRes = await fetch(`${routerUrl}/api/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Test ${def.name}`,
          slug: `preset-check-${expected}`,
          category: def.category,
          preset: def.preset,
          baseUrl: def.baseUrl,
          defaultModel: def.defaultModel,
          modelMap: def.modelMap,
        }),
      });
      assert.equal(createRes.status, 201, `Failed creating provider for preset ${expected}`);
      const created = (await createRes.json()) as { id: string };
      await fetch(`${routerUrl}/api/providers/${created.id}`, { method: 'DELETE' });
    }
  });

  it('does not spray a provider-specific discovered model ID to unrelated providers with known catalogs on 429, and retries OpenCode Go "isn\'t included" 400', async () => {
    // 1. OVH returns 429 on its own model ID -> should NOT spray OpenCode Go (whose catalog excludes it)
    upstreamA.setBehavior((_req, _body, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'OVH 2 RPM limit reached' } }));
    });
    let hitUnrelated = false;
    upstreamB.setBehavior((_req, _body, res) => {
      hitUnrelated = true;
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: "Model DeepSeek-V4.1-Flash-1017 isn't included in OpenCode Go.",
          },
        })
      );
    });

    const provOvh = ctx.store.createProvider({
      name: 'OVH Catalog Test',
      slug: 'ovh-catalog-test',
      category: 'deepseek-free',
      preset: 'ovh-ai',
      baseUrl: `${upstreamA.url}/v1`,
      defaultModel: 'DeepSeek-V4.1-Flash-1017',
    });
    ctx.store.updateProvider(provOvh.id, { discoveredModels: ['DeepSeek-V4.1-Flash-1017'] });

    const provOc = ctx.store.createProvider({
      name: 'OpenCode Catalog Test',
      slug: 'opencode-catalog-test',
      category: 'cloud-api',
      preset: 'opencode-go',
      baseUrl: `${upstreamB.url}/v1`,
      defaultModel: '',
    });
    ctx.store.updateProvider(provOc.id, { discoveredModels: ['deepseek-v4.1-flash', 'glm-5.3'] });

    const accOvh = ctx.store.createAccount({ providerId: provOvh.id, label: 'OVH-Cat-Acct', apiKey: '', priority: 1 });
    const accOc = ctx.store.createAccount({ providerId: provOc.id, label: 'OC-Cat-Acct', apiKey: 'sk-oc', priority: 2 });

    const vapiCat = ctx.store.createVirtualApi({
      name: 'Catalog Isolation Route',
      slug: 'catalog-isolation-route',
      strategy: 'priority-failover',
      targets: [
        { accountId: accOvh.id, weight: 1, order: 0 },
        { accountId: accOc.id, weight: 1, order: 1 },
      ],
      fallbackToLocal: false,
    });

    const res429 = await fetch(`${routerUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapiCat.apiKey}` },
      body: JSON.stringify({ model: 'DeepSeek-V4.1-Flash-1017', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res429.status, 429);
    assert.equal(hitUnrelated, false);
    const body429 = (await res429.json()) as { error: { message: string } };
    assert.match(body429.error.message, /OVH 2 RPM limit reached/);

    // 2. When OpenCode Go DOES get hit directly with an unincluded model, "isn't included in" 400 fails over cleanly
    upstreamA.setBehavior((_req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_oc_failover',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'recovered from unincluded 400' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        })
      );
    });
    ctx.store.updateProvider(provOvh.id, { modelMap: { 'deepseek-v4.1-flash': provOvh.defaultModel } });
    const vapiUnincluded = ctx.store.createVirtualApi({
      name: 'Unincluded 400 Failover Route',
      slug: 'unincluded-400-route',
      strategy: 'fill-first',
      targets: [
        { accountId: accOc.id, weight: 1, order: 0 },
        { accountId: accOvh.id, weight: 1, order: 1 },
      ],
      fallbackToLocal: false,
    });
    ctx.limiter.resetAccount(accOvh.id);
    const resUninc = await fetch(`${routerUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapiUnincluded.apiKey}` },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(resUninc.status, 200);
    assert.equal(resUninc.headers.get('x-deeproute-attempts'), '2');
    assert.equal(resUninc.headers.get('x-deeproute-account'), 'OVH-Cat-Acct');
  });

  it('auto-rotates across non-direct linked NIC exits (and never uses host IP) when Direct (Host IP) is disabled', async () => {
    upstreamA.setBehavior((_req, body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_nodirect',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok via nic' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        })
      );
    });

    const seededCtx = await createRouterApp({
      dbPath: ':memory:',
      seedDefaults: true,
      telemetryFlushMs: 0,
      logger: false,
    });
    await seededCtx.app.listen({ port: 0, host: '127.0.0.1' });
    const seededPort = (seededCtx.app.server.address() as { port: number }).port;
    const seededUrl = `http://127.0.0.1:${seededPort}`;

    try {
      const prov = seededCtx.store.createProvider({
        name: 'No-Host-IP Prov',
        slug: 'no-host-ip-prov',
        category: 'cloud-api',
        preset: 'opencode-go',
        baseUrl: `${upstreamA.url}/v1`,
        defaultModel: 'deepseek-v4.1-flash',
      });
      const acc = seededCtx.store.createAccount({
        providerId: prov.id,
        label: 'OG-No-Host',
        apiKey: 'sk-og',
        egressProfileId: null,
      });

      // Disable seeded Direct (Host IP) and add 2 linked NIC exits
      seededCtx.store.updateEgressProfile('egress_direct', { enabled: false });
      const nic1 = seededCtx.store.createEgressProfile({
        name: 'Test NIC 1',
        kind: 'bind-ip',
        bindIp: '127.0.0.1',
        enabled: true,
      });
      const nic2 = seededCtx.store.createEgressProfile({
        name: 'Test NIC 2',
        kind: 'bind-ip',
        bindIp: '127.0.0.1',
        enabled: true,
      });

      const vapi = seededCtx.store.createVirtualApi({
        name: 'Auto Non-Direct Route',
        slug: 'auto-non-direct-route',
        targets: [{ accountId: acc.id, weight: 1, order: 0 }],
        egressRotationIds: [],
        fallbackToLocal: false,
      });

      const seenExits: string[] = [];
      for (let i = 0; i < 4; i++) {
        const res = await fetch(`${seededUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapi.apiKey}` },
          body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: `hi ${i}` }] }),
        });
        assert.equal(res.status, 200);
        const exitName = res.headers.get('x-deeproute-egress') ?? '';
        assert.notEqual(exitName, 'Direct (Host IP)');
        seenExits.push(exitName);
      }
      assert.deepEqual(seenExits, ['Test NIC 1', 'Test NIC 2', 'Test NIC 1', 'Test NIC 2']);

      // When ALL non-direct exits are also disabled and Direct (Host IP) is off -> fail closed (503)
      seededCtx.store.updateEgressProfile(nic1.id, { enabled: false });
      seededCtx.store.updateEgressProfile(nic2.id, { enabled: false });
      const failClosed = await fetch(`${seededUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapi.apiKey}` },
        body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'blocked' }] }),
      });
      assert.equal(failClosed.status, 503);
    } finally {
      await seededCtx.close();
    }
  });

  it('supports Vercel Token Pass pooling (fill-first + 429/403 spillover + /v1/messages) and additional free LLM API presets', async () => {
    // 1. Verify all new presets exist in /api/presets and validate cleanly on POST /api/providers
    const presetsRes = await fetch(`${routerUrl}/api/presets`);
    assert.equal(presetsRes.status, 200);
    const presets = (await presetsRes.json()) as Array<{
      preset: string;
      name: string;
      category: string;
      baseUrl: string;
    }>;
    const expectedPresets = [
      'vercel-token-pass',
      'google-ai-studio',
      'mistral',
      'cohere',
      'zhipu',
      'scaleway',
      'dashscope',
      'moonshot',
      'hyperbolic',
    ];
    for (const presetId of expectedPresets) {
      const def = presets.find((p) => p.preset === presetId);
      assert.ok(def, `Missing preset ${presetId}`);
      const createRes = await fetch(`${routerUrl}/api/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `${def.name} Test`,
          slug: `preset-check-${presetId}`,
          category: def.category,
          preset: def.preset,
          baseUrl: def.baseUrl,
          defaultModel: '',
        }),
      });
      assert.equal(createRes.status, 201, `Failed to create provider for preset ${presetId}`);
    }

    // 2. End-to-end Vercel AI Gateway Token Pass bulk import + fill-first + 403 quota spillover + /v1/messages auth
    const vercelHits: Array<{ path: string; auth: string; xApiKey: string; model: string }> = [];
    let key1QuotaExhausted = false;
    const vercelMock = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        const auth = String(req.headers.authorization ?? '');
        const xApiKey = String(req.headers['x-api-key'] ?? '');
        const urlPath = req.url ?? '';
        const model = String(body.model ?? '');
        vercelHits.push({ path: urlPath, auth, xApiKey, model });

        if (key1QuotaExhausted && auth.includes('vck_pass_key_1')) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { message: 'Token Pass 5-hour window limit reached for this key.' },
            })
          );
          return;
        }

        if (urlPath.endsWith('/messages')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'msg_vercel_tp',
              type: 'message',
              role: 'assistant',
              model,
              content: [{ type: 'text', text: 'ok from vercel token pass messages' }],
              usage: { input_tokens: 30, output_tokens: 10 },
            })
          );
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl_vercel_tp',
            object: 'chat.completion',
            model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'ok from vercel token pass' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          })
        );
      });
    });

    await new Promise<void>((resolve) => vercelMock.listen(0, '127.0.0.1', resolve));
    const vPort = (vercelMock.address() as { port: number }).port;

    try {
      const vProv = ctx.store.createProvider({
        name: 'Vercel Token Pass Mock',
        slug: 'vercel-tp-mock',
        category: 'cloud-api',
        preset: 'vercel-token-pass',
        baseUrl: `http://127.0.0.1:${vPort}/v1`,
        defaultModel: '',
      });
      const impRes = await fetch(`${routerUrl}/api/subscription-groups/import-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          family: 'vercel-token-pass',
          providerId: vProv.id,
          entries: [
            { label: 'Vercel TP #1', apiKey: 'vck_pass_key_1' },
            { label: 'Vercel TP #2', apiKey: 'vck_pass_key_2' },
          ],
        }),
      });
      assert.equal(impRes.status, 201);
      const imported = (await impRes.json()) as { importedCount: number; groupId: string };
      assert.equal(imported.importedCount, 2);

      const vapiTp = ctx.store.createVirtualApi({
        name: 'Vercel Token Pass Pool',
        slug: 'vercel-tp-pool',
        strategy: 'fill-first',
        groupIds: [imported.groupId],
        targets: [],
        fallbackToLocal: false,
      });

      // Request #1 -> zai/glm-5.3 on /v1/chat/completions hits Vercel TP #1
      const r1 = await fetch(`${routerUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vapiTp.apiKey}` },
        body: JSON.stringify({
          model: 'zai/glm-5.3',
          messages: [{ role: 'user', content: 'hi glm' }],
        }),
      });
      assert.equal(r1.status, 200);
      assert.equal(decodeURIComponent(r1.headers.get('x-deeproute-group') || ''), 'Vercel Token Pass');
      assert.equal(decodeURIComponent(r1.headers.get('x-deeproute-account') || ''), 'Vercel TP #1');

      // Request #2 -> Key #1 hits Token Pass 403 5h limit -> spills over to Vercel TP #2 on /v1/messages!
      key1QuotaExhausted = true;
      const r2 = await fetch(`${routerUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${vapiTp.apiKey}`,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'deepseek/deepseek-v4.1-flash',
          max_tokens: 128,
          messages: [{ role: 'user', content: 'hi deepseek on vercel' }],
        }),
      });
      assert.equal(r2.status, 200);
      assert.equal(decodeURIComponent(r2.headers.get('x-deeproute-account') || ''), 'Vercel TP #2');
      assert.equal(r2.headers.get('x-deeproute-attempts'), '2');
      const lastHit = vercelHits[vercelHits.length - 1]!;
      assert.equal(lastHit.auth, 'Bearer vck_pass_key_2');
      assert.equal(lastHit.xApiKey, 'vck_pass_key_2');
    } finally {
      await new Promise<void>((resolve) => vercelMock.close(() => resolve()));
    }
  });

  it('exposes Vultr, Numes AI (:free filtered), Freepi, and RunComputer presets with tierPresets', async () => {
    const presetsRes = await fetch(`${routerUrl}/api/presets`);
    assert.equal(presetsRes.status, 200);
    const presets = (await presetsRes.json()) as Array<{
      preset: string;
      name: string;
      category: string;
      baseUrl: string;
      defaultModel: string;
      tierPresets?: Array<{ id: string; limits: Record<string, number> }>;
    }>;

    for (const id of ['vultr', 'numes', 'freepi', 'runcomputer']) {
      const def = presets.find((p) => p.preset === id);
      assert.ok(def, `Missing preset ${id}`);
      assert.ok((def.tierPresets?.length ?? 0) >= 1, `Expected tierPresets on ${id}`);
      const res = await fetch(`${routerUrl}/api/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `${def.name} Check`,
          slug: `community-free-${id}`,
          category: def.category,
          preset: def.preset,
          baseUrl: def.baseUrl,
          defaultModel: def.defaultModel,
        }),
      });
      assert.equal(res.status, 201, `Failed creating ${id}`);
    }

    const vultrDef = presets.find((p) => p.preset === 'vultr')!;
    assert.equal(vultrDef.defaultModel, 'deepseek-v4.1-flash-1214:free');
    assert.equal(vultrDef.tierPresets?.find((t) => t.id === 'free-flash')?.limits.rpm, 30);
    assert.equal(vultrDef.tierPresets?.find((t) => t.id === 'standard')?.limits.rpm, 120);

    // Numes AI Free tier filters discovered models to :free only (just like OpenRouter Free)
    const numesMock = http.createServer((req, res) => {
      if (req.url === '/api/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { id: 'deepseek/deepseek-v4.1-flash' },
              { id: 'deepseek/deepseek-v4.1-flash:free' },
              { id: 'anthropic/claude-sonnet-5.6' },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => numesMock.listen(0, '127.0.0.1', resolve));
    const nPort = (numesMock.address() as { port: number }).port;

    try {
      const numesProv = ctx.store.createProvider({
        name: 'Numes Free Filter Mock',
        slug: 'numes-free-filter-mock',
        category: 'deepseek-free',
        preset: 'numes',
        baseUrl: `http://127.0.0.1:${nPort}/api/v1`,
        defaultModel: 'deepseek/deepseek-v4.1-flash:free',
      });
      const disc = await fetch(`${routerUrl}/api/providers/${numesProv.id}/discover`, {
        method: 'POST',
      });
      assert.equal(disc.status, 200);
      const discBody = (await disc.json()) as {
        reachable: boolean;
        providerName?: string;
        previousCount?: number;
        models: string[];
      };
      assert.equal(discBody.reachable, true);
      assert.equal(discBody.providerName, 'Numes Free Filter Mock');
      assert.equal(discBody.previousCount, 0);
      assert.deepEqual(discBody.models, ['deepseek/deepseek-v4.1-flash:free']);
    } finally {
      await new Promise<void>((resolve) => numesMock.close(() => resolve()));
    }
  });
});

describe('OpenCode Go usage and quota-aware routing', () => {
  async function setup(t: TestContext) {
    const ctx = await createRouterApp({ dbPath: ':memory:', seedDefaults: false });
    const upstream = await startMockUpstream('go');
    t.after(async () => {
      await ctx.close();
      await upstream.close();
    });
    const { store, app } = ctx;
    const provider = store.createProvider({
      name: 'Go', slug: 'go', category: 'cloud-api', preset: 'opencode-go',
      baseUrl: `${upstream.url}/zen/go/v1/`, defaultModel: 'glm-5',
      defaultHeaders: { 'X-Provider': 'go' },
    });
    const first = store.createAccount({
      providerId: provider.id, label: 'First', apiKey: 'key-1', customHeaders: { 'X-Tenant': 'first' },
    });
    const second = store.createAccount({ providerId: provider.id, label: 'Second', apiKey: 'key-2' });
    const refresh = (id: string) => app.inject({ method: 'POST', url: `/api/accounts/${id}/usage` });
    const refreshAll = () => app.inject({ method: 'POST', url: '/api/accounts/refresh-usage' });
    return { ...ctx, upstream, provider, first, second, refresh, refreshAll };
  }

  it('fetches all windows, deduplicates requests and publishes the same snapshots to accounts', async t => {
    const { app, store, quota, upstream, first, second, provider, refresh, refreshAll } = await setup(t);
    const rolling = { status: 'ok', percent: 30, resetsAt: new Date(Date.now() + 60_000).toISOString() };
    const weekly = { status: 'ok', percent: 45, resetsAt: new Date(Date.now() + 120_000).toISOString() };
    const monthly = { status: 'ok', percent: 50, resetsAt: new Date(Date.now() + 240_000).toISOString() };
    let headers: http.IncomingHttpHeaders | undefined;
    upstream.setBehavior((req, _body, res) => {
      if (req.headers.authorization === 'Bearer key-1') {
        headers = req.headers;
        res.end(JSON.stringify({ usage: { rolling, weekly, monthly } }));
      } else {
        res.end(JSON.stringify({
          rolling: { status: 'unexpected', percent: -5, resetsAt: 'invalid' },
          weekly: { ...weekly, percent: 110 },
          monthly: { ...monthly, status: 'rate-limited' },
        }));
      }
    });
    const disabled = store.createAccount({ providerId: provider.id, label: 'Off', apiKey: 'off', enabled: false });
    const empty = store.createAccount({ providerId: provider.id, label: 'Empty', apiKey: '  ' });
    assert.equal((await refresh('missing')).statusCode, 404);
    assert.deepEqual((await refresh(empty.id)).json(), { supported: false, accountId: empty.id, quota: null });
    const single = await refresh(first.id);
    assert.equal(single.statusCode, 200);
    const snapshot = single.json<{ quota: AccountUpstreamQuota }>().quota;
    assert.ok(Number.isFinite(Date.parse(snapshot.fetchedAt)));
    assert.deepEqual(single.json(), {
      supported: true, accountId: first.id,
      quota: {
        source: 'opencode-go', rolling, weekly, monthly, maxPercent: 50,
        exhausted: false, nextResetAt: null, fetchedAt: snapshot.fetchedAt, error: null,
      },
    });
    assert.equal(headers?.accept, 'application/json');
    assert.equal(headers?.['x-provider'], 'go');
    assert.equal(headers?.['x-tenant'], 'first');
    assert.deepEqual(upstream.hits.map(h => h.path), ['/zen/go/v1/usage']);

    const all = await refreshAll();
    assert.equal(all.statusCode, 200);
    const { refreshed, results } = all.json<{
      refreshed: number; results: Array<{ accountId: string; label: string; quota: AccountUpstreamQuota }>;
    }>();
    assert.equal(refreshed, 2);
    const other = results.find(r => r.accountId === second.id);
    assert.equal(other?.label, 'Second');
    assert.deepEqual(other.quota.rolling, { status: 'unknown', percent: 0, resetsAt: null });
    assert.equal(other.quota.maxPercent, 100);
    assert.equal(other.quota.exhausted, true);
    assert.equal(other.quota.nextResetAt, weekly.resetsAt);
    assert.equal(quota.getQuota(second.id, Date.parse(weekly.resetsAt))?.nextResetAt, monthly.resetsAt);
    assert.equal(quota.getQuota(second.id, Date.parse(monthly.resetsAt))?.exhausted, false);
    const accounts = (await app.inject('/api/accounts')).json<Account[]>();
    for (const result of results) {
      assert.deepEqual(accounts.find(a => a.id === result.accountId)?.runtime.upstreamQuota, result.quota);
    }
    assert.equal(accounts.find(a => a.id === disabled.id)?.runtime.upstreamQuota, null);
    assert.equal(upstream.hits.length, 3);
    await Promise.all([quota.refreshAccount(first.id), quota.refreshAccount(first.id)]);
    assert.equal(upstream.hits.length, 4);
    store.updateAccount(first.id, { apiKey: 'rotated' });
    assert.equal(quota.getQuota(first.id), null);
    store.deleteAccount(second.id);
    assert.equal(quota.getQuota(second.id), null);
  });

  it('preserves exhausted windows on refresh failure and removes reset windows from least-loaded scores', async t => {
    const { store, router, quota, upstream, first, second } = await setup(t);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const reset = Date.now() + 60_000;
    const route = store.createVirtualApi({ name: 'Go', slug: 'go', strategy: 'least-loaded' });
    upstream.setBehavior((req, _body, res) => {
      const percent = req.headers.authorization === 'Bearer key-1' ? 100 : 25;
      res.end(JSON.stringify({
        rolling: { status: 'ok', percent, resetsAt: new Date(reset).toISOString() },
        weekly: { status: 'ok', percent: percent === 100 ? 10 : 25 },
      }));
    });
    await quota.refreshAll();
    const original = quota.getQuota(first.id)!;
    t.mock.timers.tick(1_000);
    for (const body of ['{}', '{"usage":{"rolling":null,"weekly":null,"monthly":null}}']) {
      upstream.setBehavior((_req, _body, res) => res.writeHead(200).end(body));
      const malformed = await quota.refreshAccount(first.id);
      assert.match(malformed?.error ?? '', /invalid/i);
      assert.deepEqual(malformed, { ...original, error: malformed?.error });
      assert.equal(malformed?.exhausted, true);
      assert.deepEqual(router.selectCandidates(route, 'glm-5').map(c => c.account.id), [second.id]);
    }
    upstream.setBehavior((_req, _body, res) => res.writeHead(503).end());
    const failed = await quota.refreshAccount(first.id);
    assert.match(failed?.error ?? '', /503/);
    assert.equal(failed?.fetchedAt, original.fetchedAt);
    assert.equal(failed?.exhausted, true);
    assert.equal(failed?.nextResetAt, new Date(reset).toISOString());
    assert.deepEqual(router.selectCandidates(route, 'glm-5').map(c => c.account.id), [second.id]);
    assert.equal(quota.getQuota(first.id, reset)?.maxPercent, 10);
    assert.equal(router.selectCandidates(route, 'glm-5', reset)[0].account.id, first.id);
  });

  it('excludes both expired tokens and quota authorization failures from routing and the catalog', async t => {
    const { app, store, router, quota, upstream, first, second } = await setup(t);
    const route = store.createVirtualApi({ name: 'Go', slug: 'go', requireAuth: false });
    const now = Date.now();
    store.updateAccount(first.id, { tokenExpiresAt: new Date(now).toISOString() });
    assert.deepEqual(router.selectCandidates(route, 'glm-5', now).map(c => c.account.id), [second.id]);
    for (const status of [401, 403]) {
      upstream.setBehavior((_req, _body, res) => res.writeHead(status).end());
      await quota.refreshAccount(second.id);
      assert.deepEqual(router.selectCandidates(route, 'glm-5'), []);
      assert.deepEqual((await app.inject('/v1/models')).json().data, []);
    }
  });

  it('tries official URLs in order only on 404 and deduplicates the zen fallback', async t => {
    const { store, provider, first, egress, upstream, quota } = await setup(t);
    const urls: string[] = [];
    const localAgent = egress.getAgentForUrl(null, new URL(upstream.url));
    // Record the resolved destinations and redirect the transport to loopback before connecting.
    t.mock.method(egress, 'getAgentForUrl', (_profile: unknown, url: URL) => {
      urls.push(url.href);
      url.href = upstream.url + url.pathname;
      return localAgent;
    });
    store.updateProvider(provider.id, { preset: 'custom', baseUrl: 'https://api.opencode.ai/custom/v1' });
    upstream.setBehavior((req, _body, res) => {
      if (req.url === '/zen/go/v1/usage') res.end(JSON.stringify({ rolling: { status: 'ok', percent: 17 } }));
      else res.writeHead(404).end();
    });
    assert.equal((await quota.refreshAccount(first.id))?.maxPercent, 17);
    assert.deepEqual(urls, [
      'https://opencode.ai/inference/go/v1/usage',
      'https://api.opencode.ai/custom/v1/usage',
      'https://api.opencode.ai/zen/go/v1/usage',
    ]);
    urls.length = 0;
    store.updateProvider(provider.id, { baseUrl: 'https://opencode.ai/zen/go/v1' });
    upstream.setBehavior((_req, _body, res) => res.writeHead(404).end());
    assert.match((await quota.refreshAccount(first.id))?.error ?? '', /404/);
    assert.equal(urls.length, 2);
    urls.length = 0;
    upstream.setBehavior((_req, _body, res) => res.writeHead(401).end());
    assert.match((await quota.refreshAccount(first.id))?.error ?? '', /401/);
    assert.equal(urls.length, 1);
  });

  it('blocks usage without a direct request when pinned egress is disabled', async t => {
    const { store, upstream, refresh, first, quota } = await setup(t);
    const pin = store.createEgressProfile({ name: 'Offline', kind: 'bind-ip', bindIp: '127.0.0.1', enabled: false });
    store.updateAccount(first.id, { egressProfileId: pin.id });
    const response = await refresh(first.id);
    assert.equal(response.statusCode, 200);
    const cached = quota.getQuota(first.id);
    assert.equal(cached?.error, 'Pinned egress profile is disabled or missing — usage check blocked (fail-closed).');
    assert.equal(cached.exhausted, false);
    assert.equal(cached.rolling, null);
    assert.deepEqual(response.json(), { supported: true, accountId: first.id, quota: cached });
    assert.equal(upstream.hits.length, 0);
  });

  it('polls stale accounts only and stops background traffic on shutdown', async t => {
    const { quota, first, second, upstream } = await setup(t);
    upstream.setBehavior((_req, _body, res) => res.end(JSON.stringify({ weekly: { percent: 22 } })));
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
    await quota.refreshAccount(first.id);
    const refresh = t.mock.method(quota, 'refreshAll');
    quota.startBackgroundPolling(1_000);
    const initial = await refresh.mock.calls[0]!.result;
    assert.deepEqual(initial?.map(r => r.accountId), [second.id]);
    t.mock.timers.tick(500);
    await quota.refreshAccount(second.id);
    t.mock.timers.tick(500);
    const next = await refresh.mock.calls[1]!.result;
    assert.deepEqual(next?.map(r => r.accountId), [first.id]);
    quota.stop();
    t.mock.timers.tick(3_000);
    assert.equal(refresh.mock.callCount(), 2);
  });

  for (const groupMode of [true, false]) {
    it(`skips exhausted accounts before attempts, restores them at reset and ranks headroom in ${groupMode ? 'groups' : 'pools'}`, async t => {
      const { store, app, quota, router, telemetry, upstream, first, second } = await setup(t);
      const ids = [first.id, second.id];
      const group = groupMode ? store.createSubscriptionGroup({
        name: 'Go', slug: 'go', family: 'opencode-go', accountIds: ids, sessionAffinity: false,
      }) : null;
      const route = store.createVirtualApi({
        name: 'Go', slug: 'go', strategy: 'fill-first', maxRetries: 0,
        groupIds: group ? [group.id] : [],
        targets: group ? [] : ids.map((accountId, order) => ({ accountId, weight: 1, order })),
      });
      const reset = Date.now() + 60_000;
      let usage: Record<string, unknown> = {
        rolling: { status: 'rate-limited', percent: 100, resetsAt: new Date(reset).toISOString() },
      };
      const chats: string[] = [];
      upstream.setBehavior((req, _body, res) => {
        const auth = req.headers.authorization ?? '';
        if (req.method === 'GET') {
          res.end(JSON.stringify(auth === 'Bearer key-1' ? usage : { monthly: { status: 'ok', percent: 15 } }));
        } else {
          chats.push(auth);
          res.end(JSON.stringify({ choices: [], usage: { total_tokens: 2 } }));
        }
      });
      const chat = async (expected: string) => {
        const result = await app.inject({
          method: 'POST', url: '/r/go/v1/chat/completions',
          headers: { authorization: `Bearer ${route.apiKey}` },
          payload: { model: 'glm-5', messages: [{ role: 'user', content: 'hello' }] },
        });
        assert.equal(result.statusCode, 200);
        assert.equal(result.headers['x-deeproute-attempts'], '1');
        assert.equal(result.headers['x-deeproute-account'], expected);
      };
      await quota.refreshAll();
      await chat('Second');
      assert.deepEqual(chats, ['Bearer key-2']);
      telemetry.flush();
      assert.match(store.listRequestLogs()[0]?.failoverReason ?? '', /First.*quota exhausted.*5h rolling 100%/);
      assert.equal(router.selectCandidates(route, 'glm-5', reset)[0]?.account.id, first.id);
      usage = { weekly: { status: 'rate-limited', percent: 90 } };
      const undated = await quota.refreshAccount(first.id);
      assert.ok(undated);
      assert.equal(router.selectCandidates(route, 'glm-5')[0]?.account.id, second.id);
      assert.equal(router.selectCandidates(route, 'glm-5', Date.parse(undated.fetchedAt) + 300_000)[0]?.account.id, first.id);
      usage = { rolling: { status: 'ok', percent: 10 }, weekly: { status: 'ok', percent: 85 } };
      await quota.refreshAccount(first.id);
      await chat('First');
      if (group) store.updateSubscriptionGroup(group.id, { strategy: 'least-loaded' });
      else store.updateVirtualApi(route.id, { strategy: 'least-loaded' });
      await chat('Second');
      assert.deepEqual(chats, ['Bearer key-2', 'Bearer key-1', 'Bearer key-2']);
    });
  }

  it('fails over on 429 while refreshing usage once in the background', async t => {
    const { app, store, upstream, quota, first, second } = await setup(t);
    const route = store.createVirtualApi({
      name: 'Go', slug: 'go', strategy: 'fill-first', maxRetries: 1,
      targets: [first, second].map(({ id: accountId }, order) => ({ accountId, weight: 1, order })),
    });
    const refresh = t.mock.method(quota, 'refreshAccount');
    upstream.setBehavior((req, _body, res) => {
      if (req.method === 'GET') {
        res.end(JSON.stringify({ usage: { rolling: { status: 'rate-limited', percent: 100 } } }));
      } else if (req.headers.authorization === 'Bearer key-1') {
        res.writeHead(429).end();
      } else {
        res.end(JSON.stringify({ choices: [] }));
      }
    });
    const result = await app.inject({
      method: 'POST', url: '/r/go/v1/chat/completions',
      headers: { authorization: `Bearer ${route.apiKey}` },
      payload: { model: 'glm-5', messages: [] },
    });
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers['x-deeproute-attempts'], '2');
    assert.equal(result.headers['x-deeproute-account'], 'Second');
    assert.equal(refresh.mock.callCount(), 1);
    await refresh.mock.calls[0]!.result;
    assert.equal(quota.getQuota(first.id)?.exhausted, true);
    quota.notifyRateLimited(first.id);
    assert.equal(refresh.mock.callCount(), 1);
  });
});

it('keeps Claude and GPT credentials separate and preserves account metadata across imports and edits', async t => {
  const { app, store, close } = await createRouterApp({ dbPath: ':memory:', seedDefaults: false });
  t.after(close);
  for (const [family, preset] of [['claude', 'anthropic'], ['gpt', 'openai']] as const) {
    const entry = {
      label: family, apiKey: 'mock-secret', accountEmail: `${family}@example.com`,
      authType: 'oauth-sub', externalAccountId: `tenant-${family}`,
      tokenExpiresAt: '2028-02-01T00:00:00.000Z', customHeaders: { 'X-Tenant': family },
    };
    const imported = await app.inject({
      method: 'POST', url: '/api/subscription-groups/import-keys', payload: { family, entries: [entry] },
    });
    assert.equal(imported.statusCode, 201);
    const { groupId, providerId } = imported.json<{ groupId: string; providerId: string }>();
    const group = store.getSubscriptionGroup(groupId);
    assert.equal(group?.family, family);
    assert.equal(group.accountIds.length, 1);
    assert.equal(store.getProvider(providerId)?.preset, preset);
    const bulk = store.getAccount(group.accountIds[0]!);
    assert.ok(bulk);
    const created = await app.inject({
      method: 'POST', url: '/api/accounts', payload: { providerId, ...entry, label: 'Manual' },
    });
    assert.equal(created.statusCode, 201);
    const manual = created.json<Account>();
    for (const account of [bulk, manual]) {
      assert.equal(account.providerPreset, preset);
      assert.equal(account.accountEmail, entry.accountEmail);
      assert.equal(account.authType, entry.authType);
      assert.equal(account.externalAccountId, entry.externalAccountId);
      assert.equal(account.tokenExpiresAt, entry.tokenExpiresAt);
      assert.deepEqual(account.customHeaders, entry.customHeaders);
    }
    const url = `/api/accounts/${manual.id}`;
    const renamed = await app.inject({ method: 'PUT', url, payload: { label: 'Renamed' } });
    assert.equal(renamed.json<Account>().accountEmail, entry.accountEmail);
    assert.equal(renamed.json<Account>().authType, 'oauth-sub');
    const changed = await app.inject({
      method: 'PUT', url, payload: { authType: 'api-key', accountEmail: null },
    });
    assert.equal(changed.json<Account>().accountEmail, null);
    assert.equal(changed.json<Account>().authType, 'api-key');
    const usage = await app.inject({ method: 'POST', url: `${url}/usage` });
    assert.equal(usage.statusCode, 200);
    assert.deepEqual(usage.json(), { supported: false, accountId: manual.id, quota: null });
  }
});

describe('Proxy admission, failover and streaming regressions', () => {
  async function setup(t: TestContext) {
    const ctx = await createRouterApp({ dbPath: ':memory:', seedDefaults: false, telemetryFlushMs: 0 });
    const upstream = await startMockUpstream('audit');
    t.after(async () => {
      await ctx.close();
      await upstream.close();
    });
    const { store, app } = ctx;
    const provider = store.createProvider({
      name: 'Test', slug: 'test', category: 'cloud-api', preset: 'custom',
      baseUrl: upstream.url, defaultModel: 'chat',
    });
    const [first, second] = (['one', 'two'] as const).map(label =>
      store.createAccount({ providerId: provider.id, label, apiKey: label })
    );
    const route = store.createVirtualApi({
      name: 'Test', slug: 'test', strategy: 'fill-first', fallbackToLocal: false, requireAuth: false,
      targets: [first, second].map(({ id }, order) => ({ accountId: id, order, weight: 1 })),
    });
    const post = (payload: Record<string, unknown> = {}, path = 'chat/completions') =>
      app.inject({ method: 'POST', url: '/v1/' + path, payload: { model: 'chat', prompt: 'abcd', ...payload } });
    return { ...ctx, upstream, provider, first, second, route, post };
  }

  for (const failure of ['timeout', 'abort']) {
    it('ends a partial SSE stream once on ' + failure + ' without dispatching a backup', async t => {
      const { app, store, provider, upstream, first, limiter, telemetry } = await setup(t);
      store.updateProvider(provider.id, { limits: { timeoutMs: 120 } });
      const chunk = 'data: {"choices":[{"delta":{"content":"abcd"}}]}\n\n';
      upstream.setBehavior((_req, _body, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(chunk);
        if (failure === 'abort') setTimeout(() => res.destroy(), 20);
      });
      const url = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(url + '/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'chat', prompt: 'abcd', stream: true }),
        signal: AbortSignal.timeout(3000),
      });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), chunk +
        'event: error\ndata: {"error":{"message":"Upstream stream aborted","type":"upstream_error"}}\n\n');
      assert.equal(upstream.hits.length, 1);
      assert.equal(limiter.getGlobalRuntime().activeConcurrency, 0);
      assert.equal(limiter.getGlobalRuntime().tpdUsed, 2);
      assert.equal(limiter.getAccountRuntime(first.id).consecutiveFailures, 1);
      telemetry.flush();
      const logs = store.listRequestLogs();
      assert.equal(logs.length, 1);
      assert.equal(logs[0].statusCode, 502);
      assert.match(logs[0].errorMessage ?? '', failure === 'timeout' ? /timeout after 120ms/ : /abort|reset/i);
    });
  }

  it('logs cancelled streams as 499 without opening the circuit or leaking reservations', async t => {
    const { app, store, upstream, first, limiter, telemetry } = await setup(t);
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    const chunk = 'data: {"choices":[{"delta":{"content":"abcd"}}]}\n\n';
    let closed: Promise<unknown>;
    upstream.setBehavior((_req, _body, res) => {
      closed = once(res, 'close', { signal: AbortSignal.timeout(3000) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk);
      if (upstream.hits.length === 6) res.end('data: [DONE]\n\n');
    });
    const stream = () => fetch(url + '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'chat', prompt: 'abcd', stream: true }),
      signal: AbortSignal.timeout(3000),
    });
    for (let i = 0; i < 5; i++) {
      const response = await stream();
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-deeproute-account'), first.label);
      await response.body!.cancel();
      await closed!;
    }
    const state = limiter.getAccountRuntime(first.id);
    assert.equal(state.consecutiveFailures, 0);
    assert.equal(state.circuitState, 'closed');
    assert.equal(limiter.failureGeneration(first.id), 0);
    assert.equal(limiter.getGlobalRuntime().activeConcurrency, 0);
    assert.equal(limiter.getGlobalRuntime().tpdUsed, 10);
    telemetry.flush();
    assert.deepEqual(store.listRequestLogs().map(log => log.statusCode), [499, 499, 499, 499, 499]);
    const sixth = await stream();
    assert.equal(sixth.status, 200);
    assert.equal(sixth.headers.get('x-deeproute-account'), first.label);
    assert.equal(await sixth.text(), chunk + 'data: [DONE]\n\n');
    assert.equal(upstream.hits.length, 6);
  });

  it('keeps provider TTFT active after headers and fails over before committing SSE', async t => {
    const { store, provider, route, upstream, post, limiter, first } = await setup(t);
    store.updateVirtualApi(route.id, { limits: { ttftTimeoutMs: 1000 } });
    store.updateProvider(provider.id, { limits: { ttftTimeoutMs: 70, timeoutMs: 500 } });
    upstream.setBehavior((req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      if (req.headers.authorization === 'Bearer two') res.end('data: [DONE]\n\n');
    });
    const result = await post({ stream: true });
    assert.equal(result.headers['x-deeproute-account'], 'two');
    assert.equal(result.payload, 'data: [DONE]\n\n');
    assert.match(limiter.getAccountRuntime(first.id).lastError ?? '', /TTFT timeout after 70ms/);
  });

  it('pauses the upstream while the SSE client waits for drain', async t => {
    const { app, post, upstream } = await setup(t);
    const pause = t.mock.method(http.IncomingMessage.prototype, 'pause');
    const resume = t.mock.method(http.IncomingMessage.prototype, 'resume');
    let paused = false;
    let resumed = false;
    app.addHook('onRequest', async (_req, reply) => {
      const write = reply.raw.write.bind(reply.raw);
      t.mock.method(reply.raw, 'write', (data: Buffer) => {
        write(data);
        setImmediate(() => {
          const source = pause.mock.calls.map(c => c.this).find(
            (msg): msg is http.IncomingMessage => msg instanceof http.IncomingMessage && msg.statusCode === 200
          );
          paused = source?.isPaused() ?? false;
          const before = resume.mock.callCount();
          reply.raw.emit('drain');
          resumed = resume.mock.callCount() > before;
        });
        return false;
      }, { times: 1 });
    });
    upstream.setBehavior((_req, _body, res) => {
      res.write('data: first\n\n');
      setTimeout(() => res.end('data: [DONE]\n\n'), 30);
    });
    const result = await post({ stream: true });
    assert.equal(result.payload, 'data: first\n\ndata: [DONE]\n\n');
    assert.ok(paused && resumed);
  });

  it('limits 250 simultaneous requests to 200,000 reserved and actual tokens per day', async t => {
    const { store, route, upstream, post, limiter, first } = await setup(t);
    store.updateVirtualApi(route.id, { limits: { tpd: 200_000 } });
    upstream.setBehavior((_req, _body, res) => {
      res.end(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 999, total_tokens: 1000 } }));
    });
    const results = await Promise.all(Array.from({ length: 250 }, () => post({ max_tokens: 999 })));
    assert.equal(results.filter(r => r.statusCode === 200).length, 200);
    assert.equal(results.filter(r => r.statusCode === 429).length, 50);
    assert.equal(upstream.hits.length, 200);
    assert.equal(limiter.getAccountRuntime(first.id).tpdUsed, 200_000);
    assert.equal(limiter.getGlobalRuntime().activeConcurrency, 0);
    assert.equal((await post({ max_tokens: 1 })).statusCode, 429);
  });

  it('reserves all completions for 250 simultaneous n=2 requests under a 200,000 TPD cap', async t => {
    const { store, route, upstream, post, limiter } = await setup(t);
    store.updateVirtualApi(route.id, { limits: { tpd: 200_000 } });
    upstream.setBehavior((_req, body, res) => {
      const total = 1 + Number(body.n) * Number(body.max_tokens);
      res.end(JSON.stringify({ usage: { total_tokens: total } }));
    });
    const results = await Promise.all(Array.from({ length: 250 }, () => post({ n: 2, max_tokens: 999 })));
    assert.equal(results.filter(r => r.statusCode === 200).length, 100);
    assert.equal(results.filter(r => r.statusCode === 429).length, 150);
    assert.equal(upstream.hits.length, 100);
    assert.equal(limiter.getGlobalRuntime().tpdUsed, 199_900);
    assert.equal(limiter.getGlobalRuntime().activeConcurrency, 0);
  });

  it('caps omitted output limits to the remaining Groq TPM and smaller route, global and account budgets', async t => {
    const { store, provider, first, route, post, upstream } = await setup(t);
    const groq = PROVIDER_PRESETS.find(p => p.preset === 'groq')!;
    store.updateProvider(provider.id, { preset: groq.preset, limits: groq.limits });
    const check = async (expected: number, n?: number) => {
      const response = await post({ n });
      assert.equal(response.statusCode, 200, response.payload);
      assert.equal(upstream.hits.at(-1)?.body.max_tokens, expected);
    };
    // Each successful mock response consumes 150 tokens. The prompt estimate is 1.
    await check(7999);
    await check(3924, 2);
    store.updateVirtualApi(route.id, { limits: { tpd: 3000 } });
    await check(2699);
    store.updateGlobalConfig({ globalTpm: 2000 });
    await check(1549);
    store.updateAccount(first.id, { limits: { tpd: 1000 } });
    await check(399);
  });

  it('preserves longer active cooldowns after shorter 429 and authorization failures', async t => {
    const { limiter, store, first } = await setup(t);
    const config = store.getGlobalConfig();
    const fail = (statusCode: number, retryAfterHeader?: string) =>
      limiter.recordFailure(first.id, config, { statusCode, retryAfterHeader, errorMessage: 'locked' });
    fail(429, '600');
    const deadline = limiter.getAccountRuntime(first.id).cooldownUntil;
    assert.ok(deadline);
    fail(429, '1');
    assert.equal(limiter.getAccountRuntime(first.id).cooldownUntil, deadline);
    fail(401);
    assert.equal(limiter.getAccountRuntime(first.id).cooldownUntil, deadline);
  });

  it('explains privacy exclusions without suggesting a missing account', async t => {
    const { store, route, provider, upstream, post } = await setup(t);
    store.updateProvider(provider.id, { dataPolicy: { trainsOnData: true, zeroDataRetention: false } });
    for (const privacyMode of ['zdr-only', 'no-training'] as const) {
      store.updateVirtualApi(route.id, { privacyMode });
      const response = await post();
      assert.equal(response.statusCode, 503);
      const { error } = response.json<{ error: { message: string } }>();
      assert.match(error.message, new RegExp('privacy.*' + privacyMode, 'i'));
      assert.doesNotMatch(error.message, /add an account/i);
    }
    assert.equal(upstream.hits.length, 0);
  });

  it('reserves TPM and TPD in all four scopes, then refunds unused tokens and failed attempts', async t => {
    const { store, provider, route, first, limiter } = await setup(t);
    const limits = { ...route.limits, tpm: 1000, tpd: 1000 };
    const config = { ...store.getGlobalConfig(), globalTpm: 1000, globalTpd: 1000 };
    const check = (tokens: number) => {
      const now = Date.now();
      return [
        limiter.checkAccount(first.id, limits, config, now, tokens),
        limiter.checkProvider(provider.id, limits, undefined, now, tokens),
        limiter.checkVirtualApi(route.id, limits, now, tokens),
        limiter.checkGlobal(config, now, tokens),
      ];
    };
    const reserve = () => limiter.acquireRequest(route.id, first.id, provider.id, 800);
    const release = reserve();
    assert.ok(check(200).every(r => r.allowed));
    assert.ok(check(201).every(r => r.reason?.includes('tpm')));
    limits.tpm = config.globalTpm = 0;
    assert.ok(check(201).every(r => r.reason?.includes('tpd')));
    release();
    release();
    assert.ok(check(1000).every(r => r.allowed));
    const finish = reserve();
    limiter.recordSuccess(route.id, first.id, 100, 10, provider.id);
    finish();
    assert.ok(check(900).every(r => r.allowed));
    assert.ok(check(901).every(r => !r.allowed));
  });

  it('inserts protocol-specific output caps, preserves smaller limits and exempts embeddings', async t => {
    const { store, provider, post, upstream } = await setup(t);
    store.updateProvider(provider.id, { limits: { maxTokensPerRequest: 70 } });
    for (const path of ['chat/completions', 'completions', 'messages', 'responses', 'embeddings']) {
      const result = await post({}, path);
      assert.equal(result.statusCode, 200);
      const body = upstream.hits.at(-1)!.body;
      assert.equal(body.max_tokens, ['embeddings', 'responses'].includes(path) ? undefined : 70);
      assert.equal(body.max_output_tokens, path === 'responses' ? 70 : undefined);
    }
    await post({ max_tokens: 12 });
    assert.equal(upstream.hits.at(-1)?.body.max_tokens, 12);
    await post({ max_completion_tokens: 800 });
    assert.equal(upstream.hits.at(-1)?.body.max_completion_tokens, 70);
    assert.equal(upstream.hits.at(-1)?.body.max_tokens, undefined);
  });

  it('counts a 503 retry once for the client and twice for the provider', async t => {
    const { store, provider, route, first, second, post, upstream, limiter } = await setup(t);
    const limits = { rpm: 1, rpd: 1, tpd: 1000 };
    store.updateVirtualApi(route.id, { limits });
    store.updateGlobalConfig({ globalRpm: 1, globalRpd: 1, globalTpd: 1000 });
    upstream.setBehavior((req, _body, res) => {
      res.statusCode = req.headers.authorization === 'Bearer one' ? 503 : 200;
      res.end(JSON.stringify({ usage: { total_tokens: 5 } }));
    });
    const result = await post({ max_tokens: 999 });
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers['x-deeproute-attempts'], '2');
    assert.equal(limiter.getGlobalRuntime().rpmUsed, 1);
    assert.equal(limiter.getGlobalRuntime().rpdUsed, 1);
    assert.equal(limiter.getGlobalRuntime().tpdUsed, 5);
    assert.equal(limiter.getAccountRuntime(first.id).rpmUsed, 1);
    assert.equal(limiter.getAccountRuntime(second.id).rpmUsed, 1);
    assert.equal(limiter.checkProvider(provider.id, { ...provider.limits, rpm: 2 }).allowed, false);
    assert.equal(limiter.checkVirtualApi(route.id, { ...route.limits, rpm: 2, rpd: 2 }).allowed, true);
    assert.equal((await post()).statusCode, 429);
    store.updateGlobalConfig({ globalRpm: 0 });
    assert.equal((await post()).json().error.code, 'global_rpd_exceeded');
    store.updateGlobalConfig({ globalRpd: 0 });
    assert.equal((await post()).json().error.code, 'route_rpm_exceeded');
    assert.equal(upstream.hits.length, 2);
  });

  for (const status of [429, 503]) {
    it('preserves newer HTTP ' + status + ' health state after an older success', async t => {
      const { store, route, first, post, upstream, limiter } = await setup(t);
      store.updateVirtualApi(route.id, { maxRetries: 0 });
      store.updateGlobalConfig({ circuitBreakerThreshold: 1 });
      let signal!: (res: http.ServerResponse) => void;
      const pending = new Promise<http.ServerResponse>(resolve => { signal = resolve; });
      upstream.setBehavior((_req, body, res) => {
        if (body.prompt === 'slow') signal(res);
        else res.writeHead(status).end('failed');
      });
      const slow = post({ prompt: 'slow' }).then(r => r.statusCode);
      const outstanding = await pending;
      assert.equal((await post()).statusCode, status);
      outstanding.end('{"usage":{"total_tokens":7}}');
      assert.equal(await slow, 200);
      const state = limiter.getAccountRuntime(first.id);
      assert.equal(state.tpdUsed, 7);
      if (status === 429) assert.ok(state.cooldownUntil && state.cooldownUntil > Date.now());
      else assert.equal(state.circuitState, 'open');
      assert.equal(state.lastError, 'failed');
    });
  }

  for (const rotation of [false, true]) {
    it('fails closed if a ' + (rotation ? 'pool exit' : 'pin') + ' is disabled during failover', async t => {
      const { store, upstream, second, first, route, post, limiter } = await setup(t);
      const exit = store.createEgressProfile({ name: 'Exit', kind: 'bind-ip', bindIp: '127.0.0.1' });
      if (rotation) store.updateVirtualApi(route.id, { egressRotationIds: [exit.id] });
      else store.updateAccount(second.id, { egressProfileId: exit.id });
      upstream.setBehavior((_req, _body, res) => {
        store.updateEgressProfile(exit.id, { enabled: false });
        res.writeHead(503).end('failed');
      });
      const result = await post();
      assert.equal(result.statusCode, 503);
      assert.match(result.payload, /egress_unavailable/);
      assert.equal(upstream.hits.length, 1);
      assert.equal(limiter.getAccountRuntime(first.id).rpmUsed, 1);
      assert.equal(limiter.getAccountRuntime(second.id).rpmUsed, 0);
    });
  }
});

it('routes exact catalog IDs and aliases before namespace guesses across pools and wildcard groups', async t => {
  const { store, router, app, close } = await createRouterApp({ dbPath: ':memory:', seedDefaults: false });
  t.after(close);
  const model = 'vendor/other:free';
  const alias = 'vendor/alias:free';
  const accounts = [];
  for (const preset of ['vultr', 'numes', 'openrouter'] as const) {
    const owner = preset === 'openrouter';
    const result = await app.inject({
      method: 'POST', url: '/api/providers',
      payload: {
        name: preset, slug: preset, preset, category: 'deepseek-free', baseUrl: 'http://127.0.0.1',
        defaultModel: owner ? '' : 'deepseek:free', discoveredModels: owner ? [model] : [],
        modelMap: owner ? { [alias]: model } : {},
      },
    });
    assert.equal(result.statusCode, 201);
    const provider = store.getProvider(result.json().id)!;
    assert.deepEqual(provider.discoveredModels, owner ? [model] : []);
    accounts.push(store.createAccount({ providerId: provider.id, label: preset }));
  }
  const group = store.createSubscriptionGroup({
    name: 'All', slug: 'all', family: 'mixed', modelPatterns: ['*'],
    accountIds: accounts.slice(0, 2).map(a => a.id),
  });
  const route = store.createVirtualApi({
    name: 'All', slug: 'all', strategy: 'round-robin', fallbackToLocal: false,
    targets: accounts.map(({ id }, order) => ({ accountId: id, order, weight: 1 })),
  });
  for (const groupIds of [[], [group.id]]) {
    for (const request of [model, alias]) {
      const candidates = router.selectCandidates({ ...route, groupIds }, request);
      assert.deepEqual(candidates.map(c => c.provider.preset), ['openrouter']);
      assert.equal(candidates[0].upstreamModel, model);
    }
  }
  const groupOnly = { ...route, groupIds: [group.id], targets: [] };
  assert.deepEqual(router.selectCandidates(groupOnly, '@cf/example'), []);
  store.updateSubscriptionGroup(group.id, { accountIds: accounts.map(a => a.id) });
  assert.deepEqual(router.selectCandidates(groupOnly, model).map(c => c.provider.preset), ['openrouter']);
});

it('rejects incompatible wildcard catalogs and hides models claimed by a specific group', async t => {
  const { app, store, router, close } = await createRouterApp({ dbPath: ':memory:', seedDefaults: false });
  t.after(close);
  const deepseek = 'deepseek-v4.1-flash:free';
  const accounts = (['vultr', 'numes'] as const).map(preset => {
    const provider = store.createProvider({
      name: preset, slug: preset, preset, category: 'deepseek-free', baseUrl: 'http://127.0.0.1',
      defaultModel: deepseek, discoveredModels: [deepseek], modelMap: { 'deepseek-chat': deepseek },
    });
    return store.createAccount({ providerId: provider.id, label: preset });
  });
  const wildcard = store.createSubscriptionGroup({
    name: 'All', slug: 'all', family: 'mixed', modelPatterns: ['*'], accountIds: accounts.map(a => a.id),
  });
  const route = store.createVirtualApi({
    name: 'All', slug: 'all', groupIds: [wildcard.id], fallbackToLocal: false, requireAuth: false,
  });
  for (const model of ['gpt-4o', 'claude-sonnet-4']) {
    assert.deepEqual(router.selectCandidates(route, model), []);
    const result = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: { model } });
    assert.equal(result.statusCode, 503);
  }
  assert.equal(router.selectCandidates(route, 'deepseek-chat')[0].upstreamModel, deepseek);
  store.updateAccount(accounts[0].id, { modelOverride: deepseek });
  assert.deepEqual(router.selectCandidates(route, 'gpt-4o').map(c => c.account.id), [accounts[0].id]);
  store.updateAccount(accounts[0].id, { modelOverride: null });
  store.updateProvider(accounts[0].providerId, { discoveredModels: [deepseek, 'gpt-4o'] });
  const specific = store.createSubscriptionGroup({
    name: 'GPT', slug: 'gpt', family: 'gpt', modelPatterns: ['gpt-*'], accountIds: [accounts[1].id],
  });
  const scoped = store.updateVirtualApi(route.id, { groupIds: [wildcard.id, specific.id] })!;
  const models = async () => (await app.inject('/v1/models')).json<{ data: { id: string }[] }>().data.map(m => m.id);
  assert.deepEqual(router.selectCandidates(scoped, 'gpt-4o'), []);
  assert.deepEqual(await models(), [deepseek, 'deepseek-chat']);
  store.updateSubscriptionGroup(specific.id, { enabled: false });
  assert.ok(!(await models()).includes('gpt-4o')); // Vultr free tier still excludes paid models.
  store.updateProvider(accounts[0].providerId, { category: 'cloud-api' });
  assert.ok((await models()).includes('gpt-4o'));
  assert.equal(router.selectCandidates(scoped, 'gpt-4o')[0].account.id, accounts[0].id);
});

it('advertises only eligible account models and enforces explicit ZDR for cloud providers', async t => {
  const { store, app, router, close } = await createRouterApp({ dbPath: ':memory:' });
  t.after(close);
  const route = store.listVirtualApis()[0];
  const cloud = store.getProvider('prov_nvidia_nim')!;
  assert.equal(cloud.dataPolicy.zeroDataRetention, false);
  assert.deepEqual(cloud.dataPolicy, PROVIDER_PRESETS.find(p => p.preset === 'nvidia-nim')?.dataPolicy);
  store.updateProvider(cloud.id, {
    discoveredModels: ['cloud-model'],
    dataPolicy: { storesData: false, trainsOnData: false, zeroDataRetention: false },
  });
  store.updateProvider('prov_ollama_local', { discoveredModels: ['local-model'] });
  const headers = { authorization: 'Bearer ' + route.apiKey };
  const models = async () => (await app.inject({ url: '/v1/models', headers }))
    .json<{ data: Array<{ id: string }> }>().data.map(m => m.id);
  assert.deepEqual(await models(), ['local-model']);
  const account = store.createAccount({ providerId: cloud.id, label: 'cloud', enabled: false });
  assert.deepEqual(await models(), ['local-model']);
  store.updateAccount(account.id, { enabled: true });
  const strict = store.updateVirtualApi(route.id, { privacyMode: 'zdr-only' })!;
  assert.deepEqual(await models(), ['local-model']);
  const selected = () => router.selectCandidates(strict, 'cloud-model').map(c => c.account.id);
  assert.ok(!selected().includes(account.id));
  store.updateProvider(cloud.id, { dataPolicy: { zeroDataRetention: true } });
  assert.ok(selected().includes(account.id));
  assert.ok((await models()).includes('cloud-model'));
  store.updateProvider(cloud.id, { dataPolicy: { storesData: true } });
  assert.ok(!selected().includes(account.id));
  store.updateProvider(cloud.id, { dataPolicy: { storesData: false, trainsOnData: true } });
  assert.ok(!selected().includes(account.id));
});

it('migrates legacy preset ZDR defaults once and preserves operator opt-ins', t => {
  const dir = mkdtempSync(join(tmpdir(), 'deeproute-zdr-'));
  const path = join(dir, 'legacy.sqlite');
  const open = () => new RouterDatabase(path, { seedDefaults: false });
  let store = open();
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  // Recreate a pre-migration database with both historical NVIDIA default notes.
  store.db.exec('DROP TABLE migrations');
  const create = (preset: ProviderPreset, notes: string | null, slug: string = preset) =>
    store.createProvider({
      name: slug, slug, preset, category: 'cloud-api', baseUrl: 'http://127.0.0.1', defaultModel: '',
      dataPolicy: { storesData: false, trainsOnData: false, zeroDataRetention: true, notes },
    });
  const defaults = [
    create('anthropic', 'Anthropic Messages API (/v1/messages). Group multiple Claude subscriptions with fill-first + sticky sessions.'),
    create('openai', 'OpenAI Chat Completions (/v1/chat/completions) & Responses API (/v1/responses). Group multiple GPT/Codex accounts.'),
    create('nvidia-nim', 'NVIDIA developer API — no model training on prompts.'),
    create('nvidia-nim', 'NVIDIA Build API developer tier — verify current enterprise/developer retention terms.', 'nim'),
    ...(['groq', 'together', 'fireworks', 'deepinfra', 'hyperbolic', 'vultr', 'scaleway'] as const)
      .map(preset => create(preset, null)),
  ];
  const custom = create('openai', 'ZDR verified by our operator', 'custom-opt-in');
  const unrelated = create('custom', null);
  store.close();
  store = open();
  for (const row of defaults) {
    const current = PROVIDER_PRESETS.find(p => p.preset === row.preset)!;
    assert.deepEqual(store.getProvider(row.id)?.dataPolicy, current.dataPolicy, row.slug);
  }
  for (const row of [custom, unrelated]) assert.deepEqual(store.getProvider(row.id)?.dataPolicy, row.dataPolicy);
  const optIn = create('anthropic', null, 'manual-opt-in');
  store.close();
  store = open();
  assert.deepEqual(store.getProvider(optIn.id)?.dataPolicy, optIn.dataPolicy);
});

it('limits default ZDR claims to documented policies and classifies RunComputer as paid', () => {
  for (const p of PROVIDER_PRESETS) {
    const verified = p.isLocal || ['vercel-token-pass', 'cloudflare', 'ovh-ai', 'cerebras', 'synthetic'].includes(p.preset);
    assert.equal(p.dataPolicy.zeroDataRetention, verified, p.preset);
    if (!verified) assert.ok(!p.tierPresets?.some(tier => tier.dataPolicy?.zeroDataRetention));
    if (p.preset === 'anthropic' || p.preset === 'openai') {
      assert.equal(p.dataPolicy.storesData, true);
      assert.equal(p.dataPolicy.trainsOnData, false);
    }
  }
  const paid = PROVIDER_PRESETS.find(p => p.preset === 'runcomputer')!;
  assert.equal(paid.category, 'cloud-api');
  assert.ok(paid.tierPresets?.every(tier => tier.category === 'cloud-api'));
  assert.match(paid.notes, /0\.0027\/1M/);
  assert.doesNotMatch(JSON.stringify(paid), /\$0\/0/);
});

it('upserts CLIProxyAPI by provider and external ID or email, inheriting subscription presets', async t => {
  const { store, app, close } = await createRouterApp({ dbPath: ':memory:', seedDefaults: false });
  t.after(close);
  const submit = async (familyOverride: string, data: Record<string, unknown>) => {
    const result = await app.inject({
      method: 'POST', url: '/api/subscription-groups/import-cliproxy',
      payload: { familyOverride, items: [{ content: JSON.stringify(data) }] },
    });
    assert.equal(result.statusCode, 201, result.payload);
    return result.json<{ imported: Array<{ accountId: string; groupId: string }> }>().imported[0];
  };
  const email = 'account@example.org';
  const expires = '2038-04-01T12:30:00Z';
  for (const family of ['gpt', 'claude', 'vercel-token-pass', 'opencode-go', 'cloudflare', 'opendesign-go']) {
    const { accountId, groupId } = await submit(family, { api_key: 'old', account_id: 'id1', email });
    const account = store.getAccount(accountId)!;
    const provider = store.getProvider(account.providerId)!;
    const preset = PROVIDER_PRESETS.find(p => p.preset === provider.preset)!;
    assert.deepEqual(provider.dataPolicy, preset.dataPolicy);
    assert.deepEqual(provider.defaultHeaders, preset.defaultHeaders);
    assert.equal(provider.apiFormat, preset.apiFormat ?? 'openai');
    assert.deepEqual({ ...provider.limits, ...preset.limits }, provider.limits);
    assert.deepEqual({ ...provider.offPeak, ...preset.offPeak }, provider.offPeak);
    store.updateAccount(accountId, { enabled: false });
    const byId = await submit(family, { access_token: 'new', account_id: 'id1', expires_at: expires });
    assert.equal(byId.accountId, accountId);
    const updated = store.getAccount(accountId)!;
    assert.equal(updated.apiKey, 'new');
    assert.equal(updated.enabled, false);
    assert.equal(updated.tokenExpiresAt, expires);
    const other = await submit(family, { access_token: 'other', account_id: 'id2', email });
    assert.notEqual(other.accountId, accountId);
    const emailOnly = await submit(family, { access_token: 'email', email });
    assert.equal(store.getAccount(emailOnly.accountId)?.externalAccountId, null);
    const byEmail = await submit(family, { access_token: 'final', email: email.toUpperCase() });
    assert.equal(byEmail.accountId, emailOnly.accountId);
    assert.equal(store.getAccount(byEmail.accountId)?.apiKey, 'final');
    assert.equal(store.getAccount(accountId)?.apiKey, 'new');
    assert.equal(store.getAccount(other.accountId)?.apiKey, 'other');
    assert.deepEqual(store.getSubscriptionGroup(groupId)?.accountIds, [accountId, other.accountId, emailOnly.accountId]);
    if (family !== 'gpt') continue;
    for (const externalAccountId of [null, 'id3']) {
      const accountEmail = 'key@example.org';
      const key = store.createAccount({
        label: 'API key', providerId: provider.id, authType: 'api-key', accountEmail, externalAccountId, apiKey: 'keep',
      });
      const oauth = await submit(family, { access_token: 'oauth', account_id: externalAccountId, email: accountEmail });
      assert.notEqual(oauth.accountId, key.id);
      assert.equal(store.getAccount(oauth.accountId)?.authType, 'oauth-sub');
      assert.equal(store.getAccount(oauth.accountId)?.externalAccountId, externalAccountId);
      assert.equal(store.getAccount(key.id)?.apiKey, 'keep');
    }
  }
});

it('rejects missing or blank SSH private keys before creating a tunnel or egress', async t => {
  const { app, store, close } = await createRouterApp({ dbPath: ':memory:', seedDefaults: false });
  t.after(close);
  for (const auth of [{}, { privateKey: '' }, { authMethod: 'key', privateKey: '  \n ' }]) {
    const result = await app.inject({
      method: 'POST', url: '/api/ssh-tunnels',
      payload: { name: 'Test', host: '203.0.113.7', username: 'relay', ...auth },
    });
    assert.equal(result.statusCode, 400);
    assert.match(result.payload, /private key/i);
  }
  assert.equal(store.listSshTunnelRecords().length, 0);
  assert.equal(store.listEgressProfiles().length, 0);
});

it('cleans up failed serialized SSH operations without unhandled rejections', async t => {
  const { sshTunnels, close } = await createRouterApp({ dbPath: ':memory:', seedDefaults: false });
  t.after(close);
  const connect = sshTunnels.connect('missing');
  const disconnect = sshTunnels.disconnect('missing');
  await assert.rejects(connect, /not found/);
  assert.equal(await disconnect, null);
  await new Promise<void>(resolve => setImmediate(resolve));
});

it('checks the configured Docker port and reports logs after 30 failed installer probes', t => {
  const dockerfile = readFileSync(new URL('../../../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /HEALTHCHECK[^]*process\.env\.PORT \|\| 8787/);
  const dir = mkdtempSync(join(tmpdir(), 'deeproute-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts'));
  const installer = join(dir, 'scripts/install.sh');
  copyFileSync(new URL('../../../scripts/install.sh', import.meta.url), installer);
  writeFileSync(join(dir, '.env'), 'DEEPROUTE_PUBLIC_PORT=9999\n');
  const stub = (name: string, script: string) =>
    writeFileSync(join(dir, name), '#!/bin/sh\n' + script + '\n', { mode: 0o755 });
  stub('docker', 'echo "$@"');
  stub('sleep', 'exit 0');
  stub('curl', 'echo "$@" >> checks; exit 1');
  const run = () => spawnSync('sh', [installer], {
    env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8', timeout: 5000,
  });
  const failure = run();
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /logs --tail=50/);
  assert.doesNotMatch(failure.stdout, /is running/);
  const checks = readFileSync(join(dir, 'checks'), 'utf8').trim().split('\n');
  assert.equal(checks.length, 30);
  assert.ok(checks.every(line => line.includes('127.0.0.1:9999/health')));
  stub('curl', 'exit 0');
  const success = run();
  assert.equal(success.status, 0);
  assert.match(success.stdout, /is running/);
});

it('reserves batched prompt and best_of completions, rejects empty nested quota windows, migrates legacy Mistral ZDR, and validates SSH credentials on PUT', async t => {
  // 1. Batched prompt array & best_of both respect 1,000 TPD route budget
  const mock = await startMockUpstream('batch-budget');
  t.after(mock.close);
  const { store, app, quota, close } = await createRouterApp({ dbPath: ':memory:', seedDefaults: false });
  t.after(close);

  const prov = store.createProvider({
    name: 'Batch Prov', slug: 'batch-prov', category: 'cloud-api', preset: 'custom',
    baseUrl: `${mock.url}/v1`, defaultModel: 'm1', discoveredModels: ['m1'],
  });
  const acc = store.createAccount({ providerId: prov.id, label: 'Batch Acct', apiKey: 'sk-batch' });
  const vapi = store.createVirtualApi({
    name: 'Budget 1k', slug: 'budget-1k',
    targets: [{ accountId: acc.id, weight: 1, order: 0 }],
    limits: { tpd: 1000 },
    fallbackToLocal: false,
  });

  const batched = await app.inject({
    method: 'POST', url: '/v1/completions',
    headers: { authorization: `Bearer ${vapi.apiKey}` },
    payload: { model: 'm1', prompt: ['hello', 'world'], max_tokens: 900 },
  });
  assert.equal(batched.statusCode, 429);

  const bestOf = await app.inject({
    method: 'POST', url: '/v1/completions',
    headers: { authorization: `Bearer ${vapi.apiKey}` },
    payload: { model: 'm1', prompt: 'hello', best_of: 2, max_tokens: 900 },
  });
  assert.equal(bestOf.statusCode, 429);
  assert.equal(mock.hits.length, 0);

  // Unknown model on synced catalog produces actionable catalog-sync error
  const unknownModel = await app.inject({
    method: 'POST', url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${vapi.apiKey}` },
    payload: { model: 'brand-new-model-v9', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(unknownModel.statusCode, 503);
  assert.match(unknownModel.payload, /synced provider catalog/i);

  // 2. Empty nested quota window {"rolling":{}} must NOT clear prior exhaustion
  let usagePayload = JSON.stringify({
    usage: { rolling: { status: 'rate-limited', percent: 100, resetsAt: new Date(Date.now() + 3600_000).toISOString() } },
  });
  const usageServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(usagePayload);
  });
  await new Promise<void>(resolve => usageServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => usageServer.close(() => resolve())));
  const uPort = (usageServer.address() as { port: number }).port;

  const ocProv = store.createProvider({
    name: 'OC Empty Nested', slug: 'oc-empty-nested', category: 'cloud-api', preset: 'opencode-go',
    baseUrl: `http://127.0.0.1:${uPort}/zen/go/v1`, defaultModel: '',
  });
  const ocAcc = store.createAccount({ providerId: ocProv.id, label: 'OC Acct', apiKey: 'sk-oc' });
  const firstQuota = await quota.refreshAccount(ocAcc.id);
  assert.equal(firstQuota?.exhausted, true);
  assert.equal(firstQuota?.maxPercent, 100);
  const firstFetchedAt = firstQuota?.fetchedAt;

  usagePayload = JSON.stringify({ rolling: {} });
  const afterMalformed = await quota.refreshAccount(ocAcc.id);
  assert.equal(afterMalformed?.exhausted, true);
  assert.equal(afterMalformed?.maxPercent, 100);
  assert.equal(afterMalformed?.fetchedAt, firstFetchedAt);
  assert.ok(afterMalformed?.error);

  // 3. SSH tunnel rejects empty password on POST and switching password -> key without key on PUT
  const badPw = await app.inject({
    method: 'POST', url: '/api/ssh-tunnels',
    payload: { name: 'Empty PW', host: '203.0.113.50', username: 'relay', authMethod: 'password', password: '' },
  });
  assert.equal(badPw.statusCode, 400);

  const okPw = await app.inject({
    method: 'POST', url: '/api/ssh-tunnels',
    payload: { name: 'Valid PW', host: '203.0.113.51', username: 'relay', authMethod: 'password', password: 'secret', autoConnect: false },
  });
  assert.equal(okPw.statusCode, 201);
  const switchToKey = await app.inject({
    method: 'PUT', url: `/api/ssh-tunnels/${okPw.json().id}`,
    payload: { authMethod: 'key' },
  });
  assert.equal(switchToKey.statusCode, 400);

  // 4. Legacy Mistral paid-tier ZDR note is migrated to zeroDataRetention: false
  const migDir = mkdtempSync(join(tmpdir(), 'deeproute-mistral-zdr-'));
  t.after(() => rmSync(migDir, { recursive: true, force: true }));
  const migDbPath = join(migDir, 'router.db');
  const legacyCtx = await createRouterApp({ dbPath: migDbPath, seedDefaults: false });
  const mistralProv = legacyCtx.store.createProvider({
    name: 'Mistral Legacy', slug: 'mistral-legacy', category: 'cloud-api', preset: 'mistral',
    baseUrl: 'https://api.mistral.ai/v1', defaultModel: '',
    dataPolicy: {
      storesData: false,
      trainsOnData: false,
      zeroDataRetention: true,
      notes: 'Requires activated ZDR for stateless API requests and training opt-out.',
    },
  });
  // Simulate pre-v2 DB by removing only the mistral migration marker
  (legacyCtx.store as unknown as { db: { prepare: (s: string) => { run: (v: string) => void } } }).db
    .prepare('DELETE FROM migrations WHERE name = ?')
    .run('conservative-zdr-defaults-mistral');
  await legacyCtx.close();

  const upgradedCtx = await createRouterApp({ dbPath: migDbPath, seedDefaults: false });
  t.after(upgradedCtx.close);
  assert.equal(upgradedCtx.store.getProvider(mistralProv.id)?.dataPolicy.zeroDataRetention, false);
});
