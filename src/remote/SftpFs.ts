import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import type { Client, ClientChannel, ConnectConfig, SFTPWrapper, Stats } from 'ssh2';
import {
  RemoteError, type EntryType, type Logger, type Prompter, type RemoteEntry, type RemoteFs,
  type RemoteStat, type ResolvedConfig,
} from '../types';
import { buildSshConfig, endpointLabel, type SecretSource } from './connectOptions';
import { connectError, errText, opError, type RemoteOp } from './errors';
import { describeIdentity, type HostIdentity, type HostKeyCheck } from './HostKeyVerifier';
import { ssh2 } from './ssh2lib';

const posix = path.posix;
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const STATUS_NO_SUCH_FILE = 2;
const STATUS_PERMISSION_DENIED = 3;
const HASH_BATCH = 200;
const EXEC_TIMEOUT_MS = 60000;

/** Single-quotes a string for a POSIX shell. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Parses `sha256sum` output into path -> hex. Handles escaped names (lines starting with "\"). */
export function parseSha256sum(out: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of out.split('\n')) {
    let line = raw.replace(/\r$/, '');
    let escaped = false;
    if (line.startsWith('\\')) {
      escaped = true;
      line = line.slice(1);
    }
    const m = /^([0-9a-fA-F]{64}) [ *](.*)$/.exec(line);
    if (!m) continue;
    let name = m[2];
    if (escaped) name = name.replace(/\\(\\|n|r)/g, (_x, c) => (c === 'n' ? '\n' : c === 'r' ? '\r' : '\\'));
    map.set(name, m[1].toLowerCase());
  }
  return map;
}

function typeOfMode(mode: number): EntryType {
  const t = mode & S_IFMT;
  if (t === S_IFDIR) return 'dir';
  if (t === S_IFLNK) return 'symlink';
  return 'file';
}

