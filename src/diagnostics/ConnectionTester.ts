import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import { randomBytes } from 'node:crypto';
import { RemoteError, type RemoteFs, type ResolvedConfig } from '../types';
import { joinRemote } from '../core/paths';
import { HostKeyError } from '../remote/HostKeyVerifier';

export type StepStatus = 'ok' | 'warn' | 'fail' | 'skipped';

export interface StepResult {
  /** Short name shown in the left column ("Port 22 open"). */
  title: string;
  status: StepStatus;
  /** One line of detail ("answered in 41 ms"). */
  detail: string;
  /** What to try, one item per line. Only for warn and fail. */
  advice: string[];
}

/** The network checks that come before logging in. Injected so tests don't touch the network. */
export interface NetProbe {
  /** IP address for a host name. Throws an error with a code (ENOTFOUND...) when it can't. */
  lookup(host: string): Promise<string>;
  /** Opens a TCP connection, waits briefly for the server's first line, then closes. */
  connect(host: string, port: number, timeoutMs: number): Promise<{ ms: number; banner?: string }>;
}

/** Finds the line of a setting in sftp.json, for advice like "check port (sftp.json line 4)". */
export type SettingLocator = (cfg: ResolvedConfig, key: string) => Promise<number | undefined>;

export interface TesterDeps {
  probe: NetProbe;
  /** Logs in once (no retries) and returns the adapter. */
  connect: (cfg: ResolvedConfig) => Promise<RemoteFs>;
  locate: SettingLocator;
  /** Called as each step finishes, so results show while the test runs. */
  onStep?: (step: StepResult) => void;
}

const BANNER_WAIT_MS = 3000;

/**
 * SFTP: Test Connection. Checks one thing at a time and stops at the first failure, with plain advice.
 * Login is tried once only: repeated failed logins can get this PC's IP blocked by the server.
 */
export class ConnectionTester {
  constructor(private readonly deps: TesterDeps) {}

  async run(cfg: ResolvedConfig): Promise<StepResult[]> {
    const results: StepResult[] = [];
    const add = (r: StepResult): boolean => {
      results.push(r);
      this.deps.onStep?.(r);
      return r.status !== 'fail';
    };

    const first = firstHop(cfg);
    const via = first.isHop ? ' (jump host)' : '';

    // 1. Address
    let ip: string;
    try {
      ip = await this.deps.probe.lookup(first.host);
      add(step(`Address found${via}`, 'ok', `${first.host} -> ${ip}`));
    } catch (err) {
      add(step(`Address found${via}`, 'fail', `${first.host} can't be found (${code(err)})`, [
        `Check "host" for a typo${await this.at(cfg, first.isHop ? 'hop' : 'host')}.`,
        'Check that this PC is online (open any website).',
      ]));
      return results;
    }

    // 2. Port + 3. Server answers
    let banner: string | undefined;
    try {
      const r = await this.deps.probe.connect(first.host, first.port, cfg.connectTimeout);
      banner = r.banner;
      add(step(`Port ${first.port} open${via}`, 'ok', `answered in ${r.ms} ms`));
    } catch (err) {
      add(step(`Port ${first.port} open${via}`, 'fail', portProblem(err), await this.portAdvice(cfg, first.port, err)));
      return results;
    }
    if (!add(this.serverStep(cfg, first.isHop, banner, via))) return results;

    // 4. Server identity (checked during the SSH handshake, before any password is sent) + 5. Login (once)
    let fs: RemoteFs;
    try {
      fs = await this.deps.connect(cfg);
      if (fs.serverIdentity) add(step('Server identity', 'ok', fs.serverIdentity));
      add(step('Login', 'ok', `logged in as ${cfg.username ?? '(no username)'}${first.isHop ? ' through the jump host' : ''}`));
    } catch (err) {
      if (err instanceof HostKeyError) add(step('Server identity', 'fail', identityProblem(err), identityAdvice(err)));
      else add(step('Login', 'fail', message(err), await this.loginAdvice(cfg, err)));
      return results;
    }

    try {
      await this.folderSteps(cfg, fs, add);
    } finally {
      await fs.close().catch(() => undefined);
    }
    return results;
  }

