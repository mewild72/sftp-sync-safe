import * as vscode from 'vscode';
import type { Plan, PlanAction } from '../types';
import { buildPlanViewModel, makeNonce, pickActions, renderPlanHtml, type PreviewMode, type RunResults } from './planView';

/** The preview webview: tick what should run, or read a compare / results list. */
export class PlanPreview {
  /** Shows the plan with tick boxes. Resolves to the ticked actions, or undefined when cancelled or closed. */
  choose(plan: Plan): Promise<PlanAction[] | undefined> {
    const panel = this.open(plan, 'run');
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: PlanAction[] | undefined): void => {
        if (settled) return;
        settled = true;
        resolve(value);
        panel.dispose();
      };
      panel.webview.onDidReceiveMessage((msg: { type?: string; indexes?: unknown }) => {
        if (msg?.type === 'run') finish(pickActions(plan, msg.indexes));
        else if (msg?.type === 'cancel') finish(undefined);
      });
      panel.onDidDispose(() => finish(undefined));
    });
  }

  /** Read-only list (Compare Project). */
  show(plan: Plan): void {
    this.closeable(this.open(plan, 'readonly'));
  }

  /** What ran and what failed. */
  showResults(plan: Plan, results: RunResults): void {
    this.closeable(this.open(plan, 'results', results));
  }

  private closeable(panel: vscode.WebviewPanel): void {
    panel.webview.onDidReceiveMessage((msg: { type?: string }) => {
      if (msg?.type === 'cancel') panel.dispose();
    });
  }

  private open(plan: Plan, mode: PreviewMode, results?: RunResults): vscode.WebviewPanel {
    const title = mode === 'results' ? `${plan.title}: results` : plan.title;
    const panel = vscode.window.createWebviewPanel('sftpSafe.plan', title, vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [],
      retainContextWhenHidden: mode === 'run',
    });
    const vm = buildPlanViewModel(plan, results);
    if (mode === 'results') vm.title = title;
    panel.webview.html = renderPlanHtml(vm, mode, { nonce: makeNonce(), cspSource: panel.webview.cspSource });
    return panel;
  }
}
