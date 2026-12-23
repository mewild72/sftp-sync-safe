import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { FileRecord, StateStore } from '../types';

interface StateFile {
  version: 1;
  profiles: Record<string, Record<string, FileRecord>>;
}

/** Writes text to `file` atomically: temp file in the same folder, then rename over the target. */
export async function writeFileAtomic(file: string, text: string): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.sftp-tmp-${randomBytes(4).toString('hex')}`);
  await fs.writeFile(tmp, text, 'utf8');
  // Windows can refuse a rename for a moment while another process (antivirus, indexer) has the file open.
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmp, file);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt < 5 && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
        continue;
      }
      await fs.rm(tmp, { force: true });
      throw err;
    }
  }
}

function isRecord(v: unknown): v is FileRecord {
  const r = v as FileRecord;
  return (
    !!r &&
    typeof r === 'object' &&
    typeof r.remoteSize === 'number' &&
    typeof r.remoteMtime === 'number' &&
    typeof r.localSize === 'number' &&
    typeof r.localMtime === 'number' &&
    typeof r.localHash === 'string'
  );
}

/**
 * `.vscode/sftp-state.json`: what we knew about each file after its last transfer, per profile.
 * Changes are written 500 ms after the last one (or on flush), atomically.
 * A corrupt file is kept as `<file>.bak` and the store starts empty.
 */
export class FileStateStore implements StateStore {
  private readonly profiles = new Map<string, Map<string, FileRecord>>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dirty = false;
  private writing: Promise<void> = Promise.resolve();

  private constructor(
    readonly filePath: string,
    private readonly debounceMs: number,
  ) {}

  static async open(filePath: string, debounceMs = 500): Promise<FileStateStore> {
    const store = new FileStateStore(filePath, debounceMs);
    await store.load();
    return store;
  }

  get(profileKey: string, rel: string): FileRecord | undefined {
    return this.profiles.get(profileKey)?.get(rel);
  }

  set(profileKey: string, rel: string, rec: FileRecord): void {
    let p = this.profiles.get(profileKey);
    if (!p) this.profiles.set(profileKey, (p = new Map()));
    p.set(rel, { ...rec });
    this.changed();
  }

  delete(profileKey: string, rel: string): void {
    const p = this.profiles.get(profileKey);
    if (!p?.delete(rel)) return;
    if (p.size === 0) this.profiles.delete(profileKey);
    this.changed();
  }

  /** Writes pending changes now and waits for it. */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.dirty) this.writing = this.writing.then(() => this.write(), () => this.write());
    await this.writing;
  }

  private changed(): void {
    this.dirty = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush().catch(() => {
        /* the next change or flush tries again */
      });
    }, this.debounceMs);
    this.timer.unref?.();
  }

  private async write(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    const data: StateFile = { version: 1, profiles: {} };
    for (const [key, recs] of this.profiles) data.profiles[key] = Object.fromEntries(recs);
    try {
      await writeFileAtomic(this.filePath, JSON.stringify(data, null, 1) + '\n');
    } catch (err) {
      this.dirty = true;
      throw err;
    }
  }

  private async load(): Promise<void> {
    let text: string;
    try {
      text = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    if (text.trim() === '') return;
    let parsed: StateFile | undefined;
    try {
      const v = JSON.parse(text) as StateFile;
      if (v && typeof v === 'object' && v.profiles && typeof v.profiles === 'object') parsed = v;
    } catch {
      parsed = undefined;
    }
    if (!parsed) {
      await fs.copyFile(this.filePath, this.filePath + '.bak').catch(() => undefined);
      return;
    }
    for (const [key, recs] of Object.entries(parsed.profiles)) {
      if (!recs || typeof recs !== 'object') continue;
      const m = new Map<string, FileRecord>();
      for (const [rel, rec] of Object.entries(recs)) if (isRecord(rec)) m.set(rel, rec);
      if (m.size > 0) this.profiles.set(key, m);
    }
  }
}
