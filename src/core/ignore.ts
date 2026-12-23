import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import ignore from 'ignore';
import type { IgnoreMatcher, Logger, ResolvedConfig } from '../types';
import { normalizeRel } from './paths';

/** Files the extension never transfers, whatever the settings say. */
export const ALWAYS_IGNORED = [
  '.vscode/sftp.json',
  '.vscode/sftp-state.json',
  '.vscode/sftp-history.jsonl',
  '.git',
  // Leftovers of interrupted atomic transfers (`.<name>.sftp-tmp-<random>`).
  '.*.sftp-tmp-*',
  // Git deploy marker (any folder) and clock probe files.
  '.sftp-deploy.json',
  '.sftp-clock-*',
];

/** Matcher over one `ignore` instance. Paths outside the root are never ignored. */
class GitStyleMatcher implements IgnoreMatcher {
  constructor(private readonly ig: ignore.Ignore) {}

  ignores(rel: string, isDir: boolean): boolean {
    let r = normalizeRel(rel).replace(/\/+$/, '');
    if (r === '' || r === '..' || r.startsWith('../')) return false;
    if (isDir) r += '/';
    try {
      return this.ig.ignores(r);
    } catch {
      return false;
    }
  }
}

export class IgnoreRules {
  /**
   * Builds the three matchers for a profile:
   * base = always-ignored + cfg.ignore + lines of cfg.ignoreFile; upload/download add their own lists.
   * A missing or unreadable ignoreFile is logged as a warning and skipped.
   */
  static async create(
    cfg: Pick<ResolvedConfig, 'localRoot' | 'ignore' | 'ignoreFile' | 'uploadIgnore' | 'downloadIgnore'>,
    logger?: Logger,
  ): Promise<{ upload: IgnoreMatcher; download: IgnoreMatcher; base: IgnoreMatcher }> {
    const base = [...ALWAYS_IGNORED, ...IgnoreRules.clean(cfg.ignore ?? [])];
    if (cfg.ignoreFile) base.push(...(await IgnoreRules.readIgnoreFile(cfg.localRoot, cfg.ignoreFile, logger)));
    const make = (extra: string[]) => new GitStyleMatcher(ignore().add([...base, ...IgnoreRules.clean(extra)]));
    return {
      base: make([]),
      upload: make(cfg.uploadIgnore ?? []),
      download: make(cfg.downloadIgnore ?? []),
    };
  }

  /** A matcher over just these gitignore-style patterns (e.g. remoteExplorer.filesExclude). */
  static matcher(patterns: string[]): IgnoreMatcher {
    return new GitStyleMatcher(ignore().add(IgnoreRules.clean(patterns)));
  }

  /** Old configs sometimes write Windows separators; gitignore wants '/'. Blank entries are dropped. */
  private static clean(patterns: string[]): string[] {
    return patterns.filter((p) => typeof p === 'string' && p.trim() !== '').map((p) => p.replace(/\\/g, '/'));
  }

  private static async readIgnoreFile(localRoot: string, ignoreFile: string, logger?: Logger): Promise<string[]> {
    const abs = path.isAbsolute(ignoreFile) ? ignoreFile : path.resolve(localRoot, ignoreFile);
    try {
      const text = await fs.readFile(abs, 'utf8');
      return text
        .replace(/^\uFEFF/, '')
        .split(/\r?\n/)
        .filter((l) => l.trim() !== '' && !l.startsWith('#'));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const why = code === 'ENOENT' ? 'not found' : `can't be read (${code ?? 'error'})`;
      logger?.warn(`Ignore file ${abs} ${why}; using the other ignore rules only.`);
      return [];
    }
  }
}
