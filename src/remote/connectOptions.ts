import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ConnectConfig } from 'ssh2';
import { RemoteError, type HopConfig, type Prompter, type ResolvedConfig } from '../types';
import { ssh2 } from './ssh2lib';

/** The part of SecretResolver (src/config) the adapters use. SecretResolver satisfies it. */
export interface SecretSource {
  password(cfg: ResolvedConfig): Promise<string | undefined>;
  passphrase(cfg: ResolvedConfig): Promise<string | undefined>;
}

/** Expands a leading "~" to the home folder. */
export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Agent setting -> ssh2 agent value. Accepts "pageant", a socket/pipe path, or env references
 * like "$SSH_AUTH_SOCK" / "${SSH_AUTH_SOCK}" / "%SSH_AUTH_SOCK%". Empty on Windows -> pageant.
 */
export function resolveAgent(agent: string | undefined, env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform): string | undefined {
  if (!agent) return undefined;
  if (agent.toLowerCase() === 'pageant') return 'pageant';
  const expanded = agent
    .replace(/\$\{(\w+)\}|\$(\w+)|%(\w+)%/g, (_m, a, b, c) => env[a ?? b ?? c] ?? '')
    .trim();
  if (expanded) return expanded;
  return platform === 'win32' ? 'pageant' : undefined;
}

/** "user@host:port" for messages (never contains secrets). */
export function endpointLabel(c: { host?: string; port?: number; username?: string }): string {
  return `${c.username ? c.username + '@' : ''}${c.host}:${c.port ?? 22}`;
}

/** Hop list in connect order. */
export function hopsOf(cfg: ResolvedConfig): HopConfig[] {
  if (!cfg.hop) return [];
  return Array.isArray(cfg.hop) ? cfg.hop : [cfg.hop];
}

/** A hop seen as a config, so SecretResolver can resolve its password/passphrase. */
function hopAsConfig(cfg: ResolvedConfig, hop: HopConfig): ResolvedConfig {
  return {
    ...cfg,
    host: hop.host,
    port: hop.port ?? 22,
    username: hop.username ?? cfg.username,
    password: hop.password,
    privateKeyPath: hop.privateKeyPath,
    passphrase: hop.passphrase,
    agent: hop.agent,
    hop: undefined,
  };
}

async function readKey(file: string): Promise<Buffer> {
  try {
    return await fs.readFile(expandHome(file));
  } catch (err) {
    const why = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'file not found' : 'cannot read the file';
    throw new RemoteError('UNKNOWN', `Private key ${file}: ${why}`);
  }
}

/** True when the key file is encrypted and needs a passphrase. */
function needsPassphrase(key: Buffer): boolean {
  const parsed = ssh2.utils.parseKey(key);
  return parsed instanceof Error && /passphrase/i.test(parsed.message);
}

async function endpointConfig(c: ResolvedConfig, root: ResolvedConfig, secrets: SecretSource,
  prompter: Prompter): Promise<ConnectConfig> {
  const out: ConnectConfig = {
    host: c.host,
    port: c.port,
    username: c.username,
    readyTimeout: root.connectTimeout,
    keepaliveInterval: 15000,
    keepaliveCountMax: 4,
    tryKeyboard: root.interactiveAuth,
  };
  if (root.algorithms) out.algorithms = root.algorithms as ConnectConfig['algorithms'];
  const agent = resolveAgent(c.agent);
  if (agent) out.agent = agent;

  if (c.privateKeyPath) {
    const key = await readKey(c.privateKeyPath);
    out.privateKey = key;
    let passphrase = await secrets.passphrase(c);
    if (!passphrase && needsPassphrase(key)) {
      passphrase = await prompter.askSecret('SSH key passphrase', `Passphrase for ${c.privateKeyPath}`);
      if (passphrase === undefined) throw new RemoteError('CANCELLED', 'Connect cancelled: no key passphrase given');
    }
    if (passphrase) {
      if (ssh2.utils.parseKey(key, passphrase) instanceof Error) {
        throw new RemoteError('AUTH_FAILED', `Could not unlock private key ${c.privateKeyPath}: wrong passphrase?`);
      }
      out.passphrase = passphrase;
    }
  }

  const password = await secrets.password(c);
  if (password) out.password = password;
  else if (!out.privateKey && !out.agent && !root.interactiveAuth) {
    const asked = await prompter.askSecret('SSH password', `Password for ${endpointLabel(c)}`);
    if (asked === undefined) throw new RemoteError('CANCELLED', 'Connect cancelled: no password given');
    out.password = asked;
  }
  return out;
}

/** ssh2 connect configs: hops first, target last. The caller adds `sock` for every entry after the first. */
export async function buildSshConfig(cfg: ResolvedConfig, secrets: SecretSource, prompter: Prompter): Promise<ConnectConfig[]> {
  const out: ConnectConfig[] = [];
  for (const hop of hopsOf(cfg)) out.push(await endpointConfig(hopAsConfig(cfg, hop), cfg, secrets, prompter));
  out.push(await endpointConfig(cfg, cfg, secrets, prompter));
  return out;
}
