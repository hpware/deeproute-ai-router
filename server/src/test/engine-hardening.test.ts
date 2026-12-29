import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { it, type TestContext } from 'node:test';
import { DEFAULT_RATE_LIMITS } from '@deeproute/shared';
import { createRouterApp } from '../app.js';
import { DEFAULT_GLOBAL_SAFETY_CONFIG } from '../db/database.js';
import { SafetyLimiter } from '../engine/limiter.js';
import { discoverLocalModels, probeModelsAtUrl } from '../engine/local.js';

type Handler = (res: http.ServerResponse, req: http.IncomingMessage) => void | Promise<void>;

async function fixture(t: TestContext, backup = false) {
  const ctx = await createRouterApp({ dbPath: ':memory:', seedDefaults: false, telemetryFlushMs: 0 });
  const { store, app } = ctx;
  const hits: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  let handle: Handler = res => { res.end('{"usage":{"total_tokens":1}}'); };
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'POST') {
        hits.push(req.headers.authorization ?? '');
        bodies.push(JSON.parse(body) as Record<string, unknown>);
      }
      void handle(res, req);
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(async () => {
    upstream.closeAllConnections();
    upstream.close();
    await ctx.close();
  });
  const address = upstream.address();
  assert(address && typeof address === 'object');
  const baseUrl = 'http://127.0.0.1:' + address.port + '/v1';
  const create = (name: string) => store.createProvider({
    name, slug: name, preset: 'custom', category: 'cloud-api', defaultModel: 'chat', baseUrl,
  });
  const provider = create('primary');
  const other = create('backup');
  const first = store.createAccount({ providerId: provider.id, label: 'first', apiKey: 'one' });
  const second = store.createAccount({ providerId: other.id, label: 'second', apiKey: 'two' });
  const route = store.createVirtualApi({
    name: 'API', slug: 'api', strategy: 'fill-first', requireAuth: false, fallbackToLocal: false,
    targets: (backup ? [first, second] : [first]).map(({ id }, order) => ({ accountId: id, weight: 1, order })),
  });
  const post = (payload: Record<string, unknown> = {}, endpoint = 'chat/completions') => app.inject({
    method: 'POST', url: '/v1/' + endpoint, headers: { 'x-session-id': 'session' },
    payload: { model: 'chat', ...payload },
  });
  return { ...ctx, baseUrl, provider, other, first, second, route, post, hits, bodies,
    respond: (handler: Handler) => { handle = handler; } };
}

it('treats a successful empty catalog as synced and checks the final free-tier model including overrides', async t => {
  const { store, provider, first, route, post, respond, hits, router } = await fixture(t);
  respond(res => { res.end('{"data":[{"id":"vendor/paid"}]}'); });
  for (const preset of ['openrouter', 'numes', 'vultr'] as const) {
    const updated = store.updateProvider(provider.id, {
      preset, category: 'deepseek-free', defaultModel: '', modelMap: { alias: 'vendor/paid' },
    })!;
    const result = await discoverLocalModels(store, updated);
    assert.equal(result.reachable, true);
    assert.deepEqual(result.models, []);
    for (const model of ['vendor/paid', 'vendor/unknown:free', 'alias']) {
      assert.equal((await post({ model })).statusCode, 503);
    }
    assert.deepEqual(router.availableModels(route), []);
    store.updateAccount(first.id, { modelOverride: 'vendor/paid' });
    assert.equal((await post({ model: 'vendor/foo:free' })).statusCode, 503);
    store.updateAccount(first.id, { modelOverride: null });
    const targets = [{ ...route.targets[0], modelOverride: 'vendor/paid' }];
    assert.deepEqual(router.selectCandidates({ ...route, targets }, 'vendor/foo:free'), []);
  }
  assert.equal(hits.length, 0);
  store.updateProvider(provider.id, { preset: 'openrouter', modelMap: { alias: 'openrouter/free' } });
  assert.equal(router.selectCandidates(route, 'alias')[0].upstreamModel, 'openrouter/free');
});

