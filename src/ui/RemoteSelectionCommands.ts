import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import { posix } from 'node:path';
import type { ResolvedConfig, TransferJob } from '../types';
import { toLocal } from '../core/paths';
import { liveGuardMode, type LiveGuard } from '../core/LiveGuard';
import type { RemoteExplorer } from './RemoteExplorer';
import type { ProfileRuntime, RuntimeRegistry } from './RuntimeRegistry';
import type { ProjectSync } from './ProjectSync';
import type { TransferCommands } from './TransferCommands';
import { RemoteSelection } from './RemoteSelection';
import { RemoteNodes } from './RemoteExplorerCommands';
import { UploadHerePlanner, type UploadHereItem } from './UploadHerePlanner';
import { errorText, profileLabel } from './scanScope';
import { isBrokenLink, isLink } from './remoteNode';

export interface RemoteSelectionCommandDeps {
  explorer: RemoteExplorer;
  registry: RuntimeRegistry;
  project: ProjectSync;
  transfers: TransferCommands;
  guard: LiveGuard;
  afterRun: (cfg: ResolvedConfig) => void;
}

const REPLACE = 'Replace them';
const SKIP_EXISTING = 'Skip those';

/** Remote view commands that work on every selected row: Download, Delete on Server, Upload Here. */
export class RemoteSelectionCommands {
  constructor(private readonly d: RemoteSelectionCommandDeps) {}

  /** Files are queued together; each folder gets the Download Project compare for that folder. */
  async download(clicked?: unknown, selected?: unknown): Promise<void> {
    const all = RemoteSelection.of(clicked, selected).topLevel();
    const broken = all.filter(isBrokenLink);
    if (broken.size) void vscode.window.showWarningMessage(`Skipped ${broken.describe()} that point to nothing: ${broken.nodes.map((n) => n.path).join(', ')}`);
    const sel = all.filter((n) => !isBrokenLink(n));
    for (const { cfg, nodes } of sel.byProfile()) {
      const files: string[] = [];
      for (const n of nodes) {
        const rel = RemoteNodes.relOf(cfg, n.path, n.kind !== 'file');
        if (rel === undefined) continue;
        if (n.kind === 'file') files.push(rel);
        else await this.d.project.run(cfg, 'downloadProject', rel);
      }
      if (files.length) {
        const label = RemoteSelection.of(undefined, nodes.filter((n) => n.kind === 'file')).label('Download');
        const done = this.d.transfers.files(cfg, 'download', files, 'command');
        vscode.window.setStatusBarMessage(`$(sync~spin) ${label}...`, done);
        await done;
      }
    }
  }

  /** One modal question per server naming the count; live profiles follow liveGuard.bulk ("off" refuses). */
  async delete(clicked?: unknown, selected?: unknown): Promise<void> {
    const sel = RemoteSelection.of(clicked, selected).withoutRoots().topLevel();
    for (const group of sel.byProfile()) await this.deleteGroup(group.cfg, RemoteSelection.of(undefined, group.nodes));
  }

