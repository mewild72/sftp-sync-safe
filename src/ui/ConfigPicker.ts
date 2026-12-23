import * as vscode from 'vscode';
import type { ResolvedConfig } from '../types';
import type { ConfigSource } from './ConfigSource';
import { REMOTE_SCHEME } from './remoteUri';
import { profileLabel } from './scanScope';

/** Finds the profile a command is about: from the file, the active editor, or by asking. */
export class ConfigPicker {
  constructor(
    private readonly source: ConfigSource,
    private readonly byId: (id: string) => ResolvedConfig | undefined,
  ) {}

  forUri(uri: vscode.Uri | undefined): ResolvedConfig | undefined {
    if (!uri) return undefined;
    if (uri.scheme === REMOTE_SCHEME) return this.byId(uri.authority);
    if (uri.scheme !== 'file') return undefined;
    return this.source.findFor(uri.fsPath);
  }

  activeUri(): vscode.Uri | undefined {
    return vscode.window.activeTextEditor?.document.uri;
  }

  /** The config for uri, else the active editor's, else the only one, else a quick pick. */
  async pick(uri?: vscode.Uri, placeHolder = 'Which server?'): Promise<ResolvedConfig | undefined> {
    const direct = this.forUri(uri) ?? (uri ? undefined : this.forUri(this.activeUri()));
    if (direct) return direct;
    const all = this.source.configs;
    if (uri && uri.scheme === 'file') {
      void vscode.window.showWarningMessage(`${vscode.workspace.asRelativePath(uri)} is not inside any folder set up in .vscode/sftp.json.`);
      return undefined;
    }
    if (all.length === 0) {
      const create = 'Create sftp.json';
      const errors = this.source.lastResult.errors.length;
      const msg = errors
        ? '.vscode/sftp.json has errors, so no server is set up. Fix them and save the file.'
        : 'No server set up yet: there is no .vscode/sftp.json in this workspace.';
      const choice = await vscode.window.showWarningMessage(msg, ...(errors ? [] : [create]));
      if (choice === create) await vscode.commands.executeCommand('sftpSafe.config');
      return undefined;
    }
    if (all.length === 1) return all[0];
    const picked = await vscode.window.showQuickPick(
      all.map((cfg) => ({ label: profileLabel(cfg), description: `${cfg.live ? 'LIVE · ' : ''}${cfg.host}:${cfg.remotePath}`, detail: cfg.localRoot, cfg })),
      { placeHolder },
    );
    return picked?.cfg;
  }
}
