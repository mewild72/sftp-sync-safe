import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ResolvedConfig } from '../../../src/types';
import { RemoteEntryProbe } from '../../../src/ui/RemoteEntryProbe';
import { ProfileRuntime } from '../../../src/ui/RuntimeRegistry';
import { RemoteFileSystemProvider } from '../../../src/ui/RemoteFileSystemProvider';
import { OutsideRootSaves } from '../../../src/core/OutsideRootSaves';
import { RecentWritesMap } from '../../../src/core/RecentWritesMap';
import { FakeConnection, MemoryRemoteFs } from '../../helpers/MemoryRemoteFs';
import { makeConfig } from '../../helpers/config';
import { FixedConflicts, MemoryHistory, MemoryLogger, MemoryState } from '../../helpers/fakes';

// Just what RemoteFileSystemProvider uses from 'vscode'.
vi.mock('vscode', () => {
  class FileSystemError extends Error {
    constructor(readonly code: string, message = code) {
      super(message);
    }
    static FileNotFound = () => new FileSystemError('FileNotFound');
    static FileExists = () => new FileSystemError('FileExists');
    static NoPermissions = (m?: string) => new FileSystemError('NoPermissions', m);
    static Unavailable = (m?: string) => new FileSystemError('Unavailable', m);
  }
  class EventEmitter<T> {
    private ls: Array<(e: T) => void> = [];
    event = (l: (e: T) => void) => {
      this.ls.push(l);
      return { dispose: () => undefined };
    };
    fire(e: T) {
      for (const l of this.ls) l(e);
    }
    dispose() {
      this.ls = [];
    }
  }
  class Disposable {
    constructor(private readonly f: () => void) {}
    dispose() {
      this.f();
    }
  }
  return {
    FileSystemError,
    EventEmitter,
    Disposable,
    FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
    FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
  };
});

/**
 * Behaves like a real server when told to remove a folder through a link: SFTP and FTP both list the
 * link (which follows it) and delete what is in the real folder. The code under test must never ask.
 */
class FollowingRemoteFs extends MemoryRemoteFs {
  override async removeDir(dir: string): Promise<void> {
    const node = this.nodes.get(dir);
    if (node?.type === 'symlink' && node.target) {
      for (const p of [...this.nodes.keys()]) if (p.startsWith(node.target + '/')) this.nodes.delete(p);
      throw new Error('rmdir on a link fails, but the folder it points to is already empty');
    }
    return super.removeDir(dir);
  }
}

let remote: FollowingRemoteFs;
let logger: MemoryLogger;

function runtime(over: Partial<ResolvedConfig> = {}): ProfileRuntime {
  const cfg = makeConfig({ remotePath: '/srv/site', ...over });
  return new ProfileRuntime(cfg, new FakeConnection(remote), new MemoryState(), new MemoryHistory(), {
    recent: new RecentWritesMap(),
    conflicts: new FixedConflicts('skip'),
    logger,
    track: () => undefined,
  });
}

function provider(rt: ProfileRuntime): RemoteFileSystemProvider {
  const registry = { configById: () => rt.cfg, get: async () => rt };
  return new RemoteFileSystemProvider(registry as never, {} as never, logger, () => undefined);
}

const uri = (p: string) => ({ scheme: 'sftp', authority: 'id', path: p }) as never;

beforeEach(() => {
  remote = new FollowingRemoteFs();
  logger = new MemoryLogger();
  remote.put('/srv/shared/uploads/pic.jpg', 'picture');
  remote.put('/srv/shared/uploads/2024/old.jpg', 'old');
  remote.put('/srv/site/index.php', 'x');
  remote.put('/srv/site/css/site.css', 'x');
  remote.link('/srv/site/uploads', '/srv/shared/uploads');
  remote.link('/srv/site/gone', '/srv/nothing');
});

describe('RemoteEntryProbe', () => {
  it('sees a link as a link, where stat follows it', async () => {
    expect((await remote.stat('/srv/site/uploads'))?.type).toBe('dir');
    expect(await RemoteEntryProbe.ownType(remote, '/srv/site/uploads')).toBe('symlink');
    expect(await RemoteEntryProbe.ownType(remote, '/srv/site/css')).toBe('dir');
    expect(await RemoteEntryProbe.ownType(remote, '/srv/site/index.php')).toBe('file');
    expect(await RemoteEntryProbe.ownType(remote, '/srv/site/nope')).toBeUndefined();
    expect(await RemoteEntryProbe.ownType(remote, '/srv/nowhere/x')).toBeUndefined();
    expect(await RemoteEntryProbe.ownType(remote, '/')).toBe('dir');
  });

  it('lists links as what they point to, marked as links', async () => {
    const rows = (await RemoteEntryProbe.listResolved(remote, '/srv/site')).sort((a, b) => a.name.localeCompare(b.name));
    expect(rows).toEqual([
      { name: 'css', type: 'dir' },
      { name: 'gone', type: 'file', link: 'broken' },
      { name: 'index.php', type: 'file' },
      { name: 'uploads', type: 'dir', link: 'dir' },
    ]);
  });
});