it('rejects truncated discovery responses and applies one wall-clock deadline across fallback URLs', async t => {
  const { baseUrl, provider, respond, store } = await fixture(t);
  store.updateProvider(provider.id, { discoveredModels: ['kept'] });
  respond(res => {
    res.writeHead(200, { 'content-length': '200' });
    res.write('{"data":');
    setImmediate(() => res.destroy());
  });
  const result = await discoverLocalModels(store, store.getProvider(provider.id)!);
  assert.equal(result.reachable, false);
  assert.match(result.error ?? '', /abort|close|reset|hang up/i);
  assert.deepEqual(store.getProvider(provider.id)?.discoveredModels, ['kept']);
  respond(res => {
    res.write('[');
    const timer = setInterval(() => res.write(' '), 10);
    res.once('close', () => clearInterval(timer));
  });
  const slow = await probeModelsAtUrl({ baseUrl, timeoutMs: 100 });
  assert.equal(slow.reachable, false);
  assert.match(slow.error ?? '', /timed out/i);
  assert.ok(slow.latencyMs < 1000);
});

it('discards discoveries superseded by a newer refresh, a URL change or a provider type change', async t => {
  const { store, provider, respond, baseUrl } = await fixture(t);
  for (const change of ['refresh', 'url', 'preset']) {
    const current = store.updateProvider(provider.id, {
      baseUrl, preset: 'custom', discoveredModels: ['original'],
    })!;
    const waiting = new Promise<http.ServerResponse>(resolve => respond(res => resolve(res)));
    const stale = discoverLocalModels(store, current);
    const delayed = await waiting;
    if (change === 'refresh') {
      respond(res => { res.end('{"data":["new"]}'); });
      assert.equal((await discoverLocalModels(store, current)).reachable, true);
    } else {
      store.updateProvider(provider.id, change === 'url' ? { baseUrl: baseUrl + '/different' } : { preset: 'numes' });
    }
    delayed.end('{"data":["stale"]}');
    assert.match((await stale).error ?? '', /superseded/i);
    assert.deepEqual(store.getProvider(provider.id)?.discoveredModels, [change === 'refresh' ? 'new' : 'original']);
  }
});

it('retains live quota exhaustion when a malformed window appears beside a valid one', async t => {
  const { store, provider, first, respond, quota, post } = await fixture(t);
  store.updateProvider(provider.id, { preset: 'opencode-go' });
  const resetsAt = new Date(Date.now() + 60_000).toISOString();
  respond(res => { res.end(JSON.stringify({ rolling: { percent: 100, resetsAt } })); });
  const prior = await quota.refreshAccount(first.id);
  assert.ok(prior?.exhausted);
  respond(res => { res.end('{"rolling":{},"weekly":{"percent":12}}'); });
  const next = await quota.refreshAccount(first.id);
  assert.match(next?.error ?? '', /invalid/i);
  assert.deepEqual(next?.rolling, prior.rolling);
  assert.equal(next?.fetchedAt, prior.fetchedAt);
  assert.match((await post()).payload, /quota_exhausted/);
  respond(res => { res.end('{"rolling":null,"weekly":{"percent":12}}'); });
  assert.equal((await quota.refreshAccount(first.id))?.exhausted, false);
});

it('reserves exact large completion dimensions and recognizes tokenized single and batched prompts', async t => {
  const { store, route, post, hits, bodies } = await fixture(t);
  store.updateVirtualApi(route.id, { limits: { tpd: 1289 } });
  const completion = (fields: Record<string, unknown>) =>
    post({ prompt: 'a', max_tokens: 10, ...fields }, 'completions');
  for (const dims of [{ n: 129 }, { best_of: 129 }, { prompt: Array(160).fill('x') },
    { prompt: Array(160).fill([1, 2]) }]) {
    assert.equal((await completion(dims)).statusCode, 429);
  }
  assert.equal((await completion({ n: -2 })).statusCode, 400);
  assert.equal((await completion({ best_of: Number.MAX_SAFE_INTEGER })).statusCode, 400);
  assert.equal(hits.length, 0);
  assert.equal((await completion({ prompt: Array(289).fill(12345), max_tokens: 1000 })).statusCode, 200);
  assert.equal((await completion({ prompt: [[1], [2]], max_tokens: 650 })).statusCode, 429);
  store.updateVirtualApi(route.id, { limits: { tpd: 3000 } });
  assert.equal((await completion({ n: 140, best_of: 150 })).statusCode, 200);
  assert.equal(bodies[1].n, 140);
  assert.equal(bodies[1].best_of, 150);
});

