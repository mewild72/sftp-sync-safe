import * as vscode from 'vscode';

/** Older SFTP extensions that read the same sftp.json and would upload twice. */
export const OLD_EXTENSION_IDS = ['liximomo.sftp', 'Natizyskunk.sftp', 'fibanez.sftp-sync-maintained'];

const SHOW = 'Show it';

/**
 * Warns once per old extension that is installed and enabled. VS Code has no API to disable
 * another extension, so the button opens the Extensions view filtered to it.
 */
export class OldExtensionCheck {
  constructor(private readonly memento: vscode.Memento) {}

  async run(): Promise<void> {
    for (const id of OLD_EXTENSION_IDS) {
      // getExtension only returns installed, enabled extensions.
      const ext = vscode.extensions.getExtension(id);
      const flag = `sftpSafe.oldExtensionWarned.${id.toLowerCase()}`;
      if (!ext || this.memento.get<boolean>(flag)) continue;
      await this.memento.update(flag, true);
      const name = (ext.packageJSON as { displayName?: string } | undefined)?.displayName ?? id;
      const choice = await vscode.window.showWarningMessage(
        `"${name}" is also enabled. It reads the same .vscode/sftp.json, so saves could upload twice. Please disable it for this workspace.`,
        SHOW,
      );
      if (choice === SHOW) await vscode.commands.executeCommand('workbench.extensions.search', `@installed ${id}`);
    }
  }
}
