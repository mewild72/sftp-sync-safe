import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Executor } from '../../../src/core/Executor';
import { RecentWritesMap } from '../../../src/core/RecentWritesMap';
import { sha256Buffer } from '../../../src/core/hash';
import { RemoteError, type ResolvedConfig } from '../../../src/types';
import { FakeConnection, MemoryRemoteFs } from '../../helpers/MemoryRemoteFs';
import { makeConfig } from '../../helpers/config';
import { FixedConflicts, MemoryHistory, MemoryLogger, MemoryState } from '../../helpers/fakes';

const KEY = 'profile#0#';

let root: string;
let remote: MemoryRemoteFs;
let state: MemoryState;
let history: MemoryHistory;
let logger: MemoryLogger;
let conflicts: FixedConflicts;
let recent: RecentWritesMap;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-exec-'));
  remote = new MemoryRemoteFs();
  remote.put('/srv/site/.keep', '');
  state = new MemoryState();
  history = new MemoryHistory();
  logger = new MemoryLogger();
  conflicts = new FixedConflicts('skip');
  recent = new RecentWritesMap();
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function make(over: Partial<ResolvedConfig> = {}, contentFor?: (rel: string) => Promise<string | undefined>) {
  const cfg = makeConfig({ localRoot: root, ...over });
  return new Executor({
    cfg, profileKey: KEY, conn: new FakeConnection(remote), state, history, recent, conflicts, logger, contentFor,
  });
}

async function writeLocal(rel: string, text: string): Promise<string> {
  const abs = path.join(root, ...rel.split('/'));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, text);
  return abs;
}

const tmpCalls = () => remote.calls.filter((c) => c.includes('.sftp-tmp-'));

