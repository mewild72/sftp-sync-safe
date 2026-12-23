import { describe, expect, it } from 'vitest';
import { Comparer } from '../../../src/core/Comparer';
import type { FileRecord, LocalEntry, RemoteEntry } from '../../../src/types';
import { MemoryState } from '../../helpers/fakes';

const P = 'profile#0#';
const L = (size: number, mtime: number, rel = 'a.txt'): LocalEntry => ({ rel, type: 'file', size, mtime });
const R = (size: number, mtime: number, name = 'a.txt'): RemoteEntry => ({ name, type: 'file', size, mtime });
const REC: FileRecord = { remoteSize: 10, remoteMtime: 5000, localSize: 10, localMtime: 7000, localHash: 'H', at: 1 };

function make(opts: { rec?: FileRecord; localHash?: string; remoteHash?: string; offset?: number } = {}) {
  const state = new MemoryState();
  if (opts.rec) state.set(P, 'a.txt', opts.rec);
  const hashed: string[] = [];
  const c = new Comparer({
    state,
    profileKey: P,
    clockOffsetMs: opts.offset ?? 0,
    hashLocal: async (rel) => {
      hashed.push(rel);
      return opts.localHash ?? 'H';
    },
    remoteHashes: opts.remoteHash === undefined ? undefined : new Map([['a.txt', opts.remoteHash]]),
  });
  return { c, hashed };
}

describe('Comparer: one side only', () => {
  it('remote only is newOnServer, local only is onlyLocal', async () => {
    const { c } = make();
    expect(await c.classify('a.txt', undefined, R(1, 1))).toBe('newOnServer');
    expect(await c.classify('a.txt', L(1, 1), undefined)).toBe('onlyLocal');
    expect(await c.classify('a.txt')).toBe('same');
  });
  it('folders on both sides are same; a file against a folder or link is a conflict', async () => {
    const { c } = make();
    const dirL: LocalEntry = { rel: 'd', type: 'dir', size: 0, mtime: 1 };
    const dirR: RemoteEntry = { name: 'd', type: 'dir', size: 0, mtime: 9 };
    expect(await c.classify('d', dirL, dirR)).toBe('same');
    expect(await c.classify('d', L(1, 1), dirR)).toBe('changedInBoth');
    expect(await c.classify('d', dirL, R(1, 1))).toBe('changedInBoth');
    expect(await c.classify('d', L(1, 1), { name: 'd', type: 'symlink', size: 0, mtime: 1 })).toBe('changedInBoth');
  });
});

describe('Comparer: with a record', () => {
  it('nothing changed -> same, without hashing', async () => {
    const { c, hashed } = make({ rec: REC });
    expect(await c.classify('a.txt', L(10, 7000), R(10, 5000))).toBe('same');
    expect(hashed).toEqual([]);
  });
  it('sub-millisecond mtime noise is not a change', async () => {
    const { c, hashed } = make({ rec: { ...REC, localMtime: 7000.4 } });
    expect(await c.classify('a.txt', L(10, 7000), R(10, 5000))).toBe('same');
    expect(hashed).toEqual([]);
  });
  it('local mtime changed but content the same -> same (hashed once)', async () => {
    const { c, hashed } = make({ rec: REC, localHash: 'H' });
    expect(await c.classify('a.txt', L(10, 9000), R(10, 5000))).toBe('same');
    expect(hashed).toEqual(['a.txt']);
  });
  it('local mtime and content changed -> changedLocally', async () => {
    const { c } = make({ rec: REC, localHash: 'X' });
    expect(await c.classify('a.txt', L(10, 9000), R(10, 5000))).toBe('changedLocally');
  });
  it('local size changed -> changedLocally without hashing', async () => {
    const { c, hashed } = make({ rec: REC });
    expect(await c.classify('a.txt', L(11, 7000), R(10, 5000))).toBe('changedLocally');
    expect(hashed).toEqual([]);
  });
  it('server size or mtime changed -> changedOnServer', async () => {
    const { c } = make({ rec: REC });
    expect(await c.classify('a.txt', L(10, 7000), R(12, 5000))).toBe('changedOnServer');
    expect(await c.classify('a.txt', L(10, 7000), R(10, 6000))).toBe('changedOnServer');
  });
  it('server mtime changed but its hash matches the record -> not a server change', async () => {
    const { c } = make({ rec: REC, remoteHash: 'H' });
    expect(await c.classify('a.txt', L(10, 7000), R(10, 6000))).toBe('same');
    const other = make({ rec: REC, remoteHash: 'Z' });
    expect(await other.c.classify('a.txt', L(10, 7000), R(10, 6000))).toBe('changedOnServer');
  });
  it('both changed -> changedInBoth', async () => {
    const { c } = make({ rec: REC, localHash: 'X' });
    expect(await c.classify('a.txt', L(10, 9000), R(10, 6000))).toBe('changedInBoth');
    expect(await c.classify('a.txt', L(3, 7000), R(4, 5000))).toBe('changedInBoth');
  });
  it('clock offset does not matter with a record (server vs server clock)', async () => {
    const { c } = make({ rec: REC, offset: 3_600_000 });
    expect(await c.classify('a.txt', L(10, 7000), R(10, 5000))).toBe('same');
  });
});

describe('Comparer: no record', () => {
  it('same size and no hash possible -> same, without hashing', async () => {
    const { c, hashed } = make();
    expect(await c.classify('a.txt', L(10, 1), R(10, 999_999))).toBe('same');
    expect(hashed).toEqual([]);
  });
  it('same size and equal hashes -> same', async () => {
    const { c, hashed } = make({ localHash: 'Q', remoteHash: 'Q' });
    expect(await c.classify('a.txt', L(10, 1), R(10, 999_999))).toBe('same');
    expect(hashed).toEqual(['a.txt']);
  });
  it('same size, different hashes: server newer -> changedOnServer, else changedInBoth', async () => {
    const { c } = make({ localHash: 'Q', remoteHash: 'W' });
    expect(await c.classify('a.txt', L(10, 1000), R(10, 2000))).toBe('changedOnServer');
    expect(await c.classify('a.txt', L(10, 3000), R(10, 2000))).toBe('changedInBoth');
  });
  it('different size: server newer -> changedOnServer; local newer or equal -> changedInBoth; no hashing', async () => {
    const { c, hashed } = make({ remoteHash: 'W' });
    expect(await c.classify('a.txt', L(1, 1000), R(2, 2000))).toBe('changedOnServer');
    expect(await c.classify('a.txt', L(1, 3000), R(2, 2000))).toBe('changedInBoth');
    expect(await c.classify('a.txt', L(1, 2000), R(2, 2000))).toBe('changedInBoth');
    expect(hashed).toEqual([]);
  });
  it('applies the clock offset to the server mtime', async () => {
    // Server clock one hour ahead: a server mtime 30 min "ahead" is really 30 min older.
    const hour = 3_600_000;
    const { c } = make({ offset: hour });
    expect(await c.classify('a.txt', L(1, 10 * hour), R(2, 10 * hour + hour / 2))).toBe('changedInBoth');
    expect(await c.classify('a.txt', L(1, 10 * hour), R(2, 10 * hour + 2 * hour))).toBe('changedOnServer');
    // Server clock behind: a smaller server mtime can still be newer.
    const behind = make({ offset: -hour });
    expect(await behind.c.classify('a.txt', L(1, 10 * hour), R(2, 10 * hour - hour / 2))).toBe('changedOnServer');
    expect(behind.c.remoteMtimeLocal({ mtime: 5 })).toBe(5 + hour);
  });
});
