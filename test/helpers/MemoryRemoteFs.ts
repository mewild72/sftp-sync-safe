import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import {
  RemoteError,
  type Connection,
  type RemoteEntry,
  type RemoteFs,
  type RemoteStat,
} from '../../src/types';

interface Node {
  type: 'file' | 'dir' | 'symlink';
  data: Buffer;
  mtime: number;
  /** Symlinks only: absolute path it points to. */
  target?: string;
  /** Permission bits; new files get newFileMode, new folders newDirMode. */
  mode: number;
}

/**
 * In-memory server for unit tests. Paths are POSIX absolute.
 * `clock` sets the server's mtime for writes (simulates a server clock offset).
 * Modes: like a real server, overwriting a file in place keeps its mode; a new file (or a temp file
 * renamed over the old one) gets newFileMode. `chmodSupported = false` makes chmod fail.
 */
export class MemoryRemoteFs implements RemoteFs {
  readonly protocol = 'sftp' as const;
  readonly reportsMode = true;
  readonly nodes = new Map<string, Node>([['/', { type: 'dir', data: Buffer.alloc(0), mtime: 0, mode: 0o755 }]]);
  newFileMode = 0o644;
  newDirMode = 0o755;
  chmodSupported = true;
  clock: () => number = () => Date.now();
  hashSupported = true;
  renameSupported = true;
  calls: string[] = [];
  /** Set to make the next operation on a path fail: path -> error. */
  failOn = new Map<string, RemoteError>();
  closed = false;

  private norm(p: string): string {
    const n = path.posix.normalize(p);
    return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
  }
  private check(op: string, p: string): void {
    this.calls.push(`${op} ${p}`);
    const err = this.failOn.get(p);
    if (err) {
      this.failOn.delete(p);
      throw err;
    }
  }
  private parentMustExist(p: string): void {
    const parent = path.posix.dirname(p);
    const n = this.nodes.get(parent);
    if (!n || n.type !== 'dir') throw new RemoteError('NOT_FOUND', `No such folder: ${parent}`, parent);
  }

  /** Test helper: put a file (creates parents). */
  put(p: string, content: string | Buffer, mtime?: number, mode?: number): void {
    const n = this.norm(p);
    const dir = path.posix.dirname(n);
    this.mkdirSync(dir);
    this.writeNode(n, Buffer.from(content), mtime ?? this.clock(), mode);
  }
  /** Test helper: mode of a path (undefined if missing). */
  modeOf(p: string): number | undefined {
    return this.nodes.get(this.norm(p))?.mode;
  }
  /** Writes file data; an existing file keeps its mode unless one is given. */
  private writeNode(p: string, data: Buffer, mtime: number, mode?: number): void {
    const old = this.nodes.get(p);
    this.nodes.set(p, { type: 'file', data, mtime, mode: mode ?? (old?.type === 'file' ? old.mode : this.newFileMode) });
  }
  /** Test helper: a symlink at p pointing to target (which may not exist). list shows it as 'symlink'; stat follows it. */
  link(p: string, target: string): void {
    const n = this.norm(p);
    this.mkdirSync(path.posix.dirname(n));
    this.nodes.set(n, { type: 'symlink', data: Buffer.alloc(0), mtime: this.clock(), mode: 0o777, target: this.norm(target) });
  }
  /** Follows symlinks (up to 8 hops) like an SFTP stat. */
  private resolved(p: string): Node | undefined {
    let n = this.nodes.get(p);
    for (let i = 0; n?.type === 'symlink' && i < 8; i++) n = this.nodes.get(n.target!);
    return n?.type === 'symlink' ? undefined : n;
  }
  /** Test helper: read a file as text (undefined if missing). */
  get(p: string): string | undefined {
    const n = this.nodes.get(this.norm(p));
    return n && n.type === 'file' ? n.data.toString() : undefined;
  }
  private mkdirSync(dir: string): void {
    const parts = this.norm(dir).split('/').filter(Boolean);
    let cur = '';
    for (const part of parts) {
      cur += '/' + part;
      if (!this.nodes.has(cur)) this.nodes.set(cur, { type: 'dir', data: Buffer.alloc(0), mtime: this.clock(), mode: this.newDirMode });
    }
  }

