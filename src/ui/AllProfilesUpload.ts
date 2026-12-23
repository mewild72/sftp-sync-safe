import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import type { ConfigError, Logger, ResolvedConfig } from '../types';
import type { LiveGuard } from '../core/LiveGuard';
import { relFromLocal } from '../core/paths';
import { ProfileFanOut, type FanOutTarget, type ProfileRunCounts } from '../core/ProfileFanOut';
import type { ConfigPicker } from './ConfigPicker';
import type { RuntimeRegistry } from './RuntimeRegistry';
import type { ProjectSync } from './ProjectSync';
import type { TransferCommands } from './TransferCommands';
import { configErrorText, errorText, profileLabel } from './scanScope';

const SHOW_OUTPUT = 'Show output';

/** What this needs from ConfigSource. */
export interface ProfileSource {
  profilesOf(configPath: string, configIndex: number): string[];
  resolveProfile(configPath: string, configIndex: number, profile: string | undefined): { config?: ResolvedConfig; errors: ConfigError[] };
}

interface Item {
  abs: string;
  isDir: boolean;
}

interface Group {
  base: ResolvedConfig;
  items: Item[];
}

/**
 * "SFTP: Upload to All Profiles": the chosen files / folders (or the project) go to every profile of
 * their sftp.json entry, one profile after another. Each profile uses its own remotePath and ignore
 * rules and the normal upload path (folders: scan, plan, preview when risky). LIVE profiles get the
 * live-site question first; "no" skips just that profile. One combined result at the end.
 */
export class AllProfilesUpload {
  constructor(
    private readonly picker: ConfigPicker,
    private readonly profiles: ProfileSource,
    private readonly registry: RuntimeRegistry,
    private readonly project: ProjectSync,
    private readonly transfers: TransferCommands,
    private readonly guard: LiveGuard,
    private readonly logger: Logger,
    private readonly afterRun: (cfg: ResolvedConfig) => void,
  ) {}

  async run(uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
    const targets = this.transfers.targetsOf('upload', uri, uris);
    if (targets.length === 0) return;
    for (const group of await this.group(targets)) await this.runGroup(group);
  }

  /** Targets grouped by their sftp.json entry (all profiles of one entry share localRoot). */
  private async group(targets: vscode.Uri[]): Promise<Group[]> {
    const groups = new Map<string, Group>();
    for (const t of targets) {
      const cfg = await this.picker.pick(t);
      if (!cfg) continue;
      const rel = relFromLocal(cfg, t.fsPath);
      if (rel === undefined) continue;
      const isDir = rel === '' || (await fs.stat(t.fsPath).then((s) => s.isDirectory()).catch(() => false));
      const key = `${cfg.configPath}#${cfg.configIndex}`;
      const g = groups.get(key) ?? { base: cfg, items: [] };
      g.items.push({ abs: t.fsPath, isDir });
      groups.set(key, g);
    }
    return [...groups.values()];
  }

  private async runGroup(group: Group): Promise<void> {
    const { base, items } = group;
    const what = items.length === 1 ? (relFromLocal(base, items[0].abs) || 'the project') : `${items.length} items`;
    const targets = this.profileTargets(base);
    const go = 'Upload to all';
    const answer = await vscode.window.showWarningMessage(ProfileFanOut.question(what, targets.map((t) => t.label)), { modal: true }, go);
    if (answer !== go) return;
    const fanOut = new ProfileFanOut<ResolvedConfig>({
      approve: (cfg) => this.guard.allow(cfg, 'bulk', what),
      upload: (cfg) => this.uploadTo(cfg, items),
      errorText,
    });
    const outcomes = await fanOut.run(targets);
    const lines = ProfileFanOut.lines(outcomes);
    for (const l of lines) this.logger.info(`Upload to all profiles (${what}): ${l}`);
    const text = `Upload of ${what} to all profiles: ${lines.join(' · ')}`;
    if (ProfileFanOut.anyFailed(outcomes)) {
      const choice = await vscode.window.showErrorMessage(text, SHOW_OUTPUT);
      if (choice === SHOW_OUTPUT) await vscode.commands.executeCommand('sftpSafe.showOutput');
    } else {
      void vscode.window.showInformationMessage(text);
    }
  }

  /** Every profile of the entry; an entry without profiles is just itself. */
  private profileTargets(base: ResolvedConfig): Array<FanOutTarget<ResolvedConfig>> {
    const names = this.profiles.profilesOf(base.configPath, base.configIndex);
    if (names.length === 0) return [{ label: profileLabel(base), cfg: base }];
    return names.map((name) => {
      const r = this.profiles.resolveProfile(base.configPath, base.configIndex, name);
      const label = `${base.name} (${name})`;
      if (r.config) return { label, cfg: r.config };
      return { label, error: r.errors[0] ? configErrorText(r.errors[0]) : 'its settings could not be read' };
    });
  }

  /** One profile: folders through Upload Project (scan + plan + preview rules), files through the queue. */
  private async uploadTo(cfg: ResolvedConfig, items: Item[]): Promise<ProfileRunCounts> {
    const rt = await this.registry.get(cfg);
    const rules = await rt.rules();
    const counts: ProfileRunCounts = { ok: 0, skipped: 0, failed: [] };
    const add = (s: ProfileRunCounts): void => {
      counts.ok += s.ok;
      counts.skipped += s.skipped;
      counts.failed.push(...s.failed);
    };
    const files: string[] = [];
    for (const item of items) {
      const rel = relFromLocal(cfg, item.abs);
      if (rel === undefined) continue;
      if (item.isDir) {
        const outcome = await this.project.run(cfg, 'uploadProject', rel, { quiet: true, liveApproved: true });
        if (outcome) add(outcome.summary);
      } else if (rules.upload.ignores(rel, false)) {
        // This profile's ignore rules leave the file out.
        counts.skipped++;
      } else {
        files.push(rel);
      }
    }
    if (files.length) add(await rt.queue.add(files.map((rel) => ({ kind: 'upload', rel, source: 'command' }))));
    this.afterRun(cfg);
    return counts;
  }
}
