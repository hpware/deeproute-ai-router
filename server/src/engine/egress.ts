import dns from 'node:dns/promises';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import type { EgressProbeResult, EgressProfile } from '@deeproute/shared';
import type { RouterDatabase } from '../db/database.js';

export interface HostNetworkInterface {
  name: string;
  address: string;
  family: 'IPv4' | 'IPv6';
  internal: boolean;
}

interface AgentPair {
  http: http.Agent;
  https: http.Agent;
  signature: string;
}

const MAX_SOCKETS_PER_EGRESS = 256;

// `socks` is a dependency of socks-proxy-agent, so it has to be resolved from there.
const { SocksClient } = createRequire(
  createRequire(import.meta.url).resolve('socks-proxy-agent')
)('socks') as {
  SocksClient: {
    createConnection(options: {
      proxy: SocksProxyAgent['proxy'];
      destination: { host: string; port: number };
      command: 'connect';
      timeout?: number;
      existing_socket: net.Socket;
    }): Promise<unknown>;
  };
};

/**
 * SocksProxyAgent hides its socket until the handshake is done, so a silent proxy could not be
 * aborted. This one opens the socket itself, tied to `signal`.
 */
class CancellableSocksAgent extends SocksProxyAgent {
  constructor(
    proxyUrl: string,
    private readonly signal: AbortSignal,
    handshakeTimeoutMs?: number
  ) {
    super(proxyUrl, { timeout: handshakeTimeoutMs, keepAlive: true, maxSockets: MAX_SOCKETS_PER_EGRESS });
  }

  public override async connect(
    _req: http.ClientRequest,
    opts: Parameters<SocksProxyAgent['connect']>[1]
  ): Promise<net.Socket> {
    const target = opts as tls.ConnectionOptions & { secureEndpoint: boolean; host: string; port: number | string };
    // socks4:// and socks5:// resolve the destination locally; the "a"/"h" schemes leave it to the proxy.
    const host = this.shouldLookup ? (await dns.lookup(target.host)).address : target.host;
    const socket = net.connect({ host: this.proxy.host!, port: this.proxy.port, signal: this.signal });
    socket.on('error', () => {}); // Also covers an abort after the handshake listeners are gone.
    try {
      await once(socket, 'connect');
      await SocksClient.createConnection({
        proxy: this.proxy,
        destination: { host, port: Number(target.port) },
        command: 'connect',
        timeout: this.timeout ?? undefined,
        existing_socket: socket,
      });
    } catch (err) {
      socket.destroy();
      throw err;
    }
    if (!target.secureEndpoint) return socket;
    const { host: hostname, port: _port, path: _path, ...tlsOptions } = target as typeof target & { path?: string };
    const servername = tlsOptions.servername ?? (net.isIP(hostname) ? undefined : hostname);
    return tls.connect({ ...tlsOptions, servername, socket });
  }
}

export class EgressManager {
  private readonly cache = new Map<string, AgentPair>();
  /** Per-request proxy agents still in use, mapped to their release function. */
  private readonly requestAgents = new Map<AgentPair, () => void>();
  private shutdownController = new AbortController();

