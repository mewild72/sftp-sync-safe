/**
 * A small SSH/SFTP server for integration tests: 127.0.0.1, random port, files in a temp folder.
 * Auth: password, publickey, keyboard-interactive. Exec answers `sha256sum`. Direct-tcpip for hop tests.
 * SETSTAT/FSETSTAT with a mode are remembered per path (Windows can't store POSIX modes) and reported by STAT.
 */
import { createHash } from 'node:crypto';
import { constants as fsc, type Stats as FsStats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Attributes, AuthContext, Connection, ParsedKey, ServerChannel, SFTPWrapper } from 'ssh2';
import { ssh2 } from '../../../src/remote/ssh2lib';

const { STATUS_CODE } = ssh2.utils.sftp;

export interface SftpTestServerOptions {
  username?: string;
  password?: string;
  /** Answer `sha256sum` over exec (default true). */
  sha256?: boolean;
  /** Refuse exec entirely (like an sftp-only account). */
  noExec?: boolean;
  /** Listen on this port (default: a free one). Used to restart "the same server" with a new key. */
  port?: number;
  /** Host private key (OpenSSH text). Default: a new ed25519 key. */
  hostKey?: string;
}

export interface SftpTestServer {
  host: string;
  port: number;
  root: string;
  username: string;
  password: string;
  /** OpenSSH private key text for publickey auth (unencrypted). */
  clientKey: string;
  /** Same public key, encrypted private part with `keyPassphrase`. */
  encryptedClientKey: string;
  keyPassphrase: string;
  /** The server's host private key (pass to a restart to keep the same identity). */
  hostKey: string;
  /** The server's public host key blob (SSH wire format), as clients see it. */
  hostKeyBlob: Buffer;
  /** Counters for tests. */
  stats: { connections: number; execs: number; tcpip: number; authFailures: number; chmods: number };
  /** Local path for a remote path. */
  local(remote: string): string;
  /** Mode bits last set over SFTP on a remote path (undefined = never set since it was created). */
  modeOf(remote: string): number | undefined;
  /** Drops every client connection (simulates a network cut). */
  dropAll(): void;
  close(): Promise<void>;
}

type Handle = { kind: 'file'; fh: fs.FileHandle } | { kind: 'dir'; path: string; done: boolean };

function attrsOf(st: FsStats, setMode?: number): Attributes {
  return {
    mode: setMode === undefined ? st.mode : (st.mode & ~0o7777) | setMode,
    uid: 0,
    gid: 0,
    size: st.size,
    atime: Math.floor(st.atimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000),
  };
}

function statusOf(err: unknown): number {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return STATUS_CODE.NO_SUCH_FILE;
  if (code === 'EACCES' || code === 'EPERM') return STATUS_CODE.PERMISSION_DENIED;
  return STATUS_CODE.FAILURE;
}

/** Splits `sha256sum -- 'a' 'b'` into its single-quoted arguments. */
function parseQuotedArgs(s: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    while (s[i] === ' ') i++;
    if (i >= s.length) break;
    let arg = '';
    while (i < s.length && s[i] !== ' ') {
      if (s[i] === "'") {
        const end = s.indexOf("'", i + 1);
        arg += s.slice(i + 1, end);
        i = end + 1;
      } else if (s[i] === '\\') {
        arg += s[i + 1];
        i += 2;
      } else {
        arg += s[i++];
      }
    }
    out.push(arg);
  }
  return out;
}

