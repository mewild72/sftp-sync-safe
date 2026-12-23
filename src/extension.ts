import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ResolvedConfig } from './types';
import { SecretResolver } from './config/SecretResolver';
import { PasswordMigration } from './config/PasswordMigration';
import { ConnectionManager } from './remote/ConnectionManager';
import { remoteFsFactory } from './remote/factory';
import { HostKeyVerifier } from './remote/HostKeyVerifier';
import { KnownHostsFiles } from './remote/KnownHosts';
import { RecentWritesMap } from './core/RecentWritesMap';
import { LiveGuard } from './core/LiveGuard';
import { VscodeSecretStore } from './ui/VscodeSecretStore';
import { VscodePrompter } from './ui/VscodePrompter';
import { TestModePrompter } from './ui/TestModePrompter';
import { GlobalStateHostKeyStore } from './ui/GlobalStateHostKeyStore';
import { HostKeyCommands } from './ui/HostKeyCommands';
import { OutputLogger } from './ui/OutputLogger';
import { DiagnosticsCommands } from './ui/DiagnosticsCommands';
import { WorkspaceProfileMemory } from './ui/WorkspaceProfileMemory';
import { ConfigSource } from './ui/ConfigSource';
import { ConfigPicker } from './ui/ConfigPicker';
import { LocalStores } from './ui/LocalStores';
import { RemoteCopyFetcher } from './ui/RemoteCopyFetcher';
import { VscodeConflictResolver } from './ui/VscodeConflictResolver';
import { RuntimeRegistry } from './ui/RuntimeRegistry';
import { PlanPreview } from './ui/PlanPreview';
import { PlanRunner } from './ui/PlanRunner';
import { StatusBar } from './ui/StatusBar';
import { RemoteExplorer } from './ui/RemoteExplorer';
import { RemoteFileSystemProvider } from './ui/RemoteFileSystemProvider';
import { HistoryView } from './ui/HistoryView';
import { OldExtensionCheck } from './ui/OldExtensionCheck';
import { ProjectSync } from './ui/ProjectSync';
import { TransferCommands } from './ui/TransferCommands';
import { GitCommands } from './ui/GitCommands';
import { ProfileCommands } from './ui/ProfileCommands';
import { QueueCommands } from './ui/QueueCommands';
import { RemoteExplorerCommands } from './ui/RemoteExplorerCommands';
import { RemoteSelectionCommands } from './ui/RemoteSelectionCommands';
import { EditorTriggers } from './ui/EditorTriggers';
import { ConfigErrorReporter } from './ui/ConfigErrorReporter';
import { Commands } from './ui/Commands';
import { TransferProgressPopup } from './ui/TransferProgressPopup';
import { AllProfilesUpload } from './ui/AllProfilesUpload';
import { CompareView } from './ui/CompareView';
import { CompareCommands } from './ui/CompareCommands';
import { ExplorerSelection } from './ui/ExplorerSelection';
import { REMOTE_SCHEME } from './ui/remoteUri';

/** Shut-down work for deactivate(). */
let shutdown: (() => Promise<void>) | undefined;

