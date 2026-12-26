import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import type { VpnProfile, VpnProtocol } from '@deeproute/shared';
import type { RouterDatabase, VpnProfileRecord } from '../db/database.js';

const execFileAsync = promisify(execFile);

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

  let tunnelIp: string | null = null;
  let endpoint: string | null = null;
  let wgPrivateKey: string | undefined;
  let wgAddresses: string | undefined;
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

    // Strip arbitrary shell hooks for safety
    if (FORBIDDEN_WG_KEYS.has(keyLower) || keyLower === 'table') {
      continue;
    }

    if (keyLower === 'address') {
      wgAddresses = val;
      const firstCidr = val.split(',')[0]?.trim() || '';
      const ipOnly = firstCidr.split('/')[0]?.trim() || '';
      if (net.isIP(ipOnly) !== 0) {
        tunnelIp = ipOnly;
      }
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
    tunnelIp,
    endpoint,
    sanitizedConfig: sanitizedLines.join('\n'),
    redactedPreview: previewLines.join('\n'),
    wgPrivateKey,
    wgAddresses,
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

/**
 * Generates a policy-routed wg-quick configuration so multiple WireGuard VPN
 * tunnels can run simultaneously without hijacking the host's default route.
 */
export function buildPolicyRoutedWgQuickConfig(record: VpnProfileRecord): string {
  const parsed = parseWireGuardConf(record.rawConfig);
  const tableId = record.routingTable;
  const iface = record.interfaceName;
  const tunnelIp = record.tunnelIp || parsed.tunnelIp;

  const lines = parsed.sanitizedConfig.split('\n');
  const out: string[] = [];
  let insertedTable = false;

  for (const line of lines) {
    out.push(line);
    if (!insertedTable && line.trim().toLowerCase() === '[interface]') {
      insertedTable = true;
      out.push(`Table = ${tableId}`);
      if (tunnelIp && net.isIP(tunnelIp) === 4) {
        out.push(`PostUp = ip rule add from ${tunnelIp}/32 table ${tableId} priority ${tableId}`);
        out.push(`PostUp = ip route replace default dev ${iface} table ${tableId}`);
        out.push(`PreDown = ip rule del from ${tunnelIp}/32 table ${tableId} priority ${tableId} || true`);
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

  constructor(private readonly store: RouterDatabase) {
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

    const iface = this.assertSafeInterfaceName(record.interfaceName);
    fs.mkdirSync(this.vpnDir, { recursive: true, mode: 0o700 });
    const confPath = path.join(this.vpnDir, `${iface}.conf`);
    const wgConfig = buildPolicyRoutedWgQuickConfig(record);
    fs.writeFileSync(confPath, wgConfig, { mode: 0o600 });

    try {
      await execFileAsync('wg-quick', ['up', confPath], { timeout: 15_000 });
      return this.store.updateVpnProfileStatus(id, 'connected', null)!;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const friendly = msg.includes('ENOENT')
        ? 'wg-quick is not installed on this host (available automatically inside the Proxmox Docker image with NET_ADMIN).'
        : msg;
      return this.store.updateVpnProfileStatus(id, 'error', friendly)!;
    }
  }

  public async disconnectProfile(id: string): Promise<VpnProfile> {
    const record = this.store.getVpnProfileRecord(id);
    if (!record) {
      throw new Error('VPN profile not found');
    }

    if (record.protocol === 'wireguard') {
      const iface = this.assertSafeInterfaceName(record.interfaceName);
      const confPath = path.join(this.vpnDir, `${iface}.conf`);
      if (fs.existsSync(confPath)) {
        try {
          await execFileAsync('wg-quick', ['down', confPath], { timeout: 15_000 });
        } catch {
          // ignore if already down
        }
      }
    }

    return this.store.updateVpnProfileStatus(id, 'disconnected', null)!;
  }
}
