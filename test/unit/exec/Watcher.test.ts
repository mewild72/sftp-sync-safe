import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { Watcher, type WatcherTimers } from '../../../src/watcher/Watcher';
import { LiveGuard } from '../../../src/core/LiveGuard';
import { RecentWritesMap } from '../../../src/core/RecentWritesMap';
import { makeConfig } from '../../helpers/config';
import { ScriptedPrompter } from '../../helpers/fakes';
import type { IgnoreMatcher, ResolvedConfig, TransferJob, WatcherConfig } from '../../../src/types';

/** Manual timers: advance(ms) fires due callbacks. */
class FakeTimers implements WatcherTimers {
  now = 0;
  private seq = 0;
  private items = new Map<number, { at: number; fn: () => void }>();
  setTimeout(fn: () => void, ms: number) { const id = ++this.seq; this.items.set(id, { at: this.now + ms, fn }); return id; }
  clearTimeout(h: unknown) { this.items.delete(h as number); }
  get count() { return this.items.size; }
  advance(ms: number) {
    this.now += ms;
    for (const [id, t] of [...this.items].sort((a, b) => a[1].at - b[1].at)) {
      if (t.at <= this.now) { this.items.delete(id); t.fn(); }
    }
  }
}

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const root = path.resolve('/work/site');
const abs = (rel: string) => path.join(root, ...rel.split('/'));
const ignoreNodeModules: IgnoreMatcher = { ignores: (rel) => rel.startsWith('node_modules') || rel.endsWith('.log') };

function setup(opts: {
  watcher?: Partial<WatcherConfig> | null; cfg?: Partial<ResolvedConfig>; choices?: (string | undefined)[];
  kinds?: Record<string, 'file' | 'dir' | undefined>;
} = {}) {
  const watcher: WatcherConfig | undefined =
    opts.watcher === null ? undefined : { files: '**/*', autoUpload: true, autoDelete: false, ...(opts.watcher ?? {}) };
  const cfg = makeConfig({ localRoot: root, watcher, ...(opts.cfg ?? {}) });
  const timers = new FakeTimers();
  const recent = new RecentWritesMap();
  const prompter = new ScriptedPrompter([], opts.choices ?? []);
  const batches: TransferJob[][] = [];
  const w = new Watcher({
    cfg, matcher: ignoreNodeModules, recent, guard: new LiveGuard(prompter), enqueue: (j) => batches.push(j),
    timers, kindOf: async (p) => (opts.kinds && p in opts.kinds ? opts.kinds[p] : 'file'),
  });
  const jobs = () => batches.flat();
  return { w, timers, recent, prompter, batches, jobs };
}