it('admits prompts using instructions, system blocks, tool definitions and structured input', async t => {
  const { store, route, hits, post } = await fixture(t);
  store.updateVirtualApi(route.id, { limits: { tpm: 100 } });
  const text = 'a'.repeat(500);
  for (const fields of [
    { system: text }, { system: [{ type: 'text', text }] }, { tools: [{ description: text }] },
    { functions: [{ parameters: { description: text } }] },
    { messages: [{ content: [{ type: 'tool_use', input: { text } }] }] },
    { messages: [{ content: [{ type: 'tool_result', content: text }] }] },
  ]) {
    assert.equal((await post({ max_tokens: 1, messages: [], ...fields }, 'messages')).statusCode, 429);
  }
  for (const fields of [{ instructions: text }, { input: [{ content: [{ type: 'input_text', text }] }] }]) {
    assert.equal((await post({ ...fields, max_output_tokens: 1 }, 'responses')).statusCode, 429);
  }
  assert.equal(hits.length, 0);
});

it('keeps RPD fixed off peak and admits only a single in-flight half-open probe', () => {
  const limiter = new SafetyLimiter();
  const config = { ...DEFAULT_GLOBAL_SAFETY_CONFIG, circuitBreakerCooldownMs: 0, circuitBreakerThreshold: 1 };
  const limits = { ...DEFAULT_RATE_LIMITS, rpd: 1, rpm: 1, tpm: 1, tpd: 1 };
  const offPeak = { enabled: true, mode: 'off-peak-only' as const, startUtc: '00:00', endUtc: '00:00', offPeakLimitMultiplier: 2 };
  limiter.recordFailure('a', config, { errorMessage: 'fail' });
  const check = () => limiter.checkAccount('a', DEFAULT_RATE_LIMITS, config);
  assert.equal(check().allowed, true);
  const release = limiter.acquireRequest('v', 'a', 'p');
  assert.equal(check().reason, 'circuit_probe_in_flight');
  assert.equal(check().allowed, false);
  release();
  assert.equal(check().allowed, true);
  limiter.recordSuccess('v', 'a', 1, 1, 'p');
  assert.equal(limiter.getAccountRuntime('a').circuitState, 'closed');
  assert.equal(limiter.checkProvider('p', limits, offPeak).reason, 'provider_rpd_locked');
  assert.equal(limiter.checkProvider('p', { ...limits, rpd: 0 }, offPeak).allowed, true);
});

const locked = { enabled: true, mode: 'off-peak-only' as const, startUtc: '25:00', endUtc: '26:00' };
const expired = new Date(0).toISOString();

for (const change of ['kill switch', 'route', 'target', 'group', 'provider', 'account', 'token',
  'privacy mode', 'privacy policy', 'off peak', 'cooldown', 'quota', 'catalog', 'egress', 'local provider']) {
  it('rechecks ' + change + ' during failover without advancing logical counters', async t => {
    const { router, limiter, quota, store, first, second, route, other, respond, hits, post } = await fixture(t, true);
    const group = store.createSubscriptionGroup({
      name: 'Group', slug: 'group', family: 'mixed', strategy: 'fill-first', accountIds: [first.id, second.id],
    });
    if (change === 'group') store.updateVirtualApi(route.id, { targets: [], groupIds: [group.id] });
    if (change === 'privacy mode') store.updateProvider(other.id, { dataPolicy: { trainsOnData: true } });
    if (change === 'privacy policy') store.updateVirtualApi(route.id, { privacyMode: 'no-training' });
    if (change === 'quota') store.updateProvider(other.id, { preset: 'opencode-go' });
    if (change === 'local provider') store.updateProvider(other.id, { isLocal: true });
    const exit = store.createEgressProfile({ name: 'Exit', kind: 'bind-ip', bindIp: '127.0.0.1' });
    if (change === 'egress') store.updateAccount(second.id, { egressProfileId: exit.id });
    respond(async (res, req) => {
      if (req.method === 'GET') { res.end('{"rolling":{"percent":100}}'); return; }
      if (req.headers.authorization !== 'Bearer one') { res.end('{}'); return; }
      switch (change) {
        case 'kill switch': store.updateGlobalConfig({ globalKillSwitch: true }); break;
        case 'route': store.updateVirtualApi(route.id, { enabled: false }); break;
        case 'target': store.updateVirtualApi(route.id, { targets: [] }); break;
        case 'group': store.updateSubscriptionGroup(group.id, { enabled: false }); break;
        case 'local provider':
        case 'provider': store.updateProvider(other.id, { enabled: false }); break;
        case 'account': store.updateAccount(second.id, { enabled: false }); break;
        case 'token': store.updateAccount(second.id, { tokenExpiresAt: expired }); break;
        case 'privacy mode': store.updateVirtualApi(route.id, { privacyMode: 'no-training' }); break;
        case 'privacy policy': store.updateProvider(other.id, { dataPolicy: { trainsOnData: true } }); break;
        case 'off peak': store.updateProvider(other.id, { offPeak: locked }); break;
        case 'cooldown': limiter.recordFailure(second.id, store.getGlobalConfig(), { statusCode: 429, errorMessage: 'slow' }); break;
        case 'quota': await quota.refreshAccount(second.id); break;
        case 'catalog': store.updateProvider(other.id, { discoveredModels: ['different'] }); break;
        case 'egress': store.updateEgressProfile(exit.id, { enabled: false }); break;
      }
      res.writeHead(503).end('unavailable');
    });
    const result = await post();
    assert.equal(result.statusCode, 503, result.payload);
    assert.deepEqual(hits, ['Bearer one']);
    assert.equal(limiter.getAccountRuntime(second.id).rpmUsed, 0);
    assert.equal(limiter.getGlobalRuntime().rpmUsed, 1);
    router.flushCounters();
    assert.equal(store.getVirtualApi(route.id)?.requestCounter, 1);
  });
}

