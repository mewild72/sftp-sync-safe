import type { Category, LocalEntry, Plan, PlanAction, RemoteEntry, ResolvedConfig, SyncOption } from '../types';
import type { Comparer } from './Comparer';
import { emptyCounts, finalizePlan } from './planUtils';

type Direction = 'download' | 'upload' | 'both';

/** How a run treats syncOption: projects ignore it except for listing deletes unchecked. */
interface Mode {
  direction: Direction;
  sync: boolean;
  opt: SyncOption;
}

/** How many files are compared (and maybe hashed) at once. */
const COMPARE_PARALLEL = 8;

const TITLES: Record<string, string> = {
  'project:download': 'Download project',
  'project:upload': 'Upload project',
  'sync:download': 'Sync server to local',
  'sync:upload': 'Sync local to server',
  'sync:both': 'Sync both ways',
};

/**
 * Turns two scans into a Plan, per "Compare rules" and the plan-defaults table in docs/DESIGN.md.
 * Files only get transfer actions (the executor makes parent folders); empty folders get mkdir*,
 * folder deletes get delete* with a trailing '/'. Remote symlinks are left alone.
 */
export class Planner {
  constructor(
    private readonly cfg: ResolvedConfig,
    private readonly comparer: Comparer,
  ) {}

  planDownloadProject(local: Map<string, LocalEntry>, remote: Map<string, RemoteEntry>): Promise<Plan> {
    return this.build({ direction: 'download', sync: false, opt: {} }, local, remote);
  }

  planUploadProject(local: Map<string, LocalEntry>, remote: Map<string, RemoteEntry>): Promise<Plan> {
    return this.build({ direction: 'upload', sync: false, opt: {} }, local, remote);
  }

  planSync(direction: Direction, local: Map<string, LocalEntry>, remote: Map<string, RemoteEntry>): Promise<Plan> {
    return this.build({ direction, sync: true, opt: this.cfg.syncOption ?? {} }, local, remote);
  }

  private async build(mode: Mode, local: Map<string, LocalEntry>, remote: Map<string, RemoteEntry>): Promise<Plan> {
    const counts = emptyCounts();
    const fileActions: Array<PlanAction | undefined> = [];
    const dirActions: PlanAction[] = [];
    const files: Array<{ rel: string; l?: LocalEntry; r?: RemoteEntry }> = [];
    const localParents = parentsOf(local.keys());
    const remoteParents = parentsOf(remote.keys());

    for (const rel of [...new Set([...local.keys(), ...remote.keys()])].sort()) {
      const l = local.get(rel);
      const r = remote.get(rel);
      if (r?.type === 'symlink') continue;
      const lDir = l?.type === 'dir';
      const rDir = r?.type === 'dir';
      if (lDir && rDir) continue;
      if ((lDir && r) || (rDir && l)) {
        counts.changedInBoth++;
        dirActions.push({
          kind: mode.direction === 'upload' ? 'upload' : 'download',
          rel,
          category: 'changedInBoth',
          checked: false,
          reason: 'a file on one side, a folder on the other',
        });
        continue;
      }
      if (rDir) {
        const a = this.remoteOnlyDir(mode, rel, !remoteParents.has(rel));
        if (a) dirActions.push(a);
        continue;
      }
      if (lDir) {
        const a = this.localOnlyDir(mode, rel, !localParents.has(rel));
        if (a) dirActions.push(a);
        continue;
      }
      files.push({ rel, l, r });
    }

    await forEachLimit(files, COMPARE_PARALLEL, async (f, i) => {
      const cat = await this.comparer.classify(f.rel, f.l, f.r);
      counts[cat]++;
      fileActions[i] = this.fileAction(mode, cat, f.rel, f.l, f.r);
    });

    // Folder deletes deepest first, so each folder is already empty when its turn comes.
    const depth = (a: PlanAction) => a.rel.split('/').length;
    const deletes = dirActions.filter(isDelete).sort((a, b) => depth(b) - depth(a) || a.rel.localeCompare(b.rel));
    const actions = [
      ...fileActions.filter((a): a is PlanAction => !!a),
      ...dirActions.filter((a) => !isDelete(a)),
      ...deletes,
    ];
    const kind = mode.sync ? 'sync' : 'project';
    return finalizePlan(
      this.cfg,
      { title: TITLES[`${kind}:${mode.direction}`], direction: mode.direction, actions, counts },
      true,
    );
  }

