import * as vscode from 'vscode';
import { posix } from 'node:path';
import type { ResolvedConfig } from '../types';
import { toLocal } from '../core/paths';
import {
  CompareResults,
  fileContextValue,
  groupContextValue,
  type CompareEntry,
  type CompareRef,
  type ListedCategory,
} from './compareModel';

export type CompareNode =
  | { kind: 'group'; category: ListedCategory; label: string; entries: CompareEntry[] }
  | { kind: 'file'; rel: string; entry: CompareEntry }
  | { kind: 'same'; text: string };

/** The last compare and the profile it was for. */
export interface CompareSession {
  cfg: ResolvedConfig;
  results: CompareResults;
}

const CATEGORY_ICONS: Record<ListedCategory, string> = {
  newOnServer: 'cloud-download',
  changedOnServer: 'arrow-down',
  changedInBoth: 'warning',
  changedLocally: 'arrow-up',
  onlyLocal: 'cloud-upload',
};

/** Draws the last compare's results in the side bar. All logic is in compareModel.ts. */
export class CompareView implements vscode.TreeDataProvider<CompareNode>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<CompareNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private sessionValue?: CompareSession;
  private view?: vscode.TreeView<CompareNode>;
  private timer?: NodeJS.Timeout;

  /** Hooks up the tree view (made in extension.ts) so the header can show the profile and time. */
  attach(view: vscode.TreeView<CompareNode>): void {
    this.view = view;
    this.updateDescription();
  }

  get session(): CompareSession | undefined {
    return this.sessionValue;
  }

  /** Rows the user has selected (for title-bar actions and keyboard use). */
  get selection(): readonly CompareNode[] {
    return this.view?.selection ?? [];
  }

  show(cfg: ResolvedConfig, results: CompareResults): void {
    this.sessionValue = { cfg, results };
    this.changed.fire(undefined);
    this.updateDescription();
    this.timer ??= setInterval(() => this.updateDescription(), 30_000);
    void vscode.commands.executeCommand('setContext', 'sftpSafe.hasCompare', true);
  }

  clear(): void {
    this.sessionValue = undefined;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.changed.fire(undefined);
    this.updateDescription();
    void vscode.commands.executeCommand('setContext', 'sftpSafe.hasCompare', false);
  }

  getChildren(node?: CompareNode): CompareNode[] {
    const results = this.sessionValue?.results;
    if (!results) return [];
    if (!node) {
      const out: CompareNode[] = results.groups().map((g) => ({ kind: 'group', ...g }));
      const same = results.sameText();
      if (same) out.push({ kind: 'same', text: same });
      return out;
    }
    if (node.kind === 'group') return node.entries.map((entry) => ({ kind: 'file', rel: entry.rel, entry }));
    return [];
  }

  getTreeItem(node: CompareNode): vscode.TreeItem {
    if (node.kind === 'same') {
      const item = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None);
      item.id = 'cmp:same';
      item.iconPath = new vscode.ThemeIcon('check');
      return item;
    }
    if (node.kind === 'group') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `cmp:g:${node.category}`;
      item.description = String(node.entries.length);
      item.iconPath = new vscode.ThemeIcon(CATEGORY_ICONS[node.category]);
      item.contextValue = groupContextValue(node.category);
      return item;
    }
    const { entry } = node;
    const dir = posix.dirname(entry.rel);
    const item = new vscode.TreeItem(posix.basename(entry.rel), vscode.TreeItemCollapsibleState.None);
    item.id = `cmp:f:${entry.rel}`;
    item.description = [dir === '.' ? '' : dir, entry.reason ?? ''].filter(Boolean).join(' · ');
    item.tooltip = entry.reason ? `${entry.rel}\n${entry.reason}` : entry.rel;
    item.contextValue = fileContextValue(entry.category);
    if (this.sessionValue) item.resourceUri = vscode.Uri.file(toLocal(this.sessionValue.cfg, entry.rel));
    item.command = { command: 'sftpSafe.compare.open', title: 'Open', arguments: [node] };
    return item;
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.changed.dispose();
  }

  private updateDescription(): void {
    if (this.view) this.view.description = this.sessionValue?.results.description(Date.now()) ?? '';
  }
}

/** A tree node as the model's reference (what was clicked or selected). */
export function refOf(node: CompareNode): CompareRef {
  if (node.kind === 'group') return { kind: 'group', category: node.category };
  if (node.kind === 'file') return { kind: 'file', rel: node.rel };
  return { kind: 'same' };
}
