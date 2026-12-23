import type { Prompter, ResolvedConfig, SecretStore } from '../types';

const SECRET_PREFIX = 'secret:';
const REMEMBER = 'Remember';
const NOT_NOW = 'Not now';

type Kind = 'password' | 'passphrase';

/**
 * Turns password / passphrase settings into values: plain text as is, "secret:<name>" from the
 * secret store, true (passphrase) by asking. Values asked for are kept for this session only,
 * unless the user picks "Remember".
 */
export class SecretResolver {
  private readonly session = new Map<string, string>();

  constructor(private readonly store: SecretStore, private readonly prompter: Prompter) {}

  static secretName(cfg: ResolvedConfig, kind: Kind): string {
    return `sftp:${cfg.name}:${cfg.profile ?? 'default'}:${kind}`;
  }

  /** Name stored in "secret:<name>", or undefined when the value is not a secret reference. */
  static referencedName(value: unknown): string | undefined {
    return typeof value === 'string' && value.startsWith(SECRET_PREFIX) ? value.slice(SECRET_PREFIX.length) : undefined;
  }

  async password(cfg: ResolvedConfig): Promise<string | undefined> {
    return this.resolve(cfg, 'password', cfg.password);
  }

  async passphrase(cfg: ResolvedConfig): Promise<string | undefined> {
    const v = cfg.passphrase;
    if (v === true) return this.fromStore(cfg, 'passphrase', SecretResolver.secretName(cfg, 'passphrase'));
    return this.resolve(cfg, 'passphrase', typeof v === 'string' ? v : undefined);
  }

  /** Deletes every stored value this config may use, so the next connect asks again. */
  async forget(cfg: ResolvedConfig): Promise<void> {
    const names = new Set<string>([
      SecretResolver.secretName(cfg, 'password'),
      SecretResolver.secretName(cfg, 'passphrase'),
    ]);
    for (const v of [cfg.password, cfg.passphrase]) {
      const n = SecretResolver.referencedName(v);
      if (n) names.add(n);
    }
    for (const n of names) {
      this.session.delete(n);
      await this.store.delete(n);
    }
  }

  private async resolve(cfg: ResolvedConfig, kind: Kind, value: string | undefined): Promise<string | undefined> {
    if (value === undefined) return undefined;
    const name = SecretResolver.referencedName(value);
    return name === undefined ? value : this.fromStore(cfg, kind, name);
  }

  private async fromStore(cfg: ResolvedConfig, kind: Kind, name: string): Promise<string | undefined> {
    const stored = await this.store.get(name);
    if (stored !== undefined) return stored;
    const cached = this.session.get(name);
    if (cached !== undefined) return cached;

    const who = cfg.username ? `${cfg.username}@${cfg.host}` : cfg.host;
    const label = cfg.profile ? `${cfg.name} (${cfg.profile})` : cfg.name;
    const value = await this.prompter.askSecret(`SFTP: ${label}`, `Enter the ${kind} for ${who}`);
    if (value === undefined) return undefined;

    const answer = await this.prompter.choose(`Remember this ${kind} for ${label}? It is kept in the editor's secret storage, not in sftp.json.`, [REMEMBER, NOT_NOW]);
    if (answer === REMEMBER) await this.store.set(name, value);
    else this.session.set(name, value);
    return value;
  }
}
