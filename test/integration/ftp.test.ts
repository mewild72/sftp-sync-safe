import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Comparer } from '../../src/core/Comparer';
import { Executor } from '../../src/core/Executor';
import { sha256File } from '../../src/core/hash';
import { IgnoreRules } from '../../src/core/ignore';
import { scanLocal } from '../../src/core/LocalScanner';
import { toLocal } from '../../src/core/paths';
import { Planner } from '../../src/core/Planner';
import { RecentWritesMap } from '../../src/core/RecentWritesMap';
import { scanRemote } from '../../src/core/RemoteScanner';
import { TransferQueue } from '../../src/core/TransferQueue';
import { ConnectionManager } from '../../src/remote/ConnectionManager';
import { remoteFsFactory } from '../../src/remote/factory';
import { FtpFs } from '../../src/remote/FtpFs';
import type { ResolvedConfig } from '../../src/types';
import { makeConfig } from '../helpers/config';
import { FixedConflicts, MemoryHistory, MemoryLogger, MemoryState, ScriptedPrompter, trustAnyHostKey } from '../helpers/fakes';
import { FtpTestServer } from './helpers/ftpTestServer';

/** Stand-in for SecretResolver: plain values from the config. */
const plainSecrets = {
  password: async (c: ResolvedConfig) => c.password,
  passphrase: async () => undefined,
};

