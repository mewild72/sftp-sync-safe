import type * as vscode from 'vscode';
import type { ProfileMemory } from '../types';

const PREFIX = 'sftpSafe.profile.';

/** Active profile per config, kept in workspaceState. */
export class WorkspaceProfileMemory implements ProfileMemory {
  constructor(private readonly memento: vscode.Memento) {}

  get(key: string): string | undefined {
    return this.memento.get<string>(PREFIX + key);
  }

  async set(key: string, value: string | undefined): Promise<void> {
    await this.memento.update(PREFIX + key, value);
  }
}
