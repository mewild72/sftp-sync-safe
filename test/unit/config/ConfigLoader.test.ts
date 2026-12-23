import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigLoader, PathContainment } from '../../../src/config/ConfigLoader';
import type { ProfileMemory } from '../../../src/types';
import { MemoryLogger } from '../../helpers/fakes';

class MemoryProfiles implements ProfileMemory {
  map = new Map<string, string>();
  get(k: string) { return this.map.get(k); }
  async set(k: string, v: string | undefined) { if (v === undefined) this.map.delete(k); else this.map.set(k, v); }
}

let tmp: string;
async function workspace(name: string, sftpJson?: string): Promise<string> {
  const root = path.join(tmp, name);
  await fsp.mkdir(path.join(root, '.vscode'), { recursive: true });
  if (sftpJson !== undefined) await fsp.writeFile(path.join(root, '.vscode', 'sftp.json'), sftpJson);
  return root;
}

beforeEach(async () => { tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'sftp-cfg-')); });
afterEach(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });

describe('ConfigLoader', () => {
  it('loads one config per root, skips roots without sftp.json', async () => {
    const a = await workspace('a', '{"host": "ha"}');
    const b = await workspace('b');
    const loader = new ConfigLoader([a, b], new MemoryProfiles(), new MemoryLogger());
    const r = await loader.load();
    expect(r.errors).toEqual([]);
    expect(r.configs.map((c) => c.host)).toEqual(['ha']);
    expect(loader.configs).toBe(r.configs);
    expect(r.configs[0].configPath).toBe(path.join(a, '.vscode', 'sftp.json'));
  });

  it('loads array files with contexts and finds the most specific config', async () => {
    const a = await workspace('a', '[{"host": "root"}, {"host": "sub", "context": "sub"}, {"host": "deep", "context": "sub/deep"}]');
    const loader = new ConfigLoader([a], new MemoryProfiles(), new MemoryLogger());
    await loader.load();
    expect(loader.configs.map((c) => c.configIndex)).toEqual([0, 1, 2]);
    expect(loader.findFor(path.join(a, 'index.php'))?.host).toBe('root');
    expect(loader.findFor(path.join(a, 'sub', 'x.css'))?.host).toBe('sub');
    expect(loader.findFor(path.join(a, 'sub', 'deep'))?.host).toBe('deep');
    expect(loader.findFor(path.join(a, 'subway', 'x'))?.host).toBe('root');
    expect(loader.findFor(path.join(tmp, 'elsewhere'))).toBeUndefined();
  });

  it('reports parse errors with file and line, and keeps other roots', async () => {
    const a = await workspace('a', '{\n "host": "x"\n "port": 22\n}');
    const b = await workspace('b', '{"host": "hb"}');
    const r = await new ConfigLoader([a, b], new MemoryProfiles(), new MemoryLogger()).load();
    expect(r.configs.map((c) => c.host)).toEqual(['hb']);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ file: path.join(a, '.vscode', 'sftp.json'), line: 3, key: '' });
  });

  it('warns about unknown keys through the logger', async () => {
    const a = await workspace('a', '{"host": "h", "colour": "red"}');
    const log = new MemoryLogger();
    await new ConfigLoader([a], new MemoryProfiles(), log).load();
    expect(log.lines.some((l) => l.startsWith('warn') && l.includes('colour'))).toBe(true);
  });

  it('picks the remembered profile first, then defaultProfile', async () => {
    const a = await workspace('a', '{"host": "h", "defaultProfile": "test", "profiles": {"test": {"remotePath": "/t"}, "live": {"remotePath": "/l", "live": true}}}');
    const mem = new MemoryProfiles();
    const loader = new ConfigLoader([a], mem, new MemoryLogger());
    await loader.load();
    const file = path.join(a, '.vscode', 'sftp.json');
    expect(loader.profilesOf(file, 0)).toEqual(['test', 'live']);
    expect(loader.activeProfile(file, 0)).toBe('test');
    expect(loader.configs[0].remotePath).toBe('/t');
    expect(ConfigLoader.profileKey(loader.configs[0])).toBe(`${file}#0#test`);

    await loader.setActiveProfile(file, 0, 'live');
    expect(mem.get(`${file}#0`)).toBe('live');
    expect(loader.activeProfile(file, 0)).toBe('live');
    expect(loader.configs[0]).toMatchObject({ profile: 'live', remotePath: '/l', live: true });

    await expect(loader.setActiveProfile(file, 0, 'nope')).rejects.toThrow(/does not exist/);
  });

  it('resolveProfile applies one named profile without changing the remembered one', async () => {
    const a = await workspace('a', '{"host": "h", "remotePath": "/base", "defaultProfile": "test", "profiles": {"test": {"remotePath": "/t"}, "live": {"remotePath": "/l", "live": true, "ignore": ["x"]}}}');
    const mem = new MemoryProfiles();
    const loader = new ConfigLoader([a], mem, new MemoryLogger());
    await loader.load();
    const file = path.join(a, '.vscode', 'sftp.json');
    const live = loader.resolveProfile(file, 0, 'live');
    expect(live.errors).toEqual([]);
    expect(live.config).toMatchObject({ profile: 'live', remotePath: '/l', live: true });
    expect(live.config?.ignore).toContain('x');
    expect(loader.resolveProfile(file, 0, undefined).config?.remotePath).toBe('/base');
    expect(loader.activeProfile(file, 0)).toBe('test');
    expect(loader.configs[0].profile).toBe('test');
    expect(mem.map.size).toBe(0);
    expect(loader.resolveProfile(file, 5, 'live')).toEqual({ errors: [] });
  });

  it('falls back to defaultProfile when the remembered one was removed', async () => {
    const a = await workspace('a', '{"host": "h", "defaultProfile": "test", "profiles": {"test": {}}}');
    const file = path.join(a, '.vscode', 'sftp.json');
    const mem = new MemoryProfiles();
    mem.map.set(`${file}#0`, 'gone');
    const loader = new ConfigLoader([a], mem, new MemoryLogger());
    await loader.load();
    expect(loader.configs[0].profile).toBe('test');
  });

  it('gives no profile key suffix when there are no profiles', async () => {
    const a = await workspace('a', '{"host": "h"}');
    const loader = new ConfigLoader([a], new MemoryProfiles(), new MemoryLogger());
    await loader.load();
    expect(loader.activeProfile(loader.configs[0].configPath, 0)).toBeUndefined();
    expect(ConfigLoader.profileKey(loader.configs[0])).toMatch(/#0#$/);
  });
});

describe('PathContainment', () => {
  it('is case-insensitive when asked (Windows)', () => {
    const c = new PathContainment(true);
    const root = path.resolve('/Work/Site');
    expect(c.depthMatch(root, path.resolve('/work/site/a.txt'))).toBe(root.length);
    expect(c.depthMatch(root, path.resolve('/work/siteX'))).toBe(-1);
    expect(c.same(root, path.resolve('/WORK/SITE'))).toBe(true);
  });
  it('is case-sensitive otherwise', () => {
    const c = new PathContainment(false);
    expect(c.depthMatch(path.resolve('/Work'), path.resolve('/work/a'))).toBe(-1);
  });
});
