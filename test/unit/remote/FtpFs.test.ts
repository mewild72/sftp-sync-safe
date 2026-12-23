import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { FileInfo, FileType, FTPError, type AccessOptions } from 'basic-ftp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FtpFs, ftpAccessOptions, type FtpClientLike } from '../../../src/remote/FtpFs';
import { Executor } from '../../../src/core/Executor';
import { RecentWritesMap } from '../../../src/core/RecentWritesMap';
import { RemoteError, type RemoteFs } from '../../../src/types';
import { makeConfig } from '../../helpers/config';
import { FixedConflicts, MemoryHistory, MemoryLogger, MemoryState, ScriptedPrompter } from '../../helpers/fakes';
import { FakeConnection, MemoryRemoteFs } from '../../helpers/MemoryRemoteFs';

// Fast unit tests: basic-ftp's Client is replaced by this fake over MemoryRemoteFs.
// test/integration/ftp.test.ts runs FtpFs against a real FTP server (ftp-srv).
const ftpErr = (code: number, message: string) => new FTPError({ code, message } as never);

class FakeFtpClient implements FtpClientLike {
  closed = false;
  accessed?: AccessOptions;
  loginError?: unknown;
  supportsSize = true;
  /** false = plain LIST without times (servers with no MLSD). */
  listTimes = true;
  inFlight = 0;
  overlap = false;
  constructor(public server = new MemoryRemoteFs()) {}

  private async op<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('Client is closed');
    this.inFlight++;
    if (this.inFlight > 1) this.overlap = true;
    try {
      await new Promise((r) => setImmediate(r));
      return await fn();
    } finally {
      this.inFlight--;
    }
  }
  async access(o: AccessOptions) {
    this.accessed = o;
    if (this.loginError) throw this.loginError;
    return {};
  }
  list(p = '/') {
    return this.op(async () => {
      const st = await this.server.stat(p);
      if (!st || st.type !== 'dir') throw ftpErr(550, `${p}: No such file or directory`);
      return (await this.server.list(p)).map((e) => {
        const i = new FileInfo(e.name);
        i.type = e.type === 'dir' ? FileType.Directory : FileType.File;
        i.size = e.size;
        if (e.mtime && this.listTimes) i.modifiedAt = new Date(e.mtime);
        return i;
      });
    });
  }
  size(p: string) {
    return this.op(async () => {
      if (!this.supportsSize) throw ftpErr(502, 'SIZE not implemented');
      const st = await this.server.stat(p);
      if (!st || st.type !== 'file') throw ftpErr(550, 'Could not get file size.');
      return st.size;
    });
  }
  lastMod(p: string) {
    return this.op(async () => {
      const st = await this.server.stat(p);
      if (!st) throw ftpErr(550, 'Could not get file modification time.');
      return new Date(st.mtime);
    });
  }
  downloadTo(dest: Writable | string, from: string) {
    return this.op(async () => {
      const data = this.server.get(from);
      if (data === undefined) throw ftpErr(550, 'Failed to open file.');
      if (typeof dest === 'string') await fs.writeFile(dest, data);
      else await new Promise<void>((r) => dest.end(Buffer.from(data), r));
      return {};
    });
  }
  uploadFrom(src: Readable | string, to: string) {
    return this.op(async () => {
      if (!(await this.server.stat(path.posix.dirname(to)))) throw ftpErr(553, 'Could not create file.');
      if (to.includes('readonly')) throw ftpErr(550, 'Permission denied.');
      let data: Buffer;
      if (typeof src === 'string') data = await fs.readFile(src);
      else {
        const chunks: Buffer[] = [];
        for await (const c of src) chunks.push(Buffer.from(c));
        data = Buffer.concat(chunks);
      }
      this.server.put(to, data);
      return {};
    });
  }
  ensureDir(p: string) { return this.op(() => this.server.mkdir(p)); }
  remove(p: string) {
    return this.op(async () => {
      if (this.server.get(p) === undefined) throw ftpErr(550, 'Delete operation failed.');
      await this.server.remove(p);
      return {};
    });
  }
  removeDir(p: string) { return this.op(() => this.server.removeDir(p)); }
  rename(from: string, to: string) {
    return this.op(async () => {
      if (this.server.get(to) !== undefined) throw ftpErr(553, 'Rename failed: file exists');
      await this.server.rename(from, to);
      return {};
    });
  }
  sent: string[] = [];
  siteChmod = true;
  send(command: string) {
    return this.op(async () => {
      this.sent.push(command);
      const cwd = /^CWD (.+)$/.exec(command);
      if (cwd) {
        if ((await this.server.stat(cwd[1]))?.type === 'dir') return { code: 250, message: 'CWD successful' };
        throw ftpErr(550, `${cwd[1]}: not a directory`);
      }
      const m = /^SITE CHMOD ([0-7]+) (.+)$/.exec(command);
      if (!m || !this.siteChmod) throw ftpErr(500, "'SITE CHMOD': command not understood");
      await this.server.chmod(m[2], parseInt(m[1], 8));
      return { code: 200, message: 'SITE CHMOD command successful' };
    });
  }
  close() { this.closed = true; }
}

