import * as vscode from 'vscode';
import type { ProjectSync, RunMode } from './ProjectSync';
import type { TransferCommands } from './TransferCommands';
import type { GitCommands } from './GitCommands';
import type { ProfileCommands } from './ProfileCommands';
import type { QueueCommands } from './QueueCommands';
import type { RemoteExplorerCommands } from './RemoteExplorerCommands';
import type { RemoteSelectionCommands } from './RemoteSelectionCommands';
import type { ConfigPicker } from './ConfigPicker';
import type { OutputLogger } from './OutputLogger';
import type { HistoryView } from './HistoryView';
import type { DiagnosticsCommands } from './DiagnosticsCommands';
import type { AllProfilesUpload } from './AllProfilesUpload';
import type { CompareCommands } from './CompareCommands';
import type { CompareNode } from './CompareView';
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
  remoteSelection: RemoteSelectionCommands;
  history: HistoryView;
  logger: OutputLogger;
  diagnostics: DiagnosticsCommands;
  allProfiles: AllProfilesUpload;
  compare: CompareCommands;
  hostKeys: HostKeyCommands;
}

type Handler = (...args: any[]) => unknown;

/** Registers every sftpSafe.* command. Only wiring here; the work is in the handler classes. */
export class Commands {
  constructor(private readonly h: CommandHandlers) {}

  /** Command id (without the sftpSafe. prefix) -> handler. */
  table(): Record<string, Handler> {
    const { h } = this;
    const project = (mode: RunMode) => async (uri?: vscode.Uri) => {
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
      compareProject: async (uri?: vscode.Uri) => {
        const cfg = await h.picker.pick(uri);
        if (cfg) await h.compare.compareProject(cfg);
      },
      compareWithRemote: (uri?: vscode.Uri, uris?: vscode.Uri[]) => h.compare.compareWithRemote(uri, uris),
      'compare.refresh': () => h.compare.refresh(),
      'compare.clear': () => h.compare.clear(),
      'compare.open': (node?: CompareNode) => h.compare.open(node),
      'compare.diff': (node?: CompareNode, nodes?: CompareNode[]) => h.compare.diff(node, nodes),
      'compare.download': (node?: CompareNode, nodes?: CompareNode[]) => h.compare.download(node, nodes),
      'compare.upload': (node?: CompareNode, nodes?: CompareNode[]) => h.compare.upload(node, nodes),
      'compare.deleteRemote': (node?: CompareNode, nodes?: CompareNode[]) => h.compare.deleteRemote(node, nodes),
      'compare.deleteLocal': (node?: CompareNode, nodes?: CompareNode[]) => h.compare.deleteLocal(node, nodes),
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
      pauseTransfers: () => h.queue.pause(),
      resumeTransfers: () => h.queue.resume(),
      uploadToAllProfiles: (uri?: vscode.Uri, uris?: vscode.Uri[]) => h.allProfiles.run(uri, uris),
      showHistory: async () => {
        h.history.refresh();
        await vscode.commands.executeCommand('sftpSafe.history.focus');
      },
      showOutput: () => h.logger.show(),
      'history.refresh': () => h.history.refresh(),
      'remoteExplorer.refresh': (node?: unknown) => h.remote.refresh(node as never),
      // Remote view rows: (clicked row, all selected rows).
      'remoteExplorer.openRemote': (node?: unknown, sel?: unknown) => h.remote.openRemote(node, sel),
      'remoteExplorer.editInLocal': (node?: unknown, sel?: unknown) => h.remote.editInLocal(node, sel),
      'remoteExplorer.diffWithLocal': (node?: unknown, sel?: unknown) => h.remote.diffWithLocal(node, sel),
      'remoteExplorer.compareWithLocal': (node?: unknown, sel?: unknown) => h.remote.compareWithLocal(node, sel),
      'remoteExplorer.newFile': (node?: unknown, sel?: unknown) => h.remote.newFile(node, sel),
      'remoteExplorer.newFolder': (node?: unknown, sel?: unknown) => h.remote.newFolder(node, sel),
      'remoteExplorer.download': (node?: unknown, sel?: unknown) => h.remoteSelection.download(node, sel),
      'remoteExplorer.downloadSelected': (node?: unknown, sel?: unknown) => h.remoteSelection.download(node, sel),
      'remoteExplorer.delete': (node?: unknown, sel?: unknown) => h.remoteSelection.delete(node, sel),
      'remoteExplorer.deleteSelected': (node?: unknown, sel?: unknown) => h.remoteSelection.delete(node, sel),
      'remoteExplorer.uploadHere': (node?: unknown, sel?: unknown) => h.remoteSelection.uploadHere(node, sel),
      revealInRemote: (uri?: vscode.Uri) => h.remote.revealInRemote(uri),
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
