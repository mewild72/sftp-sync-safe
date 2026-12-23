import type { ConflictResolver, Connection, Logger, RemoteStat, ResolvedConfig } from '../types';
import { RemotePermissions } from './RemotePermissions';

export interface OutsideRootSavesDeps {
  cfg: ResolvedConfig;
  conn: Connection;
  conflicts: ConflictResolver;
  logger: Logger;
  /** Sets filePerm after a save; the profile's shared one, so a refused chmod is warned about once. */
  perms?: RemotePermissions;
}

/**
 * Remote-editor saves of server files outside the profile's remotePath. Those have no FileRecord, so this keeps
 * the server size and time seen when the editor read the file (this session only) and asks before a save would
 * replace a server copy that changed since.
 */
export class OutsideRootSaves {
  private readonly seen = new Map<string, { size: number; mtime: number }>();
  private readonly perms: RemotePermissions;

  constructor(private readonly deps: OutsideRootSavesDeps) {
    this.perms = deps.perms ?? new RemotePermissions(deps.cfg, deps.logger);
  }

  /** Call after the editor read remotePath. */
  async recordRead(remotePath: string): Promise<void> {
    this.remember(remotePath, await this.deps.conn.run((rfs) => rfs.stat(remotePath)));
  }

  forget(remotePath: string): void {
    this.seen.delete(remotePath);
  }

  /** Uploads localFile to remotePath, asking first when the server copy changed since it was read. */
  async save(localFile: string, remotePath: string): Promise<'ok' | 'skipped'> {
    const { cfg, conn, conflicts, logger } = this.deps;
    const before = this.seen.get(remotePath);
    if (cfg.checkBeforeOverwrite && before) {
      const now = await conn.run((rfs) => rfs.stat(remotePath));
      if (now && (now.size !== before.size || now.mtime !== before.mtime)) {
        const answer = await conflicts.resolveOverwrite(cfg, remotePath, { localFile, remotePath });
        if (answer === 'skip') {
          logger.info(`Not saved: ${remotePath} changed on the server and you chose not to overwrite it.`);
          return 'skipped';
        }
      }
    }
    const after = await conn.run(async (rfs) => {
      await rfs.upload(localFile, remotePath);
      await this.perms.apply(rfs, remotePath, cfg.filePerm);
      return rfs.stat(remotePath);
    });
    this.remember(remotePath, after);
    logger.info(`Saved ${remotePath} (outside remotePath).`);
    return 'ok';
  }

  private remember(remotePath: string, st: RemoteStat | undefined): void {
    if (st) this.seen.set(remotePath, { size: st.size, mtime: st.mtime });
    else this.seen.delete(remotePath);
  }
}
