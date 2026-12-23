import { RemoteError, type Connection, type IgnoreMatcher, type RemoteEntry } from '../types';
import { joinRemote } from './paths';

export type ScannedRemoteEntry = RemoteEntry & { rel: string };

/**
 * Lists every file, folder and symlink under remoteRoot that the matcher doesn't ignore,
 * running up to `parallel` list() calls at once. Keys are POSIX rel paths, no trailing slash.
 * Ignored folders are never listed. Symlinks are reported as type 'symlink' and not followed.
 * A missing root throws NOT_FOUND; a folder that vanishes mid-scan is skipped; other errors throw
 * (a folder we couldn't read must not look empty, or a sync could plan deletes).
 */
export async function scanRemote(
  conn: Connection,
  remoteRoot: string,
  matcher: IgnoreMatcher,
  onProgress?: (files: number) => void,
  parallel = 4,
): Promise<Map<string, ScannedRemoteEntry>> {
  const out = new Map<string, ScannedRemoteEntry>();
  const root = joinRemote(remoteRoot);
  const queue: string[] = [''];
  let active = 0;
  let files = 0;
  let failure: unknown;

  const listDir = async (relDir: string): Promise<void> => {
    const abs = relDir === '' ? root : joinRemote(root, relDir);
    let entries: RemoteEntry[];
    try {
      entries = await conn.run((fs) => fs.list(abs));
    } catch (err) {
      if (relDir !== '' && err instanceof RemoteError && err.code === 'NOT_FOUND') return;
      if (relDir === '' && err instanceof RemoteError && err.code === 'NOT_FOUND') {
        throw new RemoteError('NOT_FOUND', `Remote folder not found: ${root}`, root);
      }
      throw err;
    }
    for (const e of entries) {
      if (e.name === '.' || e.name === '..' || e.name === '') continue;
      const rel = relDir === '' ? e.name : `${relDir}/${e.name}`;
      if (matcher.ignores(rel, e.type === 'dir')) continue;
      out.set(rel, { ...e, rel });
      if (e.type === 'dir') queue.push(rel);
      else if (e.type === 'file') files++;
    }
    onProgress?.(files);
  };

  // Simple worker pool: each worker takes the next folder until none are left and none are running.
  await new Promise<void>((resolve, reject) => {
    const pump = (): void => {
      if (failure) return;
      if (queue.length === 0 && active === 0) return resolve();
      while (active < Math.max(1, parallel) && queue.length > 0) {
        const dir = queue.shift()!;
        active++;
        listDir(dir).then(
          () => {
            active--;
            pump();
          },
          (err) => {
            active--;
            if (!failure) {
              failure = err;
              reject(err);
            }
          },
        );
      }
    };
    pump();
  });
  return out;
}