describe('Watcher', () => {
  it('settles events per path for 300 ms by default', async () => {
    const { w, timers, jobs } = setup();
    w.handle('change', abs('a.php'));
    timers.advance(200);
    w.handle('change', abs('a.php'));
    timers.advance(200);
    await flush();
    expect(jobs()).toEqual([]);
    timers.advance(100);
    await flush();
    expect(jobs()).toEqual([{ kind: 'upload', rel: 'a.php', source: 'watcher' }]);
  });

  it('settles each path on its own', async () => {
    const { w, timers, jobs } = setup();
    w.handle('create', abs('a.php'));
    timers.advance(150);
    w.handle('change', abs('css/b.css'));
    timers.advance(150);
    await flush();
    expect(jobs().map((j) => j.rel)).toEqual(['a.php']);
    timers.advance(150);
    await flush();
    expect(jobs().map((j) => j.rel)).toEqual(['a.php', 'css/b.css']);
  });

  it('honours a custom settle time', async () => {
    const s = setup();
    const w = new Watcher({
      cfg: makeConfig({ localRoot: root, watcher: { files: '**/*', autoUpload: true, autoDelete: false } }),
      matcher: ignoreNodeModules, recent: s.recent, guard: new LiveGuard(s.prompter), enqueue: (j) => s.batches.push(j),
      timers: s.timers, settleMs: 50, kindOf: async () => 'file',
    });
    w.handle('change', abs('a.php'));
    s.timers.advance(50);
    await flush();
    expect(s.jobs()).toHaveLength(1);
  });

  it('skips ignored paths, paths outside the root and the root itself', async () => {
    const { w, timers, jobs } = setup();
    w.handle('change', abs('node_modules/x/index.js'));
    w.handle('change', abs('debug.log'));
    w.handle('change', path.resolve('/elsewhere/a.php'));
    w.handle('change', root);
    timers.advance(1000);
    await flush();
    expect(jobs()).toEqual([]);
    expect(timers.count).toBe(0);
  });

  it('skips files the extension wrote itself (RecentWrites), at event and settle time', async () => {
    const { w, timers, recent, jobs } = setup();
    recent.mark(abs('a.php'));
    w.handle('change', abs('a.php'));
    w.handle('change', abs('b.php'));
    recent.mark(abs('b.php'));
    timers.advance(300);
    await flush();
    expect(jobs()).toEqual([]);
  });

  it('delete -> deleteRemote only when autoDelete is on', async () => {
    const off = setup();
    off.w.handle('delete', abs('a.php'));
    off.timers.advance(300);
    await flush();
    expect(off.jobs()).toEqual([]);
    const on = setup({ watcher: { autoDelete: true } });
    on.w.handle('delete', abs('a.php'));
    on.timers.advance(300);
    await flush();
    expect(on.jobs()).toEqual([{ kind: 'deleteRemote', rel: 'a.php', source: 'watcher' }]);
  });

  it('the last event on a path wins (change then delete -> delete)', async () => {
    const { w, timers, jobs } = setup({ watcher: { autoDelete: true } });
    w.handle('change', abs('a.php'));
    w.handle('delete', abs('a.php'));
    timers.advance(300);
    await flush();
    expect(jobs()).toEqual([{ kind: 'deleteRemote', rel: 'a.php', source: 'watcher' }]);
  });

  it('does nothing for create/change when autoUpload is off, or with no watcher config', async () => {
    for (const s of [setup({ watcher: { autoUpload: false } }), setup({ watcher: null }), setup({ watcher: { files: false } })]) {
      s.w.handle('create', abs('a.php'));
      s.w.handle('change', abs('b.php'));
      s.timers.advance(300);
      await flush();
      expect(s.jobs()).toEqual([]);
    }
  });

  it('a created folder becomes mkdirRemote; a changed folder or vanished file is skipped', async () => {
    const { w, timers, jobs } = setup({ kinds: { [abs('newdir')]: 'dir', [abs('olddir')]: 'dir', [abs('gone.txt')]: undefined } });
    w.handle('create', abs('newdir'));
    w.handle('change', abs('olddir'));
    w.handle('change', abs('gone.txt'));
    timers.advance(300);
    await flush();
    expect(jobs()).toEqual([{ kind: 'mkdirRemote', rel: 'newdir/', source: 'watcher' }]);
  });

  it('asks the live guard (trigger watcher) before enqueueing', async () => {
    const cfg = { live: true, liveGuard: { uploadOnSave: 'allow' as const, watcher: 'ask' as const, bulk: 'ask' as const } };
    const yes = setup({ cfg, choices: ['Upload to LIVE'] });
    yes.w.handle('change', abs('a.php'));
    yes.timers.advance(300);
    await flush();
    expect(yes.jobs()).toHaveLength(1);
    expect(yes.prompter.asked[0]).toContain('a.php');
    const no = setup({ cfg, choices: ['Cancel'] });
    no.w.handle('change', abs('a.php'));
    no.timers.advance(300);
    await flush();
    expect(no.jobs()).toEqual([]);
  });

  it('live guard off blocks without asking', async () => {
    const s = setup({ cfg: { live: true, liveGuard: { uploadOnSave: 'allow', watcher: 'off', bulk: 'ask' } } });
    s.w.handle('change', abs('a.php'));
    s.timers.advance(300);
    await flush();
    expect(s.jobs()).toEqual([]);
    expect(s.prompter.asked).toEqual([]);
  });

  it('files settling while the guard question is open are asked about together', async () => {
    const cfg = { live: true, liveGuard: { uploadOnSave: 'allow' as const, watcher: 'ask' as const, bulk: 'ask' as const } };
    const s = setup({ cfg, choices: ['Upload to LIVE', 'Upload to LIVE'] });
    s.w.handle('change', abs('a.php'));
    s.w.handle('change', abs('b.php'));
    s.w.handle('change', abs('c.php'));
    s.timers.advance(300);
    await flush();
    expect(s.jobs().map((j) => j.rel).sort()).toEqual(['a.php', 'b.php', 'c.php']);
    expect(s.prompter.asked.length).toBe(2);
    expect(s.prompter.asked[1]).toContain('2 changed files');
  });

  it('dispose clears timers and stops enqueueing', async () => {
    const { w, timers, jobs } = setup();
    w.handle('change', abs('a.php'));
    expect(timers.count).toBe(1);
    w.dispose();
    expect(timers.count).toBe(0);
    w.handle('change', abs('b.php'));
    timers.advance(1000);
    await flush();
    expect(jobs()).toEqual([]);
  });

  it('works with real timers and real files', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-watch-'));
    try {
      await fs.writeFile(path.join(dir, 'x.txt'), 'x');
      await fs.mkdir(path.join(dir, 'sub'));
      const batches: TransferJob[][] = [];
      const w = new Watcher({
        cfg: makeConfig({ localRoot: dir, watcher: { files: '**/*', autoUpload: true, autoDelete: false } }),
        matcher: { ignores: () => false }, recent: new RecentWritesMap(), guard: new LiveGuard(new ScriptedPrompter()),
        enqueue: (j) => batches.push(j), settleMs: 20,
      });
      w.handle('change', path.join(dir, 'x.txt'));
      w.handle('create', path.join(dir, 'sub'));
      await new Promise((r) => setTimeout(r, 80));
      expect(batches.flat().sort((a, b) => a.rel.localeCompare(b.rel))).toEqual([
        { kind: 'mkdirRemote', rel: 'sub/', source: 'watcher' },
        { kind: 'upload', rel: 'x.txt', source: 'watcher' },
      ]);
      w.dispose();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
