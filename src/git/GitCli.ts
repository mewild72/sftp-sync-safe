import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as os from 'node:os';
import type { GitChange } from '../types';

/** Error from running git, with a plain-words message. */
export class GitError extends Error {
  constructor(message: string, public readonly exitCode?: number, public readonly stderr?: string) {
    super(message);
    this.name = 'GitError';
  }
}

interface ExecResult<T> {
  code: number;
  stdout: T;
  stderr: string;
}

const MAX_BUFFER = 512 * 1024 * 1024;

/** Thin wrapper over the git command line. Runs git without a shell, in one working folder. */
export class GitCli {
  constructor(private readonly gitPath: string, private readonly cwd: string) {}

  /** Repo top folder (git prints it with forward slashes, also on Windows). */
  async root(): Promise<string> {
    return (await this.text(['rev-parse', '--show-toplevel'])).trim();
  }

  async head(): Promise<string> {
    const sha = await this.resolve('HEAD');
    if (!sha) throw new GitError('This repository has no commits yet.');
    return sha;
  }

  /** Current branch name, or undefined when HEAD is detached. */
  async currentBranch(): Promise<string | undefined> {
    const r = await this.exec(['symbolic-ref', '--short', '-q', 'HEAD'], true);
    const name = r.stdout.trim();
    return r.code === 0 && name ? name : undefined;
  }

  /** True when tracked files have uncommitted changes (staged or not). Untracked files don't count. */
  async isDirty(): Promise<boolean> {
    const out = await this.text(['status', '--porcelain=v1', '-z', '--untracked-files=no']);
    return out.length > 0;
  }

  /** Full sha of a commit-ish, or undefined when it doesn't exist. */
  async resolve(ref: string): Promise<string | undefined> {
    const r = await this.exec(['rev-parse', '--verify', '-q', `${ref}^{commit}`], true);
    const sha = r.stdout.trim();
    return r.code === 0 && sha ? sha : undefined;
  }

  async hasCommit(sha: string): Promise<boolean> {
    const r = await this.exec(['cat-file', '-e', `${sha}^{commit}`], true);
    return r.code === 0;
  }

  /** True when a is an ancestor of b (or the same commit). */
  async isAncestor(a: string, b: string): Promise<boolean> {
    const r = await this.exec(['merge-base', '--is-ancestor', a, b], true);
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    throw this.failure(['merge-base', '--is-ancestor', a, b], r);
  }

  /** Local branches that contain the commit. */
  async branchesContaining(sha: string): Promise<string[]> {
    const out = await this.text(['branch', '--format=%(refname:short)', '--contains', sha]);
    return out.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  /** Changes between two commits, renames detected. Submodules are left out. */
  async diff(from: string, to: string): Promise<GitChange[]> {
    const out = await this.text(['diff', '--name-status', '-M', '-z', '--no-color', '--ignore-submodules=all', from, to]);
    return GitCli.parseNameStatus(out);
  }

  /** Commits reachable from `to` but not `from`, newest first. */
  async log(from: string | undefined, to: string, max = 50): Promise<Array<{ sha: string; subject: string }>> {
    const range = from ? `${from}..${to}` : to;
    const out = await this.text(['log', `--max-count=${max}`, '--format=%H%x09%s', range, '--']);
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf('\t');
        return tab < 0 ? { sha: line, subject: '' } : { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
      });
  }

  /** All files (blobs) tracked at a commit, POSIX paths from the repo root. */
  async listFiles(commit: string): Promise<string[]> {
    return [...(await this.blobSizes(commit)).keys()];
  }

  /** Extra (not in the contract): size in bytes of every file tracked at a commit. */
  async blobSizes(commit: string): Promise<Map<string, number>> {
    const out = await this.text(['ls-tree', '-r', '-l', '-z', '--full-tree', commit]);
    const map = new Map<string, number>();
    for (const rec of out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      if (tab < 0) continue;
      const meta = rec.slice(0, tab).trim().split(/\s+/);
      // meta = [mode, type, object, size]; skip submodules ("commit") and trees.
      if (meta[1] !== 'blob') continue;
      map.set(rec.slice(tab + 1), Number(meta[3]) || 0);
    }
    return map;
  }

  /** Raw bytes of a file at a commit. */
  async showBlob(commit: string, path: string): Promise<Buffer> {
    const args = ['cat-file', 'blob', `${commit}:${path}`];
    const r = await this.execBuffer(args);
    if (r.code !== 0) throw new GitError(`Can't read ${path} at commit ${commit.slice(0, 7)}: ${firstLine(r.stderr)}`, r.code, r.stderr);
    return r.stdout;
  }

  /** First parent of a commit, or undefined for the first commit. */
  async parent(sha: string): Promise<string | undefined> {
    return this.resolve(`${sha}^1`);
  }

  /** user.name from git config, else the OS user name. */
  async userName(): Promise<string> {
    const r = await this.exec(['config', 'user.name'], true);
    const name = r.stdout.trim();
    if (r.code === 0 && name) return name;
    try {
      return os.userInfo().username;
    } catch {
      return 'unknown';
    }
  }

  async fetch(): Promise<void> {
    await this.text(['fetch', '--quiet']);
  }

