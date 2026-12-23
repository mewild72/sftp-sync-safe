import { describe, expect, it } from 'vitest';
import { Comparer } from '../../../src/core/Comparer';
import { Planner } from '../../../src/core/Planner';
import type { FileRecord, LocalEntry, Plan, RemoteEntry, ResolvedConfig, SyncOption } from '../../../src/types';
import { makeConfig } from '../../helpers/config';
import { MemoryState } from '../../helpers/fakes';

const P = 'p#0#';

type Spec = { l?: [number, number]; r?: [number, number]; rec?: [number, number, number, number] };
// [size, mtime]; rec = [remoteSize, remoteMtime, localSize, localMtime]
const FILES: Record<string, Spec> = {
  'same.txt': { l: [10, 7000], r: [10, 5000], rec: [10, 5000, 10, 7000] },
  'srv.txt': { l: [10, 7000], r: [11, 6000], rec: [10, 5000, 10, 7000] }, // server changed, server mtime not newer than local
  'srv2.txt': { l: [10, 7000], r: [11, 9000], rec: [10, 5000, 10, 7000] }, // server changed, newer
  'loc.txt': { l: [12, 8000], r: [10, 5000], rec: [10, 5000, 10, 7000] }, // local changed, newer
  'loc2.txt': { l: [12, 1000], r: [10, 5000], rec: [10, 5000, 10, 7000] }, // local changed, older than server
  'both.txt': { l: [13, 8000], r: [14, 9000], rec: [10, 5000, 10, 7000] },
  'new.txt': { r: [3, 5000] },
  'css/a.css': { r: [4, 5000] },
  'only.txt': { l: [5, 7000] },
  'old/x.txt': { l: [6, 7000] },
};
const REMOTE_DIRS = ['css', 'rdir'];
const LOCAL_DIRS = ['old', 'ldir'];

function fixture(files: Record<string, Spec> = FILES, remoteDirs = REMOTE_DIRS, localDirs = LOCAL_DIRS) {
  const local = new Map<string, LocalEntry>();
  const remote = new Map<string, RemoteEntry>();
  const state = new MemoryState();
  for (const [rel, s] of Object.entries(files)) {
    if (s.l) local.set(rel, { rel, type: 'file', size: s.l[0], mtime: s.l[1] });
    if (s.r) remote.set(rel, { name: rel.split('/').pop()!, type: 'file', size: s.r[0], mtime: s.r[1] });
    if (s.rec) {
      const rec: FileRecord = { remoteSize: s.rec[0], remoteMtime: s.rec[1], localSize: s.rec[2], localMtime: s.rec[3], localHash: 'H', at: 1 };
      state.set(P, rel, rec);
    }
  }
  for (const d of remoteDirs) remote.set(d, { name: d, type: 'dir', size: 0, mtime: 1 });
  for (const d of localDirs) local.set(d, { rel: d, type: 'dir', size: 0, mtime: 1 });
  return { local, remote, state };
}

function planner(over: Partial<ResolvedConfig> = {}, offset = 0, f = fixture()) {
  const cfg = makeConfig({ previewThreshold: 100, ...over });
  const comparer = new Comparer({ state: f.state, profileKey: P, clockOffsetMs: offset, hashLocal: async () => 'H' });
  return { p: new Planner(cfg, comparer), ...f };
}

/** rel -> "kind:checked" for compact asserts. */
function summary(plan: Plan): Record<string, string> {
  return Object.fromEntries(plan.actions.map((a) => [a.rel, `${a.kind}:${a.checked ? 'on' : 'off'}`]));
}

/** Sync without syncOption.delete lists no deletes; project runs list them unticked. */
function withoutDeletes(s: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(s).filter(([, v]) => !v.startsWith('delete')));
}

const EXPECTED_COUNTS = { same: 1, changedOnServer: 2, changedLocally: 2, changedInBoth: 1, newOnServer: 2, onlyLocal: 2 };

