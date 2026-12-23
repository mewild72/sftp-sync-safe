import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { UploadHerePlanner } from '../../../src/ui/UploadHerePlanner';
import { IgnoreRules } from '../../../src/core/ignore';
import { makeConfig } from '../../helpers/config';

let tmp: string;
let project: string;
let outside: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-uphere-'));
  project = path.join(tmp, 'project');
  outside = path.join(tmp, 'downloads');
  await fs.mkdir(path.join(project, 'img'), { recursive: true });
  await fs.writeFile(path.join(project, 'img', 'logo.png'), 'logo');
  await fs.mkdir(path.join(outside, 'theme', 'css'), { recursive: true });
  await fs.mkdir(path.join(outside, 'theme', 'node_modules'), { recursive: true });
  await fs.writeFile(path.join(outside, 'theme', 'css', 'site.css'), 'body{}');
  await fs.writeFile(path.join(outside, 'theme', 'debug.log'), 'x');
  await fs.writeFile(path.join(outside, 'theme', 'node_modules', 'big.js'), 'x');
  await fs.writeFile(path.join(outside, 'readme.txt'), 'hello');
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

async function planner(uploadIgnore: string[] = []) {
  const cfg = makeConfig({ localRoot: project, remotePath: '/srv/site', uploadIgnore });
  const rules = await IgnoreRules.create(cfg);
  return { cfg, planner: new UploadHerePlanner(cfg, rules.upload) };
}

describe('UploadHerePlanner', () => {
  it('puts picked files into the folder and keeps a picked folder with its layout', async () => {
    const { planner: p } = await planner();
    const plan = await p.plan([path.join(outside, 'readme.txt'), path.join(outside, 'theme')], '/srv/site/assets');
    const rows = plan.items.map((i) => [i.rel, i.remote, i.isWorkingCopy]).sort();
    expect(rows).toEqual([
      ['assets/readme.txt', '/srv/site/assets/readme.txt', false],
      ['assets/theme/css/site.css', '/srv/site/assets/theme/css/site.css', false],
      ['assets/theme/debug.log', '/srv/site/assets/theme/debug.log', false],
      ['assets/theme/node_modules/big.js', '/srv/site/assets/theme/node_modules/big.js', false],
    ]);
    expect(plan.items.find((i) => i.rel === 'assets/readme.txt')?.size).toBe(5);
  });

  it('leaves out what the upload ignore rules would skip at the destination', async () => {
    const { planner: p } = await planner(['*.log', 'node_modules/']);
    const plan = await p.plan([path.join(outside, 'theme')], '/srv/site');
    expect(plan.items.map((i) => i.rel)).toEqual(['theme/css/site.css']);
    expect(plan.ignored.sort()).toEqual(['theme/debug.log', 'theme/node_modules']);
  });

  it('never uploads the project settings folder', async () => {
    await fs.mkdir(path.join(outside, '.vscode'), { recursive: true });
    await fs.writeFile(path.join(outside, '.vscode', 'sftp.json'), '{}');
    const { planner: p } = await planner();
    const plan = await p.plan([path.join(outside, '.vscode')], '/srv/site');
    expect(plan.items).toEqual([]);
    expect(plan.ignored).toEqual(['.vscode']);
  });

  it('marks a file picked from its own place in the project as the working copy', async () => {
    const { planner: p } = await planner();
    const plan = await p.plan([path.join(project, 'img', 'logo.png')], '/srv/site/img');
    expect(plan.items.map((i) => [i.rel, i.isWorkingCopy])).toEqual([['img/logo.png', true]]);
    const elsewhere = await p.plan([path.join(project, 'img', 'logo.png')], '/srv/site');
    expect(elsewhere.items.map((i) => [i.rel, i.isWorkingCopy])).toEqual([['logo.png', false]]);
  });

  it('reports picked paths it cannot read, and does nothing outside remotePath', async () => {
    const { planner: p } = await planner();
    const missing = path.join(outside, 'gone.txt');
    expect((await p.plan([missing], '/srv/site')).unreadable).toEqual([missing]);
    expect((await p.plan([path.join(outside, 'readme.txt')], '/etc')).items).toEqual([]);
  });
});
