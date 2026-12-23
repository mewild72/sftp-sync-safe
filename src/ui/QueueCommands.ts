import * as vscode from 'vscode';
import type { RuntimeRegistry } from './RuntimeRegistry';
import { profileLabel } from './scanScope';

const CANCEL_ALL = '$(stop) Cancel waiting transfers';
const PAUSE = '$(debug-pause) Pause transfers';
const RESUME = '$(debug-continue) Resume transfers';
const RESUME_BUTTON = 'Resume';
const CANCEL_BUTTON = 'Cancel waiting';

type QueueAction = 'cancel' | 'pause' | 'resume';

/** Show, pause / resume and cancel the transfer queues (all profiles together, as the status bar shows them). */
export class QueueCommands {
  constructor(private readonly registry: RuntimeRegistry) {}

  async showQueue(): Promise<void> {
    const items: Array<vscode.QuickPickItem & { action?: QueueAction }> = [];
    for (const { rt, queue } of this.registry.allQueues) {
      const jobs = queue.pending;
      if (jobs.length === 0) continue;
      items.push({ label: profileLabel(rt.cfg), kind: vscode.QuickPickItemKind.Separator });
      for (const j of jobs) items.push({ label: j.rel, description: `${j.kind} · ${j.source}` });
    }
    if (items.length === 0) {
      void vscode.window.showInformationMessage('No transfers waiting or running.');
      return;
    }
    items.unshift(
      this.registry.isPaused ? { label: RESUME, action: 'resume' } : { label: PAUSE, action: 'pause' },
      { label: CANCEL_ALL, action: 'cancel' },
    );
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: this.registry.isPaused
        ? 'Transfers are paused (running ones finish, waiting ones wait)'
        : 'Transfers running and waiting (running ones finish when cancelled)',
    });
    if (pick?.action === 'cancel') this.cancelQueue();
    else if (pick?.action === 'pause') this.pause();
    else if (pick?.action === 'resume') this.resume();
  }

  /** Pauses every profile's transfers: files already moving finish, the rest wait. */
  pause(): void {
    if (this.registry.isPaused) {
      void vscode.window.showInformationMessage('Transfers are already paused.');
      return;
    }
    const waiting = this.registry.waitingCount;
    if (waiting === 0 && !this.registry.isBusy) {
      void vscode.window.showInformationMessage('Nothing to pause: no transfers running or waiting.');
      return;
    }
    this.registry.pauseAll();
    // Not awaited: the buttons stay usable while the command returns.
    void vscode.window
      .showInformationMessage(
        `Transfers paused${waiting ? `: ${waiting} file${waiting === 1 ? '' : 's'} waiting` : ''}. Files already moving will finish.`,
        RESUME_BUTTON,
        CANCEL_BUTTON,
      )
      .then((choice) => {
        if (choice === RESUME_BUTTON && this.registry.isPaused) this.resume();
        else if (choice === CANCEL_BUTTON) this.cancelQueue();
      });
  }

  resume(): void {
    if (!this.registry.isPaused) {
      void vscode.window.showInformationMessage('Transfers are not paused.');
      return;
    }
    this.registry.resumeAll();
    vscode.window.setStatusBarMessage('$(debug-continue) Transfers resumed', 3000);
  }

  cancelQueue(): void {
    let n = 0;
    for (const { queue } of this.registry.allQueues) {
      n += queue.pending.length;
      queue.cancel();
    }
    // Nothing is left waiting, so leave the paused state too: the next save should upload as usual.
    if (this.registry.isPaused) this.registry.resumeAll();
    void vscode.window.showInformationMessage(n ? 'Waiting transfers cancelled. Running ones will finish.' : 'Nothing to cancel.');
  }
}
