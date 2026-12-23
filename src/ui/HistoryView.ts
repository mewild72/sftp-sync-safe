import * as vscode from 'vscode';
import * as fs from 'node:fs';
import type { HistoryEntry, ResolvedConfig } from '../types';
import { toLocal } from '../core/paths';
import { describeEntry, groupByDay, type DayGroup } from './historyGroups';
import { profileName } from './scanScope';

export interface SourcedEntry {
  entry: HistoryEntry;
  configPath: string;
}

type HistoryNode = { kind: 'day'; group: DayGroup<SourcedEntry> } | { kind: 'entry'; item: SourcedEntry };

const MAX_ENTRIES = 1000;

/** Upload/download history, newest first, grouped by day. Clicking an entry opens the local file. */
export class HistoryView implements vscode.TreeDataProvider<HistoryNode> {
  private readonly changed = new vscode.EventEmitter<HistoryNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(
    private readonly read: () => Promise<SourcedEntry[]>,
    private readonly configs: () => ResolvedConfig[],
  ) {}

  refresh(): void {
    this.changed.fire(undefined);
  }

  async getChildren(node?: HistoryNode): Promise<HistoryNode[]> {
    if (!node) {
      const items = (await this.read()).slice(0, MAX_ENTRIES);
      return groupByDay(items, (i) => i.entry.time).map((group) => ({ kind: 'day', group }));
    }
    if (node.kind === 'day') return node.group.items.map((item) => ({ kind: 'entry', item }));
    return [];
  }

  getTreeItem(node: HistoryNode): vscode.TreeItem {
    if (node.kind === 'day') {
      const item = new vscode.TreeItem(node.group.label, vscode.TreeItemCollapsibleState.Expanded);
      item.description = `${node.group.items.length}`;
      item.contextValue = 'sftpSafe.historyDay';
      return item;
    }
    const { entry } = node.item;
    const d = describeEntry(entry);
    const item = new vscode.TreeItem(d.label, vscode.TreeItemCollapsibleState.None);
    item.description = d.description;
    item.tooltip = d.tooltip;
    item.contextValue = 'sftpSafe.historyEntry';
    item.iconPath = new vscode.ThemeIcon(
      entry.result === 'failed' ? 'error' : entry.action === 'download' ? 'cloud-download' : entry.action.startsWith('delete') ? 'trash' : 'cloud-upload',
    );
    const local = this.localFileOf(node.item);
    if (local) {
      item.resourceUri = local;
      item.command = { command: 'vscode.open', title: 'Open', arguments: [local] };
    }
    return item;
  }

  /** The local file an entry is about, when it still exists. */
  private localFileOf(item: SourcedEntry): vscode.Uri | undefined {
    const rel = item.entry.rel;
    if (!rel || rel.endsWith('/')) return undefined;
    const candidates = this.configs().filter((c) => c.configPath === item.configPath);
    const best = candidates.find((c) => profileName(c) === item.entry.profile) ?? candidates[0];
    if (!best) return undefined;
    const abs = toLocal(best, rel);
    return fs.existsSync(abs) ? vscode.Uri.file(abs) : undefined;
  }
}
