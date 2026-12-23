import * as vscode from 'vscode';
import type { HistoryEntry, ResolvedConfig } from '../types';
import { GitCli } from '../git/GitCli';
import { DeployService, type PreparedDeploy } from '../git/DeployService';
import { planFromGitChanges } from '../git/gitPlan';
import type { Logger } from '../types';
import type { ConfigPicker } from './ConfigPicker';
import type { ProfileRuntime, RuntimeRegistry } from './RuntimeRegistry';
import type { PlanRunner } from './PlanRunner';
import { errorText, profileName } from './scanScope';

const COMMITTED_ONLY = 'Deploy committed files only';
const FETCH = 'Fetch and try again';

/** Git-aware commands: upload changed files, deploy a commit, roll back, what's live, drift check. */
export class GitCommands {
  constructor(
    private readonly picker: ConfigPicker,
    private readonly registry: RuntimeRegistry,
    private readonly runner: PlanRunner,
    private readonly gitPath: () => Promise<string>,
    private readonly logger: Logger,
    private readonly afterRun: (cfg: ResolvedConfig) => void,
    private readonly diffRel: (cfg: ResolvedConfig, rel: string) => Promise<void>,
  ) {}

  private async services(cfg: ResolvedConfig): Promise<{ rt: ProfileRuntime; git: GitCli; deploy: DeployService }> {
    const rt = await this.registry.get(cfg);
    const git = new GitCli(await this.gitPath(), cfg.localRoot);
    const rules = await rt.rules();
    const deploy = new DeployService({ cfg, git, conn: rt.conn, ignore: rules.upload, logger: this.logger });
    return { rt, git, deploy };
  }

  private fail(what: string, err: unknown): void {
    this.logger.error(`${what} failed`, err);
    void vscode.window.showErrorMessage(`${what} failed: ${errorText(err)}`);
  }

  /** Files git reports as changed in the working tree -> upload plan (preview when risky). */
  async uploadChangedFiles(): Promise<void> {
    const cfg = await this.picker.pick(undefined, 'Upload changed files to which server?');
    if (!cfg) return;
    try {
      const { rt, git, deploy } = await this.services(cfg);
      const changes = await git.workingChanges();
      const rules = await rt.rules();
      const plan = planFromGitChanges(cfg, changes, {
        title: 'Upload changed files',
        subtitle: 'Files git shows as changed (not committed yet)',
        allowDelete: false,
        ignore: rules.upload,
        repoRelPrefix: await deploy.repoRelPrefix(),
      });
      const outcome = await this.runner.run(cfg, plan, rt.queue, { source: 'command' });
      if (outcome) this.afterRun(cfg);
    } catch (err) {
      this.fail('Upload changed files', err);
    }
  }

  async deployCommit(): Promise<void> {
    const cfg = await this.picker.pick(undefined, 'Deploy to which server?');
    if (!cfg) return;
    const pick = await vscode.window.showQuickPick(
      [
        { label: 'HEAD', description: 'The commit you have checked out now', ref: 'HEAD' },
        { label: 'Another branch, tag or commit…', description: 'Type it next', ref: '' },
      ],
      { placeHolder: `Deploy which commit to ${profileName(cfg)}?` },
    );
    if (!pick) return;
    let ref = pick.ref;
    if (!ref) {
      ref = (await vscode.window.showInputBox({ prompt: 'Branch, tag or commit to deploy', placeHolder: 'master, v1.2.0, abc1234', ignoreFocusOut: true }))?.trim() ?? '';
      if (!ref) return;
    }
    await this.deploy(cfg, ref, false);
  }

  async rollback(): Promise<void> {
    const cfg = await this.picker.pick(undefined, 'Roll back which server?');
    if (!cfg) return;
    await this.deploy(cfg, '', true);
  }

