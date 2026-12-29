import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRouterApp, type RouterAppContext } from '../app.js';
import type { TelemetryEvent } from '../db/telemetry.js';
import { reservedAppPorts } from '../engine/ssh-tunnel.js';
import type { CommandRunner } from '../engine/vpn.js';

const repoFile = (name: string) => fileURLToPath(new URL(`../../../${name}`, import.meta.url));

async function setup(t: TestContext, options: Parameters<typeof createRouterApp>[0] = {}) {
  const ctx = await createRouterApp({ dbPath: ':memory:', seedDefaults: false, telemetryFlushMs: 0, ...options });
  t.after(ctx.close);
  return ctx;
}

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deeproute-hardening-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function call(
  ctx: RouterAppContext,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload?: object
) {
  const res = await ctx.app.inject({ method, url, ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.json() };
}

/** In-memory stand-in for wg-quick / ip, including the "already exists" failure of a real host. */
function fakeNetwork() {
  const calls: string[] = [];
  const links = new Set<string>();
  const rules: Array<{ from: string; table: string; priority: string }> = [];
  const run: CommandRunner = async (file, args) => {
    calls.push([file, ...args].join(' '));
    if (file === 'wg-quick') {
      const [action, conf] = args as [string, string];
      const iface = path.basename(conf, '.conf');
      if (action === 'down') {
        if (!links.delete(iface)) throw new Error('is not a WireGuard interface');
        return { stdout: '' };
      }
      if (links.has(iface)) throw new Error(`${iface} already exists`);
      links.add(iface);
      const up = /PostUp = ip rule add from (\S+)\/32 table (\d+) priority (\d+)/.exec(fs.readFileSync(conf, 'utf8'));
      if (up) rules.push({ from: up[1]!, table: up[2]!, priority: up[3]! });
      return { stdout: '' };
    }
    const command = args.slice(0, 2).join(' ');
    if (command === 'link show') {
      if (!links.has(args.at(-1)!)) throw new Error('does not exist');
    } else if (command === 'link delete') {
      links.delete(args.at(-1)!);
    } else if (command === 'rule del') {
      const i = rules.findIndex((r) => `${r.from}/32` === args[3] && r.table === args[5]);
      if (i < 0) throw new Error('No such file or directory');
      rules.splice(i, 1);
    } else if (command === 'rule show') {
      return { stdout: rules.map((r) => `${r.priority}:\tfrom ${r.from} lookup ${r.table}`).join('\n') };
    }
    return { stdout: '' };
  };
  return { run, calls, links, rules };
}

const wgConf = (address: string) =>
  [
    '[Interface]',
    'PrivateKey = test-private-key',
    `Address = ${address}`,
    'DNS = 10.2.0.1',
    '[Peer]',
    'PublicKey = test-public-key',
    'Endpoint = 198.51.100.10:51820',
    'AllowedIPs = 0.0.0.0/0',
  ].join('\n');

const createVpn = (ctx: RouterAppContext, name: string, address: string) =>
  call(ctx, 'POST', '/api/vpn-profiles', { name, protocol: 'wireguard', rawConfig: wgConf(address) });

async function freePort(): Promise<number> {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const sshBody = (extra: object = {}) => ({
  name: 'Exit',
  host: '203.0.113.7',
  username: 'relay',
  privateKey: 'test-key',
  autoConnect: false,
  ...extra,
});

it('requires the admin token however the /api path is encoded', async (t) => {
  const previous = process.env.DEEPROUTE_ADMIN_TOKEN;
  t.after(() => {
    if (previous === undefined) delete process.env.DEEPROUTE_ADMIN_TOKEN;
    else process.env.DEEPROUTE_ADMIN_TOKEN = previous;
  });
  process.env.DEEPROUTE_ADMIN_TOKEN = 'secret-token';
  const ctx = await setup(t);
  const base = await ctx.app.listen({ port: 0, host: '127.0.0.1' });

  for (const [method, url] of [
    ['GET', '/%61pi/virtual-apis'],
    ['PUT', '/%61pi/safety'],
    ['GET', '/a%70i/accounts'],
    ['GET', '/api/virtual-apis'],
    ['GET', '/%61pi/no-such-route'],
  ] as const) {
    const res = await fetch(`${base}${url}`, { method });
    assert.equal(res.status, 401, `${method} ${url}`);
  }
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  const ok = await fetch(`${base}/%61pi/virtual-apis`, { headers: { authorization: 'Bearer secret-token' } });
  assert.equal(ok.status, 200);
});

it('ranks WireGuard source rules above main, strips DNS, rejects duplicate tunnel IPs and deletes the conf', async (t) => {
  const dir = tempDir(t);
  const net_ = fakeNetwork();
  const ctx = await setup(t, { dbPath: path.join(dir, 'router.db'), vpnRunner: net_.run });

  const first = await createVpn(ctx, 'Proton A', '10.2.0.2/32, fd00::2/128');
  assert.equal(first.status, 201);
  const exported = (await call(ctx, 'GET', `/api/vpn-profiles/${first.body.id}/export`)).body.wgQuickConfig;
  assert.match(exported, /ip rule add from 10\.2\.0\.2\/32 table 51820 priority 10000\n/);
  assert.match(exported, /ip rule del from 10\.2\.0\.2\/32 table 51820 priority 10000 /);
  assert.doesNotMatch(exported, /DNS/);
  assert.doesNotMatch(ctx.store.getVpnProfileRecord(first.body.id)!.rawConfig, /DNS/);

  for (const address of ['10.2.0.2/32', '10.3.0.2/32,fd00:0:0:0::2/128']) {
    const clash = await createVpn(ctx, 'Proton B', address);
    assert.equal(clash.status, 409);
    assert.match(clash.body.error, /Tunnel IP conflict.*Proton A/);
  }
  assert.equal(ctx.store.listVpnProfiles().length, 1);
  assert.equal(ctx.store.listEgressProfiles().length, 1);

  // Duplicates saved by an older version must not be connectable either.
  const legacy = ctx.store.createVpnProfile({
    name: 'Legacy', protocol: 'wireguard', rawConfig: wgConf('10.2.0.2/32'), configPreview: '',
  });
  assert.equal((await call(ctx, 'POST', `/api/vpn-profiles/${legacy.id}/connect`)).status, 409);
  ctx.store.deleteVpnProfile(legacy.id);

  const connected = await call(ctx, 'POST', `/api/vpn-profiles/${first.body.id}/connect`);
  assert.equal(connected.body.status, 'connected');
  // Reconnecting a live interface tears it down first instead of failing with "already exists".
  assert.equal((await call(ctx, 'POST', `/api/vpn-profiles/${first.body.id}/connect`)).body.status, 'connected');
  assert.equal(net_.rules.length, 1);

  const conf = path.join(dir, 'vpn', 'wgdr0.conf');
  assert.ok(fs.existsSync(conf));
  assert.equal((await call(ctx, 'DELETE', `/api/vpn-profiles/${first.body.id}`)).status, 200);
  assert.ok(!fs.existsSync(conf));
  assert.equal(net_.links.size, 0);
  assert.equal(net_.rules.length, 0);
});

it('reconciles "connected" VPN profiles on startup', async (t) => {
  const dbPath = path.join(tempDir(t), 'router.db');
  const net_ = fakeNetwork();
  const boot = () => createRouterApp({ dbPath, seedDefaults: false, vpnRunner: net_.run });

  let ctx = await boot();
  const { id } = (await createVpn(ctx, 'VPN', '10.9.0.2/32')).body;
  ctx.store.updateVpnProfileStatus(id, 'connected', null);
  await ctx.close();

  const restart = async () => {
    net_.calls.length = 0;
    ctx = await boot();
    const status = ctx.store.getVpnProfileRecord(id)!.status;
    await ctx.close();
    return status;
  };
  const broughtUp = () => net_.calls.some((c) => c.startsWith('wg-quick up'));

  assert.equal(await restart(), 'connected'); // interface was gone
  assert.ok(broughtUp());
  assert.equal(await restart(), 'connected'); // healthy tunnel is left alone
  assert.ok(!broughtUp());

  net_.rules[0]!.priority = '51820'; // rule left by the old priority scheme
  assert.equal(await restart(), 'connected');
  assert.ok(broughtUp());
  assert.deepEqual(net_.rules.map((r) => r.priority), ['10000']);

  net_.links.clear();
  const broken: CommandRunner = async () => {
    throw new Error('spawn ENOENT');
  };
  ctx = await createRouterApp({ dbPath, seedDefaults: false, vpnRunner: broken });
  assert.equal(ctx.store.getVpnProfileRecord(id)!.status, 'error');
  await Promise.all([ctx.close(), ctx.close()]); // duplicate shutdown signals share one run
});

it('refuses busy or reserved SOCKS ports and validates SSH edits', async (t) => {
  const ctx = await setup(t);
  const reserved = [...reservedAppPorts()][0]!;
  assert.equal((await call(ctx, 'POST', '/api/ssh-tunnels', sshBody({ localPort: reserved }))).status, 400);
  const blank = { authMethod: 'password', password: '   ', privateKey: undefined };
  assert.equal((await call(ctx, 'POST', '/api/ssh-tunnels', sshBody(blank))).status, 400);

  const squatter = net.createServer((s) => s.destroy()).listen(0, '127.0.0.1');
  await once(squatter, 'listening');
  t.after(() => new Promise((resolve) => squatter.close(resolve)));
  const busy = (squatter.address() as net.AddressInfo).port;
  const created = (await call(ctx, 'POST', '/api/ssh-tunnels', sshBody({ localPort: busy, connectNow: true }))).body;
  assert.equal(created.status, 'error');
  assert.match(created.lastError, /already in use/);

  const url = `/api/ssh-tunnels/${created.id}`;
  assert.equal((await call(ctx, 'PUT', url, { localPort: reserved })).status, 400);
  assert.equal((await call(ctx, 'PUT', url, { password: '  ' })).status, 400);
  const moved = await call(ctx, 'PUT', url, { localPort: null, privateKey: '', name: 'Renamed' });
  assert.equal(moved.status, 200);
  assert.notEqual(moved.body.localPort, busy);
  assert.equal(ctx.store.getSshTunnelRecord(created.id)!.privateKey, 'test-key');
  const linked = ctx.store.getEgressProfile(created.egressProfileId)!;
  assert.equal(linked.name, 'SSH SOCKS5: Renamed');
  assert.equal(linked.proxyUrl, `socks5h://127.0.0.1:${moved.body.localPort}`);
});

it('only reports an SSH tunnel connected while the ssh process stays alive', async (t) => {
  const bin = tempDir(t);
  // Fake ssh: opens the -D port, then exits right after the first probe when the host says "die".
  fs.writeFileSync(
    path.join(bin, 'ssh'),
    `#!/usr/bin/env node
const net = require('node:net');
const port = Number(process.argv[process.argv.indexOf('-D') + 1].split(':')[1]);
const dies = process.argv.at(-1).endsWith('@die.test');
net.createServer((s) => { s.destroy(); if (dies) setTimeout(() => process.exit(1), 50); }).listen(port, '127.0.0.1');
`,
    { mode: 0o755 }
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  const ctx = await setup(t);

  for (const [host, status] of [['die.test', 'error'], ['live.test', 'connected']] as const) {
    const body = sshBody({ host, localPort: await freePort(), connectNow: true });
    assert.equal((await call(ctx, 'POST', '/api/ssh-tunnels', body)).body.status, status, host);
  }
});

it('rejects unknown CLIProxyAPI types and keeps teammates in one workspace separate', async (t) => {
  const ctx = await setup(t);
  const submit = (data: object, extra: object = {}, filename?: string) =>
    call(ctx, 'POST', '/api/subscription-groups/import-cliproxy', {
      items: [{ filename, content: JSON.stringify(data) }],
      ...extra,
    });

  for (const [type, filename] of [['gemini', 'gemini-me@openai.com.json'], ['qwen', undefined]] as const) {
    const res = await submit({ type, access_token: 'foreign' }, {}, filename);
    assert.equal(res.status, 400);
    assert.match(res.body.errors[0].error, new RegExp(`Unsupported provider type "${type}"`));
  }
  assert.equal(ctx.store.listAccounts().length, 0);
  assert.equal(ctx.store.listProviders().length, 0);

  const alice = { type: 'codex', account_id: 'team', email: 'alice@team.test', access_token: 'a1' };
  const a = (await submit(alice)).body.imported[0].accountId;
  const b = (await submit({ ...alice, email: 'bob@team.test', access_token: 'b1' })).body.imported[0].accountId;
  assert.notEqual(a, b);

  const egress = ctx.store.createEgressProfile({ name: 'Exit', kind: 'bind-ip', bindIp: '127.0.0.1' });
  const again = await submit(
    { ...alice, email: ' Alice@Team.test ', access_token: 'a2' },
    { egressProfileId: egress.id }
  );
  assert.equal(again.body.imported[0].accountId, a);
  assert.equal(ctx.store.getAccount(a)!.apiKey, 'a2');
  assert.equal(ctx.store.getAccount(a)!.egressProfileId, egress.id);
  assert.equal(ctx.store.getAccount(b)!.apiKey, 'b1');

  // Without an email there is no way to tell the teammates apart, so nothing is overwritten.
  const ambiguous = await submit({ type: 'codex', account_id: 'team', access_token: 'x' });
  assert.equal(ambiguous.status, 400);
  assert.equal(ctx.store.listAccounts().length, 2);
});

it('adds and removes group members atomically and cleans up deleted accounts', async (t) => {
  const ctx = await setup(t);
  const prov = ctx.store.createProvider({
    name: 'P', slug: 'p', category: 'cloud-api', preset: 'custom', baseUrl: 'http://127.0.0.1:1/v1', defaultModel: '',
  });
  const [a, b] = ['a', 'b'].map((label) => ctx.store.createAccount({ providerId: prov.id, label }));
  const group = ctx.store.createSubscriptionGroup({ name: 'G', slug: 'g' });
  const members = `/api/subscription-groups/${group.id}/members`;

  await Promise.all([a!, b!, a!].map((acc) => call(ctx, 'POST', members, { accountId: acc.id })));
  assert.deepEqual(ctx.store.getSubscriptionGroup(group.id)!.accountIds, [a!.id, b!.id]);
  assert.equal((await call(ctx, 'POST', members, { accountId: 'nope' })).status, 404);
  assert.equal((await call(ctx, 'POST', '/api/subscription-groups/nope/members', { accountId: a!.id })).status, 404);
  const removed = await call(ctx, 'DELETE', `${members}/${b!.id}`);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.accountIds, [a!.id]);
  assert.equal((await call(ctx, 'DELETE', `/api/subscription-groups/nope/members/${a!.id}`)).status, 404);

  const target = (accountId: string) => ({ accountId, weight: 1, order: 0 });
  const both = ctx.store.createVirtualApi({ name: 'Both', slug: 'both', targets: [target(a!.id), target(b!.id)] });
  const only = ctx.store.createVirtualApi({ name: 'Only', slug: 'only', targets: [target(a!.id)] });
  assert.equal((await call(ctx, 'DELETE', `/api/accounts/${a!.id}`)).status, 200);
  assert.deepEqual(ctx.store.getSubscriptionGroup(group.id)!.accountIds, []);
  assert.deepEqual(ctx.store.getVirtualApi(both.id)!.targets.map((x) => x.accountId), [b!.id]);
  assert.equal(ctx.store.getVirtualApi(both.id)!.enabled, true);
  // An emptied pin list would mean "every account", so the route is switched off.
  assert.deepEqual(ctx.store.getVirtualApi(only.id)!.targets, []);
  assert.equal(ctx.store.getVirtualApi(only.id)!.enabled, false);
});

it('bulk-imports keys in one transaction with deduplication', async (t) => {
  const ctx = await setup(t);
  const submit = (entries: object[], extra: object = {}) =>
    call(ctx, 'POST', '/api/subscription-groups/import-keys', { family: 'opencode-go', entries, ...extra });

  assert.equal((await submit([{ apiKey: 'k1' }], { egressProfileId: 'missing' })).status, 400);
  assert.equal((await submit([{ apiKey: 'k1' }, { apiKey: 'k2', egressProfileId: 'missing' }])).status, 400);
  assert.equal((await submit([{ apiKey: 'k1' }, { apiKey: 'k2', externalAccountId: 'a/b' }])).status, 400);
  assert.equal(ctx.store.listAccounts().length, 0);
  assert.equal(ctx.store.listProviders().length, 0);

  const createAccount = ctx.store.createAccount.bind(ctx.store);
  const failing = t.mock.method(ctx.store, 'createAccount', (input: Parameters<typeof createAccount>[0]) => {
    if (input.apiKey === 'k2') throw new Error('disk full');
    return createAccount(input);
  });
  assert.equal((await submit([{ apiKey: 'k1' }, { apiKey: 'k2' }])).status, 500);
  failing.mock.restore();
  assert.equal(ctx.store.listAccounts().length, 0);
  assert.equal(ctx.store.listSubscriptionGroups().length, 0);

  const first = await submit([{ apiKey: 'k1' }, { apiKey: ' k1 ' }, { apiKey: 'k2' }]);
  assert.equal(first.status, 201);
  assert.equal(first.body.importedCount, 2);
  assert.equal(first.body.duplicateCount, 1);
  const second = await submit([{ apiKey: 'k2' }, { apiKey: 'k3' }]);
  assert.equal(second.body.importedCount, 1);
  assert.equal(ctx.store.listAccounts().length, 3);
  assert.equal(ctx.store.listSubscriptionGroups()[0]!.accountIds.length, 3);
});

it('returns 409 for duplicate provider slugs and validates egress input', async (t) => {
  const ctx = await setup(t);
  const provider = (slug: string) => ({
    name: slug, slug, category: 'cloud-api', preset: 'custom', baseUrl: 'http://127.0.0.1:1/v1',
  });
  assert.equal((await call(ctx, 'POST', '/api/providers', provider('one'))).status, 201);
  const two = (await call(ctx, 'POST', '/api/providers', provider('two'))).body;
  for (const res of [
    await call(ctx, 'POST', '/api/providers', provider('one')),
    await call(ctx, 'PUT', `/api/providers/${two.id}`, { slug: 'one' }),
  ]) {
    assert.equal(res.status, 409);
    assert.match(res.body.error, /slug "one" already exists/);
  }
  assert.equal((await call(ctx, 'PUT', `/api/providers/${two.id}`, { slug: 'two' })).status, 200);

  for (const kind of ['bind-ip', 'http-proxy', 'socks5-proxy']) {
    assert.equal((await call(ctx, 'POST', '/api/egress', { name: 'x', kind })).status, 400, kind);
  }
  const direct = (await call(ctx, 'POST', '/api/egress', { name: 'd', kind: 'direct' })).body;
  assert.equal((await call(ctx, 'PUT', `/api/egress/${direct.id}`, { kind: 'http-proxy' })).status, 400);

  const names = ['lo', 'docker0', 'br-12ab', 'veth9f', 'virbr0', 'vmbr0', 'ens19'];
  t.mock.method(ctx.egress, 'listHostInterfaces', () =>
    names.map((name, i) => ({ name, address: `10.0.0.${i + 1}`, family: 'IPv4' as const, internal: false }))
  );
  const synced = await call(ctx, 'POST', '/api/egress/sync-interfaces');
  assert.deepEqual(synced.body.created.map((p: { region: string }) => p.region), ['vmbr0', 'ens19']);
});

it('times out probes through a silent proxy and closes the socket', { timeout: 10_000 }, async (t) => {
  const ctx = await setup(t);
  const closed: Array<Promise<unknown>> = [];
  const silent = net.createServer((socket) => {
    closed.push(once(socket, 'close'));
    socket.on('error', () => {});
    socket.resume();
  });
  silent.listen(0, '127.0.0.1');
  await once(silent, 'listening');
  t.after(() => new Promise((resolve) => silent.close(resolve)));
  const { port } = silent.address() as net.AddressInfo;

  for (const [kind, scheme, target] of [
    ['http-proxy', 'http', 'https://probe.test/'],
    ['http-proxy', 'http', 'http://probe.test/'],
    ['socks5-proxy', 'socks5h', 'https://probe.test/'],
  ] as const) {
    const profile = ctx.store.createEgressProfile({ name: kind, kind, proxyUrl: `${scheme}://127.0.0.1:${port}` });
    const result = await ctx.egress.probeProfile(ctx.store, profile, target, 300);
    assert.equal(result.healthy, false);
    assert.match(result.error!, /timed out/i);
  }
  assert.equal(closed.length, 3);
  await Promise.all(closed);
});

it('requeues telemetry after a failed flush, with a bounded buffer', async (t) => {
  const ctx = await setup(t);
  t.mock.method(console, 'error', () => {});
  const event = (i: number): TelemetryEvent => ({
    requestId: `r${i}`, timestamp: new Date().toISOString(), virtualApiId: null, virtualApiSlug: null,
    providerId: null, providerName: null, accountId: null, accountLabel: null, egressProfileId: null,
    egressName: null, requestedModel: 'm', upstreamModel: null, statusCode: 200, promptTokens: 1,
    completionTokens: 1, totalTokens: 2, latencyMs: 1, ttftMs: null, stream: false, attempts: 1,
    failoverReason: null, errorMessage: null, isLocal: false,
  });

  ctx.store.db.exec('ALTER TABLE request_logs RENAME TO request_logs_away');
  ctx.telemetry.record(event(0));
  assert.doesNotThrow(() => ctx.telemetry.flush());
  for (let i = 1; i <= 10_050; i++) ctx.telemetry.record(event(i));
  assert.doesNotThrow(() => ctx.telemetry.flush());
  ctx.store.db.exec('ALTER TABLE request_logs_away RENAME TO request_logs');

  ctx.telemetry.flush();
  assert.equal(ctx.store.getAllTimeStats().totalRequests, 10_000);
  assert.equal(ctx.store.listRequestLogs(1)[0]!.requestId, 'r10050'); // oldest were dropped
});

it('keeps compose data and ports safe and runs the PBR script under POSIX sh without sudo', (t) => {
  for (const name of ['docker-compose.yml', 'docker-compose.host-nics.yml']) {
    assert.match(fs.readFileSync(repoFile(name), 'utf8'), /name: \$\{DEEPROUTE_DATA_VOLUME:-deeproute_data\}/);
  }
  assert.match(fs.readFileSync(repoFile('docker-compose.yml'), 'utf8'), /"127\.0\.0\.1:11434:11434"/);

  const dir = tempDir(t);
  const stub = (name: string, script: string) =>
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  stub('id', 'echo 0');
  stub('sudo', 'exit 99');
  stub('sysctl', 'exit 0');
  stub('ip', `echo "$@" >> "${dir}/calls"`);
  const run = spawnSync('sh', [repoFile('scripts/setup-multi-nic-pbr.sh')], {
    env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  const added = fs.readFileSync(path.join(dir, 'calls'), 'utf8').match(/^rule add .*$/gm)!;
  assert.equal(added.length, 5);
  assert.equal(added[4], 'rule add from 10.10.5.10/32 table 105 priority 105');
});
