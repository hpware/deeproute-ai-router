import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import { DEFAULT_RATE_LIMITS } from '@deeproute/shared';
import { createRouterApp } from '../app.js';
import { isOffPeakActive, SafetyLimiter } from '../engine/limiter.js';

it('refreshes routes on writes, foreign commits and rollbacks without caching policy decisions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'deeproute-'));
  const dbPath = join(dir, 'test.sqlite');
  const ctx = await createRouterApp({ dbPath, seedDefaults: false });
  const { store, router } = ctx;
  const writer = new DatabaseSync(dbPath);
  t.after(async () => {
    writer.close();
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const route = store.createVirtualApi({ name: 'Test', slug: 'test' });
  const select = (model = 'chat') => router.selectCandidates(route, model);
  assert.equal(select().length, 0);
  const provider = store.createProvider({
    name: 'Mock', slug: 'mock', category: 'cloud-api', preset: 'custom',
    baseUrl: 'http://127.0.0.1', defaultModel: 'chat', dataPolicy: { trainsOnData: false },
  });
  const pin = store.createEgressProfile({ name: 'Test', kind: 'bind-ip', bindIp: '127.0.0.1' });
  const account = store.createAccount({ providerId: provider.id, label: 'Mock', egressProfileId: pin.id });
  assert.equal(select('chat-private')[0]?.egressProfile?.id, pin.id);
  const reads = t.mock.method(store, 'listAccounts');
  assert.equal(select()[0]?.account.id, account.id);
  assert.equal(reads.mock.callCount(), 0);
  store.updateProvider(provider.id, { dataPolicy: { trainsOnData: true } });
  assert.equal(select('chat-no-train').length, 0);
  assert.equal(select('chat-train').length, 1);
  store.updateAccount(account.id, { apiKey: 'rotated' });
  assert.equal(select()[0]?.account.apiKey, 'rotated');
  store.updateEgressProfile(pin.id, { enabled: false });
  assert.equal(select().length, 0);
  writer.prepare('UPDATE egress_profiles SET enabled = 1 WHERE id = ?').run(pin.id);
  assert.equal(select().length, 1);
  store.db.exec('BEGIN');
  store.deleteProvider(provider.id);
  assert.equal(select().length, 0);
  store.db.exec('ROLLBACK');
  assert.equal(select().length, 1);
  store.deleteProvider(provider.id);
  assert.equal(select().length, 0);
});

it('enforces the 30th/31st request boundary, 200k token cap and UTC rollover', () => {
  const limiter = new SafetyLimiter();
  const limits = { ...DEFAULT_RATE_LIMITS, rpm: 30, tpd: 200_000 };
  for (let i = 0; i < 30; i++) {
    assert.equal(limiter.checkProvider('p', limits).allowed, true);
    limiter.acquireRequest('v', 'a', 'p')();
  }
  assert.equal(limiter.checkProvider('p', limits).reason, 'provider_rpm_locked');
  limiter.recordSuccess('v', 'a', 200_000, 10, 'p');
  const daily = { ...limits, rpm: 0 };
  assert.equal(limiter.checkProvider('p', daily).reason, 'provider_tpd_locked');
  const tomorrow = (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000;
  assert.equal(limiter.checkProvider('p', daily, undefined, tomorrow).allowed, true);
  const window = { enabled: true, startUtc: '16:30', endUtc: '00:30',
    mode: 'off-peak-only' as const, offPeakLimitMultiplier: 2 };
  assert(isOffPeakActive(window, Date.parse('2026-12-25T16:30Z')));
  assert(!isOffPeakActive(window, Date.parse('2026-12-26T00:30Z')));
});

it('counts split UTF-8 SSE deltas and enforces normalized body size in bytes', async t => {
  const ctx = await createRouterApp({ dbPath: ':memory:', seedDefaults: false });
  const sse = Buffer.from('data: {"choices":[{"delta":{"content":"中文測試"}}]}\r\n\r\ndata: [DONE]\n\n');
  const mock = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const split = sse.indexOf('中') + 1;
    res.write(sse.subarray(0, split));
    setImmediate(() => res.end(sse.subarray(split)));
  });
  t.after(async () => { await ctx.close(); mock.close(); });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const addr = mock.address();
  assert(addr && typeof addr === 'object');
  const provider = ctx.store.createProvider({
    name: 'Mock', slug: 'mock', category: 'cloud-api', preset: 'custom',
    baseUrl: `http://127.0.0.1:${addr.port}`, defaultModel: 'chat',
  });
  ctx.store.createAccount({ providerId: provider.id, label: 'Mock' });
  ctx.store.createVirtualApi({ name: 'Test', slug: 'test', requireAuth: false });
  const payload = { model: 'chat', stream: true, stream_options: { include_usage: true }, prompt: '你好' };
  const size = Buffer.byteLength(JSON.stringify(payload));
  const send = () => ctx.app.inject({ method: 'POST', url: '/v1/chat/completions', payload });
  ctx.store.updateGlobalConfig({ maxRequestBodyBytes: size - 1 });
  assert.equal((await send()).statusCode, 413);
  ctx.store.updateGlobalConfig({ maxRequestBodyBytes: size });
  assert.deepEqual((await send()).rawPayload, sse);
  ctx.telemetry.flush();
  assert.equal(ctx.store.getAllTimeStats().totalCompletionTokens, 1);
});

it('keeps the newest log rows across gaps and never prunes all-time totals', async t => {
  const ctx = await createRouterApp({ dbPath: ':memory:', seedDefaults: false, telemetryFlushMs: 0 });
  t.after(() => ctx.close());
  const { store, telemetry } = ctx;
  store.updateGlobalConfig({ logRetentionRows: 1000 });
  store.db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1010)
    INSERT INTO request_logs(id,request_id,timestamp,requested_model,status_code)
    SELECT i*2,i,'2026-12-26','chat',200 FROM n`);
  for (let i = 0; i < 20; i++) {
    telemetry.record({
      requestId: String(i), timestamp: new Date().toISOString(), virtualApiId: null,
      virtualApiSlug: null, providerId: null, providerName: null, accountId: null,
      accountLabel: null, egressProfileId: null, egressName: null, requestedModel: 'chat',
      upstreamModel: null, statusCode: 200, promptTokens: 1, completionTokens: 1, totalTokens: 2,
      latencyMs: 1, ttftMs: null, stream: false, attempts: 1, failoverReason: null,
      errorMessage: null, isLocal: false,
    });
    telemetry.flush();
  }
  const rows = store.db.prepare('SELECT COUNT(*) AS n, MIN(id) AS oldest FROM request_logs').get();
  assert.equal(rows?.n, 1000);
  assert.equal(rows?.oldest, 62);
  assert.equal(store.getAllTimeStats().totalTokens, 40);
});
