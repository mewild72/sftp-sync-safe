import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigLoader } from '../../../src/config/ConfigLoader';
import { parseJsonc } from '../../../src/config/jsonc';
import { parsePerm, rawSetting, validateAndResolve } from '../../../src/config/schema';
import { SshConfigFile, SshConfigReader, type LoadedSshConfig } from '../../../src/config/sshConfig';
import type { ProfileMemory } from '../../../src/types';
import { MemoryLogger } from '../../helpers/fakes';

const ws = path.resolve('/work/site');
const file = path.join(ws, '.vscode', 'sftp.json');
const HOME = path.resolve('/fakehome');

/** An OpenSSH config in memory; `keys` = identity files that "exist". */
function sshConfig(text: string, keys: string[] = []): LoadedSshConfig {
  const parsed = new SshConfigFile(text, { homeDir: HOME });
  return { lookup: (h) => parsed.lookup(h), pickKey: (list) => list.find((f) => keys.includes(f)) };
}

function run(text: string, opts: { profile?: string; ssh?: LoadedSshConfig } = {}) {
  const raw = parseJsonc(text).value;
  return validateAndResolve(raw, { text, file, workspaceRoot: ws, configIndex: 0, profile: opts.profile, sshConfig: opts.ssh });
}

describe('filePerm / dirPerm', () => {
  it('parsePerm reads 644, "644", "0644", "0o755" as octal; rejects the rest', () => {
    expect(parsePerm(644)).toBe(0o644);
    expect(parsePerm('644')).toBe(0o644);
    expect(parsePerm('0644')).toBe(0o644);
    expect(parsePerm('0o755')).toBe(0o755);
    expect(parsePerm(4755)).toBe(0o4755);
    for (const bad of [648, '0x1ff', 'rw-r--r--', 64, '12345', -644, 6.44, true, null, '']) expect(parsePerm(bad)).toBeUndefined();
  });

  it('are resolved into the config; not set -> undefined', () => {
    expect(run('{"host": "h", "filePerm": 664, "dirPerm": "0775"}').config).toMatchObject({ filePerm: 0o664, dirPerm: 0o775 });
    expect(run('{"host": "h"}').config).toMatchObject({ filePerm: undefined, dirPerm: undefined });
    // The old plugin's default: false = not set.
    const off = run('{"host": "h", "filePerm": false, "dirPerm": false}');
    expect(off.errors).toEqual([]);
    expect(off.config).toMatchObject({ filePerm: undefined, dirPerm: undefined });
    expect(run('{"host": "h", "filePerm": true}').errors[0]).toMatchObject({ key: 'filePerm' });
    expect(run('{"host": "h", "filePerm": 600, "profiles": {"p": {"filePerm": "640"}}}', { profile: 'p' }).config?.filePerm).toBe(0o640);
  });

  it('a wrong value is a plain error with its line', () => {
    const r = run('{\n "host": "h",\n "dirPerm": "rwxr-xr-x"\n}');
    expect(r.config).toBeUndefined();
    expect(r.errors).toEqual([{ file, line: 3, key: 'dirPerm', message: 'must be an octal permission like 644 or "0755" (digits 0-7), or false' }]);
  });
});

describe('OpenSSH config in validateAndResolve', () => {
  const ssh = sshConfig(`
Host web
  HostName web.example.com
  Port 2222
  User deploy
  IdentityFile ~/.ssh/missing
  IdentityFile ~/.ssh/id_web
  ProxyJump ops@bastion:2200,inner
Host inner
  HostName 10.0.0.5
  User jumper
  IdentityFile ~/.ssh/id_inner
`, [path.join(HOME, '.ssh/id_web'), path.join(HOME, '.ssh/id_inner')]);

  it('fills host, port, username, privateKeyPath and hops for a Host alias', () => {
    const c = run('{"host": "web"}', { ssh }).config!;
    expect(c).toMatchObject({ host: 'web.example.com', port: 2222, username: 'deploy', privateKeyPath: path.join(HOME, '.ssh/id_web') });
    expect(c.hop).toEqual([
      { host: 'bastion', port: 2200, username: 'ops' },
      { host: '10.0.0.5', username: 'jumper', privateKeyPath: path.join(HOME, '.ssh/id_inner') },
    ]);
  });

  it('sftp.json values win, including from the profile', () => {
    const c = run('{"host": "web", "port": 22, "username": "me", "privateKeyPath": "C:/k", "hop": {"host": "j"}}', { ssh }).config!;
    expect(c).toMatchObject({ host: 'web.example.com', port: 22, username: 'me', privateKeyPath: 'C:/k', hop: { host: 'j' } });
    const p = run('{"host": "web", "profiles": {"x": {"username": "prof", "port": 2000}}}', { ssh, profile: 'x' }).config!;
    expect(p).toMatchObject({ username: 'prof', port: 2000 });
  });

  it('a single ProxyJump hop is an object; ProxyJump none = no hop; unknown host = unchanged', () => {
    expect(run('{"host": "a"}', { ssh: sshConfig('Host a\n ProxyJump j:2\n') }).config?.hop).toEqual({ host: 'j', port: 2 });
    expect(run('{"host": "a"}', { ssh: sshConfig('Host a\n ProxyJump none\n') }).config?.hop).toBeUndefined();
    expect(run('{"host": "other.example"}', { ssh }).config).toMatchObject({ host: 'other.example', port: 22, username: undefined, hop: undefined });
  });

  it('is not used for FTP', () => {
    expect(run('{"host": "web", "protocol": "ftp"}', { ssh }).config).toMatchObject({ host: 'web', port: 21, username: undefined });
  });

  it('sshConfigPath must be text', () => {
    expect(run('{"host": "h", "sshConfigPath": 5}').errors[0]).toMatchObject({ key: 'sshConfigPath' });
  });

  it('rawSetting: the profile value over the top-level value', () => {
    const raw = { a: 1, profiles: { p: { a: 2 }, q: {} } };
    expect(rawSetting(raw, 0, 'p', 'a')).toBe(2);
    expect(rawSetting(raw, 0, 'q', 'a')).toBe(1);
    expect(rawSetting(raw, 0, undefined, 'a')).toBe(1);
    expect(rawSetting([{}, { a: 3 }], 1, undefined, 'a')).toBe(3);
  });
});