/** Path of git from VS Code's built-in git extension, or plain "git". */
async function gitPath(): Promise<string> {
  try {
    const ext = vscode.extensions.getExtension<{ getAPI(v: 1): { git: { path: string } } }>('vscode.git');
    if (!ext) return 'git';
    const api = ext.isActive ? ext.exports : await ext.activate();
    return api?.getAPI(1)?.git?.path || 'git';
  } catch {
    return 'git';
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const subs = context.subscriptions;
  const logger = new OutputLogger();
  subs.push(logger);

  // Editor services and config.
  const secretStore = new VscodeSecretStore(context.secrets);
  // Plain VscodePrompter except inside test/vscode runs (see TestModePrompter).
  const prompter = TestModePrompter.wrap(new VscodePrompter(), context.extensionMode === vscode.ExtensionMode.Test);
  const secrets = new SecretResolver(secretStore, prompter);
  const source = new ConfigSource(new WorkspaceProfileMemory(context.workspaceState), logger);
  subs.push(source);

  // Connections, state and the per-profile runtimes.
  // Server identity: the user's OpenSSH known_hosts is read (never written); trusted keys go to globalState.
  const hostKeyStore = new GlobalStateHostKeyStore(context.globalState);
  const knownHosts = new KnownHostsFiles([path.join(os.homedir(), '.ssh', 'known_hosts')]);
  const hostKeys = new HostKeyVerifier(hostKeyStore, knownHosts, prompter, logger);
  const connectOnce = remoteFsFactory(secrets, prompter, logger, hostKeys);
  const connections = new ConnectionManager(connectOnce, logger);
  const stores = new LocalStores();
  const recent = new RecentWritesMap();
  const fetcher = new RemoteCopyFetcher((cfg) => connections.get(cfg));
  const conflicts = new VscodeConflictResolver(fetcher);
  const registry = new RuntimeRegistry({ connections, stores, recent, conflicts, logger, configs: () => source.configs });
  const guard = new LiveGuard(prompter);
  const picker = new ConfigPicker(source, (id) => registry.configById(id));

  // Views.
  const preview = new PlanPreview();
  const runner = new PlanRunner(preview, guard, conflicts);
  const statusBar = new StatusBar();
  const explorer = new RemoteExplorer(() => source.configs, (cfg) => connections.get(cfg), logger);
  const history = new HistoryView(() => stores.readAllHistory(source.configs), () => source.configs);
  const compareView = new CompareView();
  const compareTree = vscode.window.createTreeView('sftpSafe.compare', { treeDataProvider: compareView, canSelectMany: true });
  compareView.attach(compareTree);
  subs.push(compareView, compareTree);
  const fsProvider = new RemoteFileSystemProvider(registry, fetcher, logger, (cfg, dir) => explorer.refresh(cfg, dir));
  subs.push(
    statusBar,
    fsProvider,
    explorer.createView('sftpSafe.remoteExplorer'),
    vscode.window.registerTreeDataProvider('sftpSafe.history', history),
    vscode.workspace.registerFileSystemProvider(REMOTE_SCHEME, fsProvider, { isCaseSensitive: true }),
  );

  const afterRun = (cfg: ResolvedConfig): void => {
    explorer.refresh(cfg);
    history.refresh();
  };
  registry.onProgress((_rt, p, queueId) => statusBar.showProgress(queueId, p));
  subs.push(new TransferProgressPopup(registry));
  registry.onIdle((rt) => afterRun(rt.cfg));

  // Commands.
  const project = new ProjectSync(registry, runner, logger, afterRun);
  const transfers = new TransferCommands(picker, registry, project, fetcher, afterRun);
  const git = new GitCommands(picker, registry, runner, gitPath, logger, afterRun, (cfg, rel) => transfers.diffRel(cfg, rel));
  const profiles = new ProfileCommands(source, picker, secrets, new PasswordMigration(secretStore), context.workspaceState);
  const compare = new CompareCommands({
    selection: new ExplorerSelection(picker),
    project,
    transfers,
    view: compareView,
    guard,
    approver: conflicts,
    configs: () => source.configs,
  });
  const commands = new Commands({
    picker,
    project,
    transfers,
    git,
    profiles,
    queue: new QueueCommands(registry),
    remote: new RemoteExplorerCommands({ explorer, registry, project, transfers, picker, compare }),
    remoteSelection: new RemoteSelectionCommands({ explorer, registry, project, transfers, guard, afterRun }),
    history,
    logger,
    diagnostics: new DiagnosticsCommands(picker, logger, connectOnce),
    allProfiles: new AllProfilesUpload(picker, source, registry, project, transfers, guard, logger, afterRun),
    compare,
    hostKeys: new HostKeyCommands(hostKeyStore, hostKeys, () => source.configs),
  });
  subs.push(...commands.register());

  // Save / open / watcher triggers.
  const triggers = new EditorTriggers(source, registry, guard, recent, logger);
  const errors = new ConfigErrorReporter();
  subs.push(triggers, errors);

  const showActive = (): void => {
    statusBar.showConfig(picker.forUri(picker.activeUri()) ?? source.configs[0]);
  };
  const warnedUnknown = new Set<string>();
  subs.push(
    vscode.window.onDidChangeActiveTextEditor(showActive),
    source.onDidLoad(({ configs, errors: problems }) => {
      registry.prune(configs);
      explorer.refresh();
      history.refresh();
      showActive();
      errors.report(problems);
      void vscode.commands.executeCommand('setContext', 'sftpSafe.hasConfig', configs.length > 0);
      void triggers.rebuildWatchers(configs);
      for (const cfg of configs) {
        const key = `${cfg.configPath}#${cfg.configIndex}`;
        if (cfg.unknownKeys.length && !warnedUnknown.has(key)) {
          warnedUnknown.add(key);
          logger.warn(`${cfg.configPath}: keys not used by this version: ${cfg.unknownKeys.join(', ')}`);
        }
      }
      void profiles.offerMigration();
    }),
  );

  // Reload when any sftp.json changes, or the folder list does.
  let reloadTimer: NodeJS.Timeout | undefined;
  const reload = (): void => {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      source.load().catch((err) => logger.error("Couldn't read .vscode/sftp.json", err));
    }, 300);
  };
  const cfgWatcher = vscode.workspace.createFileSystemWatcher('**/.vscode/sftp.json');
  subs.push(
    cfgWatcher,
    cfgWatcher.onDidChange(reload),
    cfgWatcher.onDidCreate(reload),
    cfgWatcher.onDidDelete(reload),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      source.resetRoots().catch((err) => logger.error("Couldn't read .vscode/sftp.json", err));
    }),
    { dispose: () => reloadTimer && clearTimeout(reloadTimer) },
  );

  shutdown = async () => {
    await Promise.allSettled([connections.disposeAll(), stores.flushAll(), fetcher.dispose()]);
  };

  await source.load().catch((err) => logger.error("Couldn't read .vscode/sftp.json", err));
  void new OldExtensionCheck(context.globalState).run();
}

export async function deactivate(): Promise<void> {
  const run = shutdown;
  shutdown = undefined;
  await run?.();
}
