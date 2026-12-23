import * as vscode from 'vscode';
import type { LocalEntry, Plan, ResolvedConfig } from '../types';
import { scanLocal } from '../core/LocalScanner';
import { scanRemote, type ScannedRemoteEntry } from '../core/RemoteScanner';
import { Comparer } from '../core/Comparer';
import { Planner } from '../core/Planner';
import { sha256File } from '../core/hash';
import { relFromRemote, toLocal, toRemote } from '../core/paths';
import type { Logger } from '../types';
import type { ProfileRuntime, RuntimeRegistry } from './RuntimeRegistry';
import type { PlanPreview } from './PlanPreview';
import type { PlanRunner } from './PlanRunner';
import { errorText, hashCandidates, isNotFound, prefixKeys, scopedMatcher, scopePrefix } from './scanScope';

export type ProjectMode = 'downloadProject' | 'uploadProject' | 'compareProject' | 'syncRemoteToLocal' | 'syncLocalToRemote' | 'syncBoth';

interface ModeInfo {
  title: string;
  matcher: 'download' | 'upload' | 'base';
  /** Server folder missing = treat as empty (uploads) or stop with the message (downloads). */
  remoteMissingOk: boolean;
}

const MODES: Record<ProjectMode, ModeInfo> = {
  downloadProject: { title: 'Download project', matcher: 'download', remoteMissingOk: false },
  uploadProject: { title: 'Upload project', matcher: 'upload', remoteMissingOk: true },
  compareProject: { title: 'Compare project', matcher: 'base', remoteMissingOk: true },
  syncRemoteToLocal: { title: 'Sync server to local', matcher: 'download', remoteMissingOk: false },
  syncLocalToRemote: { title: 'Sync local to server', matcher: 'upload', remoteMissingOk: true },
  syncBoth: { title: 'Sync both ways', matcher: 'base', remoteMissingOk: true },
};

/**
 * Download / Upload / Compare Project and the three syncs, for the whole project or one folder:
 * scan both sides, compare against the records, plan, then preview / run.
 */
export class ProjectSync {
  constructor(
    private readonly registry: RuntimeRegistry,
    private readonly runner: PlanRunner,
    private readonly preview: PlanPreview,
    private readonly logger: Logger,
    private readonly afterRun: (cfg: ResolvedConfig) => void,
  ) {}

  /** subRel: '' for the whole project, or a folder rel path. */
  async run(cfg: ResolvedConfig, mode: ProjectMode, subRel = ''): Promise<void> {
    const info = MODES[mode];
    const prefix = scopePrefix(subRel);
    const title = prefix ? `${info.title}: ${prefix}` : info.title;
    let plan: Plan | undefined;
    try {
      const rt = await this.registry.get(cfg);
      plan = await this.buildPlan(rt, mode, prefix, title);
    } catch (err) {
      this.logger.error(`${title} failed`, err);
      void vscode.window.showErrorMessage(`${title} failed: ${errorText(err)}`);
      return;
    }
    if (!plan) return;
    plan = { ...plan, title };
    if (mode === 'compareProject') {
      this.preview.show(plan);
      return;
    }
    const rt = await this.registry.get(cfg);
    const source = mode.startsWith('sync') ? 'sync' : 'command';
    const outcome = await this.runner.run(cfg, plan, rt.queue, { source });
    if (outcome) this.afterRun(cfg);
  }

  private async buildPlan(rt: ProfileRuntime, mode: ProjectMode, prefix: string, title: string): Promise<Plan | undefined> {
    const info = MODES[mode];
    const cfg = rt.cfg;
    const rules = await rt.rules();
    const matcher = scopedMatcher(rules[info.matcher], prefix);
    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: false },
      async (progress) => {
        progress.report({ message: 'Scanning local files' });
        const local = prefixKeys(await this.scanLocalSafe(toLocal(cfg, prefix), matcher), prefix);
        const report = (n: number): void => progress.report({ message: `Scanning: ${local.size + n} files` });
        report(0);
        let remote: Map<string, ScannedRemoteEntry>;
        try {
          remote = prefixKeys(await scanRemote(rt.conn, toRemote(cfg, prefix), matcher, report), prefix);
        } catch (err) {
          if (!isNotFound(err) || !info.remoteMissingOk) throw err;
          remote = new Map();
        }
        progress.report({ message: 'Comparing' });
        const clockOffsetMs = remote.size ? await rt.clockOffset() : 0;
        const remoteHashes = await this.remoteHashes(rt, local, remote);
        const comparer = new Comparer({
          state: rt.state,
          profileKey: rt.key,
          clockOffsetMs,
          hashLocal: (rel) => sha256File(toLocal(cfg, rel)),
          remoteHashes,
        });
        const planner = new Planner(cfg, comparer);
        switch (mode) {
          case 'downloadProject':
          case 'compareProject':
            return planner.planDownloadProject(local, remote);
          case 'uploadProject':
            return planner.planUploadProject(local, remote);
          case 'syncRemoteToLocal':
            return planner.planSync('download', local, remote);
          case 'syncLocalToRemote':
            return planner.planSync('upload', local, remote);
          case 'syncBoth':
            return planner.planSync('both', local, remote);
        }
      },
    );
  }

  private async scanLocalSafe(root: string, matcher: Parameters<typeof scanLocal>[1]): Promise<Map<string, LocalEntry>> {
    try {
      return await scanLocal(root, matcher);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return new Map();
      throw err;
    }
  }

  /** Server sha256 for same-size files without a record, when remoteHash is 'auto'. */
  private async remoteHashes(
    rt: ProfileRuntime,
    local: Map<string, LocalEntry>,
    remote: Map<string, ScannedRemoteEntry>,
  ): Promise<Map<string, string> | undefined> {
    if (rt.cfg.remoteHash !== 'auto') return undefined;
    const rels = hashCandidates(local, remote, (rel) => !!rt.state.get(rt.key, rel));
    if (rels.length === 0) return undefined;
    try {
      const byPath = await rt.conn.run(async (rfs) => (rfs.hashFiles ? rfs.hashFiles(rels.map((r) => toRemote(rt.cfg, r))) : undefined));
      if (!byPath) return undefined;
      const out = new Map<string, string>();
      for (const [p, h] of byPath) {
        const rel = relFromRemote(rt.cfg, p);
        if (rel) out.set(rel, h);
      }
      return out;
    } catch (err) {
      this.logger.warn(`Server hashes not available, comparing by size and time (${errorText(err)}).`);
      return undefined;
    }
  }
}
