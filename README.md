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

`remoteTimeOffsetInHours`, `useTempFile` and `openSsh` are no longer needed: the clock difference is measured, and uploads are atomic by default.

## Everyday commands

All under **SFTP:** in the command palette (Ctrl+Shift+P) and on the Explorer right-click menu.

- **Download Project** compares the whole server folder with yours and downloads what is new or changed there. Files you changed, and files that exist only on your side, are listed unticked and left alone.
- **Compare Project** shows the same list without downloading.
- **Upload Project**, **Sync Local -> Remote**, **Sync Remote -> Local**, **Sync Both Directions**.
- **Upload / Download** a file or folder, **Diff with Remote**.
- **Upload Changed Files**: files changed in git and not yet committed.
- **Set Profile**: switch between test and live.
- **Show History**: every upload, download, delete and deploy, kept 90 days in `.vscode/sftp-history.jsonl`.
- **Test Connection**: checks one step at a time and stops at the first problem, with what to try: address found, port open, server answers (and is the right kind), server identity, login, remote folder exists, can write, can rename, file fingerprints, server clock. Results are in the SFTP Sync Safe output panel. Login is tried only once, so a wrong password can't get your IP blocked.
- **Change Saved Password**: pick the server and which password, type the new one twice. Saved passwords are never shown.
- **Forget Saved Password**: the next connection asks again.
- **Forget Server Identity**: pick a saved server key to remove; the next connection shows the key and asks again.

The **SFTP** side bar has a Remote Explorer (server files open as normal editable tabs) and the History view.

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
npm test
npm run package      # makes sftp-sync-safe-<version>.vsix
```

See `docs/DESIGN.md` for how the parts fit.
