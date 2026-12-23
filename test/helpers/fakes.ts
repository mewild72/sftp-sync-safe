import type { ConflictResolver, HistoryEntry, HistoryLog, Logger, Prompter, SecretStore, FileRecord, StateStore } from '../../src/types';

export class MemoryLogger implements Logger {
  lines: string[] = [];
  info(m: string) { this.lines.push(`info ${m}`); }
  warn(m: string) { this.lines.push(`warn ${m}`); }
  error(m: string, e?: unknown) { this.lines.push(`error ${m}${e ? ' ' + String(e) : ''}`); }
}

export class MemorySecrets implements SecretStore {
  map = new Map<string, string>();
  async get(n: string) { return this.map.get(n); }
  async set(n: string, v: string) { this.map.set(n, v); }
  async delete(n: string) { this.map.delete(n); }
}

/** Prompter with scripted answers, consumed in order. */
export class ScriptedPrompter implements Prompter {
  asked: string[] = [];
  constructor(public secrets: (string | undefined)[] = [], public choices: (string | undefined)[] = []) {}
  async askSecret(title: string, prompt: string) { this.asked.push(`secret:${title}:${prompt}`); return this.secrets.shift(); }
  async choose(message: string, options: string[]) { this.asked.push(`choose:${message}:${options.join('|')}`); return this.choices.shift(); }
}

export class MemoryState implements StateStore {
  map = new Map<string, FileRecord>();
  private k(p: string, r: string) { return `${p}::${r}`; }
  get(p: string, r: string) { return this.map.get(this.k(p, r)); }
  set(p: string, r: string, rec: FileRecord) { this.map.set(this.k(p, r), rec); }
  delete(p: string, r: string) { this.map.delete(this.k(p, r)); }
  async flush() {}
}

export class MemoryHistory implements HistoryLog {
  entries: HistoryEntry[] = [];
  async append(e: HistoryEntry) { this.entries.push(e); }
  async read() { return [...this.entries].reverse(); }
}

export class FixedConflicts implements ConflictResolver {
  asked: string[] = [];
  constructor(public answer: 'overwrite' | 'skip' = 'skip') {}
  async resolveOverwrite(_cfg: unknown, rel: string) { this.asked.push(rel); return this.answer; }
}
