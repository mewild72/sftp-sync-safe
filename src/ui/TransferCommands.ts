import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ActionKind, JobSource, ResolvedConfig } from '../types';
import { relFromLocal, toLocal } from '../core/paths';
import type { ConfigPicker } from './ConfigPicker';
import type { RuntimeRegistry } from './RuntimeRegistry';
import type { ProjectSync } from './ProjectSync';
import type { RemoteCopyFetcher } from './RemoteCopyFetcher';
import { errorText } from './scanScope';

const SHOW_OUTPUT = 'Show output';

/** Words for the result messages: [verb, past tense]. */
const VERBS: Partial<Record<ActionKind, [string, string]>> = {
  upload: ['Upload', 'Uploaded'],
  download: ['Download', 'Downloaded'],
  deleteRemote: ['Delete', 'Deleted'],
  deleteLocal: ['Delete', 'Deleted'],
};

/** Upload / download of single files and folders, and diff with the server copy. */
export class TransferCommands {
  constructor(
    private readonly picker: ConfigPicker,
    private readonly registry: RuntimeRegistry,
    private readonly project: ProjectSync,
    private readonly fetcher: RemoteCopyFetcher,
    private readonly afterRun: (cfg: ResolvedConfig) => void,
  ) {}

  /** Explorer / editor context: (clicked uri, all selected uris). Folders get a scan + plan. */
  upload(uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
    return this.transfer('upload', uri, uris);
  }

  download(uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
    return this.transfer('download', uri, uris);
  }

  async uploadActiveFile(): Promise<void> {
    const doc = vscode.window.activeTextEditor?.document;
    if (!doc || doc.uri.scheme !== 'file') {
      void vscode.window.showWarningMessage('Open a file from this workspace first.');
      return;
    }
    if (doc.isDirty) await doc.save();
    await this.transfer('upload', doc.uri);
  }

  async downloadActiveFile(): Promise<void> {
    const doc = vscode.window.activeTextEditor?.document;
    if (!doc || doc.uri.scheme !== 'file') {
      void vscode.window.showWarningMessage('Open a file from this workspace first.');
      return;
    }
    if (doc.isDirty) {
      const ok = await vscode.window.showWarningMessage(`${path.basename(doc.uri.fsPath)} has unsaved changes. Download the server copy over it?`, { modal: true }, 'Download');
      if (ok !== 'Download') return;
    }
    await this.transfer('download', doc.uri);
  }

  /** Queue single-file jobs; used by the remote explorer as well. */
  async files(cfg: ResolvedConfig, kind: ActionKind, rels: string[], source: JobSource = 'command'): Promise<boolean> {
    if (rels.length === 0) return true;
    const rt = await this.registry.get(cfg);
    const summary = await rt.queue.add(rels.map((rel) => ({ kind, rel, source })));
    this.afterRun(cfg);
    const [verb, done] = VERBS[kind] ?? ['Transfer', 'Transferred'];
    if (summary.failed.length) {
      const list = summary.failed.slice(0, 3).join(', ') + (summary.failed.length > 3 ? ` and ${summary.failed.length - 3} more` : '');
      const choice = await vscode.window.showErrorMessage(`${verb} failed: ${list}. See the SFTP output for details.`, SHOW_OUTPUT);
      if (choice === SHOW_OUTPUT) await vscode.commands.executeCommand('sftpSafe.showOutput');
      return false;
    }
    const name = rels.length === 1 ? rels[0] : `${rels.length} files`;
    if (summary.ok) vscode.window.setStatusBarMessage(`$(check) ${done} ${name}`, 4000);
    else if (summary.skipped) vscode.window.setStatusBarMessage(`${name}: skipped (no change, or not confirmed)`, 6000);
    return true;
  }

  async diffWithRemote(uri?: vscode.Uri): Promise<void> {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    const cfg = await this.picker.pick(target);
    if (!cfg || !target || target.scheme !== 'file') return;
    const rel = relFromLocal(cfg, target.fsPath);
    if (!rel) return;
    await this.diffRel(cfg, rel);
  }

  async diffRel(cfg: ResolvedConfig, rel: string): Promise<void> {
    try {
      const tmp = await this.fetcher.fetch(cfg, rel);
      const name = path.posix.basename(rel);
      await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(tmp), vscode.Uri.file(toLocal(cfg, rel)), `${name}: server ↔ local`);
    } catch (err) {
      void vscode.window.showErrorMessage(`Couldn't get the server copy of ${rel}: ${errorText(err)}`);
    }
  }

  /** Explorer selection, else the clicked item, else the active editor's file; [] after a warning. */
  targetsOf(verb: string, uri?: vscode.Uri, uris?: vscode.Uri[]): vscode.Uri[] {
    const targets = uris && uris.length ? [...uris] : uri ? [uri] : [];
    if (targets.length === 0) {
      // From the palette with no file: the active editor's file.
      const active = this.picker.activeUri();
      if (active?.scheme === 'file') targets.push(active);
      else void vscode.window.showWarningMessage(`Pick a file or folder to ${verb} (right-click it in the Explorer).`);
    }
    return targets;
  }

  private async transfer(kind: 'upload' | 'download', uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
    const targets = this.targetsOf(kind, uri, uris);
    if (targets.length === 0) return;
    const files = new Map<ResolvedConfig, string[]>();
    for (const t of targets) {
      const cfg = await this.picker.pick(t);
      if (!cfg) continue;
      const rel = relFromLocal(cfg, t.fsPath);
      if (rel === undefined) continue;
      const isDir = rel === '' || (await fs.stat(t.fsPath).then((s) => s.isDirectory()).catch(() => false));
      if (isDir) {
        await this.project.run(cfg, kind === 'upload' ? 'uploadProject' : 'downloadProject', rel);
      } else {
        files.set(cfg, [...(files.get(cfg) ?? []), rel]);
      }
    }
    for (const [cfg, rels] of files) await this.files(cfg, kind, rels);
  }
}
