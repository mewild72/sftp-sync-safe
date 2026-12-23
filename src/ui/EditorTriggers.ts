import * as vscode from 'vscode';
import * as path from 'node:path';
import type { Logger, RecentWrites, ResolvedConfig, TransferJob } from '../types';
import { relFromLocal } from '../core/paths';
import type { LiveGuard } from '../core/LiveGuard';
import { Watcher } from '../watcher/Watcher';
import type { ConfigSource } from './ConfigSource';
import type { RuntimeRegistry } from './RuntimeRegistry';
import { errorText } from './scanScope';

const SHOW_OUTPUT = 'Show output';

/** Upload on save, download on open, and the file watcher bridge. */
export class EditorTriggers implements vscode.Disposable {
  private readonly subs: vscode.Disposable[] = [];
  private watchers: Array<{ watcher: Watcher; fsw: vscode.FileSystemWatcher }> = [];
  /** Files already handled by downloadOnOpen this session. */
  private readonly seen = new Set<string>();

  constructor(
    private readonly source: ConfigSource,
    private readonly registry: RuntimeRegistry,
    private readonly guard: LiveGuard,
    private readonly recent: RecentWrites,
    private readonly logger: Logger,
  ) {
    this.subs.push(
      vscode.workspace.onDidSaveTextDocument((doc) => void this.onSave(doc)),
      vscode.workspace.onDidOpenTextDocument((doc) => void this.onOpen(doc)),
    );
  }

  private locate(uri: vscode.Uri): { cfg: ResolvedConfig; rel: string } | undefined {
    if (uri.scheme !== 'file') return undefined;
    const cfg = this.source.findFor(uri.fsPath);
    if (!cfg) return undefined;
    const rel = relFromLocal(cfg, uri.fsPath);
    return rel ? { cfg, rel } : undefined;
  }

  private async enqueue(cfg: ResolvedConfig, jobs: TransferJob[]): Promise<void> {
    try {
      const rt = await this.registry.get(cfg);
      const summary = await rt.queue.add(jobs);
      if (summary.failed.length) {
        const verb = jobs[0]?.kind === 'download' ? 'Download' : jobs[0]?.kind === 'deleteRemote' ? 'Delete' : 'Upload';
        const choice = await vscode.window.showErrorMessage(`${verb} failed: ${summary.failed.join(', ')}. See the SFTP output for details.`, SHOW_OUTPUT);
        if (choice === SHOW_OUTPUT) await vscode.commands.executeCommand('sftpSafe.showOutput');
      }
    } catch (err) {
      this.logger.error('Transfer failed', err);
      void vscode.window.showErrorMessage(`Transfer failed: ${errorText(err)}`);
    }
  }

  private async onSave(doc: vscode.TextDocument): Promise<void> {
    const hit = this.locate(doc.uri);
    if (!hit || !hit.cfg.uploadOnSave) return;
    const rt = await this.registry.get(hit.cfg);
    if ((await rt.rules()).upload.ignores(hit.rel, false)) return;
    if (!(await this.guard.allow(hit.cfg, 'uploadOnSave', hit.rel))) return;
    await this.enqueue(hit.cfg, [{ kind: 'upload', rel: hit.rel, source: 'save' }]);
  }

  private async onOpen(doc: vscode.TextDocument): Promise<void> {
    const hit = this.locate(doc.uri);
    if (!hit || !hit.cfg.downloadOnOpen) return;
    const key = process.platform === 'win32' ? doc.uri.fsPath.toLowerCase() : doc.uri.fsPath;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (doc.isDirty || this.recent.isRecent(doc.uri.fsPath)) return;
    const rt = await this.registry.get(hit.cfg);
    if ((await rt.rules()).download.ignores(hit.rel, false)) return;
    if (hit.cfg.downloadOnOpen === 'confirm') {
      const ok = await vscode.window.showInformationMessage(`Download the server copy of ${path.posix.basename(hit.rel)}?`, 'Download', 'Skip');
      if (ok !== 'Download') return;
    }
    await this.enqueue(hit.cfg, [{ kind: 'download', rel: hit.rel, source: 'editor' }]);
  }

  /** (Re)creates one Watcher per config with watcher.files set. */
  async rebuildWatchers(configs: ResolvedConfig[]): Promise<void> {
    this.disposeWatchers();
    for (const cfg of configs) {
      const files = cfg.watcher?.files;
      if (!files) continue;
      try {
        const rt = await this.registry.get(cfg);
        const rules = await rt.rules();
        const watcher = new Watcher({
          cfg,
          matcher: rules.upload,
          recent: this.recent,
          guard: this.guard,
          enqueue: (jobs) => void this.enqueue(cfg, jobs),
        });
        const fsw = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(cfg.localRoot), files));
        fsw.onDidCreate((u) => watcher.handle('create', u.fsPath));
        fsw.onDidChange((u) => watcher.handle('change', u.fsPath));
        fsw.onDidDelete((u) => watcher.handle('delete', u.fsPath));
        this.watchers.push({ watcher, fsw });
      } catch (err) {
        this.logger.error(`Couldn't start the file watcher for ${cfg.name}`, err);
      }
    }
  }

  private disposeWatchers(): void {
    for (const w of this.watchers) {
      w.fsw.dispose();
      w.watcher.dispose();
    }
    this.watchers = [];
  }

  dispose(): void {
    this.disposeWatchers();
    for (const s of this.subs) s.dispose();
  }
}
