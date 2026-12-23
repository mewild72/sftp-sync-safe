import { RemoteError, type RemoteErrorCode } from '../types';

/** What the user was doing, in plain words ("Upload failed: ..."). */
export type RemoteOp =
  | 'list' | 'stat' | 'download' | 'upload' | 'mkdir' | 'remove' | 'removeDir'
  | 'rename' | 'readText' | 'writeText' | 'hash' | 'clock' | 'chmod';

const OP_LABEL: Record<RemoteOp, string> = {
  list: 'Listing',
  stat: 'Checking',
  download: 'Download',
  upload: 'Upload',
  mkdir: 'Creating folder',
  remove: 'Delete',
  removeDir: 'Deleting folder',
  rename: 'Rename',
  readText: 'Reading',
  writeText: 'Writing',
  hash: 'Hashing',
  clock: 'Clock check',
  chmod: 'Setting permissions',
};

const REASON: Record<RemoteErrorCode, string> = {
  AUTH_FAILED: 'login failed',
  CONNECT_FAILED: 'connection lost',
  TIMEOUT: 'the server did not answer in time',
  NOT_FOUND: 'no such file or folder',
  PERMISSION: 'permission denied',
  CANCELLED: 'cancelled',
  UNKNOWN: 'the server refused',
};

/** "Upload failed: permission denied on /public_html/index.php" */
export function opError(op: RemoteOp, path: string, code: RemoteErrorCode, detail?: string): RemoteError {
  const why = code === 'UNKNOWN' && detail ? `${REASON[code]} (${detail})` : REASON[code];
  return new RemoteError(code, `${OP_LABEL[op]} failed: ${why} on ${path}`, path);
}

const NET_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH',
  'ENETUNREACH', 'ECONNABORTED', 'ERR_STREAM_DESTROYED']);

/** Node-level network error code, if any. */
export function netCode(err: unknown): string | undefined {
  const c = (err as { code?: unknown })?.code;
  return typeof c === 'string' && NET_CODES.has(c) ? c : undefined;
}

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Network/connect failure in plain words, for host:port. */
export function connectError(err: unknown, where: string, timeoutMs: number): RemoteError {
  if (err instanceof RemoteError) return err;
  const code = netCode(err);
  const msg = errText(err);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new RemoteError('CONNECT_FAILED', `Could not connect to ${where}: server name not found`);
  }
  if (code === 'ECONNREFUSED') {
    return new RemoteError('CONNECT_FAILED', `Could not connect to ${where}: connection refused`);
  }
  if (/time(d)? ?out/i.test(msg) || (err as { level?: string })?.level === 'client-timeout') {
    return new RemoteError('TIMEOUT', `Could not connect to ${where}: no answer within ${Math.round(timeoutMs / 1000)} s`);
  }
  if (code) return new RemoteError('CONNECT_FAILED', `Could not connect to ${where}: connection dropped (${code})`);
  return new RemoteError('CONNECT_FAILED', `Could not connect to ${where}: ${msg}`);
}

/**
 * True when the server refused because it is busy or out of handles (too many open files or channels,
 * FTP 421), so trying again with fewer files at once can help. Login and permission errors never count.
 */
export function isServerBusy(err: unknown): boolean {
  if (!(err instanceof RemoteError) || err.code !== 'UNKNOWN') return false;
  return /\bfailure\b|too many|channel open|resource|EMFILE|ENFILE|\b421\b|try again|busy/i.test(err.message);
}

/** True for errors that mean the connection itself is gone (worth a reconnect). */
export function isConnectionLoss(err: unknown): boolean {
  return err instanceof RemoteError && (err.code === 'CONNECT_FAILED' || err.code === 'TIMEOUT');
}
