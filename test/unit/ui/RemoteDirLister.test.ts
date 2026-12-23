import { describe, expect, it } from 'vitest';
import { RemoteDirLister } from '../../../src/ui/RemoteDirLister';
import { RemoteError, type RemoteFs, type RemoteStat } from '../../../src/types';
import { FakeConnection, MemoryRemoteFs } from '../../helpers/MemoryRemoteFs';
import { makeConfig } from '../../helpers/config';

function setup(filesExclude: string[] = []) {
  const remote = new MemoryRemoteFs();
  remote.put('/srv/site/index.php', 'x');
  remote.put('/srv/site/b.txt', 'x');
  remote.put('/srv/site/logs/today.log', 'x');
  remote.put('/srv/site/cache/a.bin', 'x');
  remote.put('/srv/shared/uploads/pic.jpg', 'x');
  remote.put('/srv/shared/config.ini', 'x');
  remote.link('/srv/site/uploads', '/srv/shared/uploads');
  remote.link('/srv/site/config.ini', '/srv/shared/config.ini');
  remote.link('/srv/site/old', '/srv/gone');
  const cfg = makeConfig({ remoteExplorer: { filesExclude, order: 0 } });
  const lister = new RemoteDirLister(() => new FakeConnection(remote));
  return { remote, cfg, lister };
}

const view = (rows: Awaited<ReturnType<RemoteDirLister['list']>>) =>
  rows.map((r) => `${r.isDir ? 'dir ' : 'file'} ${r.entry.name}${r.link ? ` (${r.link} link)` : ''}`);

describe('RemoteDirLister', () => {
  it('shows links as what they point to, broken ones as files, folders first', async () => {
    const { cfg, lister } = setup();
    expect(view(await lister.list(cfg, '/srv/site'))).toEqual([
      'dir  cache',
      'dir  logs',
      'dir  uploads (ok link)',
      'file b.txt',
      'file config.ini (ok link)',
      'file index.php',
      'file old (broken link)',
    ]);
    expect((await lister.list(cfg, '/srv/site')).find((r) => r.entry.name === 'uploads')?.path).toBe('/srv/site/uploads');
  });

  it('hides remoteExplorer.filesExclude matches (gitignore style, relative to remotePath)', async () => {
    const { cfg, lister } = setup(['*.txt', 'cache/', 'uploads/', 'logs/*.log']);
    expect(view(await lister.list(cfg, '/srv/site'))).toEqual([
      'dir  logs',
      'file config.ini (ok link)',
      'file index.php',
      'file old (broken link)',
    ]);
    expect(view(await lister.list(cfg, '/srv/site/logs'))).toEqual([]);
  });

  it('a folder-only pattern hides a link to a folder but not a link to a file', async () => {
    const { cfg, lister } = setup(['config.ini/', 'uploads']);
    const names = (await lister.list(cfg, '/srv/site')).map((r) => r.entry.name);
    expect(names).toContain('config.ini');
    expect(names).not.toContain('uploads');
  });

  it('linkTarget: FTP-style "symlink" answers are settled by trying to list', async () => {
    const answers = new Map<string, RemoteStat | Error | undefined>([
      ['/d', { type: 'symlink', size: 0, mtime: 0 }],
      ['/f', { type: 'symlink', size: 0, mtime: 0 }],
      ['/gone', new RemoteError('NOT_FOUND', 'no')],
      ['/denied', new RemoteError('PERMISSION', 'no')],
      ['/down', new RemoteError('CONNECT_FAILED', 'down')],
    ]);
    const rfs = {
      async stat(p: string) {
        const a = answers.get(p);
        if (a instanceof Error) throw a;
        return a;
      },
      async list(p: string) {
        if (p === '/d') return [];
        throw new RemoteError('UNKNOWN', 'not a folder');
      },
    } as unknown as RemoteFs;
    expect(await RemoteDirLister.linkTarget(rfs, '/d')).toBe('dir');
    expect(await RemoteDirLister.linkTarget(rfs, '/f')).toBe('file');
    expect(await RemoteDirLister.linkTarget(rfs, '/gone')).toBe('broken');
    expect(await RemoteDirLister.linkTarget(rfs, '/missing')).toBe('broken');
    expect(await RemoteDirLister.linkTarget(rfs, '/denied')).toBe('file');
    await expect(RemoteDirLister.linkTarget(rfs, '/down')).rejects.toThrow('down');
  });

  it('orders configs by remoteExplorer.order, keeping file order for ties', () => {
    const c = (name: string, order: number) => makeConfig({ name, remoteExplorer: { filesExclude: [], order } });
    const out = RemoteDirLister.orderConfigs([c('a', 0), c('b', -1), c('c', 2), c('d', 0)]);
    expect(out.map((x) => x.name)).toEqual(['b', 'a', 'd', 'c']);
  });
});
