import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ResolvedConfig } from '../types';
import { configTemplate } from '../config/template';
import { SecretResolver } from '../config/SecretResolver';
import type { PasswordMigration } from '../config/PasswordMigration';
import type { ConfigSource } from './ConfigSource';
import type { ConfigPicker } from './ConfigPicker';
import { errorText, profileLabel } from './scanScope';

const MOVE = 'Move them to secure storage';
const NOT_NOW = 'Not now';
const NO_PROFILE = '(no profile: root settings only)';

/** sftp.json and profile commands: create/open config, switch profile, passwords. */
export class ProfileCommands {
  constructor(
    private readonly source: ConfigSource,
    private readonly picker: ConfigPicker,
    private readonly secrets: SecretResolver,
    private readonly migration: PasswordMigration,
    private readonly memento: vscode.Memento,
  ) {}

  /** Creates .vscode/sftp.json from the template when missing, then opens it. */
  async config(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) {
      void vscode.window.showWarningMessage('Open a folder first; sftp.json lives in its .vscode folder.');
      return;
    }
    const folder =
      folders.length === 1
        ? folders[0]
        : await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Which folder is the site?' });
    if (!folder) return;
    const file = path.join(folder.uri.fsPath, '.vscode', 'sftp.json');
    const exists = await fs.stat(file).then(() => true, () => false);
    if (!exists) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, configTemplate(folder.name), { flag: 'wx' }).catch((err) => {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      });
    }
    await vscode.window.showTextDocument(vscode.Uri.file(file));
  }

  async setProfile(): Promise<void> {
    const withProfiles = this.source.configs.filter((c) => this.source.profilesOf(c.configPath, c.configIndex).length > 0);
    if (withProfiles.length === 0) {
      void vscode.window.showInformationMessage('No profiles in .vscode/sftp.json. Add a "profiles" section to switch between servers.');
      return;
    }
    let cfg: ResolvedConfig | undefined = withProfiles[0];
    if (withProfiles.length > 1) {
      const pick = await vscode.window.showQuickPick(
        withProfiles.map((c) => ({ label: c.name, description: c.localRoot, cfg: c })),
        { placeHolder: 'Change the profile of which site?' },
      );
      cfg = pick?.cfg;
    }
    if (!cfg) return;
    const { configPath, configIndex } = cfg;
    const current = this.source.activeProfile(configPath, configIndex);
    const names = this.source.profilesOf(configPath, configIndex);
    const pick = await vscode.window.showQuickPick(
      [...names.map((n) => ({ label: n, description: n === current ? 'in use' : '', value: n as string | undefined })), { label: NO_PROFILE, description: current === undefined ? 'in use' : '', value: undefined }],
      { placeHolder: `Profile for ${cfg.name}` },
    );
    if (!pick || pick.value === current) return;
    await this.source.setActiveProfile(configPath, configIndex, pick.value);
    await this.source.load();
    const now = this.source.configs.find((c) => c.configPath === configPath && c.configIndex === configIndex);
    if (now?.live) {
      const ok = await vscode.window.showWarningMessage(
        `"${profileLabel(now)}" is a LIVE server (${now.host}). Uploads will go to the live site.`,
        { modal: true },
        'Use the live profile',
      );
      if (ok !== 'Use the live profile') {
        await this.source.setActiveProfile(configPath, configIndex, current);
        await this.source.load();
        return;
      }
    }
    if (now) vscode.window.setStatusBarMessage(`SFTP profile: ${profileLabel(now)}`, 4000);
  }

  async forgetPassword(): Promise<void> {
    const cfg = await this.picker.pick(undefined, 'Forget the saved password of which server?');
    if (!cfg) return;
    await this.secrets.forget(cfg);
    void vscode.window.showInformationMessage(`Saved password and passphrase for ${profileLabel(cfg)} forgotten. You'll be asked next time.`);
  }

  /** Command: replace one saved password or passphrase. The value is typed twice and never shown. */
  async changePassword(): Promise<void> {
    const cfg = await this.picker.pick(undefined, 'Change a saved password of which server?');
    if (!cfg) return;
    const slots = SecretResolver.slots(cfg);
    if (slots.length === 0) {
      void vscode.window.showInformationMessage(
        `${profileLabel(cfg)} has no saved passwords: its sftp.json has no "secret:" values. Run "SFTP: Move Passwords to Secure Storage" first.`,
      );
      return;
    }
    const slot =
      slots.length === 1
        ? slots[0]
        : (await vscode.window.showQuickPick(
            slots.map((s) => ({ label: s.label, description: s.name, slot: s })),
            { placeHolder: `Which one for ${profileLabel(cfg)}?` },
          ))?.slot;
    if (!slot) return;
    const what = slot.label.toLowerCase();
    const first = await vscode.window.showInputBox({ title: `SFTP: ${profileLabel(cfg)}`, prompt: `New ${what}`, password: true, ignoreFocusOut: true });
    if (!first) return;
    const again = await vscode.window.showInputBox({ title: `SFTP: ${profileLabel(cfg)}`, prompt: `Type the new ${what} again`, password: true, ignoreFocusOut: true });
    if (again === undefined) return;
    if (again !== first) {
      void vscode.window.showWarningMessage('The two entries are different. Nothing was changed.');
      return;
    }
    await this.secrets.change(slot.name, first);
    void vscode.window.showInformationMessage(`${slot.label} for ${profileLabel(cfg)} changed. The next connection uses it.`);
  }

  /** Command: move plain passwords of every sftp.json into secure storage. */
  async migrateSecrets(): Promise<void> {
    const files = this.configFiles();
    let moved = 0;
    try {
      for (const f of files) moved += await this.migration.migrate(f);
    } catch (err) {
      void vscode.window.showErrorMessage(`Couldn't move the passwords: ${errorText(err)}`);
      return;
    }
    void vscode.window.showInformationMessage(
      moved ? `Moved ${moved} password(s) to VS Code's secure storage. sftp.json now says "secret:…" instead.` : 'No plain passwords found in sftp.json.',
    );
  }

  /** After a load: offer once per file (until answered) to move plain passwords. */
  async offerMigration(): Promise<void> {
    for (const file of this.configFiles()) {
      const flag = `sftpSafe.migrationDeclined.${file}`;
      if (this.memento.get<boolean>(flag)) continue;
      const found = await this.migration.findPlain(file).catch(() => []);
      if (found.length === 0) continue;
      const choice = await vscode.window.showWarningMessage(
        `${vscode.workspace.asRelativePath(file)} holds ${found.length} plain password(s). Move them to VS Code's secure storage, so they never end up in git or backups?`,
        MOVE,
        NOT_NOW,
      );
      if (choice === MOVE) {
        try {
          const n = await this.migration.migrate(file);
          void vscode.window.showInformationMessage(`Moved ${n} password(s) to secure storage.`);
        } catch (err) {
          void vscode.window.showErrorMessage(`Couldn't move the passwords: ${errorText(err)}`);
        }
      } else if (choice === NOT_NOW) {
        await this.memento.update(flag, true);
      }
    }
  }

  private configFiles(): string[] {
    return [...new Set(this.source.configs.map((c) => c.configPath))];
  }
}
