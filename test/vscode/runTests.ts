/**
 * In-editor tests: starts the local SSH/SFTP test server, makes a throwaway workspace whose .vscode/sftp.json
 * points at it, downloads VS Code into .vscode-test/ (once; cached) and runs test/vscode/suite inside it
 * with this extension loaded. Run with `npm run test:vscode` (builds first). See docs/TESTING.md.
 *
 * The VS Code it starts gets a temp home folder, user-data folder and extensions folder, so it never reads
 * this PC's ~/.ssh, settings or installed extensions.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';
import { startSftpTestServer } from '../integration/helpers/sftpTestServer';
import { ENV } from './env';

class InEditorTestRun {
  private readonly repoRoot = path.resolve(__dirname, '..', '..', '..');

  async run(): Promise<number> {
    const srv = await startSftpTestServer();
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-vscode-'));
    try {
      const workspace = path.join(base, 'workspace');
      const userData = path.join(base, 'user-data');
      const home = path.join(base, 'home');
      const emptySshConfig = path.join(base, 'ssh_config');
      await fs.mkdir(path.join(workspace, '.vscode'), { recursive: true });
      await fs.mkdir(home, { recursive: true });
      await fs.writeFile(emptySshConfig, '');
      await fs.mkdir(srv.local('/site'), { recursive: true });
      const sftpJson = {
        name: 'in-editor test',
        protocol: 'sftp',
        host: srv.host,
        port: srv.port,
        username: srv.username,
        // Throwaway password of the throwaway local test server.
        password: srv.password,
        remotePath: '/site',
        sshConfigPath: emptySshConfig,
        uploadOnSave: false,
        ignore: ['.vscode'],
      };
      await fs.writeFile(path.join(workspace, '.vscode', 'sftp.json'), JSON.stringify(sftpJson, null, 2));
      // A quiet editor: no telemetry, update checks, experiments or AI features calling out while tests run.
      await fs.mkdir(path.join(userData, 'User'), { recursive: true });
      await fs.writeFile(path.join(userData, 'User', 'settings.json'), JSON.stringify({
        'telemetry.telemetryLevel': 'off',
        'update.mode': 'none',
        'extensions.autoCheckUpdates': false,
        'extensions.autoUpdate': false,
        'workbench.enableExperiments': false,
        'workbench.startupEditor': 'none',
        'chat.disableAIFeatures': true,
      }, null, 2));

      await runTests({
        extensionDevelopmentPath: this.repoRoot,
        extensionTestsPath: path.join(__dirname, 'suite', 'index.js'),
        launchArgs: [
          workspace,
          '--disable-extensions',
          `--user-data-dir=${userData}`,
          `--extensions-dir=${path.join(base, 'extensions')}`,
        ],
        extensionTestsEnv: {
          SFTP_SAFE_TEST: '1',
          [ENV.serverRoot]: srv.root,
          [ENV.workspace]: workspace,
          [ENV.userData]: userData,
          HOME: home,
          USERPROFILE: home,
        },
      });
      return 0;
    } catch (err) {
      console.error(err instanceof Error ? err.message : err);
      return 1;
    } finally {
      await srv.close();
      // VS Code may still hold files in user-data for a moment after it exits (Windows).
      await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => undefined);
    }
  }
}

void new InEditorTestRun().run().then((code) => process.exit(code));
