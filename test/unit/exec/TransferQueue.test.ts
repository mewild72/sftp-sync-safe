import { describe, expect, it } from 'vitest';
import { TransferQueue, type QueueOptions, type RunResult } from '../../../src/core/TransferQueue';
import { RemoteError, type Plan, type QueueProgress, type TransferJob } from '../../../src/types';
import { emptyCounts } from '../../../src/core/planUtils';
import { MemoryLogger } from '../../helpers/fakes';

/** Runner whose jobs finish only when the test releases them. */
class ManualRunner {
  started: string[] = [];
  jobs: TransferJob[] = [];
  opts: QueueOptions[] = [];
  active = 0;
  maxActive = 0;
  private pending = new Map<string, Array<(r: RunResult) => void>>();
  results = new Map<string, RunResult | Error>();
  auto = false;

  run(job: TransferJob, opts?: QueueOptions): Promise<RunResult> {
    const id = `${job.kind}:${job.rel}`;
    this.started.push(id);
    this.jobs.push(job);
    this.opts.push(opts ?? {});
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    const fixed = this.results.get(id);
    return new Promise<RunResult>((resolve, reject) => {
      const finish = (r: RunResult) => {
        this.active--;
        if (fixed instanceof Error) reject(fixed);
        else resolve(fixed ?? r);
      };
      if (this.auto) setImmediate(() => finish('ok'));
      else this.pending.set(id, [...(this.pending.get(id) ?? []), finish]);
    });
  }
  release(id: string, r: RunResult = 'ok'): void {
    const list = this.pending.get(id);
    if (!list?.length) throw new Error(`not running: ${id}`);
    list.shift()!(r);
  }
  releaseAll(): void {
    for (const id of [...this.pending.keys()]) while (this.pending.get(id)!.length) this.release(id);
  }
}

const tick = () => new Promise((r) => setImmediate(r));
const j = (kind: TransferJob['kind'], rel: string): TransferJob => ({ kind, rel, source: 'command' });

