import { createHash } from 'node:crypto';
import { RemoteError, type Connection, type Logger, type RemoteFs, type ResolvedConfig } from '../types';
import { endpointLabel } from './connectOptions';
import { errText, isConnectionLoss } from './errors';

export type RemoteFsFactory = (cfg: ResolvedConfig) => Promise<RemoteFs>;
export type ConnectionState = 'connecting' | 'connected' | 'idle' | 'closed' | 'failed';

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** Waits before reconnect tries 1..5, in seconds (each capped at 60). */
export const RETRY_WAITS_S = [2, 4, 8, 16, 32];
const MAX_WAIT_S = 60;

/** Adapters may offer these (SftpFs, FtpFs); used to notice drops early. */
interface LiveFs extends RemoteFs {
  onClose?(listener: () => void): void;
  readonly isAlive?: boolean;
}

interface Slot {
  fs: LiveFs;
  active: number;
  dead: boolean;
}

/**
 * Shared connection for one profile. SFTP: one RemoteFs, up to `concurrency` calls at once on it.
 * FTP: a pool of up to `concurrency` RemoteFs, one call each at a time.
 */
export class ManagedConnection implements Connection {
  private slots: Slot[] = [];
  private waiters: Array<() => void> = [];
  private connecting?: Promise<Slot>;
  private running = 0;
  private maxFs: number;
  private readonly perFs: number;
  private idleTimer?: unknown;
  private retryTimer?: { handle: unknown; cancel: () => void };
  private generation = 0;
  private state: ConnectionState = 'closed';
  private listeners: Array<(s: ConnectionState) => void> = [];
  private readonly where: string;

  constructor(
    readonly cfg: ResolvedConfig,
    private readonly factory: RemoteFsFactory,
    private readonly logger: Logger,
    private readonly timers: Timers = realTimers,
  ) {
    const n = Math.max(1, Math.floor(cfg.concurrency || 1));
    const pooled = cfg.protocol === 'ftp';
    this.maxFs = pooled ? n : 1;
    this.perFs = pooled ? 1 : n;
    this.where = endpointLabel(cfg);
  }

  get isConnected(): boolean {
    return this.slots.some((s) => !s.dead);
  }

  /** Number of RemoteFs instances open now (FTP pool size). */
  get openCount(): number {
    return this.slots.filter((s) => !s.dead).length;
  }

  onStateChange(listener: (s: ConnectionState) => void): () => void {
    this.listeners.push(listener);
    return () => { this.listeners = this.listeners.filter((l) => l !== listener); };
  }

  private setState(s: ConnectionState): void {
    if (this.state === s) return;
    this.state = s;
    for (const l of this.listeners) {
      try { l(s); } catch { /* listener errors don't break transfers */ }
    }
  }

  async run<T>(fn: (fs: RemoteFs) => Promise<T>): Promise<T> {
    // One retry of fn after the connection dropped under it; transfers are safe to repeat.
    for (let attempt = 0; ; attempt++) {
      const slot = await this.acquire();
      try {
        return await fn(slot.fs);
      } catch (err) {
        if (!isConnectionLoss(err) || attempt > 0) throw err;
        this.logger.warn(`Connection to ${this.where} lost (${errText(err)}); reconnecting.`);
        this.drop(slot);
      } finally {
        this.release(slot);
      }
    }
  }

