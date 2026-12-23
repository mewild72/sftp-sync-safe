import * as vscode from 'vscode';
import { posix } from 'node:path';
import type { Connection, Logger, RemoteEntry, ResolvedConfig } from '../types';
import { ConfigLoader } from '../config/ConfigLoader';
import { joinRemote } from '../core/paths';
import { TtlCache } from './TtlCache';
import { errorText, profileLabel } from './scanScope';
import { remoteUriParts } from './remoteUri';

export type RemoteNode =
  | { kind: 'root'; cfg: ResolvedConfig; path: string }
  | { kind: 'dir' | 'file'; cfg: ResolvedConfig; path: string; entry: RemoteEntry };

export function remoteUriOf(cfg: ResolvedConfig, remotePath: string): vscode.Uri {
  return vscode.Uri.from(remoteUriParts(ConfigLoader.profileKey(cfg), remotePath));
}

/** Tree of server folders per profile, listed through the shared connection, cached 30 s per folder. */
export class RemoteExplorer implements vscode.TreeDataProvider<RemoteNode> {
  private readonly changed = new vscode.EventEmitter<RemoteNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly cache = new TtlCache<RemoteEntry[]>(30000);

  constructor(
    private readonly configs: () => ResolvedConfig[],
    private readonly connFor: (cfg: ResolvedConfig) => Connection,
    private readonly logger: Logger,
  ) {}

  private cacheKey(cfg: ResolvedConfig, dir: string): string {
    return `${ConfigLoader.profileKey(cfg)}\n${joinRemote(dir)}`;
  }

  /** Forget cached listings (one folder, one profile, or all) and redraw. */
  refresh(cfg?: ResolvedConfig, dir?: string): void {
    if (!cfg) this.cache.clear();
    else if (dir === undefined) this.cache.deletePrefix(`${ConfigLoader.profileKey(cfg)}\n`);
    else this.cache.delete(this.cacheKey(cfg, dir));
    this.changed.fire(undefined);
  }

  getTreeItem(node: RemoteNode): vscode.TreeItem {
    if (node.kind === 'root') {
      const item = new vscode.TreeItem(profileLabel(node.cfg), vscode.TreeItemCollapsibleState.Collapsed);
      item.description = `${node.cfg.live ? 'LIVE · ' : ''}${node.cfg.host}:${node.cfg.remotePath}`;
      item.iconPath = new vscode.ThemeIcon(node.cfg.live ? 'alert' : 'server');
      item.contextValue = 'sftpSafe.root';
      item.tooltip = `${node.cfg.protocol.toUpperCase()} ${node.cfg.host}:${node.cfg.port} ${node.cfg.remotePath}`;
      return item;
    }
    const isDir = node.kind === 'dir';
    const item = new vscode.TreeItem(node.entry.name, isDir ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    item.resourceUri = remoteUriOf(node.cfg, node.path);
    item.iconPath = isDir ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
    item.contextValue = isDir ? 'sftpSafe.dir' : 'sftpSafe.file';
    item.tooltip = `${node.path}\n${new Date(node.entry.mtime).toLocaleString()}`;
    if (!isDir) {
      item.command = { command: 'sftpSafe.remoteExplorer.openRemote', title: 'Open', arguments: [node] };
    }
    return item;
  }

  async getChildren(node?: RemoteNode): Promise<RemoteNode[]> {
    if (!node) return this.configs().map((cfg) => ({ kind: 'root', cfg, path: cfg.remotePath }) as RemoteNode);
    if (node.kind === 'file') return [];
    const entries = await this.list(node.cfg, node.path);
    return entries
      .slice()
      .sort((a, b) => Number(b.type !== 'file') - Number(a.type !== 'file') || a.name.localeCompare(b.name))
      .map((entry) => ({
        kind: entry.type === 'file' ? 'file' : 'dir',
        cfg: node.cfg,
        path: posix.join(node.path, entry.name),
        entry,
      }) as RemoteNode);
  }

  getParent(): undefined {
    return undefined;
  }

  private async list(cfg: ResolvedConfig, dir: string): Promise<RemoteEntry[]> {
    const key = this.cacheKey(cfg, dir);
    const hit = this.cache.get(key);
    if (hit) return hit;
    try {
      const entries = await this.connFor(cfg).run((rfs) => rfs.list(dir));
      this.cache.set(key, entries);
      return entries;
    } catch (err) {
      this.logger.error(`Couldn't list ${dir} on ${cfg.host}`, err);
      void vscode.window.showErrorMessage(`Couldn't list ${dir}: ${errorText(err)}`);
      return [];
    }
  }
}
