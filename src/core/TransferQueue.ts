import {
  RemoteError,
  type ActionKind,
  type JobSource,
  type Logger,
  type Plan,
  type QueueProgress,
  type TransferJob,
} from '../types';

export type RunResult = 'ok' | 'skipped' | 'failed' | 'busy';

export interface QueueOptions {
  force?: boolean;
  commit?: string;
  /** Set by the queue: on the first try a busy-server refusal comes back as 'busy' and is retried once. */
  retryIfBusy?: boolean;
}

/** Decides how many jobs run at once (ConcurrencyTuner). */
export interface ConcurrencyControl {
  readonly current: number;
  /** bytes: what a finished transfer moved; undefined for deletes, folders, skips and failures. */
  onDone(saturated: boolean, bytes?: number): void;
  onRefusal(): void;
  /** Forget the current speed sample (the queue was paused or resumed, so the time between files means nothing). */
  resetSample?(): void;
}

export interface JobRunner {
  run(job: TransferJob, opts?: QueueOptions): Promise<RunResult>;
}

export interface QueueSummary {
  ok: number;
  skipped: number;
  failed: string[];
}

/** One add() call: resolves when every job it asked for has finished (or was dropped). */
class Batch {
  readonly summary: QueueSummary = { ok: 0, skipped: 0, failed: [] };
  private left: number;
  private resolveFn!: (s: QueueSummary) => void;
  readonly done = new Promise<QueueSummary>((r) => (this.resolveFn = r));

  constructor(count: number) {
    this.left = count;
    if (count === 0) this.resolveFn(this.summary);
  }

  settle(rel: string, result: RunResult): void {
    if (result === 'ok') this.summary.ok++;
    else if (result === 'skipped') this.summary.skipped++;
    // 'busy' never reaches a batch: the queue turns it into a retry, then 'failed' if it happens again.
    else this.summary.failed.push(rel);
    if (--this.left === 0) this.resolveFn(this.summary);
  }
}

interface Entry {
  job: TransferJob;
  opts: QueueOptions;
  batches: Batch[];
  priority: number;
}

/** Bytes a finished job moved, for the speed control: only successful uploads and downloads count. */
function movedBytes(job: TransferJob, result: RunResult): number | undefined {
  return result === 'ok' && (job.kind === 'upload' || job.kind === 'download') ? job.size : undefined;
}

function keyOf(job: { kind: ActionKind; rel: string }): string {
  return `${job.kind}\u0000${job.rel}`;
}

/**
 * Phase of a job: folders made first, then transfers, then file deletes, then folder deletes
 * (deepest folder first). A job never starts while one of an earlier phase is waiting or running.
 */
function priorityOf(job: TransferJob): number {
  switch (job.kind) {
    case 'mkdirRemote':
    case 'mkdirLocal':
      return 0;
    case 'upload':
    case 'download':
      return 1;
    case 'deleteRemote':
    case 'deleteLocal': {
      if (!job.rel.endsWith('/')) return 2;
      const depth = job.rel.split('/').filter(Boolean).length;
      return 4 - Math.min(depth, 999) / 1000;
    }
  }
}

/** Transfer queue for one profile: dedupes, orders and runs jobs with a concurrency limit. */
export class TransferQueue {
  private waiting: Entry[] = [];
  private readonly running = new Map<string, Entry>();
  private readonly listeners = new Set<(p: QueueProgress) => void>();
  private progress: QueueProgress = { done: 0, total: 0, failed: 0 };
  private paused = false;

  constructor(
    private readonly runner: JobRunner,
    private readonly concurrency: number,
    private readonly logger: Logger,
    private readonly control?: ConcurrencyControl,
  ) {}

  /** Jobs allowed to run at once now. */
  private get limit(): number {
    return Math.max(1, this.control ? Math.min(this.control.current, this.concurrency) : this.concurrency);
  }

  add(jobs: TransferJob[], opts: QueueOptions = {}): Promise<QueueSummary> {
    if (this.waiting.length === 0 && this.running.size === 0) this.progress = { done: 0, total: 0, failed: 0 };
    const unique = new Map<string, TransferJob>();
    for (const j of jobs) unique.set(keyOf(j), j);
    const batch = new Batch(unique.size);
    for (const [key, job] of unique) {
      const existing = this.waiting.find((e) => keyOf(e.job) === key);
      if (existing) {
        existing.batches.push(batch);
        // Keep "not on the server" only when every request for this file says so.
        if (existing.job.remoteMissing && !job.remoteMissing) existing.job = { ...existing.job, remoteMissing: undefined };
        if (existing.job.size === undefined && job.size !== undefined) existing.job = { ...existing.job, size: job.size };
        existing.opts = { force: existing.opts.force || opts.force, commit: opts.commit ?? existing.opts.commit, retryIfBusy: existing.opts.retryIfBusy };
      } else {
        this.waiting.push({ job, opts: { ...opts, retryIfBusy: true }, batches: [batch], priority: priorityOf(job) });
        this.progress.total++;
      }
    }
    this.emit();
    this.pump();
    return batch.done;
  }

