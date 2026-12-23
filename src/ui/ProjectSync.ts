import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import type { LocalEntry, Plan, ResolvedConfig } from '../types';
import { scanLocal } from '../core/LocalScanner';
import { scanRemote, type ScannedRemoteEntry } from '../core/RemoteScanner';
import { Comparer } from '../core/Comparer';
import { Planner } from '../core/Planner';
import { sha256File } from '../core/hash';
import { relFromRemote, toLocal, toRemote } from '../core/paths';
import type { Logger } from '../types';
import type { ProfileRuntime, RuntimeRegistry } from './RuntimeRegistry';
import type { PlanRunner, PlanRunOutcome } from './PlanRunner';
import { errorText, hashCandidates, isNotFound, prefixKeys, profileLabel, scopedMatcher, scopePrefix } from './scanScope';

export type ProjectMode = 'downloadProject' | 'uploadProject' | 'compareProject' | 'syncRemoteToLocal' | 'syncLocalToRemote' | 'syncBoth';
/** Modes that run; Compare goes to the Compare view instead (comparePlan / compareFiles). */
export type RunMode = Exclude<ProjectMode, 'compareProject'>;

interface ModeInfo {
  title: string;
  matcher: 'download' | 'upload' | 'base';
  /** Server folder missing = treat as empty (uploads) or stop with the message (downloads). */
  remoteMissingOk: boolean;
}

/** For Upload to All Profiles: name the profile in titles, report nothing, throw errors to the caller. */
export interface ProjectRunOptions {
  quiet?: boolean;
  liveApproved?: boolean;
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
 * scan both sides, compare against the records, plan, then preview / run. Compare plans are handed
 * back (comparePlan / compareFiles) for the Compare view.
 */
export class ProjectSync {
  constructor(
    private readonly registry: RuntimeRegistry,
    private readonly runner: PlanRunner,
    private readonly logger: Logger,
    private readonly afterRun: (cfg: ResolvedConfig) => void,
  ) {}

  /** subRel: '' for the whole project, or a folder rel path. Undefined = nothing ran. */
  async run(cfg: ResolvedConfig, mode: RunMode, subRel = '', opts: ProjectRunOptions = {}): Promise<PlanRunOutcome | undefined> {
    const info = MODES[mode];
    const prefix = scopePrefix(subRel);
    const base = prefix ? `${info.title}: ${prefix}` : info.title;
    const title = opts.quiet ? `${base} → ${profileLabel(cfg)}` : base;
    let plan: Plan | undefined;
    try {
      const rt = await this.registry.get(cfg);
      plan = await this.buildPlan(rt, mode, prefix, title);
    } catch (err) {
      this.logger.error(`${title} failed`, err);
      if (opts.quiet) throw err;
      void vscode.window.showErrorMessage(`${title} failed: ${errorText(err)}`);
      return undefined;
    }
    if (!plan) return undefined;
    plan = { ...plan, title };
    const rt = await this.registry.get(cfg);
    const source = mode.startsWith('sync') ? 'sync' : 'command';
    const outcome = await this.runner.run(cfg, plan, rt.queue, { source, quiet: opts.quiet, liveApproved: opts.liveApproved });
    if (outcome) this.afterRun(cfg);
    return outcome;
  }

  /** Compare plan (download direction, never run) for the whole project or one folder. Throws on errors. */
  async comparePlan(cfg: ResolvedConfig, subRel = ''): Promise<Plan> {
    const prefix = scopePrefix(subRel);
    const title = prefix ? `Compare: ${prefix}` : 'Compare project';
    return this.buildPlan(await this.registry.get(cfg), 'compareProject', prefix, title);
  }

  /**
   * Compare plan for single files: looks each one up on both sides instead of scanning folders.
   * Ignored files are left out. Throws on errors.
   */
  async compareFiles(cfg: ResolvedConfig, rels: string[]): Promise<Plan> {
    const rt = await this.registry.get(cfg);
    const base = (await rt.rules()).base;
    const wanted = rels.filter((rel) => rel && !base.ignores(rel, false));
    const local = new Map<string, LocalEntry>();
    const remote = new Map<string, ScannedRemoteEntry>();
    await Promise.all(
      wanted.map(async (rel) => {
        const [l, r] = await Promise.all([
          fs.stat(toLocal(cfg, rel)).catch(() => undefined),
          rt.conn.run((rfs) => rfs.stat(toRemote(cfg, rel))),
        ]);
        if (l?.isFile()) local.set(rel, { rel, type: 'file', size: l.size, mtime: l.mtimeMs });
        if (r) remote.set(rel, { rel, name: rel.slice(rel.lastIndexOf('/') + 1), ...r });
      }),
    );
    return { ...(await this.planFrom(rt, 'compareProject', local, remote)), title: 'Compare files' };
  }

  private async buildPlan(rt: ProfileRuntime, mode: ProjectMode, prefix: string, title: string): Promise<Plan> {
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
        return this.planFrom(rt, mode, local, remote);
      },
    );
  }

  /** Compares two scans against the records and plans them for the mode. */
  private async planFrom(
    rt: ProfileRuntime,
    mode: ProjectMode,
    local: Map<string, LocalEntry>,
    remote: Map<string, ScannedRemoteEntry>,
  ): Promise<Plan> {
    const cfg = rt.cfg;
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