  /** Delete actions exist only with syncOption.delete; ticked for sync runs, listed unticked for projects. */
  /**
   * Sync: deletes only with syncOption.delete, ticked. Project download/upload: files missing on the other side are
   * always listed as an unticked delete, so the user sees them and can choose; nothing is deleted unless ticked.
   * Both directions never delete (we can't tell which side removed the file).
   */
  private deleteWanted(mode: Mode): { wanted: boolean; checked: boolean } {
    if (mode.direction === 'both') return { wanted: false, checked: false };
    if (!mode.sync) return { wanted: true, checked: false };
    const wanted = !!this.cfg.syncOption?.delete;
    return { wanted, checked: wanted };
  }

  private remoteOnlyDir(mode: Mode, rel: string, empty: boolean): PlanAction | undefined {
    if (mode.direction === 'upload') {
      const del = this.deleteWanted(mode);
      if (!del.wanted) return undefined;
      return { kind: 'deleteRemote', rel: rel + '/', category: 'newOnServer', checked: del.checked, reason: 'folder not here' };
    }
    if (!empty || (mode.sync && mode.opt.skipCreate)) return undefined;
    return { kind: 'mkdirLocal', rel: rel + '/', category: 'newOnServer', checked: true, reason: 'empty folder on server' };
  }

  private localOnlyDir(mode: Mode, rel: string, empty: boolean): PlanAction | undefined {
    if (mode.direction === 'download') {
      const del = this.deleteWanted(mode);
      if (!del.wanted) return undefined;
      return { kind: 'deleteLocal', rel: rel + '/', category: 'onlyLocal', checked: del.checked, reason: 'folder not on server' };
    }
    if (!empty || (mode.sync && mode.opt.skipCreate)) return undefined;
    return { kind: 'mkdirRemote', rel: rel + '/', category: 'onlyLocal', checked: true, reason: 'empty folder here' };
  }

  private fileAction(mode: Mode, cat: Category, rel: string, l?: LocalEntry, r?: RemoteEntry): PlanAction | undefined {
    const down = (checked: boolean, reason: string): PlanAction => ({ kind: 'download', rel, category: cat, checked, size: r?.size, reason });
    const up = (checked: boolean, reason: string): PlanAction => ({ kind: 'upload', rel, category: cat, checked, size: l?.size, reason });
    const { opt, sync } = mode;

    if (cat === 'same') return undefined;
    if (cat === 'newOnServer') {
      if (mode.direction === 'upload') {
        const del = this.deleteWanted(mode);
        return del.wanted
          ? { kind: 'deleteRemote', rel, category: cat, checked: del.checked, size: r?.size, reason: 'not here' }
          : undefined;
      }
      return sync && opt.skipCreate ? undefined : down(true, 'new on server');
    }
    if (cat === 'onlyLocal') {
      if (mode.direction === 'download') {
        const del = this.deleteWanted(mode);
        return del.wanted
          ? { kind: 'deleteLocal', rel, category: cat, checked: del.checked, size: l?.size, reason: 'not on server' }
          : undefined;
      }
      return sync && opt.skipCreate ? undefined : up(true, 'new here');
    }

    // On both sides from here on.
    if (sync && opt.ignoreExisting) return undefined;
    const serverNewer = this.comparer.remoteMtimeLocal(r!) > l!.mtime;
    let action: PlanAction;
    if (mode.direction === 'download') {
      action =
        cat === 'changedOnServer'
          ? down(true, 'changed on server')
          : cat === 'changedInBoth'
            ? down(false, 'changed on both sides')
            : down(false, 'changed here; downloading would undo it');
      if (sync && opt.update && !serverNewer) return undefined;
    } else if (mode.direction === 'upload') {
      action =
        cat === 'changedLocally'
          ? up(true, 'changed here')
          : cat === 'changedInBoth'
            ? up(false, 'changed on both sides')
            : up(false, 'changed on server; uploading would overwrite it');
      if (sync && opt.update && !(l!.mtime > this.comparer.remoteMtimeLocal(r!))) return undefined;
    } else {
      // Both ways: the side that changed wins; for conflicts the newer side is offered, unticked.
      if (cat === 'changedOnServer') action = down(true, 'changed on server');
      else if (cat === 'changedLocally') action = up(true, 'changed here');
      else action = serverNewer ? down(false, 'changed on both sides; server copy is newer') : up(false, 'changed on both sides; local copy is newer');
    }
    return action;
  }
}

function isDelete(a: PlanAction): boolean {
  return a.kind === 'deleteLocal' || a.kind === 'deleteRemote';
}

/** Every folder that has something under it in the scan. */
function parentsOf(rels: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const rel of rels) {
    let i = rel.lastIndexOf('/');
    while (i > 0) {
      const p = rel.slice(0, i);
      if (out.has(p)) break;
      out.add(p);
      i = p.lastIndexOf('/');
    }
  }
  return out;
}

async function forEachLimit<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
