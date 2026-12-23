import * as fs from 'node:fs/promises';
import type { Connection, ConflictResolver, HistoryLog, Logger, QueueProgress, RecentWrites, ResolvedConfig, StateStore } from '../types';
import { ConfigLoader } from '../config/ConfigLoader';
import { Executor, type JobResult } from '../core/Executor';
import { TransferQueue } from '../core/TransferQueue';
import { ConcurrencyTuner } from '../core/ConcurrencyTuner';
import { OutsideRootSaves } from '../core/OutsideRootSaves';
import { RemotePermissions } from '../core/RemotePermissions';
import { IgnoreRules } from '../core/ignore';
import { measureClockOffset } from '../core/clock';
import { sha256File } from '../core/hash';
import { joinRemote, relFromRemote } from '../core/paths';
import type { LocalStores } from './LocalStores';
import { profileIdOf } from './remoteUri';
import { RemoteEntryProbe } from './RemoteEntryProbe';

export type Rules = Awaited<ReturnType<typeof IgnoreRules.create>>;

/** What the registry needs from the ConnectionManager. */
export interface ConnectionSource {
  get(cfg: ResolvedConfig): Connection;
  disposeAll(): Promise<void>;
}

interface RuntimeDeps {
  recent: RecentWrites;
  conflicts: ConflictResolver;
  logger: Logger;
  track: (rt: ProfileRuntime, queue: TransferQueue) => void;
}

/**
 * Everything one profile needs at run time: connection, executor, the one transfer queue,
 * ignore rules and the measured server clock offset.
 */
export class ProfileRuntime {
  readonly key: string;
  readonly id: string;
  readonly queue: TransferQueue;
  readonly executor: Executor;
  /** Records for remote-editor saves live under their own key so they never confuse project syncs. */
  readonly editorKey: string;
  /** Remote-editor saves outside remotePath, with their own overwrite check. */
  readonly outsideSaves: OutsideRootSaves;
  /** filePerm / dirPerm for files and folders made outside the executor (Remote Explorer, sftp:// editor). */
  readonly perms: RemotePermissions;
  private readonly editorExecutor: Executor;
  private readonly editorContent = new Map<string, string>();
  /** Files at once for this profile; adjusts to the server, for this session only. Shared by its queues. */
  private tuner?: ConcurrencyTuner;
  private rulesP?: Promise<Rules>;
  private offsetP?: Promise<number>;

  constructor(
    readonly cfg: ResolvedConfig,
    readonly conn: Connection,
    readonly state: StateStore,
    readonly history: HistoryLog,
    private readonly deps: RuntimeDeps,
  ) {
    this.key = ConfigLoader.profileKey(cfg);
    this.id = profileIdOf(this.key);
    this.editorKey = `${this.key}#editor`;
    this.perms = new RemotePermissions(cfg, deps.logger);
    this.executor = this.makeExecutor();
    this.queue = this.makeQueue();
    this.editorExecutor = this.makeExecutor(async (rel) => this.editorContent.get(rel), this.editorKey);
    this.outsideSaves = new OutsideRootSaves({ cfg, conn, conflicts: deps.conflicts, logger: deps.logger, perms: this.perms });
  }

  private makeExecutor(contentFor?: (rel: string) => Promise<string | undefined>, profileKey = this.key): Executor {
    return new Executor({
      cfg: this.cfg,
      profileKey,
      conn: this.conn,
      state: this.state,
      history: this.history,
      recent: this.deps.recent,
      conflicts: this.deps.conflicts,
      logger: this.deps.logger,
      contentFor,
    });
  }

  /**
   * A separate queue whose uploads take content from contentFor (git deploys of committed files).
   * Progress still shows in the status bar. profileKey: where its records go (Upload Here uses editorKey, so
   * files picked from outside the project never stand for the project's own copy in later compares).
   */
  makeQueue(contentFor?: (rel: string) => Promise<string | undefined>, profileKey = this.key): TransferQueue {
    const exec = contentFor ? this.makeExecutor(contentFor, profileKey) : this.executor;
    this.tuner ??= new ConcurrencyTuner({
      max: this.cfg.concurrency,
      label: this.cfg.profile ? `${this.cfg.name} (${this.cfg.profile})` : this.cfg.name,
      logger: this.deps.logger,
    });
    const q = new TransferQueue(exec, this.cfg.concurrency, this.deps.logger, this.tuner);
    this.deps.track(this, q);
    return q;
  }

