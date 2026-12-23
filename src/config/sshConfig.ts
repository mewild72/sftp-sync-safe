import { promises as fsp, existsSync } from 'node:fs';
import * as path from 'node:path';
import type { HopConfig, Logger } from '../types';

/**
 * OpenSSH client config (~/.ssh/config) support: the old plugin read it, so a Host alias in sftp.json
 * picks up HostName, Port, User, IdentityFile and ProxyJump from it.
 * Only the keys above are used. Include and Match are not supported (their lines are skipped).
 */

/** What the OpenSSH config says for one host. Values are as OpenSSH would use them (first value wins). */
export interface SshHostSettings {
  hostName?: string;
  port?: number;
  user?: string;
  /** Every IdentityFile in order, "~" and %d/%h/%r/%u/%% expanded. */
  identityFiles: string[];
  /** Raw ProxyJump value ("none" is returned as-is). */
  proxyJump?: string;
}

/** Looks up the settings for a host name (the "host" of sftp.json). */
export interface SshConfigLookup {
  lookup(host: string): SshHostSettings;
}

interface Pattern {
  negated: boolean;
  re: RegExp;
}

interface Block {
  /** Empty = settings before the first Host line (apply to every host). */
  patterns: Pattern[];
  /** Lower-case keyword -> values in file order. */
  values: Array<{ key: string; value: string }>;
}

const USED_KEYS = new Set(['hostname', 'port', 'user', 'identityfile', 'proxyjump']);

