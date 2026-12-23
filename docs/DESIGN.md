# SFTP Sync Safe: design and build contracts

Source of truth for behaviour: the design doc "SFTP extension rewrite: design" (claude.ai artifact). This file restates
it for the code, and fixes the module boundaries and APIs that every part must follow.

## Principles
- Same `.vscode/sftp.json` keys as the old plugin (liximomo / Natizyskunk / fibanez7). Old files work unchanged.
- Safety first: no plain passwords needed in files, no silent overwrite of server changes, nothing deleted without a
  preview, live profiles guarded, uploads and downloads atomic.
- One path for everything: Triggers -> Planner -> Preview (when risky) -> TransferQueue -> Executor -> Connection -> RemoteFs.
- SOLID, class-based. Each class one job; depend on the interfaces in `src/types.ts`, inject dependencies through the
  constructor. Composition happens only in `src/extension.ts`.
- `src/config`, `src/remote`, `src/core`, `src/watcher`, `src/git` must NOT import `vscode`. Only `src/ui/*` and
  `src/extension.ts` do. This keeps everything else unit-testable in plain Node.
- Errors shown to the user are plain words: `Upload failed: permission denied on /public_html/index.php`.
- Never log passwords or passphrases.

## Defaults used for open questions (until the owner decides otherwise)
- Git deploy never deletes on a live server unless `deploy.allowDelete: true` (default false); deletes are listed instead.
- Live marker: one folder above `remotePath`; if not writable, inside `remotePath` with a warning.
- Allowed branches for a live profile: `["master"]`.
- Download Project: files changed only locally are left alone (never overwritten by default).
- Server hashes: `remoteHash: "auto"` = try `sha256sum` over SSH exec; fall back to size/time silently. `"off"` disables.
- Install from `.vsix` only; no Marketplace publishing.

## Config (src/config)
Keys (old, kept): name, protocol (sftp|ftp), host, port (22/21), username, password, privateKeyPath, passphrase
(string | true = ask), agent, interactiveAuth, hop (object or array), algorithms, secure (false|true|"control"|"implicit"),
secureOptions, connectTimeout (10000), remotePath ("/"), context (subfolder of the workspace, root-level only),
uploadOnSave (false), downloadOnOpen (false | true | "confirm"), ignore (default [".vscode", ".git", ".DS_Store"]),
ignoreFile, uploadIgnore ([]), downloadIgnore ([]), watcher { files, autoUpload (true), autoDelete (false) } (root-level
only), syncOption { delete, skipCreate, ignoreExisting, update } (all default false), profiles { name: partial config },
defaultProfile, concurrency (8 SFTP / 2 FTP), filePerm / dirPerm (octal like chmod: 644, "644", "0644", "0o644";
false = not set; else a plain error), sshConfigPath (default `~/.ssh/config` when it exists), remoteExplorer
{ filesExclude ([], gitignore-style patterns relative to remotePath, hidden in the Remote Explorer only), order (0, sort
order among configs in the Remote Explorer; ties keep file order) } (profile values merge key by key). Accepted and
ignored with no error: remoteTimeOffsetInHours (clock offset is measured), useTempFile/openSsh (atomic upload replaces
them), limitOpenFilesOnRemote; sshCustomParams too, but it gets one warning per config load (it changed how the old
plugin connected).
OpenSSH config (`sshConfig.ts`, SFTP only): resolved at config load, not at connect, because only there is it known
which keys sftp.json set (port is defaulted in ResolvedConfig), and so every part (status bar, connection key, host-key
check, diagnostics) sees the same final host. ConfigLoader reads the file through an injected `SshConfigReader`
(home dir + file access injectable; ConfigSource passes the real home), once per file per load, and passes the lookup
to validateAndResolve. The Host blocks matching `host` (`*`, `?`, `!` negation, several patterns per line, settings
before the first Host apply to all, first value wins) fill only keys not set after the profile merge: HostName -> host,
Port -> port, User -> username, IdentityFile -> privateKeyPath (first existing file, ~ and %d %h %r %u expanded),
ProxyJump -> hop (`[user@]host[:port]`, comma list = several hops, `none` = none; each jump host is looked up too).
Include and Match are skipped and logged once per file.
New keys: live (false), liveGuard { uploadOnSave: "allow", watcher: "allow", bulk: "ask" } (only used when live),
checkBeforeOverwrite (true), atomicUpload (true), previewThreshold (20), remoteHash ("auto"), idleTimeout (600 s),
deploy { allowedBranches (["master"]), allowDelete (false), markerPath }.
`password` / `passphrase` may be `"secret:<name>"`: read from SecretStore.
The file is JSONC (comments, trailing commas). It may hold one config object or an array of them (each with its own
`context`). Validation errors carry the file, 1-based line, dotted key and message.
Always ignored regardless of settings: `.vscode/sftp.json`, `.vscode/sftp-state.json`, `.vscode/sftp-history.jsonl`, `.git`.

