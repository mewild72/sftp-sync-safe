# Testing SFTP Sync Safe

Three layers. Each one runs on this PC and in CI (`.github/workflows/ci.yml`). None of them touches a real
server: every server is started by the test itself on 127.0.0.1 with a random port and a temp folder.

| Layer | What it checks | Run it | Needs |
|---|---|---|---|
| Unit (`test/unit`) | One class at a time, with fakes (`test/helpers`) instead of servers and VS Code. | `npm run test:unit` | nothing extra |
| Integration (`test/integration`) | The real SFTP and FTP code against real local servers: every file operation, logins, errors, and the Executor + TransferQueue running real plans. | `npm run test:integration` | `ssh2` (already a dependency), `ftp-srv` (dev only) |
| In-editor (`test/vscode`) | The built extension inside a real VS Code: it activates, every command and view is registered, and SFTP: Test Connection, Upload Active File and Download Project work against a local SFTP server. | `npm run test:vscode` | `@vscode/test-electron` (dev only) |

`npm test` runs the unit and integration layers (vitest). The in-editor layer is separate because it
downloads VS Code.

## Integration tests

- `test/integration/helpers/sftpTestServer.ts`: a small SSH/SFTP server built on `ssh2`.
- `test/integration/helpers/ftpTestServer.ts`: an FTP server built on `ftp-srv`, with passive data ports
  in a small range and an FTPS variant (explicit TLS, `AUTH TLS`).
- `test/integration/helpers/selfSignedCert.ts`: makes the FTPS server's certificate when the test starts,
  with `node:crypto` only. Nothing secret is checked in. The FTPS test connects with
  `secureOptions: { rejectUnauthorized: false }` because the certificate is self-signed, and also checks that
  the default (certificates checked) refuses it.
- `test/integration/ftp.test.ts`: every FtpFs method (list, stat, upload, download, mkdir, remove, removeDir,
  rename, readText, writeText, chmod via `SITE CHMOD`, serverNow), wrong password, connection refused, an
  upload + download plan through the Executor and TransferQueue, and FTPS.

## In-editor tests

`npm run test:vscode` does three things:

1. `node esbuild.mjs` builds the extension (`dist/extension.js`), as for the .vsix.
2. `node test/vscode/build.mjs` bundles the tests into `out/test/vscode/`.
3. `node out/test/vscode/runTests.js`:
   - starts the local SFTP test server and makes a temp workspace whose `.vscode/sftp.json` points at it;
   - downloads VS Code into `.vscode-test/` the first time (about 100 MB from update.code.visualstudio.com;
     later runs reuse it; the folder is in `.gitignore`);
   - starts that VS Code with the extension loaded and runs `test/vscode/suite/index.ts` inside it. The suite
     uses a tiny runner (`suite/MiniRunner.ts`), so no test library is needed.
   - VS Code gets a temp home folder, settings folder and extensions folder, so it never reads this PC's
     `~/.ssh`, settings or extensions. Telemetry, update checks and AI features are switched off in it.
   - When the suite finishes, VS Code closes itself, and the server and temp folders are removed.

On Linux it needs a display: `xvfb-run -a npm run test:vscode` (that's how CI runs it).

### The test-only hook

A test can't click the "First connection ... Trust and connect" question. `src/ui/TestModePrompter.ts` answers
that one question, and only when both are true: VS Code runs the extension in test mode (only
`@vscode/test-electron` does that) and the env var `SFTP_SAFE_TEST=1` is set (only `runTests.ts` sets it).
In every other case the extension uses the normal prompts. A changed server key is never answered for you.

## Removing the dev-only test libraries later

`@vscode/test-electron` and `ftp-srv` are dev dependencies only: nothing in the extension (`src/`, the .vsix)
uses them. To remove them without breaking anything else:

### Remove the in-editor tests (`@vscode/test-electron`)

1. `npm uninstall @vscode/test-electron`
2. Delete the folder `test/vscode/` and the downloaded editor folder `.vscode-test/`.
3. In `package.json`, delete the script line `"test:vscode": ...`.
4. In `.github/workflows/ci.yml`, delete the whole `vscode:` job (from the comment
   `# Runs the extension inside a real VS Code` to the end of the file).
5. In `.gitignore`, the line `.vscode-test/` can go.
6. Optional: delete `src/ui/TestModePrompter.ts` and `test/unit/ui/TestModePrompter.test.ts`, and in
   `src/extension.ts` change the line `const prompter = TestModePrompter.wrap(new VscodePrompter(), ...);`
   back to `const prompter = new VscodePrompter();` and remove its import. (Leaving them in is harmless:
   the hook does nothing outside test runs.)
7. Delete the "In-editor tests" section and the in-editor row of the table above.

### Remove the FTP integration tests (`ftp-srv`)

1. `npm uninstall ftp-srv`
2. Delete `test/integration/ftp.test.ts`, `test/integration/helpers/ftpTestServer.ts` and
   `test/integration/helpers/selfSignedCert.ts`.
3. Keep `test/integration/helpers/sftpTestServer.ts` (the SFTP tests and the in-editor tests use it).
4. FtpFs is still covered by the fast fakes in `test/unit/remote/FtpFs.test.ts`.
5. Update the integration row and section above.

There are no test fixtures to delete: the FTPS certificate is made at run time.

Then check: `npm run typecheck` and `npm test` (and `npm run test:vscode` if you kept it) still pass.
