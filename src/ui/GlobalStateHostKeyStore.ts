import type * as vscode from 'vscode';
import type { HostKeyStore } from '../types';

const KEY = 'sftpSafe.hostKeys';

/** Trusted server keys in the extension's globalState: per machine, kept across restarts, not synced. */
export class GlobalStateHostKeyStore implements HostKeyStore {
  constructor(private readonly memento: vscode.Memento) {}

  private all(): Record<string, string> {
    return { ...(this.memento.get<Record<string, string>>(KEY) ?? {}) };
  }

  async get(hostId: string): Promise<string | undefined> {
    return this.all()[hostId];
  }

  async set(hostId: string, fingerprint: string): Promise<void> {
    const all = this.all();
    all[hostId] = fingerprint;
    await this.memento.update(KEY, all);
  }

  async delete(hostId: string): Promise<void> {
    const all = this.all();
    if (!(hostId in all)) return;
    delete all[hostId];
    await this.memento.update(KEY, all);
  }

  async list(): Promise<string[]> {
    return Object.keys(this.all()).sort();
  }
}
