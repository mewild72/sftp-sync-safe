import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  RemoteError,
  type ActionKind,
  type ConflictResolver,
  type Connection,
  type FileRecord,
  type HistoryLog,
  type JobSource,
  type Logger,
  type RecentWrites,
  type RemoteFs,
  type RemoteStat,
  type ResolvedConfig,
  type StateStore,
} from '../types';
import { normalizeRel, toLocal, toRemote } from './paths';
import { sha256File } from './hash';
import { isServerBusy } from '../remote/errors';
import { RemotePermissions } from './RemotePermissions';

/** 'busy': the server refused for load; the queue retries it once with fewer files at once. */
export type JobResult = 'ok' | 'skipped' | 'failed' | 'busy';

export interface ExecutorJob {
  kind: ActionKind;
  rel: string;
  source: JobSource;
  /** Upload only: the server has no file at this path (from a fresh scan). */
  remoteMissing?: boolean;
}

export interface ExecutorOptions {
  /** Upload even when the file looks unchanged since the last transfer. */
  force?: boolean;
  /** Git commit written to history (deploys). */
  commit?: string;
  /** First try: report a busy-server refusal as 'busy' (no history line) so the queue can retry it. */
  retryIfBusy?: boolean;
}

export interface ExecutorDeps {
  cfg: ResolvedConfig;
  profileKey: string;
  conn: Connection;
  state: StateStore;
  history: HistoryLog;
  recent: RecentWrites;
  conflicts: ConflictResolver;
  logger: Logger;
  /** Local file to upload instead of the working copy (committed-only deploys). */
  contentFor?: (rel: string) => Promise<string | undefined>;
}

/** Outcome of one job before it is logged; message is plain words. */
interface Outcome {
  result: Exclude<JobResult, 'busy'>;
  message?: string;
}

/** Error carrying the plain message to show; `where` is the path named in it. */
class JobError extends Error {
  constructor(public readonly reason: string, public readonly where: string) {
    super(reason);
  }
}

const VERB: Record<ActionKind, string> = {
  upload: 'Upload',
  download: 'Download',
  deleteRemote: 'Delete on server',
  deleteLocal: 'Local delete',
  mkdirRemote: 'Create folder on server',
  mkdirLocal: 'Create local folder',
};

function tempName(base: string): string {
  return `.${base}.sftp-tmp-${randomBytes(4).toString('hex')}`;
}

function isDirRel(rel: string): boolean {
  return rel.endsWith('/');
}

function stripSlash(p: string): string {
  return p.length > 1 ? p.replace(/[\\/]+$/, '') : p;
}

function codeOf(err: unknown): string | undefined {
  if (err instanceof RemoteError) return err.code;
  const c = (err as { code?: unknown } | undefined)?.code;
  return typeof c === 'string' ? c : undefined;
}

function isMissing(err: unknown): boolean {
  const c = codeOf(err);
  return c === 'NOT_FOUND' || c === 'ENOENT';
}

/** Short plain reason for an error ("permission denied"). */
export function plainReason(err: unknown): string {
  switch (codeOf(err)) {
    case 'PERMISSION':
    case 'EACCES':
    case 'EPERM':
      return 'permission denied';
    case 'NOT_FOUND':
    case 'ENOENT':
      return 'not found';
    case 'TIMEOUT':
    case 'ETIMEDOUT':
      return 'timed out';
    case 'AUTH_FAILED':
      return 'login failed';
    case 'CONNECT_FAILED':
      return 'could not connect';
    case 'ENOSPC':
      return 'disk full';
    case 'EBUSY':
      return 'file is in use';
    default:
      return err instanceof Error && err.message ? err.message : String(err);
  }
}

/**
 * Runs one transfer job for one relative path: upload, download, delete or mkdir, on either side.
 * Never throws for a single-file failure (returns 'failed'), except RemoteError CANCELLED.
 */
export class Executor {
  private readonly cfg: ResolvedConfig;
  private readonly perms: RemotePermissions;
  private atomicBroken = false;

  constructor(private readonly deps: ExecutorDeps) {
    this.cfg = deps.cfg;
    this.perms = new RemotePermissions(deps.cfg, deps.logger);
  }

  async run(job: ExecutorJob, opts: ExecutorOptions = {}): Promise<JobResult> {
    const rel = normalizeRel(job.rel) + (isDirRel(job.rel) && job.rel !== '/' ? '/' : '');
    let outcome: Outcome;
    try {
      outcome = await this.dispatch(job.kind, rel, opts, job.remoteMissing === true);
    } catch (err) {
      if (codeOf(err) === 'CANCELLED') throw err;
      if (opts.retryIfBusy && isServerBusy(err)) {
        this.deps.logger.info(`Server busy on ${rel}; will retry with fewer files at once.`);
        return 'busy';
      }
      const where = err instanceof JobError ? err.where : this.defaultWhere(job.kind, rel);
      const reason = err instanceof JobError ? err.reason : plainReason(err);
      outcome = { result: 'failed', message: `${VERB[job.kind]} failed: ${reason} on ${where}` };
      this.deps.logger.error(outcome.message!);
    }
    await this.record(job.kind, rel, outcome, opts);
    return outcome.result;
  }

