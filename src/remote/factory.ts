import type { Logger, Prompter, ResolvedConfig } from '../types';
import type { SecretSource } from './connectOptions';
import type { RemoteFsFactory } from './ConnectionManager';
import type { HostKeyCheck } from './HostKeyVerifier';
import { FtpFs } from './FtpFs';
import { SftpFs } from './SftpFs';

/** The factory extension.ts gives ConnectionManager: picks the adapter by protocol. SFTP checks server keys with hostKeys. */
export function remoteFsFactory(secrets: SecretSource, prompter: Prompter, logger: Logger, hostKeys: HostKeyCheck): RemoteFsFactory {
  return (cfg: ResolvedConfig) =>
    cfg.protocol === 'ftp'
      ? FtpFs.connect(cfg, secrets, prompter, logger)
      : SftpFs.connect(cfg, secrets, prompter, logger, hostKeys);
}
