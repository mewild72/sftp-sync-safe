import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { scanLocal } from '../../../src/core/LocalScanner';
import { IgnoreRules } from '../../../src/core/ignore';
import { makeConfig } from '../../helpers/config';
import { TempDirs, writeTree } from './tmpdir';

const tmp = new TempDirs();
afterEach(() => tmp.cleanup());

describe('scanLocal', () => {
  it('lists files and folders with POSIX rel keys, sizes and mtimes', async () => {
    const root = await tmp.make();
    await writeTree(root, { 'index.php': 'hello', 'css/site.css': 'body{}', 'css/img/a.png': 'x' });
    await fs.mkdir(path.join(root, 'empty'));
    const when = new Date('2025-01-02T03:04:05.000Z');
    await fs.utimes(path.join(root, 'index.php'), when, when);
    const { base } = await IgnoreRules.create(makeConfig({ localRoot: root }));
    const m = await scanLocal(root, base);
    expect([...m.keys()].sort()).toEqual(['css', 'css/img', 'css/img/a.png', 'css/site.css', 'empty', 'index.php']);
    expect(m.get('index.php')).toEqual({ rel: 'index.php', type: 'file', size: 5, mtime: when.getTime() });
    expect(m.get('css')?.type).toBe('dir');
    expect(m.get('empty')?.type).toBe('dir');
  });

  it('skips ignored files and does not enter ignored folders', async () => {
    const root = await tmp.make();
    await writeTree(root, {
      'a.txt': '1',
      'node_modules/x/y.js': '2',
      '.vscode/sftp.json': '{}',
      '.vscode/settings.json': '{}',
      '.git/HEAD': 'ref',
      'logs/a.log': 'l',
    });
    const { base } = await IgnoreRules.create(makeConfig({ localRoot: root, ignore: ['node_modules', '*.log'] }));
    const m = await scanLocal(root, base);
    expect([...m.keys()].sort()).toEqual(['.vscode', '.vscode/settings.json', 'a.txt', 'logs']);
  });

  it('does not enter a folder the matcher ignores', async () => {
    const root = await tmp.make();
    await writeTree(root, { 'skip/a.txt': '1', 'b.txt': '2' });
    const seen: string[] = [];
    const m = await scanLocal(root, {
      ignores: (rel, isDir) => {
        seen.push(rel);
        return isDir && rel === 'skip';
      },
    });
    expect([...m.keys()]).toEqual(['b.txt']);
    expect(seen).not.toContain('skip/a.txt');
  });

  it('returns an empty map for a missing root', async () => {
    const root = await tmp.make();
    const m = await scanLocal(path.join(root, 'nope'), { ignores: () => false });
    expect(m.size).toBe(0);
  });

  it('follows links to files and skips links to folders', async () => {
    const root = await tmp.make();
    await writeTree(root, { 'real/a.txt': 'abc', 'f.txt': 'xyz1' });
    let linked = true;
    try {
      await fs.symlink(path.join(root, 'real'), path.join(root, 'dirlink'), 'junction');
      await fs.symlink(path.join(root, 'f.txt'), path.join(root, 'filelink'), 'file');
    } catch {
      linked = false; // no symlink rights on this machine
    }
    const m = await scanLocal(root, { ignores: () => false });
    if (!linked) {
      expect(m.has('real/a.txt')).toBe(true);
      return;
    }
    expect(m.has('dirlink')).toBe(false);
    expect(m.get('filelink')).toMatchObject({ type: 'file', size: 4 });
  });
});
