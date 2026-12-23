import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Plan, ResolvedConfig } from '../../src/types';
import { ConnectionManager } from '../../src/remote/ConnectionManager';
import { remoteFsFactory } from '../../src/remote/factory';
import { IgnoreRules } from '../../src/core/ignore';
import { scanLocal } from '../../src/core/LocalScanner';
import { scanRemote } from '../../src/core/RemoteScanner';
import { Comparer } from '../../src/core/Comparer';
import { Planner } from '../../src/core/Planner';
import { Executor } from '../../src/core/Executor';
import { TransferQueue } from '../../src/core/TransferQueue';
import { RecentWritesMap } from '../../src/core/RecentWritesMap';
import { sha256File } from '../../src/core/hash';
import { toLocal } from '../../src/core/paths';
import { makeConfig } from '../helpers/config';
import { FixedConflicts, MemoryHistory, MemoryLogger, MemoryState, ScriptedPrompter, trustAnyHostKey } from '../helpers/fakes';
import { startSftpTestServer, type SftpTestServer } from './helpers/sftpTestServer';

/**
 * End to end: Download Project against a real SFTP server, run twice.
 * The second run must fetch only what changed on the server and must never touch local edits.
 */
describe('Download Project, end to end over SFTP', () => {
  let srv: SftpTestServer;
  let localRoot: string;
  let cfg: ResolvedConfig;
  let manager: ConnectionManager;
  const state = new MemoryState();
  const KEY = 'flow';

  beforeAll(async () => {
    srv = await startSftpTestServer();
  });
  afterAll(async () => {
    await srv.close();
  });
  beforeEach(async () => {
    localRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-flow-'));
    await fs.rm(srv.root, { recursive: true, force: true });
    await fs.mkdir(srv.root, { recursive: true });
    cfg = makeConfig({ host: srv.host, port: srv.port, username: srv.username, password: srv.password, remotePath: '/', localRoot });
    const secrets = { password: async (c: ResolvedConfig) => c.password, passphrase: async () => undefined };
    manager = new ConnectionManager(remoteFsFactory(secrets, new ScriptedPrompter(), new MemoryLogger(), trustAnyHostKey), new MemoryLogger());
    state.map.clear();
  });
  afterEach(async () => {
    await manager.disposeAll();
    await fs.rm(localRoot, { recursive: true, force: true });
  });

  async function serverWrite(rel: string, text: string): Promise<void> {
    const p = srv.local('/' + rel);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, text);
  }

  async function plan(): Promise<Plan> {
    const conn = manager.get(cfg);
    const rules = await IgnoreRules.create(cfg);
    const local = await scanLocal(localRoot, rules.download);
    const remote = await scanRemote(conn, cfg.remotePath, rules.download);
    const comparer = new Comparer({ state, profileKey: KEY, clockOffsetMs: 0, hashLocal: (rel) => sha256File(toLocal(cfg, rel)) });
    return new Planner(cfg, comparer).planDownloadProject(local, remote);
  }

  async function run(p: Plan) {
    const conn = manager.get(cfg);
    const executor = new Executor({
      cfg, profileKey: KEY, conn, state, history: new MemoryHistory(), recent: new RecentWritesMap(),
      conflicts: new FixedConflicts('skip'), logger: new MemoryLogger(),
    });
    return new TransferQueue(executor, cfg.concurrency, new MemoryLogger()).runPlan(p, 'command');
  }

  const checkedRels = (p: Plan) => p.actions.filter((a) => a.checked).map((a) => a.rel).sort();
  const categoryOf = (p: Plan, rel: string) => p.actions.find((a) => a.rel === rel)?.category;

  it('first run downloads everything; second run only what changed on the server', async () => {
    await serverWrite('index.php', '<?php echo 1;');
    await serverWrite('css/site.css', 'body{}');
    await serverWrite('img/a.txt', 'aaa');

    const first = await plan();
    expect(checkedRels(first)).toEqual(['css/site.css', 'img/a.txt', 'index.php']);
    const r1 = await run(first);
    expect(r1.failed).toEqual([]);
    expect(await fs.readFile(path.join(localRoot, 'css', 'site.css'), 'utf8')).toBe('body{}');

    // Nothing changed: nothing to download.
    const again = await plan();
    expect(checkedRels(again)).toEqual([]);
    expect(again.counts.same).toBe(3);

    // One file changed on the server, one new file.
    await serverWrite('css/site.css', 'body{color:red}');
    await serverWrite('new.html', '<p>new</p>');
    const second = await plan();
    expect(checkedRels(second)).toEqual(['css/site.css', 'new.html']);
    expect(categoryOf(second, 'css/site.css')).toBe('changedOnServer');
    expect(categoryOf(second, 'new.html')).toBe('newOnServer');
    await run(second);
    expect(await fs.readFile(path.join(localRoot, 'css', 'site.css'), 'utf8')).toBe('body{color:red}');
    expect(await fs.readFile(path.join(localRoot, 'new.html'), 'utf8')).toBe('<p>new</p>');
  });

  it('never overwrites a local edit; flags edits on both sides', async () => {
    await serverWrite('a.txt', 'one');
    await serverWrite('b.txt', 'two');
    await run(await plan());

    await fs.writeFile(path.join(localRoot, 'a.txt'), 'my local edit');
    await fs.writeFile(path.join(localRoot, 'b.txt'), 'local b');
    await serverWrite('b.txt', 'server b changed');
    await fs.writeFile(path.join(localRoot, 'only-here.txt'), 'local only');

    const p = await plan();
    expect(categoryOf(p, 'a.txt')).toBe('changedLocally');
    expect(categoryOf(p, 'b.txt')).toBe('changedInBoth');
    expect(categoryOf(p, 'only-here.txt')).toBe('onlyLocal');
    expect(checkedRels(p)).toEqual([]);
    expect(p.needsConfirm).toBe(true);

    await run(p);
    expect(await fs.readFile(path.join(localRoot, 'a.txt'), 'utf8')).toBe('my local edit');
    expect(await fs.readFile(path.join(localRoot, 'b.txt'), 'utf8')).toBe('local b');
    expect(await fs.readFile(path.join(localRoot, 'only-here.txt'), 'utf8')).toBe('local only');
  });

  it('files already on disk before the first run are compared, not blindly overwritten', async () => {
    await serverWrite('same.txt', 'identical');
    await serverWrite('differs.txt', 'server version, longer');
    await fs.writeFile(path.join(localRoot, 'same.txt'), 'identical');
    // Local copy is newer than the server copy and has no record: must ask, not overwrite.
    await fs.writeFile(path.join(localRoot, 'differs.txt'), 'local');
    const future = new Date(Date.now() + 60_000);
    await fs.utimes(path.join(localRoot, 'differs.txt'), future, future);

    const p = await plan();
    expect(categoryOf(p, 'same.txt')).toBeUndefined();
    expect(p.counts.same).toBe(1);
    expect(categoryOf(p, 'differs.txt')).toBe('changedInBoth');
    expect(checkedRels(p)).toEqual([]);
  });
});
