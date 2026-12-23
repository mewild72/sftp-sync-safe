import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Executor } from '../../../src/core/Executor';
import { RecentWritesMap } from '../../../src/core/RecentWritesMap';
import { sha256Buffer } from '../../../src/core/hash';
import type { ResolvedConfig } from '../../../src/types';
import { FakeConnection, MemoryRemoteFs } from '../../helpers/MemoryRemoteFs';
import { makeConfig } from '../../helpers/config';
import { FixedConflicts, MemoryHistory, MemoryLogger, MemoryState } from '../../helpers/fakes';

const KEY = 'profile#0#';
let root: string;
let remote: MemoryRemoteFs;
let state: MemoryState;
let logger: MemoryLogger;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-perm-'));
  remote = new MemoryRemoteFs();
  remote.put('/srv/site/.keep', '');
  state = new MemoryState();
  logger = new MemoryLogger();
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

function make(over: Partial<ResolvedConfig> = {}) {
  return new Executor({
    cfg: makeConfig({ localRoot: root, ...over }), profileKey: KEY, conn: new FakeConnection(remote), state,
    history: new MemoryHistory(), recent: new RecentWritesMap(), conflicts: new FixedConflicts('overwrite'), logger,
  });
}

async function writeLocal(rel: string, text: string): Promise<void> {
  const abs = path.join(root, ...rel.split('/'));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, text);
}

const up = (ex: Executor, rel: string, remoteMissing?: boolean) => ex.run({ kind: 'upload', rel, source: 'command', remoteMissing });
const chmods = () => remote.calls.filter((c) => c.startsWith('chmod '));

describe('filePerm', () => {
  it('is set after a direct upload of a new file', async () => {
    await writeLocal('a.php', 'a');
    expect(await up(make({ filePerm: 0o640 }), 'a.php', true)).toBe('ok');
    expect(remote.modeOf('/srv/site/a.php')).toBe(0o640);
    expect(chmods()).toEqual(['chmod /srv/site/a.php 640']);
  });

  it('is set on the temp file before the atomic rename, so the final file has it', async () => {
    remote.put('/srv/site/a.php', 'old', undefined, 0o600);
    await writeLocal('a.php', 'new');
    expect(await up(make({ filePerm: 0o644 }), 'a.php')).toBe('ok');
    expect(remote.get('/srv/site/a.php')).toBe('new');
    expect(remote.modeOf('/srv/site/a.php')).toBe(0o644);
    const chmodAt = remote.calls.findIndex((c) => c.startsWith('chmod '));
    expect(remote.calls[chmodAt]).toMatch(/^chmod \/srv\/site\/\.a\.php\.sftp-tmp-\w+ 644$/);
    expect(chmodAt).toBeLessThan(remote.calls.findIndex((c) => c.startsWith('rename ')));
  });

  it('is set with atomicUpload off', async () => {
    remote.put('/srv/site/a.php', 'old', undefined, 0o600);
    await writeLocal('a.php', 'new');
    expect(await up(make({ filePerm: 0o664, atomicUpload: false }), 'a.php')).toBe('ok');
    expect(remote.modeOf('/srv/site/a.php')).toBe(0o664);
  });

  it('is set after the direct-upload fallback when rename is not supported', async () => {
    remote.put('/srv/site/a.php', 'old', undefined, 0o600);
    remote.renameSupported = false;
    await writeLocal('a.php', 'new');
    expect(await up(make({ filePerm: 0o640 }), 'a.php')).toBe('ok');
    expect(remote.get('/srv/site/a.php')).toBe('new');
    expect(remote.modeOf('/srv/site/a.php')).toBe(0o640);
  });

  it('a refused chmod warns once per profile and never fails the upload', async () => {
    remote.chmodSupported = false;
    await writeLocal('a.php', 'a');
    await writeLocal('b.php', 'b');
    const ex = make({ filePerm: 0o640 });
    expect(await up(ex, 'a.php', true)).toBe('ok');
    expect(await up(ex, 'b.php', true)).toBe('ok');
    expect(remote.get('/srv/site/b.php')).toBe('b');
    const warns = logger.lines.filter((l) => l.startsWith('warn'));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('Could not set permissions 640');
    expect(warns[0]).toContain('/srv/site/a.php');
  });
});

