import * as fsp from 'node:fs/promises';
import type { IgnoreMatcher, RecentWrites, ResolvedConfig, TransferJob } from '../types';
import { relFromLocal } from '../core/paths';
import type { LiveGuard } from '../core/LiveGuard';

export type WatchEvent = 'create' | 'change' | 'delete';

export interface WatcherTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface WatcherDeps {
  cfg: ResolvedConfig;
  matcher: IgnoreMatcher;
  recent: RecentWrites;
  guard: LiveGuard;
  enqueue: (jobs: TransferJob[]) => void;
  /** Wait this long after the last event on a path before acting. Default 300 ms. */
  settleMs?: number;
  /** Injectable timers, for tests. */
  timers?: WatcherTimers;
  /** Is the path a folder? Undefined when it is gone. Injectable for tests. */
  kindOf?: (abs: string) => Promise<'file' | 'dir' | undefined>;
}

async function statKind(abs: string): Promise<'file' | 'dir' | undefined> {
  try {
    const s = await fsp.stat(abs);
    return s.isDirectory() ? 'dir' : s.isFile() ? 'file' : undefined;
  } catch {
    return undefined;
  }
}

const realTimers: WatcherTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

/**
 * Turns raw file events into queue jobs (source 'watcher'): settles each path, skips ignored files
 * and files the extension wrote itself, and asks the live guard before anything is queued.
 */
export class Watcher {
  private readonly timers = new Map<string, { handle: unknown; event: WatchEvent; abs: string }>();
  private ready: TransferJob[] = [];
  private draining = false;
  private disposed = false;
  private readonly settleMs: number;
  private readonly clock: WatcherTimers;
  private readonly kindOf: (abs: string) => Promise<'file' | 'dir' | undefined>;

  constructor(private readonly deps: WatcherDeps) {
    this.settleMs = deps.settleMs ?? 300;
    this.clock = deps.timers ?? realTimers;
    this.kindOf = deps.kindOf ?? statKind;
  }

  handle(event: WatchEvent, localAbsPath: string): void {
    if (this.disposed || !this.enabledFor(event)) return;
    if (this.deps.recent.isRecent(localAbsPath)) return;
    const rel = relFromLocal(this.deps.cfg, localAbsPath);
    if (!rel) return;
    if (this.deps.matcher.ignores(rel, false)) return;

    const key = process.platform === 'win32' ? rel.toLowerCase() : rel;
    const prev = this.timers.get(key);
    if (prev) this.clock.clearTimeout(prev.handle);
    const handle = this.clock.setTimeout(() => {
      this.timers.delete(key);
      void this.settled(event, localAbsPath, rel);
    }, this.settleMs);
    this.timers.set(key, { handle, event, abs: localAbsPath });
  }

  dispose(): void {
    this.disposed = true;
    for (const t of this.timers.values()) this.clock.clearTimeout(t.handle);
    this.timers.clear();
    this.ready = [];
  }

  private enabledFor(event: WatchEvent): boolean {
    const w = this.deps.cfg.watcher;
    if (!w || w.files === false) return false;
    return event === 'delete' ? w.autoDelete : w.autoUpload;
  }

  /** Builds the job for a settled path (checks it again: it may have been written by us meanwhile). */
  private async settled(event: WatchEvent, abs: string, rel: string): Promise<void> {
    if (this.disposed || this.deps.recent.isRecent(abs)) return;
    let job: TransferJob | undefined;
    if (event === 'delete') {
      job = { kind: 'deleteRemote', rel, source: 'watcher' };
    } else {
      const kind = await this.kindOf(abs);
      if (kind === 'file') job = { kind: 'upload', rel, source: 'watcher' };
      else if (kind === 'dir' && event === 'create' && !this.deps.matcher.ignores(rel, true)) {
        job = { kind: 'mkdirRemote', rel: rel + '/', source: 'watcher' };
      }
    }
    if (!job || this.disposed) return;
    this.ready.push(job);
    await this.drain();
  }

  /** Asks the live guard once for everything that settled together, then enqueues it. */
  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.ready.length && !this.disposed) {
        const jobs = this.ready;
        this.ready = [];
        const what = jobs.length === 1 ? jobs[0].rel.replace(/\/$/, '') : `${jobs.length} changed files`;
        if (await this.deps.guard.allow(this.deps.cfg, 'watcher', what)) {
          if (!this.disposed) this.deps.enqueue(jobs);
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