describe('Planner.planDownloadProject', () => {
  it('follows the download defaults table', async () => {
    const { p, local, remote } = planner();
    const plan = await p.planDownloadProject(local, remote);
    expect(summary(plan)).toEqual({
      'srv.txt': 'download:on',
      'srv2.txt': 'download:on',
      'both.txt': 'download:off',
      'loc.txt': 'download:off',
      'loc2.txt': 'download:off',
      'new.txt': 'download:on',
      'css/a.css': 'download:on',
      'rdir/': 'mkdirLocal:on',
      // Local-only files and folders are listed, never ticked.
      'only.txt': 'deleteLocal:off',
      'old/x.txt': 'deleteLocal:off',
      'old/': 'deleteLocal:off',
      'ldir/': 'deleteLocal:off',
    });
    expect(plan.counts).toEqual(EXPECTED_COUNTS);
    expect(plan.direction).toBe('download');
    expect(plan.title).toBe('Download project');
    expect(plan.needsConfirm).toBe(true); // changedInBoth present
    expect(plan.actions.every((a) => typeof a.reason === 'string' && a.reason.length > 0)).toBe(true);
    expect(plan.actions.find((a) => a.rel === 'new.txt')).toMatchObject({ category: 'newOnServer', size: 3 });
  });

  it('ignores ignoreExisting/skipCreate/update', async () => {
    const { p, local, remote } = planner({ syncOption: { ignoreExisting: true, skipCreate: true, update: true } });
    const plan = await p.planDownloadProject(local, remote);
    expect(summary(plan)['new.txt']).toBe('download:on');
    expect(summary(plan)['srv.txt']).toBe('download:on');
  });

  it('with syncOption.delete lists local-only files and folders as unticked deletes, folders last', async () => {
    const { p, local, remote } = planner({ syncOption: { delete: true } });
    const plan = await p.planDownloadProject(local, remote);
    const s = summary(plan);
    expect(s['only.txt']).toBe('deleteLocal:off');
    expect(s['old/x.txt']).toBe('deleteLocal:off');
    expect(s['old/']).toBe('deleteLocal:off');
    expect(s['ldir/']).toBe('deleteLocal:off');
    const rels = plan.actions.map((a) => a.rel);
    expect(rels.indexOf('old/')).toBeGreaterThan(rels.indexOf('old/x.txt'));
    expect(plan.needsConfirm).toBe(true);
  });

  it('a clean plan under the threshold runs without preview', async () => {
    const { p, local, remote } = planner({ previewThreshold: 20 }, 0, fixture({ 'new.txt': { r: [1, 1] }, 'same.txt': FILES['same.txt'] }, [], []));
    const plan = await p.planDownloadProject(local, remote);
    expect(plan.needsConfirm).toBe(false);
    expect(plan.counts.same).toBe(1);
  });

  it('needs a preview over the threshold or on a live profile', async () => {
    const many: Record<string, Spec> = {};
    for (let i = 0; i < 5; i++) many[`f${i}`] = { r: [1, 1] };
    const over = planner({ previewThreshold: 4 }, 0, fixture(many, [], []));
    expect((await over.p.planDownloadProject(over.local, over.remote)).needsConfirm).toBe(true);
    const at = planner({ previewThreshold: 5 }, 0, fixture(many, [], []));
    expect((await at.p.planDownloadProject(at.local, at.remote)).needsConfirm).toBe(false);
    const live = planner({ previewThreshold: 50, live: true }, 0, fixture(many, [], []));
    expect((await live.p.planDownloadProject(live.local, live.remote)).needsConfirm).toBe(true);
  });

  it('first download into an empty folder downloads everything; no record + same size = same', async () => {
    const f = fixture({ 'a.txt': { l: [5, 100], r: [5, 9000] }, 'b.txt': { r: [2, 1] }, 'c/d.txt': { r: [2, 1] } }, ['c'], []);
    const { p, local, remote } = planner({}, 0, f);
    const plan = await p.planDownloadProject(local, remote);
    expect(summary(plan)).toEqual({ 'b.txt': 'download:on', 'c/d.txt': 'download:on' });
    expect(plan.counts.same).toBe(1);
  });

  it('no record: differing file with newer server copy is downloaded; newer local copy is a conflict', async () => {
    const f = fixture({ 'up.txt': { l: [5, 100], r: [6, 9000] }, 'mine.txt': { l: [5, 9000], r: [6, 100] } }, [], []);
    const { p, local, remote } = planner({}, 0, f);
    const s = summary(await p.planDownloadProject(local, remote));
    expect(s).toEqual({ 'up.txt': 'download:on', 'mine.txt': 'download:off' });
  });

  it('leaves remote symlinks alone and flags file/folder clashes', async () => {
    const f = fixture({ 'a.txt': { l: [1, 1] }, 'x': { l: [1, 1] } }, ['x'], []);
    f.remote.set('a.txt', { name: 'a.txt', type: 'symlink', size: 0, mtime: 1 });
    f.remote.set('lnk', { name: 'lnk', type: 'symlink', size: 0, mtime: 1 });
    const { p, local, remote } = planner({}, 0, f);
    const plan = await p.planDownloadProject(local, remote);
    expect(summary(plan)).toEqual({ x: 'download:off' });
    expect(plan.actions[0]).toMatchObject({ category: 'changedInBoth', reason: 'a file on one side, a folder on the other' });
    expect(plan.counts.changedInBoth).toBe(1);
    expect(plan.counts.onlyLocal).toBe(0);
  });

  it('does not mkdir folders that have files in them or exist locally', async () => {
    const f = fixture({ 'a/b/c.txt': { r: [1, 1] } }, ['a', 'a/b', 'e', 'e/f', 'both'], ['both']);
    const { p, local, remote } = planner({}, 0, f);
    expect(summary(await p.planDownloadProject(local, remote))).toEqual({ 'a/b/c.txt': 'download:on', 'e/f/': 'mkdirLocal:on' });
  });
});

