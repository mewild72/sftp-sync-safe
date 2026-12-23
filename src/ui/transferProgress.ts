import type { ActionKind, JobSource, QueueProgress, TransferJob } from '../types';

/** The progress pop-up opens once a run has more than this many files. */
export const POPUP_MIN_JOBS = 5;

const SERVER_SIDE: ReadonlySet<ActionKind> = new Set<ActionKind>(['upload', 'mkdirRemote', 'deleteRemote']);

/**
 * Words for the transfer progress pop-up (no vscode here, so it is unit-tested):
 * "SFTP: Uploading to My site (test)" and "48 of 126 files · 8 at once · css/site.css".
 */
export class TransferProgressText {
  /** Pop-up title from the jobs in the queue when it opens. */
  static title(profile: string, jobs: Array<Pick<TransferJob, 'kind' | 'source'>>): string {
    return `SFTP: ${TransferProgressText.verb(jobs)} ${profile}`;
  }

  static verb(jobs: Array<Pick<TransferJob, 'kind' | 'source'>>): string {
    const sources = new Set<JobSource>(jobs.map((j) => j.source));
    if (sources.has('deploy')) return 'Deploying to';
    if (sources.has('sync')) return 'Syncing';
    const up = jobs.some((j) => SERVER_SIDE.has(j.kind));
    const down = jobs.some((j) => !SERVER_SIDE.has(j.kind));
    if (up && !down) return 'Uploading to';
    if (down && !up) return 'Downloading from';
    return 'Transferring with';
  }

  static message(p: QueueProgress, atOnce: number): string {
    const parts = [`${p.done} of ${p.total} files${p.failed ? ` (${p.failed} failed)` : ''}`];
    if (p.paused) {
      parts.unshift('Paused');
      parts.push('Resume from the status bar');
    } else {
      parts.push(`${atOnce} at once`);
      if (p.current) parts.push(p.current);
    }
    return parts.join(' · ');
  }

  static shouldOpen(p: QueueProgress): boolean {
    return p.total > POPUP_MIN_JOBS && p.done < p.total;
  }
}

/**
 * VS Code's progress bar only moves forward by increments: this turns done/total into the
 * next increment (never negative, so a growing queue holds the bar until it catches up).
 */
export class ProgressBar {
  private shown = 0;

  increment(p: QueueProgress): number {
    const pct = p.total > 0 ? Math.min(100, (p.done / p.total) * 100) : 0;
    if (pct <= this.shown) return 0;
    const step = pct - this.shown;
    this.shown = pct;
    return step;
  }
}