  /** Runs the ticked actions of a plan. */
  runPlan(plan: Plan, source: JobSource, opts?: QueueOptions): Promise<QueueSummary> {
    const jobs: TransferJob[] = plan.actions
      .filter((a) => a.checked)
      .map((a) => ({
        kind: a.kind,
        rel: a.rel,
        source,
        ...(a.size !== undefined ? { size: a.size } : {}),
        // A file the scan found only locally isn't on the server: it can be uploaded without a temp file.
        ...(a.kind === 'upload' && a.category === 'onlyLocal' ? { remoteMissing: true } : {}),
      }));
    return this.add(jobs, opts);
  }

  onProgress(listener: (p: QueueProgress) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Drops waiting jobs (counted as skipped); running ones finish. */
  cancel(): void {
    const dropped = this.waiting;
    this.waiting = [];
    this.progress.total -= dropped.length;
    for (const e of dropped) for (const b of e.batches) b.settle(e.job.rel, 'skipped');
    if (dropped.length) this.logger.info(`Cancelled ${dropped.length} waiting transfer(s).`);
    this.emit();
  }

  /** Paused: no new job starts; running ones finish and waiting ones stay queued until resume(). */
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.control?.resetSample?.();
    this.logger.info(`Transfers paused${this.waiting.length ? `: ${this.waiting.length} waiting` : ''}.`);
    this.emit();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.control?.resetSample?.();
    this.logger.info('Transfers resumed.');
    this.emit();
    this.pump();
  }

  get isPaused(): boolean {
    return this.paused;
  }

  get runningCount(): number {
    return this.running.size;
  }

  /** Jobs allowed to run at once right now (the tuner's level, at most cfg.concurrency). */
  get atOnce(): number {
    return this.limit;
  }

  /** Running jobs first, then waiting ones in run order. */
  get pending(): TransferJob[] {
    const waiting = [...this.waiting].sort((a, b) => a.priority - b.priority);
    return [...this.running.values(), ...waiting].map((e) => ({ ...e.job }));
  }

  private emit(): void {
    const p: QueueProgress = { ...this.progress, ...(this.paused ? { paused: true } : {}) };
    for (const l of this.listeners) {
      try {
        l(p);
      } catch (err) {
        this.logger.error('Queue progress listener failed', err);
      }
    }
  }

  private lowestPriority(): number {
    let min = Infinity;
    for (const e of this.waiting) min = Math.min(min, e.priority);
    for (const e of this.running.values()) min = Math.min(min, e.priority);
    return min;
  }

  /** Next waiting entry allowed to start, or undefined. */
  private next(): Entry | undefined {
    const floor = this.lowestPriority();
    let best: Entry | undefined;
    for (const e of this.waiting) {
      if (e.priority > floor) continue;
      if (this.running.has(keyOf(e.job))) continue;
      if (!best || e.priority < best.priority) best = e;
    }
    return best;
  }

  private pump(): void {
    if (this.paused) return;
    while (this.running.size < this.limit) {
      const entry = this.next();
      if (!entry) return;
      this.waiting.splice(this.waiting.indexOf(entry), 1);
      this.running.set(keyOf(entry.job), entry);
      this.progress.current = entry.job.rel;
      this.emit();
      void this.execute(entry);
    }
  }

  private async execute(entry: Entry): Promise<void> {
    let result: RunResult;
    try {
      result = await this.runner.run(entry.job, entry.opts);
    } catch (err) {
      if (err instanceof RemoteError && err.code === 'CANCELLED') {
        result = 'skipped';
        this.cancel();
      } else {
        result = 'failed';
        this.logger.error(`Transfer of ${entry.job.rel} failed`, err);
      }
    }
    this.running.delete(keyOf(entry.job));
    if (result === 'busy') {
      // The server refused for load: fewer at once, and this job goes back to the front once.
      this.control?.onRefusal();
      this.waiting.unshift({ ...entry, opts: { ...entry.opts, retryIfBusy: false } });
      this.pump();
      return;
    }
    // Slots emptying while paused are not a speed measurement.
    this.control?.onDone(!this.paused && this.running.size + 1 >= this.limit && this.waiting.length > 0, movedBytes(entry.job, result));
    this.progress.done++;
    if (result === 'failed') this.progress.failed++;
    if (this.running.size === 0 && this.waiting.length === 0) this.progress.current = undefined;
    for (const b of entry.batches) b.settle(entry.job.rel, result);
    this.emit();
    this.pump();
  }
}
