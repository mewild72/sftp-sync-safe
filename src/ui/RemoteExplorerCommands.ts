import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import { posix } from 'node:path';
import type { ResolvedConfig } from '../types';
import { relFromRemote, toLocal } from '../core/paths';
import { isBrokenLink, remoteUriOf, type RemoteExplorer, type RemoteNode } from './RemoteExplorer';
import type { RuntimeRegistry } from './RuntimeRegistry';
import type { ProjectSync } from './ProjectSync';
import type { TransferCommands } from './TransferCommands';
import type { ConfigPicker } from './ConfigPicker';
import { RemoteSelection } from './RemoteSelection';
import { RemoteTreePaths } from './RemoteTreePaths';
import { errorText } from './scanScope';

export interface RemoteExplorerCommandDeps {
  explorer: RemoteExplorer;
  registry: RuntimeRegistry;
  project: ProjectSync;
  transfers: TransferCommands;
  picker: ConfigPicker;
  /** The Compare view: folder compares from the Remote Explorer land there. */
  compare: { compareFolder(cfg: ResolvedConfig, rel: string): Promise<void> };
}

/** Remote view helpers shared by its command classes. */
export class RemoteNodes {
  static refuseBroken(node: RemoteNode): boolean {
    if (!isBrokenLink(node)) return false;
    void vscode.window.showWarningMessage(`${node.path} is a link to something that no longer exists.`);
    return true;
  }

  /** The folder a row stands for: itself, or a file's folder. */
  static dirOf(node?: RemoteNode): string | undefined {
    if (!node) return undefined;
    return node.kind === 'file' ? posix.dirname(node.path) : node.path;
  }

  /** rel path under remotePath; warns (and gives undefined) for paths outside it. */
  static relOf(cfg: ResolvedConfig, remotePath: string, allowRoot = false): string | undefined {
    const rel = relFromRemote(cfg, remotePath);
    if (rel === undefined || (rel === '' && !allowRoot)) {
      void vscode.window.showWarningMessage(`${remotePath} is outside remotePath (${cfg.remotePath}), so it has no local copy.`);
      return undefined;
    }
    return rel;
  }
}

/** Single-row commands of the Remote view (open, edit, diff, compare, new, refresh) and Reveal in Remote Explorer. */
export class RemoteExplorerCommands {
  constructor(private readonly d: RemoteExplorerCommandDeps) {}

  refresh(node?: RemoteNode): void {
    if (node) this.d.explorer.refresh(node.cfg, node.kind === 'file' ? posix.dirname(node.path) : node.path);
    else this.d.explorer.refresh();
  }

  /** Opens the server file itself (sftp:// uri); saving uploads with the overwrite check. */
  async openRemote(clicked?: unknown, selected?: unknown): Promise<void> {
    const node = RemoteSelection.of(clicked, selected).first;
    if (!node || node.kind !== 'file' || RemoteNodes.refuseBroken(node)) return;
    await vscode.window.showTextDocument(remoteUriOf(node.cfg, node.path), { preview: true });
  }

  /** Downloads to the local copy, then opens that. */
  async editInLocal(clicked?: unknown, selected?: unknown): Promise<void> {
    const node = RemoteSelection.of(clicked, selected).first;
    if (!node || node.kind !== 'file' || RemoteNodes.refuseBroken(node)) return;
    const rel = RemoteNodes.relOf(node.cfg, node.path);
    if (!rel) return;
    if (await this.d.transfers.files(node.cfg, 'download', [rel], 'command')) {
      await vscode.window.showTextDocument(vscode.Uri.file(toLocal(node.cfg, rel)));
    }
  }

  /** Server copy on the left, local copy on the right. */
  async diffWithLocal(clicked?: unknown, selected?: unknown): Promise<void> {
    const node = RemoteSelection.of(clicked, selected).first;
    if (!node || node.kind !== 'file' || RemoteNodes.refuseBroken(node)) return;
    const rel = RemoteNodes.relOf(node.cfg, node.path);
    if (!rel) return;
    const local = toLocal(node.cfg, rel);
    if (!(await fs.stat(local).then((s) => s.isFile(), () => false))) {
      void vscode.window.showWarningMessage(`There is no local copy of ${rel} yet. Use Download or Edit in Local first.`);
      return;
    }
    await this.d.transfers.diffRel(node.cfg, rel);
  }

