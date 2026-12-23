import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Connection, ResolvedConfig } from '../types';
import { toRemote } from '../core/paths';

/** Downloads a server copy to a temp file (for diffs and the remote editor). */
export class RemoteCopyFetcher {
  private readonly base = path.join(os.tmpdir(), 'sftp-sync-safe', randomBytes(6).toString('hex'));

  constructor(private readonly connFor: (cfg: ResolvedConfig) => Connection) {}

  /** A new empty temp path ending in the file's own name (so editors pick the right language). */
  async tempPath(name: string): Promise<string> {
    const dir = path.join(this.base, randomBytes(6).toString('hex'));
    await fs.mkdir(dir, { recursive: true });
    return path.join(dir, path.posix.basename(name) || 'file');
  }

  /** Server copy of rel (under remotePath) or of an absolute remote path. */
  async fetch(cfg: ResolvedConfig, relOrRemote: string, isAbsoluteRemote = false): Promise<string> {
    const remote = isAbsoluteRemote ? relOrRemote : toRemote(cfg, relOrRemote);
    const tmp = await this.tempPath(remote);
    await this.connFor(cfg).run((rfs) => rfs.download(remote, tmp));
    return tmp;
  }

  async remove(tmp: string): Promise<void> {
    await fs.rm(path.dirname(tmp), { recursive: true, force: true }).catch(() => undefined);
  }

  async dispose(): Promise<void> {
    await fs.rm(this.base, { recursive: true, force: true }).catch(() => undefined);
  }
}