it('uses refreshed credentials, model overrides and token limits on an eligible retry', async t => {
  const { respond, hits, bodies, store, route, second, post, router } = await fixture(t, true);
  respond(res => {
    if (hits.length === 1) {
      store.updateAccount(second.id, { apiKey: 'new', modelOverride: 'replacement' });
      store.updateVirtualApi(route.id, { limits: { maxTokensPerRequest: 10 } });
      res.writeHead(503).end();
    } else res.end('{}');
  });
  assert.equal((await post({ max_tokens: 100 })).statusCode, 200);
  assert.deepEqual(hits, ['Bearer one', 'Bearer new']);
  assert.equal(bodies[1].model, 'replacement');
  assert.equal(bodies[1].max_tokens, 10);
  router.flushCounters();
  assert.equal(store.getVirtualApi(route.id)?.requestCounter, 1);
});

it('reports only relevant rejection reasons and logs refused calls once without an upstream', async t => {
  const { store, limiter, route, provider, first, other, post, hits, telemetry } = await fixture(t);
  store.updateProvider(other.id, { discoveredModels: ['unrelated'] });
  store.updateProvider(provider.id, { discoveredModels: ['chat'] });
  let refused = 0;
  const check = async (code: string, status = 503, model = 'chat') => {
    const result = await post({ model, stream: true });
    assert.equal(result.statusCode, status);
    assert.match(result.payload, new RegExp(code));
    if (code !== 'model_not_in_catalog') assert.doesNotMatch(result.payload, /synced provider catalog/i);
    refused++;
  };
  await check('model_not_in_catalog', 503, 'absent');
  store.updateAccount(first.id, { tokenExpiresAt: expired });
  await check('expired_token');
  store.updateAccount(first.id, { tokenExpiresAt: null, enabled: false });
  await check('paused_account');
  store.updateAccount(first.id, { enabled: true });
  store.updateProvider(provider.id, { enabled: false });
  await check('disabled_provider');
  store.updateProvider(provider.id, { enabled: true, offPeak: locked });
  await check('off_peak_locked');
  store.updateProvider(provider.id, { offPeak: { enabled: false }, dataPolicy: { trainsOnData: true } });
  store.updateVirtualApi(route.id, { privacyMode: 'no-training' });
  await check('privacy_mismatch');
  store.updateVirtualApi(route.id, { privacyMode: 'any' });
  const exit = store.createEgressProfile({ name: 'paused', kind: 'bind-ip', bindIp: '127.0.0.1', enabled: false });
  store.updateAccount(first.id, { egressProfileId: exit.id });
  await check('egress_unavailable');
  store.updateAccount(first.id, { egressProfileId: null });
  limiter.recordFailure(first.id, store.getGlobalConfig(), { statusCode: 429, errorMessage: 'slow' });
  await check('cooldown');
  const group = store.createSubscriptionGroup({
    name: 'paused', slug: 'paused', family: 'mixed', enabled: false, accountIds: [first.id],
  });
  store.updateVirtualApi(route.id, { targets: [], groupIds: [group.id] });
  await check('paused_group');
  store.deleteSubscriptionGroup(group.id);
  await check('deleted_target');
  store.updateGlobalConfig({ globalKillSwitch: true });
  await check('global_kill_switch_enabled');
  store.updateGlobalConfig({ globalKillSwitch: false });
  store.updateVirtualApi(route.id, { limits: { rpm: 1 } });
  limiter.acquireRequest(route.id, first.id)();
  await check('route_rpm_exceeded', 429);
  telemetry.flush();
  const logs = store.listRequestLogs();
  assert.equal(logs.length, refused);
  assert.equal(store.getAllTimeStats().totalRequests, refused);
  assert.ok(logs.every(log => !log.accountId && !log.providerId && log.stream && log.errorMessage));
  assert.equal(hits.length, 0);
});

