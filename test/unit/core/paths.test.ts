import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { joinRemote, normalizeRel, relFromLocal, relFromRemote, toLocal, toRemote } from '../../../src/core/paths';

const root = path.resolve('/work/site');

describe('joinRemote', () => {
  it('joins and normalises', () => {
    expect(joinRemote('/srv', 'site', 'a.php')).toBe('/srv/site/a.php');
    expect(joinRemote('/srv/', '/site/')).toBe('/srv/site');
    expect(joinRemote('/srv\\site', 'x\\y')).toBe('/srv/site/x/y');
    expect(joinRemote('/srv/./a/../b')).toBe('/srv/b');
  });
  it('gives / for the root and empty input', () => {
    expect(joinRemote('/')).toBe('/');
    expect(joinRemote('')).toBe('/');
    expect(joinRemote()).toBe('/');
  });
});

describe('normalizeRel', () => {
  it('cleans separators and leading parts', () => {
    expect(normalizeRel('a\\b\\c.txt')).toBe('a/b/c.txt');
    expect(normalizeRel('./a/b')).toBe('a/b');
    expect(normalizeRel('/a/b')).toBe('a/b');
    expect(normalizeRel('a//b')).toBe('a/b');
    expect(normalizeRel('.')).toBe('');
    expect(normalizeRel('')).toBe('');
    expect(normalizeRel('dir/')).toBe('dir/');
  });
});

describe('toRemote / toLocal', () => {
  it('maps rel paths onto both roots', () => {
    expect(toRemote({ remotePath: '/srv/site' }, 'css/a.css')).toBe('/srv/site/css/a.css');
    expect(toRemote({ remotePath: '/srv/site/' }, '')).toBe('/srv/site');
    expect(toRemote({ remotePath: '/' }, 'a')).toBe('/a');
    expect(toLocal({ localRoot: root }, 'css/a.css')).toBe(path.join(root, 'css', 'a.css'));
    expect(toLocal({ localRoot: root }, '')).toBe(root);
  });
});

describe('relFromLocal', () => {
  it('returns the POSIX rel path inside the root', () => {
    expect(relFromLocal({ localRoot: root }, path.join(root, 'css', 'a.css'))).toBe('css/a.css');
    expect(relFromLocal({ localRoot: root }, root)).toBe('');
  });
  it('rejects paths outside the root', () => {
    expect(relFromLocal({ localRoot: root }, path.resolve('/work/other/a'))).toBeUndefined();
    expect(relFromLocal({ localRoot: root }, path.resolve('/work/site-2/a'))).toBeUndefined();
    expect(relFromLocal({ localRoot: root }, path.resolve('/work'))).toBeUndefined();
  });
  it('accepts names that start with two dots', () => {
    expect(relFromLocal({ localRoot: root }, path.join(root, '..hidden'))).toBe('..hidden');
  });
  it.runIf(process.platform === 'win32')('ignores case on Windows and keeps the file name case', () => {
    expect(relFromLocal({ localRoot: 'D:\\Work\\Site' }, 'd:\\work\\site\\CSS\\A.css')).toBe('CSS/A.css');
  });
});

describe('relFromRemote', () => {
  it('returns the rel path under remotePath', () => {
    expect(relFromRemote({ remotePath: '/srv/site' }, '/srv/site/a/b.php')).toBe('a/b.php');
    expect(relFromRemote({ remotePath: '/srv/site/' }, '/srv/site')).toBe('');
    expect(relFromRemote({ remotePath: '/' }, '/a/b')).toBe('a/b');
  });
  it('rejects paths outside remotePath', () => {
    expect(relFromRemote({ remotePath: '/srv/site' }, '/srv/site2/a')).toBeUndefined();
    expect(relFromRemote({ remotePath: '/srv/site' }, '/srv')).toBeUndefined();
  });
});
