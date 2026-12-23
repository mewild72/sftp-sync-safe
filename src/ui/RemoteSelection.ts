import { posix } from 'node:path';
import type { ResolvedConfig } from '../types';
import { ConfigLoader } from '../config/ConfigLoader';
import { joinRemote } from '../core/paths';
import { isLink, isRemoteNode, nodeId, type RemoteNode } from './remoteNode';

export interface SelectionCounts {
  files: number;
  folders: number;
  links: number;
}

export interface SelectionGroup {
  cfg: ResolvedConfig;
  nodes: RemoteNode[];
}

/** A modal question: message line plus a detail paragraph. */
export interface Question {
  message: string;
  detail: string;
}

const LIST_MAX = 10;

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "a", "a and b", "a, b and c". */
function joinWords(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/**
 * What a Remote Explorer context-menu command acts on. With several rows selected the editor passes
 * (clicked row, all selected rows); a right-click on a row outside the selection acts on that row only.
 */
export class RemoteSelection {
  private constructor(readonly nodes: readonly RemoteNode[]) {}

  static of(clicked?: unknown, selected?: unknown): RemoteSelection {
    const list = Array.isArray(selected) ? selected.filter(isRemoteNode) : [];
    const one = isRemoteNode(clicked) ? clicked : undefined;
    const key = (n: RemoteNode) => nodeId(n.cfg, n.path);
    let nodes: RemoteNode[];
    if (one) nodes = list.some((n) => key(n) === key(one)) ? list : [one];
    else nodes = list;
    const seen = new Set<string>();
    return new RemoteSelection(nodes.filter((n) => !seen.has(key(n)) && !!seen.add(key(n))));
  }

  get size(): number {
    return this.nodes.length;
  }

  get first(): RemoteNode | undefined {
    return this.nodes[0];
  }

  filter(keep: (n: RemoteNode) => boolean): RemoteSelection {
    return new RemoteSelection(this.nodes.filter(keep));
  }

  /** Without the profile roots (they can't be deleted from the view). */
  withoutRoots(): RemoteSelection {
    return this.filter((n) => n.kind !== 'root');
  }

  /**
   * Drops rows inside another selected folder (or root) of the same profile: the folder already covers them.
   * A selected link to a folder covers its rows too, so deleting it never reaches into what it points to.
   */
  topLevel(): RemoteSelection {
    const covers = this.nodes.filter((n) => n.kind !== 'file');
    const inside = (n: RemoteNode, dir: RemoteNode) => {
      if (n === dir || ConfigLoader.profileKey(n.cfg) !== ConfigLoader.profileKey(dir.cfg)) return false;
      const d = joinRemote(dir.path);
      return joinRemote(n.path).startsWith(d === '/' ? '/' : `${d}/`);
    };
    return this.filter((n) => !covers.some((dir) => inside(n, dir)));
  }

  /** Rows grouped by profile, in selection order. */
  byProfile(): SelectionGroup[] {
    const groups = new Map<string, SelectionGroup>();
    for (const n of this.nodes) {
      const k = ConfigLoader.profileKey(n.cfg);
      const g = groups.get(k) ?? { cfg: n.cfg, nodes: [] };
      g.nodes.push(n);
      groups.set(k, g);
    }
    return [...groups.values()];
  }

  counts(): SelectionCounts {
    const c: SelectionCounts = { files: 0, folders: 0, links: 0 };
    for (const n of this.nodes) {
      if (isLink(n)) c.links++;
      else if (n.kind === 'file') c.files++;
      else c.folders++;
    }
    return c;
  }

  /** "3 files", "1 file and 2 folders", "2 files, 1 folder and 1 link". */
  describe(): string {
    const c = this.counts();
    const parts: string[] = [];
    if (c.files) parts.push(plural(c.files, 'file', 'files'));
    if (c.folders) parts.push(plural(c.folders, 'folder', 'folders'));
    if (c.links) parts.push(plural(c.links, 'link', 'links'));
    return parts.length ? joinWords(parts) : 'nothing';
  }

  /** "Download (3 files)". */
  label(verb: string): string {
    return `${verb} (${this.describe()})`;
  }

  /** The one modal question before deleting these rows on host. */
  deleteQuestion(host: string): Question {
    const c = this.counts();
    const notes: string[] = [];
    if (c.folders) notes.push(c.folders === 1 && this.size === 1 ? 'The folder is deleted with everything inside it.' : 'Folders are deleted with everything inside them.');
    if (c.links) notes.push(c.links === 1 && this.size === 1 ? 'Only the link is removed, not what it points to.' : 'Links are removed, not what they point to.');
    notes.push("This can't be undone.");
    const names = this.nodes.slice(0, LIST_MAX).map((n) => n.path);
    if (this.size > LIST_MAX) names.push(`...and ${this.size - LIST_MAX} more`);
    const what = this.size === 1 ? posix.basename(this.nodes[0].path) || this.nodes[0].path : this.describe();
    return { message: `Delete ${what} on ${host}?`, detail: `${names.join('\n')}\n\n${notes.join(' ')}` };
  }
}
