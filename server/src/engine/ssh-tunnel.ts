import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { SshTunnelProfile, SshTunnelStatus } from '@deeproute/shared';
import type { RouterDatabase, SshTunnelRecord } from '../db/database.js';

const execFileAsync = promisify(execFile);

export interface GeneratedSshKeypair {
  algorithm: 'ed25519';
  privateKey: string;
  publicKey: string;
  fingerprint: string;
  installCommand: string;
}

export async function generateSshKeypair(comment?: string): Promise<GeneratedSshKeypair> {
  const safeComment =
    (comment ?? 'deeproute')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._@-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'deeproute';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deeproute-keygen-'));
  try {
    try {
      fs.chmodSync(tmpDir, 0o700);
    } catch {
      // Ignore on filesystems that don't support chmod
    }
    const keyPath = path.join(tmpDir, 'id_ed25519');
    await execFileAsync('ssh-keygen', [
      '-t',
      'ed25519',
      '-N',
      '',
      '-C',
      safeComment,
      '-f',
      keyPath,
    ]);
    const privateKey = fs.readFileSync(keyPath, 'utf8').trimEnd() + '\n';
    const publicKey = fs.readFileSync(`${keyPath}.pub`, 'utf8').trim();
    let fingerprint = '';
    try {
      const { stdout } = await execFileAsync('ssh-keygen', ['-lf', `${keyPath}.pub`]);
      fingerprint = stdout.trim().split(/\s+/)[1] ?? stdout.trim();
    } catch {
      fingerprint = '';
    }
    const escapedPub = publicKey.replace(/'/g, "'\\''");
    const installCommand = `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${escapedPub}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`;
    return {
      algorithm: 'ed25519',
      privateKey,
      publicKey,
      fingerprint,
      installCommand,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

interface ActiveTunnel {
  gen: number;
  child: ChildProcess | null;
  status: SshTunnelStatus;
  pid: number | null;
  lastError: string | null;
  connectedAt: string | null;
  reconnectCount: number;
  manuallyStopped: boolean;
  reconnectTimer: NodeJS.Timeout | null;
  keyPath: string | null;
}

const SAFE_SSH_HOST_REGEX = /^[a-zA-Z0-9._:\[\]-]+$/;
const SAFE_SSH_USER_REGEX = /^[a-zA-Z0-9._@-]+$/;
const SAFE_PROXY_JUMP_REGEX = /^[a-zA-Z0-9._:@,\[\]-]+$/;

export function validateSshTarget(input: {
  host: string;
  username: string;
  proxyJump?: string | null;
}): string | null {
  const host = input.host.trim();
  const user = input.username.trim();
  if (!host || host.startsWith('-') || !SAFE_SSH_HOST_REGEX.test(host)) {
    return 'Invalid SSH host (must be a hostname or IP and cannot start with "-").';
  }
  if (!user || user.startsWith('-') || !SAFE_SSH_USER_REGEX.test(user)) {
    return 'Invalid SSH username.';
  }
  if (input.proxyJump && input.proxyJump.trim()) {
    const pj = input.proxyJump.trim();
    if (pj.startsWith('-') || !SAFE_PROXY_JUMP_REGEX.test(pj)) {
      return 'Invalid ProxyJump value.';
    }
  }
  return null;
}

export function buildSshCommandPreview(rec: {
  host: string;
  port: number;
  username: string;
  localPort: number;
  proxyJump?: string | null;
  authMethod: 'key' | 'password';
}): string {
  const parts = [
    'ssh',
    '-N',
    '-D',
    `127.0.0.1:${rec.localPort}`,
    ...(rec.port !== 22 ? ['-p', String(rec.port)] : []),
    ...(rec.proxyJump ? ['-J', rec.proxyJump] : []),
    ...(rec.authMethod === 'key' ? ['-i', '~/.ssh/id_ed25519'] : []),
    '-o',
    'ServerAliveInterval=30',
    '-o',
    'ExitOnForwardFailure=yes',
    `${rec.username}@${rec.host}`,
  ];
  return parts.join(' ');
}

/** Ports DeepRoute itself listens on; an `ssh -D` there would collide with the router. */
export function reservedAppPorts(): Set<number> {
  const ports = [process.env.PORT ?? 8787, process.env.ADMIN_PORT ?? 8788, process.env.PROXY_PORT];
  return new Set(ports.map(Number).filter((p) => p > 0));
}

export function isLocalPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => server.close(() => resolve(true)));
  });
}

