import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import { posix } from 'node:path';
import { RemoteError, type EntryType, type Logger, type ResolvedConfig } from '../types';
import { relFromRemote } from '../core/paths';
import type { ProfileRuntime, RuntimeRegistry } from './RuntimeRegistry';
import type { RemoteCopyFetcher } from './RemoteCopyFetcher';
import { errorText } from './scanScope';
import { RemoteEntryProbe, type ResolvedRow } from './RemoteEntryProbe';

function fileType(t: EntryType): vscode.FileType {
  if (t === 'dir') return vscode.FileType.Directory;
  if (t === 'symlink') return vscode.FileType.File | vscode.FileType.SymbolicLink;
  return vscode.FileType.File;
}

/** A link shows as what it points to, flagged as a link (like VS Code's own disk provider). */
function rowType(r: ResolvedRow): vscode.FileType {
  const base = r.type === 'dir' ? vscode.FileType.Directory : vscode.FileType.File;
  return r.link ? base | vscode.FileType.SymbolicLink : base;
}

/**
 * Edit server files in place: sftp://<profile id>/<remote path>.
 * Saves go through the same overwrite check as uploads (via a temp file and the Executor).
 */
export class RemoteFileSystemProvider implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;

  constructor(
    private readonly registry: RuntimeRegistry,
    private readonly fetcher: RemoteCopyFetcher,
    private readonly logger: Logger,
    /** Called after a change so the remote explorer can refresh that folder. */
    private readonly onChanged: (cfg: ResolvedConfig, dir: string) => void,
  ) {}

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  private async runtime(uri: vscode.Uri): Promise<ProfileRuntime> {
    const cfg = this.registry.configById(uri.authority);
    if (!cfg) throw vscode.FileSystemError.Unavailable(`No SFTP profile for ${uri.toString()}. Check .vscode/sftp.json.`);
    return this.registry.get(cfg);
  }

  private wrap(err: unknown, uri: vscode.Uri): Error {
    if (err instanceof vscode.FileSystemError) return err;
    if (err instanceof RemoteError) {
      if (err.code === 'NOT_FOUND') return vscode.FileSystemError.FileNotFound(uri);
      if (err.code === 'PERMISSION') return vscode.FileSystemError.NoPermissions(err.message);
      return vscode.FileSystemError.Unavailable(err.message);
    }
    return vscode.FileSystemError.Unavailable(errorText(err));
  }

  private changed(rt: ProfileRuntime, uri: vscode.Uri, type: vscode.FileChangeType): void {
    this.emitter.fire([{ type, uri }]);
    this.onChanged(rt.cfg, posix.dirname(uri.path));
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const rt = await this.runtime(uri);
    try {
      const s = await rt.conn.run((rfs) => rfs.stat(uri.path));
      if (!s) throw vscode.FileSystemError.FileNotFound(uri);
      return { type: fileType(s.type), size: s.size, mtime: s.mtime, ctime: s.mtime };
    } catch (err) {
      throw this.wrap(err, uri);
    }
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const rt = await this.runtime(uri);
    try {
      const rows = await rt.conn.run((rfs) => RemoteEntryProbe.listResolved(rfs, uri.path));
      return rows.map((r) => [r.name, rowType(r)]);
    } catch (err) {
      throw this.wrap(err, uri);
    }
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    const rt = await this.runtime(uri);
    try {
      await rt.conn.run((rfs) => rt.perms.makeDir(rfs, uri.path));
      this.changed(rt, uri, vscode.FileChangeType.Created);
    } catch (err) {
      throw this.wrap(err, uri);
    }
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const rt = await this.runtime(uri);
    let tmp: string | undefined;
    try {
      tmp = await this.fetcher.fetch(rt.cfg, uri.path, true);
      const data = await fs.readFile(tmp);
      const rel = relFromRemote(rt.cfg, uri.path);
      const record = rel ? rt.recordEditorRead(rel, uri.path, tmp) : rt.outsideSaves.recordRead(uri.path);
      await record.catch((e) => this.logger.warn(`Couldn't record ${rel ?? uri.path}: ${errorText(e)}`));
      return data;
    } catch (err) {
      throw this.wrap(err, uri);
    } finally {
      if (tmp) await this.fetcher.remove(tmp);
    }
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void> {
    const rt = await this.runtime(uri);
    const exists = await rt.conn.run((rfs) => rfs.stat(uri.path)).catch(() => undefined);
    if (exists && !options.overwrite) throw vscode.FileSystemError.FileExists(uri);
    if (!exists && !options.create) throw vscode.FileSystemError.FileNotFound(uri);
    const tmp = await this.fetcher.tempPath(uri.path);
    try {
      await fs.writeFile(tmp, content);
      const rel = relFromRemote(rt.cfg, uri.path);
      const notSaved = () => vscode.FileSystemError.NoPermissions(`Not saved: ${uri.path} changed on the server and you chose not to overwrite it.`);
      if (rel) {
        const unchanged = await rt.editorUnchanged(rel, tmp);
        const result = await rt.editorUpload(rel, tmp);
        if (result === 'failed') throw vscode.FileSystemError.Unavailable(`Upload failed: ${uri.path}. See the SFTP output for details.`);
        if (result === 'skipped' && !unchanged) throw notSaved();
      } else if ((await rt.outsideSaves.save(tmp, uri.path)) === 'skipped') {
        // Outside the profile's remotePath: checked against what the editor read this session.
        throw notSaved();
      }
      this.changed(rt, uri, exists ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created);
    } catch (err) {
      throw this.wrap(err, uri);
    } finally {
      await this.fetcher.remove(tmp);
    }
  }

  async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    const rt = await this.runtime(uri);
    try {
      // The entry's own type: a link to a folder is a link here, so only the link is removed.
      const own = await rt.conn.run((rfs) => RemoteEntryProbe.ownType(rfs, uri.path));
      if (!own) throw vscode.FileSystemError.FileNotFound(uri);
      const isDir = own === 'dir';
      if (isDir && !options.recursive) {
        const list = await rt.conn.run((rfs) => rfs.list(uri.path));
        if (list.length) throw vscode.FileSystemError.NoPermissions(`${uri.path} is not empty.`);
      }
      const result = await rt.deleteRemote(uri.path, isDir);
      if (result === 'failed') throw vscode.FileSystemError.Unavailable(`Delete failed: ${uri.path}. See the SFTP output for details.`);
      rt.outsideSaves.forget(uri.path);
      this.changed(rt, uri, vscode.FileChangeType.Deleted);
    } catch (err) {
      throw this.wrap(err, uri);
    }
  }

  async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    if (oldUri.authority !== newUri.authority) throw vscode.FileSystemError.NoPermissions('Moving between servers is not supported.');
    const rt = await this.runtime(oldUri);
    try {
      if (!options.overwrite && (await rt.conn.run((rfs) => rfs.stat(newUri.path)))) throw vscode.FileSystemError.FileExists(newUri);
      await rt.conn.run((rfs) => rfs.rename(oldUri.path, newUri.path));
      const oldRel = relFromRemote(rt.cfg, oldUri.path);
      rt.outsideSaves.forget(oldUri.path);
      if (oldRel) {
        rt.state.delete(rt.key, oldRel);
        rt.state.delete(rt.editorKey, oldRel);
      }
      this.emitter.fire([
        { type: vscode.FileChangeType.Deleted, uri: oldUri },
        { type: vscode.FileChangeType.Created, uri: newUri },
      ]);
      this.onChanged(rt.cfg, posix.dirname(oldUri.path));
      this.onChanged(rt.cfg, posix.dirname(newUri.path));
    } catch (err) {
      throw this.wrap(err, oldUri);
    }
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
