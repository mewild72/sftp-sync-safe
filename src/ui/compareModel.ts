import type { Category, Plan } from '../types';
import { normalizeRel } from '../core/paths';
import { GROUP_LABELS, GROUP_ORDER, sameLine } from './planView';

/**
 * The Compare view's model, with no editor code: which files are listed under which group, what can be
 * done with each, labels, and how the list changes after an action. The tree view only draws this.
 */

export type ListedCategory = Exclude<Category, 'same'>;

/** What a row (or a whole group) in the Compare view offers. */
export type CompareAction = 'download' | 'upload' | 'diff' | 'deleteRemote' | 'deleteLocal';

export interface CompareEntry {
  rel: string;
  category: ListedCategory;
  size?: number;
  /** Short reason from the planner ("changed on server", "a file on one side, a folder on the other"). */
  reason?: string;
}

/** What was compared: folders ('' = whole project, 'sub/') and single files. */
export interface CompareScope {
  folders: string[];
  files: string[];
}

export interface CompareMeta {
  profileKey: string;
  profileLabel: string;
  scope: CompareScope;
  /** When the compare ran (ms since epoch). */
  at: number;
}

export interface CompareGroup {
  category: ListedCategory;
  label: string;
  entries: CompareEntry[];
}

/** A row or header the user clicked or selected, as the view hands it back. */
export type CompareRef = { kind: 'group'; category: ListedCategory } | { kind: 'file'; rel: string } | { kind: 'same' };

interface ActionSet {
  /** Icons on the row. */
  inline: CompareAction[];
  /** Only in the right-click menu. */
  menu: CompareAction[];
}

const FILE_ACTIONS: Record<ListedCategory, ActionSet> = {
  newOnServer: { inline: ['download', 'deleteRemote'], menu: [] },
  changedOnServer: { inline: ['diff', 'download'], menu: [] },
  // A conflict: look first; either direction replaces someone's change, so those stay in the menu.
  changedInBoth: { inline: ['diff'], menu: ['download', 'upload'] },
  changedLocally: { inline: ['diff', 'upload'], menu: [] },
  onlyLocal: { inline: ['upload', 'deleteLocal'], menu: [] },
};

/** Whole-group actions on the group header. Conflicts are left to one file at a time. */
const GROUP_ACTIONS: Record<ListedCategory, CompareAction[]> = {
  newOnServer: ['download', 'deleteRemote'],
  changedOnServer: ['download'],
  changedInBoth: [],
  changedLocally: ['upload'],
  onlyLocal: ['upload', 'deleteLocal'],
};

export function fileActions(category: ListedCategory): ActionSet {
  return FILE_ACTIONS[category];
}

export function groupActions(category: ListedCategory): CompareAction[] {
  return GROUP_ACTIONS[category];
}

export function fileAllows(category: ListedCategory, action: CompareAction): boolean {
  const a = FILE_ACTIONS[category];
  return a.inline.includes(action) || a.menu.includes(action);
}

/**
 * contextValue for a row: 'sftpSafe.cmpFile|i:diff|m:download|'. package.json menus match
 * /[|]i:download[|]/ for the row icon and /[|][im]:download[|]/ for the right-click menu.
 */
export function fileContextValue(category: ListedCategory): string {
  const a = FILE_ACTIONS[category];
  return ['sftpSafe.cmpFile', ...a.inline.map((x) => `i:${x}`), ...a.menu.map((x) => `m:${x}`)].join('|') + '|';
}

export function groupContextValue(category: ListedCategory): string {
  return ['sftpSafe.cmpGroup', ...GROUP_ACTIONS[category].map((x) => `i:${x}`)].join('|') + '|';
}

/** What clicking a row opens: a diff when the file is on both sides, else the one copy there is. */
export function openKind(category: ListedCategory): 'diff' | 'server' | 'local' {
  if (category === 'newOnServer') return 'server';
  if (category === 'onlyLocal') return 'local';
  return 'diff';
}

/** True when the action replaces a change made on the other side (asks first). */
export function overwritesChanges(action: CompareAction, category: ListedCategory): boolean {
  if (action === 'download') return category === 'changedLocally' || category === 'changedInBoth';
  if (action === 'upload') return category === 'changedOnServer' || category === 'changedInBoth';
  return false;
}

/** True when the action changes the server (the live guard applies). */
export function changesServer(action: CompareAction): boolean {
  return action === 'upload' || action === 'deleteRemote';
}

export function filesText(n: number): string {
  return n === 1 ? '1 file' : `${n} files`;
}

/** "just now", "1 min ago", "5 min ago", "1 hour ago", "3 hours ago", "2 days ago". */
export function timeAgo(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return 'just now';
  const m = Math.max(1, Math.round(s / 60));
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return h === 1 ? '1 hour ago' : `${h} hours ago`;
  const d = Math.round(h / 24);
  return d === 1 ? '1 day ago' : `${d} days ago`;
}

/** The modal question before a delete, naming the count and the side. */
export function deleteQuestion(action: 'deleteRemote' | 'deleteLocal', count: number, profileLabel: string): string {
  return action === 'deleteRemote'
    ? `Delete ${filesText(count)} on the server ${profileLabel}? This can't be undone.`
    : `Delete ${filesText(count)} on this computer? This can't be undone.`;
}

