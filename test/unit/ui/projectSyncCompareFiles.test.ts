import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ResolvedConfig } from '../../../src/types';
import { IgnoreRules } from '../../../src/core/ignore';
import { ProjectSync } from '../../../src/ui/ProjectSync';
import type { RuntimeRegistry } from '../../../src/ui/RuntimeRegistry';
import type { PlanRunner } from '../../../src/ui/PlanRunner';
import { makeConfig } from '../../helpers/config';
import { FakeConnection, MemoryRemoteFs } from '../../helpers/MemoryRemoteFs';
import { MemoryLogger, MemoryState } from '../../helpers/fakes';

/** Compare of single files (Explorer "Compare with Remote" and re-checks after a Compare view action). */
describe('ProjectSync.compareFiles', () => {
  let root: string;
  let cfg: ResolvedConfig;
  let remote: MemoryRemoteFs;
  let sync: ProjectSync;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cmpfiles-'));
    cfg = makeConfig({ localRoot: root, remotePath: '/site', remoteHash: 'off' });
    remote = new MemoryRemoteFs();
    const logger = new MemoryLogger();
    const rules = IgnoreRules.create(cfg, logger);
    const rt = {
      cfg,
      key: 'k',
      conn: new FakeConnection(remote),
      state: new MemoryState(),
      rules: () => rules,
      clockOffset: async () => 0,
    };
    const registry = { get: async () => rt } as unknown as RuntimeRegistry;
    sync = new ProjectSync(registry, {} as PlanRunner, logger, () => undefined);
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('looks up only the given files on both sides and classifies them like a project compare', async () => {
    await fs.writeFile(path.join(root, 'only-here.txt'), 'x');
    await fs.mkdir(path.join(root, 'css'));
    await fs.writeFile(path.join(root, 'css', 'same.css'), 'abc');
    await fs.writeFile(path.join(root, 'not-asked.txt'), 'x');
    remote.put('/site/new.txt', 'n');
    remote.put('/site/css/same.css', 'abc');
    remote.put('/site/other.txt', 'x');

    const plan = await sync.compareFiles(cfg, ['only-here.txt', 'new.txt', 'css/same.css', 'missing.txt']);
    const byRel = Object.fromEntries(plan.actions.map((a) => [a.rel, a.category]));
    expect(byRel).toEqual({ 'only-here.txt': 'onlyLocal', 'new.txt': 'newOnServer' });
    expect(plan.counts.same).toBe(1);
    expect(plan.title).toBe('Compare files');
  });

  it('leaves out ignored files', async () => {
    await fs.mkdir(path.join(root, '.vscode'));
    await fs.writeFile(path.join(root, '.vscode', 'sftp.json'), '{}');
    const plan = await sync.compareFiles(cfg, ['.vscode/sftp.json']);
    expect(plan.actions).toEqual([]);
    expect(plan.counts.same).toBe(0);
  });
});
