/**
 * Shared contracts between the parts of the extension.
 *
 * Rule: everything under src/config (except SecretResolver), src/remote, src/core and src/watcher
 * must NOT import 'vscode'. They talk to the editor only through the small interfaces below
 * (SecretStore, Prompter, Logger), so they can be unit-tested in plain Node.
 *
 * Paths: remote paths are always POSIX ('/home/site/public_html/a.php').
 * "Relative paths" (RelPath) are POSIX, relative to the profile's local root / remotePath, no leading slash
 * ('css/site.css'). Local absolute paths use the OS separator.
 */

// ---------------------------------------------------------------- config

export type Protocol = 'sftp' | 'ftp';
export type GuardMode = 'allow' | 'ask' | 'off';

export interface HopConfig {
  host: string;
  port?: number;
  username?: string;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string | boolean;
  agent?: string;
}

export interface SyncOption {
  delete?: boolean;
  skipCreate?: boolean;
  ignoreExisting?: boolean;
  update?: boolean;
}

export interface WatcherConfig {
  files: string | false;
  autoUpload: boolean;
  autoDelete: boolean;
}

export interface LiveGuardConfig {
  uploadOnSave: GuardMode;
  watcher: GuardMode;
  bulk: GuardMode;
}

export interface DeployConfig {
  allowedBranches: string[];
  allowDelete: boolean;
  /** Remote path of .sftp-deploy.json. Undefined = one folder above remotePath. */
  markerPath?: string;
}

export interface RemoteExplorerConfig {
  /** Gitignore-style patterns, relative to remotePath, of entries hidden in the Remote Explorer. */
  filesExclude: string[];
  /** Sort order of this config among several in the Remote Explorer (lower first; ties keep file order). */
  order: number;
}

/** One fully resolved profile: root keys merged with the active profile's keys, defaults applied. */
export interface ResolvedConfig {
  /** Display name of the config (the "name" key, or the folder name). */
  name: string;
  /** Profile name in use, or undefined when the config has no profiles. */
  profile?: string;
  /** Absolute local folder this config maps (workspace folder + "context"). */
  localRoot: string;
  /** Absolute path of the sftp.json this came from. */
  configPath: string;
  /** Index of this config inside sftp.json when it holds an array of configs. */
  configIndex: number;

  protocol: Protocol;
  host: string;
  port: number;
  username?: string;
  /** Plain value, "secret:<name>", or undefined (ask when needed). Never log it. */
  password?: string;
  privateKeyPath?: string;
  /** string, "secret:<name>", true (ask), or undefined. */
  passphrase?: string | boolean;
  agent?: string;
  interactiveAuth: boolean;
  hop?: HopConfig | HopConfig[];
  algorithms?: Record<string, string[]>;
  secure: boolean | 'control' | 'implicit';
  secureOptions?: Record<string, unknown>;
  connectTimeout: number;
  remotePath: string;

  uploadOnSave: boolean;
  downloadOnOpen: boolean | 'confirm';
  ignore: string[];
  ignoreFile?: string;
  uploadIgnore: string[];
  downloadIgnore: string[];
  watcher?: WatcherConfig;
  syncOption: SyncOption;
  concurrency: number;
  idleTimeout: number;

  live: boolean;
  liveGuard: LiveGuardConfig;
  checkBeforeOverwrite: boolean;
  atomicUpload: boolean;
  previewThreshold: number;
  /** 'auto' = ask the server for sha256 over SSH when allowed, 'off' = size/time only. */
  remoteHash: 'auto' | 'off';
  deploy: DeployConfig;
  remoteExplorer: RemoteExplorerConfig;
  /** Mode set on every uploaded file (old key "filePerm", e.g. 0o644). Undefined = leave it to the server. */
  filePerm?: number;
  /** Mode set on every folder the extension creates on the server (old key "dirPerm", e.g. 0o755). */
  dirPerm?: number;

  /** Keys found in the file that this version doesn't use; shown once as a warning. */
  unknownKeys: string[];
}

export interface ConfigError {
  file: string;
  line: number;
  /** Dotted path of the key, e.g. "profiles.live.liveGuard.bulk". */
  key: string;
  message: string;
}

// ---------------------------------------------------------------- editor services (implemented in ui/)

export interface SecretStore {
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
}