/** The modal question before replacing the other side's changes. */
export function overwriteQuestion(action: 'download' | 'upload', rels: string[]): string {
  const names = rels.length <= 3 ? rels.join(', ') : `${rels.slice(0, 3).join(', ')} and ${rels.length - 3} more`;
  return action === 'download'
    ? `Download ${filesText(rels.length)} over your local changes? (${names})`
    : `Upload ${filesText(rels.length)} over changes made on the server? (${names})`;
}

/** "whole project", "folder css/", "index.php", "3 files", "2 folders and 1 file". */
export function scopeLabel(scope: CompareScope): string {
  const { folders, files } = scope;
  if (folders.length === 1 && files.length === 0) return folders[0] === '' ? 'whole project' : `folder ${folders[0]}`;
  if (folders.length === 0 && files.length === 1) return files[0];
  const parts: string[] = [];
  if (folders.length) parts.push(folders.length === 1 ? '1 folder' : `${folders.length} folders`);
  if (files.length) parts.push(filesText(files.length));
  return parts.join(' and ') || 'nothing';
}

/**
 * Cleans a scope: folders as 'sub/' ('' = whole project), no folder inside another chosen folder,
 * no file inside a chosen folder, no duplicates.
 */
export function normalizeScope(scope: CompareScope): CompareScope {
  const asFolder = (r: string): string => {
    const n = normalizeRel(r).replace(/\/+$/, '');
    return n === '' ? '' : `${n}/`;
  };
  const folders = [...new Set(scope.folders.map(asFolder))].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const kept: string[] = [];
  for (const f of folders) if (!kept.some((k) => f.startsWith(k))) kept.push(f);
  const files = [...new Set(scope.files.map((r) => normalizeRel(r)))].filter((r) => r !== '' && !kept.some((k) => r.startsWith(k)));
  return { folders: kept, files: files.sort() };
}

/** Rows the planner lists for files (folder-only actions, with a trailing '/', are left out). */
function entriesOf(plan: Plan): CompareEntry[] {
  return plan.actions
    .filter((a) => !a.rel.endsWith('/'))
    .map((a) => ({
      rel: a.rel,
      // 'same' with an action is rare; list it with local changes, as the preview does.
      category: a.category === 'same' ? 'changedLocally' : a.category,
      size: a.size,
      reason: a.reason,
    }));
}

/** One compare's results. Immutable: every change returns a new object. */
export class CompareResults {
  private constructor(
    readonly meta: CompareMeta,
    private readonly byRel: ReadonlyMap<string, CompareEntry>,
    readonly sameCount: number,
  ) {}

  /** From the compare plans of each folder / file set in the scope (Planner categories, download direction). */
  static fromPlans(meta: CompareMeta, plans: Plan[]): CompareResults {
    const byRel = new Map<string, CompareEntry>();
    let same = 0;
    for (const p of plans) {
      same += p.counts?.same ?? 0;
      for (const e of entriesOf(p)) byRel.set(e.rel, e);
    }
    return new CompareResults(meta, byRel, same);
  }

  get total(): number {
    return this.byRel.size;
  }

  entry(rel: string): CompareEntry | undefined {
    return this.byRel.get(rel);
  }

  /** Non-empty groups in the fixed order, files sorted by path. */
  groups(): CompareGroup[] {
    const out: CompareGroup[] = [];
    for (const category of GROUP_ORDER as ListedCategory[]) {
      const entries = [...this.byRel.values()].filter((e) => e.category === category).sort((a, b) => a.rel.localeCompare(b.rel));
      if (entries.length) out.push({ category, label: GROUP_LABELS[category], entries });
    }
    return out;
  }

  /** "My site (test) · 2 min ago" */
  description(now: number): string {
    return `${this.meta.profileLabel} · ${timeAgo(this.meta.at, now)}`;
  }

  /** "12 files the same", or '' when none. */
  sameText(): string {
    return sameLine(this.sameCount);
  }

  /** Files the action applies to, from the clicked / selected rows and headers (no duplicates). */
  targets(refs: CompareRef[], action: CompareAction): CompareEntry[] {
    const out = new Map<string, CompareEntry>();
    for (const ref of refs) {
      if (ref.kind === 'group') {
        if (!GROUP_ACTIONS[ref.category].includes(action)) continue;
        for (const e of this.byRel.values()) if (e.category === ref.category) out.set(e.rel, e);
      } else if (ref.kind === 'file') {
        const e = this.byRel.get(ref.rel);
        if (e && fileAllows(e.category, action)) out.set(e.rel, e);
      }
    }
    return [...out.values()].sort((a, b) => a.rel.localeCompare(b.rel));
  }

  /**
   * After an action: the files in rels were compared again (plan from just those files). They leave their
   * old group and go where the new compare puts them; files now the same are counted; files gone from
   * both sides drop out.
   */
  withRecompared(rels: string[], plan: Plan): CompareResults {
    const byRel = new Map(this.byRel);
    let same = this.sameCount;
    for (const rel of rels) byRel.delete(rel);
    same += plan.counts?.same ?? 0;
    for (const e of entriesOf(plan)) byRel.set(e.rel, e);
    return new CompareResults(this.meta, byRel, same);
  }
}
