import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { IgnoreMatcher, ResolvedConfig } from '../types';
import { scanLocal } from '../core/LocalScanner';
import { joinRemote, relFromRemote, toLocal } from '../core/paths';
import { scopedMatcher } from './scanScope';

/** One file to upload: local file -> server path (rel = the same path relative to remotePath). */
export interface UploadHereItem {
  local: string;
  remote: string;
  rel: string;
  size: number;
  /** The picked file is the project's own copy of rel (so it is a normal upload). */
  isWorkingCopy: boolean;
}

export interface UploadHerePlan {
  items: UploadHereItem[];
  /** Destination rel paths left out by the profile's upload ignore rules. */
  ignored: string[];
  /** Picked paths that could not be read, or are neither file nor folder. */
  unreadable: string[];
}

/**
 * "Upload Here..." in the Remote Explorer: maps local files and folders picked in a file dialog to
 * server paths inside one server folder. A picked folder keeps its name and inside layout.
 * The profile's upload ignore rules are applied to where each file would land (no vscode here).
 */
export class UploadHerePlanner {
  constructor(
    private readonly cfg: ResolvedConfig,
    private readonly ignore: IgnoreMatcher,
  ) {}

  /** remoteDir must be inside remotePath; otherwise every item is left out (nothing has a rel path). */
  async plan(picked: string[], remoteDir: string): Promise<UploadHerePlan> {
    const out: UploadHerePlan = { items: [], ignored: [], unreadable: [] };
    const byRemote = new Map<string, UploadHereItem>();
    const dirRel = relFromRemote(this.cfg, remoteDir);
    if (dirRel === undefined) return out;
    const destPrefix = dirRel === '' ? '' : `${dirRel}/`;
    for (const p of picked) {
      const st = await fs.stat(p).catch(() => undefined);
      const name = path.basename(p);
      if (st?.isFile()) {
        this.add(byRemote, out, p, `${destPrefix}${name}`, st.size);
      } else if (st?.isDirectory()) {
        const top = `${destPrefix}${name}`;
        if (this.ignore.ignores(top, true)) {
          out.ignored.push(top);
          continue;
        }
        const scoped = scopedMatcher(this.ignore, `${top}/`);
        const files = await scanLocal(p, {
          ignores: (rel, isDir) => {
            const skip = scoped.ignores(rel, isDir);
            if (skip) out.ignored.push(`${top}/${rel}`);
            return skip;
          },
        });
        for (const [inner, e] of files) {
          if (e.type === 'file') this.add(byRemote, out, path.join(p, ...inner.split('/')), `${top}/${inner}`, e.size);
        }
      } else {
        out.unreadable.push(p);
      }
    }
    out.items = [...byRemote.values()];
    return out;
  }

  private add(byRemote: Map<string, UploadHereItem>, out: UploadHerePlan, local: string, rel: string, size: number): void {
    if (this.ignore.ignores(rel, false)) {
      out.ignored.push(rel);
      return;
    }
    const remote = joinRemote(this.cfg.remotePath, rel);
    const same = path.resolve(local);
    const own = toLocal(this.cfg, rel);
    const isWorkingCopy = process.platform === 'win32' ? same.toLowerCase() === own.toLowerCase() : same === own;
    byRemote.set(remote, { local, remote, rel, size, isWorkingCopy });
  }
}