describe('ProfileRuntime.deleteRemote', () => {
  it('removes only the link when asked to delete a link to a folder as a folder', async () => {
    const rt = runtime();
    expect(await rt.deleteRemote('/srv/site/uploads', true)).toBe('ok');
    expect(remote.nodes.has('/srv/site/uploads')).toBe(false);
    expect(remote.get('/srv/shared/uploads/pic.jpg')).toBe('picture');
    expect(remote.get('/srv/shared/uploads/2024/old.jpg')).toBe('old');
    expect(remote.calls).not.toContain('removeDir /srv/site/uploads');
  });

  it('still deletes a real folder with everything in it', async () => {
    const rt = runtime();
    expect(await rt.deleteRemote('/srv/site/css', true)).toBe('ok');
    expect(remote.nodes.has('/srv/site/css')).toBe(false);
    expect(remote.nodes.has('/srv/site/css/site.css')).toBe(false);
  });

  it('refuses to delete remotePath itself or the server root', async () => {
    const rt = runtime();
    await expect(rt.deleteRemote('/srv/site/', true)).rejects.toThrow(/top folder/);
    await expect(rt.deleteRemote('/', true)).rejects.toThrow(/top folder/);
    expect(remote.get('/srv/site/index.php')).toBe('x');
  });
});

describe('RemoteFileSystemProvider (sftp://) and links', () => {
  it('delete of a link to a folder removes the link, never the folder it points to', async () => {
    const p = provider(runtime());
    await p.delete(uri('/srv/site/uploads'), { recursive: true });
    expect(remote.nodes.has('/srv/site/uploads')).toBe(false);
    expect(remote.get('/srv/shared/uploads/pic.jpg')).toBe('picture');
    expect(remote.calls).not.toContain('removeDir /srv/site/uploads');
  });

  it('delete of a link without recursive still removes just the link (it is not a folder)', async () => {
    const p = provider(runtime());
    await p.delete(uri('/srv/site/uploads'), { recursive: false });
    expect(remote.nodes.has('/srv/site/uploads')).toBe(false);
    expect(remote.get('/srv/shared/uploads/pic.jpg')).toBe('picture');
  });

  it('a real folder that is not empty needs recursive', async () => {
    const p = provider(runtime());
    await expect(p.delete(uri('/srv/site/css'), { recursive: false })).rejects.toThrow(/not empty/);
    await p.delete(uri('/srv/site/css'), { recursive: true });
    expect(remote.nodes.has('/srv/site/css/site.css')).toBe(false);
  });

  it('readDirectory shows a link to a folder as Directory + SymbolicLink, a broken one as File + SymbolicLink', async () => {
    const p = provider(runtime());
    const rows = new Map(await p.readDirectory(uri('/srv/site')));
    expect(rows.get('uploads')).toBe(2 | 64);
    expect(rows.get('gone')).toBe(1 | 64);
    expect(rows.get('css')).toBe(2);
    expect(rows.get('index.php')).toBe(1);
  });

  it('createDirectory gives every folder it creates dirPerm', async () => {
    const p = provider(runtime({ dirPerm: 0o750 }));
    await p.createDirectory(uri('/srv/site/new/inner'));
    expect(remote.modeOf('/srv/site/new')).toBe(0o750);
    expect(remote.modeOf('/srv/site/new/inner')).toBe(0o750);
    expect(remote.modeOf('/srv/site')).toBe(0o755);
  });

  it('createDirectory without dirPerm leaves modes to the server', async () => {
    const p = provider(runtime());
    await p.createDirectory(uri('/srv/site/plain'));
    expect(remote.modeOf('/srv/site/plain')).toBe(0o755);
    expect(remote.calls.some((c) => c.startsWith('chmod'))).toBe(false);
  });
});

describe('filePerm on files the sftp:// editor saves outside remotePath', () => {
  it('sets filePerm after the save', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-perm-'));
    try {
      const local = path.join(dir, 'a.ini');
      await fs.writeFile(local, 'text');
      remote.put('/etc/app/a.ini', 'old', 1000, 0o600);
      const cfg = makeConfig({ filePerm: 0o640 });
      const saves = new OutsideRootSaves({ cfg, conn: new FakeConnection(remote), conflicts: new FixedConflicts(), logger });
      expect(await saves.save(local, '/etc/app/a.ini')).toBe('ok');
      expect(remote.modeOf('/etc/app/a.ini')).toBe(0o640);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