  async list(dir: string): Promise<RemoteEntry[]> {
    const d = this.norm(dir);
    this.check('list', d);
    const n = this.resolved(d);
    if (!n || n.type !== 'dir') throw new RemoteError('NOT_FOUND', `No such folder: ${d}`, d);
    const out: RemoteEntry[] = [];
    for (const [p, node] of this.nodes) {
      if (p !== d && path.posix.dirname(p) === d) {
        out.push({ name: path.posix.basename(p), type: node.type, size: node.data.length, mtime: node.mtime });
      }
    }
    return out;
  }
  async stat(p: string): Promise<RemoteStat | undefined> {
    const n = this.resolved(this.norm(p));
    this.check('stat', this.norm(p));
    return n ? { type: n.type, size: n.data.length, mtime: n.mtime, mode: n.mode } : undefined;
  }
  async download(remotePath: string, localPath: string): Promise<void> {
    const p = this.norm(remotePath);
    this.check('download', p);
    const n = this.nodes.get(p);
    if (!n || n.type !== 'file') throw new RemoteError('NOT_FOUND', `No such file: ${p}`, p);
    await fs.writeFile(localPath, n.data);
  }
  async upload(localPath: string, remotePath: string): Promise<void> {
    const p = this.norm(remotePath);
    this.check('upload', p);
    this.parentMustExist(p);
    const data = await fs.readFile(localPath);
    this.writeNode(p, data, this.clock());
  }
  async mkdir(dir: string): Promise<void> {
    this.check('mkdir', this.norm(dir));
    this.mkdirSync(dir);
  }
  async remove(p: string): Promise<void> {
    const n = this.norm(p);
    this.check('remove', n);
    if (!this.nodes.has(n)) throw new RemoteError('NOT_FOUND', `No such file: ${n}`, n);
    this.nodes.delete(n);
  }
  async removeDir(dir: string): Promise<void> {
    const d = this.norm(dir);
    this.check('removeDir', d);
    for (const p of [...this.nodes.keys()]) if (p === d || p.startsWith(d + '/')) this.nodes.delete(p);
  }
  async rename(from: string, to: string): Promise<void> {
    const f = this.norm(from);
    const t = this.norm(to);
    this.check('rename', `${f} -> ${t}`);
    if (!this.renameSupported) throw new RemoteError('UNKNOWN', 'rename not supported', f);
    const n = this.nodes.get(f);
    if (!n) throw new RemoteError('NOT_FOUND', `No such file: ${f}`, f);
    this.parentMustExist(t);
    this.nodes.delete(f);
    this.nodes.set(t, n);
  }
  async readText(p: string): Promise<string | undefined> {
    this.check('readText', this.norm(p));
    return this.get(p);
  }
  async writeText(p: string, text: string): Promise<void> {
    const n = this.norm(p);
    this.check('writeText', n);
    this.parentMustExist(n);
    this.writeNode(n, Buffer.from(text), this.clock());
  }
  async chmod(p: string, mode: number): Promise<void> {
    const n = this.norm(p);
    this.check('chmod', `${n} ${mode.toString(8)}`);
    if (!this.chmodSupported) throw new RemoteError('PERMISSION', `Setting permissions failed: permission denied on ${n}`, n);
    const node = this.nodes.get(n);
    if (!node) throw new RemoteError('NOT_FOUND', `No such file: ${n}`, n);
    node.mode = mode;
  }
  async hashFiles(paths: string[]): Promise<Map<string, string> | undefined> {
    if (!this.hashSupported) return undefined;
    const out = new Map<string, string>();
    for (const p of paths) {
      const n = this.nodes.get(this.norm(p));
      if (n && n.type === 'file') out.set(p, createHash('sha256').update(n.data).digest('hex'));
    }
    return out;
  }
  async serverNow(): Promise<number | undefined> {
    return this.clock();
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

/** Connection that runs everything on one MemoryRemoteFs with no limit. */
export class FakeConnection implements Connection {
  isConnected = true;
  runs = 0;
  constructor(public readonly fs: RemoteFs) {}
  async run<T>(fn: (fs: RemoteFs) => Promise<T>): Promise<T> {
    this.runs++;
    return fn(this.fs);
  }
  async dispose(): Promise<void> {
    this.isConnected = false;
  }
}