  rules(): Promise<Rules> {
    this.rulesP ??= IgnoreRules.create(this.cfg, this.deps.logger);
    return this.rulesP;
  }

  /** Server clock minus local clock, measured once (0 when it can't be measured). */
  clockOffset(): Promise<number> {
    this.offsetP ??= measureClockOffset(this.conn, this.cfg.remotePath).catch((err) => {
      this.deps.logger.warn(`Couldn't measure the server clock (${String(err)}); assuming no offset.`);
      return 0;
    });
    return this.offsetP;
  }

  /** Remembers what the editor read, so the next save can tell whether the server changed meanwhile. */
  async recordEditorRead(rel: string, remotePath: string, tmp: string): Promise<void> {
    const [remote, local, hash] = await Promise.all([
      this.conn.run((rfs) => rfs.stat(remotePath)),
      fs.stat(tmp),
      sha256File(tmp),
    ]);
    if (!remote) return;
    this.state.set(this.editorKey, rel, {
      remoteSize: remote.size,
      remoteMtime: remote.mtime,
      localSize: local.size,
      localMtime: local.mtimeMs,
      localHash: hash,
      at: Date.now(),
    });
  }

  /** True when tmp holds exactly what the editor last read or wrote. */
  async editorUnchanged(rel: string, tmp: string): Promise<boolean> {
    const rec = this.state.get(this.editorKey, rel);
    return !!rec && rec.localHash === (await sha256File(tmp));
  }

  /** Uploads editor content (tmp) to rel with the same overwrite checks as any upload. */
  async editorUpload(rel: string, tmp: string): Promise<JobResult> {
    this.editorContent.set(rel, tmp);
    try {
      return await this.editorExecutor.run({ kind: 'upload', rel, source: 'editor' });
    } finally {
      this.editorContent.delete(rel);
    }
  }

  /**
   * Deletes a server file (through the executor when under remotePath, so the record goes too)
   * or a whole folder (directly: the executor only removes empty folders).
   * A link is only ever unlinked: callers may have used a stat, which follows links, so a folder is
   * checked again in its parent listing. Never deletes remotePath itself or the server root.
   */
  async deleteRemote(remotePath: string, isDir: boolean): Promise<JobResult> {
    const target = joinRemote(remotePath);
    if (target === '/' || target === joinRemote(this.cfg.remotePath)) {
      throw new Error(`Won't delete ${target}: it is the top folder of "${this.cfg.profile ?? this.cfg.name}" (remotePath).`);
    }
    if (isDir && (await this.conn.run((rfs) => RemoteEntryProbe.ownType(rfs, target))) === 'symlink') {
      this.deps.logger.info(`${target} is a link: removing only the link, not the folder it points to.`);
      isDir = false;
    }
    remotePath = target;
    const rel = relFromRemote(this.cfg, remotePath);
    if (rel && !isDir) {
      const r = await this.executor.run({ kind: 'deleteRemote', rel, source: 'editor' });
      this.state.delete(this.editorKey, rel);
      return r;
    }
    await this.conn.run((rfs) => (isDir ? rfs.removeDir(remotePath) : rfs.remove(remotePath)));
    this.deps.logger.info(`Deleted ${remotePath}${isDir ? ' and everything in it' : ''}.`);
    return 'ok';
  }
}

export interface RegistryDeps {
  connections: ConnectionSource;
  stores: LocalStores;
  recent: RecentWrites;
  conflicts: ConflictResolver;
  logger: Logger;
  configs: () => ResolvedConfig[];
}

/** queueId tells apart a profile's main queue and its deploy queues. */
type ProgressListener = (rt: ProfileRuntime, p: QueueProgress, queueId: string, queue: TransferQueue) => void;

/** One ProfileRuntime per profile key, created lazily and cached; rebuilt when its config changes. */
export class RuntimeRegistry {
  private readonly cache = new Map<string, { json: string; rt: Promise<ProfileRuntime> }>();
  private readonly ready = new Map<string, ProfileRuntime>();
  private readonly progressListeners = new Set<ProgressListener>();
  private readonly idleListeners = new Set<(rt: ProfileRuntime) => void>();
  private readonly queues = new Map<TransferQueue, ProfileRuntime>();
  private readonly busy = new Set<TransferQueue>();
  private queueCount = 0;
  private paused = false;

