import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSshConfig, expandHome, resolveAgent } from '../../../src/remote/connectOptions';
import { parseSha256sum, shellQuote } from '../../../src/remote/SftpFs';
import { ssh2 } from '../../../src/remote/ssh2lib';
import type { ResolvedConfig } from '../../../src/types';
import { makeConfig } from '../../helpers/config';
import { ScriptedPrompter } from '../../helpers/fakes';

const plain = {
  password: async (c: ResolvedConfig) => c.password,
  passphrase: async (c: ResolvedConfig) => (typeof c.passphrase === 'string' ? c.passphrase : undefined),
};

describe('connectOptions', () => {
  let tmp: string;
  let keyFile: string;
  let encFile: string;
  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'connopt-'));
    keyFile = path.join(tmp, 'k');
    encFile = path.join(tmp, 'k-enc');
    await fs.writeFile(keyFile, ssh2.utils.generateKeyPairSync('ed25519').private);
    await fs.writeFile(encFile, ssh2.utils.generateKeyPairSync('ed25519', { passphrase: 'pp', cipher: 'aes256-ctr', rounds: 4 }).private);
  });
  afterAll(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

  it('expandHome', () => {
    expect(expandHome('~/x/id')).toBe(path.join(os.homedir(), 'x/id'));
    expect(expandHome('/abs/id')).toBe('/abs/id');
  });

  it('resolveAgent: pageant, env refs, empty -> pageant on Windows only', () => {
    expect(resolveAgent(undefined)).toBeUndefined();
    expect(resolveAgent('Pageant')).toBe('pageant');
    expect(resolveAgent('$SSH_AUTH_SOCK', { SSH_AUTH_SOCK: '/run/a.sock' }, 'linux')).toBe('/run/a.sock');
    expect(resolveAgent('${SSH_AUTH_SOCK}', { SSH_AUTH_SOCK: '/run/b' }, 'linux')).toBe('/run/b');
    expect(resolveAgent('%SSH_AUTH_SOCK%', { SSH_AUTH_SOCK: '\\\\.\\pipe\\x' }, 'win32')).toBe('\\\\.\\pipe\\x');
    expect(resolveAgent('$SSH_AUTH_SOCK', {}, 'win32')).toBe('pageant');
    expect(resolveAgent('$SSH_AUTH_SOCK', {}, 'linux')).toBeUndefined();
    expect(resolveAgent('/tmp/agent.sock', {}, 'linux')).toBe('/tmp/agent.sock');
  });

  it('target config: password, timeout, algorithms, keyboard', async () => {
    const [c] = await buildSshConfig(makeConfig({ password: 'pw', connectTimeout: 7000, interactiveAuth: true,
      algorithms: { cipher: ['aes128-ctr'] } }), plain, new ScriptedPrompter());
    expect(c).toMatchObject({ host: '127.0.0.1', port: 22, username: 'user', password: 'pw', readyTimeout: 7000,
      tryKeyboard: true, algorithms: { cipher: ['aes128-ctr'] } });
  });

  it('hops first, target last; hop inherits the user name', async () => {
    const cfg = makeConfig({ host: 'target', password: 'tp',
      hop: [{ host: 'h1', port: 2222, password: 'h1p' }, { host: 'h2', username: 'u2', privateKeyPath: keyFile }] });
    const list = await buildSshConfig(cfg, plain, new ScriptedPrompter());
    expect(list.map((c) => [c.host, c.port, c.username])).toEqual([['h1', 2222, 'user'], ['h2', 22, 'u2'], ['target', 22, 'user']]);
    expect(list[0].password).toBe('h1p');
    expect(Buffer.isBuffer(list[1].privateKey)).toBe(true);
    expect(list[1].password).toBeUndefined();
  });

  it('no password, key or agent -> asks; cancel -> CANCELLED', async () => {
    const p = new ScriptedPrompter(['typed']);
    const [c] = await buildSshConfig(makeConfig(), plain, p);
    expect(c.password).toBe('typed');
    await expect(buildSshConfig(makeConfig(), plain, new ScriptedPrompter([undefined]))).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('agent set -> no password prompt', async () => {
    const p = new ScriptedPrompter();
    const [c] = await buildSshConfig(makeConfig({ agent: 'pageant' }), plain, p);
    expect(c.agent).toBe('pageant');
    expect(p.asked).toEqual([]);
  });

  it('encrypted key: asks for the passphrase only when needed; wrong -> AUTH_FAILED', async () => {
    const p = new ScriptedPrompter(['pp']);
    const [c] = await buildSshConfig(makeConfig({ privateKeyPath: encFile }), plain, p);
    expect(c.passphrase).toBe('pp');
    expect(p.asked).toHaveLength(1);
    const q = new ScriptedPrompter();
    await buildSshConfig(makeConfig({ privateKeyPath: keyFile }), plain, q);
    expect(q.asked).toEqual([]);
    await expect(buildSshConfig(makeConfig({ privateKeyPath: encFile, passphrase: 'bad' }), plain, new ScriptedPrompter()))
      .rejects.toMatchObject({ code: 'AUTH_FAILED' });
  });
});

describe('sha256sum helpers', () => {
  it('shellQuote', () => {
    expect(shellQuote("/a/it's here")).toBe(`'/a/it'\\''s here'`);
    expect(shellQuote('/plain')).toBe(`'/plain'`);
  });
  it('parseSha256sum handles text, binary and escaped names', () => {
    const h = 'a'.repeat(64);
    const out = `${h}  /x/a.txt\n${'B'.repeat(64)} */x/b.bin\n\\${h}  /x/new\\nline\nsha256sum: /x/c: No such file\n`;
    const m = parseSha256sum(out);
    expect(m.get('/x/a.txt')).toBe(h);
    expect(m.get('/x/b.bin')).toBe('b'.repeat(64));
    expect(m.get('/x/new\nline')).toBe(h);
    expect(m.size).toBe(3);
  });
});
