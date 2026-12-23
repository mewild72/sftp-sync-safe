import * as vscode from 'vscode';
import { posix } from 'node:path';
import type { Connection, Logger, ResolvedConfig } from '../types';
import { ConfigLoader } from '../config/ConfigLoader';
import { joinRemote } from '../core/paths';
import { TtlCache } from './TtlCache';
import { errorText, profileLabel } from './scanScope';
import { remoteUriParts } from './remoteUri';
import { RemoteDirLister, type ListedEntry } from './RemoteDirLister';
import { isBrokenLink, nodeId, type RemoteNode } from './remoteNode';
import { RemoteSelection } from './RemoteSelection';
import { RemoteTreePaths } from './RemoteTreePaths';

export { isBrokenLink, type RemoteNode } from './remoteNode';

export function remoteUriOf(cfg: ResolvedConfig, remotePath: string): vscode.Uri {
  return vscode.Uri.from(remoteUriParts(ConfigLoader.profileKey(cfg), remotePath));
}

/**
 * Tree of server folders per profile, listed through the shared connection, cached 30 s per folder.
 * Rows have stable ids (profile + path) and one object per id, so the view can reveal a path it hasn't shown yet.
 */
export class RemoteExplorer implements vscode.TreeDataProvider<RemoteNode> {
  private readonly changed = new vscode.EventEmitter<RemoteNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly cache = new TtlCache<ListedEntry[]>(30000);
  private readonly lister: RemoteDirLister;
  private readonly nodes = new Map<string, RemoteNode>();
  private view?: vscode.TreeView<RemoteNode>;

  constructor(
    private readonly configs: () => ResolvedConfig[],
    connFor: (cfg: ResolvedConfig) => Connection,
    private readonly logger: Logger,
  ) {
    this.lister = new RemoteDirLister(connFor);
  }

  private cacheKey(cfg: ResolvedConfig, dir: string): string {
    return `${ConfigLoader.profileKey(cfg)}\n${joinRemote(dir)}`;
  }

  /** Forget cached listings (one folder, one profile, or all) and redraw. */
  refresh(cfg?: ResolvedConfig, dir?: string): void {
    if (!cfg) {
      this.cache.clear();
      this.nodes.clear();
    }
    else if (dir === undefined) this.cache.deletePrefix(`${ConfigLoader.profileKey(cfg)}\n`);
    else this.cache.delete(this.cacheKey(cfg, dir));
    this.changed.fire(undefined);
  }

  /** The tree view with several rows selectable; the header shows "3 files selected" while more than one is. */
  createView(id: string): vscode.Disposable {
    const view = vscode.window.createTreeView(id, { treeDataProvider: this, canSelectMany: true, showCollapseAll: true });
    this.view = view;
    const sel = view.onDidChangeSelection((e) => {
      view.description = e.selection.length > 1 ? `${RemoteSelection.of(undefined, e.selection).describe()} selected` : undefined;
    });
    return vscode.Disposable.from(sel, view);
  }

  /** Expands the tree down to remotePath and selects it. False when the view can't show it (e.g. hidden by filesExclude). */
  async reveal(cfg: ResolvedConfig, remotePath: string, isDir: boolean): Promise<boolean> {
    if (!this.view) return false;
    const node = this.nodeAt(cfg, remotePath, isDir);
    try {
      await this.view.reveal(node, { select: true, focus: true, expand: false });
      return true;
    } catch (err) {
      this.logger.warn(`Couldn't show ${remotePath} in the Remote view: ${errorText(err)}`);
      return false;
    }
  }

  /** The one row object for a path (made up when not listed yet; the listing replaces it). */
  nodeAt(cfg: ResolvedConfig, remotePath: string, isDir: boolean): RemoteNode {
    const p = joinRemote(remotePath);
    const id = nodeId(cfg, p);
    const hit = this.nodes.get(id);
    if (hit) return hit;
    const node: RemoteNode =
      p === joinRemote(cfg.remotePath)
        ? { kind: 'root', cfg, path: cfg.remotePath }
        : { kind: isDir ? 'dir' : 'file', cfg, path: p, entry: { name: posix.basename(p), type: isDir ? 'dir' : 'file', size: 0, mtime: 0 } };
    this.nodes.set(id, node);
    return node;
  }