describe('Executor upload', () => {
  it('uploads atomically through a temp file and renames it onto the target', async () => {
    await writeLocal('index.php', 'hello');
    const ex = make();
    expect(await ex.run({ kind: 'upload', rel: 'index.php', source: 'command' })).toBe('ok');
    expect(remote.get('/srv/site/index.php')).toBe('hello');
    const up = remote.calls.find((c) => c.startsWith('upload '))!;
    expect(up).toMatch(/^upload \/srv\/site\/\.index\.php\.sftp-tmp-[0-9a-f]+$/);
    expect(remote.calls.some((c) => /^rename \/srv\/site\/\.index\.php\.sftp-tmp-\w+ -> \/srv\/site\/index\.php$/.test(c))).toBe(true);
    expect([...remote.nodes.keys()].some((k) => k.includes('.sftp-tmp-'))).toBe(false);
  });

  it('writes a record and a history entry after success', async () => {
    await writeLocal('a.txt', 'abc');
    const ex = make({ profile: 'staging' });
    await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' }, { commit: 'abc123' });
    const rec = state.get(KEY, 'a.txt')!;
    expect(rec.localHash).toBe(sha256Buffer('abc'));
    expect(rec.localSize).toBe(3);
    expect(rec.remoteSize).toBe(3);
    expect(rec.remoteMtime).toBe(remote.nodes.get('/srv/site/a.txt')!.mtime);
    expect(history.entries).toHaveLength(1);
    expect(history.entries[0]).toMatchObject({ profile: 'staging', action: 'upload', rel: 'a.txt', result: 'ok', commit: 'abc123' });
  });

  it('uses the config name as history profile when there is no profile', async () => {
    await writeLocal('a.txt', 'abc');
    await make().run({ kind: 'upload', rel: 'a.txt', source: 'save' });
    expect(history.entries[0].profile).toBe('test');
    expect(history.entries[0].commit).toBeUndefined();
  });

  it('uploads directly when atomicUpload is off', async () => {
    await writeLocal('a.txt', 'abc');
    await make({ atomicUpload: false }).run({ kind: 'upload', rel: 'a.txt', source: 'save' });
    expect(tmpCalls()).toEqual([]);
    expect(remote.get('/srv/site/a.txt')).toBe('abc');
  });

  it('falls back to a direct upload when rename is not supported, warns once, cleans up the temp file', async () => {
    await writeLocal('a.txt', 'one');
    await writeLocal('b.txt', 'two');
    remote.renameSupported = false;
    const ex = make();
    expect(await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' })).toBe('ok');
    expect(remote.get('/srv/site/a.txt')).toBe('one');
    expect([...remote.nodes.keys()].some((k) => k.includes('.sftp-tmp-'))).toBe(false);
    expect(await ex.run({ kind: 'upload', rel: 'b.txt', source: 'save' })).toBe('ok');
    expect(remote.get('/srv/site/b.txt')).toBe('two');
    expect(logger.lines.filter((l) => l.startsWith('warn'))).toHaveLength(1);
  });

  it('does not fall back when rename fails with PERMISSION', async () => {
    await writeLocal('a.txt', 'one');
    const ex = make();
    // Fail the rename: MemoryRemoteFs keys rename failures by "from -> to".
    const orig = remote.rename.bind(remote);
    remote.rename = async (f, t) => { remote.calls.push(`rename ${f} -> ${t}`); throw new RemoteError('PERMISSION', 'denied', t); };
    expect(await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' })).toBe('failed');
    remote.rename = orig;
    expect(remote.get('/srv/site/a.txt')).toBeUndefined();
    expect([...remote.nodes.keys()].some((k) => k.includes('.sftp-tmp-'))).toBe(false);
    expect(logger.lines.some((l) => l === 'error Upload failed: permission denied on /srv/site/a.txt')).toBe(true);
    expect(history.entries[0]).toMatchObject({ result: 'failed', message: 'Upload failed: permission denied on /srv/site/a.txt' });
  });

  it('creates a missing remote parent folder and retries', async () => {
    await writeLocal('deep/er/x.css', 'x');
    expect(await make().run({ kind: 'upload', rel: 'deep/er/x.css', source: 'save' })).toBe('ok');
    expect(remote.get('/srv/site/deep/er/x.css')).toBe('x');
    expect(remote.calls).toContain('mkdir /srv/site/deep/er');
  });

  it('creates a missing parent on direct upload too', async () => {
    await writeLocal('n/x.css', 'x');
    expect(await make({ atomicUpload: false }).run({ kind: 'upload', rel: 'n/x.css', source: 'save' })).toBe('ok');
    expect(remote.get('/srv/site/n/x.css')).toBe('x');
  });

  it('skips an unchanged file (same hash, server unchanged)', async () => {
    await writeLocal('a.txt', 'abc');
    const ex = make();
    await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' });
    remote.calls = [];
    expect(await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' })).toBe('skipped');
    expect(remote.calls.some((c) => c.startsWith('upload'))).toBe(false);
    expect(history.entries[1].result).toBe('skipped');
  });

  it('uploads an unchanged file when forced', async () => {
    await writeLocal('a.txt', 'abc');
    const ex = make();
    await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' });
    expect(await ex.run({ kind: 'upload', rel: 'a.txt', source: 'command' }, { force: true })).toBe('ok');
  });

  it('uploads when the local file changed', async () => {
    await writeLocal('a.txt', 'abc');
    const ex = make();
    await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' });
    await writeLocal('a.txt', 'abd');
    expect(await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' })).toBe('ok');
    expect(remote.get('/srv/site/a.txt')).toBe('abd');
    expect(conflicts.asked).toEqual([]);
  });

  it('asks before overwriting a server file changed since the last transfer; skip keeps it', async () => {
    await writeLocal('a.txt', 'abc');
    const ex = make();
    await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' });
    remote.put('/srv/site/a.txt', 'server edit', 1);
    await writeLocal('a.txt', 'mine');
    expect(await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' })).toBe('skipped');
    expect(conflicts.asked).toEqual(['a.txt']);
    expect(remote.get('/srv/site/a.txt')).toBe('server edit');
  });

  it('overwrites when the resolver says overwrite', async () => {
    conflicts.answer = 'overwrite';
    await writeLocal('a.txt', 'abc');
    const ex = make();
    await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' });
    remote.put('/srv/site/a.txt', 'server edit', 1);
    expect(await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' })).toBe('ok');
    expect(remote.get('/srv/site/a.txt')).toBe('abc');
  });

  it('tells the resolver which file is being uploaded (editor content, not the working copy)', async () => {
    await writeLocal('a.txt', 'abc');
    const edited = path.join(root, 'edited.tmp');
    await fs.writeFile(edited, 'unsaved editor text');
    let alt: string | undefined;
    const ex = make({}, async () => alt);
    await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' });
    expect(conflicts.contexts).toEqual([]);
    remote.put('/srv/site/a.txt', 'server edit', 1);
    alt = edited;
    expect(await ex.run({ kind: 'upload', rel: 'a.txt', source: 'editor' })).toBe('skipped');
    expect(conflicts.contexts).toEqual([{ localFile: edited }]);
  });

  it('does not ask when checkBeforeOverwrite is off', async () => {
    await writeLocal('a.txt', 'abc');
    const ex = make({ checkBeforeOverwrite: false });
    await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' });
    remote.put('/srv/site/a.txt', 'server edit', 1);
    expect(await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' })).toBe('ok');
    expect(conflicts.asked).toEqual([]);
  });

  it('does not ask when there is no record', async () => {
    remote.put('/srv/site/a.txt', 'server');
    await writeLocal('a.txt', 'abc');
    expect(await make().run({ kind: 'upload', rel: 'a.txt', source: 'save' })).toBe('ok');
    expect(conflicts.asked).toEqual([]);
  });

  it('uploads the content from contentFor instead of the working copy', async () => {
    await writeLocal('a.txt', 'working copy');
    const alt = path.join(root, 'alt.bin');
    await fs.writeFile(alt, 'committed');
    const ex = make({}, async (rel) => (rel === 'a.txt' ? alt : undefined));
    expect(await ex.run({ kind: 'upload', rel: 'a.txt', source: 'deploy' })).toBe('ok');
    expect(remote.get('/srv/site/a.txt')).toBe('committed');
    expect(state.get(KEY, 'a.txt')!.localHash).toBe(sha256Buffer('committed'));
  });

  it('fails with a plain message when the local file is missing', async () => {
    expect(await make().run({ kind: 'upload', rel: 'nope.txt', source: 'save' })).toBe('failed');
    expect(history.entries[0].message).toMatch(/^Upload failed: not found on .*nope\.txt$/);
  });

  it('rethrows CANCELLED', async () => {
    await writeLocal('a.txt', 'abc');
    const conn = new FakeConnection(remote);
    conn.run = async () => { throw new RemoteError('CANCELLED', 'cancelled'); };
    const ex = new Executor({ cfg: makeConfig({ localRoot: root }), profileKey: KEY, conn, state, history, recent, conflicts, logger });
    await expect(ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' })).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

describe('Executor download', () => {
  it('downloads via a temp file, creates folders, marks RecentWrites and records', async () => {
    remote.put('/srv/site/css/site.css', 'body{}');
    const ex = make();
    const marked: string[] = [];
    const origMark = recent.mark.bind(recent);
    recent.mark = (p, t) => { marked.push(p); origMark(p, t); };
    expect(await ex.run({ kind: 'download', rel: 'css/site.css', source: 'command' })).toBe('ok');
    const target = path.join(root, 'css', 'site.css');
    expect(await fs.readFile(target, 'utf8')).toBe('body{}');
    expect(marked).toEqual([target]);
    expect(recent.isRecent(target)).toBe(true);
    const dl = remote.calls.find((c) => c.startsWith('download'))!;
    expect(dl).toBe('download /srv/site/css/site.css');
    expect((await fs.readdir(path.join(root, 'css'))).filter((n) => n.includes('sftp-tmp'))).toEqual([]);
    const rec = state.get(KEY, 'css/site.css')!;
    expect(rec.localHash).toBe(sha256Buffer('body{}'));
    expect(rec.remoteMtime).toBe(remote.nodes.get('/srv/site/css/site.css')!.mtime);
  });

  it('marks before the rename (the old content is still in place at mark time)', async () => {
    remote.put('/srv/site/a.txt', 'new');
    const target = await writeLocal('a.txt', 'old');
    let contentAtMark: string | undefined;
    recent.mark = (p) => { contentAtMark = readFileSync(p, 'utf8'); };
    await make().run({ kind: 'download', rel: 'a.txt', source: 'command' });
    expect(contentAtMark).toBe('old');
    expect(await fs.readFile(target, 'utf8')).toBe('new');
  });

  it('fails cleanly when the remote file is missing, leaving no temp file', async () => {
    expect(await make().run({ kind: 'download', rel: 'gone.txt', source: 'command' })).toBe('failed');
    expect(history.entries[0].message).toBe('Download failed: not found on /srv/site/gone.txt');
    expect((await fs.readdir(root)).filter((n) => n.includes('sftp-tmp'))).toEqual([]);
  });

  it('a downloaded file is skipped on the next upload', async () => {
    remote.put('/srv/site/a.txt', 'srv');
    const ex = make();
    await ex.run({ kind: 'download', rel: 'a.txt', source: 'command' });
    expect(await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' })).toBe('skipped');
  });
});

describe('Executor deletes and folders', () => {
  it('deleteRemote removes the file and the record', async () => {
    await writeLocal('a.txt', 'abc');
    const ex = make();
    await ex.run({ kind: 'upload', rel: 'a.txt', source: 'save' });
    expect(await ex.run({ kind: 'deleteRemote', rel: 'a.txt', source: 'sync' })).toBe('ok');
    expect(remote.get('/srv/site/a.txt')).toBeUndefined();
    expect(state.get(KEY, 'a.txt')).toBeUndefined();
  });

  it('deleting a missing remote file counts as ok', async () => {
    expect(await make().run({ kind: 'deleteRemote', rel: 'none.txt', source: 'sync' })).toBe('ok');
  });

  it('deleteRemote of a folder removes it only when empty', async () => {
    remote.put('/srv/site/old/a.txt', 'a');
    const ex = make();
    expect(await ex.run({ kind: 'deleteRemote', rel: 'old/', source: 'sync' })).toBe('skipped');
    expect(remote.get('/srv/site/old/a.txt')).toBe('a');
    await remote.remove('/srv/site/old/a.txt');
    expect(await ex.run({ kind: 'deleteRemote', rel: 'old/', source: 'sync' })).toBe('ok');
    expect(remote.nodes.has('/srv/site/old')).toBe(false);
  });

  it('refuses to delete the remote root', async () => {
    expect(await make().run({ kind: 'deleteRemote', rel: '/', source: 'sync' })).toBe('failed');
    expect(remote.nodes.has('/srv/site')).toBe(true);
  });

  it('deleteLocal removes the file, marks it and forgets the record', async () => {
    const abs = await writeLocal('a.txt', 'abc');
    state.set(KEY, 'a.txt', { remoteSize: 1, remoteMtime: 1, localSize: 1, localMtime: 1, localHash: 'x', at: 1 });
    expect(await make().run({ kind: 'deleteLocal', rel: 'a.txt', source: 'sync' })).toBe('ok');
    await expect(fs.stat(abs)).rejects.toThrow();
    expect(recent.isRecent(abs)).toBe(true);
    expect(state.get(KEY, 'a.txt')).toBeUndefined();
  });

  it('deleteLocal of a folder and of a missing file', async () => {
    await writeLocal('d/x.txt', 'x');
    const ex = make();
    expect(await ex.run({ kind: 'deleteLocal', rel: 'd/', source: 'sync' })).toBe('skipped');
    await fs.rm(path.join(root, 'd', 'x.txt'));
    expect(await ex.run({ kind: 'deleteLocal', rel: 'd/', source: 'sync' })).toBe('ok');
    await expect(fs.stat(path.join(root, 'd'))).rejects.toThrow();
    expect(await ex.run({ kind: 'deleteLocal', rel: 'missing.txt', source: 'sync' })).toBe('ok');
  });

  it('mkdirRemote and mkdirLocal', async () => {
    const ex = make();
    expect(await ex.run({ kind: 'mkdirRemote', rel: 'new/sub/', source: 'sync' })).toBe('ok');
    expect(remote.nodes.get('/srv/site/new/sub')?.type).toBe('dir');
    expect(await ex.run({ kind: 'mkdirLocal', rel: 'loc/sub/', source: 'sync' })).toBe('ok');
    expect((await fs.stat(path.join(root, 'loc', 'sub'))).isDirectory()).toBe(true);
  });

  it('remote failure on mkdir gives a plain message', async () => {
    remote.failOn.set('/srv/site/x', new RemoteError('PERMISSION', 'EACCES'));
    expect(await make().run({ kind: 'mkdirRemote', rel: 'x/', source: 'sync' })).toBe('failed');
    expect(history.entries[0].message).toBe('Create folder on server failed: permission denied on /srv/site/x');
  });
});

describe('Executor upload of new files', () => {
  it('a file a scan found missing on the server goes straight on, no temp file', async () => {
    await writeLocal('new.php', 'x');
    expect(await make().run({ kind: 'upload', rel: 'new.php', source: 'sync', remoteMissing: true })).toBe('ok');
    expect(remote.get('/srv/site/new.php')).toBe('x');
    expect(tmpCalls()).toEqual([]);
    expect(remote.calls.some((c) => c.startsWith('rename'))).toBe(false);
  });

  it('a file with a record that is gone from the server goes straight on', async () => {
    await writeLocal('gone.php', 'y');
    state.set(KEY, 'gone.php', { remoteSize: 1, remoteMtime: 1, localSize: 1, localMtime: 1, localHash: 'h', at: 1 });
    expect(await make().run({ kind: 'upload', rel: 'gone.php', source: 'save' })).toBe('ok');
    expect(remote.get('/srv/site/gone.php')).toBe('y');
    expect(tmpCalls()).toEqual([]);
  });

  it('a file already on the server still uses the temp file', async () => {
    remote.put('/srv/site/old.php', 'old');
    await writeLocal('old.php', 'new');
    expect(await make().run({ kind: 'upload', rel: 'old.php', source: 'save' })).toBe('ok');
    expect(remote.get('/srv/site/old.php')).toBe('new');
    expect(tmpCalls().length).toBeGreaterThan(0);
  });

  it('a new file in a missing folder still creates the folder', async () => {
    await writeLocal('deep/dir/n.php', 'z');
    expect(await make().run({ kind: 'upload', rel: 'deep/dir/n.php', source: 'sync', remoteMissing: true })).toBe('ok');
    expect(remote.get('/srv/site/deep/dir/n.php')).toBe('z');
  });
});

describe('Executor busy server', () => {
  it('reports busy (no history line) when the queue allows a retry, failed otherwise', async () => {
    await writeLocal('b.php', 'x');
    remote.failOn.set('/srv/site/b.php', new RemoteError('UNKNOWN', 'Upload failed: the server refused (Failure) on /srv/site/b.php'));
    const ex = make({ atomicUpload: false });
    expect(await ex.run({ kind: 'upload', rel: 'b.php', source: 'sync' }, { retryIfBusy: true })).toBe('busy');
    expect(history.entries).toHaveLength(0);
    remote.failOn.set('/srv/site/b.php', new RemoteError('UNKNOWN', 'Upload failed: the server refused (Failure) on /srv/site/b.php'));
    expect(await ex.run({ kind: 'upload', rel: 'b.php', source: 'sync' }, { retryIfBusy: false })).toBe('failed');
    expect(history.entries.at(-1)?.result).toBe('failed');
  });
});