describe('FtpFs against a local FTP server (ftp-srv)', () => {
  let srv: FtpTestServer;
  let tmp: string;
  const open: FtpFs[] = [];

  beforeAll(async () => {
    srv = await FtpTestServer.start();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-local-'));
  });
  afterEach(async () => {
    for (const f of open.splice(0)) await f.close();
  });
  afterAll(async () => {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const cfgFor = (over: Partial<ResolvedConfig> = {}) => makeConfig({
    protocol: 'ftp', host: srv.host, port: srv.port, username: srv.username, password: srv.password, remotePath: '/', ...over,
  });

  async function connect(over: Partial<ResolvedConfig> = {}, logger = new MemoryLogger()): Promise<FtpFs> {
    const f = await FtpFs.connect(cfgFor(over), plainSecrets, new ScriptedPrompter(), logger);
    open.push(f);
    return f;
  }

  it('list, stat, upload, download, readText, writeText', async () => {
    const f = await connect();
    await srv.put('/site/a.txt', 'hello');
    await fs.mkdir(srv.local('/site/sub'), { recursive: true });

    const list = (await f.list('/site')).sort((x, y) => x.name.localeCompare(y.name));
    expect(list.map((e) => [e.name, e.type])).toEqual([['a.txt', 'file'], ['sub', 'dir']]);
    expect(list[0].size).toBe(5);

    const st = await f.stat('/site/a.txt');
    expect(st).toMatchObject({ type: 'file', size: 5 });
    expect(st!.mtime).toBeGreaterThan(Date.now() - 120_000);
    expect(await f.stat('/site/sub')).toMatchObject({ type: 'dir' });
    expect(await f.stat('/site')).toMatchObject({ type: 'dir' });
    expect(await f.stat('/')).toMatchObject({ type: 'dir' });
    expect(await f.stat('/site/missing.txt')).toBeUndefined();
    expect(await f.stat('/no-such-folder/x.txt')).toBeUndefined();

    const dl = path.join(tmp, 'a-dl.txt');
    await f.download('/site/a.txt', dl);
    expect(await fs.readFile(dl, 'utf8')).toBe('hello');

    const up = path.join(tmp, 'up.bin');
    const big = Buffer.alloc(300_000, 7);
    await fs.writeFile(up, big);
    await f.upload(up, '/site/up.bin');
    expect((await fs.readFile(srv.local('/site/up.bin'))).equals(big)).toBe(true);

    await f.writeText('/site/t.txt', 'text ü');
    expect(await fs.readFile(srv.local('/site/t.txt'), 'utf8')).toBe('text ü');
    expect(await f.readText('/site/t.txt')).toBe('text ü');
    expect(await f.readText('/site/none.txt')).toBeUndefined();
  });

  it('mkdir (nested, existing), remove, removeDir, rename (also over an existing file)', async () => {
    const f = await connect();
    await f.mkdir('/m/a/b');
    expect((await fs.stat(srv.local('/m/a/b'))).isDirectory()).toBe(true);
    await f.mkdir('/m/a/b'); // already there: fine

    await srv.put('/m/a/b/x.txt', 'x');
    await srv.put('/m/a/y.txt', 'y');
    await f.remove('/m/a/y.txt');
    await expect(fs.stat(srv.local('/m/a/y.txt'))).rejects.toThrow();
    await expect(f.remove('/m/a/y.txt')).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await f.rename('/m/a/b/x.txt', '/m/a/b/z.txt');
    expect(await fs.readFile(srv.local('/m/a/b/z.txt'), 'utf8')).toBe('x');
    await srv.put('/m/a/b/old.txt', 'old');
    await srv.put('/m/a/b/new.txt', 'new');
    await f.rename('/m/a/b/new.txt', '/m/a/b/old.txt');
    expect(await fs.readFile(srv.local('/m/a/b/old.txt'), 'utf8')).toBe('new');

    await f.removeDir('/m');
    await expect(fs.stat(srv.local('/m'))).rejects.toThrow();
  });

  it('upload into a missing folder -> NOT_FOUND (so the Executor can create it and retry)', async () => {
    const f = await connect();
    const up = path.join(tmp, 'n.txt');
    await fs.writeFile(up, 'n');
    await expect(f.upload(up, '/nope/deeper/n.txt')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('chmod sends SITE CHMOD; the server applies it', async () => {
    const f = await connect();
    await srv.put('/c.txt', 'c');
    await f.chmod('/c.txt', 0o640);
    // Windows only keeps the read-only bit, so only POSIX can check the exact mode.
    if (process.platform !== 'win32') expect((await fs.stat(srv.local('/c.txt'))).mode & 0o777).toBe(0o640);
    // ftp-srv answers 500 for a missing file: a plain error, not a lost connection.
    await expect(f.chmod('/missing.txt', 0o644)).rejects.toMatchObject({ code: 'UNKNOWN' });
    expect(f.isAlive).toBe(true);
  });

  it('serverNow writes, reads the time of and deletes a probe file', async () => {
    const f = await connect();
    await fs.mkdir(srv.local('/probe'), { recursive: true });
    const now = await f.serverNow('/probe');
    expect(now).toBeDefined();
    expect(Math.abs(now! - Date.now())).toBeLessThan(60_000);
    expect(await fs.readdir(srv.local('/probe'))).toEqual([]);
  });

  it('hashFiles is undefined (FTP cannot hash on the server)', async () => {
    const f = await connect();
    expect(await f.hashFiles()).toBeUndefined();
  });

  it('wrong password -> AUTH_FAILED; the password is not in the message or log', async () => {
    const logger = new MemoryLogger();
    const err = await connect({ password: 'wrong-secret' }, logger).catch((e) => e);
    expect(err).toMatchObject({ code: 'AUTH_FAILED' });
    expect(err.message).not.toContain('wrong-secret');
    expect(JSON.stringify(logger.lines)).not.toContain('wrong-secret');
    expect(srv.stats.authFailures).toBeGreaterThan(0);
  });

  it('nothing listening -> CONNECT_FAILED', async () => {
    const err = await connect({ port: 1 }).catch((e) => e);
    expect(err).toMatchObject({ code: 'CONNECT_FAILED' });
  });

  it('close() ends the connection; later calls fail as CONNECT_FAILED', async () => {
    const f = await connect();
    await f.close();
    expect(f.isAlive).toBe(false);
    await expect(f.list('/')).rejects.toMatchObject({ code: 'CONNECT_FAILED' });
  });
});

describe('Executor + TransferQueue over FTP', () => {
  let srv: FtpTestServer;
  let localRoot: string;
  let manager: ConnectionManager;

  beforeAll(async () => {
    srv = await FtpTestServer.start();
    localRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-flow-'));
    manager = new ConnectionManager(remoteFsFactory(plainSecrets, new ScriptedPrompter(), new MemoryLogger(), trustAnyHostKey), new MemoryLogger());
  });
  afterAll(async () => {
    await manager.disposeAll();
    await srv.close();
    await fs.rm(localRoot, { recursive: true, force: true });
  });

  it('uploads a project, then downloads only what changed on the server', async () => {
    const cfg = makeConfig({
      protocol: 'ftp', host: srv.host, port: srv.port, username: srv.username, password: srv.password,
      remotePath: '/site', localRoot, concurrency: 2,
    });
    const state = new MemoryState();
    const KEY = 'ftp-flow';
    const write = async (rel: string, text: string) => {
      await fs.mkdir(path.dirname(path.join(localRoot, rel)), { recursive: true });
      await fs.writeFile(path.join(localRoot, rel), text);
    };
    await write('index.php', '<?php echo 1;');
    await write('css/site.css', 'body{}');
    await write('img/deep/a.txt', 'aaa');
    await fs.mkdir(srv.local('/site'), { recursive: true });

    const planner = async (kind: 'up' | 'down') => {
      const conn = manager.get(cfg);
      const rules = await IgnoreRules.create(cfg);
      const which = kind === 'up' ? rules.upload : rules.download;
      const local = await scanLocal(localRoot, which);
      const remote = await scanRemote(conn, cfg.remotePath, which);
      const comparer = new Comparer({ state, profileKey: KEY, clockOffsetMs: 0, hashLocal: (rel) => sha256File(toLocal(cfg, rel)) });
      const p = new Planner(cfg, comparer);
      return kind === 'up' ? p.planUploadProject(local, remote) : p.planDownloadProject(local, remote);
    };
    const run = async (p: Awaited<ReturnType<typeof planner>>) => {
      const executor = new Executor({
        cfg, profileKey: KEY, conn: manager.get(cfg), state, history: new MemoryHistory(), recent: new RecentWritesMap(),
        conflicts: new FixedConflicts('skip'), logger: new MemoryLogger(),
      });
      return new TransferQueue(executor, cfg.concurrency, new MemoryLogger()).runPlan(p, 'command');
    };
    const checked = (p: Awaited<ReturnType<typeof planner>>) => p.actions.filter((a) => a.checked).map((a) => a.rel).sort();

    const up = await planner('up');
    expect(checked(up)).toEqual(['css/site.css', 'img/deep/a.txt', 'index.php']);
    const r1 = await run(up);
    expect(r1.failed).toEqual([]);
    expect(r1.ok).toBe(3);
    expect(await fs.readFile(srv.local('/site/img/deep/a.txt'), 'utf8')).toBe('aaa');
    expect(await fs.readFile(srv.local('/site/index.php'), 'utf8')).toBe('<?php echo 1;');
    // Atomic upload leaves no temp files behind.
    expect((await fs.readdir(srv.local('/site'))).sort()).toEqual(['css', 'img', 'index.php']);

    // Nothing changed: nothing to download.
    expect(checked(await planner('down'))).toEqual([]);

    // A file changed on the server (newer time, different size) and a new one appeared.
    await new Promise((r) => setTimeout(r, 1100));
    await srv.put('/site/css/site.css', 'body{color:red}');
    await srv.put('/site/new.html', '<p>new</p>');
    const down = await planner('down');
    expect(checked(down)).toEqual(['css/site.css', 'new.html']);
    const r2 = await run(down);
    expect(r2.failed).toEqual([]);
    expect(await fs.readFile(path.join(localRoot, 'css', 'site.css'), 'utf8')).toBe('body{color:red}');
    expect(await fs.readFile(path.join(localRoot, 'new.html'), 'utf8')).toBe('<p>new</p>');
  });
});

describe('FTPS (explicit TLS) against a local server with a self-signed certificate', () => {
  let srv: FtpTestServer;
  let tmp: string;

  beforeAll(async () => {
    srv = await FtpTestServer.start({ tls: true });
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ftps-local-'));
  });
  afterAll(async () => {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const cfgFor = (over: Partial<ResolvedConfig> = {}) => makeConfig({
    protocol: 'ftp', host: srv.host, port: srv.port, username: srv.username, password: srv.password, remotePath: '/',
    secure: true, ...over,
  });

  it('connects with rejectUnauthorized: false (and warns), then transfers over TLS', async () => {
    const logger = new MemoryLogger();
    const f = await FtpFs.connect(cfgFor({ secureOptions: { rejectUnauthorized: false } }), plainSecrets, new ScriptedPrompter(), logger);
    try {
      expect(JSON.stringify(logger.lines)).toMatch(/rejectUnauthorized/);
      expect(JSON.stringify(logger.lines)).toMatch(/FTPS/);
      const up = path.join(tmp, 's.txt');
      await fs.writeFile(up, 'secret-ish');
      await f.upload(up, '/s.txt');
      expect(await fs.readFile(srv.local('/s.txt'), 'utf8')).toBe('secret-ish');
      expect((await f.list('/')).map((e) => e.name)).toEqual(['s.txt']);
      expect(await f.readText('/s.txt')).toBe('secret-ish');
    } finally {
      await f.close();
    }
  });

  it('the self-signed certificate is refused by default, with a clear message', async () => {
    const err = await FtpFs.connect(cfgFor(), plainSecrets, new ScriptedPrompter(), new MemoryLogger()).catch((e) => e);
    expect(err).toMatchObject({ code: 'UNKNOWN' });
    expect(err.message).toMatch(/secure connection failed/);
  });
});
