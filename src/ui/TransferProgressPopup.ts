import * as vscode from 'vscode';
import type { QueueProgress } from '../types';
import type { TransferQueue } from '../core/TransferQueue';
import type { ProfileRuntime } from './RuntimeRegistry';
import { profileLabel } from './scanScope';
import { ProgressBar, TransferProgressText } from './transferProgress';

/** What the pop-up needs from the RuntimeRegistry. */
export interface ProgressSource {
  onProgress(listener: (rt: ProfileRuntime, p: QueueProgress, queueId: string, queue: TransferQueue) => void): () => void;
}

interface OpenPopup {
  update(p: QueueProgress): void;
  close(): void;
}

/**
 * The progress pop-up for runs of more than a few files: title, "48 of 126 files · 8 at once · file",
 * a bar, and Cancel (drops waiting files; running ones finish). VS Code's progress pop-up can only
 * have a Cancel button, so Pause / Resume sit in the status bar right beside the transfer count
 * (see StatusBar), and the pop-up's text says "Paused" while paused.
 */
export class TransferProgressPopup implements vscode.Disposable {
  private readonly open = new Map<string, OpenPopup>();
  private readonly off: () => void;

  constructor(source: ProgressSource) {
    this.off = source.onProgress((rt, p, queueId, queue) => this.onProgress(rt, p, queueId, queue));
  }

  private onProgress(rt: ProfileRuntime, p: QueueProgress, queueId: string, queue: TransferQueue): void {
    const popup = this.open.get(queueId);
    if (popup) {
      if (p.done >= p.total) {
        this.open.delete(queueId);
        popup.close();
      } else {
        popup.update(p);
      }
      return;
    }
    if (TransferProgressText.shouldOpen(p)) this.show(rt, p, queueId, queue);
  }

  private show(rt: ProfileRuntime, first: QueueProgress, queueId: string, queue: TransferQueue): void {
    const title = TransferProgressText.title(profileLabel(rt.cfg), queue.pending);
    const bar = new ProgressBar();
    let close!: () => void;
    const done = new Promise<void>((r) => (close = r));
    let report: (p: QueueProgress) => void = () => undefined;
    this.open.set(queueId, { update: (p) => report(p), close: () => close() });
    void vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      async (progress, token) => {
        report = (p) => progress.report({ message: TransferProgressText.message(p, queue.atOnce), increment: bar.increment(p) });
        report(first);
        const sub = token.onCancellationRequested(() => queue.cancel());
        try {
          await done;
        } finally {
          sub.dispose();
        }
      },
    );
  }

  dispose(): void {
    this.off();
    for (const p of this.open.values()) p.close();
    this.open.clear();
  }
}
