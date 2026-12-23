import * as vscode from 'vscode';
import type { Plan, ResolvedConfig } from '../types';
import { ConfigLoader } from '../config/ConfigLoader';
import { liveGuardMode, type LiveGuard } from '../core/LiveGuard';
import { toLocal, toRemote } from '../core/paths';
import type { ProjectSync } from './ProjectSync';
import type { TransferCommands } from './TransferCommands';
import type { OverwriteApprover } from './PlanRunner';
import type { ExplorerSelection } from './ExplorerSelection';
import { CompareView, refOf, type CompareNode } from './CompareView';
import { remoteUriOf } from './RemoteExplorer';
import {
  CompareResults,
  changesServer,
  deleteQuestion,
  filesText,
  normalizeScope,
  openKind,
  overwriteQuestion,
  overwritesChanges,
  scopeLabel,
  type CompareAction,
  type CompareEntry,
  type CompareScope,
} from './compareModel';
import { errorText, profileLabel } from './scanScope';

/** Most diffs opened at once from a multi-select. */
const MAX_DIFFS = 10;

export interface CompareDeps {
  selection: ExplorerSelection;
  project: ProjectSync;
  transfers: TransferCommands;
  view: CompareView;
  guard: LiveGuard;
  approver: OverwriteApprover;
  /** The configs loaded now (the compare's profile may have been edited since). */
  configs: () => ResolvedConfig[];
}

/**
 * Compare Project / Compare with Remote fill the Compare view; the view's buttons download, upload,
 * diff and delete through the normal transfer queue, then compare those files again.
 */
export class CompareCommands {
  constructor(private readonly deps: CompareDeps) {}

  compareProject(cfg: ResolvedConfig): Promise<void> {
    return this.run(cfg, { folders: [''], files: [] });
  }

  /** One folder (rel to the profile's root, '' = all), e.g. from the Remote Explorer's Compare with Local. */
  compareFolder(cfg: ResolvedConfig, rel: string): Promise<void> {
    return this.run(cfg, { folders: [rel], files: [] });
  }

  /** Explorer right-click on a folder or one or more files. */
  async compareWithRemote(uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
    const targets = this.deps.selection.targets(uri, uris);
    if (targets.length === 0) {
      void vscode.window.showWarningMessage('Pick files or a folder to compare (right-click them in the Explorer).');
      return;
    }
    const parts = await this.deps.selection.byConfig(targets);
    if (parts.length === 0) return;
    if (parts.length > 1) {
      void vscode.window.showWarningMessage(
        `The selection belongs to ${parts.length} different servers; comparing only the part for ${profileLabel(parts[0].cfg)}.`,
      );
    }
    const { cfg, folders, files } = parts[0];
    await this.run(cfg, { folders, files });
  }

  /** Title bar: run the same compare again. */
  async refresh(): Promise<void> {
    const session = this.deps.view.session;
    if (!session) return;
    const cfg = this.currentConfig(session.cfg);
    if (cfg) await this.run(cfg, session.results.meta.scope);
  }

  clear(): void {
    this.deps.view.clear();
  }

  /** Click on a row: diff when on both sides, else open the one copy. */
  async open(node?: CompareNode): Promise<void> {
    const session = this.deps.view.session;
    const entry = node?.kind === 'file' ? session?.results.entry(node.rel) : undefined;
    if (!session || !entry) return;
    const cfg = this.currentConfig(session.cfg);
    if (!cfg) return;
    const how = openKind(entry.category);
    if (how === 'diff') await this.deps.transfers.diffRel(cfg, entry.rel);
    else if (how === 'local') await vscode.window.showTextDocument(vscode.Uri.file(toLocal(cfg, entry.rel)), { preview: true });
    else await vscode.window.showTextDocument(remoteUriOf(cfg, toRemote(cfg, entry.rel)), { preview: true });
  }

  diff(node?: CompareNode, nodes?: CompareNode[]): Promise<void> {
    return this.act('diff', node, nodes);
  }

  download(node?: CompareNode, nodes?: CompareNode[]): Promise<void> {
    return this.act('download', node, nodes);
  }

  upload(node?: CompareNode, nodes?: CompareNode[]): Promise<void> {
    return this.act('upload', node, nodes);
  }

  deleteRemote(node?: CompareNode, nodes?: CompareNode[]): Promise<void> {
    return this.act('deleteRemote', node, nodes);
  }

  deleteLocal(node?: CompareNode, nodes?: CompareNode[]): Promise<void> {
    return this.act('deleteLocal', node, nodes);
  }

  // ------------------------------------------------------------------ compare