  /** Uncommitted changes vs HEAD, including untracked files. */
  async workingChanges(): Promise<GitChange[]> {
    const out = await this.text(['status', '--porcelain=v1', '-z', '-uall']);
    return GitCli.parsePorcelain(out);
  }

  // ------------------------------------------------------------ parsing (static, pure)

  /** Parses `git diff --name-status -z` output. C counts as A, T as M. */
  static parseNameStatus(out: string): GitChange[] {
    const t = out.split('\0');
    const changes: GitChange[] = [];
    let i = 0;
    while (i < t.length) {
      const code = t[i++];
      if (!code) continue;
      const kind = code[0];
      if (kind === 'R' || kind === 'C') {
        const oldPath = t[i++];
        const path = t[i++];
        if (path === undefined) break;
        changes.push(kind === 'R' ? { status: 'R', path, oldPath } : { status: 'A', path });
        continue;
      }
      const path = t[i++];
      if (path === undefined) break;
      if (kind === 'A') changes.push({ status: 'A', path });
      else if (kind === 'D') changes.push({ status: 'D', path });
      else if (kind === 'M' || kind === 'T') changes.push({ status: 'M', path });
      // U (unmerged) and X (unknown) are skipped.
    }
    return changes;
  }

  /** Parses `git status --porcelain=v1 -z` output into changes vs HEAD. */
  static parsePorcelain(out: string): GitChange[] {
    const t = out.split('\0');
    const changes: GitChange[] = [];
    let i = 0;
    while (i < t.length) {
      const rec = t[i++];
      if (!rec || rec.length < 4) continue;
      const x = rec[0];
      const y = rec[1];
      const path = rec.slice(3);
      // Renames and copies carry the source path as the next field.
      const oldPath = x === 'R' || x === 'C' ? t[i++] : undefined;
      if (x === '?' && y === '?') changes.push({ status: 'A', path });
      else if (x === '!') continue;
      else if (x === 'A' && y === 'D') continue; // added then removed: nothing vs HEAD
      else if (x === 'R') {
        if (y === 'D') changes.push({ status: 'D', path: oldPath ?? path });
        else changes.push({ status: 'R', path, oldPath });
      } else if (x === 'C') {
        if (y !== 'D') changes.push({ status: 'A', path });
      } else if (x === 'D' || y === 'D') changes.push({ status: 'D', path });
      else if (x === 'A') changes.push({ status: 'A', path });
      else changes.push({ status: 'M', path });
    }
    return changes;
  }

  // ------------------------------------------------------------ process helpers

  private async text(args: string[]): Promise<string> {
    const r = await this.exec(args, false);
    return r.stdout;
  }

  /** Runs git; when allowFail, a non-zero exit is returned instead of thrown. */
  private exec(args: string[], allowFail: boolean): Promise<ExecResult<string>> {
    return new Promise((resolve, reject) => {
      execFile(this.gitPath, ['-c', 'core.quotepath=false', ...args], this.options('utf8'), (err, stdout, stderr) => {
        const r = { code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
        if (!err) return resolve(r);
        const spawnErr = this.spawnError(err);
        if (spawnErr) return reject(spawnErr);
        r.code = typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1;
        if (allowFail && !isNotRepo(r.stderr)) return resolve(r);
        reject(this.failure(args, r));
      });
    });
  }

  private execBuffer(args: string[]): Promise<ExecResult<Buffer>> {
    return new Promise((resolve, reject) => {
      execFile(this.gitPath, args, this.options('buffer'), (err, stdout, stderr) => {
        const r = { code: 0, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ''), stderr: String(stderr ?? '') };
        if (!err) return resolve(r);
        const spawnErr = this.spawnError(err);
        if (spawnErr) return reject(spawnErr);
        if (isNotRepo(r.stderr)) return reject(this.failure(args, r));
        r.code = typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1;
        resolve(r);
      });
    });
  }

  private options(encoding: 'utf8' | 'buffer') {
    return {
      cwd: this.cwd,
      encoding,
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
      // English messages so we can recognise "not a git repository".
      env: { ...process.env, LC_ALL: 'C', LANG: 'C', GIT_TERMINAL_PROMPT: '0' },
    } as const;
  }

  /** Errors where git didn't run at all. */
  private spawnError(err: Error): GitError | undefined {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      if (!existsSync(this.cwd)) return new GitError(`Folder not found: ${this.cwd}`);
      return new GitError(`Git wasn't found ("${this.gitPath}"). Install git, or set git.path in VS Code settings.`);
    }
    if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return new GitError('Git output was too large to read.');
    if (typeof code === 'string') return new GitError(`Couldn't run git: ${err.message}`);
    return undefined;
  }

  private failure(args: string[], r: ExecResult<unknown>): GitError {
    if (isNotRepo(r.stderr)) return new GitError(`${this.cwd} isn't inside a git repository.`, r.code, r.stderr);
    return new GitError(`git ${args[0]} failed: ${firstLine(r.stderr) || `exit code ${r.code}`}`, r.code, r.stderr);
  }
}

function isNotRepo(stderr: string): boolean {
  return /not a git repository/i.test(stderr);
}

function firstLine(s: string): string {
  return s.trim().split(/\r?\n/)[0] ?? '';
}
