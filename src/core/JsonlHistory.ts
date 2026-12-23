import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { HistoryEntry, HistoryLog } from '../types';
import { writeFileAtomic } from './FileStateStore';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * `.vscode/sftp-history.jsonl`: one HistoryEntry per line.
 * On first use, entries older than retentionDays are pruned. Bad lines are skipped, never fatal.
 * Operations run one after another so an append never races the prune.
 */
export class JsonlHistory implements HistoryLog {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    readonly filePath: string,
    private readonly retentionDays = 90,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.enqueue(() => this.prune()).catch(() => undefined);
  }

  append(entry: HistoryEntry): Promise<void> {
    return this.enqueue(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      // A line cut off by a crash must not swallow the new entry.
      const lead = (await this.endsWithNewline()) ? '' : '\n';
      await fs.appendFile(this.filePath, lead + JSON.stringify(entry) + '\n', 'utf8');
    });
  }

  read(filter: { profile?: string; rel?: string; since?: Date } = {}): Promise<HistoryEntry[]> {
    return this.enqueue(async () => {
      const since = filter.since?.getTime();
      const out = (await this.readAll()).filter(
        (e) =>
          (filter.profile === undefined || e.profile === filter.profile) &&
          (filter.rel === undefined || e.rel === filter.rel) &&
          (since === undefined || Date.parse(e.time) >= since),
      );
      // Newest first; lines with equal times keep reverse file order.
      return out
        .map((e, i) => ({ e, i, t: Date.parse(e.time) }))
        .sort((a, b) => b.t - a.t || b.i - a.i)
        .map((x) => x.e);
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async endsWithNewline(): Promise<boolean> {
    let fh: fs.FileHandle | undefined;
    try {
      fh = await fs.open(this.filePath, 'r');
      const { size } = await fh.stat();
      if (size === 0) return true;
      const b = Buffer.alloc(1);
      await fh.read(b, 0, 1, size - 1);
      return b[0] === 0x0a;
    } catch {
      return true; // missing file
    } finally {
      await fh?.close();
    }
  }

  private async readAll(): Promise<HistoryEntry[]> {
    let text: string;
    try {
      text = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const out: HistoryEntry[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.trim() === '') continue;
      try {
        const e = JSON.parse(line) as HistoryEntry;
        if (e && typeof e.time === 'string' && !Number.isNaN(Date.parse(e.time))) out.push(e);
      } catch {
        /* skip a broken line (e.g. cut off by a crash) */
      }
    }
    return out;
  }

  /** Rewrites the file without entries older than the retention; leaves it alone if nothing is old. */
  private async prune(): Promise<void> {
    const all = await this.readAll().catch(() => [] as HistoryEntry[]);
    const cutoff = this.now() - this.retentionDays * DAY_MS;
    const keep = all.filter((e) => Date.parse(e.time) >= cutoff);
    if (keep.length === all.length) return;
    await writeFileAtomic(this.filePath, keep.map((e) => JSON.stringify(e) + '\n').join(''));
  }
}
