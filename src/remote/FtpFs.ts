import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as ftp from 'basic-ftp';
import type { AccessOptions, FileInfo } from 'basic-ftp';
import {
  RemoteError, type EntryType, type Logger, type Prompter, type RemoteEntry, type RemoteFs,
  type RemoteStat, type ResolvedConfig,
} from '../types';
import { endpointLabel, type SecretSource } from './connectOptions';
import { connectError, errText, netCode, opError, type RemoteOp } from './errors';

const posix = path.posix;

/** The part of basic-ftp's Client that FtpFs uses (lets tests pass a fake). */
export interface FtpClientLike {
  readonly closed: boolean;
  access(options: AccessOptions): Promise<unknown>;
  list(path?: string): Promise<FileInfo[]>;
  size(path: string): Promise<number>;
  lastMod(path: string): Promise<Date>;
  downloadTo(destination: Writable | string, fromRemotePath: string): Promise<unknown>;
  uploadFrom(source: Readable | string, toRemotePath: string): Promise<unknown>;
  ensureDir(remoteDirPath: string): Promise<void>;
  remove(path: string): Promise<unknown>;
  removeDir(remoteDirPath: string): Promise<void>;
  rename(srcPath: string, destPath: string): Promise<unknown>;
  /** Raw command (SITE CHMOD, and CWD to tell folders from files). */
  send(command: string): Promise<unknown>;
  close(): void;
}

export type FtpClientFactory = (timeoutMs: number) => FtpClientLike;

const defaultClientFactory: FtpClientFactory = (t) => new ftp.Client(t);

function typeOf(info: FileInfo): EntryType {
  if (info.type === ftp.FileType.Directory) return 'dir';
  if (info.type === ftp.FileType.SymbolicLink) return 'symlink';
  return 'file';
}

/** basic-ftp access options for a config (password already resolved). */
export function ftpAccessOptions(cfg: ResolvedConfig, password: string | undefined): AccessOptions {
  // basic-ftp has no "TLS on the control channel only"; "control" uses explicit TLS for both.
  const secure = cfg.secure === 'control' ? true : cfg.secure;
  return {
    host: cfg.host,
    port: cfg.port,
    user: cfg.username,
    password,
    secure,
    secureOptions: cfg.secureOptions as AccessOptions['secureOptions'],
  };
}

/** One FTP(S) control connection. basic-ftp runs one command at a time, so calls are serialised. */
export class FtpFs implements RemoteFs {
  readonly protocol = 'ftp' as const;
  private chain: Promise<unknown> = Promise.resolve();
  private closing = false;
  private mdtmWorks = true;

  constructor(private readonly client: FtpClientLike, private readonly cfg: ResolvedConfig, private readonly logger: Logger) {}

  static async connect(cfg: ResolvedConfig, secrets: SecretSource, prompter: Prompter, logger: Logger,
    makeClient: FtpClientFactory = defaultClientFactory): Promise<FtpFs> {
    const where = endpointLabel(cfg);
    let password = await secrets.password(cfg);
    const anonymous = !cfg.username || cfg.username === 'anonymous';
    if (password === undefined && !anonymous) {
      password = await prompter.askSecret('FTP password', `Password for ${where}`);
      if (password === undefined) throw new RemoteError('CANCELLED', 'Connect cancelled: no password given');
    }
    if (cfg.secure === 'control') logger.warn('FTP "secure": "control" is not supported here; using full explicit TLS.');
    // basic-ftp checks the server's TLS certificate by default; only the user's own secureOptions can turn that off.
    if (cfg.secure && (cfg.secureOptions as { rejectUnauthorized?: unknown } | undefined)?.rejectUnauthorized === false) {
      logger.warn(`${where}: "secureOptions.rejectUnauthorized" is false, so the server's certificate is not checked and the connection could be intercepted.`);
    }
    const client = makeClient(cfg.connectTimeout);
    try {
      await client.access(ftpAccessOptions(cfg, password));
    } catch (err) {
      client.close();
      const code = (err as { code?: unknown }).code;
      if (code === 530) throw new RemoteError('AUTH_FAILED', `Login failed for ${where}: wrong user name or password`);
      if (/certificate|self.signed|tls|ssl/i.test(errText(err)) && !netCode(err)) {
        throw new RemoteError('UNKNOWN', `Could not connect to ${where}: secure connection failed (${errText(err)})`);
      }
      throw connectError(err, where, cfg.connectTimeout);
    }
    logger.info(`Connected to ${where} (FTP${cfg.secure ? 'S' : ''})`);
    return new FtpFs(client, cfg, logger);
  }

