import { describe, expect, it } from 'vitest';
import { ConcurrencyTuner } from '../../../src/core/ConcurrencyTuner';
import { TransferQueue, type QueueOptions, type RunResult } from '../../../src/core/TransferQueue';
import { isServerBusy } from '../../../src/remote/errors';
import { RemoteError, type TransferJob } from '../../../src/types';
import { MemoryLogger } from '../../helpers/fakes';

/** Feeds `n` saturated completions, `msEach` apart on a fake clock. */
function feed(t: ConcurrencyTuner, clock: { t: number }, n: number, msEach: number): void {
  for (let i = 0; i < n; i++) {
    clock.t += msEach;
    t.onDone(true);
  }
}

function make(max = 8, logger = new MemoryLogger()) {
  const clock = { t: 0 };
  const t = new ConcurrencyTuner({ max, label: 'live', logger, window: 4, recheckEvery: 20, now: () => clock.t });
  return { t, clock, logger };
}

describe('ConcurrencyTuner', () => {
  it('keeps 8 when 8 is faster', () => {
    const { t, clock, logger } = make();
    feed(t, clock, 5, 10);          // 8 at once: 100 files/s
    expect(t.current).toBe(4);      // now trying 4
    feed(t, clock, 8 + 5, 25);      // warm-up, then 4 at once: 40 files/s
    expect(t.current).toBe(8);
    expect(logger.lines.join()).not.toContain('faster');
  });

  it('drops to 4 when 4 is clearly faster, and says so', () => {
    const { t, clock, logger } = make();
    feed(t, clock, 5, 40);          // 8 at once: 25 files/s (server struggling)
    feed(t, clock, 8 + 5, 10);      // 4 at once: 100 files/s
    expect(t.current).toBe(4);
    expect(logger.lines.join()).toContain('4 files at once is faster than 8');
  });

  it('needs more than a 10% gain to switch', () => {
    const { t, clock } = make();
    feed(t, clock, 5, 100);
    feed(t, clock, 8 + 5, 95);      // only ~5% faster
    expect(t.current).toBe(8);
  });

  it('ignores completions while the queue was not busy', () => {
    const { t, clock } = make();
    for (let i = 0; i < 50; i++) {
      clock.t += 10;
      t.onDone(false);
    }
    expect(t.current).toBe(8);
  });

  it('re-checks after recheckEvery files', () => {
    const { t, clock } = make();
    feed(t, clock, 5, 10);
    feed(t, clock, 8 + 5, 25);      // settled at 8
    expect(t.current).toBe(8);
    feed(t, clock, 4 + 20, 10);     // 4 still finishing from the trial, then 20 counted: recheck starts
    feed(t, clock, 8 + 5, 10);      // measure 8 again
    expect(t.current).toBe(4);      // trying 4 again
  });

  it('a refusal halves at once and caps the session there', () => {
    const { t, clock, logger } = make();
    t.onRefusal();
    expect(t.current).toBe(4);
    expect(logger.lines.join()).toContain('now 4 files at once (was 8)');
    feed(t, clock, 8 + 5, 10);      // 8 still finishing, then measuring at 4; the other level must not be 8
    expect(t.current).toBe(2);
    feed(t, clock, 4 + 5, 50);      // 2 is slower
    expect(t.current).toBe(4);
    t.onRefusal();
    t.onRefusal();
    t.onRefusal();
    expect(t.current).toBe(1);
  });
});

describe('isServerBusy', () => {
  it('spots busy-server refusals but not login, permission or missing files', () => {
    expect(isServerBusy(new RemoteError('UNKNOWN', 'Upload failed: the server refused (Failure) on /a'))).toBe(true);
    expect(isServerBusy(new RemoteError('UNKNOWN', '(SSH) Channel open failure: open failed'))).toBe(true);
    expect(isServerBusy(new RemoteError('UNKNOWN', '421 Too many connections from your IP'))).toBe(true);
    expect(isServerBusy(new RemoteError('PERMISSION', 'permission denied'))).toBe(false);
    expect(isServerBusy(new RemoteError('AUTH_FAILED', 'Too many authentication failures'))).toBe(false);
    expect(isServerBusy(new Error('Failure'))).toBe(false);
  });
});

describe('TransferQueue with a speed control', () => {
  const j = (rel: string): TransferJob => ({ kind: 'upload', rel, source: 'command' });

  it('a busy refusal is retried once with fewer at once; a second one fails', async () => {
    const calls: Array<{ rel: string; retry?: boolean }> = [];
    const answers = new Map<string, RunResult[]>([['a', ['busy', 'ok']], ['b', ['busy', 'busy']]]);
    const runner = {
      async run(job: TransferJob, opts?: QueueOptions): Promise<RunResult> {
        calls.push({ rel: job.rel, retry: opts?.retryIfBusy });
        const next = answers.get(job.rel)?.shift() ?? 'ok';
        // Like the Executor: 'busy' only when the queue allows a retry.
        return next === 'busy' && !opts?.retryIfBusy ? 'failed' : next;
      },
    };
    let refusals = 0;
    const control = { current: 8, onDone() {}, onRefusal() { refusals++; this.current = Math.max(1, Math.floor(this.current / 2)); } };
    const q = new TransferQueue(runner, 8, new MemoryLogger(), control);
    const res = await q.add([j('a'), j('b'), j('c')]);
    expect(res).toEqual({ ok: 2, skipped: 0, failed: ['b'] });
    expect(refusals).toBe(2);
    expect(calls.filter((c) => c.rel === 'a').map((c) => c.retry)).toEqual([true, false]);
  });

  it('on a server that slows down with more at once, it settles on fewer', async () => {
    let active = 0;
    // Each transfer takes longer the more run together: 8 at once is slower overall than 4.
    const runner = {
      async run(): Promise<RunResult> {
        active++;
        await new Promise((r) => setTimeout(r, 2 * active * active));
        active--;
        return 'ok';
      },
    };
    const logger = new MemoryLogger();
    const tuner = new ConcurrencyTuner({ max: 8, label: 'test', logger, window: 8, recheckEvery: 1000 });
    const q = new TransferQueue(runner, 8, logger, tuner);
    await q.add(Array.from({ length: 80 }, (_, i) => j(`f${i}`)));
    expect(tuner.current).toBe(4);
    expect(logger.lines.join()).toContain('4 files at once is faster than 8');
  });

  it('on a server that copes, it stays at 8', async () => {
    const runner = { run: () => new Promise<RunResult>((r) => setTimeout(() => r('ok'), 15)) };
    const tuner = new ConcurrencyTuner({ max: 8, label: 'test', logger: new MemoryLogger(), window: 8, recheckEvery: 1000 });
    const q = new TransferQueue(runner, 8, new MemoryLogger(), tuner);
    await q.add(Array.from({ length: 80 }, (_, i) => j(`f${i}`)));
    expect(tuner.current).toBe(8);
  });
});
