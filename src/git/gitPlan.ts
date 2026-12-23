import type { GitChange, IgnoreMatcher, Plan, PlanAction, ResolvedConfig } from '../types';
import { emptyCounts, finalizePlan } from '../core/planUtils';

export interface GitPlanOptions {
  title: string;
  subtitle?: string;
  allowDelete: boolean;
  ignore: IgnoreMatcher;
  /** localRoot relative to repo root, POSIX, '' or 'sub/'. */
  repoRelPrefix: string;
}

/** Repo path -> rel path under localRoot, or undefined when outside it or ignored. */
function toRel(repoPath: string, prefix: string, ignore: IgnoreMatcher): string | undefined {
  if (prefix && !repoPath.startsWith(prefix)) return undefined;
  const rel = repoPath.slice(prefix.length);
  if (!rel || ignore.ignores(rel, false)) return undefined;
  return rel;
}

/**
 * Turns git changes into an upload plan: A/M upload, D delete (ticked only when deletes are on),
 * R upload the new path and delete the old one. Deploy plans always need the preview.
 */
export function planFromGitChanges(cfg: ResolvedConfig, changes: GitChange[], opts: GitPlanOptions): Plan {
  const prefix = normalizePrefix(opts.repoRelPrefix);
  const actions: PlanAction[] = [];
  const seen = new Set<string>();
  const add = (a: PlanAction): void => {
    const key = `${a.kind}:${a.rel}`;
    if (seen.has(key)) return;
    seen.add(key);
    actions.push(a);
  };
  const addDelete = (rel: string, reason: string): void =>
    add({
      kind: 'deleteRemote',
      rel,
      category: 'newOnServer',
      checked: opts.allowDelete,
      reason: opts.allowDelete ? reason : `${reason}; deletes are off`,
    });

  for (const c of changes) {
    const rel = toRel(c.path, prefix, opts.ignore);
    if (c.status === 'D') {
      if (rel) addDelete(rel, 'deleted in git');
      continue;
    }
    if (c.status === 'R') {
      const oldRel = c.oldPath ? toRel(c.oldPath, prefix, opts.ignore) : undefined;
      if (rel) add({ kind: 'upload', rel, category: 'changedLocally', checked: true, reason: `renamed from ${oldRel ?? c.oldPath}` });
      if (oldRel) addDelete(oldRel, rel ? `renamed to ${rel}` : 'deleted in git');
      continue;
    }
    if (rel) add({ kind: 'upload', rel, category: 'changedLocally', checked: true, reason: c.status === 'A' ? 'added in git' : 'changed in git' });
  }

  // A path both deleted and uploaded (e.g. renamed onto) keeps only the upload.
  const uploads = new Set(actions.filter((a) => a.kind === 'upload').map((a) => a.rel));
  const finalActions = actions.filter((a) => a.kind !== 'deleteRemote' || !uploads.has(a.rel));

  const counts = emptyCounts();
  for (const a of finalActions) counts[a.category]++;
  const plan = finalizePlan(
    cfg,
    { title: opts.title, subtitle: opts.subtitle, direction: 'upload', actions: finalActions, counts },
    true,
  );
  return { ...plan, needsConfirm: true };
}

function normalizePrefix(p: string): string {
  const s = p.replace(/\\/g, '/').replace(/^\.?\/+/, '');
  if (!s || s === '.') return '';
  return s.endsWith('/') ? s : s + '/';
}
