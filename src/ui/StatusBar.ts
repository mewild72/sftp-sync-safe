import * as vscode from 'vscode';
import type { QueueProgress, ResolvedConfig } from '../types';
import { profileLabel } from './scanScope';

/**
 * Profile name (red "LIVE" on live profiles), queue progress "3 of 12" ("Paused · 3 of 12" when paused),
 * and a Pause / Resume button beside it while transfers are running.
 */
export class StatusBar implements vscode.Disposable {
  private readonly profileItem: vscode.StatusBarItem;
  private readonly queueItem: vscode.StatusBarItem;
  private readonly pauseItem: vscode.StatusBarItem;
  private readonly progress = new Map<string, QueueProgress>();

  constructor() {
    this.profileItem = vscode.window.createStatusBarItem('sftpSafe.profile', vscode.StatusBarAlignment.Left, 50);
    this.profileItem.name = 'SFTP profile';
    this.profileItem.command = 'sftpSafe.setProfile';
    this.queueItem = vscode.window.createStatusBarItem('sftpSafe.queue', vscode.StatusBarAlignment.Left, 49);
    this.queueItem.name = 'SFTP transfers';
    this.queueItem.command = 'sftpSafe.showQueue';
    this.pauseItem = vscode.window.createStatusBarItem('sftpSafe.pause', vscode.StatusBarAlignment.Left, 48);
    this.pauseItem.name = 'SFTP pause / resume';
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
      this.pauseItem.hide();
      return;
    }
    const done = busy.reduce((s, x) => s + x.done, 0);
    const total = busy.reduce((s, x) => s + x.total, 0);
    const failed = busy.reduce((s, x) => s + x.failed, 0);
    const current = busy.find((x) => x.current)?.current;
    const paused = busy.some((x) => x.paused);
    const count = `${done} of ${total}${failed ? `, ${failed} failed` : ''}`;
    if (paused) {
      this.queueItem.text = `$(debug-pause) Paused · ${count}`;
      this.queueItem.tooltip = 'Transfers are paused. Click to see the queue.';
      this.pauseItem.text = '$(debug-continue) Resume';
      this.pauseItem.tooltip = 'Resume transfers';
      this.pauseItem.command = 'sftpSafe.resumeTransfers';
    } else {
      this.queueItem.text = `$(sync~spin) ${count}`;
      this.queueItem.tooltip = current ? `Now: ${current}. Click to see the queue.` : 'Click to see the queue.';
      this.pauseItem.text = '$(debug-pause)';
      this.pauseItem.tooltip = 'Pause transfers (files already moving finish first)';
      this.pauseItem.command = 'sftpSafe.pauseTransfers';
    }
    this.queueItem.show();
    this.pauseItem.show();
  }

  dispose(): void {
    this.profileItem.dispose();
    this.queueItem.dispose();
    this.pauseItem.dispose();
  }
}
