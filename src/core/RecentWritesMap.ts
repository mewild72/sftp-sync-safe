import * as path from 'node:path';
import type { RecentWrites } from '../types';

export interface RecentWritesOptions {
  /** How long a mark lasts, in ms. Default 3000. */
  ttlMs?: number;
  /** Clock, for tests. */
  now?: () => number;
  /** Compare paths without case. Default: true on Windows. */
  caseInsensitive?: boolean;
}

/** Remembers local files the extension just wrote, so the watcher doesn't upload them back. */
export class RecentWritesMap implements RecentWrites {
  private readonly until = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly caseless: boolean;

  constructor(opts: RecentWritesOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 3000;
    this.now = opts.now ?? Date.now;
    this.caseless = opts.caseInsensitive ?? process.platform === 'win32';
  }

  mark(localAbsPath: string, ttlMs?: number): void {
    const t = this.now();
    this.prune(t);
    this.until.set(this.key(localAbsPath), t + (ttlMs ?? this.ttlMs));
  }

  isRecent(localAbsPath: string): boolean {
    const k = this.key(localAbsPath);
    const until = this.until.get(k);
    if (until === undefined) return false;
    if (this.now() <= until) return true;
    this.until.delete(k);
    return false;
  }

  private key(p: string): string {
    const k = path.resolve(p);
    return this.caseless ? k.toLowerCase() : k;
  }

  private prune(t: number): void {
    for (const [k, until] of this.until) if (t > until) this.until.delete(k);
  }
}
