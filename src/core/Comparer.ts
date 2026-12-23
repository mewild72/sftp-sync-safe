import type { Category, FileRecord, LocalEntry, RemoteEntry, StateStore } from '../types';

export interface ComparerDeps {
  state: StateStore;
  profileKey: string;
  /** serverNow - localNow, ms. */
  clockOffsetMs: number;
  /** sha256 of the local file at rel. Only called when the answer depends on it. */
  hashLocal(rel: string): Promise<string>;
  /** sha256 per rel path on the server, when the server could tell us. */
  remoteHashes?: Map<string, string>;
}

/** Local mtimes may carry sub-millisecond parts depending on who stored them; treat < 1 ms as equal. */
function sameTime(a: number, b: number): boolean {
  return Math.abs(a - b) < 1;
}

/**
 * Puts one rel path into a Category, per "Compare rules" in docs/DESIGN.md.
 * Hashes the local file lazily: only when sizes match and the mtime alone can't decide.
 */
export class Comparer {
  constructor(private readonly deps: ComparerDeps) {}

  get clockOffsetMs(): number {
    return this.deps.clockOffsetMs;
  }

  /** Remote mtime moved onto the local clock. */
  remoteMtimeLocal(remote: Pick<RemoteEntry, 'mtime'>): number {
    return remote.mtime - this.deps.clockOffsetMs;
  }

  async classify(rel: string, local?: LocalEntry, remote?: RemoteEntry): Promise<Category> {
    if (!local && !remote) return 'same';
    if (!local) return 'newOnServer';
    if (!remote) return 'onlyLocal';
    if (local.type === 'dir' || remote.type !== 'file') {
      // Two folders match; a file facing a folder or a link is a conflict for the user to sort out.
      return local.type === 'dir' && remote.type === 'dir' ? 'same' : 'changedInBoth';
    }
    const rec = this.deps.state.get(this.deps.profileKey, rel);
    return rec ? this.withRecord(rel, local, remote, rec) : this.withoutRecord(rel, local, remote);
  }

  private async withRecord(rel: string, local: LocalEntry, remote: RemoteEntry, rec: FileRecord): Promise<Category> {
    let serverChanged = remote.size !== rec.remoteSize || !sameTime(remote.mtime, rec.remoteMtime);
    // Server touched the file but its content is still what we transferred: not a change.
    const remoteHash = this.deps.remoteHashes?.get(rel);
    if (serverChanged && remote.size === rec.remoteSize && remoteHash !== undefined && remoteHash === rec.localHash) {
      serverChanged = false;
    }
    let localChanged = local.size !== rec.localSize;
    if (!localChanged && !sameTime(local.mtime, rec.localMtime)) {
      localChanged = (await this.deps.hashLocal(rel)) !== rec.localHash;
    }
    if (serverChanged && localChanged) return 'changedInBoth';
    if (serverChanged) return 'changedOnServer';
    if (localChanged) return 'changedLocally';
    return 'same';
  }

  private async withoutRecord(rel: string, local: LocalEntry, remote: RemoteEntry): Promise<Category> {
    if (local.size === remote.size) {
      const remoteHash = this.deps.remoteHashes?.get(rel);
      if (remoteHash === undefined) return 'same'; // no way to tell them apart
      if ((await this.deps.hashLocal(rel)) === remoteHash) return 'same';
    }
    // They differ and we have no record: only call it a server change when the server copy is newer.
    return this.remoteMtimeLocal(remote) > local.mtime ? 'changedOnServer' : 'changedInBoth';
  }
}
