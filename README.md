<img src="media/icon.png" width="96" alt="SFTP Sync Safe logo: a blue shield with up and down arrows">

# SFTP Sync Safe

Upload, download, sync and git-deploy a website over SFTP, FTP or FTPS from VS Code, with the safety a live site needs:

- **No passwords in project files.** `"password": "secret:my-site"` reads it from VS Code's secret storage, encrypted with Windows' own protection for your login. It is not shown in Windows Credential Manager.
- **No silent overwrites.** Before an upload, the server copy is checked. If it changed since you last downloaded it, you choose: overwrite, show diff, or cancel.
- **Download Project fetches only what differs.** It compares every file and downloads only what is new or changed on the server. Your local edits are never overwritten without asking.
- **Preview before anything risky.** Deletes, conflicts, big runs and bulk uploads to a live site show a list with tick boxes first.
- **Live-server guard.** A profile marked `"live": true` shows red in the status bar and asks before bulk uploads.
- **Atomic transfers.** Files are uploaded to a temp name and renamed into place, so visitors never load a half-written file.
- **Git deploy.** Deploy exactly what changed between the live commit and yours; roll back; check for files edited by hand on the server.
- **Server identity checked before you log in (SFTP).** The first time you connect to a server (and each jump host), it shows the server's key fingerprint (`SHA256:...`) and asks before trusting it; the answer is remembered on this PC. Servers already in your OpenSSH `~/.ssh/known_hosts` are trusted silently (that file is only read, never changed). If a server's key ever changes, the connection stops with a warning before any password is sent: that happens after a server reinstall, or when someone is intercepting the connection. Ask your host before choosing "Trust the new key". **Forget Server Identity** removes a saved key. FTPS checks the server's certificate as usual.
- **One shared connection** with retries that back off, so the server's firewall doesn't ban you.

Existing `.vscode/sftp.json` files from the liximomo / Natizyskunk / fibanez7 "SFTP" extensions work unchanged. Disable the old extension, or both will upload on save.

## Install

Build the `.vsix` (see Development), then in VS Code: Extensions view, `...` menu, **Install from VSIX...**

## Set up

Run **SFTP: Config** to create `.vscode/sftp.json`:

```jsonc
{
  "name": "My site",
  "protocol": "sftp",
  "host": "example.com",
  "username": "deploy",
  "password": "secret:my-site",          // asked once, kept in VS Code's secret storage
  "uploadOnSave": true,
  "profiles": {
    "test": { "remotePath": "/home/site/test.example.com" },
    "live": {
      "remotePath": "/home/site/public_html",
      "live": true,
      "liveGuard": { "uploadOnSave": "ask", "bulk": "ask" },
      "deploy": { "allowedBranches": ["master"], "allowDelete": false }
    }
  },
  "defaultProfile": "test"
}
```

If your file still holds a plain password, the extension offers to move it into secret storage.

### New settings

| Key | Default | What it does |
| --- | --- | --- |
| `password` / `passphrase` as `secret:<name>` | none | Reads the value from secret storage |
| `live` | `false` | Marks a profile as the live site |
| `liveGuard` | `{ uploadOnSave: "allow", watcher: "allow", bulk: "ask" }` | `allow`, `ask` or `off` per trigger, on live profiles |
| `checkBeforeOverwrite` | `true` | Overwrite check before each upload |
| `atomicUpload` | `true` | Upload to a temp name, then rename. New files go straight on (nothing old to protect), which is faster |
| `concurrency` | `8` SFTP, `2` FTP | Most files moved at once. SFTP uses one connection for all of them; FTP needs one connection each. The extension adjusts below this by itself for the session: it halves at once if the server refuses for being busy (and retries those files once), and while many files are waiting it compares speeds (e.g. 8 vs 4) and keeps the faster. Changes are logged in the output panel |
| `previewThreshold` | `20` | Show the list first when more files than this would change |
| `remoteHash` | `"auto"` | Ask the server for file fingerprints (`sha256sum` over SSH) when possible; `"off"` uses size and time only |
| `deploy.allowedBranches` | `["master"]` | Branches that may be deployed to a live profile |
| `deploy.allowDelete` | `false` | Whether a git deploy deletes files removed in git |
| `deploy.markerPath` | one folder above `remotePath` | Where `.sftp-deploy.json` (the live commit) is kept |
| `idleTimeout` | `600` | Seconds before an unused connection closes |
| `remoteExplorer.filesExclude` | `[]` | Old-plugin key, now used. Patterns (like `.gitignore`, relative to `remotePath`) of files and folders hidden in the Remote Explorer, e.g. `["**/*.log", "cache/"]`. Only hides them there; transfers use `ignore` |
| `remoteExplorer.order` | `0` | Position of this config among several in the Remote Explorer: lower first, equal ones in file order |