  private async folderSteps(cfg: ResolvedConfig, fs: RemoteFs, add: (r: StepResult) => boolean): Promise<void> {
    const root = joinRemote(cfg.remotePath);

    // 5. Remote folder
    try {
      const st = await fs.stat(root);
      if (!st) {
        add(step('Remote folder', 'fail', `${root} doesn't exist on the server`, [
          `Check "remotePath"${await this.at(cfg, 'remotePath')}: it must be the full path of the site folder on the server.`,
          'Your host\'s file manager shows the full path of a folder (often /home/<user>/public_html).',
        ]));
        return;
      }
      if (st.type !== 'dir') {
        add(step('Remote folder', 'fail', `${root} is a file, not a folder`, [`Point "remotePath"${await this.at(cfg, 'remotePath')} at the folder.`]));
        return;
      }
      add(step('Remote folder', 'ok', `${root} exists`));
    } catch (err) {
      add(step('Remote folder', 'fail', message(err), [
        'The login user may not be allowed to read this folder. Ask your host, or check the folder\'s permissions in the control panel.',
      ]));
      return;
    }

    // 6. Can write, 7. Can rename (the temp file is always removed)
    const tag = randomBytes(4).toString('hex');
    const probe = joinRemote(root, `.sftp-test-${tag}`);
    const renamed = joinRemote(root, `.sftp-test-${tag}-renamed`);
    try {
      await fs.writeText(probe, 'SFTP Sync Safe connection test. Safe to delete.\n');
      add(step('Can write', 'ok', `wrote and will remove a small test file in ${root}`));
    } catch (err) {
      add(step('Can write', 'fail', message(err), [
        `The login user can't create files in ${root}. Check the folder's owner and permissions (usually 755 for folders).`,
        'If the site belongs to another account on the server, log in as that account.',
      ]));
      return;
    }
    let left = probe;
    try {
      await fs.rename(probe, renamed);
      left = renamed;
      add(step('Can rename', 'ok', 'uploads can replace files in one step'));
    } catch (err) {
      add(step('Can rename', 'warn', message(err), [
        'Uploads still work, but go straight onto the file instead of a temp file first, so a visitor could see a half-written file during an upload.',
      ]));
    } finally {
      await fs.remove(left).catch(() => undefined);
    }

    // 8. Fingerprints
    if (cfg.protocol === 'ftp' || !fs.hashFiles) {
      add(step('File fingerprints', 'skipped', 'not available over FTP: compares use size and time'));
    } else if (cfg.remoteHash === 'off') {
      add(step('File fingerprints', 'skipped', '"remoteHash" is "off": compares use size and time'));
    } else {
      const hashes = await fs.hashFiles([joinRemote(root, '.sftp-no-such-file')]).catch(() => undefined);
      if (hashes) add(step('File fingerprints', 'ok', 'the server can make file fingerprints (sha256sum)'));
      else add(step('File fingerprints', 'warn', 'the server can\'t make file fingerprints', [
        'Nothing to fix: compares use size and time instead. Your account may not allow running commands over SSH (common on shared hosting).',
      ]));
    }

    // 9. Clock
    if (!fs.serverNow) {
      add(step('Server clock', 'skipped', 'not measured'));
      return;
    }
    try {
      const now = await fs.serverNow(root);
      if (now === undefined) {
        add(step('Server clock', 'skipped', 'could not be measured'));
        return;
      }
      const diff = Math.round((now - Date.now()) / 1000);
      const words = Math.abs(diff) < 2 ? 'same as this PC' : `${Math.abs(diff)} s ${diff > 0 ? 'ahead of' : 'behind'} this PC`;
      add(step('Server clock', 'ok', `${words} (allowed for automatically)`));
    } catch {
      add(step('Server clock', 'skipped', 'could not be measured'));
    }
  }