  private async acquire(): Promise<Slot> {
    this.clearIdle();
    for (;;) {
      const free = this.slots.find((s) => !s.dead && s.active < this.perFs);
      if (free) {
        free.active++;
        this.running++;
        return free;
      }
      if (this.connecting) {
        await this.connecting.catch((err) => { if (!this.isConnected) throw err; });
        continue;
      }
      if (this.openCount < this.maxFs) {
        const gen = this.generation;
        this.connecting = this.connectWithRetry(gen);
        try {
          const slot = await this.connecting;
          if (gen !== this.generation) continue;
          this.slots.push(slot);
          this.wake();
        } catch (err) {
          if (!this.isConnected) throw err;
          // FTP: the server refused another connection; work with the ones we have.
          this.maxFs = Math.max(1, this.openCount);
          this.logger.warn(`Using ${this.maxFs} FTP connection(s) to ${this.where}: ${errText(err)}`);
        } finally {
          this.connecting = undefined;
        }
        continue;
      }
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  private release(slot: Slot): void {
    slot.active--;
    this.running--;
    this.wake();
    if (this.running === 0) this.armIdle();
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const r of w) r();
  }

  private drop(slot: Slot): void {
    if (slot.dead) return;
    slot.dead = true;
    this.slots = this.slots.filter((s) => s !== slot);
    void slot.fs.close().catch(() => undefined);
    if (!this.isConnected) this.setState('idle');
  }

  private async connectWithRetry(gen: number): Promise<Slot> {
    // Growing an FTP pool: don't wait and retry, just use the connections already open.
    const growing = this.isConnected;
    if (!growing) this.setState('connecting');
    for (let attempt = 0; ; attempt++) {
      try {
        const fs = (await this.factory(this.cfg)) as LiveFs;
        if (gen !== this.generation) {
          void fs.close().catch(() => undefined);
          throw new RemoteError('CANCELLED', `Connection to ${this.where} was closed`);
        }
        const slot: Slot = { fs, active: 0, dead: false };
        fs.onClose?.(() => {
          if (!slot.dead) this.logger.warn(`Connection to ${this.where} was lost; will reconnect when needed.`);
          this.drop(slot);
        });
        this.setState('connected');
        return slot;
      } catch (e) {
        const err = e instanceof RemoteError ? e : new RemoteError('UNKNOWN', `Could not connect to ${this.where}: ${errText(e)}`);
        const retryable = isConnectionLoss(err) && gen === this.generation && !growing;
        if (!retryable || attempt >= RETRY_WAITS_S.length) {
          if (!this.isConnected) this.setState('failed');
          if (retryable) {
            throw new RemoteError(err.code, `${err.message} (gave up after ${attempt + 1} tries)`);
          }
          throw err;
        }
        const wait = Math.min(MAX_WAIT_S, RETRY_WAITS_S[attempt]);
        this.logger.warn(`${err.message}. Trying again in ${wait} s (retry ${attempt + 1} of ${RETRY_WAITS_S.length}).`);
        await this.sleep(wait * 1000);
        if (gen !== this.generation) throw new RemoteError('CANCELLED', `Connection to ${this.where} was closed`);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const handle = this.timers.setTimeout(() => { this.retryTimer = undefined; resolve(); }, ms);
      this.retryTimer = { handle, cancel: resolve };
    });
  }

  private armIdle(): void {
    this.clearIdle();
    if (!this.isConnected || !(this.cfg.idleTimeout > 0)) return;
    this.idleTimer = this.timers.setTimeout(() => {
      this.idleTimer = undefined;
      if (this.running > 0) return;
      this.logger.info(`Closing idle connection to ${this.where}.`);
      void this.closeAll().then(() => this.setState('idle'));
    }, this.cfg.idleTimeout * 1000);
  }

  private clearIdle(): void {
    if (this.idleTimer !== undefined) {
      this.timers.clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private async closeAll(): Promise<void> {
    const slots = this.slots;
    this.slots = [];
    for (const s of slots) s.dead = true;
    await Promise.all(slots.map((s) => s.fs.close().catch(() => undefined)));
  }

  /** Closes now. A later run() connects again. */
  async dispose(): Promise<void> {
    this.generation++;
    this.clearIdle();
    if (this.retryTimer) {
      this.timers.clearTimeout(this.retryTimer.handle);
      this.retryTimer.cancel();
      this.retryTimer = undefined;
    }
    await this.closeAll();
    this.setState('closed');
  }
}

/** One ManagedConnection per profile. */
export class ConnectionManager {
  private conns = new Map<string, { conn: ManagedConnection; fingerprint: string }>();

  constructor(
    private readonly factory: RemoteFsFactory,
    private readonly logger: Logger,
    private readonly timers: Timers = realTimers,
  ) {}

  /** Same formula as ConfigLoader.profileKey. */
  static keyOf(cfg: ResolvedConfig): string {
    return `${cfg.configPath}#${cfg.configIndex}#${cfg.profile ?? ''}`;
  }

  /** Hash of everything that affects the connection, so an edited sftp.json gets a fresh one. */
  private static fingerprint(cfg: ResolvedConfig): string {
    const parts = [cfg.protocol, cfg.host, cfg.port, cfg.username, cfg.password, cfg.privateKeyPath, cfg.passphrase,
      cfg.agent, cfg.interactiveAuth, cfg.hop, cfg.algorithms, cfg.secure, cfg.secureOptions, cfg.connectTimeout,
      cfg.concurrency, cfg.idleTimeout, cfg.remoteHash];
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  }

  get(cfg: ResolvedConfig): ManagedConnection {
    const key = ConnectionManager.keyOf(cfg);
    const fingerprint = ConnectionManager.fingerprint(cfg);
    const found = this.conns.get(key);
    if (found && found.fingerprint === fingerprint) return found.conn;
    if (found) {
      this.logger.info(`Settings for ${cfg.name} changed; reconnecting.`);
      void found.conn.dispose();
    }
    const conn = new ManagedConnection(cfg, this.factory, this.logger, this.timers);
    this.conns.set(key, { conn, fingerprint });
    return conn;
  }

  async disposeAll(): Promise<void> {
    const all = [...this.conns.values()];
    this.conns.clear();
    await Promise.all(all.map((c) => c.conn.dispose()));
  }
}
