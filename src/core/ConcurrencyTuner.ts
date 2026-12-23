import type { Logger } from '../types';

export interface TunerOptions {
  /** Upper limit: cfg.concurrency. */
  max: number;
  /** Profile name for log lines. */
  label: string;
  logger: Logger;
  /** Completions per speed sample. */
  window?: number;
  /** Counted completions between re-checks once settled. */
  recheckEvery?: number;
  /** A different level must be this much faster to switch (0.1 = 10%). */
  margin?: number;
  /** Fixed cost of one file, in bytes of work (round trips, open, close, rename). Default 64 KB. */
  perFileBytes?: number;
  now?: () => number;
}

type Phase = 'measureFirst' | 'measureSecond' | 'settled';

/** Default fixed cost of one file, in bytes of work. */
export const PER_FILE_BYTES = 64 * 1024;

interface Sample {
  at: number;
  /** Bytes moved + the fixed per-file cost. */
  work: number;
}

/**
 * Picks how many files move at once, for one profile, for this session only.
 * - Server refusals (busy, too many open files): halve at once and never go above that again this session.
 * - Speed: while the queue has a backlog, measure work/second at the current level and at the other
 *   level (half, or double up to the cap), keep the faster one, and check again every `recheckEvery` files.
 *   Work = bytes moved + a fixed cost per file, so a window of big files and one of small files compare fairly.
 * Only completions made while every slot was busy are counted, so small runs never skew it.
 */
export class ConcurrencyTuner {
  private level: number;
  private cap: number;
  private phase: Phase = 'measureFirst';
  private firstLevel = 0;
  private firstRate = 0;
  private samples: Sample[] = [];
  private warmup = 0;
  private sinceSettled = 0;
  private readonly window: number;
  private readonly recheckEvery: number;
  private readonly margin: number;
  private readonly perFile: number;
  private readonly now: () => number;

  constructor(private readonly opts: TunerOptions) {
    this.level = Math.max(1, opts.max);
    this.cap = this.level;
    this.window = opts.window ?? 12;
    this.recheckEvery = opts.recheckEvery ?? 150;
    this.margin = opts.margin ?? 0.1;
    this.perFile = Math.max(1, opts.perFileBytes ?? PER_FILE_BYTES);
    this.now = opts.now ?? Date.now;
  }

  /** Files to move at once right now. */
  get current(): number {
    return this.level;
  }

  /** The server refused because it was busy: halve now, and stay at or below that for the session. */
  onRefusal(): void {
    const before = this.level;
    this.level = Math.max(1, Math.floor(this.level / 2));
    this.cap = Math.min(this.cap, this.level);
    if (this.level !== before) {
      this.opts.logger.warn(`${this.opts.label}: the server is refusing extra transfers; now ${this.level} file${this.level > 1 ? 's' : ''} at once (was ${before}).`);
    }
    this.restart(before);
  }

  /** Pause or resume: drop the partial sample so the paused time isn't measured as slow transfers. */
  resetSample(): void {
    this.samples = [];
  }

  /**
   * A transfer finished. `saturated`: every slot was busy and more files were waiting.
   * `bytes`: what it moved (left out for deletes, skips and failures: then only the per-file cost counts).
   */
  onDone(saturated: boolean, bytes?: number): void {
    if (!saturated) {
      this.samples = [];
      return;
    }
    if (this.warmup > 0) {
      this.warmup--;
      return;
    }
    if (this.phase === 'settled') {
      if (++this.sinceSettled >= this.recheckEvery) this.restart(this.level);
      return;
    }
    this.samples.push({ at: this.now(), work: this.perFile + Math.max(0, bytes ?? 0) });
    if (this.samples.length < this.window + 1) return;
    const span = this.samples[this.samples.length - 1].at - this.samples[0].at;
    // The first completion only marks the start of the window.
    const work = this.samples.slice(1).reduce((sum, x) => sum + x.work, 0);
    const rate = span > 0 ? (work * 1000) / span : Number.POSITIVE_INFINITY;
    this.samples = [];

    if (this.phase === 'measureFirst') {
      const other = this.otherLevel();
      if (other === this.level) {
        this.settle(this.level);
        return;
      }
      this.firstLevel = this.level;
      this.firstRate = rate;
      this.phase = 'measureSecond';
      this.switchTo(other);
      return;
    }
    // measureSecond: keep the first level unless the second is clearly faster.
    const secondLevel = this.level;
    const keepSecond = rate > this.firstRate * (1 + this.margin);
    const chosen = keepSecond ? secondLevel : this.firstLevel;
    const fmt = (r: number) => (Number.isFinite(r) ? (r / 1e6).toFixed(2) : 'instant');
    if (chosen !== this.firstLevel) {
      this.opts.logger.info(
        `${this.opts.label}: ${chosen} files at once is faster than ${this.firstLevel} ` +
          `(${fmt(rate)} vs ${fmt(this.firstRate)} MB/s, counting ${Math.round(this.perFile / 1024)} KB per file); using ${chosen}.`,
      );
    }
    this.settle(chosen);
  }

  private otherLevel(): number {
    if (this.level > 1 && this.level * 2 > this.cap) return Math.max(1, Math.floor(this.level / 2));
    return Math.min(this.cap, this.level * 2);
  }

  private switchTo(level: number): void {
    const before = this.level;
    this.level = level;
    // Transfers started at the old level are still finishing: don't count them.
    this.warmup = before;
  }

  private settle(level: number): void {
    if (level !== this.level) this.switchTo(level);
    this.phase = 'settled';
    this.sinceSettled = 0;
    this.samples = [];
  }

  private restart(previousLevel: number): void {
    this.phase = 'measureFirst';
    this.samples = [];
    this.warmup = previousLevel;
  }
}