  private async deploy(cfg: ResolvedConfig, ref: string, rollback: boolean): Promise<void> {
    const what = rollback ? 'Roll back' : 'Deploy';
    let services: Awaited<ReturnType<GitCommands['services']>> | undefined;
    try {
      services = await this.services(cfg);
      const { rt, git, deploy } = services;
      const prepared = await this.prepareChecked(git, deploy, ref, rollback, what);
      if (!prepared) return;
      const queue = rt.makeQueue(prepared.contentFor);
      const outcome = await this.runner.run(cfg, prepared.plan, queue, {
        source: 'deploy',
        alwaysPreview: true,
        commit: prepared.target.sha,
      });
      if (!outcome) return;
      this.afterRun(cfg);
      const failed = outcome.summary.failed;
      const entry: HistoryEntry = {
        time: new Date().toISOString(),
        profile: profileName(cfg),
        action: rollback ? 'rollback' : 'deploy',
        rel: '',
        result: failed.length ? 'failed' : 'ok',
        commit: prepared.target.sha,
        message: failed.length ? `${failed.length} file(s) failed; live marker not changed` : `${outcome.summary.ok} file(s)`,
      };
      if (failed.length === 0) {
        await deploy.writeMarker({
          commit: prepared.target.sha,
          branch: prepared.target.branch,
          by: await git.userName().catch(() => 'unknown'),
          at: new Date().toISOString(),
        });
        void vscode.window.showInformationMessage(`${what} done: ${prepared.target.sha.slice(0, 7)} is now live on ${profileName(cfg)}.`);
      } else {
        void vscode.window.showErrorMessage(`${what}: ${failed.length} file(s) failed, so the live marker was not changed. Fix and run it again.`);
      }
      await rt.history.append(entry);
    } catch (err) {
      this.fail(what, err);
    } finally {
      await services?.deploy.dispose().catch(() => undefined);
    }
  }

  /** prepare() plus the two ways out of a blocked deploy: committed files only, or fetch. */
  private async prepareChecked(git: GitCli, deploy: DeployService, ref: string, rollback: boolean, what: string): Promise<PreparedDeploy | undefined> {
    let committedOnly = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const prepared = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `${what}: checking git and the server` },
        () => deploy.prepare(ref, { committedOnly, rollback }),
      );
      if (prepared.problems.length === 0) return prepared;
      const buttons: string[] = [];
      if (!committedOnly && (await git.isDirty().catch(() => false))) buttons.push(COMMITTED_ONLY);
      if (prepared.live && !(await git.hasCommit(prepared.live.commit).catch(() => true))) buttons.push(FETCH);
      const choice = await vscode.window.showWarningMessage(
        `${what} can't go ahead yet:`,
        { modal: true, detail: prepared.problems.map((p) => `• ${p}`).join('\n') },
        ...buttons,
      );
      if (choice === COMMITTED_ONLY) committedOnly = true;
      else if (choice === FETCH) await git.fetch();
      else return undefined;
    }
    return undefined;
  }

  async whatsLive(): Promise<void> {
    const cfg = await this.picker.pick(undefined, "Show what's live on which server?");
    if (!cfg) return;
    try {
      const { deploy } = await this.services(cfg);
      const live = await deploy.whatsLive();
      if (!live) {
        void vscode.window.showInformationMessage(`No deploy marker on ${profileName(cfg)} yet: nothing has been deployed from git.`);
        return;
      }
      const m = live.marker;
      const lines = [
        `Commit ${m.commit.slice(0, 7)}${live.subject ? `: ${live.subject}` : ''}`,
        `Branch ${m.branch || '(none)'}, deployed by ${m.by} on ${new Date(m.at).toLocaleString()}`,
        live.behind === undefined ? '' : live.behind === 0 ? 'Up to date with HEAD.' : `${live.behind} commit(s) behind HEAD.`,
      ].filter(Boolean);
      void vscode.window.showInformationMessage(`Live on ${profileName(cfg)}`, { modal: true, detail: lines.join('\n') });
    } catch (err) {
      this.fail("What's live", err);
    }
  }

  async checkDrift(): Promise<void> {
    const cfg = await this.picker.pick(undefined, 'Check which server for changes made outside git?');
    if (!cfg) return;
    try {
      const { deploy } = await this.services(cfg);
      const r = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Checking the server against the live commit' },
        () => deploy.checkDrift(),
      );
      const by = r.method === 'hash' ? 'by content' : 'by size only';
      if (r.changed.length === 0 && r.missing.length === 0) {
        void vscode.window.showInformationMessage(`All ${r.checked} files on ${profileName(cfg)} match the live commit (${by}).`);
        return;
      }
      const items = [
        ...r.changed.map((rel) => ({ label: rel, description: 'changed on the server', rel, missing: false })),
        ...r.missing.map((rel) => ({ label: rel, description: 'missing on the server', rel, missing: true })),
      ];
      const picked = await vscode.window.showQuickPick(items, {
        title: `${r.changed.length} changed, ${r.missing.length} missing of ${r.checked} files (${by})`,
        placeHolder: 'Pick a changed file to compare it with your local copy',
      });
      if (picked && !picked.missing) await this.diffRel(cfg, picked.rel);
    } catch (err) {
      this.fail('Drift check', err);
    }
  }
}