export interface Prompter {
  /** Ask for a secret value (password box). Undefined = cancelled. */
  askSecret(title: string, prompt: string): Promise<string | undefined>;
  /** Ask a question with buttons. Returns the chosen label or undefined. */
  choose(message: string, options: string[], modal?: boolean): Promise<string | undefined>;
}

/**
 * Trusted SSH server identities, kept per machine (globalState in the editor).
 * hostId = `${host lowercased}:${port}`; fingerprint = OpenSSH style "SHA256:<base64 without padding>".
 */
export interface HostKeyStore {
  get(hostId: string): Promise<string | undefined>;
  set(hostId: string, fingerprint: string): Promise<void>;
  delete(hostId: string): Promise<void>;
  /** Every hostId with a stored fingerprint. */
  list(): Promise<string[]>;
}

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string, err?: unknown): void;
}

// ---------------------------------------------------------------- remote file system

export type EntryType = 'file' | 'dir' | 'symlink';

export interface RemoteEntry {
  /** Base name. */
  name: string;
  type: EntryType;
  size: number;
  /** Modified time in ms since epoch, as the server reports it (server clock). */
  mtime: number;
}

export interface RemoteStat {
  type: EntryType;
  size: number;
  mtime: number;
  /** Permission bits (mode & 0o7777) when the protocol reports them (SFTP); undefined otherwise. */
  mode?: number;
}

/**
 * One protocol adapter (SftpFs, FtpFs). All paths absolute POSIX on the server.
 * Implementations throw RemoteError with a code.
 */
