import { createHash } from 'node:crypto';
import { RemoteError, type HostKeyStore, type Logger, type Prompter } from '../types';
import { keyTypeOfBlob, type KnownHostsSource } from './KnownHosts';

export const TRUST_FIRST = 'Trust and connect';
export const TRUST_NEW = 'Trust the new key';
export const CANCEL = 'Cancel';

/** OpenSSH-style fingerprint of a public key blob: "SHA256:<base64 without padding>". */
export function fingerprintOf(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

/** "host:port" with the host lowercased: the key HostKeyStore uses. */
export function hostIdOf(host: string, port: number): string {
  return `${host.toLowerCase()}:${port}`;
}

export type HostKeyProblem = 'unknown' | 'changed' | 'revoked';

/** Connect stopped because the server's identity was not trusted. Code is always CANCELLED (never retried). */
export class HostKeyError extends RemoteError {
  constructor(
    public readonly problem: HostKeyProblem,
    public readonly hostId: string,
    public readonly fingerprint: string,
    public readonly keyType: string,
    message: string,
    /** For 'changed': the fingerprint trusted before. */
    public readonly previous?: string,
  ) {
    super('CANCELLED', message);
    this.name = 'HostKeyError';
  }
}

/** How the key was trusted, for the log and Test Connection. */
export type TrustSource = 'known_hosts' | 'saved' | 'accepted';

export interface HostIdentity {
  hostId: string;
  fingerprint: string;
  keyType: string;
  source: TrustSource;
}

/** What SftpFs needs: check one server key. Throws HostKeyError when not trusted. */
export interface HostKeyCheck {
  /** beforePrompt runs just before a question is shown (so the caller can pause its handshake timer). */
  verify(host: string, port: number, key: Buffer, hooks?: { beforePrompt?: () => void }): Promise<HostIdentity>;
}

/** "SHA256:... (ssh-ed25519), saved earlier" */
export function describeIdentity(id: HostIdentity): string {
  const how = id.source === 'known_hosts' ? 'matches known_hosts' : id.source === 'saved' ? 'saved earlier' : 'trusted just now';
  return `${id.fingerprint} (${id.keyType}), ${how}`;
}

/**
 * Checks SSH server keys (target and every hop) before any password or key is sent.
 * Order: a revoked known_hosts key is refused; a match in known_hosts or the store connects silently;
 * no record anywhere asks once ("Trust and connect"); a different key asks with a warning ("Cancel" first).
 * One question at a time per server and key, shared by connects running in parallel.
 */
export class HostKeyVerifier implements HostKeyCheck {
  /** hostId -> fingerprint trusted in this session (also written to the store). */
  private readonly session = new Map<string, string>();
  /** `${hostId} ${fingerprint}` -> check in progress. */
  private readonly inFlight = new Map<string, Promise<HostIdentity>>();

  constructor(
    private readonly store: HostKeyStore,
    private readonly knownHosts: KnownHostsSource,
    private readonly prompter: Prompter,
    private readonly logger: Logger,
  ) {}

  verify(host: string, port: number, key: Buffer, hooks: { beforePrompt?: () => void } = {}): Promise<HostIdentity> {
    const hostId = hostIdOf(host, port);
    const fingerprint = fingerprintOf(key);
    const slot = `${hostId} ${fingerprint}`;
    const running = this.inFlight.get(slot);
    if (running) {
      hooks.beforePrompt?.();
      return running;
    }
    const p = this.check(host, port, hostId, fingerprint, key, hooks).finally(() => this.inFlight.delete(slot));
    this.inFlight.set(slot, p);
    return p;
  }

  /** Forgets the session answer too (used by "Forget Server Identity"). */
  async forget(hostId: string): Promise<void> {
    this.session.delete(hostId);
    await this.store.delete(hostId);
  }

  private async check(host: string, port: number, hostId: string, fingerprint: string, key: Buffer,
    hooks: { beforePrompt?: () => void }): Promise<HostIdentity> {
    const keyType = keyTypeOfBlob(key) ?? 'unknown key type';
    const id = (source: TrustSource): HostIdentity => ({ hostId, fingerprint, keyType, source });

    const entries = await this.knownHosts.lookup(host, port).catch((err) => {
      this.logger.warn(`Could not read known_hosts: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    });
    if (entries.some((e) => e.revoked && e.key.equals(key))) {
      throw new HostKeyError('revoked', hostId, fingerprint, keyType,
        `Connect refused: the key of ${hostId} (${fingerprint}) is marked @revoked in known_hosts, so it is never trusted. Ask your host for the server's current key.`);
    }
    const valid = entries.filter((e) => !e.revoked);
    if (valid.some((e) => e.key.equals(key))) return id('known_hosts');

    const stored = this.session.get(hostId) ?? (await this.store.get(hostId));
    if (stored === fingerprint) return id('saved');

    // A recorded key of the same type that differs = changed identity. Other types don't count (OpenSSH does the same).
    const knownSameType = valid.find((e) => e.keyType === keyType);
    const previous = stored ?? (knownSameType ? fingerprintOf(knownSameType.key) : undefined);

    hooks.beforePrompt?.();
    if (previous === undefined) {
      const answer = await this.prompter.choose(
        `First connection to ${hostId}. The server's key fingerprint is ${fingerprint} (${keyType}). ` +
          'If you can, check it with your host before trusting it.',
        [TRUST_FIRST, CANCEL],
        true,
      );
      if (answer !== TRUST_FIRST) {
        throw new HostKeyError('unknown', hostId, fingerprint, keyType,
          `Connect cancelled: the identity of ${hostId} (${fingerprint}) was not trusted`);
      }
      await this.remember(hostId, fingerprint);
      this.logger.info(`Trusted the server key of ${hostId}: ${fingerprint} (${keyType})`);
      return id('accepted');
    }

    const answer = await this.prompter.choose(
      `WARNING: the identity of ${hostId} has changed since the last connection. ` +
        'This happens when the server was reinstalled or moved, or when someone is intercepting the connection ' +
        'to read your password. Only trust the new key if your host confirms the change.\n\n' +
        `Known key: ${previous}\nNew key: ${fingerprint} (${keyType})`,
      [CANCEL, TRUST_NEW],
      true,
    );
    if (answer !== TRUST_NEW) {
      this.logger.warn(`Server key of ${hostId} changed (was ${previous}, now ${fingerprint}); connect refused`);
      throw new HostKeyError('changed', hostId, fingerprint, keyType,
        `Connect refused: the identity of ${hostId} has changed (was ${previous}, now ${fingerprint}). ` +
          'Ask your host whether the server was changed before trusting the new key.', previous);
    }
    await this.remember(hostId, fingerprint);
    this.logger.warn(`Trusted the NEW server key of ${hostId}: ${fingerprint} (${keyType}), replacing ${previous}`);
    return id('accepted');
  }

  private async remember(hostId: string, fingerprint: string): Promise<void> {
    this.session.set(hostId, fingerprint);
    try {
      await this.store.set(hostId, fingerprint);
    } catch (err) {
      this.logger.warn(`Could not save the server key of ${hostId}; you'll be asked again next session (${err instanceof Error ? err.message : String(err)})`);
    }
  }
}