## Files the extension writes locally (git-ignored)
- `.vscode/sftp-state.json`: FileRecord per profileKey per rel path.
- `.vscode/sftp-history.jsonl`: one HistoryEntry per line, pruned to 90 days.

## Compare rules (Comparer) - used by Download/Upload/Compare Project and sync
For one rel path with local entry L, remote entry R, record Rec (from StateStore):
- R only -> newOnServer. L only -> onlyLocal.
- Both, Rec exists:
  - serverChanged = R.size != Rec.remoteSize || R.mtime != Rec.remoteMtime (server clock vs server clock).
  - localChanged = L.size != Rec.localSize || (L.mtime != Rec.localMtime && sha256(L) != Rec.localHash).
  - both -> changedInBoth; server only -> changedOnServer; local only -> changedLocally; neither -> same.
- Both, no Rec:
  - sizes differ, or (sizes equal and hashes available and differ): changed. Which side: compare (R.mtime - clockOffset)
    with L.mtime. Remote newer -> changedOnServer. Local newer or equal -> changedInBoth (with no record we can't be
    sure the local copy wasn't edited, so ask).
  - sizes equal and no hash possible -> same.
  - sizes equal and hashes equal -> same (and a record may be created).
Clock offset = serverNow - localNow, measured once per connection (write a temp file, read its mtime); 0 when unknown.

Plan defaults (download direction; upload mirrors it with roles swapped):
| Category | Download default | Upload default |
| newOnServer | download, checked | (no action unless syncOption.delete -> deleteRemote, unchecked) |
| changedOnServer | download, checked | upload NOT checked (would overwrite server change) -> listed as conflict-like |
| changedInBoth | download, unchecked, needsConfirm | upload, unchecked, needsConfirm |
| changedLocally | none (listed, unchecked download) | upload, checked |
| onlyLocal | none (listed, unchecked deleteLocal only if syncOption.delete) | upload, checked |
| same | none | none |
Sync Remote->Local / Local->Remote honour syncOption: ignoreExisting (skip files present on both sides), skipCreate
(skip files missing on target), update (only when source newer, clock-adjusted), delete (add delete actions; checked
only when syncOption.delete is true, and always needsConfirm). Sync both directions = newer side wins per file,
changedInBoth unchecked.
needsConfirm when: any delete action, any changedInBoth, number of checked actions > previewThreshold, or cfg.live and
the run is bulk. When not needed, the plan runs straight away and the result list is shown afterwards.
Download Project uses the compare rules (no syncOption). Compare Project never runs the plan: its files go to the
Compare view (see src/ui below).

## Transfers (Executor)
- New files (a fresh scan found none on the server, or the overwrite check's stat found none) skip the temp file:
  nothing old can be seen half-replaced, and it saves the rename round trip.
- Upload: if checkBeforeOverwrite and a record exists, stat remote; if size/mtime differ from the record, ask
  ConflictResolver (overwrite | skip). Unchanged skip: if local sha256 == Rec.localHash and remote unchanged -> skip.
  The question carries the file being uploaded (`OverwriteContext.localFile`: the editor's text for a remote-editor
  save, the committed copy for a committed-only deploy), and "Show diff" compares the server copy with that file,
  not with the working copy on disk.
- Remote editor saves outside remotePath (no FileRecord): `OutsideRootSaves` keeps the server size+mtime seen when
  the editor read the file (this session) and asks the same question (`OverwriteContext.remotePath` set) when they
  changed. Not checked when the file wasn't read this session or checkBeforeOverwrite is off.
- atomicUpload: upload to `<dir>/.<name>.sftp-tmp-<random>`, then rename onto the target. If the rename fails with
  anything but NOT_FOUND/PERMISSION, fall back to direct upload once and warn once per profile. Missing parent dir ->
  mkdir then retry.
- Download: to `<localdir>/.<name>.sftp-tmp-<random>` then fs.rename; RecentWrites.mark(target) before the rename.
- After each successful transfer: stat both sides, write a FileRecord (StateStore), append HistoryEntry.
- Deletes: remote remove / local unlink (to OS trash is UI's job, not here); record deleted.
- Modes (RemotePermissions): filePerm is set after every upload (on the temp file before the rename when atomic, so
  the file never shows the wrong mode). Without filePerm, an atomic replace keeps the old file's mode: taken from the
  overwrite check's stat, or read in parallel with the temp upload when the adapter `reportsMode` (SFTP). dirPerm is
  set on each folder mkdir had to create (found by stat walking up first). chmod is optional on RemoteFs (SFTP
  SETSTAT, FTP `SITE CHMOD`); a failure never fails the transfer and is warned once per profile.

## Speed (ConcurrencyTuner)
- One tuner per profile, this session only, shared by that profile's queues. Starts at cfg.concurrency (the cap).
- A busy-server refusal (isServerBusy: UNKNOWN code with Failure / too many / channel open / 421...) halves the level
  at once and lowers the cap for the session; the job goes back to the front of the queue once, then fails normally.
- While every slot is busy and files are waiting, work/second is measured over a window at the current level and at
  the other level (half, or double up to the cap); the other level is kept only if more than 10% faster. Work = bytes
  moved + a fixed 64 KB per file, so windows of big and small files compare fairly. The bytes come from the plan
  (`PlanAction.size` -> `TransferJob.size`) and count only for finished uploads and downloads; jobs without a size
  (deletes, folders, skips, failures, single-file commands) count the per-file cost only. Files that started at the
  previous level are not counted. Re-checked every 150 counted files.

## Queue (TransferQueue)
- One queue per profileKey. add(jobs) dedupes by (kind, rel) while waiting. Order: mkdir* first, then transfers,
  deletes last. Up to cfg.concurrency at once. Progress events {done, total, failed, current, paused?}. cancel() drops
  waiting jobs; running ones finish.
- pause(): no new job starts; running ones finish; waiting ones (and jobs added meanwhile) stay queued. resume()
  starts them again. Both call the tuner's resetSample() so the paused time is never measured as slow transfers, and
  completions while paused are reported as not saturated. Cancel while paused works as usual.
- Pause scope is every profile (RuntimeRegistry.pauseAll / resumeAll; queues created while paused start paused),
  because the status bar shows all queues as one count. Cancel Waiting Transfers also ends the paused state, so the
  next save uploads as usual.

## Transfer controls (src/ui)
- TransferProgressPopup: for a queue run with more than 5 jobs, a Notification withProgress (cancellable) titled from
  the queued jobs (`SFTP: Uploading to / Downloading from / Syncing / Deploying to / Transferring with <profile>`),
  message `48 of 126 files · 8 at once · <current file>` ("Paused · ..." while paused), forward-only bar. Cancel =
  queue.cancel(). Words and bar steps are pure (`src/ui/transferProgress.ts`, unit-tested).
- Pause / Resume can't be a button on a VS Code progress pop-up (only Cancel is offered), so they are a status-bar
  button beside the transfer count, the commands sftpSafe.pauseTransfers / resumeTransfers, and entries in Show
  Transfer Queue. Pausing shows a message with Resume / Cancel waiting buttons.
- Upload to All Profiles (AllProfilesUpload + pure `src/core/ProfileFanOut.ts`): targets grouped by sftp.json entry;
  each profile resolved with ConfigLoader.resolveProfile (the remembered profile is not changed); profiles run one
  after another. LiveGuard 'bulk' is asked once per live profile first ("no" skips only that profile), then folders
  go through ProjectSync 'uploadProject' (quiet: no per-profile results page, preview rules unchanged, the profile
  name in the preview title) and files through the queue after that profile's upload ignore rules. One combined
  message: per profile uploaded / failed / skipped, or skipped / failed with the reason.

## Watcher
- Gets raw events from the editor (create/change/delete + absolute path). Settles 300 ms per path. Skips ignored paths
  and RecentWrites. change/create -> upload job (source 'watcher'); delete -> deleteRemote only if watcher.autoDelete.
- Upload on save is a separate trigger (source 'save') into the same queue; the queue dedupe merges save+watcher.

## Connection (ConnectionManager)
- One Connection per profileKey. SFTP: one ssh2 session, operations run in parallel up to concurrency. FTP: a pool of
  up to concurrency basic-ftp clients (one transfer per client).
- Lazy connect. Reconnect on drop with waits 2, 4, 8, 16, 32 s (cap 60), max 5 tries, then a clear error.
  AUTH_FAILED is never retried. Close after idleTimeout seconds unused.

## Server identity (SFTP host keys)
- Every SSH endpoint (each hop and the target) is checked through ssh2's `hostVerifier` by `HostKeyVerifier`
  (src/remote), before any password or key is sent. hostId = `${host lowercased}:${port}`; fingerprint =
  `SHA256:<base64 without padding>` of the key blob, shown with the key type.
- Order: a key marked `@revoked` in known_hosts -> refused, no question. A matching key in known_hosts
  (`KnownHostsFiles`, read only: plain, hashed `|1|salt|hash`, `[host]:port`, wildcards/negation; `@cert-authority`
  lines ignored) or in the `HostKeyStore` (globalState, per machine) -> connect silently. No record of that key type
  anywhere -> modal "Trust and connect" / "Cancel"; trust stores it. A different key -> modal warning with old and new
  fingerprints, "Cancel" first, "Trust the new key" replaces it.
- Refusal = `HostKeyError` (RemoteError code CANCELLED: never retried) with problem unknown | changed | revoked.
  Test Connection shows it as its own failed "Server identity" step with advice; a trusted key shows as an ok step.
- One question at a time per host and key: parallel connects wait for the same answer. Trust is remembered for the
  session even if the store can't be written. ssh2's handshake timer is paused while the question is open.
- `SFTP: Forget Server Identity` (sftpSafe.forgetHostKey) removes a stored key. known_hosts is never written.
- FTPS: basic-ftp checks TLS certificates by default; only the user's `secureOptions.rejectUnauthorized: false`
  turns that off, and then a warning is logged.

## Git deploy (src/git)
- Marker `.sftp-deploy.json` = DeployMarker JSON, at deploy.markerPath or `posix.dirname(remotePath)/.sftp-deploy.json`
  (fallback `remotePath/.sftp-deploy.json` + warning when the parent isn't writable).
- Deploy flow: read marker -> pick target (default HEAD) -> checks (dirty tree: ask stop or committed-only; live
  profile and target not on an allowed branch: stop; marker commit unknown locally: fetch or stop) -> `git diff
  --name-status -M -z <live> <target>` -> map to rel paths under localRoot, apply ignore -> Plan (A/M upload, D
  deleteRemote only if allowDelete else listed unchecked, R upload new + deleteRemote old) with commit list as subtitle
  -> preview always -> run -> write marker only if no failures -> history 'deploy'.
- First deploy (no marker): full upload plan of all tracked files at target, preview.
- Committed-only deploy uploads the file content at the target commit (`git show <sha>:<path>` to a temp file), not
  the working copy.
- Roll back = deploy to marker commit's parent or a chosen older commit.
- What's live = marker + commit subject + commits behind HEAD.
- Drift check = for each file tracked at the live commit (under localRoot, not ignored): remote hash vs sha256 of the
  blob at that commit (fallback: remote size vs blob size). Lists changed and missing files.
- Git runs through the git CLI (path from VS Code's built-in git extension, fallback "git").

## Module contracts (exact public APIs; implement these, add private helpers freely)

### src/config
- `jsonc.ts`: `parseJsonc(text: string): { value: unknown; error?: { offset: number; message: string } }`,
  `lineOf(text: string, offset: number): number`, `findKeyOffset(text: string, keyPath: (string|number)[]): number | undefined`.
- `schema.ts`: `validateAndResolve(raw: unknown, ctx: { text: string; file: string; workspaceRoot: string; configIndex:
  number; profile?: string }): { config?: ResolvedConfig; errors: ConfigError[] }` (applies defaults, merges the
  profile, warns unknownKeys), `listProfiles(raw: unknown): string[]`, `defaultProfileOf(raw: unknown): string | undefined`.
- `ConfigLoader.ts`: `class ConfigLoader { constructor(workspaceRoots: string[], memory: ProfileMemory, logger: Logger,
  containment?, sshConfigs?: SshConfigReader /* undefined = OpenSSH config not read (tests) */);
  load(): Promise<{ configs: ResolvedConfig[]; errors: ConfigError[] }>; get configs(): ResolvedConfig[];
  findFor(localAbsPath: string): ResolvedConfig | undefined; profilesOf(configPath: string, configIndex: number): string[];
  activeProfile(configPath: string, configIndex: number): string | undefined;
  resolveProfile(configPath: string, configIndex: number, profile: string | undefined): { config?; errors } /* no memory change */;
  setActiveProfile(configPath: string, configIndex: number, profile: string | undefined): Promise<void>;
  static profileKey(cfg: ResolvedConfig): string /* `${configPath}#${configIndex}#${profile ?? ''}` */ }`
- `template.ts`: `configTemplate(folderName: string): string` (JSONC with comments, uses "secret:" example).
- `SecretResolver.ts`: `class SecretResolver { constructor(store: SecretStore, prompter: Prompter);
  password(cfg: ResolvedConfig): Promise<string | undefined>; passphrase(cfg: ResolvedConfig): Promise<string | undefined>;
  forget(cfg: ResolvedConfig): Promise<void>; static secretName(cfg: ResolvedConfig, kind: 'password' | 'passphrase'): string }`
  "secret:x" -> store.get('x'), missing -> ask, then offer "Remember" (store.set). undefined password -> returns
  undefined (the adapter decides to ask when no key/agent). passphrase true -> ask (offer remember under secretName).
- `PasswordMigration.ts`: `class PasswordMigration { constructor(store: SecretStore);
  findPlain(configPath: string): Promise<Array<{ keyPath: (string|number)[]; line: number }>>;
  migrate(configPath: string): Promise<number> }` replaces each plain password/passphrase string value in the file text
  with `"secret:<name>"` (keeps all other text byte for byte, keeps line endings), stores the value, returns count.

### src/remote
- `connectOptions.ts`: `buildSshConfig(cfg, secrets: SecretResolver, prompter: Prompter): Promise<ssh2.ConnectConfig[]>`
  (hops first, target last; privateKey read from privateKeyPath with ~ expanded; agent: "pageant" on Windows or a socket path, or `$SSH_AUTH_SOCK`).
- `SftpFs.ts`: `class SftpFs implements RemoteFs { static connect(cfg: ResolvedConfig, secrets: SecretResolver, prompter: Prompter, logger: Logger, hostKeys: HostKeyCheck): Promise<SftpFs> }`
  Supports hops (forwardOut chain), interactiveAuth via prompter, hashFiles via exec `sha256sum` in batches (respect
  cfg.remoteHash), serverNow via temp file in probeDir.
- `FtpFs.ts`: `class FtpFs implements RemoteFs { static connect(cfg, secrets, prompter, logger): Promise<FtpFs> }` using basic-ftp; hashFiles undefined. File times come from MDTM when the listing has none (plain LIST, no MLSD), so list() and stat() agree.
- `ConnectionManager.ts`: `type RemoteFsFactory = (cfg: ResolvedConfig) => Promise<RemoteFs>;
  class ConnectionManager { constructor(factory: RemoteFsFactory, logger: Logger, timers?: { setTimeout, clearTimeout });
  get(cfg: ResolvedConfig): Connection; disposeAll(): Promise<void> }` plus `class ManagedConnection implements Connection`
  with an `onStateChange(listener: (s: 'connecting'|'connected'|'idle'|'closed'|'failed') => void)` method.

### src/core
- `paths.ts`: `toRemote(cfg, rel): string; toLocal(cfg, rel): string; relFromLocal(cfg, abs): string | undefined;
  relFromRemote(cfg, remoteAbs): string | undefined; joinRemote(...parts): string`.
- `ignore.ts`: `class IgnoreRules { static create(cfg: ResolvedConfig): Promise<{ upload: IgnoreMatcher; download: IgnoreMatcher; base: IgnoreMatcher }> }`.
- `hash.ts`: `sha256File(abs: string): Promise<string>; sha256Buffer(b: Buffer): string`.
- `LocalScanner.ts`: `scanLocal(root: string, matcher: IgnoreMatcher): Promise<Map<string, LocalEntry>>` (files and dirs).
- `RemoteScanner.ts`: `scanRemote(conn: Connection, remoteRoot: string, matcher: IgnoreMatcher, onProgress?: (files: number) => void,
  parallel = 4): Promise<Map<string, RemoteEntry & { rel: string }>>`.
- `FileStateStore.ts`: `class FileStateStore implements StateStore { static open(filePath: string): Promise<FileStateStore> }` (debounced writes, 500 ms).
- `JsonlHistory.ts`: `class JsonlHistory implements HistoryLog { constructor(filePath: string, retentionDays = 90) }`.
- `clock.ts`: `measureClockOffset(conn: Connection, probeDir: string): Promise<number>`.
- `Comparer.ts`: `class Comparer { constructor(deps: { state: StateStore; profileKey: string; clockOffsetMs: number;
  hashLocal(rel: string): Promise<string>; remoteHashes?: Map<string, string> });
  classify(rel: string, local?: LocalEntry, remote?: RemoteEntry): Promise<Category> }`.
- `Planner.ts`: `class Planner { constructor(cfg: ResolvedConfig, comparer: Comparer);
  planDownloadProject(local: Map<string, LocalEntry>, remote: Map<string, RemoteEntry>): Promise<Plan>;
  planUploadProject(local, remote): Promise<Plan>;
  planSync(direction: 'download' | 'upload' | 'both', local, remote): Promise<Plan> }`.
  Use `finalizePlan` and `emptyCounts` from `src/core/planUtils.ts` (already written) to set needsConfirm and counts.
- Already written, reuse don't copy: `src/core/paths.ts`, `src/core/hash.ts`, `src/core/planUtils.ts`.
  Directories are never planned as separate actions for transfers (executor makes parents); empty-dir creation and
  dir deletion are planned as mkdir*/delete* with rel ending in '/'.
- `Executor.ts`: `class Executor { constructor(deps: { cfg: ResolvedConfig; profileKey: string; conn: Connection; state: StateStore;
  history: HistoryLog; recent: RecentWrites; conflicts: ConflictResolver; logger: Logger; contentFor?: (rel: string) => Promise<string | undefined> /* local file to upload instead of the working copy, for committed-only deploys */ });
  run(job: { kind: ActionKind; rel: string; source: JobSource }, opts?: { force?: boolean; commit?: string }): Promise<'ok' | 'skipped' | 'failed'> }`.
- `TransferQueue.ts`: `class TransferQueue { constructor(runner: { run(job, opts?): Promise<'ok'|'skipped'|'failed'> }, concurrency: number, logger: Logger);
  add(jobs: TransferJob[], opts?: { force?: boolean; commit?: string }): Promise<{ ok: number; skipped: number; failed: string[] }>;
  runPlan(plan: Plan, source: JobSource, opts?): Promise<{ ok: number; skipped: number; failed: string[] }>;
  onProgress(listener: (p: QueueProgress) => void): () => void; cancel(): void; pause(): void; resume(): void;
  get isPaused(): boolean; get atOnce(): number; get runningCount(): number; get pending(): TransferJob[] }`.
- `RecentWritesMap.ts`: `class RecentWritesMap implements RecentWrites` (default ttl 3000 ms, case-insensitive on Windows).
- `LiveGuard.ts`: `liveGuardMode(cfg: ResolvedConfig, trigger: 'uploadOnSave' | 'watcher' | 'bulk'): GuardMode`
  (non-live -> 'allow'); `class LiveGuard { constructor(prompter: Prompter); allow(cfg, trigger, what: string): Promise<boolean> }`
  ('off' -> false, 'ask' -> modal choose "Upload to LIVE" / "Cancel").

### src/watcher
- `Watcher.ts`: `class Watcher { constructor(deps: { cfg: ResolvedConfig; matcher: IgnoreMatcher; recent: RecentWrites;
  guard: LiveGuard; enqueue: (jobs: TransferJob[]) => void; settleMs?: number });
  handle(event: 'create' | 'change' | 'delete', localAbsPath: string): void; dispose(): void }`.

### src/git
- `GitCli.ts`: `class GitCli { constructor(gitPath: string, cwd: string);
  root(): Promise<string>; head(): Promise<string>; currentBranch(): Promise<string | undefined>; isDirty(): Promise<boolean>;
  resolve(ref: string): Promise<string | undefined>; hasCommit(sha: string): Promise<boolean>;
  isAncestor(a: string, b: string): Promise<boolean>; branchesContaining(sha: string): Promise<string[]>;
  diff(from: string, to: string): Promise<GitChange[]>; log(from: string | undefined, to: string, max = 50): Promise<Array<{ sha: string; subject: string }>>;
  listFiles(commit: string): Promise<string[]>; showBlob(commit: string, path: string): Promise<Buffer>;
  parent(sha: string): Promise<string | undefined>; userName(): Promise<string>; fetch(): Promise<void>; workingChanges(): Promise<GitChange[]> }`.
- `gitPlan.ts`: `planFromGitChanges(cfg: ResolvedConfig, changes: GitChange[], opts: { title: string; subtitle?: string;
  allowDelete: boolean; ignore: IgnoreMatcher; repoRelPrefix: string /* localRoot relative to repo root, POSIX, '' or 'sub/' */ }): Plan`.
- `DeployService.ts`: `class DeployService { constructor(deps: { cfg: ResolvedConfig; git: GitCli; conn: Connection; ignore: IgnoreMatcher; logger: Logger });
  markerPath(): string; readMarker(): Promise<DeployMarker | undefined>; writeMarker(m: DeployMarker): Promise<void>;
  prepare(targetRef: string, opts: { committedOnly: boolean; rollback?: boolean }): Promise<{ plan: Plan; target: { sha: string; branch: string }; live?: DeployMarker; problems: string[]; contentFor: (rel: string) => Promise<string | undefined> }>;
  whatsLive(): Promise<{ marker: DeployMarker; subject?: string; behind?: number } | undefined>;
  checkDrift(): Promise<{ changed: string[]; missing: string[]; checked: number; method: 'hash' | 'size' }> }`.
  `problems` = blocking reasons in plain words (empty = OK to show preview).

### src/ui (vscode only) and src/extension.ts
Commands (ids `sftpSafe.*`, titles "SFTP: ..."): config, setProfile, upload, download, uploadActiveFile,
downloadActiveFile, uploadProject, downloadProject, compareProject, compareWithRemote, compare.refresh, compare.clear,
compare.open, compare.diff, compare.download, compare.upload, compare.deleteRemote, compare.deleteLocal,
syncLocalToRemote, syncRemoteToLocal, syncBoth,
uploadChangedFiles, diffWithRemote, deployCommit, rollback, whatsLive, checkDrift, forgetPassword, forgetHostKey, migrateSecrets,
showQueue, cancelQueue, pauseTransfers, resumeTransfers, uploadToAllProfiles, showHistory, showOutput, remoteExplorer.refresh, remoteExplorer.openRemote,
remoteExplorer.editInLocal, remoteExplorer.download, remoteExplorer.delete, remoteExplorer.newFile,
remoteExplorer.newFolder, remoteExplorer.downloadSelected, remoteExplorer.deleteSelected, remoteExplorer.diffWithLocal,
remoteExplorer.compareWithLocal, remoteExplorer.uploadHere, revealInRemote.
Parts: VscodeSecretStore, VscodePrompter, OutputLogger, VscodeConflictResolver (Overwrite / Show diff / Cancel),
PlanPreview (webview: grouped list, tick boxes, counts, total size, Run / Cancel), StatusBar (profile name, red when
live, queue progress "3 of 12"), RemoteExplorer (TreeDataProvider, 30 s listing cache, auto refresh after changes;
listing via RemoteDirLister: hides remoteExplorer.filesExclude, sorts configs by remoteExplorer.order, shows a symlink
as the file or folder it points to (stat follows the link; FTP: a working folder listing = folder) with a link icon
and "link", a broken link as a file marked "broken link" that can't be opened, downloaded or diffed; deleting a link
removes the link only, never its target),
Remote Explorer details:
- The view is a TreeView with canSelectMany. Row commands get (clicked row, selected rows); `RemoteSelection`
  (no vscode) decides what they act on: all selected rows when the clicked one is among them, else the clicked one;
  `topLevel()` drops rows inside a selected folder, root or link-to-folder of the same profile. Labels and the delete
  question come from it ("Download (3 files)", "Delete 2 files and 1 folder on host?"). The view header shows
  "N selected" while more than one row is. Menu titles are fixed in package.json, so the multi-row menu shows
  "Download Selected" / "Delete Selected on Server..." (when `listMultiSelection`) and the count is in the header,
  the question and the status messages.
- Rows have stable ids (`profileKey + "\n" + path`, `nodeId`) and one object per id; `getParent` uses
  `RemoteTreePaths.parentOf`. Reveal in Remote Explorer maps a local path with `RemoteTreePaths.remoteFor`, stats it
  (not on the server = a message), then `TreeView.reveal` (fails when filesExclude hides it = a message).
- Delete on Server: one modal question per profile; live profiles: `liveGuard.bulk: "off"` refuses, otherwise the
  question itself (button "Delete from LIVE") is the guard. Folders go with everything inside; links lose only the link.
- Upload Here (folders and the top row): file dialog for files and folders; `UploadHerePlanner` maps them into the
  folder (a picked folder keeps its name and layout) and applies the upload ignore rules at the destination. Files
  already on the server: one question (Replace them / Skip those / cancel). LiveGuard 'bulk' applies. A file picked
  from its own place in the project is queued on the profile's queue as a normal upload; others go through
  `makeQueue(contentFor, editorKey)`, so their records never stand for the project's own copy.
- Compare with Local: a file = diff (server left, local right); a folder or the top row = Compare Project for that
  folder (preview, never runs). Switch this to the Compare side-bar view once it exists.
- New Folder / New File and the sftp:// provider's createDirectory use the profile's `RemotePermissions`
  (`ProfileRuntime.perms`): dirPerm on each folder created, filePerm on new files; saves outside remotePath
  (`OutsideRootSaves`) also set filePerm. Saves inside remotePath go through the Executor, which already does.
- Links are never followed for deletes: `RemoteEntryProbe.ownType` reads the entry's type from its parent folder's
  listing (stat follows links). `ProfileRuntime.deleteRemote` re-checks every folder delete with it (a link is then
  only unlinked) and refuses remotePath itself and "/". The provider's delete uses ownType; its readDirectory shows a
  link as Directory|SymbolicLink or File|SymbolicLink (`RemoteEntryProbe.listResolved`).
RemoteFileSystemProvider (scheme "sftp", `sftp://<profile-id>/<path>`), HistoryView, OldExtensionCheck (if
liximomo.sftp, Natizyskunk.sftp or fibanez.sftp-sync-maintained is enabled, ask to disable it), save handler,
downloadOnOpen handler, watcher bridge (vscode.workspace.createFileSystemWatcher).

Compare view (`sftpSafe.compare`, first view in the SFTP container):
- `compareModel.ts` (no vscode): CompareResults (entries per Planner category from the download-direction compare
  plan, folder-only rows left out, "same" count; `targets(refs, action)`; `withRecompared(rels, plan)`), the actions per
  category (row icons / right-click menu / group header), contextValues (`sftpSafe.cmpFile|i:diff|m:upload|`, matched
  in package.json by `/[|]i:x[|]/` inline and `/[|][im]:x[|]/` in the menu), texts (time ago, delete and overwrite
  questions, scope label), normalizeScope.
- `CompareView.ts`: thin TreeDataProvider (multi-select), header = "profile · time ago", refreshed every 30 s.
- `CompareCommands.ts`: Compare Project = `ProjectSync.comparePlan(cfg, '')`; Compare with Remote = comparePlan per
  folder + `ProjectSync.compareFiles(cfg, rels)` (stats just those files on both sides, same Comparer/Planner). Actions
  go through `TransferCommands.files` (TransferQueue -> Executor). Deletes ask with a modal naming count and side; local
  deletes are a deleteLocal job (permanent; the Executor marks RecentWrites so the watcher ignores it). Download/upload over the other side's change (changedInBoth) asks, then approves those
  rels with the ConflictResolver so the executor doesn't ask again. Uploads and server deletes pass LiveGuard 'bulk'.
  After an action the files are compared again (compareFiles) and moved with `withRecompared`.
- `ExplorerSelection.ts`: Explorer (uri, uris) -> per-profile folders and files.

## Test helpers (already written, in test/helpers)
- `config.ts`: `makeConfig(overrides)` -> a full ResolvedConfig.
- `MemoryRemoteFs.ts`: in-memory RemoteFs (`put`, `get`, `clock`, `failOn`, `hashSupported`, `renameSupported`, `calls`,
  modes: `modeOf`, `chmod`, `chmodSupported`, `newFileMode`/`newDirMode`; in-place overwrite keeps a file's mode) and `FakeConnection`.
- `fakes.ts`: MemoryLogger, MemorySecrets, ScriptedPrompter, MemoryState, MemoryHistory, FixedConflicts.
- `vscode.ts`: stub for the 'vscode' module in unit tests (vitest alias).