class MemoryProfiles implements ProfileMemory {
  map = new Map<string, string>();
  get(k: string) { return this.map.get(k); }
  async set(k: string, v: string | undefined) { if (v === undefined) this.map.delete(k); else this.map.set(k, v); }
}

describe('ConfigLoader with old settings', () => {
  let tmp: string;
  beforeEach(async () => { tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'sftp-old-')); });
  afterEach(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });

  async function workspace(name: string, json: string): Promise<string> {
    const root = path.join(tmp, name);
    await fsp.mkdir(path.join(root, '.vscode'), { recursive: true });
    await fsp.writeFile(path.join(root, '.vscode', 'sftp.json'), json);
    return root;
  }

  it('reads <fake home>/.ssh/config by default, and sshConfigPath when set', async () => {
    const home = path.join(tmp, 'home');
    await fsp.mkdir(path.join(home, '.ssh'), { recursive: true });
    await fsp.writeFile(path.join(home, '.ssh', 'config'), 'Host web\n  HostName from-home\n');
    const a = await workspace('a', '{"host": "web"}');
    const b = await workspace('b', '{"host": "web", "sshConfigPath": "ssh/conf"}');
    await fsp.mkdir(path.join(b, 'ssh'));
    await fsp.writeFile(path.join(b, 'ssh', 'conf'), 'Host web\n  HostName from-workspace\n  Port 2022\n');
    const logger = new MemoryLogger();
    const loader = new ConfigLoader([a, b], new MemoryProfiles(), logger, undefined, new SshConfigReader(home, logger));
    const r = await loader.load();
    expect(r.errors).toEqual([]);
    expect(r.configs.map((c) => [c.host, c.port])).toEqual([['from-home', 22], ['from-workspace', 2022]]);
  });

  it('without a reader the OpenSSH config is not read', async () => {
    const a = await workspace('a', '{"host": "web"}');
    expect((await new ConfigLoader([a], new MemoryProfiles(), new MemoryLogger()).load()).configs[0].host).toBe('web');
  });

  it('sshCustomParams: one warning per load, naming the files', async () => {
    const a = await workspace('a', '[{"host": "x", "sshCustomParams": "-o X"}, {"host": "y", "context": "s", "sshCustomParams": "-v"}]');
    const b = await workspace('b', '{"host": "z", "profiles": {"p": {"sshCustomParams": "-v"}}, "defaultProfile": "p"}');
    const c = await workspace('c', '{"host": "q"}');
    const logger = new MemoryLogger();
    const loader = new ConfigLoader([a, b, c], new MemoryProfiles(), logger);
    await loader.load();
    const warns = logger.lines.filter((l) => l.includes('sshCustomParams'));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(path.join(a, '.vscode', 'sftp.json'));
    expect(warns[0]).toContain(path.join(b, '.vscode', 'sftp.json'));
    expect(warns[0]).not.toContain(path.join(c, '.vscode', 'sftp.json'));
    expect(warns[0]).toContain('has no effect');
    await loader.load();
    expect(logger.lines.filter((l) => l.includes('sshCustomParams'))).toHaveLength(2);
    expect(logger.lines.some((l) => l.includes('not used and were ignored'))).toBe(false);
  });
});