const secrets = (pw?: string) => ({ password: async () => pw, passphrase: async () => undefined });

describe('FtpFs', () => {
  let tmp: string;
  beforeAll(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ftpfs-')); });
  afterAll(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

  async function connect(client = new FakeFtpClient(), over = {}) {
    const logger = new MemoryLogger();
    const cfg = makeConfig({ protocol: 'ftp', port: 21, password: 'secret:x', ...over });
    const f = await FtpFs.connect(cfg, secrets('pw'), new ScriptedPrompter(), logger, () => client);
    return { f, client, logger };
  }

  it('maps secure options for basic-ftp', () => {
    expect(ftpAccessOptions(makeConfig({ secure: 'implicit' }), 'p').secure).toBe('implicit');
    expect(ftpAccessOptions(makeConfig({ secure: 'control' }), 'p').secure).toBe(true);
    expect(ftpAccessOptions(makeConfig({ secure: false }), 'p').secure).toBe(false);
    const o = ftpAccessOptions(makeConfig({ secure: true, secureOptions: { rejectUnauthorized: false } }), 'p');
    expect(o.secureOptions).toEqual({ rejectUnauthorized: false });
  });

  it('logs in with the resolved password and never logs it', async () => {
    const { client, logger } = await connect();
    expect(client.accessed).toMatchObject({ host: '127.0.0.1', port: 21, user: 'user', password: 'pw', secure: false });
    expect(logger.lines.join('\n')).not.toContain('pw\n');
    expect(logger.lines.some((l) => l.includes('pw'))).toBe(false);
  });

  it('asks for a password when none is set; cancel -> CANCELLED', async () => {
    const client = new FakeFtpClient();
    const prompter = new ScriptedPrompter(['typed']);
    await FtpFs.connect(makeConfig({ protocol: 'ftp' }), secrets(undefined), prompter, new MemoryLogger(), () => client);
    expect(client.accessed?.password).toBe('typed');
    await expect(FtpFs.connect(makeConfig({ protocol: 'ftp' }), secrets(undefined), new ScriptedPrompter([undefined]),
      new MemoryLogger(), () => new FakeFtpClient())).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('530 at login -> AUTH_FAILED; refused -> CONNECT_FAILED; timeout -> TIMEOUT', async () => {
    const mk = (e: unknown) => {
      const c = new FakeFtpClient();
      c.loginError = e;
      return FtpFs.connect(makeConfig({ protocol: 'ftp' }), secrets('pw'), new ScriptedPrompter(), new MemoryLogger(), () => c);
    };
    await expect(mk(ftpErr(530, 'Login incorrect.'))).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    await expect(mk(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })))
      .rejects.toMatchObject({ code: 'CONNECT_FAILED', message: expect.stringContaining('connection refused') });
    await expect(mk(new Error('Timeout (control socket)'))).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('list, stat, upload, download, text, mkdir, remove, removeDir', async () => {
    const { f, client } = await connect();
    client.server.put('/site/a.txt', 'hello', 1_700_000_000_000);
    const list = await f.list('/site');
    expect(list).toEqual([{ name: 'a.txt', type: 'file', size: 5, mtime: 1_700_000_000_000 }]);
    expect(await f.stat('/site/a.txt')).toEqual({ type: 'file', size: 5, mtime: 1_700_000_000_000 });
    expect(await f.stat('/site')).toMatchObject({ type: 'dir' });
    expect(await f.stat('/')).toMatchObject({ type: 'dir' });
    expect(await f.stat('/site/missing')).toBeUndefined();
    expect(await f.stat('/nope/missing')).toBeUndefined();

    const local = path.join(tmp, 'dl.txt');
    await f.download('/site/a.txt', local);
    expect(await fs.readFile(local, 'utf8')).toBe('hello');
    await fs.writeFile(local, 'up');
    await f.upload(local, '/site/b.txt');
    expect(client.server.get('/site/b.txt')).toBe('up');

    await f.writeText('/site/c.txt', 'text ü');
    expect(await f.readText('/site/c.txt')).toBe('text ü');
    expect(await f.readText('/site/none.txt')).toBeUndefined();

    await f.mkdir('/site/x/y/z');
    expect(await f.stat('/site/x/y/z')).toMatchObject({ type: 'dir' });
    await f.mkdir('/site/x/y/z');
    await f.remove('/site/b.txt');
    expect(client.server.get('/site/b.txt')).toBeUndefined();
    await f.removeDir('/site/x');
    expect(await f.stat('/site/x')).toBeUndefined();
    expect(await f.hashFiles()).toBeUndefined();
  });

  it('missing time in the listing -> mtime 0; no SIZE -> stat from the parent listing', async () => {
    const { f, client } = await connect();
    client.server.put('/d/f', 'abc', 0);
    expect((await f.list('/d'))[0].mtime).toBe(0);
    client.supportsSize = false;
    client.server.put('/d/g', 'abcd', 5000);
    expect(await f.stat('/d/g')).toEqual({ type: 'file', size: 4, mtime: 5000 });
  });

  it('listing without times (no MLSD): file times come from MDTM, so list and stat agree', async () => {
    const { f, client } = await connect();
    client.listTimes = false;
    client.server.put('/t/a.txt', 'abc', 7000);
    await f.mkdir('/t/sub');
    const list = await f.list('/t');
    expect(list.find((e) => e.name === 'a.txt')?.mtime).toBe(7000);
    expect((await f.stat('/t/a.txt'))?.mtime).toBe(7000);
    expect(list.find((e) => e.name === 'sub')?.mtime).toBe(0);
  });

  it('upload into a missing folder -> NOT_FOUND (so the caller can mkdir), denied -> PERMISSION', async () => {
    const { f } = await connect();
    const local = path.join(tmp, 'u.txt');
    await fs.writeFile(local, 'x');
    const err = await f.upload(local, '/no/such/dir/u.txt').catch((e) => e);
    expect(err).toBeInstanceOf(RemoteError);
    expect(err.code).toBe('NOT_FOUND');
    expect(err.message).toBe('Upload failed: no such file or folder on /no/such/dir/u.txt');
    await f.mkdir('/ro');
    await expect(f.upload(local, '/ro/readonly.txt')).rejects.toMatchObject({
      code: 'PERMISSION', message: 'Upload failed: permission denied on /ro/readonly.txt',
    });
  });

  it('rename overwrites the target', async () => {
    const { f, client } = await connect();
    client.server.put('/r/tmp', 'new');
    client.server.put('/r/target', 'old');
    await f.rename('/r/tmp', '/r/target');
    expect(client.server.get('/r/target')).toBe('new');
    expect(client.server.get('/r/tmp')).toBeUndefined();
    await expect(f.rename('/r/none', '/r/other')).rejects.toBeInstanceOf(RemoteError);
  });

  it('serverNow writes, reads the time of, and deletes a probe file', async () => {
    const { f, client } = await connect();
    client.server.clock = () => 1_234_000;
    await f.mkdir('/probe');
    expect(await f.serverNow('/probe')).toBe(1_234_000);
    expect(await f.list('/probe')).toEqual([]);
    expect(await f.serverNow('/missing-dir')).toBeUndefined();
  });

  it('runs one command at a time on the control connection', async () => {
    const { f, client } = await connect();
    client.server.put('/p/a', '1');
    await Promise.all([f.list('/p'), f.stat('/p/a'), f.readText('/p/a'), f.list('/p')]);
    expect(client.overlap).toBe(false);
  });

  it('chmod sends SITE CHMOD with an octal mode; a refusal is a RemoteError', async () => {
    const { f, client } = await connect();
    client.server.put('/site/a b.php', 'x');
    await f.chmod('/site/a b.php', 0o640);
    await f.chmod('/site/a b.php', 0o7);
    expect(client.sent).toEqual(['SITE CHMOD 640 /site/a b.php', 'SITE CHMOD 007 /site/a b.php']);
    expect(client.server.modeOf('/site/a b.php')).toBe(0o7);
    client.siteChmod = false;
    await expect(f.chmod('/site/a b.php', 0o644)).rejects.toMatchObject({ code: 'UNKNOWN', message: expect.stringContaining('Setting permissions failed') });
    expect((f as RemoteFs).reportsMode).toBeUndefined();
  });

  it('Executor over FTP: filePerm via SITE CHMOD; refused -> one warning, upload still ok', async () => {
    const { f, client } = await connect();
    client.server.put('/srv/site/.keep', '');
    const localRoot = await fs.mkdtemp(path.join(tmp, 'ftp-exec-'));
    await fs.writeFile(path.join(localRoot, 'a.txt'), 'a');
    await fs.writeFile(path.join(localRoot, 'b.txt'), 'b');
    const logger = new MemoryLogger();
    const ex = new Executor({
      cfg: makeConfig({ protocol: 'ftp', localRoot, filePerm: 0o644 }), profileKey: 'k', conn: new FakeConnection(f),
      state: new MemoryState(), history: new MemoryHistory(), recent: new RecentWritesMap(), conflicts: new FixedConflicts(), logger,
    });
    expect(await ex.run({ kind: 'upload', rel: 'a.txt', source: 'command', remoteMissing: true })).toBe('ok');
    expect(client.sent.filter((c) => c.startsWith('SITE'))).toEqual(['SITE CHMOD 644 /srv/site/a.txt']);
    client.siteChmod = false;
    expect(await ex.run({ kind: 'upload', rel: 'b.txt', source: 'command', remoteMissing: true })).toBe('ok');
    expect(client.server.get('/srv/site/b.txt')).toBe('b');
    expect(logger.lines.filter((l) => l.startsWith('warn') && l.includes('Could not set permissions 644'))).toHaveLength(1);
  });

  it('after close, calls fail with CONNECT_FAILED', async () => {
    const { f } = await connect();
    await f.close();
    await expect(f.list('/')).rejects.toMatchObject({ code: 'CONNECT_FAILED' });
  });
});

describe('FtpFs.stat on servers that answer SIZE for folders', () => {
  it('still reports a folder as a folder', async () => {
    const server = new MemoryRemoteFs();
    server.put('/site/sub/x.txt', 'x');
    const client = new FakeFtpClient(server);
    const realSize = client.size.bind(client);
    // Like ftp-srv on Linux: SIZE on a folder returns 4096 instead of an error.
    client.size = async (p: string) => ((await server.stat(p))?.type === 'dir' ? 4096 : realSize(p));
    const cfg = makeConfig({ protocol: 'ftp', port: 21, password: 'secret:x' });
    const f = await FtpFs.connect(cfg, secrets('pw'), new ScriptedPrompter(), new MemoryLogger(), () => client);
    expect(await f.stat('/site/sub')).toMatchObject({ type: 'dir' });
    expect(await f.stat('/site/sub/x.txt')).toMatchObject({ type: 'file', size: 1 });
    expect(await f.stat('/site/nope')).toBeUndefined();
  });
});