const done = 'data: [DONE]\n\n';
const delta = 'data: {"choices":[{"delta":{"content":"word"}}]}\n\n';

for (const [name, content] of Object.entries({
  'error event': 'event: error\ndata: {"message":"oops"}\n\n',
  'Anthropic error': 'data: {"type":"error"}\n\n',
  'failed Response': 'data: {"type":"response.failed"}\n\n',
  'JSON error': 'data: {"error":{"message":"oops"}}\n\n',
  'empty stream': '',
  'comments only': ': waiting\n\n\n',
  'oversized SSE line': 'data: ' + 'x'.repeat(1024 * 1024),
})) {
  it('fails over before committing HTTP 200 SSE with ' + name, async t => {
    const { respond, limiter, first, hits, post, telemetry, store } = await fixture(t, true);
    respond(res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (hits.length === 1) {
        res.write(content.slice(0, 8));
        setImmediate(() => res.end(content.slice(8)));
      } else res.end(done);
    });
    const result = await post({ stream: true });
    assert.equal(result.payload, done);
    assert.equal(result.headers['x-deeproute-attempts'], '2');
    assert.equal(limiter.getAccountRuntime(first.id).consecutiveFailures, 1);
    assert.equal(limiter.getGlobalRuntime().activeConcurrency, 0);
    telemetry.flush();
    assert.equal(store.listRequestLogs().length, 1);
    assert.equal(store.listRequestLogs()[0].attempts, 2);
  });
}

it('keeps TTFT running through SSE comments and preserves a successful prelude', async t => {
  const { respond, first, provider, store, post, limiter, hits } = await fixture(t, true);
  store.updateProvider(provider.id, { limits: { ttftTimeoutMs: 75, timeoutMs: 1000 } });
  respond(res => {
    res.write(': keep-alive\n\n');
    if (hits.length === 2) res.end(delta + done);
  });
  const result = await post({ stream: true });
  assert.equal(result.payload, ': keep-alive\n\n' + delta + done);
  assert.match(limiter.getAccountRuntime(first.id).lastError ?? '', /TTFT/);
});

for (const failure of ['error', 'early EOF', 'abort']) {
  it('signals ' + failure + ' after commit, records failure and never binds affinity or retries', async t => {
    const { respond, store, route, first, second, router, app, hits, limiter, telemetry } = await fixture(t, true);
    const group = store.createSubscriptionGroup({
      name: 'Sticky', slug: 'sticky', family: 'mixed', strategy: 'fill-first',
      accountIds: [first.id, second.id], sessionAffinity: true,
    });
    store.updateVirtualApi(route.id, { targets: [], groupIds: [group.id] });
    const bind = t.mock.method(router, 'bindSession');
    let finish!: () => void;
    respond(res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(delta);
      finish = () => {
        if (failure === 'abort') res.destroy();
        else res.end(failure === 'error' ? 'event: error\ndata: {"error":true}\n\n' : '');
      };
    });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    const response = await fetch(url + '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': 'sticky' },
      body: JSON.stringify({ model: 'chat', stream: true }), signal: AbortSignal.timeout(3000),
    });
    finish();
    const text = await response.text();
    assert.ok(text.startsWith(delta));
    assert.match(text, /event: error\n.*upstream_error/);
    assert.doesNotMatch(text, /\[DONE\]/);
    assert.equal(hits.length, 1);
    assert.equal(bind.mock.callCount(), 0);
    assert.equal(limiter.getAccountRuntime(first.id).consecutiveFailures, 1);
    telemetry.flush();
    assert.deepEqual(store.listRequestLogs().map(log => log.statusCode), [502]);
  });
}