  public get signal(): AbortSignal {
    return this.shutdownController.signal;
  }
  private readonly defaultHttpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: MAX_SOCKETS_PER_EGRESS,
    maxFreeSockets: 64,
  });
  private readonly defaultHttpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: MAX_SOCKETS_PER_EGRESS,
    maxFreeSockets: 64,
  });

  /**
   * Resolves a bind target which may be a literal IPv4/IPv6 address (e.g. "10.0.1.5")
   * OR a Linux/macOS network interface name (e.g. "ens19", "eth1", "wg0", or "iface:ens19").
   */
  public resolveBindAddress(bindSpec: string): string {
    const trimmed = bindSpec.trim();
    if (net.isIP(trimmed) !== 0) {
      return trimmed;
    }
    const ifaceName = trimmed.startsWith('iface:') ? trimmed.slice(6) : trimmed;
    const entries = os.networkInterfaces()[ifaceName];
    if (!entries || entries.length === 0) {
      throw new Error(`Network interface "${ifaceName}" not found on host`);
    }
    const ipv4 = entries.find((e) => e.family === 'IPv4' && !e.internal);
    if (ipv4) return ipv4.address;
    const anyIpv4 = entries.find((e) => e.family === 'IPv4');
    if (anyIpv4) return anyIpv4.address;
    return entries[0]!.address;
  }

  private buildSignature(profile: EgressProfile): string {
    const resolvedBind =
      profile.kind === 'bind-ip' && profile.bindIp
        ? (() => {
            try {
              return this.resolveBindAddress(profile.bindIp);
            } catch {
              return profile.bindIp;
            }
          })()
        : (profile.bindIp ?? '');
    return `${profile.kind}|${profile.proxyUrl ?? ''}|${resolvedBind}`;
  }

  private createAgents(
    profile: EgressProfile,
    /** Private agents only: lets a hung proxy handshake be torn down. */
    cancel: { signal?: AbortSignal; timeout?: number } = {}
  ): AgentPair {
    const sig = this.buildSignature(profile);

    if (profile.kind === 'direct') {
      return {
        http: this.defaultHttpAgent,
        https: this.defaultHttpsAgent,
        signature: sig,
      };
    }

    if (profile.kind === 'bind-ip') {
      if (!profile.bindIp) {
        throw new Error(`Egress profile "${profile.name}" requires bindIp or interface name`);
      }
      const localAddress = this.resolveBindAddress(profile.bindIp);
      const ipFamily = net.isIP(localAddress);
      const opts = {
        keepAlive: true,
        maxSockets: MAX_SOCKETS_PER_EGRESS,
        maxFreeSockets: 32,
        localAddress,
        // Match socket address family to localAddress and disable Happy Eyeballs;
        // otherwise Node 22+ throws `bind EINVAL` when binding an IPv4 localAddress
        // against dual-stack (IPv6+IPv4) hosts like OpenRouter, DeepSeek, or Cloudflare.
        ...(ipFamily === 4 || ipFamily === 6 ? { family: ipFamily, autoSelectFamily: false } : {}),
      };
      return {
        http: new http.Agent(opts),
        https: new https.Agent(opts),
        signature: sig,
      };
    }

    if (profile.kind === 'http-proxy') {
      if (!profile.proxyUrl) {
        throw new Error(`Egress profile "${profile.name}" requires proxyUrl`);
      }
      return {
        http: new HttpProxyAgent(profile.proxyUrl, {
          ...cancel,
          keepAlive: true,
          maxSockets: MAX_SOCKETS_PER_EGRESS,
        }),
        https: new HttpsProxyAgent(profile.proxyUrl, {
          ...cancel,
          keepAlive: true,
          maxSockets: MAX_SOCKETS_PER_EGRESS,
        }),
        signature: sig,
      };
    }

    if (profile.kind === 'socks5-proxy') {
      if (!profile.proxyUrl) {
        throw new Error(`Egress profile "${profile.name}" requires proxyUrl`);
      }
      const socksAgent = cancel.signal
        ? new CancellableSocksAgent(profile.proxyUrl, cancel.signal, cancel.timeout)
        : new SocksProxyAgent(profile.proxyUrl, { keepAlive: true, maxSockets: MAX_SOCKETS_PER_EGRESS });
      return {
        http: socksAgent,
        https: socksAgent,
        signature: sig,
      };
    }

    throw new Error('Unsupported egress profile kind');
  }

  public getAgentForUrl(profile: EgressProfile | null, targetUrl: URL): http.Agent {
    if (profile !== null && !profile?.enabled) throw new Error('Egress profile disabled or missing');
    const isHttps = targetUrl.protocol === 'https:';
    if (!profile || profile.kind === 'direct') {
      return isHttps ? this.defaultHttpsAgent : this.defaultHttpAgent;
    }

    const sig = this.buildSignature(profile);
    const existing = this.cache.get(profile.id);
    if (existing && existing.signature === sig) {
      return isHttps ? existing.https : existing.http;
    }

    if (existing) {
      this.destroyPair(existing);
    }

    const pair = this.createAgents(profile);
    this.cache.set(profile.id, pair);
    return isHttps ? pair.https : pair.http;
  }

  /**
   * Agent for a single upstream request. Proxy egresses get a private agent so that aborting
   * `signal` or calling `release` closes even a socket still stuck in the proxy handshake.
   * Always call `release` once the response is finished with.
   */
  public acquireRequestAgent(
    profile: EgressProfile | null,
    targetUrl: URL,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {}
  ): { agent: http.Agent; release: () => void } {
    if (profile?.kind !== 'http-proxy' && profile?.kind !== 'socks5-proxy') {
      return { agent: this.getAgentForUrl(profile, targetUrl), release: () => {} };
    }
    if (!profile.enabled) throw new Error('Egress profile disabled or missing');

    const abort = new AbortController();
    const pair = this.createAgents(profile, { signal: abort.signal, timeout: opts.timeoutMs });
    const release = () => {
      if (!this.requestAgents.delete(pair)) return;
      opts.signal?.removeEventListener('abort', release);
      this.destroyPair(pair);
      abort.abort();
    };
    this.requestAgents.set(pair, release);
    opts.signal?.addEventListener('abort', release, { once: true });
    if (opts.signal?.aborted) release();
    return { agent: targetUrl.protocol === 'https:' ? pair.https : pair.http, release };
  }

  public invalidate(profileId: string): void {
    const existing = this.cache.get(profileId);
    if (existing) {
      this.destroyPair(existing);
      this.cache.delete(profileId);
    }
  }

  private destroyPair(pair: AgentPair): void {
    if (pair.http !== this.defaultHttpAgent) {
      pair.http.destroy();
    }
    if (pair.https !== this.defaultHttpsAgent && pair.https !== pair.http) {
      pair.https.destroy();
    }
  }

  public destroyAll(): void {
    const prev = this.shutdownController;
    this.shutdownController = new AbortController();
    prev.abort();
    for (const release of [...this.requestAgents.values()]) release();
    for (const pair of this.cache.values()) {
      this.destroyPair(pair);
    }
    this.cache.clear();
    this.defaultHttpAgent.destroy();
    this.defaultHttpsAgent.destroy();
  }

  public listHostInterfaces(): HostNetworkInterface[] {
    const interfaces = os.networkInterfaces();
    const out: HostNetworkInterface[] = [];
    for (const [name, entries] of Object.entries(interfaces)) {
      if (!entries) continue;
      for (const entry of entries) {
        out.push({
          name,
          address: entry.address,
          family: entry.family === 'IPv6' ? 'IPv6' : 'IPv4',
          internal: entry.internal,
        });
      }
    }
    return out;
  }

  public async probeProfile(
    store: RouterDatabase,
    profile: EgressProfile,
    probeUrlOverride?: string,
    timeoutMs = 10_000
  ): Promise<EgressProbeResult> {
    const probeUrlStr = probeUrlOverride || store.getGlobalConfig().ipProbeUrl;
    const started = Date.now();
    const abort = new AbortController();
    let release: (() => void) | undefined;
    let wallClock: NodeJS.Timeout | undefined;
    try {
      const targetUrl = new URL(probeUrlStr);
      // Proxy probes get a private agent, so tearing down a stuck one never touches live traffic.
      const lease = this.acquireRequestAgent(profile, targetUrl, { signal: abort.signal, timeoutMs });
      release = lease.release;
      const agent = lease.agent;
      const transport = targetUrl.protocol === 'https:' ? https : http;

      const body = await new Promise<string>((resolve, reject) => {
        const req = transport.request(
          targetUrl,
          {
            method: 'GET',
            agent,
            headers: {
              Accept: 'application/json, text/plain',
              'User-Agent': 'DeepRoute-Probe/1.0',
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              if ((res.statusCode ?? 500) >= 400) {
                reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 120)}`));
                return;
              }
              resolve(text);
            });
          }
        );
        // Absolute deadline: a silent proxy never assigns a socket, so socket timeouts never fire.
        wallClock = setTimeout(() => {
          const err = new Error(`Probe timed out after ${timeoutMs}ms`);
          reject(err);
          abort.abort();
          req.destroy(err);
        }, timeoutMs);
        req.on('error', reject);
        req.end();
      });

      const latencyMs = Date.now() - started;
      let observedIp: string | null = null;
      try {
        const parsed = JSON.parse(body) as { ip?: string; origin?: string };
        observedIp = (parsed.ip || parsed.origin || '').trim() || null;
      } catch {
        const trimmed = body.trim();
        if (trimmed && trimmed.length <= 64) {
          observedIp = trimmed;
        }
      }

      store.updateEgressProfile(profile.id, {
        lastCheckedAt: new Date().toISOString(),
        lastObservedIp: observedIp,
        lastLatencyMs: latencyMs,
        lastStatus: 'healthy',
        lastError: null,
      });

      return {
        egressProfileId: profile.id,
        healthy: true,
        observedIp,
        latencyMs,
      };
    } catch (err) {
      const latencyMs = Date.now() - started;
      const errorMsg = err instanceof Error ? err.message : String(err);
      store.updateEgressProfile(profile.id, {
        lastCheckedAt: new Date().toISOString(),
        lastLatencyMs: latencyMs,
        lastStatus: 'offline',
        lastError: errorMsg.slice(0, 300),
      });
      return {
        egressProfileId: profile.id,
        healthy: false,
        observedIp: null,
        latencyMs,
        error: errorMsg,
      };
    } finally {
      clearTimeout(wallClock);
      release?.();
    }
  }
}
