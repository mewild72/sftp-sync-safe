import { createHmac } from 'node:crypto';
import * as fs from 'node:fs/promises';

/**
 * Read-only support for OpenSSH known_hosts files. Nothing here ever writes to them.
 * Handles plain host lists (with * ? wildcards and !negation), hashed entries (|1|salt|hash),
 * the [host]:port form, several key types per host, and the @revoked / @cert-authority markers.
 */

export interface KnownHostEntry {
  /** 'revoked' = this key must never be trusted. Lines marked @cert-authority are left out. */
  revoked: boolean;
  /** The host field exactly as written (comma list or |1|salt|hash). */
  hosts: string;
  /** Key type taken from the key itself ("ssh-ed25519", "ssh-rsa", "ecdsa-sha2-nistp256"...). */
  keyType: string;
  /** Public key blob (SSH wire format). */
  key: Buffer;
  /** 1-based line in the file. */
  line: number;
}

/** Key type stored at the start of an SSH public key blob, or undefined if the blob is malformed. */
export function keyTypeOfBlob(blob: Buffer): string | undefined {
  if (blob.length < 4) return undefined;
  const len = blob.readUInt32BE(0);
  if (len === 0 || len > 64 || blob.length < 4 + len) return undefined;
  return blob.subarray(4, 4 + len).toString('latin1');
}

/** Parses known_hosts text. Bad lines and @cert-authority lines are skipped. */
export function parseKnownHosts(text: string): KnownHostEntry[] {
  const out: KnownHostEntry[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const fields = trimmed.split(/\s+/);
    let revoked = false;
    if (fields[0].startsWith('@')) {
      const marker = fields.shift()!.toLowerCase();
      if (marker === '@cert-authority') continue; // host certificates are not supported
      if (marker !== '@revoked') continue;
      revoked = true;
    }
    if (fields.length < 3) continue;
    const [hosts, , b64] = fields;
    const key = Buffer.from(b64, 'base64');
    const keyType = keyTypeOfBlob(key);
    if (!keyType) continue;
    out.push({ revoked, hosts, keyType, key, line: i + 1 });
  }
  return out;
}

/** The name OpenSSH looks up: "host" for port 22, "[host]:port" otherwise. Lowercased. */
export function lookupName(host: string, port: number): string {
  const h = host.toLowerCase();
  return port === 22 ? h : `[${h}]:${port}`;
}

function wildcardMatch(pattern: string, name: string): boolean {
  if (!/[*?]/.test(pattern)) return pattern === name;
  const re = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${re}$`).test(name);
}

/** True when the entry's host field covers this lookup name (see lookupName). */
export function hostsFieldMatches(hosts: string, name: string): boolean {
  if (hosts.startsWith('|1|')) {
    const [, , salt, hash] = hosts.split('|');
    if (!salt || !hash) return false;
    const mac = createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64');
    return mac === hash;
  }
  let matched = false;
  for (const raw of hosts.toLowerCase().split(',')) {
    if (!raw) continue;
    if (raw.startsWith('!')) {
      if (wildcardMatch(raw.slice(1), name)) return false;
    } else if (wildcardMatch(raw, name)) {
      matched = true;
    }
  }
  return matched;
}

/** Where known_hosts entries come from. */
export interface KnownHostsSource {
  /** Entries that apply to host:port (any key type, revoked ones included). */
  lookup(host: string, port: number): Promise<KnownHostEntry[]>;
}

type ReadText = (file: string) => Promise<string>;

/**
 * known_hosts files on disk (the caller passes the paths, e.g. ~/.ssh/known_hosts).
 * Missing or unreadable files count as empty. Read again on each lookup, so edits are seen.
 */
export class KnownHostsFiles implements KnownHostsSource {
  constructor(
    private readonly files: string[],
    private readonly readText: ReadText = (f) => fs.readFile(f, 'utf8'),
  ) {}

  async lookup(host: string, port: number): Promise<KnownHostEntry[]> {
    const name = lookupName(host, port);
    const out: KnownHostEntry[] = [];
    for (const file of this.files) {
      const text = await this.readText(file).catch(() => '');
      for (const e of parseKnownHosts(text)) if (hostsFieldMatches(e.hosts, name)) out.push(e);
    }
    return out;
  }
}

/** No known_hosts at all (tests, or when the user has none). */
export const NO_KNOWN_HOSTS: KnownHostsSource = { lookup: async () => [] };
