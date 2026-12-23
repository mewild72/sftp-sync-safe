import { describe, expect, it } from 'vitest';
import { scanRemote } from '../../../src/core/RemoteScanner';
import { IgnoreRules } from '../../../src/core/ignore';
import { RemoteError, type Connection, type RemoteFs } from '../../../src/types';
import { makeConfig } from '../../helpers/config';
import { FakeConnection, MemoryRemoteFs } from '../../helpers/MemoryRemoteFs';

function server(): MemoryRemoteFs {
  const fs = new MemoryRemoteFs();
  fs.put('/srv/site/index.php', 'hello', 1000);
  fs.put('/srv/site/css/site.css', 'body{}', 2000);
  fs.put('/srv/site/css/img/a.png', 'x', 3000);
  fs.put('/srv/site/node_modules/x/y.js', 'y', 4000);
  fs.put('/srv/site/.git/HEAD', 'ref', 4000);
  fs.put('/srv/other.txt', 'outside', 4000);
  return fs;
}

/** Connection that tracks how many run() calls are active at once. */
class CountingConnection implements Connection {
  isConnected = true;
  active = 0;
  maxActive = 0;
  constructor(private readonly fs: RemoteFs) {}
  async run<T>(fn: (fs: RemoteFs) => Promise<T>): Promise<T> {
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await new Promise((r) => setTimeout(r, 5));
      return await fn(this.fs);
    } finally {
      this.active--;
    }
  }
  async dispose() {}
}

describe('scanRemote', () => {
  it('lists files and folders under the root with rel keys', async () => {
    const fs = server();
    const { base } = await IgnoreRules.create(makeConfig({ ignore: ['node_modules'] }));
    const progress: number[] = [];
    const m = await scanRemote(new FakeConnection(fs), '/srv/site/', base, (n) => progress.push(n));
    expect([...m.keys()].sort()).toEqual(['css', 'css/img', 'css/img/a.png', 'css/site.css', 'index.php']);
    expect(m.get('index.php')).toMatchObject({ rel: 'index.php', name: 'index.php', type: 'file', size: 5, mtime: 1000 });
    expect(m.get('css/img')).toMatchObject({ type: 'dir', rel: 'css/img' });
    expect(progress.at(-1)).toBe(3);
  });

  it('never lists ignored folders', async () => {
    const fs = server();
    const { base } = await IgnoreRules.create(makeConfig({ ignore: ['node_modules'] }));
    await scanRemote(new FakeConnection(fs), '/srv/site', base);
    const lists = fs.calls.filter((c) => c.startsWith('list '));
    expect(lists).not.toContain('list /srv/site/node_modules');
    expect(lists).not.toContain('list /srv/site/.git');
    expect(lists).toContain('list /srv/site/css/img');
  });

  it('runs at most `parallel` list calls at once, and uses parallelism', async () => {
    const fs = new MemoryRemoteFs();
    for (let i = 0; i < 12; i++) fs.put(`/r/d${i}/sub/f.txt`, 'x');
    const conn = new CountingConnection(fs);
    const m = await scanRemote(conn, '/r', { ignores: () => false }, undefined, 3);
    expect(m.size).toBe(36);
    expect(conn.maxActive).toBe(3);
    const conn1 = new CountingConnection(fs);
    await scanRemote(conn1, '/r', { ignores: () => false }, undefined, 1);
    expect(conn1.maxActive).toBe(1);
  });

  it('reports symlinks and does not follow them', async () => {
    const fs = new MemoryRemoteFs();
    fs.put('/r/a.txt', 'a');
    const real = fs.list.bind(fs);
    fs.list = async (dir: string) => {
      const out = await real(dir);
      if (dir === '/r') out.push({ name: 'link', type: 'symlink', size: 0, mtime: 1 }, { name: '.', type: 'dir', size: 0, mtime: 1 });
      return out;
    };
    const m = await scanRemote(new FakeConnection(fs), '/r', { ignores: () => false });
    expect(m.get('link')).toMatchObject({ type: 'symlink', rel: 'link' });
    expect(m.has('.')).toBe(false);
    expect(fs.calls).not.toContain('list /r/link');
  });

  it('throws a plain NOT_FOUND when the root is missing', async () => {
    const fs = new MemoryRemoteFs();
    await expect(scanRemote(new FakeConnection(fs), '/nope', { ignores: () => false })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Remote folder not found: /nope',
    });
  });

  it('skips a subfolder that vanished, but fails on other errors', async () => {
    const fs = server();
    fs.failOn.set('/srv/site/css/img', new RemoteError('NOT_FOUND', 'gone'));
    const m = await scanRemote(new FakeConnection(fs), '/srv/site', { ignores: () => false });
    expect(m.has('css/site.css')).toBe(true);
    expect(m.has('css/img/a.png')).toBe(false);

    const fs2 = server();
    fs2.failOn.set('/srv/site/css', new RemoteError('PERMISSION', 'denied'));
    await expect(scanRemote(new FakeConnection(fs2), '/srv/site', { ignores: () => false })).rejects.toMatchObject({ code: 'PERMISSION' });
  });
});