describe('Planner.planUploadProject', () => {
  it('mirrors the defaults with roles swapped', async () => {
    const { p, local, remote } = planner();
    const plan = await p.planUploadProject(local, remote);
    expect(summary(plan)).toEqual({
      'srv.txt': 'upload:off',
      'srv2.txt': 'upload:off',
      'both.txt': 'upload:off',
      'loc.txt': 'upload:on',
      'loc2.txt': 'upload:on',
      'only.txt': 'upload:on',
      'old/x.txt': 'upload:on',
      'ldir/': 'mkdirRemote:on',
      // Server-only files and folders are listed, never ticked.
      'new.txt': 'deleteRemote:off',
      'css/a.css': 'deleteRemote:off',
      'css/': 'deleteRemote:off',
      'rdir/': 'deleteRemote:off',
    });
    expect(plan.counts).toEqual(EXPECTED_COUNTS);
    expect(plan.title).toBe('Upload project');
    expect(plan.actions.find((a) => a.rel === 'loc.txt')?.size).toBe(12);
    expect(plan.actions.find((a) => a.rel === 'srv.txt')?.reason).toContain('overwrite');
  });

  it('with syncOption.delete lists server-only files and folders as unticked deleteRemote', async () => {
    const { p, local, remote } = planner({ syncOption: { delete: true } });
    const s = summary(await p.planUploadProject(local, remote));
    expect(s['new.txt']).toBe('deleteRemote:off');
    expect(s['css/a.css']).toBe('deleteRemote:off');
    expect(s['css/']).toBe('deleteRemote:off');
    expect(s['rdir/']).toBe('deleteRemote:off');
  });
});

