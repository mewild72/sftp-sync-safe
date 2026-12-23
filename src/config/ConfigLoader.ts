import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import type { ConfigError, Logger, ProfileMemory, ResolvedConfig } from '../types';
import { lineOf, parseJsonc } from './jsonc';
import { defaultProfileOf, listProfiles, validateAndResolve } from './schema';

/** Path containment with the platform's case rules (case-insensitive on Windows). */
export class PathContainment {
  constructor(private readonly caseless = process.platform === 'win32') {}

  /** Length of root when abs is root or inside it, else -1. */
  depthMatch(root: string, abs: string): number {
    const r = this.norm(root);
    const a = this.norm(abs);
    if (a === r) return r.length;
    const prefix = r.endsWith(path.sep) ? r : r + path.sep;
    return a.startsWith(prefix) ? r.length : -1;
  }

  same(a: string, b: string): boolean {
    return this.norm(a) === this.norm(b);
  }

  private norm(p: string): string {
    const n = path.resolve(p);
    return this.caseless ? n.toLowerCase() : n;
  }
}

/** One config object as it stands in a file, kept so profiles can be switched without re-reading. */
interface RawEntry {
  configPath: string;
  configIndex: number;
  workspaceRoot: string;
  text: string;
  raw: unknown;
}

export class ConfigLoader {
  private entries: RawEntry[] = [];
  private resolved: ResolvedConfig[] = [];

  constructor(
    private readonly workspaceRoots: string[],
    private readonly memory: ProfileMemory,
    private readonly logger: Logger,
    private readonly containment = new PathContainment(),
  ) {}

  static profileKey(cfg: ResolvedConfig): string {
    return `${cfg.configPath}#${cfg.configIndex}#${cfg.profile ?? ''}`;
  }

  get configs(): ResolvedConfig[] {
    return this.resolved;
  }

  /** Reads `<root>/.vscode/sftp.json` of every workspace root. Missing files are skipped. */
  async load(): Promise<{ configs: ResolvedConfig[]; errors: ConfigError[] }> {
    const entries: RawEntry[] = [];
    const configs: ResolvedConfig[] = [];
    const errors: ConfigError[] = [];
    const seen = new Set<string>();

    for (const root of this.workspaceRoots) {
      const workspaceRoot = path.resolve(root);
      const configPath = path.join(workspaceRoot, '.vscode', 'sftp.json');
      if ([...seen].some((p) => this.containment.same(p, configPath))) continue;
      seen.add(configPath);

      const text = await this.readText(configPath, errors);
      if (text === undefined) continue;
      const parsed = parseJsonc(text);
      if (parsed.error) {
        errors.push({ file: configPath, line: lineOf(text, parsed.error.offset), key: '', message: parsed.error.message });
        continue;
      }
      const list = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
      list.forEach((raw, configIndex) => entries.push({ configPath, configIndex, workspaceRoot, text, raw }));
    }

    for (const entry of entries) {
      const r = this.resolve(entry);
      if (r.config) configs.push(r.config);
      errors.push(...r.errors);
    }

    this.entries = entries;
    this.resolved = configs;
    return { configs, errors };
  }

  /** The config whose localRoot holds the path; the deepest localRoot wins. */
  findFor(localAbsPath: string): ResolvedConfig | undefined {
    let best: ResolvedConfig | undefined;
    let bestLen = -1;
    for (const cfg of this.resolved) {
      const len = this.containment.depthMatch(cfg.localRoot, localAbsPath);
      if (len > bestLen) { best = cfg; bestLen = len; }
    }
    return best;
  }

  profilesOf(configPath: string, configIndex: number): string[] {
    const e = this.entry(configPath, configIndex);
    return e ? listProfiles(e.raw) : [];
  }

  /** Remembered profile if it still exists, else defaultProfile, else undefined. */
  activeProfile(configPath: string, configIndex: number): string | undefined {
    const e = this.entry(configPath, configIndex);
    return e ? this.pickProfile(e) : undefined;
  }

  /** Remembers the profile and re-reads the configs. */
  async setActiveProfile(configPath: string, configIndex: number, profile: string | undefined): Promise<void> {
    if (profile !== undefined && !this.profilesOf(configPath, configIndex).includes(profile)) {
      throw new Error(`Profile "${profile}" does not exist in ${configPath}`);
    }
    await this.memory.set(this.memoryKey(configPath, configIndex), profile);
    const { errors } = await this.load();
    for (const e of errors) this.logger.error(`${e.file}:${e.line} ${e.key ? e.key + ': ' : ''}${e.message}`);
  }

  private resolve(e: RawEntry): ReturnType<typeof validateAndResolve> {
    const r = validateAndResolve(e.raw, {
      text: e.text,
      file: e.configPath,
      workspaceRoot: e.workspaceRoot,
      configIndex: e.configIndex,
      profile: this.pickProfile(e),
    });
    if (r.config?.unknownKeys.length) {
      this.logger.warn(`${e.configPath}: these settings are not used and were ignored: ${r.config.unknownKeys.join(', ')}`);
    }
    return r;
  }

  private pickProfile(e: RawEntry): string | undefined {
    const names = listProfiles(e.raw);
    const remembered = this.memory.get(this.memoryKey(e.configPath, e.configIndex));
    if (remembered !== undefined && names.includes(remembered)) return remembered;
    // An unknown defaultProfile is passed on so the schema reports it with its line.
    return defaultProfileOf(e.raw);
  }

  private entry(configPath: string, configIndex: number): RawEntry | undefined {
    return this.entries.find((e) => e.configIndex === configIndex && this.containment.same(e.configPath, configPath));
  }

  private memoryKey(configPath: string, configIndex: number): string {
    return `${configPath}#${configIndex}`;
  }

  private async readText(file: string, errors: ConfigError[]): Promise<string | undefined> {
    try {
      return await fsp.readFile(file, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      errors.push({ file, line: 1, key: '', message: `could not read the file (${code ?? String(err)})` });
      return undefined;
    }
  }
}