  private async run(cfg: ResolvedConfig, rawScope: CompareScope): Promise<void> {
    const scope = normalizeScope(rawScope);
    const label = scopeLabel(scope);
    let results: CompareResults;
    try {
      const plans: Plan[] = [];
      for (const folder of scope.folders) plans.push(await this.deps.project.comparePlan(cfg, folder));
      if (scope.files.length) plans.push(await this.compareFiles(cfg, scope.files));
      results = CompareResults.fromPlans(
        { profileKey: ConfigLoader.profileKey(cfg), profileLabel: profileLabel(cfg), scope, at: Date.now() },
        plans,
      );
    } catch (err) {
      void vscode.window.showErrorMessage(`Compare (${label}) failed: ${errorText(err)}`);
      return;
    }
    this.deps.view.show(cfg, results);
    await vscode.commands.executeCommand('sftpSafe.compare.focus');
    if (results.total === 0) {
      void vscode.window.setStatusBarMessage(`$(check) Compare (${label}): no differences`, 6000);
    }
  }

  private compareFiles(cfg: ResolvedConfig, rels: string[]): Promise<Plan> {
    return Promise.resolve(
      vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Comparing ${filesText(rels.length)}`, cancellable: false },
        () => this.deps.project.compareFiles(cfg, rels),
      ),
    );
  }

  // ------------------------------------------------------------------ actions

  private async act(action: CompareAction, node?: CompareNode, nodes?: CompareNode[]): Promise<void> {
    const session = this.deps.view.session;
    if (!session) return;
    const picked = nodes?.length ? nodes : node ? [node] : [...this.deps.view.selection];
    const entries = session.results.targets(picked.map(refOf), action);
    if (entries.length === 0) {
      void vscode.window.showInformationMessage('Nothing in the selection can be done that way.');
      return;
    }
    const cfg = this.currentConfig(session.cfg);
    if (!cfg) return;
    if (action === 'diff') {
      for (const e of entries.slice(0, MAX_DIFFS)) await this.deps.transfers.diffRel(cfg, e.rel);
      return;
    }
    if (!(await this.confirm(cfg, action, entries))) return;

    const rels = entries.map((e) => e.rel);
    // The user just agreed to replace server changes: the executor shouldn't ask again per file.
    const knowing = action === 'upload' ? entries.filter((e) => overwritesChanges(action, e.category)).map((e) => e.rel) : [];
    const release = this.deps.approver.approve(cfg, knowing);
    try {
      await this.deps.transfers.files(cfg, action, rels);
    } finally {
      release();
    }
    await this.recompare(cfg, rels);
  }

  /** Delete / overwrite questions, then the live guard for server changes. False = stop. */
  private async confirm(cfg: ResolvedConfig, action: Exclude<CompareAction, 'diff'>, entries: CompareEntry[]): Promise<boolean> {
    if (action === 'deleteRemote' || action === 'deleteLocal') {
      // Plain "Delete" here: on a live server the live guard asks next, naming LIVE.
      const button = 'Delete';
      const answer = await vscode.window.showWarningMessage(deleteQuestion(action, entries.length, profileLabel(cfg)), { modal: true }, button);
      if (answer !== button) return false;
    } else {
      const replacing = entries.filter((e) => overwritesChanges(action, e.category)).map((e) => e.rel);
      if (replacing.length) {
        const button = action === 'download' ? 'Download and replace' : 'Upload and replace';
        const answer = await vscode.window.showWarningMessage(overwriteQuestion(action, replacing), { modal: true }, button);
        if (answer !== button) return false;
      }
    }
    if (!changesServer(action)) return true;
    if (liveGuardMode(cfg, 'bulk') === 'off') {
      void vscode.window.showWarningMessage(`${profileLabel(cfg)} is LIVE and liveGuard.bulk is "off", so changes from Compare are blocked.`);
      return false;
    }
    return action === 'upload'
      ? this.deps.guard.allow(cfg, 'bulk', `${filesText(entries.length)} from Compare`)
      : this.deps.guard.allow(cfg, 'bulk', filesText(entries.length), 'delete');
  }

  /** Compares the acted-on files again and moves them to where they now belong. */
  private async recompare(cfg: ResolvedConfig, rels: string[]): Promise<void> {
    try {
      const plan = await this.deps.project.compareFiles(cfg, rels);
      const now = this.deps.view.session;
      // A new compare (maybe of another profile) may have replaced the list meanwhile.
      if (now && now.results.meta.profileKey === ConfigLoader.profileKey(cfg)) this.deps.view.show(now.cfg, now.results.withRecompared(rels, plan));
    } catch (err) {
      void vscode.window.showWarningMessage(`Couldn't check those files again (${errorText(err)}). Use Refresh in the Compare view.`);
    }
  }

  /** The loaded config for the compare's profile, or undefined (with a message) when it's gone. */
  private currentConfig(cfg: ResolvedConfig): ResolvedConfig | undefined {
    const key = ConfigLoader.profileKey(cfg);
    const now = this.deps.configs().find((c) => ConfigLoader.profileKey(c) === key);
    if (!now) void vscode.window.showWarningMessage(`${profileLabel(cfg)} is no longer in sftp.json (or isn't the active profile). Compare again.`);
    return now;
  }
}