  private remember(node: RemoteNode): RemoteNode {
    this.nodes.set(nodeId(node.cfg, node.path), node);
    return node;
  }

  getTreeItem(node: RemoteNode): vscode.TreeItem {
    if (node.kind === 'root') {
      const item = new vscode.TreeItem(profileLabel(node.cfg), vscode.TreeItemCollapsibleState.Collapsed);
      item.id = nodeId(node.cfg, node.path);
      item.description = `${node.cfg.live ? 'LIVE · ' : ''}${node.cfg.host}:${node.cfg.remotePath}`;
      item.iconPath = new vscode.ThemeIcon(node.cfg.live ? 'alert' : 'server');
      item.contextValue = 'sftpSafe.root';
      item.tooltip = `${node.cfg.protocol.toUpperCase()} ${node.cfg.host}:${node.cfg.port} ${node.cfg.remotePath}`;
      return item;
    }
    const isDir = node.kind === 'dir';
    const item = new vscode.TreeItem(node.entry.name, isDir ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    item.id = nodeId(node.cfg, node.path);
    item.resourceUri = remoteUriOf(node.cfg, node.path);
    item.tooltip = `${node.path}\n${new Date(node.entry.mtime).toLocaleString()}`;
    if (isBrokenLink(node)) {
      item.iconPath = new vscode.ThemeIcon('file-symlink-file', new vscode.ThemeColor('problemsWarningIcon.foreground'));
      item.description = 'broken link';
      item.contextValue = 'sftpSafe.brokenLink';
      item.tooltip = `${node.path}\nLink to something that no longer exists.`;
      return item;
    }
    if (node.link) {
      item.iconPath = new vscode.ThemeIcon(isDir ? 'file-symlink-directory' : 'file-symlink-file');
      item.description = 'link';
    } else {
      item.iconPath = isDir ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
    }
    item.contextValue = isDir ? 'sftpSafe.dir' : 'sftpSafe.file';
    if (!isDir) {
      item.command = { command: 'sftpSafe.remoteExplorer.openRemote', title: 'Open', arguments: [node] };
    }
    return item;
  }

  async getChildren(node?: RemoteNode): Promise<RemoteNode[]> {
    if (!node) return RemoteDirLister.orderConfigs(this.configs()).map((cfg) => this.remember({ kind: 'root', cfg, path: cfg.remotePath }));
    if (node.kind === 'file') return [];
    const rows = await this.list(node.cfg, node.path);
    return rows.map((r) =>
      this.remember({
        kind: r.isDir ? 'dir' : 'file',
        cfg: node.cfg,
        path: r.path,
        entry: r.entry,
        ...(r.link ? { link: r.link } : {}),
      } as RemoteNode),
    );
  }

  getParent(node: RemoteNode): RemoteNode | undefined {
    if (node.kind === 'root') return undefined;
    const parent = RemoteTreePaths.parentOf(node.cfg, node.path);
    return parent === undefined ? undefined : this.nodeAt(node.cfg, parent, true);
  }

  private async list(cfg: ResolvedConfig, dir: string): Promise<ListedEntry[]> {
    const key = this.cacheKey(cfg, dir);
    const hit = this.cache.get(key);
    if (hit) return hit;
    try {
      const entries = await this.lister.list(cfg, dir);
      this.cache.set(key, entries);
      return entries;
    } catch (err) {
      this.logger.error(`Couldn't list ${dir} on ${cfg.host}`, err);
      void vscode.window.showErrorMessage(`Couldn't list ${dir}: ${errorText(err)}`);
      return [];
    }
  }
}
