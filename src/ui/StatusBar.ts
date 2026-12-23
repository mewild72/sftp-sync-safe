import * as vscode from 'vscode';
import type { QueueProgress, ResolvedConfig } from '../types';
import { profileLabel } from './scanScope';

/** Profile name (red "LIVE" on live profiles) and queue progress "3 of 12". */
export class StatusBar implements vscode.Disposable {
  private readonly profileItem: vscode.StatusBarItem;
  private readonly queueItem: vscode.StatusBarItem;
  private readonly progress = new Map<string, QueueProgress>();

  constructor() {
    this.profileItem = vscode.window.createStatusBarItem('sftpSafe.profile', vscode.StatusBarAlignment.Left, 50);
    this.profileItem.name = 'SFTP profile';
    this.profileItem.command = 'sftpSafe.setProfile';
    this.queueItem = vscode.window.createStatusBarItem('sftpSafe.queue', vscode.StatusBarAlignment.Left, 49);
    this.queueItem.name = 'SFTP transfers';
    this.queueItem.command = 'sftpSafe.showQueue';
  }

  showConfig(cfg: ResolvedConfig | undefined): void {
    if (!cfg) {
      this.profileItem.hide();
      return;
    }
    const label = profileLabel(cfg);
    if (cfg.live) {
      this.profileItem.text = `$(alert) LIVE ${label}`;
      this.profileItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
      this.profileItem.tooltip = `${label} is a LIVE server (${cfg.host}). Click to change profile.`;
    } else {
      this.profileItem.text = `$(cloud) ${label}`;
      this.profileItem.backgroundColor = undefined;
      this.profileItem.tooltip = `SFTP: ${label} (${cfg.host}). Click to change profile.`;
    }
    this.profileItem.show();
  }

  /** One queue's progress; the item shows the sum of all busy queues. */
  showProgress(queueId: string, p: QueueProgress): void {
    if (p.done >= p.total) this.progress.delete(queueId);
    else this.progress.set(queueId, p);
    const busy = [...this.progress.values()];
    if (busy.length === 0) {
      this.queueItem.hide();
      return;
    }
    const done = busy.reduce((s, x) => s + x.done, 0);
    const total = busy.reduce((s, x) => s + x.total, 0);
    const failed = busy.reduce((s, x) => s + x.failed, 0);
    const current = busy.find((x) => x.current)?.current;
    this.queueItem.text = `$(sync~spin) ${done} of ${total}${failed ? `, ${failed} failed` : ''}`;
    this.queueItem.tooltip = current ? `Now: ${current}. Click to see the queue.` : 'Click to see the queue.';
    this.queueItem.show();
  }

  dispose(): void {
    this.profileItem.dispose();
    this.queueItem.dispose();
  }
}
