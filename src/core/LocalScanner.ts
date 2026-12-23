import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Dirent, Stats } from 'node:fs';
import type { IgnoreMatcher, LocalEntry } from '../types';

/**
 * Lists every file and folder under root that the matcher doesn't ignore.
 * Keys are POSIX rel paths without a trailing slash. Ignored folders are not entered.
 * Symlinks: a link to a file counts as that file; links to folders are skipped (no loops).
 * A missing root gives an empty map.
 */
export async function scanLocal(root: string, matcher: IgnoreMatcher): Promise<Map<string, LocalEntry>> {
  const out = new Map<string, LocalEntry>();
  const rootAbs = path.resolve(root);
  const pending: string[] = [''];
  while (pending.length > 0) {
    const relDir = pending.pop()!;
    const absDir = relDir === '' ? rootAbs : path.join(rootAbs, ...relDir.split('/'));
    let dirents: Dirent[];
    try {
      dirents = await fs.readdir(absDir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (relDir === '' && (code === 'ENOENT' || code === 'ENOTDIR')) return out;
      // A folder that vanished mid-scan is fine; anything else must not look like "no files here".
      if (code === 'ENOENT') continue;
      throw err;
    }
    const entries = await Promise.all(dirents.map((d) => entryOf(absDir, relDir, d)));
    for (const e of entries) {
      if (!e || matcher.ignores(e.rel, e.type === 'dir')) continue;
      out.set(e.rel, e);
      if (e.type === 'dir') pending.push(e.rel);
    }
  }
  return out;
}

async function entryOf(absDir: string, relDir: string, d: Dirent): Promise<LocalEntry | undefined> {
  const rel = relDir === '' ? d.name : `${relDir}/${d.name}`;
  const abs = path.join(absDir, d.name);
  let st: Stats;
  try {
    st = d.isSymbolicLink() ? await fs.stat(abs) : await fs.lstat(abs);
  } catch {
    return undefined; // broken link or vanished file
  }
  if (d.isSymbolicLink() && st.isDirectory()) return undefined;
  if (st.isDirectory()) return { rel, type: 'dir', size: 0, mtime: Math.floor(st.mtimeMs) };
  if (st.isFile()) return { rel, type: 'file', size: st.size, mtime: Math.floor(st.mtimeMs) };
  return undefined; // sockets, devices
}
