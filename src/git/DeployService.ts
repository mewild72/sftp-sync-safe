import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  RemoteError,
  type Connection,
  type DeployMarker,
  type GitChange,
  type IgnoreMatcher,
  type Logger,
  type Plan,
  type ResolvedConfig,
} from '../types';
import { joinRemote, toRemote } from '../core/paths';
import { sha256Buffer } from '../core/hash';
import { emptyCounts } from '../core/planUtils';
import type { GitCli } from './GitCli';
import { planFromGitChanges } from './gitPlan';

export interface DeployDeps {
  cfg: ResolvedConfig;
  git: GitCli;
  conn: Connection;
  ignore: IgnoreMatcher;
  logger: Logger;
}

export interface PreparedDeploy {
  plan: Plan;
  target: { sha: string; branch: string };
  live?: DeployMarker;
  problems: string[];
  contentFor: (rel: string) => Promise<string | undefined>;
}

const MARKER_NAME = '.sftp-deploy.json';
const BIG = 100000;
const PARALLEL = 8;

const short = (sha: string): string => sha.slice(0, 7);

/** Git deploy: live marker on the server, deploy/rollback plans, what's live, drift check. */
export class DeployService {
  private useFallbackMarker = false;
  private prefixCache?: Promise<string>;
  private readonly tempDirs: string[] = [];

  constructor(private readonly deps: DeployDeps) {}

  // ------------------------------------------------------------ marker

  /** Where the live marker lives on the server. */
  markerPath(): string {
    const { cfg } = this.deps;
    if (cfg.deploy.markerPath) return joinRemote(cfg.deploy.markerPath);
    if (this.useFallbackMarker) return this.fallbackMarkerPath();
    const root = joinRemote(cfg.remotePath);
    return root === '/' ? '/' + MARKER_NAME : joinRemote(path.posix.dirname(root), MARKER_NAME);
  }

  async readMarker(): Promise<DeployMarker | undefined> {
    const main = this.markerPath();
    const found = await this.readMarkerAt(main);
    if (found || this.deps.cfg.deploy.markerPath || this.useFallbackMarker) return found;
    // An earlier deploy may have had to put it inside remotePath.
    const fb = this.fallbackMarkerPath();
    if (fb === main) return undefined;
    const atFallback = await this.readMarkerAt(fb);
    if (atFallback) this.useFallbackMarker = true;
    return atFallback;
  }

  async writeMarker(m: DeployMarker): Promise<void> {
    const text = JSON.stringify(m, null, 2) + '\n';
    const target = this.markerPath();
    try {
      await this.deps.conn.run((rfs) => rfs.writeText(target, text));
    } catch (err) {
      const canFallBack =
        err instanceof RemoteError &&
        err.code === 'PERMISSION' &&
        !this.deps.cfg.deploy.markerPath &&
        !this.useFallbackMarker &&
        this.fallbackMarkerPath() !== target;
      if (!canFallBack) throw err;
      const fb = this.fallbackMarkerPath();
      this.deps.logger.warn(
        `Can't write the deploy marker to ${target} (permission denied). Wrote it to ${fb} instead; ` +
          `that folder may be public, so set deploy.markerPath to a private place.`,
      );
      await this.deps.conn.run((rfs) => rfs.writeText(fb, text));
      this.useFallbackMarker = true;
    }
  }

  // ------------------------------------------------------------ deploy

