import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DeployService } from '../../../src/git/DeployService';
import { GitCli } from '../../../src/git/GitCli';
import { RemoteError, type IgnoreMatcher, type ResolvedConfig } from '../../../src/types';
import { makeConfig } from '../../helpers/config';
import { FakeConnection, MemoryRemoteFs } from '../../helpers/MemoryRemoteFs';
import { MemoryLogger } from '../../helpers/fakes';
import { TempRepo } from './tempRepo';

const ignore: IgnoreMatcher = { ignores: (rel) => rel.startsWith('.vscode/') || rel === 'secret.txt' };

describe('DeployService', () => {
  let repo: TempRepo;
  let remote: MemoryRemoteFs;
  let logger: MemoryLogger;
  let services: DeployService[];

  beforeEach(() => {
    repo = new TempRepo();
    remote = new MemoryRemoteFs();
    remote.put('/srv/site/.keep', '');
    logger = new MemoryLogger();
    services = [];
  });
  afterEach(async () => {
    for (const s of services) await s.dispose();
    repo.cleanup();
  });

  function service(over: Partial<ResolvedConfig> = {}, sub = 'site'): DeployService {
    const localRoot = path.join(repo.dir, sub);
    const cfg = makeConfig({ localRoot, remotePath: '/srv/site', ...over });
    const s = new DeployService({ cfg, git: new GitCli('git', localRoot), conn: new FakeConnection(remote), ignore, logger });
    services.push(s);
    return s;
  }

  function marker(commit: string): void {
    remote.put('/srv/.sftp-deploy.json', JSON.stringify({ commit, branch: 'master', by: 'x', at: '2026-01-01T00:00:00Z' }));
  }

  /** Base history: c1 (3 files), c2 (edit, delete, rename, add). */
  function history(): { c1: string; c2: string } {
    repo.write('README.md', 'outside the site folder\n');
    repo.write('site/index.php', '<?php echo 1;\n');
    repo.write('site/old page.php', 'old\n');
    repo.write('site/lib/long.php', '<?php // a long enough file for rename detection\n'.repeat(20));
    repo.write('site/secret.txt', 'ignored\n');
    const c1 = repo.commit('first');
    repo.write('site/index.php', '<?php echo 2;\n');
    repo.remove('site/old page.php');
    repo.git('mv', 'site/lib/long.php', 'site/lib/renamed long.php');
    repo.write('site/new.php', 'new\n');
    repo.write('README.md', 'changed outside\n');
    const c2 = repo.commit('second');
    return { c1, c2 };
  }

  describe('marker', () => {
    it('lives one folder above remotePath, or at deploy.markerPath, or at / for a root remotePath', () => {
      expect(service().markerPath()).toBe('/srv/.sftp-deploy.json');
      expect(service({ remotePath: '/srv/site/' }).markerPath()).toBe('/srv/.sftp-deploy.json');
      expect(service({ remotePath: '/' }).markerPath()).toBe('/.sftp-deploy.json');
      expect(service({ remotePath: '/site' }).markerPath()).toBe('/.sftp-deploy.json');
      expect(service({ deploy: { allowedBranches: ['master'], allowDelete: false, markerPath: '/private/m.json' } }).markerPath()).toBe('/private/m.json');
    });

    it('writes and reads the marker', async () => {
      const s = service();
      expect(await s.readMarker()).toBeUndefined();
      const m = { commit: 'abc', branch: 'master', by: 'me', at: '2026-01-01T00:00:00Z' };
      await s.writeMarker(m);
      expect(JSON.parse(remote.get('/srv/.sftp-deploy.json')!)).toEqual(m);
      expect(await s.readMarker()).toEqual(m);
    });

    it('falls back to remotePath when the parent folder is not writable, and remembers it', async () => {
      const s = service();
      remote.failOn.set('/srv/.sftp-deploy.json', new RemoteError('PERMISSION', 'denied'));
      const m = { commit: 'abc', branch: 'master', by: 'me', at: 'now' };
      await s.writeMarker(m);
      expect(remote.get('/srv/site/.sftp-deploy.json')).toBeDefined();
      expect(remote.get('/srv/.sftp-deploy.json')).toBeUndefined();
      expect(logger.lines.some((l) => l.startsWith('warn') && l.includes('/srv/site/.sftp-deploy.json'))).toBe(true);
      expect(s.markerPath()).toBe('/srv/site/.sftp-deploy.json');
      expect(await s.readMarker()).toEqual(m);
      // A new session finds the fallback marker too.
      const fresh = service();
      expect(await fresh.readMarker()).toEqual(m);
      expect(fresh.markerPath()).toBe('/srv/site/.sftp-deploy.json');
    });

    it('does not fall back when deploy.markerPath is set', async () => {
      const s = service({ deploy: { allowedBranches: ['master'], allowDelete: false, markerPath: '/p/m.json' } });
      remote.failOn.set('/p/m.json', new RemoteError('PERMISSION', 'denied'));
      await expect(s.writeMarker({ commit: 'a', branch: 'b', by: 'c', at: 'd' })).rejects.toThrow('denied');
    });

    it('rejects a broken marker in plain words', async () => {
      remote.put('/srv/.sftp-deploy.json', '{ not json');
      await expect(service().readMarker()).rejects.toThrow(/isn't valid JSON/);
    });
  });

  describe('prepare', () => {
    it('plans a first deploy of all tracked files under localRoot', async () => {
      const { c2 } = history();
      const r = await service().prepare('', { committedOnly: false });
      expect(r.problems).toEqual([]);
      expect(r.live).toBeUndefined();
      expect(r.target).toEqual({ sha: c2, branch: 'master' });
      expect(r.plan.title).toBe('First deploy');
      expect(r.plan.needsConfirm).toBe(true);
      expect(r.plan.actions.map((a) => [a.kind, a.rel, a.checked]).sort()).toEqual([
        ['upload', 'index.php', true],
        ['upload', 'lib/renamed long.php', true],
        ['upload', 'new.php', true],
      ]);
      expect(await r.contentFor('index.php')).toBeUndefined(); // working copy is used
    });

    it('plans a diff from the live commit with renames and listed deletes', async () => {
      const { c1, c2 } = history();
      marker(c1);
      const r = await service().prepare('HEAD', { committedOnly: false });
      expect(r.problems).toEqual([]);
      expect(r.live?.commit).toBe(c1);
      expect(r.plan.title).toBe('Deploy');
      expect(r.plan.subtitle).toBe(`${c1.slice(0, 7)}..${c2.slice(0, 7)} (1 commit)`);
      const view = r.plan.actions.map((a) => [a.kind, a.rel, a.checked]);
      expect(view).toEqual(
        expect.arrayContaining([
          ['upload', 'index.php', true],
          ['upload', 'new.php', true],
          ['upload', 'lib/renamed long.php', true],
          ['deleteRemote', 'lib/long.php', false],
          ['deleteRemote', 'old page.php', false],
        ]),
      );
      expect(view).toHaveLength(5);
      expect(r.plan.actions.find((a) => a.rel === 'lib/renamed long.php')?.reason).toBe('renamed from lib/long.php');
    });

    it('works when localRoot is the repo root', async () => {
      const { c1 } = history();
      marker(c1);
      const r = await service({}, '').prepare('', { committedOnly: false });
      expect(r.plan.actions.map((a) => a.rel)).toContain('README.md');
      expect(r.plan.actions.map((a) => a.rel)).toContain('site/index.php');
    });

    it('stops on uncommitted changes unless deploying committed files only', async () => {
      const { c1 } = history();
      marker(c1);
      repo.write('site/index.php', 'dirty\n');
      const s = service();
      const dirty = await s.prepare('', { committedOnly: false });
      expect(dirty.problems).toEqual(['You have uncommitted changes. Commit them, or deploy committed files only.']);

      const clean = await s.prepare('', { committedOnly: true });
      expect(clean.problems).toEqual([]);
      const file = await clean.contentFor('index.php');
      expect(file).toBeDefined();
      expect(fs.readFileSync(file!, 'utf8')).toBe('<?php echo 2;\n');
      expect(await clean.contentFor('index.php')).toBe(file); // cached
      const spaced = await clean.contentFor('lib/renamed long.php');
      expect(fs.readFileSync(spaced!, 'utf8')).toContain('rename detection');
      await s.dispose();
      expect(fs.existsSync(file!)).toBe(false);
    });

    it('blocks a live deploy from a branch that is not allowed', async () => {
      const { c1 } = history();
      marker(c1);
      repo.git('checkout', '-q', '-b', 'feature');
      repo.write('site/f.php', 'f\n');
      const f = repo.commit('feature work');
      const live = service({ live: true });
      const r = await live.prepare('', { committedOnly: false });
      expect(r.target).toEqual({ sha: f, branch: 'feature' });
      expect(r.problems).toEqual([`Commit ${f.slice(0, 7)} isn't on an allowed branch (master). Live deploys only go out from those branches.`]);
      // Master's tip is fine, and so is a non-live profile from any branch.
      expect((await live.prepare('master', { committedOnly: false })).problems).toEqual([]);
      expect((await service().prepare('', { committedOnly: false })).problems).toEqual([]);
    });

    it('asks to fetch when the live commit is unknown locally', async () => {
      history();
      marker('0123456789abcdef0123456789abcdef01234567');
      const r = await service().prepare('', { committedOnly: false });
      expect(r.problems).toEqual(["The live commit 0123456 isn't in your local history. Fetch first."]);
      expect(r.plan.actions).toEqual([]);
    });

    it('reports an unknown target', async () => {
      history();
      const r = await service().prepare('no-such-branch', { committedOnly: false });
      expect(r.problems).toEqual(['Can\'t find the commit "no-such-branch".']);
    });

    it('rolls back to the parent of the live commit, uploading file content from that commit', async () => {
      const { c1, c2 } = history();
      marker(c2);
      const s = service();
      const r = await s.prepare('', { committedOnly: false, rollback: true });
      expect(r.problems).toEqual([]);
      expect(r.target.sha).toBe(c1);
      expect(r.plan.title).toBe('Roll back');
      expect(r.plan.subtitle).toBe(`${c2.slice(0, 7)}..${c1.slice(0, 7)} (rolls back 1 commit)`);
      const view = r.plan.actions.map((a) => [a.kind, a.rel]);
      expect(view).toEqual(
        expect.arrayContaining([
          ['upload', 'index.php'],
          ['upload', 'old page.php'],
          ['upload', 'lib/long.php'],
          ['deleteRemote', 'lib/renamed long.php'],
          ['deleteRemote', 'new.php'],
        ]),
      );
      // Target isn't HEAD, so the working copy must not be uploaded.
      const file = await r.contentFor('index.php');
      expect(fs.readFileSync(file!, 'utf8')).toBe('<?php echo 1;\n');
    });

    it('rolls back to a chosen commit, and explains when there is nothing to roll back to', async () => {
      const { c1, c2 } = history();
      const s = service();
      expect((await s.prepare('', { committedOnly: false, rollback: true })).problems[0]).toMatch(/no deploy marker/);
      marker(c1);
      const first = await s.prepare('', { committedOnly: false, rollback: true });
      expect(first.problems[0]).toMatch(/first commit/);
      marker(c2);
      const chosen = await s.prepare(c1, { committedOnly: false, rollback: true });
      expect(chosen.target.sha).toBe(c1);
      expect(chosen.problems).toEqual([]);
    });
  });

  describe('whatsLive', () => {
    it('returns undefined with no marker, else the marker, subject and commits behind', async () => {
      const { c1 } = history();
      const s = service();
      expect(await s.whatsLive()).toBeUndefined();
      marker(c1);
      repo.write('site/x.php', 'x\n');
      repo.commit('third');
      const w = await s.whatsLive();
      expect(w?.marker.commit).toBe(c1);
      expect(w?.subject).toBe('first');
      expect(w?.behind).toBe(2);
    });

    it('returns only the marker when the commit is unknown', async () => {
      history();
      marker('0123456789abcdef0123456789abcdef01234567');
      const w = await service().whatsLive();
      expect(w).toEqual({ marker: expect.objectContaining({ commit: '0123456789abcdef0123456789abcdef01234567' }) });
    });
  });

  describe('checkDrift', () => {
    function deployC2(): string {
      const { c2 } = history();
      marker(c2);
      remote.put('/srv/site/index.php', '<?php echo 2;\n');
      remote.put('/srv/site/new.php', 'new\n');
      remote.put('/srv/site/lib/renamed long.php', fs.readFileSync(path.join(repo.dir, 'site/lib/renamed long.php')));
      return c2;
    }

    it('compares server hashes with the live commit', async () => {
      deployC2();
      const s = service();
      expect(await s.checkDrift()).toEqual({ changed: [], missing: [], checked: 3, method: 'hash' });
      remote.put('/srv/site/index.php', '<?php echo 3;\n'); // same size, different content
      remote.nodes.delete('/srv/site/new.php');
      expect(await s.checkDrift()).toEqual({ changed: ['index.php'], missing: ['new.php'], checked: 3, method: 'hash' });
    });

    it('falls back to sizes when the server cannot hash', async () => {
      deployC2();
      remote.hashSupported = false;
      const s = service();
      remote.put('/srv/site/index.php', '<?php echo 3;\n'); // same size: not detectable by size
      remote.put('/srv/site/new.php', 'new and longer\n');
      remote.nodes.delete('/srv/site/lib/renamed long.php');
      expect(await s.checkDrift()).toEqual({ changed: ['new.php'], missing: ['lib/renamed long.php'], checked: 3, method: 'size' });
    });

    it('needs a marker', async () => {
      history();
      await expect(service().checkDrift()).rejects.toThrow(/Nothing has been deployed yet/);
    });
  });

  it('rejects a localRoot outside the repo', async () => {
    history();
    const s = new DeployService({
      cfg: makeConfig({ localRoot: path.dirname(repo.dir) }),
      git: new GitCli('git', repo.dir),
      conn: new FakeConnection(remote),
      ignore,
      logger,
    });
    await expect(s.repoRelPrefix()).rejects.toThrow(/isn't inside the git repository/);
  });
});