describe('Planner.planSync download', () => {
  const run = async (opt: SyncOption, offset = 0) => {
    const { p, local, remote } = planner({ syncOption: opt }, offset);
    return p.planSync('download', local, remote);
  };

  it('no options: same as project download', async () => {
    const plan = await run({});
    expect(summary(plan)).toEqual(withoutDeletes(summary(await planner().p.planDownloadProject(fixture().local, fixture().remote))));
    expect(plan.title).toBe('Sync server to local');
  });

  it('delete: ticked deleteLocal for local-only files and folders', async () => {
    const plan = await run({ delete: true });
    const s = summary(plan);
    expect(s['only.txt']).toBe('deleteLocal:on');
    expect(s['old/x.txt']).toBe('deleteLocal:on');
    expect(s['old/']).toBe('deleteLocal:on');
    expect(s['ldir/']).toBe('deleteLocal:on');
    expect(plan.needsConfirm).toBe(true);
  });

  it('skipCreate: nothing new is created locally', async () => {
    const s = summary(await run({ skipCreate: true }));
    expect(s['new.txt']).toBeUndefined();
    expect(s['css/a.css']).toBeUndefined();
    expect(s['rdir/']).toBeUndefined();
    expect(s['srv.txt']).toBe('download:on');
  });

  it('ignoreExisting: only files missing locally', async () => {
    const s = summary(await run({ ignoreExisting: true }));
    expect(s).toEqual({ 'new.txt': 'download:on', 'css/a.css': 'download:on', 'rdir/': 'mkdirLocal:on' });
  });

  it('update: only when the server copy is newer', async () => {
    const s = summary(await run({ update: true }));
    expect(s['srv.txt']).toBeUndefined(); // server 6000 vs local 7000
    expect(s['srv2.txt']).toBe('download:on'); // server 9000
    expect(s['both.txt']).toBe('download:off'); // server newer, still a conflict
    expect(s['loc.txt']).toBeUndefined();
    expect(s['new.txt']).toBe('download:on');
  });

  it('update uses the clock offset', async () => {
    // Server clock 5 s behind: server 6000 means local 11000, newer than 7000.
    expect(summary(await run({ update: true }, -5000))['srv.txt']).toBe('download:on');
    // Server clock 5 s ahead: server 9000 means local 4000, older than 7000.
    expect(summary(await run({ update: true }, 5000))['srv2.txt']).toBeUndefined();
  });

  it('combines options', async () => {
    const s = summary(await run({ ignoreExisting: true, skipCreate: true, delete: true }));
    expect(s).toEqual({ 'only.txt': 'deleteLocal:on', 'old/x.txt': 'deleteLocal:on', 'old/': 'deleteLocal:on', 'ldir/': 'deleteLocal:on' });
  });
});

describe('Planner.planSync upload', () => {
  const run = async (opt: SyncOption, offset = 0) => {
    const { p, local, remote } = planner({ syncOption: opt }, offset);
    return p.planSync('upload', local, remote);
  };

  it('no options: same as project upload', async () => {
    const plan = await run({});
    expect(summary(plan)).toEqual(withoutDeletes(summary(await planner().p.planUploadProject(fixture().local, fixture().remote))));
    expect(plan.title).toBe('Sync local to server');
  });

  it('delete: ticked deleteRemote for server-only files and folders', async () => {
    const s = summary(await run({ delete: true }));
    expect(s['new.txt']).toBe('deleteRemote:on');
    expect(s['css/a.css']).toBe('deleteRemote:on');
    expect(s['css/']).toBe('deleteRemote:on');
    expect(s['rdir/']).toBe('deleteRemote:on');
  });

  it('skipCreate: nothing new is created on the server', async () => {
    const s = summary(await run({ skipCreate: true }));
    expect(s['only.txt']).toBeUndefined();
    expect(s['old/x.txt']).toBeUndefined();
    expect(s['ldir/']).toBeUndefined();
    expect(s['loc.txt']).toBe('upload:on');
  });

  it('ignoreExisting: only files missing on the server', async () => {
    expect(summary(await run({ ignoreExisting: true }))).toEqual({ 'only.txt': 'upload:on', 'old/x.txt': 'upload:on', 'ldir/': 'mkdirRemote:on' });
  });

  it('update: only when the local copy is newer (clock-adjusted)', async () => {
    const s = summary(await run({ update: true }));
    expect(s['loc.txt']).toBe('upload:on'); // local 8000 vs server 5000
    expect(s['loc2.txt']).toBeUndefined(); // local 1000
    expect(s['srv.txt']).toBe('upload:off'); // local 7000 > server 6000, still unticked
    expect(s['srv2.txt']).toBeUndefined();
    // Server clock 10 s behind: server 5000 is local 15000, so loc.txt is older.
    expect(summary(await run({ update: true }, -10_000))['loc.txt']).toBeUndefined();
  });
});