  async prepare(targetRef: string, opts: { committedOnly: boolean; rollback?: boolean }): Promise<PreparedDeploy> {
    const { cfg, git } = this.deps;
    const problems: string[] = [];
    const prefix = await this.repoRelPrefix();
    const live = await this.readMarker();
    const liveKnown = live ? await git.hasCommit(live.commit) : false;
    const empty = (title: string): PreparedDeploy => ({
      plan: emptyPlan(title),
      target: { sha: '', branch: '' },
      live,
      problems,
      contentFor: async () => undefined,
    });

    // Pick the target commit.
    let ref = targetRef.trim();
    if (!ref && opts.rollback) {
      if (!live) {
        problems.push('Nothing to roll back: no deploy marker was found on the server.');
        return empty('Roll back');
      }
      if (!liveKnown) {
        problems.push(unknownLive(live.commit));
        return empty('Roll back');
      }
      const parent = await git.parent(live.commit);
      if (!parent) {
        problems.push(`The live commit ${short(live.commit)} is the first commit; there is nothing older to roll back to.`);
        return empty('Roll back');
      }
      ref = parent;
    }
    if (!ref) ref = 'HEAD';
    const sha = await git.resolve(ref);
    if (!sha) {
      problems.push(`Can't find the commit "${ref}".`);
      return empty(opts.rollback ? 'Roll back' : 'Deploy');
    }

    const branches = await git.branchesContaining(sha);
    const branch = await this.pickBranch(ref, branches);
    const headSha = await git.resolve('HEAD');

    // Checks.
    if (!opts.committedOnly && (await git.isDirty())) {
      problems.push('You have uncommitted changes. Commit them, or deploy committed files only.');
    }
    if (cfg.live) {
      const allowed = cfg.deploy.allowedBranches;
      if (!branches.some((b) => allowed.includes(b))) {
        problems.push(
          `Commit ${short(sha)} isn't on an allowed branch (${allowed.join(', ') || 'none set'}). ` +
            'Live deploys only go out from those branches.',
        );
      }
    }
    if (live && !liveKnown) problems.push(unknownLive(live.commit));

    // Build the plan.
    let plan: Plan;
    if (!live) {
      const files = await git.listFiles(sha);
      const changes: GitChange[] = files.map((p) => ({ status: 'A', path: p }));
      plan = planFromGitChanges(cfg, changes, {
        title: 'First deploy',
        subtitle: `${short(sha)}${branch ? ` on ${branch}` : ''}: all tracked files`,
        allowDelete: cfg.deploy.allowDelete,
        ignore: this.deps.ignore,
        repoRelPrefix: prefix,
      });
    } else if (!liveKnown) {
      plan = emptyPlan(opts.rollback ? 'Roll back' : 'Deploy');
    } else {
      const changes = await git.diff(live.commit, sha);
      plan = planFromGitChanges(cfg, changes, {
        title: opts.rollback ? 'Roll back' : 'Deploy',
        subtitle: await this.subtitle(live.commit, sha),
        allowDelete: cfg.deploy.allowDelete,
        ignore: this.deps.ignore,
        repoRelPrefix: prefix,
      });
    }

    // Uploads come from the commit when deploying committed files only, or a commit other than HEAD.
    const fromCommit = opts.committedOnly || sha !== headSha;
    return {
      plan,
      target: { sha, branch },
      live,
      problems,
      contentFor: fromCommit ? this.blobWriter(sha, prefix) : async () => undefined,
    };
  }

