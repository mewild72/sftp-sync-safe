import type { IgnoreMatcher, LocalEntry, RemoteEntry, ResolvedConfig } from '../types';
import { RemoteError } from '../types';
import { normalizeRel } from '../core/paths';

/** '' for the whole project, 'sub/' for a folder. */
export function scopePrefix(subRel: string | undefined): string {
  const r = normalizeRel(subRel ?? '');
  return r === '' ? '' : `${r.replace(/\/+$/, '')}/`;
}

/** Matcher for a subfolder scan: the rules stay relative to the profile root. */
export function scopedMatcher(matcher: IgnoreMatcher, prefix: string): IgnoreMatcher {
  if (!prefix) return matcher;
  return { ignores: (rel, isDir) => matcher.ignores(prefix + rel, isDir) };
}

/** Re-keys a subfolder scan to rel paths under the profile root. */
export function prefixKeys<V extends { rel: string }>(map: Map<string, V>, prefix: string): Map<string, V> {
  if (!prefix) return map;
  const out = new Map<string, V>();
  for (const [k, v] of map) out.set(prefix + k, { ...v, rel: prefix + v.rel });
  return out;
}

/** Files on both sides with the same size and no record: the only ones worth a server hash. */
export function hashCandidates(
  local: Map<string, LocalEntry>,
  remote: Map<string, RemoteEntry>,
  hasRecord: (rel: string) => boolean,
): string[] {
  const out: string[] = [];
  for (const [rel, l] of local) {
    const r = remote.get(rel);
    if (l.type === 'file' && r && r.type === 'file' && r.size === l.size && !hasRecord(rel)) out.push(rel);
  }
  return out;
}

/** History/display name for a profile; matches Executor's HistoryEntry.profile. */
export function profileName(cfg: Pick<ResolvedConfig, 'name' | 'profile'>): string {
  return cfg.profile ?? cfg.name;
}

/** Status bar / picker label: "site" or "site (live)". */
export function profileLabel(cfg: Pick<ResolvedConfig, 'name' | 'profile'>): string {
  return cfg.profile ? `${cfg.name} (${cfg.profile})` : cfg.name;
}

export function isNotFound(err: unknown): boolean {
  return err instanceof RemoteError && err.code === 'NOT_FOUND';
}

/** Plain words for an error, never a stack. */
export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** "sftp.json line 12: profiles.live.host: must be text" */
export function configErrorText(e: { file: string; line: number; key: string; message: string }, fileLabel = 'sftp.json'): string {
  return `${fileLabel} line ${e.line}: ${e.key ? `${e.key}: ` : ''}${e.message}`;
}
