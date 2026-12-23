import * as os from 'node:os';
import * as vscode from 'vscode';
import type { ConfigError, Logger, ProfileMemory, ResolvedConfig } from '../types';
import { ConfigLoader } from '../config/ConfigLoader';
import { SshConfigReader } from '../config/sshConfig';

export interface LoadResult {
  configs: ResolvedConfig[];
  errors: ConfigError[];
}

/** Owns the ConfigLoader for the current workspace folders; recreates it when folders change. */
export class ConfigSource implements vscode.Disposable {
  private loader: ConfigLoader;
  private readonly emitter = new vscode.EventEmitter<LoadResult>();
  readonly onDidLoad = this.emitter.event;
  private last: LoadResult = { configs: [], errors: [] };
  /** Kept across loaders so its "not supported" notes are logged once per session. */
  private readonly sshConfigs: SshConfigReader;

  constructor(private readonly memory: ProfileMemory, private readonly logger: Logger) {
    this.sshConfigs = new SshConfigReader(os.homedir(), logger, undefined, safeUserName());
    this.loader = this.create();
  }

  private create(): ConfigLoader {
    const roots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    return new ConfigLoader(roots, this.memory, this.logger, undefined, this.sshConfigs);
  }

  /** New workspace folder list: start over with a fresh loader. */
  resetRoots(): Promise<LoadResult> {
    this.loader = this.create();
    return this.load();
  }

  async load(): Promise<LoadResult> {
    this.last = await this.loader.load();
    this.emitter.fire(this.last);
    return this.last;
  }

  get configs(): ResolvedConfig[] {
    return this.loader.configs;
  }

  get lastResult(): LoadResult {
    return this.last;
  }

  findFor(localAbsPath: string): ResolvedConfig | undefined {
    return this.loader.findFor(localAbsPath);
  }

  profilesOf(configPath: string, configIndex: number): string[] {
    return this.loader.profilesOf(configPath, configIndex);
  }

  resolveProfile(configPath: string, configIndex: number, profile: string | undefined): ReturnType<ConfigLoader['resolveProfile']> {
    return this.loader.resolveProfile(configPath, configIndex, profile);
  }

  activeProfile(configPath: string, configIndex: number): string | undefined {
    return this.loader.activeProfile(configPath, configIndex);
  }

  setActiveProfile(configPath: string, configIndex: number, profile: string | undefined): Promise<void> {
    return this.loader.setActiveProfile(configPath, configIndex, profile);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/** Local login name for %u / %r in ~/.ssh/config, or undefined. */
function safeUserName(): string | undefined {
  try {
    return os.userInfo().username;
  } catch {
    return undefined;
  }
}