it('cancels an outstanding JSON upstream and refunds all reservations on client disconnect', async t => {
  const { app, respond, first, limiter, telemetry, store, hits } = await fixture(t, true);
  const pending = new Promise<http.ServerResponse>(resolve => respond(res => {
    res.write('{"choices":[');
    resolve(res);
  }));
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = http.request(url + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
  });
  client.on('error', () => {});
  client.end(JSON.stringify({ model: 'chat', max_tokens: 1000 }));
  const res = await pending;
  assert.ok(limiter.getGlobalRuntime().tpmUsed >= 1000);
  const closed = once(res, 'close', { signal: AbortSignal.timeout(2000) });
  client.destroy();
  await closed;
  assert.equal(hits.length, 1);
  assert.equal(limiter.getGlobalRuntime().activeConcurrency, 0);
  assert.equal(limiter.getGlobalRuntime().tpmUsed, 0);
  assert.equal(limiter.getAccountRuntime(first.id).consecutiveFailures, 0);
  telemetry.flush();
  const logs = store.listRequestLogs();
  assert.deepEqual(logs.map(log => log.statusCode), [499]);
  assert.equal(logs[0].stream, false);
});

it('bounds JSON buffering and releases the reservation before failover', async t => {
  const { respond, post, hits, limiter, first } = await fixture(t, true);
  respond(res => {
    if (hits.length === 1) res.end(Buffer.alloc(16 * 1024 * 1024 + 1, 32));
    else res.end('{"usage":{"total_tokens":2}}');
  });
  const result = await post();
  assert.equal(result.headers['x-deeproute-attempts'], '2');
  assert.equal(limiter.getGlobalRuntime().activeConcurrency, 0);
  assert.equal(limiter.getGlobalRuntime().tpdUsed, 2);
  assert.match(limiter.getAccountRuntime(first.id).lastError ?? '', /too large/);
});

it('accounts for Anthropic cache tokens and Responses output with and without streaming', async t => {
  const { respond, post, telemetry, store, limiter } = await fixture(t);
  const input = { input_tokens: 12, cache_creation_input_tokens: 50, cache_read_input_tokens: 150 };
  for (const stream of [false, true]) {
    respond(res => {
      if (stream) {
        res.end('event: message_start\ndata: ' + JSON.stringify({ message: { usage: input } }) + '\n\n' +
          'data: {"type":"message_delta","usage":{"output_tokens":7}}\n\ndata: {"type":"message_stop"}\n\n');
      } else res.end(JSON.stringify({ usage: { ...input, output_tokens: 7 } }));
    });
    assert.equal((await post({ stream }, 'messages')).statusCode, 200);
    telemetry.flush();
    const anthropic = store.listRequestLogs()[0];
    assert.equal(anthropic.promptTokens, 212);
    assert.equal(anthropic.completionTokens, 7);
    assert.equal(anthropic.totalTokens, 219);
    respond(res => {
      if (stream) {
        res.end('data: {"type":"response.output_text.delta","delta":"abcdefgh"}\n\n' +
          'data: {"type":"response.output_text.delta","delta":"ijkl"}\n\ndata: {"type":"response.completed"}\n\n');
      } else res.end('{"output":[{"content":[{"text":"abcdefgh"},{"text":"ijkl"}]}]}');
    });
    assert.equal((await post({ stream, input: 'test' }, 'responses')).statusCode, 200);
    telemetry.flush();
    const response = store.listRequestLogs()[0];
    assert.equal(response.promptTokens, 1);
    assert.equal(response.completionTokens, 3);
    assert.equal(response.totalTokens, 4);
  }
  assert.equal(limiter.getGlobalRuntime().tpdUsed, 446);
});

it('records a terminal pre-commit SSE failure against the attempted account exactly once', async t => {
  const { first, provider, post, respond, telemetry, store, limiter } = await fixture(t);
  respond(res => { res.end('data: {"type":"response.failed"}\n\n'); });
  const result = await post({ stream: true }, 'responses');
  assert.equal(result.statusCode, 502);
  telemetry.flush();
  const logs = store.listRequestLogs();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].statusCode, 502);
  assert.equal(logs[0].providerId, provider.id);
  assert.equal(logs[0].accountId, first.id);
  assert.match(logs[0].errorMessage ?? '', /response.failed/);
  assert.equal(limiter.getAccountRuntime(first.id).consecutiveFailures, 1);
  assert.equal(limiter.getGlobalRuntime().activeConcurrency, 0);
});
