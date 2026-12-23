import { createHash } from 'node:crypto';
import { joinRemote } from '../core/paths';

export const REMOTE_SCHEME = 'sftp';

/** Short stable id for a profile key, used as the uri authority (no paths or names leak into the uri). */
export function profileIdOf(profileKey: string): string {
  return createHash('sha256').update(profileKey).digest('hex').slice(0, 16);
}

/** Parts for vscode.Uri.from(): sftp://<profile id>/<remote path>. */
export function remoteUriParts(profileKey: string, remotePath: string): { scheme: string; authority: string; path: string } {
  return { scheme: REMOTE_SCHEME, authority: profileIdOf(profileKey), path: joinRemote('/', remotePath) };
}