export async function startSftpTestServer(opts: SftpTestServerOptions = {}): Promise<SftpTestServer> {
  const username = opts.username ?? 'tester';
  const password = opts.password ?? 'test-password';
  const keyPassphrase = 'test-passphrase';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-test-'));
  const hostKey = opts.hostKey ?? ssh2.utils.generateKeyPairSync('ed25519').private;
  const hostKeyBlob = (ssh2.utils.parseKey(hostKey) as ParsedKey).getPublicSSH();
  const client = ssh2.utils.generateKeyPairSync('ed25519');
  const encrypted = ssh2.utils.generateKeyPairSync('ed25519', { passphrase: keyPassphrase, cipher: 'aes256-ctr', rounds: 4 });
  const allowedKeys = [client.public, encrypted.public].map((k) => ssh2.utils.parseKey(k) as ParsedKey);
  const stats = { connections: 0, execs: 0, tcpip: 0, authFailures: 0, chmods: 0 };
  /** local path -> mode set by SETSTAT/FSETSTAT. */
  const modes = new Map<string, number>();
  const handlePaths = new WeakMap<fs.FileHandle, string>();
  const conns = new Set<Connection>();
  const sockets = new Set<net.Socket>();

  const local = (remote: string): string => {
    const clean = path.posix.resolve('/', remote).split('/').filter(Boolean);
    return path.join(root, ...clean);
  };

  const checkAuth = (ctx: AuthContext): void => {
    if (ctx.username !== username) { stats.authFailures++; return ctx.reject(); }
    switch (ctx.method) {
      case 'password':
        if (ctx.password === password) return ctx.accept();
        stats.authFailures++;
        return ctx.reject();
      case 'publickey': {
        const key = allowedKeys.find((k) => k.type === ctx.key.algo && k.getPublicSSH().equals(ctx.key.data));
        if (!key) { stats.authFailures++; return ctx.reject(); }
        if (!ctx.signature) return ctx.accept();
        return key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true ? ctx.accept() : ctx.reject();
      }
      case 'keyboard-interactive':
        return ctx.prompt([{ prompt: 'Password: ', echo: false }], 'Test login', (answers) => {
          if (answers[0] === password) ctx.accept();
          else { stats.authFailures++; ctx.reject(); }
        });
      default:
        return ctx.reject(['password', 'publickey', 'keyboard-interactive']);
    }
  };

  const serveSftp = (sftp: SFTPWrapper): void => {
    const handles = new Map<number, Handle>();
    let nextId = 1;
    const newHandle = (h: Handle): Buffer => {
      const id = nextId++;
      handles.set(id, h);
      const b = Buffer.alloc(4);
      b.writeUInt32BE(id);
      return b;
    };
    const get = (b: Buffer): Handle | undefined => (b.length === 4 ? handles.get(b.readUInt32BE()) : undefined);
    const ok = (id: number) => sftp.status(id, STATUS_CODE.OK);
    const fail = (id: number, err: unknown) => sftp.status(id, statusOf(err));
    const wrap = (id: number, fn: () => Promise<void>) => { fn().catch((e) => fail(id, e)); };
    const setAttrs = async (p: string | fs.FileHandle, a: Attributes) => {
      if (typeof p === 'string') await fs.stat(p); // missing path -> NO_SUCH_FILE
      if (a.mode !== undefined) {
        stats.chmods++;
        const at = typeof p === 'string' ? p : handlePaths.get(p);
        if (at) modes.set(at, a.mode & 0o7777);
      }
      if (a.mtime !== undefined && a.atime !== undefined) {
        if (typeof p === 'string') await fs.utimes(p, a.atime, a.mtime);
        else await p.utimes(a.atime, a.mtime);
      }
    };

    sftp.on('OPEN', (id, filename, flags) => wrap(id, async () => {
      const mode = ssh2.utils.sftp.flagsToString(flags);
      if (!mode) return void sftp.status(id, STATUS_CODE.OP_UNSUPPORTED);
      const exists = await fs.access(local(filename), fsc.F_OK).then(() => true, () => false);
      if (!exists) modes.delete(local(filename));
      const fh = await fs.open(local(filename), mode);
      handlePaths.set(fh, local(filename));
      sftp.handle(id, newHandle({ kind: 'file', fh }));
    }));
    sftp.on('READ', (id, hb, offset, len) => wrap(id, async () => {
      const h = get(hb);
      if (h?.kind !== 'file') return void sftp.status(id, STATUS_CODE.FAILURE);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await h.fh.read(buf, 0, len, offset);
      if (bytesRead === 0) sftp.status(id, STATUS_CODE.EOF);
      else sftp.data(id, buf.subarray(0, bytesRead));
    }));
    sftp.on('WRITE', (id, hb, offset, data) => wrap(id, async () => {
      const h = get(hb);
      if (h?.kind !== 'file') return void sftp.status(id, STATUS_CODE.FAILURE);
      await h.fh.write(data, 0, data.length, offset);
      ok(id);
    }));
    sftp.on('CLOSE', (id, hb) => wrap(id, async () => {
      const h = get(hb);
      if (!h) return void sftp.status(id, STATUS_CODE.FAILURE);
      handles.delete(hb.readUInt32BE());
      if (h.kind === 'file') await h.fh.close();
      ok(id);
    }));
    sftp.on('FSTAT', (id, hb) => wrap(id, async () => {
      const h = get(hb);
      if (h?.kind !== 'file') return void sftp.status(id, STATUS_CODE.FAILURE);
      sftp.attrs(id, attrsOf(await h.fh.stat(), modes.get(handlePaths.get(h.fh) ?? '')));
    }));
    sftp.on('FSETSTAT', (id, hb, attrs) => wrap(id, async () => {
      const h = get(hb);
      if (h?.kind !== 'file') return void sftp.status(id, STATUS_CODE.FAILURE);
      await setAttrs(h.fh, attrs);
      ok(id);
    }));
    sftp.on('STAT', (id, p) => wrap(id, async () => { sftp.attrs(id, attrsOf(await fs.stat(local(p)), modes.get(local(p)))); }));
    sftp.on('LSTAT', (id, p) => wrap(id, async () => { sftp.attrs(id, attrsOf(await fs.lstat(local(p)), modes.get(local(p)))); }));
    sftp.on('SETSTAT', (id, p, attrs) => wrap(id, async () => { await setAttrs(local(p), attrs); ok(id); }));
    sftp.on('OPENDIR', (id, p) => wrap(id, async () => {
      const st = await fs.stat(local(p));
      if (!st.isDirectory()) return void sftp.status(id, STATUS_CODE.FAILURE);
      sftp.handle(id, newHandle({ kind: 'dir', path: local(p), done: false }));
    }));
    sftp.on('READDIR', (id, hb) => wrap(id, async () => {
      const h = get(hb);
      if (h?.kind !== 'dir') return void sftp.status(id, STATUS_CODE.FAILURE);
      if (h.done) return void sftp.status(id, STATUS_CODE.EOF);
      h.done = true;
      const names = await fs.readdir(h.path);
      const entries = await Promise.all(names.map(async (n) => {
        const st = await fs.lstat(path.join(h.path, n));
        const longname = `${st.isDirectory() ? 'd' : '-'}rw-r--r-- 1 u g ${st.size} Jan 1 00:00 ${n}`;
        return { filename: n, longname, attrs: attrsOf(st, modes.get(path.join(h.path, n))) };
      }));
      if (entries.length === 0) sftp.status(id, STATUS_CODE.EOF);
      else sftp.name(id, entries);
    }));
    sftp.on('MKDIR', (id, p) => wrap(id, async () => { await fs.mkdir(local(p)); modes.delete(local(p)); ok(id); }));
    sftp.on('RMDIR', (id, p) => wrap(id, async () => { await fs.rmdir(local(p)); ok(id); }));
    sftp.on('REMOVE', (id, p) => wrap(id, async () => { await fs.unlink(local(p)); modes.delete(local(p)); ok(id); }));
    /** A rename carries the remembered mode with the file. */
    const moveMode = (from: string, to: string) => {
      const m = modes.get(from);
      modes.delete(from);
      if (m === undefined) modes.delete(to); else modes.set(to, m);
    };
    sftp.on('RENAME', (id, from, to) => wrap(id, async () => {
      // SFTP v3: plain rename must not overwrite.
      const exists = await fs.access(local(to), fsc.F_OK).then(() => true, () => false);
      if (exists) return void sftp.status(id, STATUS_CODE.FAILURE, 'target exists');
      await fs.rename(local(from), local(to));
      moveMode(local(from), local(to));
      ok(id);
    }));
    sftp.on('REALPATH', (id, p) => {
      const resolved = path.posix.resolve('/', p);
      sftp.name(id, [{ filename: resolved, longname: resolved, attrs: {} as Attributes }]);
    });
    sftp.on('EXTENDED', (id, name, data) => wrap(id, async () => {
      if (name !== 'posix-rename@openssh.com' || !data) return void sftp.status(id, STATUS_CODE.OP_UNSUPPORTED);
      const l1 = data.readUInt32BE(0);
      const from = data.subarray(4, 4 + l1).toString('utf8');
      const l2 = data.readUInt32BE(4 + l1);
      const to = data.subarray(8 + l1, 8 + l1 + l2).toString('utf8');
      await fs.rename(local(from), local(to)); // overwrites
      moveMode(local(from), local(to));
      ok(id);
    }));
    sftp.on('close', () => {
      for (const h of handles.values()) if (h.kind === 'file') void h.fh.close().catch(() => undefined);
      handles.clear();
    });
  };

  const runExec = async (ch: ServerChannel, command: string): Promise<void> => {
    stats.execs++;
    const finish = (code: number) => { ch.exit(code); ch.end(); };
    if (opts.sha256 === false || !command.startsWith('sha256sum -- ')) {
      ch.stderr.write(`sh: ${command.split(' ')[0]}: not found\n`);
      return finish(127);
    }
    let code = 0;
    for (const p of parseQuotedArgs(command.slice('sha256sum -- '.length))) {
      try {
        const data = await fs.readFile(local(p));
        ch.write(`${createHash('sha256').update(data).digest('hex')}  ${p}\n`);
      } catch {
        ch.stderr.write(`sha256sum: ${p}: No such file or directory\n`);
        code = 1;
      }
    }
    finish(code);
  };

  const server = new ssh2.Server({ hostKeys: [hostKey] }, (conn) => {
    stats.connections++;
    conns.add(conn);
    // ssh2 keeps the raw socket private; take it so tests can cut the line hard.
    const raw = (conn as unknown as { _sock?: net.Socket })._sock;
    if (raw) {
      sockets.add(raw);
      raw.on('close', () => sockets.delete(raw));
    }
    conn.on('close', () => conns.delete(conn));
    conn.on('error', () => undefined);
    conn.on('authentication', checkAuth);
    conn.on('tcpip', (accept, _reject, info) => {
      stats.tcpip++;
      const ch = accept();
      const sock = net.connect(info.destPort, info.destIP);
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
      sock.on('error', () => ch.close());
      ch.on('error', () => sock.destroy());
      ch.pipe(sock).pipe(ch);
    });
    conn.on('session', (acceptSession) => {
      const session = acceptSession();
      session.on('sftp', (acceptSftp) => serveSftp(acceptSftp()));
      session.on('exec', (acceptExec, rejectExec, info) => {
        if (opts.noExec) return rejectExec();
        void runExec(acceptExec(), info.command);
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;

  return {
    host: '127.0.0.1',
    port,
    root,
    username,
    password,
    clientKey: client.private,
    encryptedClientKey: encrypted.private,
    keyPassphrase,
    hostKey,
    hostKeyBlob,
    stats,
    local,
    modeOf: (remote) => modes.get(local(remote)),
    dropAll() {
      for (const s of sockets) s.destroy();
      for (const c of conns) c.end();
    },
    async close() {
      for (const c of conns) c.end();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}
