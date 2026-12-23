import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { RemoteError, type RemoteFs } from '../../../src/types';
import { ConnectionTester, type NetProbe, type StepResult } from '../../../src/diagnostics/ConnectionTester';
import { fileSettingLocator } from '../../../src/diagnostics/settingLocator';
import { stepLines, summary } from '../../../src/diagnostics/report';
import { makeConfig } from '../../helpers/config';
import { MemoryRemoteFs } from '../../helpers/MemoryRemoteFs';

const err = (code: string) => Object.assign(new Error(code), { code });

function probe(over: Partial<NetProbe> = {}): NetProbe {
  return {
    lookup: async () => '203.0.113.10',
    connect: async () => ({ ms: 12, banner: 'SSH-2.0-OpenSSH_9.6' }),
    ...over,
  };
}

function tester(p: NetProbe, connect: () => Promise<RemoteFs>, seen: StepResult[] = []) {
  return new ConnectionTester({ probe: p, connect, locate: async (_c, key) => ({ host: 3, port: 4, username: 5, password: 6, remotePath: 7 })[key], onStep: (r) => seen.push(r) });
}

const cfg = makeConfig({ host: 'example.com', port: 22, username: 'site', password: 'secret:x', remotePath: '/srv/site' });
const titles = (rs: StepResult[]) => rs.map((r) => `${r.status}:${r.title}`);

