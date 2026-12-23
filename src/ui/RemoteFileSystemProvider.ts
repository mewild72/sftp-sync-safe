import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import { posix } from 'node:path';
import { RemoteError, type EntryType, type Logger, type ResolvedConfig } from '../types';
import { relFromRemote } from '../core/paths';
import type { ProfileRuntime, RuntimeRegistry } from './RuntimeRegistry';
import type { RemoteCopyFetcher } from './RemoteCopyFetcher';
import { errorText } from './scanScope';

function fileType(t: EntryType): vscode.FileType {
  if (t === 'dir') return vscode.FileType.Directory;
  if (t === 'symlink') return vscode.FileType.File | vscode.FileType.SymbolicLink;
  return vscode.FileType.File;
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
      const list = await rt.conn.run((rfs) => rfs.list(uri.path));
      return list.map((e) => [e.name, fileType(e.type)]);
    } catch (err) {
      throw this.wrap(err, uri);
    }
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    const rt = await this.runtime(uri);
    try {
      await rt.conn.run((rfs) => rfs.mkdir(uri.path));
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
      if (rel) await rt.recordEditorRead(rel, uri.path, tmp).catch((e) => this.logger.warn(`Couldn't record ${rel}: ${errorText(e)}`));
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
      if (rel) {
        const unchanged = await rt.editorUnchanged(rel, tmp);
        const result = await rt.editorUpload(rel, tmp);
        if (result === 'failed') throw vscode.FileSystemError.Unavailable(`Upload failed: ${uri.path}. See the SFTP output for details.`);
        if (result === 'skipped' && !unchanged) {
          throw vscode.FileSystemError.NoPermissions(`Not saved: ${uri.path} changed on the server and you chose not to overwrite it.`);
        }
      } else {
        // Outside the profile's remotePath: no record to check against.
        await rt.conn.run((rfs) => rfs.upload(tmp, uri.path));
        this.logger.info(`Saved ${uri.path} (outside remotePath, no overwrite check).`);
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
      const s = await rt.conn.run((rfs) => rfs.stat(uri.path));
      if (!s) throw vscode.FileSystemError.FileNotFound(uri);
      const isDir = s.type === 'dir';
      if (isDir && !options.recursive) {
        const list = await rt.conn.run((rfs) => rfs.list(uri.path));
        if (list.length) throw vscode.FileSystemError.NoPermissions(`${uri.path} is not empty.`);
      }
      const result = await rt.deleteRemote(uri.path, isDir);
      if (result === 'failed') throw vscode.FileSystemError.Unavailable(`Delete failed: ${uri.path}. See the SFTP output for details.`);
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