`remoteTimeOffsetInHours`, `useTempFile` and `openSsh` are no longer needed: the clock difference is measured, and uploads are atomic by default.

### Settings from the old extension that work again

| Key | Default | What it does |
| --- | --- | --- |
| `filePerm` | not set | Permissions for every uploaded file, written like chmod: `644`, `"644"` or `"0644"`. Not set (or `false`): new files get the server's default, and a file that is replaced keeps the permissions it had (the temp-file upload no longer resets them, on SFTP). On FTP it uses `SITE CHMOD`; if the server refuses, you get one warning and uploads carry on |
| `dirPerm` | not set | Permissions for every folder the extension creates on the server, e.g. `755`. Folders that already exist are not changed |
| `sshConfigPath` | `~/.ssh/config` (when it exists) | OpenSSH config to read for SFTP. If `host` matches a `Host` entry there, its `HostName`, `Port`, `User`, `IdentityFile` (the first one that exists) and `ProxyJump` (as `hop`) are used for anything `sftp.json` doesn't set itself. `*`, `?` and `!` patterns work; the first value found wins, like OpenSSH. `Include` and `Match` lines are skipped (logged once) |

`sshCustomParams` is still accepted but has no effect (it was for the old extension's OpenSSH mode); you get one warning in the output panel.

## Everyday commands

All under **SFTP:** in the command palette (Ctrl+Shift+P) and on the Explorer right-click menu.

- **Download Project** compares the whole server folder with yours and downloads what is new or changed there. Files you changed, and files that exist only on your side, are listed unticked and left alone.
- **Compare Project** compares the same way without downloading, and puts the result in the **Compare** view in the SFTP side bar.
- **Compare with Remote** (Explorer right-click on a folder, or on one or more files): compares just that folder or those files. Results go to the Compare view.
- **Upload Project**, **Sync Local -> Remote**, **Sync Remote -> Local**, **Sync Both Directions**.
- **Upload / Download** a file or folder, **Diff with Remote**.
- **Upload Changed Files**: files changed in git and not yet committed.
- **Set Profile**: switch between test and live.
- **Upload to All Profiles**: right-click files, folders or the project folder (several at once is fine) to upload them to every profile of that `sftp.json`, one profile after another. Each profile uses its own `remotePath` and ignore rules; folders are compared and previewed as with **Upload**. LIVE profiles ask first, and "Cancel" skips just that profile. One message at the end gives each profile's uploaded / failed counts.
- **Pause Transfers** / **Resume Transfers**: files already moving finish; the rest wait until you resume. Applies to every profile (the status bar shows them all together). The status bar shows `Paused · 48 of 126` and a Pause / Resume button next to the count while transfers run.
- **Cancel Waiting Transfers**: drops the files not yet started; running ones finish.
- **Show History**: every upload, download, delete and deploy, kept 90 days in `.vscode/sftp-history.jsonl`.
- **Test Connection**: checks one step at a time and stops at the first problem, with what to try: address found, port open, server answers (and is the right kind), server identity, login, remote folder exists, can write, can rename, file fingerprints, server clock. Results are in the SFTP Sync Safe output panel. Login is tried only once, so a wrong password can't get your IP blocked.
- **Change Saved Password**: pick the server and which password, type the new one twice. Saved passwords are never shown.
- **Forget Saved Password**: the next connection asks again.
- **Forget Server Identity**: pick a saved server key to remove; the next connection shows the key and asks again.

Runs of more than 5 files show a progress pop-up: `SFTP: Uploading to My site (test)`, `48 of 126 files · 8 at once · css/site.css`, a progress bar, and **Cancel** (drops the waiting files; running ones finish). VS Code's progress pop-ups can only have a Cancel button, so Pause / Resume are the status-bar button right beside the transfer count.

The **SFTP** side bar has the Compare view, a Remote Explorer (server files open as normal editable tabs) and the History view.

### Compare view

The last compare stays here until you clear it. The header shows the server and how long ago it ran ("My site (test) · 2 min ago"). Files are grouped: New on server, Changed on server, Changed in both, Changed locally only, Only local, then how many files are the same.

- Click a file to see the server copy next to yours (files on one side only just open).
- Each file has buttons for what makes sense: download, upload, diff, delete. Files changed on both sides show only the diff button; download or upload them from the right-click menu (it asks first, because either replaces someone's change).
- Group headers have buttons for the whole group (download all, upload all, delete all).
- Select several files with Ctrl or Shift to act on them together.
- Deletes always ask first and say how many files and on which side. Deletes are permanent. Uploads on a live profile also ask the live-site question; server deletes on a live profile ask a second time, naming the LIVE server.
- After each action those files are compared again and move to where they now belong. **Compare Again** (refresh button) re-runs the same compare; **Clear** empties the view.

### Remote Explorer

In the Remote Explorer you can select several files and folders (Ctrl+click, Shift+click); the header shows how many.
Right-click for:

- **Open (editable)**: the server file in a tab; saving uploads it, with the overwrite check.
- **Edit in Local**: download to your project copy and open that. **Diff with Local**: server copy beside yours.
- **Download** / **Download Selected**: files are downloaded; a folder gets the Download Project list for that folder.
- **Upload Here...** (on a folder): pick files or folders on your PC; they go into that server folder (a folder keeps
  its name and what is inside it). Your upload ignore rules apply. If some files are already there, you are asked once
  whether to replace them or skip them; a live profile asks first, as for any bulk upload.
- **Compare with Local**: a file shows the diff; a folder shows the compare list without changing anything.
- **New File / New Folder on Server**: they get `filePerm` / `dirPerm` when set.
- **Delete on Server...** / **Delete Selected on Server...**: one question naming how many; a folder goes with
  everything inside it, a link loses only the link. On a live profile with `liveGuard.bulk: "off"` it refuses.

**SFTP: Reveal in Remote Explorer** (Explorer and editor tab right-click menus) opens the Remote Explorer at the server
copy of a local file or folder.
Saving a server file asks first if it changed on the server since you opened it, also for files outside `remotePath`;
**Show diff** compares the server copy with the text you are saving. Symlinks show as the file or folder they point to,
marked "link" (broken ones are marked "broken link" and can't be opened); deleting a link removes only the link.

## Git deploy

- **Deploy Commit to Profile**: reads the live commit from `.sftp-deploy.json` on the server, works out what changed up to the commit you pick, shows the list, uploads it, then records the new live commit. A failed file means the live commit is not moved.
- **Roll Back**: deploys an older commit the same way.
- **What's Live?**: live commit, who deployed it, when, and how far behind your branch it is.
- **Check for Drift**: lists files changed on the server by hand since the last deploy.

## Files it writes in your project

`.vscode/sftp-state.json` (what was last transferred) and `.vscode/sftp-history.jsonl` (history). Add both to `.gitignore`.

## Development

```
npm install
npm run typecheck
npm test             # unit + integration tests (local test servers only)
npm run test:vscode  # the extension inside a real VS Code (downloads VS Code once into .vscode-test/)
npm run package      # makes sftp-sync-safe-<version>.vsix
```

See `docs/DESIGN.md` for how the parts fit, and `docs/TESTING.md` for the test layers (and how to remove the
dev-only test libraries).
