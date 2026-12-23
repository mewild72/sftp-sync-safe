import * as vscode from 'vscode';
import type { HostKeyStore, ResolvedConfig } from '../types';
import { hopsOf } from '../remote/connectOptions';
import { hostIdOf } from '../remote/HostKeyVerifier';
import { profileLabel } from './scanScope';

/** The part of HostKeyVerifier this command needs: forgetting also clears this session's answer. */
export interface HostKeyForgetter {
  forget(hostId: string): Promise<void>;
}

/** SFTP: Forget Server Identity. Lists the saved server keys; the next connection asks again. */
export class HostKeyCommands {
  constructor(
    private readonly store: HostKeyStore,
    private readonly verifier: HostKeyForgetter,
    private readonly configs: () => ResolvedConfig[],
  ) {}

  async forgetHostKey(): Promise<void> {
    const ids = await this.store.list();
    if (ids.length === 0) {
      void vscode.window.showInformationMessage('No server identities are saved. (Keys in your OpenSSH known_hosts file are read only and never changed.)');
      return;
    }
    const users = this.usersByHost();
    const items = await Promise.all(ids.map(async (id) => ({
      label: id,
      description: users.get(id)?.join(', '),
      detail: await this.store.get(id),
      id,
    })));
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: 'Forget the saved identity of which server? The next connection will ask again.',
      matchOnDescription: true,
    });
    if (!pick) return;
    await this.verifier.forget(pick.id);
    void vscode.window.showInformationMessage(`Server identity of ${pick.id} forgotten. The next connection shows its key and asks before trusting it.`);
  }

  /** hostId -> profile labels that connect to it (as the target or through a hop). */
  private usersByHost(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const add = (id: string, label: string) => out.set(id, [...(out.get(id) ?? []), label]);
    for (const cfg of this.configs()) {
      if (cfg.protocol !== 'sftp') continue;
      add(hostIdOf(cfg.host, cfg.port), profileLabel(cfg));
      for (const hop of hopsOf(cfg)) add(hostIdOf(hop.host, hop.port ?? 22), `${profileLabel(cfg)} (jump host)`);
    }
    return out;
  }
}
