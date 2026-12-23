import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as net from 'node:net';
import type { ResolvedConfig } from '../../src/types';
import { ConnectionTester, NodeNetProbe } from '../../src/diagnostics/ConnectionTester';
import { remoteFsFactory } from '../../src/remote/factory';
import { makeConfig } from '../helpers/config';
import { MemoryLogger, ScriptedPrompter, trustAnyHostKey } from '../helpers/fakes';
import { startSftpTestServer, type SftpTestServer } from './helpers/sftpTestServer';

/** Test Connection over real sockets: the ssh2 test server, a closed port, and a fake FTP greeting. */
describe('Test Connection, real network on 127.0.0.1', () => {
  let srv: SftpTestServer;
  beforeAll(async () => { srv = await startSftpTestServer(); });
  afterAll(async () => { await srv.close(); });

  const secrets = { password: async (c: ResolvedConfig) => c.password, passphrase: async () => undefined };
  const make = () => new ConnectionTester({
    probe: new NodeNetProbe(),
    connect: remoteFsFactory(secrets, new ScriptedPrompter(), new MemoryLogger(), trustAnyHostKey),
    locate: async () => undefined,
  });
  const cfgFor = (over: Partial<ResolvedConfig> = {}) =>
    makeConfig({ host: srv.host, port: srv.port, username: srv.username, password: srv.password, remotePath: '/', connectTimeout: 3000, ...over });

  it('passes on the test server', async () => {
    const rs = await make().run(cfgFor());
    expect(rs.filter((r) => r.status === 'fail')).toEqual([]);
    expect(rs.find((r) => r.title === 'Server answers')?.detail).toMatch(/^SSH-2\.0-/);
    expect(rs.find((r) => r.title === 'Login')?.status).toBe('ok');
  });

  it('wrong password fails at Login after one try', async () => {
    const before = srv.stats.authFailures;
    const rs = await make().run(cfgFor({ password: 'wrong' }));
    expect(rs.at(-1)?.title).toBe('Login');
    expect(rs.at(-1)?.status).toBe('fail');
    expect(srv.stats.authFailures - before).toBeLessThanOrEqual(1);
  });

  it('closed port is refused', async () => {
    const spare = net.createServer();
    await new Promise<void>((r) => spare.listen(0, '127.0.0.1', () => r()));
    const port = (spare.address() as net.AddressInfo).port;
    await new Promise<void>((r) => spare.close(() => r()));
    const rs = await make().run(cfgFor({ port }));
    expect(rs.at(-1)?.title).toBe(`Port ${port} open`);
    expect(rs.at(-1)?.detail).toContain('refused');
  });

  it('an FTP server on the SFTP port is named as such', async () => {
    const ftp = net.createServer((s) => s.end('220 Fake FTP ready\r\n'));
    await new Promise<void>((r) => ftp.listen(0, '127.0.0.1', () => r()));
    try {
      const port = (ftp.address() as net.AddressInfo).port;
      const rs = await make().run(cfgFor({ port }));
      expect(rs.at(-1)?.title).toBe('Server answers');
      expect(rs.at(-1)?.advice[0]).toContain('FTP server');
    } finally {
      await new Promise<void>((r) => ftp.close(() => r()));
    }
  });
});