describe('ConnectionTester', () => {
  it('passes every step on a healthy server and cleans up its test file', async () => {
    const remote = new MemoryRemoteFs();
    remote.put('/srv/site/index.php', 'x');
    const seen: StepResult[] = [];
    const rs = await tester(probe(), async () => remote, seen).run(cfg);
    expect(titles(rs)).toEqual([
      'ok:Address found', 'ok:Port 22 open', 'ok:Server answers', 'ok:Login', 'ok:Remote folder',
      'ok:Can write', 'ok:Can rename', 'ok:File fingerprints', 'ok:Server clock',
    ]);
    expect(seen).toHaveLength(rs.length);
    expect([...remote.nodes.keys()].filter((k) => k.includes('.sftp-test-'))).toEqual([]);
    expect(remote.closed).toBe(true);
    expect(summary('site', rs)).toEqual({ text: 'Connection test for site passed.', failed: false });
  });

  it('stops at an unknown host with advice pointing at the line', async () => {
    const rs = await tester(probe({ lookup: async () => { throw err('ENOTFOUND'); } }), async () => { throw new Error('no'); }).run(cfg);
    expect(titles(rs)).toEqual(['fail:Address found']);
    expect(rs[0].advice[0]).toContain('sftp.json line 3');
  });

  it('refused port: explains ports and the control panel', async () => {
    const rs = await tester(probe({ connect: async () => { throw err('ECONNREFUSED'); } }), async () => new MemoryRemoteFs()).run(cfg);
    expect(titles(rs)).toEqual(['ok:Address found', 'fail:Port 22 open']);
    expect(rs[1].detail).toContain('refused');
    expect(rs[1].advice.join(' ')).toMatch(/line 4/);
  });

  it('timed-out port mentions a blocked IP', async () => {
    const rs = await tester(probe({ connect: async () => { throw err('ETIMEDOUT'); } }), async () => new MemoryRemoteFs()).run(cfg);
    expect(rs[1].advice.join(' ')).toMatch(/blocked this PC's IP/);
  });

  it('an FTP greeting on an SFTP config is caught before login', async () => {
    let tried = false;
    const rs = await tester(probe({ connect: async () => ({ ms: 5, banner: '220 ProFTPD Server ready' }) }), async () => { tried = true; return new MemoryRemoteFs(); }).run(cfg);
    expect(titles(rs).at(-1)).toBe('fail:Server answers');
    expect(rs.at(-1)!.advice[0]).toContain('"protocol": "ftp"');
    expect(tried).toBe(false);
  });

  it('login is tried once; a refused password suggests Change Saved Password and explains why it stopped', async () => {
    let tries = 0;
    const rs = await tester(probe(), async () => { tries++; throw new RemoteError('AUTH_FAILED', 'Login refused for site@example.com'); }).run(cfg);
    expect(tries).toBe(1);
    expect(titles(rs).at(-1)).toBe('fail:Login');
    const advice = rs.at(-1)!.advice.join(' ');
    expect(advice).toContain('Change Saved Password');
    expect(advice).toContain('line 5');
    expect(advice).toContain('IP blocked');
    expect(summary('site', rs).failed).toBe(true);
  });

  it('missing remote folder points at remotePath', async () => {
    const rs = await tester(probe(), async () => new MemoryRemoteFs()).run(cfg);
    expect(titles(rs).at(-1)).toBe('fail:Remote folder');
    expect(rs.at(-1)!.advice[0]).toContain('line 7');
  });

  it('no write permission fails; no rename or fingerprints are only notes', async () => {
    const noWrite = new MemoryRemoteFs();
    noWrite.put('/srv/site/a', 'a');
    noWrite.writeText = async () => { throw new RemoteError('PERMISSION', 'permission denied on /srv/site'); };
    expect(titles(await tester(probe(), async () => noWrite).run(cfg)).at(-1)).toBe('fail:Can write');

    const limited = new MemoryRemoteFs();
    limited.put('/srv/site/a', 'a');
    limited.renameSupported = false;
    limited.hashSupported = false;
    const rs = await tester(probe(), async () => limited).run(cfg);
    expect(rs.find((r) => r.title === 'Can rename')?.status).toBe('warn');
    expect(rs.find((r) => r.title === 'File fingerprints')?.status).toBe('warn');
    expect([...limited.nodes.keys()].filter((k) => k.includes('.sftp-test-'))).toEqual([]);
    expect(summary('site', rs).text).toBe('Connection test for site passed, with 2 notes.');
  });

  it('checks the first jump host for address and port', async () => {
    const asked: string[] = [];
    const p = probe({ lookup: async (h) => { asked.push(h); return '10.0.0.1'; }, connect: async (h, port) => { asked.push(`${h}:${port}`); return { ms: 1, banner: 'SSH-2.0-x' }; } });
    const remote = new MemoryRemoteFs();
    remote.put('/srv/site/a', 'a');
    const rs = await tester(p, async () => remote).run({ ...cfg, hop: { host: 'jump.example.com', port: 2222 } });
    expect(asked).toEqual(['jump.example.com', 'jump.example.com:2222']);
    expect(rs[0].title).toBe('Address found (jump host)');
  });
});

describe('report lines', () => {
  it('formats a failed step with its advice', () => {
    expect(stepLines({ title: 'Login', status: 'fail', detail: 'password refused', advice: ['Check it.'] })).toEqual([
      'FAIL  Login                  password refused',
      '      Try:',
      '      - Check it.',
    ]);
  });
});

describe('fileSettingLocator', () => {
  it('finds a profile key first, then the root key, in object and array files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-loc-'));
    try {
      const file = path.join(dir, 'sftp.json');
      await fs.writeFile(file, '{\n  // site\n  "host": "a",\n  "port": 22,\n  "profiles": {\n    "live": {\n      "port": 2222\n    }\n  }\n}\n');
      expect(await fileSettingLocator(makeConfig({ configPath: file }), 'port')).toBe(4);
      expect(await fileSettingLocator(makeConfig({ configPath: file, profile: 'live' }), 'port')).toBe(7);
      expect(await fileSettingLocator(makeConfig({ configPath: file, profile: 'live' }), 'host')).toBe(3);
      await fs.writeFile(file, '[\n  { "host": "a" },\n  {\n    "host": "b"\n  }\n]\n');
      expect(await fileSettingLocator(makeConfig({ configPath: file, configIndex: 1 }), 'host')).toBe(4);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