/** One OpenSSH host pattern (with * and ?) as an anchored, case-insensitive RegExp. */
function patternRegExp(p: string): RegExp {
  const body = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`, 'i');
}

/** Splits a config line into words; double quotes group words with spaces. */
function words(s: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2]);
  return out;
}

/** A parsed OpenSSH client config file. */
export class SshConfigFile implements SshConfigLookup {
  /** Keywords seen that are not supported here (Include, Match), lower case, once each. */
  readonly unsupported: string[] = [];
  private readonly blocks: Block[] = [];

  constructor(text: string, private readonly opts: { homeDir: string; localUser?: string }) {
    this.parse(text);
  }

  private parse(text: string): void {
    let current: Block | undefined = { patterns: [], values: [] };
    this.blocks.push(current);
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line === '' || line.startsWith('#')) continue;
      const m = /^(\S+?)(?:\s*=\s*|\s+)(.*)$/.exec(line);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const rest = m[2].trim();
      if (key === 'host') {
        current = { patterns: words(rest).map((w) => this.pattern(w)), values: [] };
        this.blocks.push(current);
      } else if (key === 'match') {
        this.note(key);
        current = undefined; // lines up to the next Host belong to the Match block: skipped
      } else if (key === 'include') {
        this.note(key);
      } else if (current && USED_KEYS.has(key)) {
        const value = words(rest)[0];
        if (value !== undefined) current.values.push({ key, value });
      }
    }
  }

  private pattern(w: string): Pattern {
    const negated = w.startsWith('!');
    return { negated, re: patternRegExp(negated ? w.slice(1) : w) };
  }

  private note(key: string): void {
    if (!this.unsupported.includes(key)) this.unsupported.push(key);
  }

  private static matches(block: Block, host: string): boolean {
    if (block.patterns.length === 0) return true;
    let positive = false;
    for (const p of block.patterns) {
      if (p.re.test(host)) {
        if (p.negated) return false;
        positive = true;
      }
    }
    return positive;
  }

  lookup(host: string): SshHostSettings {
    const first = new Map<string, string>();
    const identityFiles: string[] = [];
    for (const block of this.blocks) {
      if (!SshConfigFile.matches(block, host)) continue;
      for (const { key, value } of block.values) {
        if (key === 'identityfile') identityFiles.push(value);
        else if (!first.has(key)) first.set(key, value);
      }
    }
    const hostName = first.get('hostname')?.replace(/%(%|h)/g, (_m, c: string) => (c === '%' ? '%' : host));
    const port = Number(first.get('port'));
    const user = first.get('user');
    const tokens = { d: this.opts.homeDir, h: hostName ?? host, r: user ?? this.opts.localUser ?? '', u: this.opts.localUser ?? '' };
    return {
      hostName,
      port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined,
      user,
      identityFiles: identityFiles.filter((f) => f.toLowerCase() !== 'none').map((f) => this.expand(f, tokens)),
      proxyJump: first.get('proxyjump'),
    };
  }

  private expand(file: string, tokens: Record<string, string>): string {
    const t = file.replace(/%([%dhru])/g, (_m, c: string) => (c === '%' ? '%' : tokens[c]));
    if (t === '~') return this.opts.homeDir;
    if (t.startsWith('~/') || t.startsWith('~\\')) return path.join(this.opts.homeDir, t.slice(2));
    return t;
  }
}

/**
 * ProxyJump value -> hops in connect order: "[user@]host[:port]" (also "ssh://..." and "[v6addr]:port"),
 * comma separated. "none" -> no hops.
 */
export function parseProxyJump(value: string): HopConfig[] {
  if (value.trim().toLowerCase() === 'none') return [];
  const hops: HopConfig[] = [];
  for (const part of value.split(',')) {
    let s = part.trim().replace(/^ssh:\/\//i, '').replace(/\/$/, '');
    if (!s) continue;
    const hop: HopConfig = { host: '' };
    const at = s.lastIndexOf('@');
    if (at >= 0) {
      hop.username = s.slice(0, at);
      s = s.slice(at + 1);
    }
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s) ?? /^([^:]+)(?::(\d+))?$/.exec(s);
    if (m) {
      hop.host = m[1];
      if (m[2]) hop.port = Number(m[2]);
    } else {
      hop.host = s; // a bare IPv6 address
    }
    hops.push(hop);
  }
  return hops;
}

/** Fills a hop from the OpenSSH config of its own host name, like OpenSSH does for ProxyJump hosts. */
export function resolveJumpHost(hop: HopConfig, ssh: SshConfigLookup, pickKey: (files: string[]) => string | undefined): HopConfig {
  const s = ssh.lookup(hop.host);
  const out: HopConfig = { ...hop, host: s.hostName ?? hop.host };
  if (out.port === undefined && s.port !== undefined) out.port = s.port;
  if (out.username === undefined && s.user !== undefined) out.username = s.user;
  const key = pickKey(s.identityFiles);
  if (key !== undefined) out.privateKeyPath = key;
  return out;
}

/** Ways to read files, injectable for tests (which must never read this PC's real ~/.ssh). */
export interface SshConfigFiles {
  /** File text, or undefined when it does not exist. */
  read(file: string): Promise<string | undefined>;
  exists(file: string): boolean;
}

const diskFiles: SshConfigFiles = {
  async read(file) {
    try {
      return await fsp.readFile(file, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      throw err;
    }
  },
  exists: (file) => existsSync(file),
};

/** A loaded config file plus the key-file check used to pick IdentityFile. */
export interface LoadedSshConfig extends SshConfigLookup {
  /** First identity file that exists (OpenSSH skips missing ones), or undefined. */
  pickKey(files: string[]): string | undefined;
}

/**
 * Finds and reads the OpenSSH config for a sftp.json: `sshConfigPath` when set (relative to the workspace,
 * "~" allowed), else `<home>/.ssh/config` when it exists. Logs Include/Match once per file.
 */
export class SshConfigReader {
  private readonly warned = new Set<string>();

  constructor(
    private readonly homeDir: string,
    private readonly logger: Logger,
    private readonly files: SshConfigFiles = diskFiles,
    private readonly localUser?: string,
  ) {}

  /** Absolute path of the file to use. */
  resolvePath(sshConfigPath: string | undefined, workspaceRoot: string): string {
    if (sshConfigPath === undefined || sshConfigPath.trim() === '') return path.join(this.homeDir, '.ssh', 'config');
    const p = sshConfigPath.trim();
    if (p === '~') return this.homeDir;
    if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(this.homeDir, p.slice(2));
    return path.resolve(workspaceRoot, p);
  }

  /** Undefined when there is no file (a missing file set in sshConfigPath is warned about). */
  async load(sshConfigPath: string | undefined, workspaceRoot: string): Promise<LoadedSshConfig | undefined> {
    const file = this.resolvePath(sshConfigPath, workspaceRoot);
    let text: string | undefined;
    try {
      text = await this.files.read(file);
    } catch (err) {
      this.warnOnce(`read:${file}`, `Could not read the SSH config ${file} (${(err as NodeJS.ErrnoException).code ?? String(err)}); it is not used.`);
      return undefined;
    }
    if (text === undefined) {
      if (sshConfigPath !== undefined) this.warnOnce(`missing:${file}`, `sshConfigPath: ${file} does not exist; it is not used.`);
      return undefined;
    }
    const parsed = new SshConfigFile(text, { homeDir: this.homeDir, localUser: this.localUser });
    if (parsed.unsupported.length) {
      const names = parsed.unsupported.map((k) => (k === 'include' ? 'Include' : 'Match')).join(' and ');
      this.warnOnce(`unsupported:${file}`, `${file}: ${names} lines are not supported here and were skipped.`);
    }
    const files = this.files;
    return {
      lookup: (host) => parsed.lookup(host),
      pickKey: (list) => list.find((f) => files.exists(f)),
    };
  }

  private warnOnce(key: string, msg: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.logger.warn(msg);
  }
}