  private dispatch(kind: ActionKind, rel: string, opts: ExecutorOptions, remoteMissing: boolean): Promise<Outcome> {
    switch (kind) {
      case 'upload':
        return this.upload(rel, opts, remoteMissing);
      case 'download':
        return this.download(rel);
      case 'deleteRemote':
        return this.deleteRemote(rel);
      case 'deleteLocal':
        return this.deleteLocal(rel);
      case 'mkdirRemote':
        return this.mkdirRemote(rel);
      case 'mkdirLocal':
        return this.mkdirLocal(rel);
    }
  }

  private defaultWhere(kind: ActionKind, rel: string): string {
    const local = kind === 'deleteLocal' || kind === 'mkdirLocal';
    return stripSlash(local ? toLocal(this.cfg, rel) : toRemote(this.cfg, rel));
  }

  private async record(kind: ActionKind, rel: string, o: Outcome, opts: ExecutorOptions): Promise<void> {
    try {
      await this.deps.history.append({
        time: new Date().toISOString(),
        profile: this.cfg.profile ?? this.cfg.name,
        action: kind,
        rel,
        result: o.result,
        ...(o.message ? { message: o.message } : {}),
        ...(opts.commit ? { commit: opts.commit } : {}),
      });
    } catch (err) {
      this.deps.logger.warn(`Could not write upload history: ${plainReason(err)}`);
    }
  }

  // ------------------------------------------------------------ upload

  private async upload(rel: string, opts: ExecutorOptions, remoteMissing: boolean): Promise<Outcome> {
    const remote = toRemote(this.cfg, rel);
    const localFile = (await this.deps.contentFor?.(rel)) ?? toLocal(this.cfg, rel);
    const lst = await fsp.stat(localFile).catch((e) => {
      throw new JobError(plainReason(e), localFile);
    });
    if (!lst.isFile()) throw new JobError('not a file', localFile);

    const rec = this.deps.state.get(this.deps.profileKey, rel);
    let isNew = remoteMissing;
    let oldMode: number | undefined;
    if (rec) {
      const rs = await this.deps.conn.run((fs) => fs.stat(remote));
      if (!rs) isNew = true;
      oldMode = rs?.mode;
      const serverSame = !!rs && rs.size === rec.remoteSize && rs.mtime === rec.remoteMtime;
      if (serverSame && !opts.force && (await sha256File(localFile)) === rec.localHash) {
        return { result: 'skipped', message: 'unchanged since last upload' };
      }
      if (rs && !serverSame && this.cfg.checkBeforeOverwrite) {
        const answer = await this.deps.conflicts.resolveOverwrite(this.cfg, rel, { localFile });
        if (answer === 'skip') return { result: 'skipped', message: 'server copy changed since last transfer; not overwritten' };
      }
    }

    const rs = await this.deps.conn.run(async (fs) => {
      await this.putFile(fs, localFile, remote, isNew, oldMode);
      return fs.stat(remote);
    });
    await this.saveRecord(rel, rs, localFile);
    return { result: 'ok' };
  }

  /**
   * Atomic (temp + rename) or direct upload, creating the parent folder when missing.
   * A new file goes straight on: there is no old version a visitor could see half-replaced,
   * and it saves the rename round trip.
   * The file gets filePerm when set. Otherwise a replaced file keeps its old mode (oldMode, or read
   * alongside the temp upload when the protocol reports modes), so temp + rename never changes it.
   */
  private async putFile(fs: RemoteFs, localFile: string, remote: string, isNew: boolean, oldMode?: number): Promise<void> {
    const filePerm = this.cfg.filePerm;
    if (!this.cfg.atomicUpload || this.atomicBroken || isNew) {
      await this.withParent(fs, remote, () => fs.upload(localFile, remote));
      await this.perms.apply(fs, remote, filePerm);
      return;
    }
    const dir = path.posix.dirname(remote);
    const tmp = path.posix.join(dir, tempName(path.posix.basename(remote)));
    const before = filePerm !== undefined || oldMode !== undefined ? Promise.resolve(oldMode) : this.perms.modeOf(fs, remote);
    await this.withParent(fs, tmp, () => fs.upload(localFile, tmp));
    // Set on the temp file, so the file is never visible with the wrong mode.
    await this.perms.apply(fs, tmp, filePerm ?? (await before));
    try {
      await fs.rename(tmp, remote);
    } catch (err) {
      await fs.remove(tmp).catch(() => undefined);
      const code = codeOf(err);
      if (code === 'NOT_FOUND' || code === 'PERMISSION' || code === 'CANCELLED') throw err;
      this.atomicBroken = true;
      this.deps.logger.warn(
        `The server would not rename uploaded files (${plainReason(err)}), so "${this.cfg.profile ?? this.cfg.name}" ` +
          'now uploads straight onto each file. A dropped connection can leave a half-written file.',
      );
      await fs.upload(localFile, remote);
      await this.perms.apply(fs, remote, filePerm);
    }
  }

