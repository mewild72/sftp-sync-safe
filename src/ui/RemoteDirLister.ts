import { posix } from 'node:path';
import { RemoteError, type Connection, type IgnoreMatcher, type RemoteEntry, type RemoteFs, type ResolvedConfig } from '../types';
import { IgnoreRules } from '../core/ignore';
import { relFromRemote } from '../core/paths';

/** What a symlink points to: a file, a folder, or nothing (broken). */
export type LinkTarget = 'file' | 'dir' | 'broken';

/** One row of a Remote Explorer folder. */
export interface ListedEntry {
  entry: RemoteEntry;
  /** Absolute server path. */
  path: string;
  /** Shown as a folder: a folder, or a link to one. */
  isDir: boolean;
  /** Set for symlinks: 'ok' when the target exists, 'broken' when it doesn't. */
  link?: 'ok' | 'broken';
}

/**
 * Lists one server folder for the Remote Explorer (no vscode here, so it can be tested):
 * hides remoteExplorer.filesExclude matches, resolves symlinks to what they point at, and sorts
 * folders first, then by name.
 */
export class RemoteDirLister {
  private readonly excludes = new WeakMap<ResolvedConfig, IgnoreMatcher>();

  constructor(private readonly connFor: (cfg: ResolvedConfig) => Connection) {}

  /** Configs in Remote Explorer order: remoteExplorer.order, lower first; equal ones keep their order. */
  static orderConfigs(configs: ResolvedConfig[]): ResolvedConfig[] {
    return configs
      .map((cfg, i) => ({ cfg, i }))
      .sort((a, b) => a.cfg.remoteExplorer.order - b.cfg.remoteExplorer.order || a.i - b.i)
      .map((x) => x.cfg);
  }

  async list(cfg: ResolvedConfig, dir: string): Promise<ListedEntry[]> {
    const conn = this.connFor(cfg);
    const entries = await conn.run((rfs) => rfs.list(dir));
    const exclude = this.excludeFor(cfg);
    const rows = await Promise.all(
      entries.map(async (entry): Promise<ListedEntry | undefined> => {
        const path = posix.join(dir, entry.name);
        const target = entry.type === 'symlink' ? await conn.run((rfs) => RemoteDirLister.linkTarget(rfs, path)) : entry.type;
        const isDir = target === 'dir';
        const rel = relFromRemote(cfg, path);
        if (rel && exclude.ignores(rel, isDir)) return undefined;
        return entry.type === 'symlink' ? { entry, path, isDir, link: target === 'broken' ? 'broken' : 'ok' } : { entry, path, isDir };
      }),
    );
    return rows
      .filter((r): r is ListedEntry => r !== undefined)
      .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.entry.name.localeCompare(b.entry.name));
  }

  /**
   * Follows a link with stat (SFTP stat follows links). Missing target = broken. When the server can only say
   * "link" (FTP), a folder listing that works means a folder; anything else is taken as a file.
   */
  static async linkTarget(rfs: RemoteFs, path: string): Promise<LinkTarget> {
    let type: RemoteEntry['type'];
    try {
      const st = await rfs.stat(path);
      if (!st) return 'broken';
      type = st.type;
    } catch (err) {
      if (err instanceof RemoteError && err.code === 'NOT_FOUND') return 'broken';
      if (err instanceof RemoteError && (err.code === 'CONNECT_FAILED' || err.code === 'TIMEOUT' || err.code === 'CANCELLED')) throw err;
      return 'file';
    }
    if (type !== 'symlink') return type;
    try {
      await rfs.list(path);
      return 'dir';
    } catch {
      return 'file';
    }
  }

  private excludeFor(cfg: ResolvedConfig): IgnoreMatcher {
    let m = this.excludes.get(cfg);
    if (!m) {
      m = IgnoreRules.matcher(cfg.remoteExplorer.filesExclude);
      this.excludes.set(cfg, m);
    }
    return m;
  }
}
