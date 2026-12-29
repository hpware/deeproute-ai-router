import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import type { VpnProfile, VpnProtocol } from '@deeproute/shared';
import type { RouterDatabase, VpnProfileRecord } from '../db/database.js';

const execFileAsync = promisify(execFile);

/** Runs a host networking command (wg-quick / ip). Injectable so tests never touch the real network. */
export type CommandRunner = (file: string, args: string[]) => Promise<{ stdout: string }>;

const runCommand: CommandRunner = (file, args) => execFileAsync(file, args, { timeout: 15_000 });

export interface ParsedVpnConfig {
  tunnelIp: string | null;
  endpoint: string | null;
  sanitizedConfig: string;
  redactedPreview: string;
  wgPrivateKey?: string;
  wgAddresses?: string;
  wgPublicKey?: string;
  wgEndpointIp?: string;
  wgEndpointPort?: string;
}

const FORBIDDEN_WG_KEYS = new Set(['postup', 'predown', 'preup', 'postdown']);

export function parseWireGuardConf(raw: string): ParsedVpnConfig {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const sanitizedLines: string[] = [];
  const previewLines: string[] = [];

  let endpoint: string | null = null;
  let wgPrivateKey: string | undefined;
  const addresses: string[] = [];
  let wgPublicKey: string | undefined;
  let wgEndpointIp: string | undefined;
  let wgEndpointPort: string | undefined;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      sanitizedLines.push(trimmed);
      previewLines.push(trimmed);
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    const keyLower = key.toLowerCase();

    // Strip arbitrary shell hooks for safety. DNS is stripped too: wg-quick would call
    // `resolvconf`, which is not installed in the container / on Alpine hosts.
    if (FORBIDDEN_WG_KEYS.has(keyLower) || keyLower === 'table' || keyLower === 'dns') {
      continue;
    }

    if (keyLower === 'address') {
      addresses.push(val.split('#')[0]!.trim());
    } else if (keyLower === 'endpoint') {
      endpoint = val;
      const lastColon = val.lastIndexOf(':');
      if (lastColon > 0) {
        wgEndpointIp = val.slice(0, lastColon).replace(/^\[|\]$/g, '');
        wgEndpointPort = val.slice(lastColon + 1);
      }
    } else if (keyLower === 'privatekey') {
      wgPrivateKey = val;
    } else if (keyLower === 'publickey') {
      wgPublicKey = val;
    }

    sanitizedLines.push(`${key} = ${val}`);
    if (keyLower === 'privatekey' || keyLower === 'presharedkey') {
      previewLines.push(`${key} = ••••••••(redacted)`);
    } else {
      previewLines.push(`${key} = ${val}`);
    }
  }

  return {
    tunnelIp: primaryTunnelIp(raw),
    endpoint,
    sanitizedConfig: sanitizedLines.join('\n'),
    redactedPreview: previewLines.join('\n'),
    wgPrivateKey,
    wgAddresses: addresses.join(', ') || undefined,
    wgPublicKey,
    wgEndpointIp,
    wgEndpointPort,
  };
}

export function parseOpenVpnConf(raw: string): ParsedVpnConfig {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  let endpoint: string | null = null;
  const previewLines: string[] = [];
  let inSecretBlock = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^<(key|secret|tls-auth|tls-crypt)>/i.test(trimmed)) {
      inSecretBlock = true;
      previewLines.push(`${trimmed} ••••••••(redacted)`);
      continue;
    }
    if (/^<\/(key|secret|tls-auth|tls-crypt)>/i.test(trimmed)) {
      inSecretBlock = false;
      continue;
    }
    if (inSecretBlock) continue;

    if (trimmed.toLowerCase().startsWith('remote ')) {
      const parts = trimmed.split(/\s+/);
      if (parts.length >= 2) {
        endpoint = parts.length >= 3 ? `${parts[1]}:${parts[2]}` : parts[1]!;
      }
    }
    if (trimmed && !trimmed.startsWith('#') && !trimmed.startsWith(';')) {
      previewLines.push(trimmed);
    }
  }

  return {
    tunnelIp: null,
    endpoint,
    sanitizedConfig: raw.trim(),
    redactedPreview: previewLines.slice(0, 24).join('\n'),
  };
}

