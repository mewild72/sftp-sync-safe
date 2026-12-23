import * as vscode from 'vscode';
import type { ConfigError, Logger, ProfileMemory, ResolvedConfig } from '../types';
import { ConfigLoader } from '../config/ConfigLoader';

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

  constructor(private readonly memory: ProfileMemory, private readonly logger: Logger) {
    this.loader = this.create();
  }

  private create(): ConfigLoader {
    const roots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    return new ConfigLoader(roots, this.memory, this.logger);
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
