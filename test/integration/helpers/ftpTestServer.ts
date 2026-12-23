/**
 * A small FTP / FTPS (explicit TLS, "AUTH TLS") server for integration tests, built on ftp-srv:
 * 127.0.0.1, a free control port, passive data ports in a small range, files in a temp folder,
 * one user name and password. The FTPS variant uses a self-signed certificate made at start-up.
 * Dev-only: see docs/TESTING.md for how to remove ftp-srv and these tests.
 */
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileSystem, FtpSrv } from 'ftp-srv';
import { makeSelfSignedCert } from './selfSignedCert';

export interface FtpTestServerOptions {
  username?: string;
  password?: string;
  /** Offer explicit TLS (AUTH TLS) with a self-signed certificate. */
  tls?: boolean;
}

/** ftp-srv logs through bunyan to stdout by default; tests stay quiet. */
class SilentLog {
  trace(): void {}
  debug(): void {}
  info(): void {}
  warn(): void {}
  error(): void {}
  fatal(): void {}
  child(): SilentLog { return this; }
}

/**
 * ftp-srv's own file system, with two fixes so it answers like real servers do:
 * - STOR into a missing folder is refused up front with "550 No such file or directory" (ftp-srv would
 *   open the data connection, fail to create the file and reset the socket);
 * - its clean-up after a failed write deletes a file that was never made, without catching the error
 *   (an unhandled rejection in the test run).
 */
class TestFileSystem extends FileSystem {
  write(fileName: string, opts?: { append?: boolean; start?: unknown }): { stream: NodeJS.WritableStream; clientPath: string } {
    const { fsPath } = (this as unknown as { _resolvePath(p: string): { fsPath: string } })._resolvePath(fileName);
    if (!existsSync(path.dirname(fsPath))) throw new Error(`${fileName}: No such file or directory`);
    const res = super.write(fileName, opts) as { stream: NodeJS.WritableStream; clientPath: string };
    res.stream.removeAllListeners('error');
    res.stream.once('error', () => { void fs.unlink(fsPath).catch(() => undefined); });
    return res;
  }
}

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGQUIT'] as const;

/** Finds `count` free ports in a row, starting at a random place, so parallel test files don't collide. */
async function freePortRange(count: number): Promise<number> {
  const free = (port: number) => new Promise<boolean>((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    const start = 40000 + Math.floor(Math.random() * 20000);
    let ok = true;
    for (let p = start; p < start + count && ok; p++) ok = await free(p);
    if (ok) return start;
  }
  throw new Error('no free passive port range for the FTP test server');
}

export class FtpTestServer {
  readonly host = '127.0.0.1';
  readonly username: string;
  readonly password: string;
  /** Login attempts with a wrong user name or password. */
  readonly stats = { logins: 0, authFailures: 0 };

  private constructor(
    private readonly server: FtpSrv,
    readonly port: number,
    readonly root: string,
    readonly secure: boolean,
    private readonly ownSignalListeners: Array<{ signal: string; fn: (...a: unknown[]) => void }>,
    opts: Required<Pick<FtpTestServerOptions, 'username' | 'password'>>,
  ) {
    this.username = opts.username;
    this.password = opts.password;
  }

  static async start(opts: FtpTestServerOptions = {}): Promise<FtpTestServer> {
    const username = opts.username ?? 'tester';
    const password = opts.password ?? 'test-password';
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-test-'));
    const pasvMin = await freePortRange(8);
    // ftp-srv adds SIGINT/SIGTERM handlers that call process.exit; take them off again on close.
    const before = new Map(SIGNALS.map((s) => [s, new Set(process.listeners(s))]));
    const server = new FtpSrv({
      url: 'ftp://127.0.0.1:0',
      pasv_url: '127.0.0.1',
      pasv_min: pasvMin,
      pasv_max: pasvMin + 7,
      anonymous: false,
      greeting: 'SFTP Sync Safe test server',
      tls: opts.tls ? makeSelfSignedCert() : false,
      log: new SilentLog(),
    });
    const added = SIGNALS.flatMap((signal) => process.listeners(signal)
      .filter((fn) => !before.get(signal)!.has(fn))
      .map((fn) => ({ signal, fn: fn as (...a: unknown[]) => void })));
    await server.listen();
    const port = ((server as unknown as { server: net.Server }).server.address() as net.AddressInfo).port;
    const srv = new FtpTestServer(server, port, root, !!opts.tls, added, { username, password });
    server.on('login', ({ connection, username: u, password: p }, resolve, reject) => {
      srv.stats.logins++;
      if (u === username && p === password) return resolve({ fs: new TestFileSystem(connection, { root, cwd: '/' }) });
      srv.stats.authFailures++;
      reject(new Error('Login incorrect'));
    });
    // A client hanging up mid-transfer is normal in tests (cancel, drop); don't let it surface as unhandled.
    server.on('client-error', () => undefined);
    return srv;
  }

  /** Local path for a remote path. */
  local(remote: string): string {
    const clean = path.posix.resolve('/', remote).split('/').filter(Boolean);
    return path.join(this.root, ...clean);
  }

  /** Writes a file on the "server" directly (bypasses FTP). */
  async put(remote: string, text: string): Promise<void> {
    const p = this.local(remote);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, text);
  }

  /** Empties the server's folder. */
  async clear(): Promise<void> {
    await fs.rm(this.root, { recursive: true, force: true });
    await fs.mkdir(this.root, { recursive: true });
  }

  async close(): Promise<void> {
    await this.server.close();
    for (const { signal, fn } of this.ownSignalListeners) process.removeListener(signal, fn);
    await fs.rm(this.root, { recursive: true, force: true });
  }
}
