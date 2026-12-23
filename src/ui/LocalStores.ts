import * as path from 'node:path';
import type { HistoryEntry, ResolvedConfig } from '../types';
import { FileStateStore } from '../core/FileStateStore';
import { JsonlHistory } from '../core/JsonlHistory';

/**
 * The state and history files next to each sftp.json:
 * <root>/.vscode/sftp-state.json and <root>/.vscode/sftp-history.jsonl. Opened lazily, one per file.
 */
export class LocalStores {
  private readonly states = new Map<string, Promise<FileStateStore>>();
  private readonly histories = new Map<string, JsonlHistory>();

  private dirOf(cfg: Pick<ResolvedConfig, 'configPath'>): string {
    return path.dirname(cfg.configPath);
  }

  stateFor(cfg: Pick<ResolvedConfig, 'configPath'>): Promise<FileStateStore> {
    const file = path.join(this.dirOf(cfg), 'sftp-state.json');
    let p = this.states.get(file);
    if (!p) {
      p = FileStateStore.open(file);
      p.catch(() => this.states.delete(file));
      this.states.set(file, p);
    }
    return p;
  }

  historyFor(cfg: Pick<ResolvedConfig, 'configPath'>): JsonlHistory {
    const file = path.join(this.dirOf(cfg), 'sftp-history.jsonl');
    let h = this.histories.get(file);
    if (!h) {
      h = new JsonlHistory(file);
      this.histories.set(file, h);
    }
    return h;
  }

  /** Every history entry of the given configs' files, newest first, with the sftp.json it belongs to. */
  async readAllHistory(configs: ResolvedConfig[]): Promise<Array<{ entry: HistoryEntry; configPath: string }>> {
    const seen = new Set<string>();
    const lists: Array<Array<{ entry: HistoryEntry; configPath: string }>> = [];
    for (const cfg of configs) {
      if (seen.has(cfg.configPath)) continue;
      seen.add(cfg.configPath);
      const entries = await this.historyFor(cfg).read().catch(() => [] as HistoryEntry[]);
      lists.push(entries.map((entry) => ({ entry, configPath: cfg.configPath })));
    }
    return lists.flat().sort((a, b) => Date.parse(b.entry.time) - Date.parse(a.entry.time));
  }

  async flushAll(): Promise<void> {
    const stores = await Promise.allSettled([...this.states.values()]);
    await Promise.allSettled(stores.map((s) => (s.status === 'fulfilled' ? s.value.flush() : undefined)));
  }
}