/** How long ssh must survive after the SOCKS port answers before it counts as connected. */
const SSH_STABLE_MS = 500;

function waitTcpReady(port: number, timeoutMs: number, isAborted: () => boolean): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const probe = () => {
      if (isAborted()) {
        resolve(false);
        return;
      }
      const sock = net.connect({ host: '127.0.0.1', port });
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        sock.destroy();
        if (ok) {
          resolve(true);
        } else if (Date.now() >= deadline || isAborted()) {
          resolve(false);
        } else {
          setTimeout(probe, 200);
        }
      };
      sock.setTimeout(500);
      sock.once('connect', () => finish(true));
      sock.once('error', () => finish(false));
      sock.once('timeout', () => finish(false));
    };
    probe();
  });
}

export class SshTunnelManager {
  private readonly tunnels = new Map<string, ActiveTunnel>();
  private readonly opLocks = new Map<string, Promise<unknown>>();
  private genSeq = 0;
  private readonly keyDir: string;
  private readonly knownHostsPath: string;
  private stopping = false;

  private runSerialized<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.opLocks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.opLocks.set(id, next);
    const cleanup = () => {
      if (this.opLocks.get(id) === next) {
        this.opLocks.delete(id);
      }
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  constructor(private readonly store: RouterDatabase) {
    const baseDir =
      store.dbPath === ':memory:'
        ? path.join(os.tmpdir(), 'deeproute-ssh-test')
        : path.join(path.dirname(store.dbPath), 'ssh-keys');
    this.keyDir = baseDir;
    this.knownHostsPath = path.join(baseDir, 'known_hosts');
    // Tunnels die with the process, so a crash must not leave a row saying one is still up.
    for (const rec of store.listSshTunnelRecords()) {
      if (rec.status === 'connected' || rec.status === 'connecting') {
        store.updateSshTunnelStatus(rec.id, 'disconnected', null);
      }
    }
  }

  private ensureKeyDir(): void {
    fs.mkdirSync(this.keyDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.keyDir, 0o700);
    } catch {
      // Ignore on filesystems that don't support chmod
    }
  }

  private writePrivateKeyFile(id: string, keyContent: string): string {
    this.ensureKeyDir();
    const keyPath = path.join(this.keyDir, `${id}.key`);
    const normalized = keyContent.replace(/\r\n/g, '\n').trimEnd() + '\n';
    fs.writeFileSync(keyPath, normalized, { mode: 0o600 });
    try {
      fs.chmodSync(keyPath, 0o600);
    } catch {
      // Ignore
    }
    return keyPath;
  }

  private removePrivateKeyFile(id: string): void {
    const keyPath = path.join(this.keyDir, `${id}.key`);
    try {
      if (fs.existsSync(keyPath)) fs.unlinkSync(keyPath);
    } catch {
      // Ignore cleanup errors
    }
  }

  public toPublicProfile(rec: SshTunnelRecord): SshTunnelProfile {
    const active = this.tunnels.get(rec.id);
    return {
      id: rec.id,
      name: rec.name,
      host: rec.host,
      port: rec.port,
      username: rec.username,
      authMethod: rec.authMethod,
      hasPrivateKey: rec.hasPrivateKey,
      hasPassword: rec.hasPassword,
      publicKey: rec.publicKey ?? null,
      localPort: rec.localPort,
      socksUrl: rec.socksUrl,
      proxyJump: rec.proxyJump,
      region: rec.region,
      autoConnect: rec.autoConnect,
      egressProfileId: rec.egressProfileId,
      status: active?.status ?? (rec.status === 'connected' ? 'disconnected' : rec.status),
      pid: active?.pid ?? null,
      lastError: active ? active.lastError : rec.lastError,
      connectedAt: active?.connectedAt ?? null,
      reconnectCount: active?.reconnectCount ?? 0,
      commandPreview: buildSshCommandPreview(rec),
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    };
  }

  public listTunnels(): SshTunnelProfile[] {
    return this.store.listSshTunnelRecords().map((r) => this.toPublicProfile(r));
  }

  public getTunnel(id: string): SshTunnelProfile | null {
    const rec = this.store.getSshTunnelRecord(id);
    return rec ? this.toPublicProfile(rec) : null;
  }

  public startAutoConnect(): void {
    const records = this.store.listSshTunnelRecords();
    for (const rec of records) {
      if (rec.autoConnect) {
        void this.connect(rec.id).catch(() => {
          // Recorded in tunnel lastError
        });
      }
    }
  }