describe('mode kept on atomic replace (no filePerm)', () => {
  it('without a record: the old mode is read alongside the temp upload and put on the new file', async () => {
    remote.put('/srv/site/run.sh', 'old', undefined, 0o750);
    await writeLocal('run.sh', 'new');
    expect(await up(make(), 'run.sh')).toBe('ok');
    expect(remote.get('/srv/site/run.sh')).toBe('new');
    expect(remote.modeOf('/srv/site/run.sh')).toBe(0o750);
  });

  it('with a record: uses the stat from the overwrite check (no extra stat)', async () => {
    remote.put('/srv/site/cfg.php', 'old', 1000, 0o600);
    await writeLocal('cfg.php', 'new');
    state.set(KEY, 'cfg.php', { remoteSize: 3, remoteMtime: 1000, localSize: 3, localMtime: 0, localHash: sha256Buffer('old'), at: 0 });
    expect(await up(make(), 'cfg.php')).toBe('ok');
    expect(remote.modeOf('/srv/site/cfg.php')).toBe(0o600);
    const statsBeforeRename = remote.calls.slice(0, remote.calls.findIndex((c) => c.startsWith('rename '))).filter((c) => c === 'stat /srv/site/cfg.php');
    expect(statsBeforeRename).toHaveLength(1);
  });

  it('a new file gets the server default and no chmod', async () => {
    await writeLocal('n.txt', 'n');
    expect(await up(make(), 'n.txt')).toBe('ok');
    expect(remote.modeOf('/srv/site/n.txt')).toBe(0o644);
    expect(chmods()).toEqual([]);
  });

  it('a protocol that does not report modes is left alone', async () => {
    const plain = remote as unknown as { reportsMode: boolean };
    Object.defineProperty(plain, 'reportsMode', { value: false });
    remote.put('/srv/site/a.sh', 'old', undefined, 0o700);
    await writeLocal('a.sh', 'new');
    expect(await up(make(), 'a.sh')).toBe('ok');
    expect(chmods()).toEqual([]);
  });
});

describe('dirPerm', () => {
  it('is set on every folder the upload had to create, top first, not on existing ones', async () => {
    await writeLocal('a/b/c.css', 'c');
    expect(await up(make({ dirPerm: 0o750 }), 'a/b/c.css', true)).toBe('ok');
    expect(remote.modeOf('/srv/site/a')).toBe(0o750);
    expect(remote.modeOf('/srv/site/a/b')).toBe(0o750);
    expect(remote.modeOf('/srv/site')).toBe(0o755);
    expect(chmods()).toEqual(['chmod /srv/site/a 750', 'chmod /srv/site/a/b 750']);
  });

  it('is set by mkdirRemote on a new folder only', async () => {
    remote.put('/srv/site/old/.keep', '');
    const ex = make({ dirPerm: 0o700 });
    expect(await ex.run({ kind: 'mkdirRemote', rel: 'fresh/', source: 'sync' })).toBe('ok');
    expect(await ex.run({ kind: 'mkdirRemote', rel: 'old/', source: 'sync' })).toBe('ok');
    expect(remote.modeOf('/srv/site/fresh')).toBe(0o700);
    expect(remote.modeOf('/srv/site/old')).toBe(0o755);
  });

  it('not set -> plain mkdir, no stat walk', async () => {
    await writeLocal('x/y.css', 'y');
    expect(await up(make(), 'x/y.css', true)).toBe('ok');
    expect(remote.calls.filter((c) => c === 'stat /srv/site/x')).toEqual([]);
  });
});
