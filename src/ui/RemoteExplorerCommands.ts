import * as vscode from 'vscode';
import { posix } from 'node:path';
import type { ResolvedConfig } from '../types';
import { relFromRemote, toLocal } from '../core/paths';
import { remoteUriOf, type RemoteExplorer, type RemoteNode } from './RemoteExplorer';
import type { RuntimeRegistry } from './RuntimeRegistry';
import type { ProjectSync } from './ProjectSync';
import type { TransferCommands } from './TransferCommands';
import { errorText } from './scanScope';

/** Context-menu commands of the Remote view. */
export class RemoteExplorerCommands {
  constructor(
    private readonly explorer: RemoteExplorer,
    private readonly registry: RuntimeRegistry,
    private readonly project: ProjectSync,
    private readonly transfers: TransferCommands,
  ) {}

  refresh(node?: RemoteNode): void {
    if (node) this.explorer.refresh(node.cfg, node.kind === 'file' ? posix.dirname(node.path) : node.path);
    else this.explorer.refresh();
  }

  /** Opens the server file itself (sftp:// uri); saving uploads with the overwrite check. */
  async openRemote(node?: RemoteNode): Promise<void> {
    if (!node || node.kind !== 'file') return;
    await vscode.window.showTextDocument(remoteUriOf(node.cfg, node.path), { preview: true });
  }

  /** Downloads to the local copy, then opens that. */
  async editInLocal(node?: RemoteNode): Promise<void> {
    if (!node || node.kind !== 'file') return;
    const rel = this.relOf(node.cfg, node.path);
    if (!rel) return;
    if (await this.transfers.files(node.cfg, 'download', [rel], 'command')) {
      await vscode.window.showTextDocument(vscode.Uri.file(toLocal(node.cfg, rel)));
    }
  }

  async download(node?: RemoteNode): Promise<void> {
    if (!node) return;
    if (node.kind === 'file') {
      const rel = this.relOf(node.cfg, node.path);
      if (rel) await this.transfers.files(node.cfg, 'download', [rel], 'command');
      return;
    }
    const rel = this.relOf(node.cfg, node.path, true);
    if (rel !== undefined) await this.project.run(node.cfg, 'downloadProject', rel);
  }

  async delete(node?: RemoteNode): Promise<void> {
    if (!node || node.kind === 'root') return;
    const isDir = node.kind === 'dir';
    const what = isDir ? `the folder ${node.path} and everything in it` : node.path;
    const label = node.cfg.live ? 'Delete from LIVE' : 'Delete';
    const ok = await vscode.window.showWarningMessage(`Delete ${what} on ${node.cfg.host}? This can't be undone.`, { modal: true }, label);
    if (ok !== label) return;
    try {
      const rt = await this.registry.get(node.cfg);
      const result = await rt.deleteRemote(node.path, isDir);
      if (result === 'failed') void vscode.window.showErrorMessage(`Delete failed: ${node.path}. See the SFTP output for details.`);
    } catch (err) {
      void vscode.window.showErrorMessage(`Delete failed: ${node.path}: ${errorText(err)}`);
    }
    this.explorer.refresh(node.cfg, posix.dirname(node.path));
  }

  async newFile(node?: RemoteNode): Promise<void> {
    const dir = this.dirOf(node);
    if (!node || !dir) return;
    const name = await this.askName('New file name');
    if (!name) return;
    const target = posix.join(dir, name);
    try {
      const rt = await this.registry.get(node.cfg);
      if (await rt.conn.run((rfs) => rfs.stat(target))) {
        void vscode.window.showWarningMessage(`${target} already exists.`);
        return;
      }
      await rt.conn.run((rfs) => rfs.writeText(target, ''));
      this.explorer.refresh(node.cfg, dir);
      await vscode.window.showTextDocument(remoteUriOf(node.cfg, target));
    } catch (err) {
      void vscode.window.showErrorMessage(`Couldn't create ${target}: ${errorText(err)}`);
    }
  }

  async newFolder(node?: RemoteNode): Promise<void> {
    const dir = this.dirOf(node);
    if (!node || !dir) return;
    const name = await this.askName('New folder name');
    if (!name) return;
    const target = posix.join(dir, name);
    try {
      const rt = await this.registry.get(node.cfg);
      await rt.conn.run((rfs) => rfs.mkdir(target));
      this.explorer.refresh(node.cfg, dir);
    } catch (err) {
      void vscode.window.showErrorMessage(`Couldn't create ${target}: ${errorText(err)}`);
    }
  }

  private dirOf(node?: RemoteNode): string | undefined {
    if (!node) return undefined;
    return node.kind === 'file' ? posix.dirname(node.path) : node.path;
  }

  private askName(prompt: string): Thenable<string | undefined> {
    return vscode.window.showInputBox({
      prompt,
      validateInput: (v) => (!v.trim() ? 'Type a name' : /[\\]|^\.\.?$|^\//.test(v.trim()) ? 'Not a valid name' : undefined),
    }).then((v) => v?.trim());
  }

  private relOf(cfg: ResolvedConfig, remotePath: string, allowRoot = false): string | undefined {
    const rel = relFromRemote(cfg, remotePath);
    if (rel === undefined || (rel === '' && !allowRoot)) {
      void vscode.window.showWarningMessage(`${remotePath} is outside remotePath (${cfg.remotePath}), so it has no local copy.`);
      return undefined;
    }
    return rel;
  }
}
