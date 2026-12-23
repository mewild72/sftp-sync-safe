import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitCli, GitError } from '../../../src/git/GitCli';
import { TempRepo } from './tempRepo';

describe('GitCli parsing', () => {
  it('parses name-status output with renames, copies and type changes', () => {
    const out = ['M', 'a.txt', 'A', 'dir/new file.txt', 'D', 'old.txt', 'R087', 'x/from.txt', 'x/to.txt', 'C100', 'src.txt', 'copy.txt', 'T', 'link', ''].join('\0');
    expect(GitCli.parseNameStatus(out)).toEqual([
      { status: 'M', path: 'a.txt' },
      { status: 'A', path: 'dir/new file.txt' },
      { status: 'D', path: 'old.txt' },
      { status: 'R', path: 'x/to.txt', oldPath: 'x/from.txt' },
      { status: 'A', path: 'copy.txt' },
      { status: 'M', path: 'link' },
    ]);
  });

  it('parses porcelain v1 -z output', () => {
    const out = [' M mod.txt', '?? new dir/u.txt', 'D  gone.txt', 'R  to.txt', 'from.txt', 'A  added.txt', 'AD temp.txt', ''].join('\0');
    expect(GitCli.parsePorcelain(out)).toEqual([
      { status: 'M', path: 'mod.txt' },
      { status: 'A', path: 'new dir/u.txt' },
      { status: 'D', path: 'gone.txt' },
      { status: 'R', path: 'to.txt', oldPath: 'from.txt' },
      { status: 'A', path: 'added.txt' },
    ]);
  });
});

describe('GitCli on a real repo', () => {
  let repo: TempRepo;
  let git: GitCli;
  beforeEach(() => {
    repo = new TempRepo();
    git = new GitCli('git', repo.dir);
  });
  afterEach(() => repo.cleanup());

  it('diffs adds, edits, deletes and renames, including paths with spaces and non-ASCII', async () => {
    repo.write('keep.txt', 'one\n');
    repo.write('to delete.txt', 'bye\n');
    repo.write('docs/long name.md', 'a fairly long file so rename detection works well\n'.repeat(20));
    const c1 = repo.commit('first');
    repo.write('keep.txt', 'two\n');
    repo.remove('to delete.txt');
    repo.git('mv', 'docs/long name.md', 'docs/renamed é file.md');
    repo.write('new/añadido.txt', 'hi\n');
    const c2 = repo.commit('second');

    const changes = await git.diff(c1, c2);
    expect(changes).toEqual(
      expect.arrayContaining([
        { status: 'M', path: 'keep.txt' },
        { status: 'D', path: 'to delete.txt' },
        { status: 'R', path: 'docs/renamed é file.md', oldPath: 'docs/long name.md' },
        { status: 'A', path: 'new/añadido.txt' },
      ]),
    );
    expect(changes).toHaveLength(4);
  });

  it('reads commits, files, blobs and branches', async () => {
    repo.write('a.txt', 'A\n');
    const c1 = repo.commit('first');
    repo.write('sub/b b.bin', Buffer.from([0, 1, 2, 255]));
    const c2 = repo.commit('second\twith tab');

    expect(await git.head()).toBe(c2);
    expect(await git.resolve('HEAD~1')).toBe(c1);
    expect(await git.resolve('nope')).toBeUndefined();
    expect(await git.hasCommit(c1)).toBe(true);
    expect(await git.hasCommit('1234567890123456789012345678901234567890')).toBe(false);
    expect(await git.parent(c2)).toBe(c1);
    expect(await git.parent(c1)).toBeUndefined();
    expect(await git.isAncestor(c1, c2)).toBe(true);
    expect(await git.isAncestor(c2, c1)).toBe(false);
    expect(await git.currentBranch()).toBe('master');
    expect(await git.branchesContaining(c1)).toEqual(['master']);
    expect((await git.listFiles(c2)).sort()).toEqual(['a.txt', 'sub/b b.bin']);
    expect(await git.listFiles(c1)).toEqual(['a.txt']);
    expect((await git.blobSizes(c2)).get('sub/b b.bin')).toBe(4);
    expect(await git.showBlob(c2, 'sub/b b.bin')).toEqual(Buffer.from([0, 1, 2, 255]));
    await expect(git.showBlob(c1, 'sub/b b.bin')).rejects.toThrow(/Can't read sub\/b b.bin/);
    expect(await git.log(c1, c2)).toEqual([{ sha: c2, subject: 'second\twith tab' }]);
    expect((await git.log(undefined, c2)).map((c) => c.sha)).toEqual([c2, c1]);
    expect(await git.log(undefined, c2, 1)).toHaveLength(1);
    expect(await git.userName()).toBe('Test User');
    expect(await git.root()).toBe(repo.dir.replace(/\\/g, '/'));

    repo.git('checkout', '-q', '--detach', c1);
    expect(await git.currentBranch()).toBeUndefined();
  });

  it('reports dirty state and working changes', async () => {
    repo.write('a.txt', 'A\n');
    repo.write('b.txt', 'B\n');
    repo.commit('first');
    expect(await git.isDirty()).toBe(false);
    repo.write('untracked dir/u.txt', 'u');
    expect(await git.isDirty()).toBe(false); // untracked only
    repo.write('a.txt', 'changed\n');
    repo.remove('b.txt');
    expect(await git.isDirty()).toBe(true);
    const wc = await git.workingChanges();
    expect(wc).toEqual(
      expect.arrayContaining([
        { status: 'M', path: 'a.txt' },
        { status: 'D', path: 'b.txt' },
        { status: 'A', path: 'untracked dir/u.txt' },
      ]),
    );
    expect(wc).toHaveLength(3);
  });

  it('gives clear errors', async () => {
    const notRepo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-git-norepo-')));
    try {
      const g = new GitCli('git', notRepo);
      await expect(g.root()).rejects.toThrow(/isn't inside a git repository/);
      await expect(g.resolve('HEAD')).rejects.toThrow(/isn't inside a git repository/);
    } finally {
      fs.rmSync(notRepo, { recursive: true, force: true });
    }
    const missing = new GitCli(path.join(repo.dir, 'no-such-git.exe'), repo.dir);
    await expect(missing.head()).rejects.toThrow(GitError);
    await expect(missing.head()).rejects.toThrow(/Git wasn't found/);
    await expect(git.head()).rejects.toThrow(/no commits yet/);
  });
});
