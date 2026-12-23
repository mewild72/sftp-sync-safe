import { describe, expect, it } from 'vitest';
import { RemoteSelection } from '../../../src/ui/RemoteSelection';
import { RemoteTreePaths } from '../../../src/ui/RemoteTreePaths';
import type { RemoteNode } from '../../../src/ui/remoteNode';
import type { ResolvedConfig } from '../../../src/types';
import { makeConfig } from '../../helpers/config';

const cfg = makeConfig({ remotePath: '/srv/site', localRoot: '/work/site' });
const other = makeConfig({ remotePath: '/srv/site', profile: 'live', host: 'live.example.com' });

function file(path: string, c: ResolvedConfig = cfg, link?: 'ok' | 'broken'): RemoteNode {
  return { kind: 'file', cfg: c, path, entry: { name: path.split('/').pop()!, type: link ? 'symlink' : 'file', size: 1, mtime: 0 }, ...(link ? { link } : {}) };
}
function dir(path: string, c: ResolvedConfig = cfg, link?: 'ok'): RemoteNode {
  return { kind: 'dir', cfg: c, path, entry: { name: path.split('/').pop()!, type: link ? 'symlink' : 'dir', size: 0, mtime: 0 }, ...(link ? { link } : {}) };
}
const root = (c: ResolvedConfig = cfg): RemoteNode => ({ kind: 'root', cfg: c, path: c.remotePath });
const paths = (s: RemoteSelection) => s.nodes.map((n) => n.path);

describe('RemoteSelection.of', () => {
  it('acts on all selected rows when the clicked row is one of them', () => {
    const a = file('/srv/site/a.php');
    const b = file('/srv/site/b.php');
    expect(paths(RemoteSelection.of(a, [a, b]))).toEqual(['/srv/site/a.php', '/srv/site/b.php']);
  });

  it('acts on the clicked row only when it is outside the selection (right-click elsewhere)', () => {
    const a = file('/srv/site/a.php');
    const b = file('/srv/site/b.php');
    const c = file('/srv/site/c.php');
    expect(paths(RemoteSelection.of(c, [a, b]))).toEqual(['/srv/site/c.php']);
  });

  it('matches rows by profile and path, not object identity, and drops duplicates', () => {
    const a = file('/srv/site/a.php');
    const again = file('/srv/site/a.php');
    expect(paths(RemoteSelection.of(again, [a, file('/srv/site/a.php'), file('/srv/site/b.php')]))).toEqual(['/srv/site/a.php', '/srv/site/b.php']);
  });

  it('ignores arguments that are not rows (palette, keybindings)', () => {
    expect(RemoteSelection.of(undefined, undefined).size).toBe(0);
    expect(RemoteSelection.of({ fsPath: 'x' }, 'nope').size).toBe(0);
    expect(paths(RemoteSelection.of(file('/srv/site/a.php')))).toEqual(['/srv/site/a.php']);
  });
});

describe('RemoteSelection.topLevel', () => {
  it('drops rows inside a selected folder of the same profile', () => {
    const s = RemoteSelection.of(undefined, [dir('/srv/site/css'), file('/srv/site/css/a.css'), file('/srv/site/css2/b.css'), file('/srv/site/index.php')]);
    expect(paths(s.topLevel())).toEqual(['/srv/site/css', '/srv/site/css2/b.css', '/srv/site/index.php']);
  });

  it('keeps rows of another profile even under the same path', () => {
    const s = RemoteSelection.of(undefined, [dir('/srv/site/css'), file('/srv/site/css/a.css', other)]);
    expect(s.topLevel().size).toBe(2);
  });

  it('a selected link to a folder covers rows under it, so a delete never reaches into the target', () => {
    const s = RemoteSelection.of(undefined, [dir('/srv/site/uploads', cfg, 'ok'), file('/srv/site/uploads/pic.jpg')]);
    expect(paths(s.topLevel())).toEqual(['/srv/site/uploads']);
  });

  it('a root covers everything of its profile; withoutRoots removes it', () => {
    const s = RemoteSelection.of(undefined, [root(), file('/srv/site/a.php')]);
    expect(paths(s.topLevel())).toEqual(['/srv/site']);
    expect(paths(s.withoutRoots())).toEqual(['/srv/site/a.php']);
  });
});

