import * as vscode from 'vscode';
import type { RuntimeRegistry } from './RuntimeRegistry';
import { profileLabel } from './scanScope';

const CANCEL_ALL = '$(stop) Cancel waiting transfers';

/** Show and cancel the transfer queues. */
export class QueueCommands {
  constructor(private readonly registry: RuntimeRegistry) {}

  async showQueue(): Promise<void> {
    const items: Array<vscode.QuickPickItem & { cancel?: boolean }> = [];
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
    items.unshift({ label: CANCEL_ALL, cancel: true });
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Transfers running and waiting (running ones finish when cancelled)' });
    if (pick?.cancel) this.cancelQueue();
  }

  cancelQueue(): void {
    let n = 0;
    for (const { queue } of this.registry.allQueues) {
      n += queue.pending.length;
      queue.cancel();
    }
    void vscode.window.showInformationMessage(n ? 'Waiting transfers cancelled. Running ones will finish.' : 'Nothing to cancel.');
  }
}
