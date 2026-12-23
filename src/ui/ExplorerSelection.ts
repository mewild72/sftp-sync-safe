import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import type { ResolvedConfig } from '../types';
import { ConfigLoader } from '../config/ConfigLoader';
import { relFromLocal } from '../core/paths';
import type { ConfigPicker } from './ConfigPicker';

/** The Explorer items a command was given, split per profile into folders and files (rel paths). */
export interface SelectionPart {
  cfg: ResolvedConfig;
  /** '' = the whole project folder. */
  folders: string[];
  files: string[];
}

/** Turns Explorer right-click arguments (clicked uri, all selected uris) into rel paths per profile. */
export class ExplorerSelection {
  constructor(private readonly picker: ConfigPicker) {}

  /** The given uris, else the active editor's file. Empty when there is nothing to work on. */
  targets(uri?: vscode.Uri, uris?: vscode.Uri[]): vscode.Uri[] {
    if (uris?.length) return uris;
    if (uri) return [uri];
    const active = this.picker.activeUri();
    return active?.scheme === 'file' ? [active] : [];
  }

  async byConfig(targets: vscode.Uri[]): Promise<SelectionPart[]> {
    const parts = new Map<string, SelectionPart>();
    for (const t of targets) {
      const cfg = await this.picker.pick(t);
      if (!cfg) continue;
      const rel = relFromLocal(cfg, t.fsPath);
      if (rel === undefined) continue;
      const key = ConfigLoader.profileKey(cfg);
      const part = parts.get(key) ?? { cfg, folders: [], files: [] };
      parts.set(key, part);
      const isDir = rel === '' || (await fs.stat(t.fsPath).then((s) => s.isDirectory()).catch(() => false));
      (isDir ? part.folders : part.files).push(rel);
    }
    return [...parts.values()];
  }
}
