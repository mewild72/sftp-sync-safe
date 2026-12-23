import { posix } from 'node:path';
import type { ResolvedConfig } from '../types';
import { joinRemote, relFromLocal, relFromRemote, toRemote } from '../core/paths';

/** Where a server path sits in the Remote Explorer tree, whose top row per profile is its remotePath. */
export class RemoteTreePaths {
  /** The tree parent's server path; undefined for the profile's top row, or a path outside remotePath. */
  static parentOf(cfg: Pick<ResolvedConfig, 'remotePath'>, remotePath: string): string | undefined {
    const p = joinRemote(remotePath);
    if (p === joinRemote(cfg.remotePath) || relFromRemote(cfg, p) === undefined) return undefined;
    return posix.dirname(p);
  }

  /** Folders from the top row down to (not including) remotePath; empty for the top row itself. */
  static ancestors(cfg: Pick<ResolvedConfig, 'remotePath'>, remotePath: string): string[] {
    const out: string[] = [];
    for (let p = RemoteTreePaths.parentOf(cfg, remotePath); p !== undefined; p = RemoteTreePaths.parentOf(cfg, p)) out.unshift(p);
    return out;
  }

  /** Server path of a local file or folder; undefined when it is outside the profile's local folder. */
  static remoteFor(cfg: Pick<ResolvedConfig, 'remotePath' | 'localRoot'>, localAbs: string): string | undefined {
    const rel = relFromLocal(cfg, localAbs);
    return rel === undefined ? undefined : toRemote(cfg, rel);
  }
}