  constructor(private readonly deps: RegistryDeps) {}

  get(cfg: ResolvedConfig): Promise<ProfileRuntime> {
    const key = ConfigLoader.profileKey(cfg);
    const json = JSON.stringify(cfg);
    const hit = this.cache.get(key);
    if (hit && hit.json === json) return hit.rt;
    const rt = this.create(cfg);
    rt.catch(() => this.cache.delete(key));
    this.cache.set(key, { json, rt });
    return rt;
  }

  private async create(cfg: ResolvedConfig): Promise<ProfileRuntime> {
    const state = await this.deps.stores.stateFor(cfg);
    const rt = new ProfileRuntime(cfg, this.deps.connections.get(cfg), state, this.deps.stores.historyFor(cfg), {
      recent: this.deps.recent,
      conflicts: this.deps.conflicts,
      logger: this.deps.logger,
      track: (r, q) => this.track(r, q),
    });
    this.ready.set(rt.key, rt);
    return rt;
  }

  /** The current config for a remote uri authority. */
  configById(id: string): ResolvedConfig | undefined {
    return this.deps.configs().find((c) => profileIdOf(ConfigLoader.profileKey(c)) === id);
  }

  /** Runtimes created so far (for the queue view and cancel). */
  get runtimes(): ProfileRuntime[] {
    return [...this.ready.values()];
  }

  /** Every queue with its runtime (main queues and deploy queues). */
  get allQueues(): Array<{ rt: ProfileRuntime; queue: TransferQueue }> {
    return [...this.queues].map(([queue, rt]) => ({ queue, rt }));
  }

  get isBusy(): boolean {
    return this.busy.size > 0;
  }

  /** True while transfers are paused (every profile: the status bar shows them all as one). */
  get isPaused(): boolean {
    return this.paused;
  }

  /** Pauses every queue; queues made while paused (deploys) start paused too. */
  pauseAll(): void {
    this.paused = true;
    for (const q of this.queues.keys()) q.pause();
  }

  resumeAll(): void {
    this.paused = false;
    for (const q of this.queues.keys()) q.resume();
  }

  /** Files waiting (not yet started) in every queue. */
  get waitingCount(): number {
    let n = 0;
    for (const q of this.queues.keys()) n += Math.max(0, q.pending.length - q.runningCount);
    return n;
  }

  onProgress(listener: ProgressListener): () => void {
    this.progressListeners.add(listener);
    return () => this.progressListeners.delete(listener);
  }

  /** Fires when a queue has finished everything it was given. */
  onIdle(listener: (rt: ProfileRuntime) => void): () => void {
    this.idleListeners.add(listener);
    return () => this.idleListeners.delete(listener);
  }

  private track(rt: ProfileRuntime, queue: TransferQueue): void {
    this.queues.set(queue, rt);
    if (this.paused) queue.pause();
    const queueId = `${rt.key}#q${++this.queueCount}`;
    queue.onProgress((p) => {
      for (const l of this.progressListeners) l(rt, p, queueId, queue);
      if (p.done >= p.total) {
        this.busy.delete(queue);
        // Deploy queues are single-use: forget them once done, unless it's the profile's own queue.
        if (queue !== rt.queue) this.queues.delete(queue);
        for (const l of this.idleListeners) l(rt);
      } else {
        this.busy.add(queue);
      }
    });
  }

  /**
   * Drops runtimes whose config is gone or changed. Returns true when any changed, so the caller
   * can close stale connections.
   */
  prune(configs: ResolvedConfig[]): boolean {
    const now = new Map(configs.map((c) => [ConfigLoader.profileKey(c), JSON.stringify(c)]));
    let changed = false;
    for (const [key, hit] of [...this.cache]) {
      if (now.get(key) !== hit.json) {
        this.cache.delete(key);
        this.ready.delete(key);
        changed = true;
      }
    }
    for (const [q, rt] of [...this.queues]) if (!this.ready.has(rt.key) && !this.busy.has(q)) this.queues.delete(q);
    return changed;
  }
}
