import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseProxyJump, SshConfigFile, SshConfigReader, type SshConfigFiles } from '../../../src/config/sshConfig';
import { MemoryLogger } from '../../helpers/fakes';

// A made-up home folder: these tests never read this PC's real ~/.ssh files.
const HOME = path.join(path.sep === '\\' ? 'C:\\' : '/', 'fakehome');
const file = (text: string) => new SshConfigFile(text, { homeDir: HOME, localUser: 'me' });

class FakeFiles implements SshConfigFiles {
  reads: string[] = [];
  constructor(public texts: Record<string, string> = {}, public existing: string[] = []) {}
  async read(f: string) { this.reads.push(f); return this.texts[f]; }
  exists(f: string) { return this.existing.includes(f); }
}

describe('SshConfigFile', () => {
  it('reads HostName, Port, User, IdentityFile for a matching Host', () => {
    const c = file(`
# comment
Host web
  HostName web.example.com
  Port 2222
  User deploy
  IdentityFile ~/.ssh/id_web
`);
    expect(c.lookup('web')).toEqual({
      hostName: 'web.example.com', port: 2222, user: 'deploy',
      identityFiles: [path.join(HOME, '.ssh/id_web')], proxyJump: undefined,
    });
    expect(c.lookup('other')).toEqual({ hostName: undefined, port: undefined, user: undefined, identityFiles: [], proxyJump: undefined });
  });

  it('keywords are case-insensitive, "=" works, quotes group spaces', () => {
    const c = file('host A\n  HOSTNAME=a.example\n  port = 2200\n  identityfile "/keys/my key"\n');
    expect(c.lookup('a')).toMatchObject({ hostName: 'a.example', port: 2200, identityFiles: ['/keys/my key'] });
  });

  it('wildcards * and ?, several patterns per Host line, case-insensitive', () => {
    const c = file('Host db?.example.com *.staging web prod\n  User wild\n');
    expect(c.lookup('db1.example.com').user).toBe('wild');
    expect(c.lookup('db12.example.com').user).toBeUndefined();
    expect(c.lookup('x.STAGING').user).toBe('wild');
    expect(c.lookup('prod').user).toBe('wild');
    expect(c.lookup('production').user).toBeUndefined();
  });

  it('a negated pattern excludes the host even when another pattern matches', () => {
    const c = file('Host *.example.com !secret.example.com\n  User shared\n');
    expect(c.lookup('www.example.com').user).toBe('shared');
    expect(c.lookup('secret.example.com').user).toBeUndefined();
    // A Host line with only a negation matches nothing.
    expect(file('Host !a\n  User x\n').lookup('b').user).toBeUndefined();
  });

  it('first value wins across matching blocks, like OpenSSH; IdentityFiles add up', () => {
    const c = file(`
Port 2000
Host web
  User first
  IdentityFile ~/k1
Host *
  User second
  Port 22
  HostName %h.example.com
  IdentityFile ~/k2
`);
    const s = c.lookup('web');
    expect(s.user).toBe('first');
    expect(s.port).toBe(2000); // global lines before any Host apply first
    expect(s.hostName).toBe('web.example.com');
    expect(s.identityFiles).toEqual([path.join(HOME, 'k1'), path.join(HOME, 'k2')]);
  });

  it('expands %d %h %r %u %% in IdentityFile', () => {
    const c = file('Host h\n  HostName real\n  User bob\n  IdentityFile %d/keys/%h-%r-%u-100%%\n');
    expect(c.lookup('h').identityFiles).toEqual([`${HOME}/keys/real-bob-me-100%`]);
  });

  it('skips Match blocks and Include lines, and notes them once', () => {
    const c = file(`
Include ~/.ssh/conf.d/*
Match host web
  User frommatch
Include other
Host web
  Port 2022
`);
    expect(c.unsupported).toEqual(['include', 'match']);
    expect(c.lookup('web')).toMatchObject({ user: undefined, port: 2022 });
  });

  it('ignores a bad Port and IdentityFile none', () => {
    expect(file('Host a\n Port abc\n IdentityFile none\n').lookup('a')).toMatchObject({ port: undefined, identityFiles: [] });
  });
});

describe('parseProxyJump', () => {
  it('parses user@host:port, comma lists, ssh:// and [v6]:port', () => {
    expect(parseProxyJump('jump')).toEqual([{ host: 'jump' }]);
    expect(parseProxyJump('ops@bastion:2222')).toEqual([{ host: 'bastion', username: 'ops', port: 2222 }]);
    expect(parseProxyJump('a@h1, h2:23 ,ssh://u@h3')).toEqual([
      { host: 'h1', username: 'a' }, { host: 'h2', port: 23 }, { host: 'h3', username: 'u' },
    ]);
    expect(parseProxyJump('[::1]:2200')).toEqual([{ host: '::1', port: 2200 }]);
    expect(parseProxyJump('none')).toEqual([]);
  });
});

describe('SshConfigReader', () => {
  const ws = path.resolve(HOME, 'work', 'site');
  const defaultFile = path.join(HOME, '.ssh', 'config');

  it('uses <home>/.ssh/config when sshConfigPath is not set; missing -> undefined, no warning', async () => {
    const logger = new MemoryLogger();
    const files = new FakeFiles({ [defaultFile]: 'Host a\n User u\n' });
    const r = new SshConfigReader(HOME, logger, files);
    expect((await r.load(undefined, ws))?.lookup('a').user).toBe('u');
    expect(files.reads).toEqual([defaultFile]);
    expect(await new SshConfigReader(HOME, logger, new FakeFiles()).load(undefined, ws)).toBeUndefined();
    expect(logger.lines).toEqual([]);
  });

  it('sshConfigPath: ~ and workspace-relative paths; a missing one is warned about once', async () => {
    const logger = new MemoryLogger();
    const files = new FakeFiles({ [path.join(HOME, 'cfg', 'ssh')]: 'Host a\n Port 1\n', [path.join(ws, 'ssh.conf')]: 'Host a\n Port 2\n' });
    const r = new SshConfigReader(HOME, logger, files);
    expect((await r.load('~/cfg/ssh', ws))?.lookup('a').port).toBe(1);
    expect((await r.load('ssh.conf', ws))?.lookup('a').port).toBe(2);
    expect(await r.load('nope.conf', ws)).toBeUndefined();
    expect(await r.load('nope.conf', ws)).toBeUndefined();
    expect(logger.lines.filter((l) => l.startsWith('warn'))).toEqual([`warn sshConfigPath: ${path.join(ws, 'nope.conf')} does not exist; it is not used.`]);
  });

  it('logs Include/Match once per file; pickKey returns the first key file that exists', async () => {
    const logger = new MemoryLogger();
    const files = new FakeFiles({ [defaultFile]: 'Include x\nMatch all\nHost a\n IdentityFile ~/k1\n IdentityFile ~/k2\n' },
      [path.join(HOME, 'k2')]);
    const r = new SshConfigReader(HOME, logger, files);
    const c = (await r.load(undefined, ws))!;
    await r.load(undefined, ws);
    expect(logger.lines.filter((l) => l.startsWith('warn'))).toHaveLength(1);
    expect(logger.lines[0]).toContain('Include and Match lines are not supported');
    expect(c.pickKey(c.lookup('a').identityFiles)).toBe(path.join(HOME, 'k2'));
    expect(c.pickKey([path.join(HOME, 'k1')])).toBeUndefined();
  });
});
