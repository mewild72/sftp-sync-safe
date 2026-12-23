import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConnectionManager, ManagedConnection } from '../../src/remote/ConnectionManager';
import { Executor } from '../../src/core/Executor';
import { RecentWritesMap } from '../../src/core/RecentWritesMap';
import { isConnectionLoss } from '../../src/remote/errors';
import { remoteFsFactory } from '../../src/remote/factory';
import { SftpFs } from '../../src/remote/SftpFs';
import { RemoteError, type ResolvedConfig } from '../../src/types';
import { makeConfig } from '../helpers/config';
import { FixedConflicts, MemoryHistory, MemoryLogger, MemoryState, ScriptedPrompter, trustAnyHostKey } from '../helpers/fakes';
import { FakeConnection } from '../helpers/MemoryRemoteFs';
import { startSftpTestServer, type SftpTestServer } from './helpers/sftpTestServer';

/** Stand-in for SecretResolver: plain values from the config. */
const plainSecrets = {
  password: async (c: ResolvedConfig) => c.password,
  passphrase: async (c: ResolvedConfig) => (typeof c.passphrase === 'string' ? c.passphrase : undefined),
};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('SftpFs against a local test server', () => {
  let srv: SftpTestServer;
  let tmp: string;
  let keyFile: string;
  let encKeyFile: string;
  const open: SftpFs[] = [];

  beforeAll(async () => {
    srv = await startSftpTestServer();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-local-'));
    keyFile = path.join(tmp, 'id_test');
    encKeyFile = path.join(tmp, 'id_test_enc');
    await fs.writeFile(keyFile, srv.clientKey);
    await fs.writeFile(encKeyFile, srv.encryptedClientKey);
  });
  afterAll(async () => {
    for (const f of open) await f.close();
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const cfgFor = (over: Partial<ResolvedConfig> = {}) =>
    makeConfig({ host: srv.host, port: srv.port, username: srv.username, password: srv.password, remotePath: '/', ...over });

  async function connect(over: Partial<ResolvedConfig> = {}, prompter = new ScriptedPrompter(), logger = new MemoryLogger()) {
    const f = await SftpFs.connect(cfgFor(over), plainSecrets, prompter, logger, trustAnyHostKey);
    open.push(f);
    return f;
  }

  it('connects with a password and does every file operation', async () => {
    const f = await connect();
    await fs.mkdir(srv.local('/site'), { recursive: true });
    await fs.writeFile(srv.local('/site/a.txt'), 'hello');

    const list = await f.list('/site');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'a.txt', type: 'file', size: 5 });
    expect(list[0].mtime % 1000).toBe(0);
    expect(list[0].mtime).toBeGreaterThan(Date.now() - 60_000);

    expect(await f.stat('/site/a.txt')).toMatchObject({ type: 'file', size: 5 });
    expect(await f.stat('/site')).toMatchObject({ type: 'dir' });
    expect(await f.stat('/site/missing.txt')).toBeUndefined();

    const dl = path.join(tmp, 'a-dl.txt');
    await f.download('/site/a.txt', dl);
    expect(await fs.readFile(dl, 'utf8')).toBe('hello');

    const up = path.join(tmp, 'up.bin');
    const big = Buffer.alloc(300_000, 7);
    await fs.writeFile(up, big);
    await f.upload(up, '/site/up.bin');
    expect((await fs.readFile(srv.local('/site/up.bin'))).equals(big)).toBe(true);

    await f.writeText('/site/t.txt', 'text ü');
    expect(await f.readText('/site/t.txt')).toBe('text ü');
    expect(await f.readText('/site/none.txt')).toBeUndefined();

    await f.mkdir('/site/x/y/z');
    expect((await fs.stat(srv.local('/site/x/y/z'))).isDirectory()).toBe(true);
    await f.mkdir('/site/x/y/z'); // exists: no error
    await f.mkdir('/site/x/y/z/');

    await f.writeText('/site/x/y/z/deep.txt', 'd');
    await f.writeText('/site/x/top.txt', 't');
    await f.removeDir('/site/x');
    expect(await f.stat('/site/x')).toBeUndefined();

    await f.remove('/site/t.txt');
    expect(await f.stat('/site/t.txt')).toBeUndefined();
  });

  it('plain-language errors with codes', async () => {
    const f = await connect();
    const err = await f.download('/nope/file.php', path.join(tmp, 'x')).catch((e) => e);
    expect(err).toBeInstanceOf(RemoteError);
    expect(err.code).toBe('NOT_FOUND');
    expect(err.message).toBe('Download failed: no such file or folder on /nope/file.php');
    const up = path.join(tmp, 'u.txt');
    await fs.writeFile(up, 'u');
    await expect(f.upload(up, '/missing-dir/u.txt')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(f.list('/missing-dir')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(f.remove('/missing-dir/u.txt')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rename overwrites the target (plain rename fallback)', async () => {
    const f = await connect();
    await fs.mkdir(srv.local('/r'), { recursive: true });
    await f.writeText('/r/.index.php.sftp-tmp-1', 'new');
    await f.writeText('/r/index.php', 'old');
    await f.rename('/r/.index.php.sftp-tmp-1', '/r/index.php');
    expect(await f.readText('/r/index.php')).toBe('new');
    expect(await f.stat('/r/.index.php.sftp-tmp-1')).toBeUndefined();
    await f.rename('/r/index.php', '/r/moved.php');
    expect(await f.readText('/r/moved.php')).toBe('new');
    await expect(f.rename('/r/none', '/r/other')).rejects.toBeInstanceOf(RemoteError);
  });

  it('chmod sets the mode (SETSTAT) and stat reports it', async () => {
    const f = await connect();
    await fs.mkdir(srv.local('/perm'), { recursive: true });
    await f.writeText('/perm/a.txt', 'a');
    const before = srv.stats.chmods;
    await f.chmod('/perm/a.txt', 0o640);
    expect(srv.stats.chmods).toBe(before + 1);
    expect(srv.modeOf('/perm/a.txt')).toBe(0o640);
    expect((await f.stat('/perm/a.txt'))?.mode).toBe(0o640);
    await expect(f.chmod('/perm/missing.txt', 0o644)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('Executor over SFTP: filePerm on uploads, dirPerm on new folders, mode kept on atomic replace', async () => {
    const f = await connect();
    const localRoot = await fs.mkdtemp(path.join(tmp, 'perm-root-'));
    await fs.mkdir(path.join(localRoot, 'new', 'sub'), { recursive: true });
    await fs.writeFile(path.join(localRoot, 'new', 'sub', 'x.php'), 'x');
    await fs.writeFile(path.join(localRoot, 'keep.php'), 'new');
    await fs.mkdir(srv.local('/permsite'), { recursive: true });
    await f.writeText('/permsite/keep.php', 'old');
    await f.chmod('/permsite/keep.php', 0o600);

    const exec = (over: Partial<ResolvedConfig>) => new Executor({
      cfg: cfgFor({ localRoot, remotePath: '/permsite', ...over }), profileKey: 'p', conn: new FakeConnection(f),
      state: new MemoryState(), history: new MemoryHistory(), recent: new RecentWritesMap(), conflicts: new FixedConflicts('overwrite'),
      logger: new MemoryLogger(),
    });

    expect(await exec({}).run({ kind: 'upload', rel: 'keep.php', source: 'command' })).toBe('ok');
    expect(await fs.readFile(srv.local('/permsite/keep.php'), 'utf8')).toBe('new');
    expect(srv.modeOf('/permsite/keep.php')).toBe(0o600);

    const withPerms = exec({ filePerm: 0o640, dirPerm: 0o750 });
    expect(await withPerms.run({ kind: 'upload', rel: 'new/sub/x.php', source: 'command' })).toBe('ok');
    expect(srv.modeOf('/permsite/new/sub/x.php')).toBe(0o640);
    expect(srv.modeOf('/permsite/new')).toBe(0o750);
    expect(srv.modeOf('/permsite/new/sub')).toBe(0o750);
    expect(await withPerms.run({ kind: 'upload', rel: 'keep.php', source: 'command' })).toBe('ok');
    expect(srv.modeOf('/permsite/keep.php')).toBe(0o640);
  });

  it('rename uses posix-rename@openssh.com when the server offers it', async () => {
    const f = await connect();
    // ssh2's server can't advertise extensions; pretend it did so the extended request is sent.
    const sftp = (f as unknown as { sftp: { _extensions: Record<string, string> } }).sftp;
    sftp._extensions['posix-rename@openssh.com'] = '1';
    await fs.mkdir(srv.local('/pr'), { recursive: true });
    await f.writeText('/pr/tmp', 'new');
    await f.writeText('/pr/target', 'old');
    await f.rename('/pr/tmp', '/pr/target');
    expect(await f.readText('/pr/target')).toBe('new');
    expect(await f.stat('/pr/tmp')).toBeUndefined();
  });

  it('hashFiles runs sha256sum in batches, quotes names, leaves out missing files', async () => {
    const f = await connect();
    await fs.mkdir(srv.local('/h'), { recursive: true });
    const odd = "/h/it's a file.txt";
    await fs.writeFile(srv.local(odd), 'quote');
    await fs.writeFile(srv.local('/h/b.txt'), 'bee');
    const before = srv.stats.execs;
    const map = await f.hashFiles([odd, '/h/b.txt', '/h/missing.txt']);
    expect(map).toBeDefined();
    expect(map!.get(odd)).toBe(sha('quote'));
    expect(map!.get('/h/b.txt')).toBe(sha('bee'));
    expect(map!.has('/h/missing.txt')).toBe(false);
    expect(srv.stats.execs - before).toBe(1);

    const many: string[] = [];
    for (let i = 0; i < 450; i++) {
      const p = `/h/f${i}.txt`;
      await fs.writeFile(srv.local(p), String(i));
      many.push(p);
    }
    const before2 = srv.stats.execs;
    const all = await f.hashFiles(many);
    expect(all!.size).toBe(450);
    expect(all!.get('/h/f449.txt')).toBe(sha('449'));
    expect(srv.stats.execs - before2).toBe(3);
  });

  it('hashFiles is undefined with remoteHash "off"', async () => {
    const f = await connect({ remoteHash: 'off' });
    const before = srv.stats.execs;
    expect(await f.hashFiles(['/h/b.txt'])).toBeUndefined();
    expect(srv.stats.execs).toBe(before);
  });

  it('serverNow writes, stats and deletes a probe file', async () => {
    const f = await connect();
    await fs.mkdir(srv.local('/clock'), { recursive: true });
    const now = await f.serverNow('/clock');
    expect(now).toBeDefined();
    expect(Math.abs(now! - Date.now())).toBeLessThan(5000);
    expect(await fs.readdir(srv.local('/clock'))).toEqual([]);
    expect(await f.serverNow('/no-such-dir')).toBeUndefined();
  });

  it('logs in with a private key file', async () => {
    const f = await connect({ password: undefined, privateKeyPath: keyFile });
    expect(await f.stat('/')).toMatchObject({ type: 'dir' });
  });

  it('encrypted key: passphrase from settings, or asked when missing', async () => {
    const f = await connect({ password: undefined, privateKeyPath: encKeyFile, passphrase: srv.keyPassphrase });
    expect(await f.stat('/')).toMatchObject({ type: 'dir' });
    const prompter = new ScriptedPrompter([srv.keyPassphrase]);
    const g = await connect({ password: undefined, privateKeyPath: encKeyFile }, prompter);
    expect(await g.stat('/')).toMatchObject({ type: 'dir' });
    expect(prompter.asked).toHaveLength(1);
    await expect(connect({ password: undefined, privateKeyPath: encKeyFile, passphrase: 'wrong' }))
      .rejects.toMatchObject({ code: 'AUTH_FAILED' });
  });

  it('missing key file -> clear error, not retried', async () => {
    const err = await connect({ password: undefined, privateKeyPath: path.join(tmp, 'nope') }).catch((e) => e);
    expect(err).toBeInstanceOf(RemoteError);
    expect(err.code).toBe('UNKNOWN');
    expect(err.message).toContain('file not found');
  });

  it('wrong password -> AUTH_FAILED; the password is not in the message or log', async () => {
    const logger = new MemoryLogger();
    const err = await connect({ password: 'wrong-secret' }, new ScriptedPrompter(), logger).catch((e) => e);
    expect(err).toBeInstanceOf(RemoteError);
    expect(err.code).toBe('AUTH_FAILED');
    expect(err.message).toContain(`${srv.username}@127.0.0.1:${srv.port}`);
    expect(err.message).not.toContain('wrong-secret');
    expect(logger.lines.join('\n')).not.toContain('wrong-secret');
  });

  it('asks for a password when none is configured; cancel -> CANCELLED', async () => {
    const p = new ScriptedPrompter([srv.password]);
    const f = await connect({ password: undefined }, p);
    expect(await f.stat('/')).toBeDefined();
    expect(p.asked[0]).toContain('Password for');
    await expect(connect({ password: undefined }, new ScriptedPrompter([undefined]))).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('keyboard-interactive login via the prompter', async () => {
    const p = new ScriptedPrompter([srv.password]);
    const f = await connect({ password: undefined, interactiveAuth: true }, p);
    expect(await f.stat('/')).toBeDefined();
    expect(p.asked.some((a) => a.includes('Password'))).toBe(true);
  });

  it('connection refused -> CONNECT_FAILED', async () => {
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    const err = await connect({ port }).catch((e) => e);
    expect(err).toBeInstanceOf(RemoteError);
    expect(err.code).toBe('CONNECT_FAILED');
    expect(err.message).toContain('connection refused');
  });

  it('no SSH answer within connectTimeout (handshake timeout) -> TIMEOUT, so the manager retries it', async () => {
    // Accepts the TCP connection and never says a word: ssh2 fails with "Timed out while waiting for handshake".
    const sockets = new Set<net.Socket>();
    const silent = net.createServer((s) => { sockets.add(s); s.on('error', () => undefined); });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    try {
      const port = (silent.address() as net.AddressInfo).port;
      const err = await connect({ port, connectTimeout: 500 }).catch((e) => e);
      expect(err).toBeInstanceOf(RemoteError);
      expect(err.code).toBe('TIMEOUT');
      expect(err.message).not.toContain('handshake failed');
      expect(isConnectionLoss(err)).toBe(true);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  });

  it('connects through a hop (forwardOut chain)', async () => {
    const before = srv.stats.tcpip;
    const f = await connect({
      hop: { host: srv.host, port: srv.port, username: srv.username, password: srv.password },
    });
    expect(await f.stat('/')).toMatchObject({ type: 'dir' });
    expect(srv.stats.tcpip - before).toBe(1);
    await f.close();
  });
});

describe('SftpFs hash fallback', () => {
  it('no sha256sum on the server -> undefined, and it is not asked again', async () => {
    const srv = await startSftpTestServer({ sha256: false });
    const cfg = makeConfig({ host: srv.host, port: srv.port, username: srv.username, password: srv.password });
    const logger = new MemoryLogger();
    const f = await SftpFs.connect(cfg, plainSecrets, new ScriptedPrompter(), logger, trustAnyHostKey);
    try {
      await fs.writeFile(srv.local('/a'), 'a');
      expect(await f.hashFiles(['/a'])).toBeUndefined();
      expect(srv.stats.execs).toBe(1);
      expect(await f.hashFiles(['/a'])).toBeUndefined();
      expect(srv.stats.execs).toBe(1);
      expect(logger.lines.some((l) => l.includes('size and time'))).toBe(true);
    } finally {
      await f.close();
      await srv.close();
    }
  });

  it('exec refused (sftp-only account) -> undefined', async () => {
    const srv = await startSftpTestServer({ noExec: true });
    const cfg = makeConfig({ host: srv.host, port: srv.port, username: srv.username, password: srv.password });
    const f = await SftpFs.connect(cfg, plainSecrets, new ScriptedPrompter(), new MemoryLogger(), trustAnyHostKey);
    try {
      expect(await f.hashFiles(['/a'])).toBeUndefined();
      expect(await f.stat('/')).toBeDefined(); // connection still fine
    } finally {
      await f.close();
      await srv.close();
    }
  });
});

describe('ManagedConnection over the real server', () => {
  let srv: SftpTestServer;
  let tmp: string;
  beforeAll(async () => {
    srv = await startSftpTestServer();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-mc-'));
  });
  afterAll(async () => {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('runs parallel uploads on one SSH connection, reconnects after a drop', async () => {
    const logger = new MemoryLogger();
    const manager = new ConnectionManager(remoteFsFactory(plainSecrets, new ScriptedPrompter(), logger, trustAnyHostKey), logger);
    const cfg = makeConfig({ host: srv.host, port: srv.port, username: srv.username, password: srv.password, concurrency: 3 });
    const conn = manager.get(cfg);
    expect(conn).toBeInstanceOf(ManagedConnection);
    const states: string[] = [];
    conn.onStateChange((s) => states.push(s));
    const before = srv.stats.connections;

    await conn.run((f) => f.mkdir('/mc'));
    const files = Array.from({ length: 8 }, (_, i) => i);
    for (const i of files) await fs.writeFile(path.join(tmp, `f${i}`), `content ${i}`);
    await Promise.all(files.map((i) => conn.run((f) => f.upload(path.join(tmp, `f${i}`), `/mc/f${i}`))));
    for (const i of files) expect(await fs.readFile(srv.local(`/mc/f${i}`), 'utf8')).toBe(`content ${i}`);
    expect(srv.stats.connections - before).toBe(1);
    expect(conn.isConnected).toBe(true);

    srv.dropAll();
    await new Promise((r) => setTimeout(r, 200));
    expect(conn.isConnected).toBe(false);
    expect(await conn.run((f) => f.readText('/mc/f0'))).toBe('content 0');
    expect(srv.stats.connections - before).toBe(2);
    expect(states).toEqual(['connecting', 'connected', 'idle', 'connecting', 'connected']);

    await manager.disposeAll();
    expect(conn.isConnected).toBe(false);
    expect(states.at(-1)).toBe('closed');
  });

  it('wrong password through the manager: one try, AUTH_FAILED', async () => {
    const logger = new MemoryLogger();
    const manager = new ConnectionManager(remoteFsFactory(plainSecrets, new ScriptedPrompter(), logger, trustAnyHostKey), logger);
    const cfg = makeConfig({ host: srv.host, port: srv.port, username: srv.username, password: 'bad' });
    const before = srv.stats.connections;
    await expect(manager.get(cfg).run((f) => f.stat('/'))).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(srv.stats.connections - before).toBe(1);
    await manager.disposeAll();
  });
});