  private serverStep(cfg: ResolvedConfig, viaHop: boolean, banner: string | undefined, via: string): StepResult {
    const title = `Server answers${via}`;
    const wantSsh = cfg.protocol === 'sftp' || viaHop;
    const looksSsh = banner?.startsWith('SSH-') ?? false;
    const looksFtp = banner ? /^2\d\d[ -]/.test(banner) : false;
    if (banner === undefined) {
      return wantSsh
        ? step(title, 'warn', 'connected, but the server sent no greeting', ['If the login fails next, check that this port is the SSH/SFTP port.'])
        : step(title, 'ok', 'connected');
    }
    const shown = banner.slice(0, 60);
    if (wantSsh && !looksSsh) {
      return step(title, 'fail', `this port answers, but not as an SSH/SFTP server: "${shown}"`, [
        looksFtp
          ? 'This is an FTP server. Use "protocol": "ftp", or the host\'s SSH port for SFTP.'
          : 'Check "port": your host\'s documentation lists the SSH/SFTP port.',
      ]);
    }
    if (!wantSsh && looksSsh) {
      return step(title, 'fail', `this port is an SSH server ("${shown}"), but "protocol" is "ftp"`, ['Use "protocol": "sftp" for this port, or the FTP port (usually 21).']);
    }
    return step(title, 'ok', shown);
  }

  private async portAdvice(cfg: ResolvedConfig, port: number, err: unknown): Promise<string[]> {
    const c = code(err);
    const portLine = await this.at(cfg, 'port');
    if (c === 'ECONNREFUSED') {
      return [
        `Check "port"${portLine}. SFTP is usually 22 and FTP 21, but many hosts use another SSH port: their help pages list it.`,
        'SSH/SFTP access may have to be switched on in the hosting control panel.',
      ];
    }
    return [
      `No answer from port ${port}. A firewall may block it, on this network or at the host.`,
      'The server may have blocked this PC\'s IP after failed logins. Wait 15-60 minutes, or ask the host to unblock your IP.',
      `Check "port"${portLine} against your host's help pages.`,
    ];
  }

  private async loginAdvice(cfg: ResolvedConfig, err: unknown): Promise<string[]> {
    const c = err instanceof RemoteError ? err.code : undefined;
    const stop = 'The test stopped here on purpose: more failed logins can get this PC\'s IP blocked by the server.';
    if (c === 'CANCELLED') return ['The password or passphrase prompt was cancelled. Run the test again and enter it.'];
    if (c === 'AUTH_FAILED') {
      const tips: string[] = [];
      if (cfg.privateKeyPath) {
        tips.push(`Check that the key at "privateKeyPath"${await this.at(cfg, 'privateKeyPath')} is added to the server account (authorized keys, or SSH Access in the control panel).`);
      }
      if (typeof cfg.password === 'string' && cfg.password.startsWith('secret:')) {
        tips.push('The saved password may be out of date: run "SFTP: Change Saved Password".');
      } else if (cfg.password !== undefined) {
        tips.push(`Check "password"${await this.at(cfg, 'password')}.`);
      }
      tips.push(`Check "username"${await this.at(cfg, 'username')}: on shared hosting it is usually the hosting account name, not an email address.`);
      tips.push(stop);
      return tips;
    }
    if (c === 'TIMEOUT' || c === 'CONNECT_FAILED') {
      return [
        'The server answered, then stopped responding during login.',
        `Try a longer "connectTimeout"${await this.at(cfg, 'connectTimeout')} (now ${cfg.connectTimeout} ms).`,
        stop,
      ];
    }
    return [`Run "SFTP: Show Output" for the full message.`, stop];
  }