  public connect(id: string): Promise<SshTunnelProfile> {
    return this.runSerialized(id, async () => {
      try {
        return await this.connectInternal(id);
      } catch (err) {
        // E.g. an unwritable key directory: never leave the tunnel stuck in "connecting".
        if (this.store.getSshTunnelRecord(id)) {
          const msg = err instanceof Error ? err.message : String(err);
          const state = this.tunnels.get(id);
          if (state) {
            state.status = 'error';
            state.lastError = msg;
          }
          this.store.updateSshTunnelStatus(id, 'error', msg);
        }
        throw err;
      }
    });
  }

  private async connectInternal(id: string): Promise<SshTunnelProfile> {
    const rec = this.store.getSshTunnelRecord(id);
    if (!rec) throw new Error('SSH tunnel not found');

    const validationErr = validateSshTarget(rec);
    if (validationErr) {
      this.store.updateSshTunnelStatus(id, 'error', validationErr);
      throw new Error(validationErr);
    }

    // Stop any previous process for this tunnel cleanly first
    await this.disconnectInternal(id, false);

    const gen = ++this.genSeq;
    const state: ActiveTunnel = {
      gen,
      child: null,
      status: 'connecting',
      pid: null,
      lastError: null,
      connectedAt: null,
      reconnectCount: this.tunnels.get(id)?.reconnectCount ?? 0,
      manuallyStopped: false,
      reconnectTimer: null,
      keyPath: null,
    };
    this.tunnels.set(id, state);
    this.store.updateSshTunnelStatus(id, 'connecting', null);

    this.ensureKeyDir();

    const sshArgs: string[] = [
      '-N',
      '-T',
      '-D',
      `127.0.0.1:${rec.localPort}`,
      '-p',
      String(rec.port),
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ServerAliveInterval=30',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'ConnectTimeout=12',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      `UserKnownHostsFile=${this.knownHostsPath}`,
    ];

    if (rec.proxyJump) {
      sshArgs.push('-J', rec.proxyJump);
    }

    let command = 'ssh';
    let finalArgs = sshArgs;
    const env: NodeJS.ProcessEnv = { ...process.env };

    if (rec.authMethod === 'key') {
      sshArgs.push('-o', 'BatchMode=yes');
      if (rec.privateKey.trim()) {
        const keyPath = this.writePrivateKeyFile(rec.id, rec.privateKey);
        state.keyPath = keyPath;
        sshArgs.push('-i', keyPath, '-o', 'IdentitiesOnly=yes');
      }
    } else if (rec.authMethod === 'password') {
      if (!rec.password.trim()) {
        const msg = 'SSH password auth selected, but no password is saved.';
        state.status = 'error';
        state.lastError = msg;
        this.store.updateSshTunnelStatus(id, 'error', msg);
        return this.toPublicProfile(this.store.getSshTunnelRecord(id)!);
      }
      sshArgs.push('-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=password,keyboard-interactive');
      command = 'sshpass';
      finalArgs = ['-e', 'ssh', ...sshArgs];
      env.SSHPASS = rec.password;
    }

    finalArgs.push(`${rec.username}@${rec.host}`);

    const isCurrent = () => this.tunnels.get(id)?.gen === gen;

    const scheduleReconnect = () => {
      if (!isCurrent() || this.stopping || state.manuallyStopped) return;
      const latest = this.store.getSshTunnelRecord(id);
      if (!latest?.autoConnect) return;
      const delays = [2000, 5000, 15_000, 30_000];
      const delayMs = delays[Math.min(state.reconnectCount, delays.length - 1)]!;
      state.reconnectCount += 1;
      if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
      state.reconnectTimer = setTimeout(() => {
        state.reconnectTimer = null;
        if (isCurrent() && !state.manuallyStopped && !this.stopping && this.store.getSshTunnelRecord(id)) {
          void this.connect(id).catch(() => {});
        }
      }, delayMs);
      state.reconnectTimer.unref?.();
    };

    // Without this check the readiness probe below would happily "connect" to whoever owns the port.
    const portErr = reservedAppPorts().has(rec.localPort)
      ? `Local SOCKS5 port ${rec.localPort} is used by DeepRoute itself; pick another port.`
      : !(await isLocalPortFree(rec.localPort))
        ? `Local SOCKS5 port 127.0.0.1:${rec.localPort} is already in use by another process.`
        : null;
    if (portErr) {
      state.status = 'error';
      state.lastError = portErr;
      this.store.updateSshTunnelStatus(id, 'error', portErr);
      if (!reservedAppPorts().has(rec.localPort)) scheduleReconnect();
      return this.toPublicProfile(this.store.getSshTunnelRecord(id)!);
    }

    let stderrBuf = '';
    let exitedEarly = false;

    const child = spawn(command, finalArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    state.child = child;
    state.pid = child.pid ?? null;

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < 2048) {
        stderrBuf += chunk.toString('utf8');
      }
    });

    child.once('error', (err) => {
      exitedEarly = true;
      if (!isCurrent()) return;
      const hint =
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? `Binary "${command}" is not installed on this host (install openssh-client${command === 'sshpass' ? ' and sshpass' : ''}).`
          : err.message;
      state.status = 'error';
      state.pid = null;
      state.child = null;
      state.lastError = hint;
      this.store.updateSshTunnelStatus(id, 'error', hint);
    });

    child.once('exit', (code, signal) => {
      exitedEarly = true;
      if (!isCurrent()) return;
      state.child = null;
      state.pid = null;
      if (state.manuallyStopped || this.stopping) {
        state.status = 'disconnected';
        state.lastError = null;
        this.store.updateSshTunnelStatus(id, 'disconnected', null);
        return;
      }

      const cleanedErr =
        stderrBuf.trim().split('\n').slice(-2).join(' | ').slice(0, 350) ||
        `SSH exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`;
      state.status = 'error';
      state.lastError = cleanedErr;
      this.store.updateSshTunnelStatus(id, 'error', cleanedErr);
      scheduleReconnect();
    });

    const ready = await waitTcpReady(
      rec.localPort,
      12_000,
      () => exitedEarly || !isCurrent() || state.manuallyStopped || this.stopping
    );

    // ssh can open the port and still die (auth/forwarding failure), so wait before trusting it.
    if (ready) await new Promise((resolve) => setTimeout(resolve, SSH_STABLE_MS));

    if (ready && !exitedEarly && isCurrent() && state.child) {
      state.status = 'connected';
      state.connectedAt = new Date().toISOString();
      state.lastError = null;
      state.reconnectCount = 0;
      this.store.updateSshTunnelStatus(id, 'connected', null);
    } else if (!exitedEarly && isCurrent() && !state.manuallyStopped) {
      // Timed out waiting for local SOCKS5 port -> kill hung ssh, keep auto-reconnect eligible
      const errMsg =
        stderrBuf.trim().slice(0, 350) ||
        `Timed out waiting for local SOCKS5 port 127.0.0.1:${rec.localPort}`;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore
      }
      state.status = 'error';
      state.lastError = errMsg;
      state.pid = null;
      state.child = null;
      this.store.updateSshTunnelStatus(id, 'error', errMsg);
      scheduleReconnect();
    }

    return this.toPublicProfile(this.store.getSshTunnelRecord(id)!);
  }

  public disconnect(id: string, removeKey = false): Promise<SshTunnelProfile | null> {
    return this.runSerialized(id, () => this.disconnectInternal(id, removeKey));
  }

  private async disconnectInternal(id: string, removeKey = false): Promise<SshTunnelProfile | null> {
    // Recorded before ssh is killed, so routing drops this exit straight away.
    this.store.updateSshTunnelStatus(id, 'disconnected', null);
    const active = this.tunnels.get(id);
    if (active) {
      active.manuallyStopped = true;
      if (active.reconnectTimer) {
        clearTimeout(active.reconnectTimer);
        active.reconnectTimer = null;
      }
      if (active.child) {
        const proc = active.child;
        active.child = null;
        active.pid = null;
        await new Promise<void>((resolve) => {
          let settled = false;
          const force = setTimeout(() => {
            try {
              proc.kill('SIGKILL');
            } catch {
              // Ignore
            }
            done();
          }, 1500);
          force.unref?.();
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(force);
            resolve();
          };
          proc.once('exit', done);
          try {
            proc.kill('SIGTERM');
          } catch {
            done();
          }
        });
      }
      active.status = 'disconnected';
      active.connectedAt = null;
      active.lastError = null;
    }

    if (removeKey) {
      this.removePrivateKeyFile(id);
      this.tunnels.delete(id);
    }

    const rec = this.store.getSshTunnelRecord(id);
    return rec ? this.toPublicProfile(rec) : null;
  }

  public async stopAll(): Promise<void> {
    this.stopping = true;
    const ids = Array.from(this.tunnels.keys());
    await Promise.all(ids.map((id) => this.disconnect(id, true)));
    this.tunnels.clear();
  }
}