  private async deleteGroup(cfg: ResolvedConfig, sel: RemoteSelection): Promise<void> {
    if (liveGuardMode(cfg, 'bulk') === 'off') {
      void vscode.window.showWarningMessage(`"${profileLabel(cfg)}" is a LIVE server and liveGuard.bulk is "off", so nothing was deleted.`);
      return;
    }
    const q = sel.deleteQuestion(cfg.host);
    const button = cfg.live ? 'Delete from LIVE' : 'Delete';
    if ((await vscode.window.showWarningMessage(q.message, { modal: true, detail: q.detail }, button)) !== button) return;
    const failed: string[] = [];
    let rt: ProfileRuntime;
    try {
      rt = await this.d.registry.get(cfg);
    } catch (err) {
      void vscode.window.showErrorMessage(`Delete failed: ${errorText(err)}`);
      return;
    }
    const run = async (): Promise<void> => {
      for (const n of sel.nodes) {
        // A link is removed itself, never what it points to (deleteRemote checks again).
        const isDir = n.kind === 'dir' && !isLink(n);
        try {
          if ((await rt.deleteRemote(n.path, isDir)) === 'failed') failed.push(n.path);
        } catch (err) {
          failed.push(`${n.path} (${errorText(err)})`);
        }
      }
    };
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: sel.label('Deleting') }, run);
    for (const dir of new Set(sel.nodes.map((n) => posix.dirname(n.path)))) this.d.explorer.refresh(cfg, dir);
    this.d.afterRun(cfg);
    if (failed.length) void vscode.window.showErrorMessage(`Delete failed: ${failed.join(', ')}. See the SFTP output for details.`);
    else vscode.window.setStatusBarMessage(`$(check) Deleted ${sel.describe()}`, 4000);
  }

  /**
   * Pick local files or folders and upload them into the clicked server folder, through the profile's
   * queue and executor. Asks once before replacing files already there; live profiles ask as for bulk uploads.
   */
  async uploadHere(clicked?: unknown, selected?: unknown): Promise<void> {
    const node = RemoteSelection.of(clicked, selected).first;
    const dir = RemoteNodes.dirOf(node);
    if (!node || !dir || RemoteNodes.refuseBroken(node)) return;
    const cfg = node.cfg;
    const dirRel = RemoteNodes.relOf(cfg, dir, true);
    if (dirRel === undefined) return;
    const localDir = toLocal(cfg, dirRel);
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: true,
      canSelectMany: true,
      openLabel: 'Upload here',
      title: `Upload to ${dir} on ${cfg.host}`,
      defaultUri: (await fs.stat(localDir).then((s) => s.isDirectory(), () => false)) ? vscode.Uri.file(localDir) : undefined,
    });
    if (!picked?.length) return;
    try {
      const rt = await this.d.registry.get(cfg);
      const rules = await rt.rules();
      const plan = await new UploadHerePlanner(cfg, rules.upload).plan(picked.map((u) => u.fsPath), dir);
      const notes = [
        plan.ignored.length ? `${plan.ignored.length} left out by the ignore rules` : '',
        plan.unreadable.length ? `couldn't read ${plan.unreadable.join(', ')}` : '',
      ].filter(Boolean);
      if (!plan.items.length) {
        void vscode.window.showWarningMessage(`Nothing to upload${notes.length ? ` (${notes.join('; ')})` : ''}.`);
        return;
      }
      const { existing, missing } = await this.onServer(rt, plan.items);
      const what = plan.items.length === 1 ? posix.basename(plan.items[0].remote) : `${plan.items.length} files`;
      if (!(await this.d.guard.allow(cfg, 'bulk', `${what} into ${dir}`))) return;
      let items = plan.items;
      if (existing.size) {
        const answer = await vscode.window.showWarningMessage(
          existing.size === 1 && items.length === 1
            ? `${posix.basename(items[0].remote)} already exists in ${dir} on ${cfg.host}. Replace it?`
            : `${existing.size} of ${items.length} files already exist in ${dir} on ${cfg.host}. Replace them?`,
          { modal: true },
          REPLACE,
          SKIP_EXISTING,
        );
        if (!answer) return;
        if (answer === SKIP_EXISTING) items = items.filter((i) => !existing.has(i.remote));
      }
      const summary = await this.queue(rt, items, missing);
      this.d.explorer.refresh(cfg, dir);
      this.d.afterRun(cfg);
      const extra = notes.length ? ` (${notes.join('; ')})` : '';
      if (summary.failed.length) {
        void vscode.window.showErrorMessage(`Upload failed: ${summary.failed.slice(0, 3).join(', ')}${summary.failed.length > 3 ? ` and ${summary.failed.length - 3} more` : ''}. See the SFTP output for details.`);
      } else {
        vscode.window.setStatusBarMessage(`$(check) Uploaded ${summary.ok} of ${items.length} files to ${dir}${extra}`, 6000);
      }
    } catch (err) {
      void vscode.window.showErrorMessage(`Upload to ${dir} failed: ${errorText(err)}`);
    }
  }

  /** Server paths already there, and ones surely not there (a failed check counts as neither). */
  private async onServer(rt: ProfileRuntime, items: UploadHereItem[]): Promise<{ existing: Set<string>; missing: Set<string> }> {
    const existing = new Set<string>();
    const missing = new Set<string>();
    await Promise.all(
      items.map((i) =>
        rt.conn.run((rfs) => rfs.stat(i.remote)).then(
          (s) => (s ? existing : missing).add(i.remote),
          () => undefined,
        ),
      ),
    );
    return { existing, missing };
  }

  /**
   * Files picked from their own place in the project go through the profile's queue as normal uploads.
   * Others upload through a queue that reads the picked file; their records go under the editor key.
   */
  private async queue(rt: ProfileRuntime, items: UploadHereItem[], missing: Set<string>): Promise<{ ok: number; skipped: number; failed: string[] }> {
    const job = (i: UploadHereItem): TransferJob => ({ kind: 'upload', rel: i.rel, source: 'command', size: i.size, ...(missing.has(i.remote) ? { remoteMissing: true } : {}) });
    const own = items.filter((i) => i.isWorkingCopy);
    const picked = new Map(items.filter((i) => !i.isWorkingCopy).map((i) => [i.rel, i.local]));
    const runs = [];
    if (own.length) runs.push(rt.queue.add(own.map(job)));
    if (picked.size) {
      const q = rt.makeQueue(async (rel) => picked.get(rel), rt.editorKey);
      runs.push(q.add(items.filter((i) => !i.isWorkingCopy).map(job)));
    }
    const results = await Promise.all(runs);
    return {
      ok: results.reduce((n, r) => n + r.ok, 0),
      skipped: results.reduce((n, r) => n + r.skipped, 0),
      failed: results.flatMap((r) => r.failed),
    };
  }
}
