import * as path from 'node:path';
import { RemoteError, type Logger, type RemoteFs, type ResolvedConfig } from '../types';

const posix = path.posix;

/**
 * Remote file and folder modes: filePerm / dirPerm from sftp.json, and keeping a file's mode when an
 * atomic upload replaces it. A refused chmod never fails the transfer; it is warned about once per profile.
 */
export class RemotePermissions {
  private warned = false;

  constructor(private readonly cfg: ResolvedConfig, private readonly logger: Logger) {}

  /** Sets mode on path when a mode is given and the protocol can. Never throws. */
  async apply(fs: RemoteFs, target: string, mode: number | undefined): Promise<void> {
    if (mode === undefined || !fs.chmod) return;
    try {
      await fs.chmod(target, mode);
    } catch (err) {
      if (this.warned) return;
      this.warned = true;
      const why = err instanceof RemoteError ? err.message : `${err instanceof Error ? err.message : String(err)} on ${target}`;
      this.logger.warn(
        `Could not set permissions ${mode.toString(8).padStart(3, '0')} (${why}). ` +
          `"${this.cfg.profile ?? this.cfg.name}" keeps transferring, but file modes on the server may not be what you set.`,
      );
    }
  }

  /**
   * Mode of an existing file, read before an atomic upload replaces it, so the new copy can keep it.
   * Undefined when the protocol can't report modes cheaply, or the file is not there. Never throws.
   */
  async modeOf(fs: RemoteFs, target: string): Promise<number | undefined> {
    if (!fs.reportsMode || !fs.chmod) return undefined;
    try {
      return (await fs.stat(target))?.mode;
    } catch {
      return undefined;
    }
  }

  /** mkdir (with parents); with dirPerm set, the folders it created get that mode, top folder first. */
  async makeDir(fs: RemoteFs, dir: string): Promise<void> {
    const mode = this.cfg.dirPerm;
    if (mode === undefined || !fs.chmod) {
      await fs.mkdir(dir);
      return;
    }
    const missing: string[] = [];
    for (let d = posix.normalize(dir).replace(/(.)\/+$/, '$1'); d !== '/' && d !== '.'; d = posix.dirname(d)) {
      if (await fs.stat(d).catch(() => undefined)) break;
      missing.unshift(d);
    }
    await fs.mkdir(dir);
    for (const d of missing) await this.apply(fs, d, mode);
  }
}