export interface RemoteFs {
  readonly protocol: Protocol;
  list(dir: string): Promise<RemoteEntry[]>;
  /** Undefined when the path does not exist. */
  stat(path: string): Promise<RemoteStat | undefined>;
  download(remotePath: string, localPath: string): Promise<void>;
  upload(localPath: string, remotePath: string): Promise<void>;
  /** Creates parents too. No error if it exists. */
  mkdir(dir: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** Removes a directory and everything in it. */
  removeDir(dir: string): Promise<void>;
  /** Atomic when the server supports it; overwrites the target. */
  rename(from: string, to: string): Promise<void>;
  readText(path: string): Promise<string | undefined>;
  writeText(path: string, text: string): Promise<void>;
  /** sha256 hex per path, or undefined when the server can't (FTP, no shell). Missing files are left out. */
  hashFiles?(paths: string[]): Promise<Map<string, string> | undefined>;
  /** Server clock now, in ms, measured by writing a temp file. Undefined when not possible. */
  serverNow?(probeDir: string): Promise<number | undefined>;
  /** Sets permission bits (e.g. 0o644). Missing when the protocol has no way to do it. */
  chmod?(path: string, mode: number): Promise<void>;
  /** True when stat() is cheap and fills `mode`, so a file's mode can be read before replacing it. */
  readonly reportsMode?: boolean;
  /** SFTP: the server's key, "SHA256:... (ssh-ed25519), saved earlier", as checked at connect. */
  readonly serverIdentity?: string;
  close(): Promise<void>;
}

export type RemoteErrorCode =
  | 'AUTH_FAILED'      // never retried
  | 'CONNECT_FAILED'   // retried with backoff
  | 'TIMEOUT'
  | 'NOT_FOUND'
  | 'PERMISSION'
  | 'CANCELLED'
  | 'UNKNOWN';

export class RemoteError extends Error {
  constructor(public readonly code: RemoteErrorCode, message: string, public readonly path?: string) {
    super(message);
    this.name = 'RemoteError';
  }
}

/** Shared connection per profile. Hands out a RemoteFs; limits parallel transfers. */
export interface Connection {
  /** Runs fn with a connected RemoteFs, inside the concurrency limit. Reconnects as needed. */
  run<T>(fn: (fs: RemoteFs) => Promise<T>): Promise<T>;
  /** Close now. */
  dispose(): Promise<void>;
  readonly isConnected: boolean;
}

// ---------------------------------------------------------------- local + state

export interface LocalEntry {
  rel: string;
  type: 'file' | 'dir';
  size: number;
  mtime: number;
}

/** What we knew about a file after the last successful transfer of it. */
export interface FileRecord {
  /** Server size and mtime (server clock) right after the transfer. */
  remoteSize: number;
  remoteMtime: number;
  /** Local size, mtime and sha256 right after the transfer. */
  localSize: number;
  localMtime: number;
  localHash: string;
  /** When we transferred it (local clock, ms). */
  at: number;
}

export interface StateStore {
  get(profileKey: string, rel: string): FileRecord | undefined;
  set(profileKey: string, rel: string, rec: FileRecord): void;
  delete(profileKey: string, rel: string): void;
  /** Writes to disk (debounced by the implementation; flush forces it). */
  flush(): Promise<void>;
}

// ---------------------------------------------------------------- compare + plan

export type Category =
  | 'newOnServer'       // remote only
  | 'changedOnServer'   // remote changed, local not edited
  | 'changedInBoth'     // conflict
  | 'changedLocally'    // local edited, remote not changed
  | 'onlyLocal'         // local only
  | 'same';

export type ActionKind = 'upload' | 'download' | 'deleteRemote' | 'deleteLocal' | 'mkdirRemote' | 'mkdirLocal';

export interface PlanAction {
  kind: ActionKind;
  rel: string;
  category: Category;
  /** Ticked in the preview = will run. */
  checked: boolean;
  size?: number;
  /** Short reason shown in the preview ("size differs", "renamed from x", "deleted in git"). */
  reason?: string;
}

export interface Plan {
  title: string;
  /** e.g. "abc1234..def5678 (3 commits)" for git deploys. */
  subtitle?: string;
  direction: 'download' | 'upload' | 'both';
  actions: PlanAction[];
  /** Counts of files per category, including 'same' (which has no actions). */
  counts: Record<Category, number>;
  /** True when the preview must be shown before running (deletes, conflicts, over threshold, live). */
  needsConfirm: boolean;
}

// ---------------------------------------------------------------- queue + history

export type JobSource = 'save' | 'watcher' | 'command' | 'sync' | 'deploy' | 'editor';

export interface TransferJob {
  kind: ActionKind;
  rel: string;
  source: JobSource;
  /** Upload only: a scan just found no such file on the server, so no temp file is needed. */
  remoteMissing?: boolean;
  /** Bytes the transfer is expected to move (from the plan), for the speed tuner. Unknown = per-file cost only. */
  size?: number;
}

export interface QueueProgress {
  done: number;
  total: number;
  failed: number;
  current?: string;
  /** Present (true) only while the queue is paused. */
  paused?: true;
}

export interface HistoryEntry {
  /** ISO time. */
  time: string;
  profile: string;
  action: ActionKind | 'deploy' | 'rollback';
  rel: string;
  result: 'ok' | 'failed' | 'skipped';
  message?: string;
  commit?: string;
}

export interface HistoryLog {
  append(entry: HistoryEntry): Promise<void>;
  /** Newest first. */
  read(filter?: { profile?: string; rel?: string; since?: Date }): Promise<HistoryEntry[]>;
}

// ---------------------------------------------------------------- small shared services

export interface IgnoreMatcher {
  /** rel = POSIX path relative to the root. */
  ignores(rel: string, isDir: boolean): boolean;
}

/** Local files the extension itself just wrote (downloads), so the watcher doesn't upload them back. */
export interface RecentWrites {
  mark(localAbsPath: string, ttlMs?: number): void;
  isRecent(localAbsPath: string): boolean;
}

/** What an overwrite question is about, beyond the profile and rel. */
export interface OverwriteContext {
  /** The file about to be uploaded, when it isn't the working copy (remote editor save, committed-only deploy). */
  localFile?: string;
  /** Absolute server path, for files outside remotePath; rel is then that same path. */
  remotePath?: string;
}

/** Asked when an upload would overwrite a server file that changed since we last saw it. */
export interface ConflictResolver {
  resolveOverwrite(cfg: ResolvedConfig, rel: string, ctx?: OverwriteContext): Promise<'overwrite' | 'skip'>;
}

/** Remembers the active profile per config (workspaceState in the editor). */
export interface ProfileMemory {
  get(key: string): string | undefined;
  set(key: string, value: string | undefined): Promise<void>;
}

// ---------------------------------------------------------------- git deploy

export interface DeployMarker {
  commit: string;
  branch: string;
  by: string;
  /** ISO time. */
  at: string;
}

export type GitChangeStatus = 'A' | 'M' | 'D' | 'R';

export interface GitChange {
  status: GitChangeStatus;
  /** Path relative to the repo root, POSIX. For R, the new path. */
  path: string;
  /** For R only. */
  oldPath?: string;
}