  /** " (sftp.json line N)" when the setting can be found, else "". */
  private async at(cfg: ResolvedConfig, key: string): Promise<string> {
    const line = await this.deps.locate(cfg, key).catch(() => undefined);
    return line ? ` (sftp.json line ${line})` : ' in sftp.json';
  }
}

function identityProblem(err: HostKeyError): string {
  if (err.problem === 'unknown') return `first connection: key ${err.fingerprint} (${err.keyType}) was not trusted`;
  if (err.problem === 'revoked') return `key ${err.fingerprint} (${err.keyType}) is marked @revoked in known_hosts`;
  return `the server's key changed (was ${err.previous ?? 'unknown'}, now ${err.fingerprint})`;
}

function identityAdvice(err: HostKeyError): string[] {
  if (err.problem === 'unknown') {
    return [
      `This is the first connection to ${err.hostId}. Ask your host (or look in the control panel) for the server's SSH key fingerprint.`,
      `If it matches ${err.fingerprint}, run the test again and choose "Trust and connect".`,
    ];
  }
  if (err.problem === 'revoked') {
    return [
      'The key is marked @revoked in your OpenSSH known_hosts file, so it is never trusted.',
      'Ask your host for the server\'s current key. The login was not tried, so no password was sent.',
    ];
  }
  return [
    `The key ${err.hostId} sent is not the one saved from earlier connections. That happens after a server reinstall or move, or when someone is intercepting the connection.`,
    'The login was not tried, so no password was sent.',
    `Ask your host whether the server was changed and what its new fingerprint is. If they confirm ${err.fingerprint}, run the test again and choose "Trust the new key".`,
    'Until then, don\'t connect, especially from public Wi-Fi.',
  ];
}

function step(title: string, status: StepStatus, detail: string, advice: string[] = []): StepResult {
  return { title, status, detail, advice };
}

function firstHop(cfg: ResolvedConfig): { host: string; port: number; isHop: boolean } {
  const hops = cfg.hop === undefined ? [] : Array.isArray(cfg.hop) ? cfg.hop : [cfg.hop];
  if (hops.length > 0) return { host: hops[0].host, port: hops[0].port ?? 22, isHop: true };
  return { host: cfg.host, port: cfg.port, isHop: false };
}

function code(err: unknown): string {
  const c = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof c === 'string' ? c : 'error';
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function portProblem(err: unknown): string {
  const c = code(err);
  if (c === 'ECONNREFUSED') return 'refused: nothing is listening on this port';
  if (c === 'ETIMEDOUT') return 'no answer before the time limit';
  if (c === 'EHOSTUNREACH' || c === 'ENETUNREACH') return 'the server can\'t be reached from this network';
  return message(err);
}

/** Real network probe for the editor. */
export class NodeNetProbe implements NetProbe {
  async lookup(host: string): Promise<string> {
    const r = await dns.lookup(host);
    return r.address;
  }

  connect(host: string, port: number, timeoutMs: number): Promise<{ ms: number; banner?: string }> {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      let ms = 0;
      let settled = false;
      const sock = net.connect({ host, port });
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(bannerTimer);
        sock.destroy();
        fn();
      };
      const connectTimer = setTimeout(() => {
        const err = new Error('timed out') as NodeJS.ErrnoException;
        err.code = 'ETIMEDOUT';
        done(() => reject(err));
      }, timeoutMs);
      let bannerTimer: NodeJS.Timeout | undefined;
      sock.once('connect', () => {
        ms = Date.now() - started;
        clearTimeout(connectTimer);
        bannerTimer = setTimeout(() => done(() => resolve({ ms })), BANNER_WAIT_MS);
      });
      sock.once('data', (buf: Buffer) => {
        const line = buf.toString('latin1').split(/\r?\n/)[0].trim();
        done(() => resolve({ ms, banner: line || undefined }));
      });
      sock.once('error', (err) => done(() => reject(err)));
    });
  }
}
