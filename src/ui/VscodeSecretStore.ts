import type * as vscode from 'vscode';
import type { SecretStore } from '../types';

const PREFIX = 'sftpSafe.secret.';

/** SecretStore on VS Code's encrypted secret storage. */
export class VscodeSecretStore implements SecretStore {
  constructor(private readonly secrets: vscode.SecretStorage) {}

  get(name: string): Promise<string | undefined> {
    return Promise.resolve(this.secrets.get(PREFIX + name));
  }

  set(name: string, value: string): Promise<void> {
    return Promise.resolve(this.secrets.store(PREFIX + name, value));
  }

  delete(name: string): Promise<void> {
    return Promise.resolve(this.secrets.delete(PREFIX + name));
  }
}