describe('RemoteSelection labels', () => {
  it('counts files, folders and links in plain words', () => {
    expect(RemoteSelection.of(undefined, [file('/srv/site/a'), file('/srv/site/b'), file('/srv/site/c')]).label('Download')).toBe('Download (3 files)');
    expect(RemoteSelection.of(file('/srv/site/a')).label('Download')).toBe('Download (1 file)');
    expect(RemoteSelection.of(undefined, [file('/srv/site/a'), dir('/srv/site/d'), dir('/srv/site/e')]).describe()).toBe('1 file and 2 folders');
    expect(
      RemoteSelection.of(undefined, [file('/srv/site/a'), file('/srv/site/b'), dir('/srv/site/d'), file('/srv/site/l', cfg, 'broken')]).describe(),
    ).toBe('2 files, 1 folder and 1 link');
    expect(RemoteSelection.of().describe()).toBe('nothing');
  });

  it('groups by profile in selection order', () => {
    const groups = RemoteSelection.of(undefined, [file('/srv/site/a', other), file('/srv/site/b'), file('/srv/site/c', other)]).byProfile();
    expect(groups.map((g) => [g.cfg.profile, g.nodes.map((n) => n.path)])).toEqual([
      ['live', ['/srv/site/a', '/srv/site/c']],
      [undefined, ['/srv/site/b']],
    ]);
  });
});

describe('RemoteSelection.deleteQuestion', () => {
  it('names a single file', () => {
    const q = RemoteSelection.of(file('/srv/site/a.php')).deleteQuestion('example.com');
    expect(q.message).toBe('Delete a.php on example.com?');
    expect(q.detail).toBe("/srv/site/a.php\n\nThis can't be undone.");
  });

  it('says a folder goes with everything inside it, and a link only as the link', () => {
    expect(RemoteSelection.of(dir('/srv/site/css')).deleteQuestion('h').detail).toContain('The folder is deleted with everything inside it.');
    expect(RemoteSelection.of(dir('/srv/site/up', cfg, 'ok')).deleteQuestion('h').detail).toContain('Only the link is removed, not what it points to.');
  });

  it('gives the count for several rows and lists at most ten paths', () => {
    const many = Array.from({ length: 12 }, (_, i) => file(`/srv/site/f${i}`));
    const q = RemoteSelection.of(undefined, [...many, dir('/srv/site/d')]).deleteQuestion('example.com');
    expect(q.message).toBe('Delete 12 files and 1 folder on example.com?');
    expect(q.detail.split('\n').filter((l) => l.startsWith('/srv/'))).toHaveLength(10);
    expect(q.detail).toContain('...and 3 more');
    expect(q.detail).toContain('Folders are deleted with everything inside them.');
  });
});

describe('RemoteTreePaths', () => {
  it('parent of a row is its folder, and the top row has none', () => {
    expect(RemoteTreePaths.parentOf(cfg, '/srv/site/css/a.css')).toBe('/srv/site/css');
    expect(RemoteTreePaths.parentOf(cfg, '/srv/site/a.css')).toBe('/srv/site');
    expect(RemoteTreePaths.parentOf(cfg, '/srv/site')).toBeUndefined();
    expect(RemoteTreePaths.parentOf(cfg, '/srv/site/')).toBeUndefined();
    expect(RemoteTreePaths.parentOf(cfg, '/srv/other/x')).toBeUndefined();
  });

  it('lists the folders to expand, top row first', () => {
    expect(RemoteTreePaths.ancestors(cfg, '/srv/site/a/b/c.txt')).toEqual(['/srv/site', '/srv/site/a', '/srv/site/a/b']);
    expect(RemoteTreePaths.ancestors(cfg, '/srv/site')).toEqual([]);
    const top = makeConfig({ remotePath: '/' });
    expect(RemoteTreePaths.ancestors(top, '/www/x')).toEqual(['/', '/www']);
  });

  it('maps a local file or folder to its server path', () => {
    const local = makeConfig({ remotePath: '/srv/site', localRoot: process.platform === 'win32' ? 'C:\\work\\site' : '/work/site' });
    const sep = process.platform === 'win32' ? '\\' : '/';
    expect(RemoteTreePaths.remoteFor(local, `${local.localRoot}${sep}css${sep}a.css`)).toBe('/srv/site/css/a.css');
    expect(RemoteTreePaths.remoteFor(local, local.localRoot)).toBe('/srv/site');
    expect(RemoteTreePaths.remoteFor(local, `${local.localRoot}-other${sep}a.css`)).toBeUndefined();
  });
});
