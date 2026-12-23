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
defaultProfile, concurrency (8 SFTP / 2 FTP). Accepted and ignored with no error: remoteTimeOffsetInHours (clock offset is
measured), useTempFile/openSsh (atomic upload replaces them), limitOpenFilesOnRemote, sshConfigPath, sshCustomParams,
remoteExplorer, filePerm, dirPerm.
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
Download Project uses the compare rules (no syncOption). Compare Project shows the plan, never runs it.

## Transfers (Executor)
- New files (a fresh scan found none on the server, or the overwrite check's stat found none) skip the temp file:
  nothing old can be seen half-replaced, and it saves the rename round trip.
- Upload: if checkBeforeOverwrite and a record exists, stat remote; if size/mtime differ from the record, ask
  ConflictResolver (overwrite | skip). Unchanged skip: if local sha256 == Rec.localHash and remote unchanged -> skip.
- atomicUpload: upload to `<dir>/.<name>.sftp-tmp-<random>`, then rename onto the target. If the rename fails with
  anything but NOT_FOUND/PERMISSION, fall back to direct upload once and warn once per profile. Missing parent dir ->
  mkdir then retry.
- Download: to `<localdir>/.<name>.sftp-tmp-<random>` then fs.rename; RecentWrites.mark(target) before the rename.
- After each successful transfer: stat both sides, write a FileRecord (StateStore), append HistoryEntry.
- Deletes: remote remove / local unlink (to OS trash is UI's job, not here); record deleted.

## Speed (ConcurrencyTuner)
- One tuner per profile, this session only, shared by that profile's queues. Starts at cfg.concurrency (the cap).
- A busy-server refusal (isServerBusy: UNKNOWN code with Failure / too many / channel open / 421...) halves the level
  at once and lowers the cap for the session; the job goes back to the front of the queue once, then fails normally.
- While every slot is busy and files are waiting, files/second is measured over a window at the current level and at
  the other level (half, or double up to the cap); the other level is kept only if more than 10% faster. Files that
  started at the previous level are not counted. Re-checked every 150 counted files.

## Queue (TransferQueue)
- One queue per profileKey. add(jobs) dedupes by (kind, rel) while waiting. Order: mkdir* first, then transfers,
  deletes last. Up to cfg.concurrency at once. Progress events {done, total, failed, current}. cancel() drops waiting
  jobs; running ones finish.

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
- `ConfigLoader.ts`: `class ConfigLoader { constructor(workspaceRoots: string[], memory: ProfileMemory, logger: Logger);
  load(): Promise<{ configs: ResolvedConfig[]; errors: ConfigError[] }>; get configs(): ResolvedConfig[];
  findFor(localAbsPath: string): ResolvedConfig | undefined; profilesOf(configPath: string, configIndex: number): string[];
  activeProfile(configPath: string, configIndex: number): string | undefined;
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
- `FtpFs.ts`: `class FtpFs implements RemoteFs { static connect(cfg, secrets, prompter, logger): Promise<FtpFs> }` using basic-ftp; hashFiles undefined.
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
  onProgress(listener: (p: QueueProgress) => void): () => void; cancel(): void; get pending(): TransferJob[] }`.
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
downloadActiveFile, uploadProject, downloadProject, compareProject, syncLocalToRemote, syncRemoteToLocal, syncBoth,
uploadChangedFiles, diffWithRemote, deployCommit, rollback, whatsLive, checkDrift, forgetPassword, forgetHostKey, migrateSecrets,
showQueue, cancelQueue, showHistory, showOutput, remoteExplorer.refresh, remoteExplorer.openRemote,
remoteExplorer.editInLocal, remoteExplorer.download, remoteExplorer.delete, remoteExplorer.newFile,
remoteExplorer.newFolder.
Parts: VscodeSecretStore, VscodePrompter, OutputLogger, VscodeConflictResolver (Overwrite / Show diff / Cancel),
PlanPreview (webview: grouped list, tick boxes, counts, total size, Run / Cancel), StatusBar (profile name, red when
live, queue progress "3 of 12"), RemoteExplorer (TreeDataProvider, 30 s listing cache, auto refresh after changes),
RemoteFileSystemProvider (scheme "sftp", `sftp://<profile-id>/<path>`), HistoryView, OldExtensionCheck (if
liximomo.sftp, Natizyskunk.sftp or fibanez.sftp-sync-maintained is enabled, ask to disable it), save handler,
downloadOnOpen handler, watcher bridge (vscode.workspace.createFileSystemWatcher).

## Test helpers (already written, in test/helpers)
- `config.ts`: `makeConfig(overrides)` -> a full ResolvedConfig.
- `MemoryRemoteFs.ts`: in-memory RemoteFs (`put`, `get`, `clock`, `failOn`, `hashSupported`, `renameSupported`, `calls`) and `FakeConnection`.
- `fakes.ts`: MemoryLogger, MemorySecrets, ScriptedPrompter, MemoryState, MemoryHistory, FixedConflicts.
- `vscode.ts`: stub for the 'vscode' module in unit tests (vitest alias).