function cb<T>(fn: (done: (err: Error | null | undefined, v?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => fn((err, v) => (err ? reject(err) : resolve(v as T))));
}

/** One SSH connection (plus hops) with an SFTP channel. */
export class SftpFs implements RemoteFs {
  readonly protocol = 'sftp' as const;
  readonly reportsMode = true;
  private lost = false;
  private closing = false;
  private hashUnsupported = false;
  private closeListeners: Array<() => void> = [];
  /** The target server's key as checked at connect ("SHA256:... (ssh-ed25519), saved earlier"). */
  readonly serverIdentity?: string;

  /** Use SftpFs.connect; the constructor is public for tests. */
  constructor(
    private readonly cfg: ResolvedConfig,
    private readonly clients: Client[],
    private readonly sftp: SFTPWrapper,
    private readonly logger: Logger,
    identity?: HostIdentity,
  ) {
    if (identity) this.serverIdentity = describeIdentity(identity);
    for (const c of clients) {
      c.on('close', () => this.markLost());
      c.on('error', () => this.markLost());
    }
    sftp.on('close', () => this.markLost());
  }

  /** hostKeys checks the server key of the target and of every hop before logging in. */
  static async connect(cfg: ResolvedConfig, secrets: SecretSource, prompter: Prompter, logger: Logger,
    hostKeys: HostKeyCheck): Promise<SftpFs> {
    const configs = await buildSshConfig(cfg, secrets, prompter);
    const clients: Client[] = [];
    let identity: HostIdentity | undefined;
    try {
      for (let i = 0; i < configs.length; i++) {
        let c = configs[i];
        if (i > 0) c = { ...c, sock: await forward(clients[i - 1], c, cfg.connectTimeout) };
        const r = await connectClient(c, prompter, cfg.connectTimeout, hostKeys);
        clients.push(r.client);
        identity = r.identity;
      }
      const last = clients[clients.length - 1];
      const sftp = await cb<SFTPWrapper>((d) => last.sftp(d));
      logger.info(`Connected to ${endpointLabel(configs[configs.length - 1])} (SFTP${configs.length > 1 ? `, via ${configs.length - 1} hop(s)` : ''})`);
      return new SftpFs(cfg, clients, sftp, logger, identity);
    } catch (err) {
      for (const c of clients.reverse()) c.end();
      throw err;
    }
  }

  /** Called once when the connection drops (not after close()). */
  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  get isAlive(): boolean {
    return !this.lost && !this.closing;
  }

  private markLost(): void {
    if (this.lost) return;
    this.lost = true;
    if (!this.closing) for (const l of this.closeListeners) l();
  }

  private fail(op: RemoteOp, where: string, err: unknown): RemoteError {
    if (err instanceof RemoteError) return err;
    const code = (err as { code?: unknown })?.code;
    if (code === STATUS_NO_SUCH_FILE) return opError(op, where, 'NOT_FOUND');
    if (code === STATUS_PERMISSION_DENIED) return opError(op, where, 'PERMISSION');
    if (this.lost || this.closing || /no response|not connected|channel|closed/i.test(errText(err))) {
      return opError(op, where, 'CONNECT_FAILED');
    }
    return opError(op, where, 'UNKNOWN', errText(err));
  }

  private async call<T>(op: RemoteOp, where: string, fn: (done: (err: Error | null | undefined, v?: T) => void) => void): Promise<T> {
    if (!this.isAlive) throw opError(op, where, 'CONNECT_FAILED');
    try {
      return await cb<T>(fn);
    } catch (err) {
      throw this.fail(op, where, err);
    }
  }

  async list(dir: string): Promise<RemoteEntry[]> {
    const items = await this.call<Array<{ filename: string; attrs: Stats }>>('list', dir, (d) => this.sftp.readdir(dir, d));
    return items
      .filter((e) => e.filename !== '.' && e.filename !== '..')
      .map((e) => ({
        name: e.filename,
        type: typeOfMode(e.attrs.mode),
        size: e.attrs.size ?? 0,
        mtime: (e.attrs.mtime ?? 0) * 1000,
      }));
  }

  async stat(p: string): Promise<RemoteStat | undefined> {
    try {
      const st = await this.call<Stats>('stat', p, (d) => this.sftp.stat(p, d));
      return { type: typeOfMode(st.mode), size: st.size ?? 0, mtime: (st.mtime ?? 0) * 1000, mode: st.mode & 0o7777 };
    } catch (err) {
      if (err instanceof RemoteError && err.code === 'NOT_FOUND') return undefined;
      throw err;
    }
  }

  async download(remotePath: string, localPath: string): Promise<void> {
    await this.call<void>('download', remotePath, (d) => this.sftp.fastGet(remotePath, localPath, d));
  }

  async upload(localPath: string, remotePath: string): Promise<void> {
    await this.call<void>('upload', remotePath, (d) => this.sftp.fastPut(localPath, remotePath, d));
  }

  async mkdir(dir: string): Promise<void> {
    const d = posix.normalize(dir).replace(/(.)\/+$/, '$1');
    try {
      await this.call<void>('mkdir', d, (cbk) => this.sftp.mkdir(d, cbk));
      return;
    } catch (err) {
      const st = await this.stat(d);
      if (st?.type === 'dir') return;
      if (st) throw opError('mkdir', d, 'UNKNOWN', 'a file with that name exists');
      const parent = posix.dirname(d);
      if (parent === d || (err instanceof RemoteError && err.code !== 'NOT_FOUND' && err.code !== 'UNKNOWN')) throw err;
      await this.mkdir(parent);
    }
    try {
      await this.call<void>('mkdir', d, (cbk) => this.sftp.mkdir(d, cbk));
    } catch (err) {
      if ((await this.stat(d))?.type !== 'dir') throw err;
    }
  }

  async remove(p: string): Promise<void> {
    await this.call<void>('remove', p, (d) => this.sftp.unlink(p, d));
  }

  async removeDir(dir: string): Promise<void> {
    for (const e of await this.list(dir)) {
      const child = posix.join(dir, e.name);
      if (e.type === 'dir') await this.removeDir(child);
      else await this.remove(child);
    }
    await this.call<void>('removeDir', dir, (d) => this.sftp.rmdir(dir, d));
  }

  async rename(from: string, to: string): Promise<void> {
    const where = `${from} -> ${to}`;
    if (await this.posixRename(from, to, where)) return;
    try {
      await this.call<void>('rename', where, (d) => this.sftp.rename(from, to, d));
    } catch (err) {
      // Plain SFTP rename refuses to overwrite: remove the target, then try again.
      if (!(err instanceof RemoteError) || err.code !== 'UNKNOWN' || !(await this.stat(to))) throw err;
      await this.remove(to);
      await this.call<void>('rename', where, (d) => this.sftp.rename(from, to, d));
    }
  }

  /** posix-rename@openssh.com (atomic overwrite). False when the server lacks it. */
  private async posixRename(from: string, to: string, where: string): Promise<boolean> {
    let supported = true;
    await this.call<void>('rename', where, (d) => {
      try {
        this.sftp.ext_openssh_rename(from, to, d);
      } catch {
        supported = false; // thrown synchronously when not advertised
        d(undefined);
      }
    });
    return supported;
  }

  async chmod(p: string, mode: number): Promise<void> {
    await this.call<void>('chmod', p, (d) => this.sftp.chmod(p, mode, d));
  }

  async readText(p: string): Promise<string | undefined> {
    try {
      const buf = await this.call<Buffer>('readText', p, (d) => this.sftp.readFile(p, d));
      return buf.toString('utf8');
    } catch (err) {
      if (err instanceof RemoteError && err.code === 'NOT_FOUND') return undefined;
      throw err;
    }
  }

  async writeText(p: string, text: string): Promise<void> {
    await this.call<void>('writeText', p, (d) => this.sftp.writeFile(p, text, d));
  }

  async hashFiles(paths: string[]): Promise<Map<string, string> | undefined> {
    if (this.cfg.remoteHash === 'off' || this.hashUnsupported) return undefined;
    const out = new Map<string, string>();
    for (let i = 0; i < paths.length; i += HASH_BATCH) {
      const batch = paths.slice(i, i + HASH_BATCH);
      const res = await this.exec(`sha256sum -- ${batch.map(shellQuote).join(' ')}`);
      const parsed = res ? parseSha256sum(res.stdout) : undefined;
      const usable = res && parsed && (res.code === 0 || parsed.size > 0 || /no such file/i.test(res.stderr));
      if (!usable) {
        this.hashUnsupported = true;
        this.logger.info(`Server ${this.cfg.host} cannot give file hashes (sha256sum); comparing by size and time instead.`);
        return undefined;
      }
      for (const p of batch) {
        const h = parsed.get(p);
        if (h) out.set(p, h);
      }
    }
    return out;
  }

  /** Runs a command; undefined when exec is refused, fails or hangs. */
  private exec(command: string): Promise<{ code: number | undefined; stdout: string; stderr: string } | undefined> {
    const client = this.clients[this.clients.length - 1];
    return new Promise((resolve) => {
      let settled = false;
      const done = (v: { code: number | undefined; stdout: string; stderr: string } | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => done(undefined), EXEC_TIMEOUT_MS);
      try {
        client.exec(command, (err: Error | undefined, stream: ClientChannel) => {
          if (err) return done(undefined);
          let stdout = '';
          let stderr = '';
          let code: number | undefined;
          stream.on('data', (b: Buffer) => { stdout += b.toString('utf8'); });
          stream.stderr.on('data', (b: Buffer) => { stderr += b.toString('utf8'); });
          stream.on('exit', (c: number | null) => { code = c ?? undefined; });
          stream.on('close', () => done({ code, stdout, stderr }));
          stream.on('error', () => done(undefined));
          stream.end(); // EOF on stdin, so sftp-only shells exit instead of waiting
        });
      } catch {
        done(undefined);
      }
    });
  }

  async serverNow(probeDir: string): Promise<number | undefined> {
    const probe = posix.join(probeDir, `.sftp-clock-${randomBytes(6).toString('hex')}`);
    try {
      await this.writeText(probe, '');
      const st = await this.stat(probe);
      return st?.mtime;
    } catch {
      return undefined;
    } finally {
      await this.remove(probe).catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    try { this.sftp.end(); } catch { /* already closed */ }
    for (const c of [...this.clients].reverse()) c.end();
  }
}

/** Opens a tunnel through `via` to the next endpoint. */
function forward(via: Client, to: ConnectConfig, timeoutMs: number): Promise<ClientChannel> {
  const where = endpointLabel(to);
  return new Promise((resolve, reject) => {
    via.forwardOut('127.0.0.1', 0, to.host ?? '', to.port ?? 22, (err, stream) => {
      if (err) reject(connectError(err, where, timeoutMs));
      else resolve(stream);
    });
  });
}

/**
 * Connects one ssh2 Client; maps failures to RemoteError. The server key is checked through hostKeys
 * before any password or key is sent. While a trust question is open, ssh2's handshake timer is paused
 * (the user may take longer than connectTimeout to read it) and restarted after the answer.
 */
function connectClient(c: ConnectConfig, prompter: Prompter, timeoutMs: number,
  hostKeys: HostKeyCheck): Promise<{ client: Client; identity?: HostIdentity }> {
  const where = endpointLabel(c);
  const client = new ssh2.Client();
  let identity: HostIdentity | undefined;
  let hostKeyError: RemoteError | undefined;
  let paused = false;
  let ownTimer: NodeJS.Timeout | undefined;
  const pauseTimer = (): void => {
    paused = true;
    // ssh2 keeps its handshake timer private; clearing it is the only way to wait for the user.
    clearTimeout((client as unknown as { _readyTimeout?: NodeJS.Timeout })._readyTimeout);
  };
  const restartTimer = (): void => {
    if (!paused || timeoutMs <= 0) return;
    ownTimer = setTimeout(() => {
      client.emit('error', Object.assign(new Error('Timed out while waiting for handshake'), { level: 'client-timeout' }));
      client.end();
    }, timeoutMs);
  };
  const verifyHost = (key: Buffer, verify: (ok: boolean) => void): void => {
    hostKeys.verify(c.host ?? '', c.port ?? 22, key, { beforePrompt: pauseTimer }).then(
      (id) => { identity = id; restartTimer(); verify(true); },
      (err) => {
        hostKeyError = err instanceof RemoteError ? err : new RemoteError('UNKNOWN', `Could not check the identity of ${where}: ${errText(err)}`);
        verify(false);
      },
    );
  };
  let cancelled = false;
  let usedPassword = false;
  client.on('keyboard-interactive', (name, _instructions, _lang, prompts, finish) => {
    void (async () => {
      // A single hidden prompt is usually the password: answer it once from the config.
      if (prompts.length === 1 && !prompts[0].echo && c.password && !usedPassword) {
        usedPassword = true;
        return finish([c.password]);
      }
      const answers: string[] = [];
      for (const p of prompts) {
        const a = await prompter.askSecret(name || `Login to ${where}`, p.prompt.trim() || 'Password');
        if (a === undefined) {
          cancelled = true;
          return finish([]);
        }
        answers.push(a);
      }
      finish(answers);
    })();
  });
  return new Promise((resolve, reject) => {
    let ready = false;
    let failed = false;
    client.once('ready', () => { ready = true; clearTimeout(ownTimer); resolve({ client, identity }); });
    // Kept for the client's whole life: a late socket error must never go unhandled.
    client.on('error', (err: Error & { level?: string }) => {
      if (ready || failed) return;
      failed = true;
      clearTimeout(ownTimer);
      client.end();
      if (hostKeyError) reject(hostKeyError);
      else if (cancelled) reject(new RemoteError('CANCELLED', `Login to ${where} cancelled`));
      // By level first: ssh2's handshake timeout says "...waiting for handshake" but is a TIMEOUT (retried), not a refusal.
      else if (err.level === 'client-timeout') reject(connectError(err, where, timeoutMs));
      else if (err.level === 'client-authentication') {
        reject(new RemoteError('AUTH_FAILED', `Login failed for ${where}: wrong user name, password or key`));
      } else if (err.level === 'protocol' || err.level === 'handshake' || /handshake|algorithm/i.test(err.message)) {
        reject(new RemoteError('UNKNOWN', `Could not connect to ${where}: SSH handshake failed (${err.message})`));
      } else reject(connectError(err, where, timeoutMs));
    });
    client.once('close', () => {
      clearTimeout(ownTimer);
      if (hostKeyError) reject(hostKeyError);
      else if (!ready) reject(new RemoteError('CONNECT_FAILED', `Could not connect to ${where}: the server closed the connection`));
    });
    try {
      client.connect({ ...c, hostVerifier: verifyHost });
    } catch (err) {
      reject(new RemoteError('UNKNOWN', `Could not connect to ${where}: ${errText(err)}`));
    }
  });
}