export function parseVpnConfig(protocol: VpnProtocol, raw: string): ParsedVpnConfig {
  if (protocol === 'wireguard') return parseWireGuardConf(raw);
  if (protocol === 'openvpn') return parseOpenVpnConf(raw);
  return {
    tunnelIp: null,
    endpoint: null,
    sanitizedConfig: raw.trim(),
    redactedPreview: raw.trim().slice(0, 300),
  };
}

/** Every tunnel address (IPv4 and IPv6) a WireGuard config assigns, in canonical form. */
export function wireGuardTunnelIps(raw: string): string[] {
  const ips: string[] = [];
  for (const line of raw.split('\n')) {
    const match = /^\s*address\s*=\s*([^#]*)/i.exec(line);
    for (const cidr of match?.[1]?.split(',') ?? []) {
      const ip = cidr.split('/')[0]!.trim();
      if (net.isIP(ip) === 4) ips.push(ip);
      else if (net.isIP(ip) === 6) ips.push(new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1));
    }
  }
  return ips;
}

/** The address source rules are built on: IPv4 if the config has one (wherever it is), else IPv6. */
export function primaryTunnelIp(raw: string): string | null {
  const ips = wireGuardTunnelIps(raw);
  return ips.find((ip) => net.isIP(ip) === 4) ?? ips[0] ?? null;
}

/** `ip` flags and host prefix length for one address. */
function ipRuleFamily(ip: string): { flags: string[]; bits: number } {
  return net.isIP(ip) === 6 ? { flags: ['-6'], bits: 128 } : { flags: [], bits: 32 };
}

export class VpnTunnelIpConflictError extends Error {}

/**
 * Two tunnels sharing a source IP cannot be told apart by `ip rule from <ip>`, so one
 * profile's traffic would silently leave through the other one's exit.
 */
export function assertUniqueTunnelIp(store: RouterDatabase, rawConfig: string, selfId?: string): void {
  const wanted = new Set(wireGuardTunnelIps(rawConfig));
  for (const other of store.listVpnProfiles()) {
    if (other.id === selfId || other.protocol !== 'wireguard') continue;
    const record = store.getVpnProfileRecord(other.id)!;
    const clash = wireGuardTunnelIps(record.rawConfig).find((ip) => wanted.has(ip));
    if (clash) {
      throw new VpnTunnelIpConflictError(
        `Tunnel IP conflict: ${clash} is already used by VPN profile "${other.name}" (${other.interfaceName}). ` +
          'Each WireGuard profile needs its own tunnel address; generate a config with a different one or delete the other profile.'
      );
    }
  }
}

/** Must rank before the `main` table rule (32766), otherwise the source rule is never consulted. */
export function vpnRulePriority(tableId: number): number {
  return 10_000 + (tableId - 51_820);
}

/**
 * Generates a policy-routed wg-quick configuration so multiple WireGuard VPN
 * tunnels can run simultaneously without hijacking the host's default route.
 */
export function buildPolicyRoutedWgQuickConfig(record: VpnProfileRecord): string {
  const parsed = parseWireGuardConf(record.rawConfig);
  const tableId = record.routingTable;
  const iface = record.interfaceName;
  const tunnelIp = parsed.tunnelIp ?? record.tunnelIp;
  const priority = vpnRulePriority(tableId);

  const lines = parsed.sanitizedConfig.split('\n');
  const out: string[] = [];
  let insertedTable = false;

  for (const line of lines) {
    out.push(line);
    if (!insertedTable && line.trim().toLowerCase() === '[interface]') {
      insertedTable = true;
      out.push(`Table = ${tableId}`);
      if (tunnelIp) {
        const { flags, bits } = ipRuleFamily(tunnelIp);
        const ip = ['ip', ...flags].join(' ');
        out.push(`PostUp = ${ip} rule add from ${tunnelIp}/${bits} table ${tableId} priority ${priority}`);
        out.push(`PostUp = ${ip} route replace default dev ${iface} table ${tableId}`);
        out.push(`PreDown = ${ip} rule del from ${tunnelIp}/${bits} table ${tableId} priority ${priority} || true`);
      }
    }
  }

  return `${out.join('\n')}\n`;
}

export function generateGluetunServiceYaml(record: VpnProfileRecord): string {
  const parsed = parseWireGuardConf(record.rawConfig);
  const serviceName = `vpn-${record.interfaceName}`;
  const provider = record.providerHint || 'custom';
  if (record.protocol === 'wireguard') {
    return [
      `  ${serviceName}:`,
      `    image: qmcgaw/gluetun:latest`,
      `    restart: unless-stopped`,
      `    cap_add: [NET_ADMIN]`,
      `    devices: ["/dev/net/tun:/dev/net/tun"]`,
      `    environment:`,
      `      - VPN_SERVICE_PROVIDER=${provider}`,
      `      - VPN_TYPE=wireguard`,
      `      - WIREGUARD_PRIVATE_KEY=${parsed.wgPrivateKey ? '<SET_FROM_PROFILE>' : ''}`,
      `      - WIREGUARD_ADDRESSES=${parsed.wgAddresses || ''}`,
      ...(parsed.wgPublicKey ? [`      - WIREGUARD_PUBLIC_KEY=${parsed.wgPublicKey}`] : []),
      ...(parsed.wgEndpointIp ? [`      - WIREGUARD_ENDPOINT_IP=${parsed.wgEndpointIp}`] : []),
      ...(parsed.wgEndpointPort ? [`      - WIREGUARD_ENDPOINT_PORT=${parsed.wgEndpointPort}`] : []),
      `      - HTTPPROXY=on`,
      `      - HTTPPROXY_LISTENING_ADDRESS=:8888`,
      `    networks: [deeproute_net]`,
    ].join('\n');
  }
  return [
    `  ${serviceName}:`,
    `    image: qmcgaw/gluetun:latest`,
    `    restart: unless-stopped`,
    `    cap_add: [NET_ADMIN]`,
    `    devices: ["/dev/net/tun:/dev/net/tun"]`,
    `    environment:`,
    `      - VPN_SERVICE_PROVIDER=${provider}`,
    `      - VPN_TYPE=openvpn`,
    `      - HTTPPROXY=on`,
    `      - HTTPPROXY_LISTENING_ADDRESS=:8888`,
    `    networks: [deeproute_net]`,
  ].join('\n');
}

export class VpnManager {
  private readonly vpnDir: string;

  constructor(
    private readonly store: RouterDatabase,
    private readonly run: CommandRunner = runCommand
  ) {
    const baseDir =
      store.dbPath === ':memory:' ? '/tmp/deeproute-vpn-test' : path.dirname(store.dbPath);
    this.vpnDir = path.join(baseDir, 'vpn');
  }

  private assertSafeInterfaceName(name: string): string {
    if (!/^wg[a-z0-9]{1,10}$/.test(name)) {
      throw new Error(`Invalid WireGuard interface name: ${name}`);
    }
    return name;
  }

  private confPath(iface: string): string {
    return path.join(this.vpnDir, `${this.assertSafeInterfaceName(iface)}.conf`);
  }

  private async linkExists(iface: string): Promise<boolean> {
    try {
      await this.run('ip', ['link', 'show', 'dev', iface]);
      return true;
    } catch {
      return false;
    }
  }

  /** Removes the interface and its source rules, including leftovers from a crash or restart. */
  private async tearDown(record: VpnProfileRecord): Promise<void> {
    const iface = record.interfaceName;
    const confPath = this.confPath(iface);
    if (fs.existsSync(confPath)) {
      await this.run('wg-quick', ['down', confPath]).catch(() => {}); // already down
    }
    if (await this.linkExists(iface)) {
      await this.run('ip', ['link', 'delete', 'dev', iface]).catch(() => {});
    }
    for (const ip of wireGuardTunnelIps(record.rawConfig)) {
      const { flags, bits } = ipRuleFamily(ip);
      // No priority given, so rules added with any earlier priority scheme are removed too.
      for (let i = 0; i < 8; i++) {
        try {
          await this.run('ip', [...flags, 'rule', 'del', 'from', `${ip}/${bits}`, 'table', String(record.routingTable)]);
        } catch {
          break; // no matching rule left
        }
      }
    }
  }

  private async isTunnelHealthy(record: VpnProfileRecord): Promise<boolean> {
    if (!(await this.linkExists(record.interfaceName))) return false;
    const ip = primaryTunnelIp(record.rawConfig);
    if (!ip) return true;
    try {
      const { flags, bits } = ipRuleFamily(ip);
      const { stdout } = await this.run('ip', [...flags, 'rule', 'show']);
      const source = ip.replace(/\./g, '\\.');
      const rule = `^${vpnRulePriority(record.routingTable)}:\\s+from ${source}(/${bits})? lookup ${record.routingTable}\\b`;
      return new RegExp(rule, 'm').test(stdout);
    } catch {
      return false;
    }
  }

  /** A restart can leave the DB saying "connected" while the interface or ip rule is gone. */
  public async reconcileOnStartup(): Promise<void> {
    for (const profile of this.store.listVpnProfiles()) {
      if (profile.protocol !== 'wireguard' || profile.status !== 'connected') continue;
      try {
        if (await this.isTunnelHealthy(this.store.getVpnProfileRecord(profile.id)!)) continue;
        await this.connectProfile(profile.id);
      } catch (err) {
        this.store.updateVpnProfileStatus(profile.id, 'error', err instanceof Error ? err.message : String(err));
      }
    }
  }

  public removeConfigFile(record: VpnProfileRecord): void {
    fs.rmSync(path.join(this.vpnDir, `${path.basename(record.interfaceName)}.conf`), { force: true });
  }

  public async connectProfile(id: string): Promise<VpnProfile> {
    const record = this.store.getVpnProfileRecord(id);
    if (!record) {
      throw new Error('VPN profile not found');
    }

    if (record.protocol !== 'wireguard') {
      const updated = this.store.updateVpnProfileStatus(
        id,
        'saved',
        'Live in-container wg-quick bring-up is supported for WireGuard profiles. Use the exported Gluetun compose config for OpenVPN profiles.'
      )!;
      return updated;
    }

    assertUniqueTunnelIp(this.store, record.rawConfig, id);
    const confPath = this.confPath(record.interfaceName);
    fs.mkdirSync(this.vpnDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(confPath, buildPolicyRoutedWgQuickConfig(record), { mode: 0o600 });

    try {
      // Mark unavailable immediately so traffic cannot route through the tunnel while tearing down or reconnecting.
      this.store.updateVpnProfileStatus(id, 'disconnected', null);
      // Host-network restarts keep the old interface around; `up` would fail with "already exists".
      await this.tearDown(record);
      await this.run('wg-quick', ['up', confPath]);
      this.repinEgress(record);
      return this.store.updateVpnProfileStatus(id, 'connected', null)!;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const friendly = msg.includes('ENOENT')
        ? 'wg-quick is not installed on this host (available automatically inside the Proxmox Docker image with NET_ADMIN).'
        : msg;
      return this.store.updateVpnProfileStatus(id, 'error', friendly)!;
    }
  }

  /** Older versions could bind the exit to a dual-stack config's IPv6 address, which has no rule. */
  private repinEgress(record: VpnProfileRecord): void {
    const ip = primaryTunnelIp(record.rawConfig);
    const exit = record.egressProfileId ? this.store.getEgressProfile(record.egressProfileId) : null;
    if (ip && net.isIP(ip) === 4 && exit?.kind === 'bind-ip' && net.isIP(exit.bindIp ?? '') === 6) {
      this.store.updateEgressProfile(exit.id, { bindIp: ip });
    }
  }

  public async disconnectProfile(id: string): Promise<VpnProfile> {
    const record = this.store.getVpnProfileRecord(id);
    if (!record) {
      throw new Error('VPN profile not found');
    }

    // Mark disconnected before awaiting teardown so routing excludes the exit immediately.
    const updated = this.store.updateVpnProfileStatus(id, 'disconnected', null)!;
    if (record.protocol === 'wireguard') {
      await this.tearDown(record);
    }

    return updated;
  }
}