  private async withParent(fs: RemoteFs, target: string, op: () => Promise<void>): Promise<void> {
    try {
      await op();
    } catch (err) {
      if (!isMissing(err)) throw err;
      await this.perms.makeDir(fs, path.posix.dirname(target));
      await op();
    }
  }

  // ------------------------------------------------------------ download

  private async download(rel: string): Promise<Outcome> {
    const remote = toRemote(this.cfg, rel);
    const target = toLocal(this.cfg, rel);
    const dir = path.dirname(target);
    await fsp.mkdir(dir, { recursive: true }).catch((e) => {
      throw new JobError(plainReason(e), dir);
    });
    const tmp = path.join(dir, tempName(path.basename(target)));
    try {
      const rs = await this.deps.conn.run(async (fs) => {
        await fs.download(remote, tmp);
        return fs.stat(remote);
      });
      this.deps.recent.mark(target);
      await fsp.rename(tmp, target).catch((e) => {
        throw new JobError(plainReason(e), target);
      });
      await this.saveRecord(rel, rs, target);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
    return { result: 'ok' };
  }

  // ------------------------------------------------------------ deletes + mkdir

  private async deleteRemote(rel: string): Promise<Outcome> {
    const remote = stripSlash(toRemote(this.cfg, rel));
    if (remote === stripSlash(toRemote(this.cfg, ''))) throw new JobError('refusing to delete the remote root', remote);
    // A folder is only removed when empty: it may still hold files the ignore rules hid from the plan.
    const notEmpty = await this.deps.conn.run(async (fs) => {
      try {
        if (isDirRel(rel)) {
          if ((await fs.list(remote)).length > 0) return true;
          await fs.removeDir(remote);
        } else {
          await fs.remove(remote);
        }
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
      return false;
    });
    if (notEmpty) return { result: 'skipped', message: `Folder kept on the server, it still has files: ${remote}` };
    this.forget(rel);
    return { result: 'ok' };
  }

  private async deleteLocal(rel: string): Promise<Outcome> {
    const target = toLocal(this.cfg, rel);
    if (normalizeRel(rel) === '') throw new JobError('refusing to delete the local root', target);
    this.deps.recent.mark(target);
    if (isDirRel(rel)) {
      // Only an empty folder: it may still hold ignored files.
      try {
        await fsp.rmdir(target);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOTEMPTY' || code === 'EEXIST') {
          return { result: 'skipped', message: `Folder kept, it still has files: ${target}` };
        }
        if (code !== 'ENOENT') throw new JobError(plainReason(e), target);
      }
    } else {
      await fsp.rm(target, { force: true }).catch((e) => {
        throw new JobError(plainReason(e), target);
      });
    }
    this.forget(rel);
    return { result: 'ok' };
  }

  private async mkdirRemote(rel: string): Promise<Outcome> {
    const remote = stripSlash(toRemote(this.cfg, rel));
    await this.deps.conn.run((fs) => this.perms.makeDir(fs, remote));
    return { result: 'ok' };
  }

  private async mkdirLocal(rel: string): Promise<Outcome> {
    const target = toLocal(this.cfg, rel);
    this.deps.recent.mark(target);
    await fsp.mkdir(target, { recursive: true }).catch((e) => {
      throw new JobError(plainReason(e), target);
    });
    return { result: 'ok' };
  }

  // ------------------------------------------------------------ state

  private async saveRecord(rel: string, rs: RemoteStat | undefined, localFile: string): Promise<void> {
    if (!rs) {
      this.deps.logger.warn(`Could not read the server copy of ${rel} after the transfer; it will be compared again next time.`);
      this.forget(rel);
      return;
    }
    const ls = await fsp.stat(localFile);
    const rec: FileRecord = {
      remoteSize: rs.size,
      remoteMtime: rs.mtime,
      localSize: ls.size,
      localMtime: ls.mtimeMs,
      localHash: await sha256File(localFile),
      at: Date.now(),
    };
    this.deps.state.set(this.deps.profileKey, rel, rec);
  }

  private forget(rel: string): void {
    this.deps.state.delete(this.deps.profileKey, rel);
    if (isDirRel(rel)) this.deps.state.delete(this.deps.profileKey, normalizeRel(rel));
  }
}
