import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { FileStateStore, writeFileAtomic } from '../../../src/core/FileStateStore';
import type { FileRecord } from '../../../src/types';
import { TempDirs } from './tmpdir';

const tmp = new TempDirs();
afterEach(async () => {
  vi.useRealTimers();
  await tmp.cleanup();
});

const rec = (n = 1): FileRecord => ({ remoteSize: n, remoteMtime: 1000 * n, localSize: n, localMtime: 2000 * n, localHash: `h${n}`, at: 5 });
const exists = (p: string) => fs.access(p).then(() => true, () => false);

describe('FileStateStore', () => {
  it('starts empty when the file is missing and creates .vscode on write', async () => {
    const dir = await tmp.make();
    const file = path.join(dir, '.vscode', 'sftp-state.json');
    const s = await FileStateStore.open(file);
    expect(s.get('p', 'a')).toBeUndefined();
    s.set('p', 'a', rec());
    await s.flush();
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ version: 1, profiles: { p: { a: rec() } } });
  });

  it('keeps records per profile and reloads them', async () => {
    const file = path.join(await tmp.make(), 'state.json');
    const s = await FileStateStore.open(file);
    s.set('p1', 'a.txt', rec(1));
    s.set('p2', 'a.txt', rec(2));
    s.set('p1', 'b/c.txt', rec(3));
    s.delete('p1', 'b/c.txt');
    s.delete('p1', 'never-there');
    await s.flush();
    const s2 = await FileStateStore.open(file);
    expect(s2.get('p1', 'a.txt')).toEqual(rec(1));
    expect(s2.get('p2', 'a.txt')).toEqual(rec(2));
    expect(s2.get('p1', 'b/c.txt')).toBeUndefined();
  });

  it('stores a copy, so later changes to the caller object do not leak in', async () => {
    const s = await FileStateStore.open(path.join(await tmp.make(), 's.json'));
    const r = rec();
    s.set('p', 'a', r);
    r.localHash = 'changed';
    expect(s.get('p', 'a')?.localHash).toBe('h1');
  });

  it('debounces writes: one write 500 ms after the last change', async () => {
    const file = path.join(await tmp.make(), 's.json');
    const s = await FileStateStore.open(file);
    vi.useFakeTimers();
    s.set('p', 'a', rec(1));
    await vi.advanceTimersByTimeAsync(300);
    s.set('p', 'b', rec(2));
    await vi.advanceTimersByTimeAsync(300);
    expect(await exists(file)).toBe(false); // 600 ms since first change, 300 since last
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    // The timer has fired and started the write; wait for it to land without calling flush.
    for (let i = 0; i < 100 && !(await exists(file)); i++) await new Promise((r) => setTimeout(r, 10));
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(Object.keys(data.profiles.p).sort()).toEqual(['a', 'b']);
  });

  it('flush writes at once and is a no-op when nothing changed', async () => {
    const file = path.join(await tmp.make(), 's.json');
    const s = await FileStateStore.open(file);
    await s.flush();
    expect(await exists(file)).toBe(false);
    s.set('p', 'a', rec());
    await s.flush();
    expect(await exists(file)).toBe(true);
  });

  it('leaves no temp files behind', async () => {
    const dir = await tmp.make();
    const s = await FileStateStore.open(path.join(dir, 's.json'));
    for (let i = 0; i < 5; i++) {
      s.set('p', `f${i}`, rec(i));
      await s.flush();
    }
    expect(await fs.readdir(dir)).toEqual(['s.json']);
  });

  it('keeps a corrupt file as .bak and starts empty', async () => {
    const dir = await tmp.make();
    const file = path.join(dir, 's.json');
    await fs.writeFile(file, '{"version":1,"profiles":{"p":{"a":');
    const s = await FileStateStore.open(file);
    expect(s.get('p', 'a')).toBeUndefined();
    expect(await fs.readFile(file + '.bak', 'utf8')).toBe('{"version":1,"profiles":{"p":{"a":');
    s.set('p', 'b', rec());
    await s.flush();
    expect((await FileStateStore.open(file)).get('p', 'b')).toEqual(rec());
  });

  it('treats the wrong shape as corrupt and drops bad records', async () => {
    const dir = await tmp.make();
    const file = path.join(dir, 's.json');
    await fs.writeFile(file, '[1,2,3]');
    await FileStateStore.open(file);
    expect(await exists(file + '.bak')).toBe(true);
    await fs.writeFile(file, JSON.stringify({ version: 1, profiles: { p: { good: rec(), bad: { remoteSize: 'x' } } } }));
    const s = await FileStateStore.open(file);
    expect(s.get('p', 'good')).toEqual(rec());
    expect(s.get('p', 'bad')).toBeUndefined();
  });

  it('writeFileAtomic replaces an existing file', async () => {
    const file = path.join(await tmp.make(), 'x.json');
    await writeFileAtomic(file, 'one');
    await writeFileAtomic(file, 'two');
    expect(await fs.readFile(file, 'utf8')).toBe('two');
  });
});
