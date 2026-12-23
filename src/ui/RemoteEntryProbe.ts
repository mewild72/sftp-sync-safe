import { posix } from 'node:path';
import { RemoteError, type EntryType, type RemoteFs } from '../types';
import { joinRemote } from '../core/paths';
import { RemoteDirLister, type LinkTarget } from './RemoteDirLister';

/** One folder row for the sftp:// file system: what it shows as, and whether it is a link. */
export interface ResolvedRow {
  name: string;
  /** What it shows as: a link shows as what it points to ('file' when broken). */
  type: 'file' | 'dir';
  /** Set for symlinks. */
  link?: LinkTarget;
}

/**
 * Looks at server entries without following links (no vscode here, so it can be tested).
 * An SFTP or FTP stat follows a link, so a link to a folder looks like the folder itself; deleting
 * "that folder" would empty the real one. The parent folder's listing shows the link as a link.
 */
export class RemoteEntryProbe {
  /**
   * The entry's own type, links not followed. Undefined when it isn't there.
   * Falls back to stat only when the parent listing doesn't show the name (some FTP servers hide dot files).
   */
  static async ownType(rfs: RemoteFs, remotePath: string): Promise<EntryType | undefined> {
    const p = joinRemote(remotePath);
    if (p === '/') return 'dir';
    let rows;
    try {
      rows = await rfs.list(posix.dirname(p));
    } catch (err) {
      if (err instanceof RemoteError && err.code === 'NOT_FOUND') return undefined;
      throw err;
    }
    const own = rows.find((e) => e.name === posix.basename(p));
    if (own) return own.type;
    return (await rfs.stat(p))?.type;
  }

  /** A folder's rows with links resolved to what they point to (marked as links). */
  static async listResolved(rfs: RemoteFs, dir: string): Promise<ResolvedRow[]> {
    const rows = await rfs.list(dir);
    return Promise.all(
      rows.map(async (e): Promise<ResolvedRow> => {
        if (e.type !== 'symlink') return { name: e.name, type: e.type };
        const link = await RemoteDirLister.linkTarget(rfs, posix.join(dir, e.name));
        return { name: e.name, type: link === 'dir' ? 'dir' : 'file', link };
      }),
    );
  }
}
