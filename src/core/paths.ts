import * as path from 'node:path';
import type { ResolvedConfig } from '../types';

const posix = path.posix;

/** Joins remote path parts into one normalised POSIX path. */
export function joinRemote(...parts: string[]): string {
  const joined = posix.join(...parts.map((p) => p.replace(/\\/g, '/')));
  if (joined === '' || joined === '.' || joined === './') return '/';
  // No trailing slash except for the root itself.
  return joined.length > 1 && joined.endsWith('/') ? joined.slice(0, -1) : joined;
}

/** Normalises a relative path: POSIX separators, no leading "./" or "/". */
export function normalizeRel(rel: string): string {
  let r = rel.replace(/\\/g, '/');
  r = posix.normalize(r);
  if (r === '.' || r === './') return '';
  return r.replace(/^\.\//, '').replace(/^\/+/, '');
}

export function toRemote(cfg: Pick<ResolvedConfig, 'remotePath'>, rel: string): string {
  return joinRemote(cfg.remotePath, normalizeRel(rel));
}

export function toLocal(cfg: Pick<ResolvedConfig, 'localRoot'>, rel: string): string {
  const r = normalizeRel(rel);
  return r === '' ? path.resolve(cfg.localRoot) : path.resolve(cfg.localRoot, ...r.split('/'));
}

function isWindowsPath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

/** Relative POSIX path of a local file under the config root, or undefined when outside it. */
export function relFromLocal(cfg: Pick<ResolvedConfig, 'localRoot'>, abs: string): string | undefined {
  const root = path.resolve(cfg.localRoot);
  const target = path.resolve(abs);
  const caseless = process.platform === 'win32' || isWindowsPath(root);
  const a = caseless ? root.toLowerCase() : root;
  const b = caseless ? target.toLowerCase() : target;
  if (b === a) return '';
  const rel = path.relative(a, b);
  // '..foo' is a valid name inside the root; only '..' as a whole segment leaves it.
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return undefined;
  // Take the original-case tail from the target.
  const tail = target.slice(target.length - rel.length);
  return tail.split(path.sep).join('/');
}

/** Relative POSIX path of a remote path under remotePath, or undefined when outside it. */
export function relFromRemote(cfg: Pick<ResolvedConfig, 'remotePath'>, remoteAbs: string): string | undefined {
  const root = joinRemote(cfg.remotePath);
  const target = joinRemote(remoteAbs);
  if (target === root) return '';
  const prefix = root.endsWith('/') ? root : root + '/';
  if (!target.startsWith(prefix)) return undefined;
  return target.slice(prefix.length);
}