describe('TransferQueue', () => {
  it('runs everything and sums results', async () => {
    const r = new ManualRunner();
    r.auto = true;
    r.results.set('upload:b', 'skipped');
    r.results.set('upload:c', 'failed');
    const q = new TransferQueue(r, 2, new MemoryLogger());
    const res = await q.add([j('upload', 'a'), j('upload', 'b'), j('upload', 'c')]);
    expect(res).toEqual({ ok: 1, skipped: 1, failed: ['c'] });
  });

  it('resolves at once for no jobs', async () => {
    const q = new TransferQueue(new ManualRunner(), 2, new MemoryLogger());
    expect(await q.add([])).toEqual({ ok: 0, skipped: 0, failed: [] });
  });

  it('respects the concurrency limit', async () => {
    const r = new ManualRunner();
    r.auto = true;
    const q = new TransferQueue(r, 3, new MemoryLogger());
    await q.add(Array.from({ length: 10 }, (_, i) => j('upload', `f${i}`)));
    expect(r.maxActive).toBe(3);
    expect(r.started).toHaveLength(10);
  });

  it('dedupes (kind, rel) among waiting jobs, across add() calls', async () => {
    const r = new ManualRunner();
    const q = new TransferQueue(r, 1, new MemoryLogger());
    const p1 = q.add([j('upload', 'busy')]);
    const p2 = q.add([j('upload', 'a'), j('upload', 'a'), j('download', 'a')]);
    const p3 = q.add([j('upload', 'a')], { force: true });
    await tick();
    expect(q.pending.map((x) => `${x.kind}:${x.rel}`)).toEqual(['upload:busy', 'upload:a', 'download:a']);
    r.release('upload:busy');
    await tick();
    r.release('upload:a');
    await tick();
    r.release('download:a');
    expect(await p1).toEqual({ ok: 1, skipped: 0, failed: [] });
    expect(await p2).toEqual({ ok: 2, skipped: 0, failed: [] });
    expect(await p3).toEqual({ ok: 1, skipped: 0, failed: [] });
    expect(r.started).toEqual(['upload:busy', 'upload:a', 'download:a']);
    expect(r.opts[1].force).toBe(true);
  });

  it('orders mkdir first, transfers next, file deletes, then folder deletes deepest first', async () => {
    const r = new ManualRunner();
    r.auto = true;
    const q = new TransferQueue(r, 4, new MemoryLogger());
    await q.add([
      j('deleteRemote', 'old/'),
      j('deleteRemote', 'old/sub/'),
      j('deleteRemote', 'old/sub/x.txt'),
      j('upload', 'a.txt'),
      j('mkdirRemote', 'new/'),
      j('download', 'b.txt'),
      j('deleteLocal', 'c.txt'),
      j('mkdirLocal', 'loc/'),
    ]);
    expect(r.started.slice(0, 2).sort()).toEqual(['mkdirLocal:loc/', 'mkdirRemote:new/']);
    expect(r.started.slice(2, 4).sort()).toEqual(['download:b.txt', 'upload:a.txt']);
    expect(r.started.slice(4, 6).sort()).toEqual(['deleteLocal:c.txt', 'deleteRemote:old/sub/x.txt']);
    expect(r.started.slice(6)).toEqual(['deleteRemote:old/sub/', 'deleteRemote:old/']);
  });

  it('does not start a later phase while an earlier one is still running', async () => {
    const r = new ManualRunner();
    const q = new TransferQueue(r, 4, new MemoryLogger());
    const p = q.add([j('upload', 'old/a.txt'), j('deleteRemote', 'old/b.txt')]);
    await tick();
    expect(r.started).toEqual(['upload:old/a.txt']);
    r.release('upload:old/a.txt');
    await tick();
    expect(r.started).toEqual(['upload:old/a.txt', 'deleteRemote:old/b.txt']);
    r.release('deleteRemote:old/b.txt');
    await p;
  });

  it('a job added while the same job is running runs again once after it', async () => {
    const r = new ManualRunner();
    const q = new TransferQueue(r, 4, new MemoryLogger());
    const p1 = q.add([j('upload', 'a.php')]);
    await tick();
    const p2 = q.add([j('upload', 'a.php')]);
    const p3 = q.add([j('upload', 'a.php')]);
    await tick();
    expect(r.started).toEqual(['upload:a.php']); // not twice at once
    r.release('upload:a.php');
    expect(await p1).toEqual({ ok: 1, skipped: 0, failed: [] });
    await tick();
    expect(r.started).toEqual(['upload:a.php', 'upload:a.php']);
    r.release('upload:a.php');
    expect(await p2).toEqual({ ok: 1, skipped: 0, failed: [] });
    expect(await p3).toEqual({ ok: 1, skipped: 0, failed: [] });
    await tick();
    expect(r.started).toHaveLength(2);
  });

  it('cancel() drops waiting jobs; running ones finish', async () => {
    const r = new ManualRunner();
    const q = new TransferQueue(r, 1, new MemoryLogger());
    const p = q.add([j('upload', 'a'), j('upload', 'b'), j('upload', 'c')]);
    await tick();
    q.cancel();
    expect(q.pending.map((x) => x.rel)).toEqual(['a']);
    r.release('upload:a');
    expect(await p).toEqual({ ok: 1, skipped: 2, failed: [] });
    expect(r.started).toEqual(['upload:a']);
  });

  it('emits progress {done,total,failed,current}', async () => {
    const r = new ManualRunner();
    r.auto = true;
    r.results.set('upload:b', 'failed');
    const q = new TransferQueue(r, 1, new MemoryLogger());
    const seen: QueueProgress[] = [];
    const off = q.onProgress((p) => seen.push(p));
    await q.add([j('upload', 'a'), j('upload', 'b')]);
    const last = seen[seen.length - 1];
    expect(last).toEqual({ done: 2, total: 2, failed: 1, current: undefined });
    expect(seen.some((p) => p.current === 'b' && p.done === 1)).toBe(true);
    off();
    const n = seen.length;
    await q.add([j('upload', 'z')]);
    expect(seen.length).toBe(n);
  });

  it('progress counters reset when a new run starts after the queue went idle', async () => {
    const r = new ManualRunner();
    r.auto = true;
    const q = new TransferQueue(r, 1, new MemoryLogger());
    await q.add([j('upload', 'a')]);
    const seen: QueueProgress[] = [];
    q.onProgress((p) => seen.push(p));
    await q.add([j('upload', 'b')]);
    expect(seen[seen.length - 1]).toMatchObject({ done: 1, total: 1 });
  });

  it('runPlan runs only checked actions with the given source', async () => {
    const r = new ManualRunner();
    r.auto = true;
    const sources: string[] = [];
    const run = r.run.bind(r);
    r.run = (job, o) => { sources.push(job.source); return run(job, o); };
    const q = new TransferQueue(r, 2, new MemoryLogger());
    const plan: Plan = {
      title: 't', direction: 'download', counts: emptyCounts(), needsConfirm: false,
      actions: [
        { kind: 'download', rel: 'a', category: 'newOnServer', checked: true },
        { kind: 'download', rel: 'b', category: 'changedInBoth', checked: false },
        { kind: 'download', rel: 'c', category: 'changedOnServer', checked: true },
      ],
    };
    const res = await q.runPlan(plan, 'sync', { commit: 'x' });
    expect(res.ok).toBe(2);
    expect(r.started.sort()).toEqual(['download:a', 'download:c']);
    expect(sources).toEqual(['sync', 'sync']);
    expect(r.opts.every((o) => o.commit === 'x')).toBe(true);
  });

  it('a runner that throws counts as failed and the queue keeps going', async () => {
    const r = new ManualRunner();
    r.auto = true;
    r.results.set('upload:a', new Error('boom'));
    const log = new MemoryLogger();
    const q = new TransferQueue(r, 1, log);
    expect(await q.add([j('upload', 'a'), j('upload', 'b')])).toEqual({ ok: 1, skipped: 0, failed: ['a'] });
    expect(log.lines.some((l) => l.startsWith('error'))).toBe(true);
  });

  it('a CANCELLED error from the runner cancels the waiting jobs', async () => {
    const r = new ManualRunner();
    r.auto = true;
    r.results.set('upload:a', new RemoteError('CANCELLED', 'cancelled'));
    const q = new TransferQueue(r, 1, new MemoryLogger());
    expect(await q.add([j('upload', 'a'), j('upload', 'b')])).toEqual({ ok: 0, skipped: 2, failed: [] });
    expect(r.started).toEqual(['upload:a']);
  });

  it('runPlan marks uploads of files found only locally as new on the server', async () => {
    const r = new ManualRunner();
    r.auto = true;
    const q = new TransferQueue(r, 4, new MemoryLogger());
    const plan: Plan = {
      title: 't', direction: 'upload', needsConfirm: false,
      counts: { newOnServer: 0, changedOnServer: 0, changedInBoth: 0, changedLocally: 1, onlyLocal: 1, same: 0 },
      actions: [
        { kind: 'upload', rel: 'new.php', category: 'onlyLocal', checked: true },
        { kind: 'upload', rel: 'edited.php', category: 'changedLocally', checked: true },
      ],
    };
    await q.runPlan(plan, 'sync');
    expect(r.jobs.find((x) => x.rel === 'new.php')?.remoteMissing).toBe(true);
    expect(r.jobs.find((x) => x.rel === 'edited.php')?.remoteMissing).toBeUndefined();
  });

  it('a merged duplicate keeps "new on server" only if both requests say so', async () => {
    const r = new ManualRunner();
    const q = new TransferQueue(r, 1, new MemoryLogger());
    const blocker = q.add([j('upload', 'busy')]);
    await tick();
    const a = q.add([{ ...j('upload', 'x.php'), remoteMissing: true }]);
    const b = q.add([j('upload', 'x.php')]);
    r.auto = true;
    r.releaseAll();
    await Promise.all([blocker, a, b]);
    expect(r.jobs.find((x) => x.rel === 'x.php')?.remoteMissing).toBeUndefined();
  });
  describe('pause / resume', () => {
    it('pause stops new jobs; running ones finish; waiting ones stay queued', async () => {
      const r = new ManualRunner();
      const q = new TransferQueue(r, 1, new MemoryLogger());
      const p = q.add([j('upload', 'a'), j('upload', 'b'), j('upload', 'c')]);
      await tick();
      q.pause();
      expect(q.isPaused).toBe(true);
      r.release('upload:a');
      await tick();
      expect(r.started).toEqual(['upload:a']);
      expect(q.pending.map((x) => x.rel)).toEqual(['b', 'c']);
      q.resume();
      expect(q.isPaused).toBe(false);
      await tick();
      expect(r.started).toEqual(['upload:a', 'upload:b']);
      r.auto = true;
      r.releaseAll();
      expect(await p).toEqual({ ok: 3, skipped: 0, failed: [] });
    });

    it('jobs added while paused wait until resume', async () => {
      const r = new ManualRunner();
      r.auto = true;
      const q = new TransferQueue(r, 4, new MemoryLogger());
      q.pause();
      const p = q.add([j('upload', 'a')]);
      await tick();
      expect(r.started).toEqual([]);
      q.resume();
      expect(await p).toEqual({ ok: 1, skipped: 0, failed: [] });
    });

    it('progress says paused only while paused', async () => {
      const r = new ManualRunner();
      const q = new TransferQueue(r, 1, new MemoryLogger());
      const seen: QueueProgress[] = [];
      q.onProgress((x) => seen.push(x));
      const p = q.add([j('upload', 'a'), j('upload', 'b')]);
      await tick();
      q.pause();
      expect(seen[seen.length - 1]).toMatchObject({ paused: true, done: 0, total: 2 });
      q.resume();
      expect(seen[seen.length - 1].paused).toBeUndefined();
      r.auto = true;
      r.releaseAll();
      await p;
    });

    it('cancel while paused drops the waiting jobs and the running one still finishes', async () => {
      const r = new ManualRunner();
      const q = new TransferQueue(r, 1, new MemoryLogger());
      const p = q.add([j('upload', 'a'), j('upload', 'b'), j('upload', 'c')]);
      await tick();
      q.pause();
      q.cancel();
      expect(q.pending.map((x) => x.rel)).toEqual(['a']);
      r.release('upload:a');
      expect(await p).toEqual({ ok: 1, skipped: 2, failed: [] });
      q.resume();
      await tick();
      expect(r.started).toEqual(['upload:a']);
    });

    it('pause and resume twice are harmless', async () => {
      const r = new ManualRunner();
      r.auto = true;
      const q = new TransferQueue(r, 1, new MemoryLogger());
      q.pause();
      q.pause();
      q.resume();
      q.resume();
      expect(await q.add([j('upload', 'a')])).toEqual({ ok: 1, skipped: 0, failed: [] });
    });

    it('resets the speed sample on pause and resume, and never reports paused completions as saturated', async () => {
      const r = new ManualRunner();
      const calls: string[] = [];
      const control = {
        current: 2,
        onDone: (saturated: boolean) => calls.push(`done:${saturated}`),
        onRefusal: () => calls.push('refusal'),
        resetSample: () => calls.push('reset'),
      };
      const q = new TransferQueue(r, 2, new MemoryLogger(), control);
      const p = q.add([j('upload', 'a'), j('upload', 'b'), j('upload', 'c'), j('upload', 'd')]);
      await tick();
      q.pause();
      r.release('upload:a');
      await tick();
      q.resume();
      await tick();
      expect(calls).toEqual(['reset', 'done:false', 'reset']);
      r.auto = true;
      r.releaseAll();
      await p;
    });

    it('atOnce follows the tuner, capped at the queue limit', () => {
      const q = new TransferQueue(new ManualRunner(), 4, new MemoryLogger(), { current: 8, onDone: () => {}, onRefusal: () => {} });
      expect(q.atOnce).toBe(4);
    });
  });
});