  /** A file: diff with the local copy. A folder (or the top row): compare it, results in the Compare view. */
  async compareWithLocal(clicked?: unknown, selected?: unknown): Promise<void> {
    const node = RemoteSelection.of(clicked, selected).first;
    if (!node || RemoteNodes.refuseBroken(node)) return;
    if (node.kind === 'file') {
      await this.diffWithLocal(node);
      return;
    }
    const rel = RemoteNodes.relOf(node.cfg, node.path, true);
    if (rel !== undefined) await this.d.compare.compareFolder(node.cfg, rel);
  }

  async newFile(clicked?: unknown, selected?: unknown): Promise<void> {
    const node = RemoteSelection.of(clicked, selected).first;
    const dir = RemoteNodes.dirOf(node);
    if (!node || !dir) return;
    const name = await this.askName('New file name');
    if (!name) return;
    const target = posix.join(dir, name);
    try {
      const rt = await this.d.registry.get(node.cfg);
      if (await rt.conn.run((rfs) => rfs.stat(target))) {
        void vscode.window.showWarningMessage(`${target} already exists.`);
        return;
      }
      await rt.conn.run(async (rfs) => {
        await rfs.writeText(target, '');
        await rt.perms.apply(rfs, target, node.cfg.filePerm);
      });
      this.d.explorer.refresh(node.cfg, dir);
      await vscode.window.showTextDocument(remoteUriOf(node.cfg, target));
    } catch (err) {
      void vscode.window.showErrorMessage(`Couldn't create ${target}: ${errorText(err)}`);
    }
  }

  async newFolder(clicked?: unknown, selected?: unknown): Promise<void> {
    const node = RemoteSelection.of(clicked, selected).first;
    const dir = RemoteNodes.dirOf(node);
    if (!node || !dir) return;
    const name = await this.askName('New folder name');
    if (!name) return;
    const target = posix.join(dir, name);
    try {
      const rt = await this.d.registry.get(node.cfg);
      await rt.conn.run((rfs) => rt.perms.makeDir(rfs, target));
      this.d.explorer.refresh(node.cfg, dir);
    } catch (err) {
      void vscode.window.showErrorMessage(`Couldn't create ${target}: ${errorText(err)}`);
    }
  }

  /** Local Explorer / editor tab: show the matching server file or folder in the Remote view. */
  async revealInRemote(uri?: vscode.Uri): Promise<void> {
    const target = uri ?? this.d.picker.activeUri();
    if (!target || target.scheme !== 'file') {
      void vscode.window.showWarningMessage('Pick a file or folder in the Explorer to show it in the Remote view.');
      return;
    }
    const cfg = await this.d.picker.pick(target);
    if (!cfg) return;
    const remote = RemoteTreePaths.remoteFor(cfg, target.fsPath);
    if (!remote) return;
    try {
      const rt = await this.d.registry.get(cfg);
      const st = await rt.conn.run((rfs) => rfs.stat(remote));
      if (!st) {
        void vscode.window.showWarningMessage(`${remote} is not on ${cfg.host} yet.`);
        return;
      }
      if (!(await this.d.explorer.reveal(cfg, remote, st.type !== 'file'))) {
        void vscode.window.showWarningMessage(
          `${remote} is on the server but the Remote view can't show it. It may be hidden by remoteExplorer.filesExclude.`,
        );
      }
    } catch (err) {
      void vscode.window.showErrorMessage(`Couldn't find ${remote} on ${cfg.host}: ${errorText(err)}`);
    }
  }

  private askName(prompt: string): Thenable<string | undefined> {
    return vscode.window.showInputBox({
      prompt,
      validateInput: (v) => (!v.trim() ? 'Type a name' : /[\\]|^\.\.?$|^\//.test(v.trim()) ? 'Not a valid name' : undefined),
    }).then((v) => v?.trim());
  }
}