  /** Removes temp files written for committed-only uploads. Call after the deploy has run. */
  async dispose(): Promise<void> {
    const dirs = this.tempDirs.splice(0);
    await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => undefined)));
  }

  // ------------------------------------------------------------ status

  async whatsLive(): Promise<{ marker: DeployMarker; subject?: string; behind?: number } | undefined> {
    const marker = await this.readMarker();
    if (!marker) return undefined;
    const { git } = this.deps;
    if (!(await git.hasCommit(marker.commit))) return { marker };
    const [first] = await git.log(undefined, marker.commit, 1);
    const head = await git.resolve('HEAD');
    let behind: number | undefined;
    if (head && (await git.isAncestor(marker.commit, head))) behind = (await git.log(marker.commit, head, BIG)).length;
    return { marker, subject: first?.subject, behind };
  }

  async checkDrift(): Promise<{ changed: string[]; missing: string[]; checked: number; method: 'hash' | 'size' }> {
    const { git, conn, cfg } = this.deps;
    const marker = await this.readMarker();
    if (!marker) throw new Error(`Nothing has been deployed yet: no marker at ${this.markerPath()}.`);
    if (!(await git.hasCommit(marker.commit))) throw new Error(unknownLive(marker.commit));
    const prefix = await this.repoRelPrefix();

    const sizes = await git.blobSizes(marker.commit);
    const files: Array<{ repoPath: string; rel: string; remote: string; size: number }> = [];
    for (const [repoPath, size] of sizes) {
      if (prefix && !repoPath.startsWith(prefix)) continue;
      const rel = repoPath.slice(prefix.length);
      if (!rel || this.deps.ignore.ignores(rel, false)) continue;
      files.push({ repoPath, rel, remote: toRemote(cfg, rel), size });
    }

    const changed: string[] = [];
    const missing: string[] = [];
    const remoteHashes = await conn.run(async (rfs) => (rfs.hashFiles ? rfs.hashFiles(files.map((f) => f.remote)) : undefined));

    if (remoteHashes) {
      await eachLimited(files, PARALLEL, async (f) => {
        const remote = remoteHashes.get(f.remote);
        if (remote === undefined) return void missing.push(f.rel);
        const local = sha256Buffer(await git.showBlob(marker.commit, f.repoPath));
        if (remote.toLowerCase() !== local) changed.push(f.rel);
      });
      return { changed: sorted(changed), missing: sorted(missing), checked: files.length, method: 'hash' };
    }

    await eachLimited(files, PARALLEL, async (f) => {
      const st = await conn.run((rfs) => rfs.stat(f.remote));
      if (!st || st.type === 'dir') return void missing.push(f.rel);
      if (st.size !== f.size) changed.push(f.rel);
    });
    return { changed: sorted(changed), missing: sorted(missing), checked: files.length, method: 'size' };
  }

  // ------------------------------------------------------------ helpers

  /** localRoot relative to the repo root, POSIX, '' or 'sub/'. */
  repoRelPrefix(): Promise<string> {
    this.prefixCache ??= this.computePrefix();
    return this.prefixCache;
  }

  private async computePrefix(): Promise<string> {
    const root = await realOr(path.resolve(await this.deps.git.root()));
    const local = await realOr(path.resolve(this.deps.cfg.localRoot));
    const caseless = process.platform === 'win32';
    const rel = caseless ? path.relative(root.toLowerCase(), local.toLowerCase()) : path.relative(root, local);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`The folder ${this.deps.cfg.localRoot} isn't inside the git repository at ${root}.`);
    }
    if (!rel) return '';
    // Keep the real case of the folder names.
    const tail = local.slice(local.length - rel.length);
    return tail.split(path.sep).join('/') + '/';
  }

  private fallbackMarkerPath(): string {
    return joinRemote(this.deps.cfg.remotePath, MARKER_NAME);
  }

  private async readMarkerAt(p: string): Promise<DeployMarker | undefined> {
    let text: string | undefined;
    try {
      text = await this.deps.conn.run((rfs) => rfs.readText(p));
    } catch (err) {
      if (err instanceof RemoteError && err.code === 'NOT_FOUND') return undefined;
      throw err;
    }
    if (text === undefined || text.trim() === '') return undefined;
    let m: Partial<DeployMarker>;
    try {
      m = JSON.parse(text) as Partial<DeployMarker>;
    } catch {
      throw new Error(`The deploy marker ${p} on the server isn't valid JSON. Fix or delete it, then try again.`);
    }
    if (!m || typeof m.commit !== 'string' || !m.commit) {
      throw new Error(`The deploy marker ${p} on the server has no commit in it. Fix or delete it, then try again.`);
    }
    return { commit: m.commit, branch: String(m.branch ?? ''), by: String(m.by ?? ''), at: String(m.at ?? '') };
  }

  private async pickBranch(ref: string, containing: string[]): Promise<string> {
    if (containing.includes(ref)) return ref;
    const allowed = containing.find((b) => this.deps.cfg.deploy.allowedBranches.includes(b));
    if (allowed) return allowed;
    const current = await this.deps.git.currentBranch();
    if (current && containing.includes(current)) return current;
    return containing[0] ?? current ?? '';
  }

  /** "abc1234..def5678 (3 commits)" or "(rolls back 2 commits)". */
  private async subtitle(from: string, to: string): Promise<string> {
    const { git } = this.deps;
    const range = `${short(from)}..${short(to)}`;
    if (from === to) return `${range} (already live)`;
    if (await git.isAncestor(from, to)) {
      const n = (await git.log(from, to, BIG)).length;
      return `${range} (${n} commit${n === 1 ? '' : 's'})`;
    }
    if (await git.isAncestor(to, from)) {
      const n = (await git.log(to, from, BIG)).length;
      return `${range} (rolls back ${n} commit${n === 1 ? '' : 's'})`;
    }
    return `${range} (different history)`;
  }

  /** contentFor: writes `git show sha:path` to a temp file once per rel and returns its path. */
  private blobWriter(sha: string, prefix: string): (rel: string) => Promise<string | undefined> {
    const cache = new Map<string, Promise<string>>();
    let dir: Promise<string> | undefined;
    const tempDir = (): Promise<string> =>
      (dir ??= fs.mkdtemp(path.join(os.tmpdir(), 'sftp-deploy-')).then((d) => {
        this.tempDirs.push(d);
        return d;
      }));
    return (rel: string) => {
      let p = cache.get(rel);
      if (!p) {
        p = (async () => {
          const data = await this.deps.git.showBlob(sha, prefix + rel);
          const file = path.join(await tempDir(), ...rel.split('/'));
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, data);
          return file;
        })();
        p.catch(() => cache.delete(rel));
        cache.set(rel, p);
      }
      return p;
    };
  }
}

function unknownLive(sha: string): string {
  return `The live commit ${short(sha)} isn't in your local history. Fetch first.`;
}

function emptyPlan(title: string): Plan {
  return { title, direction: 'upload', actions: [], counts: emptyCounts(), needsConfirm: true };
}

function sorted(a: string[]): string[] {
  return a.sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
}

async function realOr(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    return p;
  }
}

async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
