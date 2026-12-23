import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ParsedKey } from 'ssh2';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ConnectionTester, NodeNetProbe } from '../../src/diagnostics/ConnectionTester';
import { remoteFsFactory } from '../../src/remote/factory';
import {
  CANCEL, fingerprintOf, HostKeyError, HostKeyVerifier, TRUST_FIRST, TRUST_NEW,
} from '../../src/remote/HostKeyVerifier';
import { KnownHostsFiles, NO_KNOWN_HOSTS, type KnownHostsSource } from '../../src/remote/KnownHosts';
import { SftpFs } from '../../src/remote/SftpFs';
import { ssh2 } from '../../src/remote/ssh2lib';
import type { Prompter, ResolvedConfig } from '../../src/types';
import { makeConfig } from '../helpers/config';
import { MemoryHostKeys, MemoryLogger, ScriptedPrompter } from '../helpers/fakes';
import { startSftpTestServer, type SftpTestServer } from './helpers/sftpTestServer';

const secrets = {
  password: async (c: ResolvedConfig) => c.password,
  passphrase: async () => undefined,
};

describe('Server identity against the local test server', () => {
  let srv: SftpTestServer;
  let tmp: string;
  const open: SftpFs[] = [];

  beforeAll(async () => {
    srv = await startSftpTestServer();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hostkeys-'));
  });
  afterEach(async () => {
    for (const f of open.splice(0)) await f.close();
  });
  afterAll(async () => {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const cfgFor = (over: Partial<ResolvedConfig> = {}) =>
    makeConfig({ host: srv.host, port: srv.port, username: srv.username, password: srv.password, remotePath: '/', connectTimeout: 5000, ...over });

  async function connect(v: HostKeyVerifier, over: Partial<ResolvedConfig> = {}) {
    const f = await SftpFs.connect(cfgFor(over), secrets, new ScriptedPrompter(), new MemoryLogger(), v);
    open.push(f);
    return f;
  }

  it('first connect asks, second does not; a new key after a restart is refused before login', async () => {
    const store = new MemoryHostKeys();
    const prompter = new ScriptedPrompter([], [TRUST_FIRST]);
    const v = new HostKeyVerifier(store, NO_KNOWN_HOSTS, prompter, new MemoryLogger());
    const hostId = `127.0.0.1:${srv.port}`;

    const f = await connect(v);
    expect(await f.stat('/')).toMatchObject({ type: 'dir' });
    expect(prompter.asked).toHaveLength(1);
    expect(prompter.asked[0]).toContain(`First connection to ${hostId}`);
    expect(prompter.asked[0]).toContain(fingerprintOf(srv.hostKeyBlob));
    expect(await store.get(hostId)).toBe(fingerprintOf(srv.hostKeyBlob));
    expect(f.serverIdentity).toContain('trusted just now');

    // Second connect, even from a new session with the same store: no question.
    const v2 = new HostKeyVerifier(store, NO_KNOWN_HOSTS, prompter, new MemoryLogger());
    const g = await connect(v2);
    expect(g.serverIdentity).toContain('saved earlier');
    expect(prompter.asked).toHaveLength(1);
    for (const x of open.splice(0)) await x.close();

    // "Reinstall" the server: same address, new host key.
    const port = srv.port;
    await srv.close();
    srv = await startSftpTestServer({ port });
    expect(fingerprintOf(srv.hostKeyBlob)).not.toBe(await store.get(hostId));
    const before = { ...srv.stats };
    const warned = new ScriptedPrompter([], [CANCEL]);
    const v3 = new HostKeyVerifier(store, NO_KNOWN_HOSTS, warned, new MemoryLogger());
    const err = await connect(v3).catch((e) => e);
    expect(err).toBeInstanceOf(HostKeyError);
    expect(err).toMatchObject({ code: 'CANCELLED', problem: 'changed' });
    expect(warned.asked).toHaveLength(1);
    expect(warned.asked[0]).toContain('has changed');
    expect(srv.stats.authFailures).toBe(before.authFailures);
    // The saved key is unchanged; no retry happened (one connection only).
    expect(srv.stats.connections - before.connections).toBe(1);

    // Trusting the new key replaces it.
    const v4 = new HostKeyVerifier(store, NO_KNOWN_HOSTS, new ScriptedPrompter([], [TRUST_NEW]), new MemoryLogger());
    await connect(v4);
    expect(await store.get(hostId)).toBe(fingerprintOf(srv.hostKeyBlob));
  });

  it('a matching line in a known_hosts file (temp file, [host]:port form) connects without asking', async () => {
    const file = path.join(tmp, 'known_hosts');
    await fs.writeFile(file, `# test\n[127.0.0.1]:${srv.port} ssh-ed25519 ${srv.hostKeyBlob.toString('base64')}\n`);
    const store = new MemoryHostKeys();
    const prompter = new ScriptedPrompter();
    const v = new HostKeyVerifier(store, new KnownHostsFiles([file]), prompter, new MemoryLogger());
    const f = await connect(v);
    expect(f.serverIdentity).toContain('matches known_hosts');
    expect(prompter.asked).toEqual([]);
    expect(await store.list()).toEqual([]);
    expect(await fs.readFile(file, 'utf8')).toContain('# test'); // never written
  });

  it('checks the hop too (same server here: one question, then saved)', async () => {
    const store = new MemoryHostKeys();
    const seen: string[] = [];
    const hk: KnownHostsSource = { lookup: async (h, p) => { seen.push(`${h}:${p}`); return []; } };
    const prompter = new ScriptedPrompter([], [TRUST_FIRST]);
    const v = new HostKeyVerifier(store, hk, prompter, new MemoryLogger());
    await connect(v, { hop: { host: srv.host, port: srv.port, username: srv.username, password: srv.password } });
    expect(seen).toEqual([`127.0.0.1:${srv.port}`, `127.0.0.1:${srv.port}`]);
    expect(prompter.asked).toHaveLength(1);
  });

  it('a slow answer does not hit the connect timeout', async () => {
    const slow: Prompter = {
      askSecret: async () => undefined,
      choose: () => new Promise((r) => setTimeout(() => r(TRUST_FIRST), 1200)),
    };
    const v = new HostKeyVerifier(new MemoryHostKeys(), NO_KNOWN_HOSTS, slow, new MemoryLogger());
    const f = await connect(v, { connectTimeout: 400 });
    expect(await f.stat('/')).toBeDefined();
  });

  it('Test Connection shows a changed key as its own failed step, with advice', async () => {
    const store = new MemoryHostKeys();
    await store.set(`127.0.0.1:${srv.port}`, fingerprintOf((ssh2.utils.parseKey(ssh2.utils.generateKeyPairSync('ed25519').public) as ParsedKey).getPublicSSH()));
    const v = new HostKeyVerifier(store, NO_KNOWN_HOSTS, new ScriptedPrompter([], [CANCEL]), new MemoryLogger());
    const tester = new ConnectionTester({
      probe: new NodeNetProbe(),
      connect: remoteFsFactory(secrets, new ScriptedPrompter(), new MemoryLogger(), v),
      locate: async () => undefined,
    });
    const rs = await tester.run(cfgFor());
    const last = rs.at(-1)!;
    expect(last).toMatchObject({ title: 'Server identity', status: 'fail' });
    expect(last.detail).toContain("server's key changed");
    expect(last.advice.join(' ')).toContain('no password was sent');
    expect(rs.some((r) => r.title === 'Login')).toBe(false);
  });

  it('Test Connection passes with a trusted key and shows the identity step', async () => {
    const v = new HostKeyVerifier(new MemoryHostKeys(), NO_KNOWN_HOSTS, new ScriptedPrompter([], [TRUST_FIRST]), new MemoryLogger());
    const tester = new ConnectionTester({
      probe: new NodeNetProbe(),
      connect: remoteFsFactory(secrets, new ScriptedPrompter(), new MemoryLogger(), v),
      locate: async () => undefined,
    });
    const rs = await tester.run(cfgFor());
    expect(rs.filter((r) => r.status === 'fail')).toEqual([]);
    const i = rs.findIndex((r) => r.title === 'Server identity');
    expect(rs[i].detail).toContain(fingerprintOf(srv.hostKeyBlob));
    expect(rs[i + 1].title).toBe('Login');
  });
});
