import * as vscode from 'vscode';
import type { ProjectMode, ProjectSync } from './ProjectSync';
import type { TransferCommands } from './TransferCommands';
import type { GitCommands } from './GitCommands';
import type { ProfileCommands } from './ProfileCommands';
import type { QueueCommands } from './QueueCommands';
import type { RemoteExplorerCommands } from './RemoteExplorerCommands';
import type { ConfigPicker } from './ConfigPicker';
import type { OutputLogger } from './OutputLogger';
import type { HistoryView } from './HistoryView';
import type { DiagnosticsCommands } from './DiagnosticsCommands';
import type { HostKeyCommands } from './HostKeyCommands';
import { errorText } from './scanScope';

export interface CommandHandlers {
  picker: ConfigPicker;
  project: ProjectSync;
  transfers: TransferCommands;
  git: GitCommands;
  profiles: ProfileCommands;
  queue: QueueCommands;
  remote: RemoteExplorerCommands;
  history: HistoryView;
  logger: OutputLogger;
  diagnostics: DiagnosticsCommands;
  hostKeys: HostKeyCommands;
}

type Handler = (...args: any[]) => unknown;

/** Registers every sftpSafe.* command. Only wiring here; the work is in the handler classes. */
export class Commands {
  constructor(private readonly h: CommandHandlers) {}

  /** Command id (without the sftpSafe. prefix) -> handler. */
  table(): Record<string, Handler> {
    const { h } = this;
    const project = (mode: ProjectMode) => async (uri?: vscode.Uri) => {
      const cfg = await h.picker.pick(uri);
      if (cfg) await h.project.run(cfg, mode);
    };
    return {
      config: () => h.profiles.config(),
      setProfile: () => h.profiles.setProfile(),
      upload: (uri?: vscode.Uri, uris?: vscode.Uri[]) => h.transfers.upload(uri, uris),
      download: (uri?: vscode.Uri, uris?: vscode.Uri[]) => h.transfers.download(uri, uris),
      uploadActiveFile: () => h.transfers.uploadActiveFile(),
      downloadActiveFile: () => h.transfers.downloadActiveFile(),
      uploadProject: project('uploadProject'),
      downloadProject: project('downloadProject'),
      compareProject: project('compareProject'),
      syncLocalToRemote: project('syncLocalToRemote'),
      syncRemoteToLocal: project('syncRemoteToLocal'),
      syncBoth: project('syncBoth'),
      uploadChangedFiles: () => h.git.uploadChangedFiles(),
      diffWithRemote: (uri?: vscode.Uri) => h.transfers.diffWithRemote(uri),
      deployCommit: () => h.git.deployCommit(),
      rollback: () => h.git.rollback(),
      whatsLive: () => h.git.whatsLive(),
      checkDrift: () => h.git.checkDrift(),
      forgetPassword: () => h.profiles.forgetPassword(),
      changePassword: () => h.profiles.changePassword(),
      testConnection: (uri?: vscode.Uri) => h.diagnostics.testConnection(uri),
      forgetHostKey: () => h.hostKeys.forgetHostKey(),
      migrateSecrets: () => h.profiles.migrateSecrets(),
      showQueue: () => h.queue.showQueue(),
      cancelQueue: () => h.queue.cancelQueue(),
      showHistory: async () => {
        h.history.refresh();
        await vscode.commands.executeCommand('sftpSafe.history.focus');
      },
      showOutput: () => h.logger.show(),
      'history.refresh': () => h.history.refresh(),
      'remoteExplorer.refresh': (node?: unknown) => h.remote.refresh(node as never),
      'remoteExplorer.openRemote': (node?: unknown) => h.remote.openRemote(node as never),
      'remoteExplorer.editInLocal': (node?: unknown) => h.remote.editInLocal(node as never),
      'remoteExplorer.download': (node?: unknown) => h.remote.download(node as never),
      'remoteExplorer.delete': (node?: unknown) => h.remote.delete(node as never),
      'remoteExplorer.newFile': (node?: unknown) => h.remote.newFile(node as never),
      'remoteExplorer.newFolder': (node?: unknown) => h.remote.newFolder(node as never),
    };
  }

  register(): vscode.Disposable[] {
    return Object.entries(this.table()).map(([id, fn]) =>
      vscode.commands.registerCommand(`sftpSafe.${id}`, async (...args: unknown[]) => {
        try {
          return await fn(...args);
        } catch (err) {
          this.h.logger.error(`Command ${id} failed`, err);
          void vscode.window.showErrorMessage(`SFTP: ${errorText(err)}`);
          return undefined;
        }
      }),
    );
  }
}
