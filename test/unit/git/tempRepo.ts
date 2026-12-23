import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** A throwaway git repo under os.tmpdir() with local-only config. */
export class TempRepo {
  readonly dir: string;

  constructor() {
    this.dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-git-test-')));
    this.git('init', '-q', '-b', 'master');
    this.git('config', 'user.name', 'Test User');
    this.git('config', 'user.email', 'test@example.invalid');
    this.git('config', 'commit.gpgsign', 'false');
    this.git('config', 'core.autocrlf', 'false');
  }

  git(...args: string[]): string {
    return execFileSync('git', args, { cwd: this.dir, encoding: 'utf8', windowsHide: true });
  }

  write(rel: string, content: string | Buffer): void {
    const abs = path.join(this.dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }

  remove(rel: string): void {
    fs.rmSync(path.join(this.dir, ...rel.split('/')));
  }

  /** Stages everything and commits; returns the new sha. */
  commit(message: string): string {
    this.git('add', '-A');
    this.git('commit', '-q', '-m', message);
    return this.git('rev-parse', 'HEAD').trim();
  }

  cleanup(): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