  get isAlive(): boolean {
    return !this.closing && !this.client.closed;
  }

  private map(op: RemoteOp, where: string, err: unknown): RemoteError {
    if (err instanceof RemoteError) return err;
    const code = (err as { code?: unknown })?.code;
    const msg = errText(err);
    if (typeof code === 'number') {
      if (code === 530) return opError(op, where, 'AUTH_FAILED');
      if (code === 421 || code === 425 || code === 426) return opError(op, where, 'CONNECT_FAILED');
      if (code === 550 || code === 553 || code === 450) {
        return opError(op, where, /permission|denied|access|not allowed/i.test(msg) ? 'PERMISSION' : 'NOT_FOUND');
      }
      // Some servers use other codes (451, 501) for a missing path; the reply text still says so.
      if (code >= 400 && /no such file|not found|does not exist|ENOENT/i.test(msg)) return opError(op, where, 'NOT_FOUND');
      return opError(op, where, 'UNKNOWN', msg);
    }
    if (/time(d)? ?out/i.test(msg)) return opError(op, where, 'TIMEOUT');
    if (netCode(err) || this.client.closed || /closed|socket/i.test(msg)) return opError(op, where, 'CONNECT_FAILED');
    return opError(op, where, 'UNKNOWN', msg);
  }

  /** Runs one client task after the previous one; maps errors. */
  private task<T>(op: RemoteOp, where: string, fn: () => Promise<T>): Promise<T> {
    const run = async () => {
      if (!this.isAlive) throw opError(op, where, 'CONNECT_FAILED');
      try {
        return await fn();
      } catch (err) {
        throw this.map(op, where, err);
      }
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  async list(dir: string): Promise<RemoteEntry[]> {
    const items = (await this.task('list', dir, () => this.client.list(dir))).filter((i) => i.name !== '.' && i.name !== '..');
    const entries: RemoteEntry[] = [];
    for (const i of items) {
      const type = typeOf(i);
      let mtime = i.modifiedAt ? i.modifiedAt.getTime() : 0;
      // Plain LIST (servers without MLSD) carries no usable time, but stat() and the transfer records use MDTM.
      // Read MDTM here too, so a listing and a stat of the same file agree and compares don't see false changes.
      if (!i.modifiedAt && type === 'file') mtime = await this.fileTime(posix.join(dir, i.name));
      entries.push({ name: i.name, type, size: i.size, mtime });
    }
    return entries;
  }

  /** MDTM in ms; 0 when the server can't tell (after the first "not supported", it isn't asked again). */
  private async fileTime(p: string): Promise<number> {
    if (!this.mdtmWorks) return 0;
    try {
      return (await this.task('stat', p, () => this.client.lastMod(p))).getTime();
    } catch (err) {
      if (err instanceof RemoteError && (err.code === 'CONNECT_FAILED' || err.code === 'TIMEOUT')) throw err;
      if (err instanceof RemoteError && err.code === 'UNKNOWN') this.mdtmWorks = false;
      return 0;
    }
  }

  async stat(p: string): Promise<RemoteStat | undefined> {
    const target = posix.normalize(p);
    if (target === '/') return { type: 'dir', size: 0, mtime: 0 };
    // A folder first: some servers answer SIZE for folders too (e.g. 4096 on Linux), which would look like a file.
    // A folder's time is never compared, so it isn't fetched (that would mean listing the whole parent).
    if (await this.isDir(target)) return { type: 'dir', size: 0, mtime: 0 };
    // Files: SIZE + MDTM.
    try {
      const size = await this.task('stat', target, () => this.client.size(target));
      const mtime = await this.fileTime(target);
      return { type: 'file', size, mtime };
    } catch (err) {
      if (err instanceof RemoteError && (err.code === 'CONNECT_FAILED' || err.code === 'TIMEOUT')) throw err;
    }
    // Links, or servers without SIZE: look in the parent listing.
    const e = await this.entryInParent(target);
    return e ? { type: e.type, size: e.size, mtime: e.mtime } : undefined;
  }

  /** True when the server can change into the path (CWD), i.e. it is a folder. Goes back to / afterwards. */
  private async isDir(target: string): Promise<boolean> {
    try {
      await this.task('stat', target, () => this.client.send(`CWD ${target}`));
    } catch (err) {
      if (err instanceof RemoteError && (err.code === 'CONNECT_FAILED' || err.code === 'TIMEOUT')) throw err;
      return false;
    }
    // Paths here are always absolute, so the working folder doesn't matter; reset it anyway.
    await this.task('stat', '/', () => this.client.send('CWD /')).catch(() => undefined);
    return true;
  }

  /** The path's entry in its parent folder's listing, or undefined when either is missing. */
  private async entryInParent(target: string): Promise<RemoteEntry | undefined> {
    let entries: RemoteEntry[];
    try {
      entries = await this.list(posix.dirname(target));
    } catch (err) {
      if (err instanceof RemoteError && err.code === 'NOT_FOUND') return undefined;
      throw err;
    }
    return entries.find((x) => x.name === posix.basename(target));
  }

  async download(remotePath: string, localPath: string): Promise<void> {
    await this.task('download', remotePath, () => this.client.downloadTo(localPath, remotePath));
  }

  async upload(localPath: string, remotePath: string): Promise<void> {
    try {
      await this.task('upload', remotePath, () => this.client.uploadFrom(localPath, remotePath));
    } catch (err) {
      // Servers answer 553/550 for a missing folder too; tell the caller NOT_FOUND so it can mkdir and retry.
      if (err instanceof RemoteError && (err.code === 'PERMISSION' || err.code === 'NOT_FOUND')) {
        const parent = await this.stat(posix.dirname(remotePath)).catch(() => undefined);
        if (!parent) throw opError('upload', remotePath, 'NOT_FOUND');
      }
      throw err;
    }
  }

  async mkdir(dir: string): Promise<void> {
    await this.task('mkdir', dir, () => this.client.ensureDir(dir));
  }

  async remove(p: string): Promise<void> {
    await this.task('remove', p, () => this.client.remove(p));
  }

  async removeDir(dir: string): Promise<void> {
    await this.task('removeDir', dir, () => this.client.removeDir(dir));
  }

  async rename(from: string, to: string): Promise<void> {
    const where = `${from} -> ${to}`;
    try {
      await this.task('rename', where, () => this.client.rename(from, to));
    } catch (err) {
      if (!(err instanceof RemoteError) || err.code === 'CONNECT_FAILED' || err.code === 'TIMEOUT') throw err;
      if (!(await this.stat(to))) throw err;
      await this.remove(to);
      await this.task('rename', where, () => this.client.rename(from, to));
    }
  }

  async readText(p: string): Promise<string | undefined> {
    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, done) { chunks.push(chunk); done(); },
    });
    try {
      await this.task('readText', p, () => this.client.downloadTo(sink, p));
    } catch (err) {
      if (err instanceof RemoteError && err.code === 'NOT_FOUND') return undefined;
      throw err;
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async writeText(p: string, text: string): Promise<void> {
    await this.task('writeText', p, () => this.client.uploadFrom(Readable.from([Buffer.from(text, 'utf8')]), p));
  }

  /** `SITE CHMOD <octal> <path>`; many servers support it, some refuse (the caller warns, never fails). */
  async chmod(p: string, mode: number): Promise<void> {
    const octal = mode.toString(8).padStart(3, '0');
    await this.task('chmod', p, () => this.client.send(`SITE CHMOD ${octal} ${p}`));
  }

  /** FTP has no way to hash on the server. */
  async hashFiles(): Promise<Map<string, string> | undefined> {
    return undefined;
  }

  async serverNow(probeDir: string): Promise<number | undefined> {
    const probe = posix.join(probeDir, `.sftp-clock-${randomBytes(6).toString('hex')}`);
    try {
      await this.writeText(probe, '');
      const d = await this.task('clock', probe, () => this.client.lastMod(probe));
      return d.getTime();
    } catch {
      return undefined;
    } finally {
      await this.remove(probe).catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.client.close();
    this.logger.info(`Closed FTP connection to ${this.cfg.host}`);
  }
}
