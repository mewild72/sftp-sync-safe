/**
 * Runs inside VS Code (the extension host), started by test/vscode/runTests.ts with this extension loaded
 * and a workspace whose .vscode/sftp.json points at a local SFTP test server. Commands are run the way the
 * user runs them; results are checked on the server's folder (the same disk) and in the extension's log.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ENV } from '../env';
import { MiniRunner, waitFor } from './MiniRunner';

const EXTENSION_ID = 'local.sftp-sync-safe';

interface Manifest {
  contributes: { commands: Array<{ command: string }>; views: Record<string, Array<{ id: string }>> };
}

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set: run these tests with npm run test:vscode`);
  return v;
}

/** The extension's "SFTP Sync Safe" log output, as VS Code writes it under the user-data folder. */
async function extensionLog(userData: string): Promise<string> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const items = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const it of items) {
      const p = path.join(dir, it.name);
      if (it.isDirectory()) await walk(p);
      else if (it.name === 'SFTP Sync Safe.log') out.push(await fs.readFile(p, 'utf8'));
    }
  };
  await walk(path.join(userData, 'logs'));
  return out.join('\n');
}

export async function run(): Promise<void> {
  const serverRoot = env(ENV.serverRoot);
  const workspace = env(ENV.workspace);
  const userData = env(ENV.userData);
  const onServer = (rel: string) => path.join(serverRoot, 'site', ...rel.split('/'));
  const local = (rel: string) => path.join(workspace, ...rel.split('/'));
  const t = new MiniRunner();
  let manifest: Manifest | undefined;

  t.test('the extension activates (workspace has .vscode/sftp.json)', async () => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(ext, `${EXTENSION_ID} is not loaded`);
    await ext.activate();
    assert.equal(ext.isActive, true);
    manifest = ext.packageJSON as Manifest;
  });

  t.test('every sftpSafe.* command in package.json is registered', async () => {
    assert.ok(manifest);
    const registered = new Set(await vscode.commands.getCommands(true));
    const declared = manifest.contributes.commands.map((c) => c.command);
    assert.ok(declared.length > 0);
    assert.deepEqual(declared.filter((id) => !registered.has(id)), []);
  });

  t.test('every view in package.json (Remote, History, ...) is registered and opens', async () => {
    assert.ok(manifest);
    const views = Object.values(manifest.contributes.views).flat().map((v) => v.id);
    assert.ok(views.includes('sftpSafe.remoteExplorer'));
    // VS Code makes a "<view id>.focus" command for each contributed view; it fails for an unknown view.
    for (const id of views) await vscode.commands.executeCommand(`${id}.focus`);
  });

  t.test('SFTP: Test Connection passes against the test server', async () => {
    // The command ends with a pop-up that waits to be closed, so don't wait for the command; read the log.
    void vscode.commands.executeCommand('sftpSafe.testConnection');
    const result = await waitFor('"Test connection finished" in the log', async () => {
      const m = /Test connection finished: (passed|failed)/.exec(await extensionLog(userData));
      return m?.[1];
    }, 45_000);
    assert.equal(result, 'passed', await extensionLog(userData));
    await vscode.commands.executeCommand('notifications.clearAll');
  }, 60_000);

  t.test('SFTP: Upload Active File puts the open file on the server', async () => {
    await fs.writeFile(local('hello.txt'), 'hello from the editor\n');
    const doc = await vscode.workspace.openTextDocument(local('hello.txt'));
    await vscode.window.showTextDocument(doc);
    await vscode.commands.executeCommand('sftpSafe.uploadActiveFile');
    assert.equal(await fs.readFile(onServer('hello.txt'), 'utf8'), 'hello from the editor\n');
  });

  t.test('SFTP: Download Project fetches new server files and leaves the uploaded one alone', async () => {
    await fs.mkdir(onServer('from-server'), { recursive: true });
    await fs.writeFile(onServer('from-server/a.txt'), 'server a');
    await fs.writeFile(onServer('b.txt'), 'server b');
    await vscode.commands.executeCommand('sftpSafe.downloadProject');
    assert.equal(await fs.readFile(local('from-server/a.txt'), 'utf8'), 'server a');
    assert.equal(await fs.readFile(local('b.txt'), 'utf8'), 'server b');
    assert.equal(await fs.readFile(local('hello.txt'), 'utf8'), 'hello from the editor\n');
    // No temp files left on either side.
    assert.deepEqual((await fs.readdir(path.join(serverRoot, 'site'))).sort(), ['b.txt', 'from-server', 'hello.txt']);
    assert.deepEqual((await fs.readdir(workspace)).filter((n) => n.includes('sftp-tmp')), []);
  });

  try {
    await t.run();
  } finally {
    await vscode.commands.executeCommand('notifications.clearAll');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  }
}