describe('Planner.planSync both', () => {
  it('the changed side wins, conflicts offer the newer side unticked, nothing is deleted', async () => {
    const { p, local, remote } = planner({ syncOption: { delete: true } });
    const plan = await p.planSync('both', local, remote);
    expect(summary(plan)).toEqual({
      'srv.txt': 'download:on',
      'srv2.txt': 'download:on',
      'loc.txt': 'upload:on',
      'loc2.txt': 'upload:on',
      'both.txt': 'download:off', // server 9000 newer than local 8000
      'new.txt': 'download:on',
      'css/a.css': 'download:on',
      'only.txt': 'upload:on',
      'old/x.txt': 'upload:on',
      'rdir/': 'mkdirLocal:on',
      'ldir/': 'mkdirRemote:on',
    });
    expect(plan.direction).toBe('both');
    expect(plan.title).toBe('Sync both ways');
    expect(plan.needsConfirm).toBe(true);
  });

  it('conflict with a newer local copy offers an unticked upload', async () => {
    const f = fixture({ 'c.txt': { l: [3, 9999], r: [4, 9000], rec: [1, 1, 1, 1] } }, [], []);
    const { p, local, remote } = planner({}, 0, f);
    expect(summary(await p.planSync('both', local, remote))).toEqual({ 'c.txt': 'upload:off' });
    // Server clock far behind: the same server file is now the newer one.
    const g = planner({}, -60_000, fixture({ 'c.txt': { l: [3, 9999], r: [4, 9000], rec: [1, 1, 1, 1] } }, [], []));
    expect(summary(await g.p.planSync('both', g.local, g.remote))).toEqual({ 'c.txt': 'download:off' });
  });

  it('skipCreate and ignoreExisting apply both ways', async () => {
    const a = planner({ syncOption: { skipCreate: true } });
    const sa = summary(await a.p.planSync('both', a.local, a.remote));
    expect(sa['new.txt']).toBeUndefined();
    expect(sa['only.txt']).toBeUndefined();
    expect(sa['rdir/']).toBeUndefined();
    const b = planner({ syncOption: { ignoreExisting: true } });
    const sb = summary(await b.p.planSync('both', b.local, b.remote));
    expect(Object.keys(sb).sort()).toEqual(['css/a.css', 'ldir/', 'new.txt', 'old/x.txt', 'only.txt', 'rdir/']);
  });
});

describe('Planner hashing', () => {
  it('hashes only files whose answer depends on it', async () => {
    const f = fixture(
      {
        'touched.txt': { l: [10, 9999], r: [10, 5000], rec: [10, 5000, 10, 7000] }, // size same, mtime differs -> hash
        'grown.txt': { l: [11, 9999], r: [10, 5000], rec: [10, 5000, 10, 7000] }, // size differs -> no hash
        'untouched.txt': { l: [10, 7000], r: [10, 5000], rec: [10, 5000, 10, 7000] },
        'norec.txt': { l: [10, 1], r: [10, 2] }, // no remote hash -> no hash
      },
      [],
      [],
    );
    const hashed: string[] = [];
    const comparer = new Comparer({ state: f.state, profileKey: P, clockOffsetMs: 0, hashLocal: async (rel) => (hashed.push(rel), 'H') });
    const plan = await new Planner(makeConfig(), comparer).planDownloadProject(f.local, f.remote);
    expect(hashed).toEqual(['touched.txt']);
    expect(plan.counts).toMatchObject({ same: 3, changedLocally: 1 });
  });
});
