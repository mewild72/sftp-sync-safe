import * as vscode from 'vscode';
import type { ConflictResolver, OverwriteContext, ResolvedConfig } from '../types';
import { ConfigLoader } from '../config/ConfigLoader';
import type { RemoteCopyFetcher } from './RemoteCopyFetcher';
import { OverwriteQuestion } from './OverwriteQuestion';
import { errorText } from './scanScope';

const OVERWRITE = 'Overwrite';
const SHOW_DIFF = 'Show diff';
const CANCEL = 'Cancel';

/** Asks before an upload overwrites a server file that changed since the last download. */
export class VscodeConflictResolver implements ConflictResolver {
  /** profileKey + rel the user already ticked in a preview that listed them as conflicts. */
  private readonly approved = new Map<string, number>();

  constructor(private readonly fetcher: RemoteCopyFetcher) {}

  private keyOf(cfg: ResolvedConfig, rel: string): string {
    return `${ConfigLoader.profileKey(cfg)}\n${rel}`;
  }

  /** Don't ask again for these rels until release() is called. */
  approve(cfg: ResolvedConfig, rels: string[]): () => void {
    const keys = rels.map((r) => this.keyOf(cfg, r));
    for (const k of keys) this.approved.set(k, (this.approved.get(k) ?? 0) + 1);
    return () => {
      for (const k of keys) {
        const n = (this.approved.get(k) ?? 1) - 1;
        if (n <= 0) this.approved.delete(k);
        else this.approved.set(k, n);
      }
    };
  }

  async resolveOverwrite(cfg: ResolvedConfig, rel: string, ctx?: OverwriteContext): Promise<'overwrite' | 'skip'> {
    if (this.approved.has(this.keyOf(cfg, rel))) return 'overwrite';
    const q = new OverwriteQuestion(cfg, rel, ctx);
    const message = q.message;
    const buttons = q.canDiff ? [OVERWRITE, SHOW_DIFF] : [OVERWRITE];
    const first = await vscode.window.showWarningMessage(message, { modal: true, detail: 'Uploading now replaces the server version.' }, ...buttons);
    if (first === OVERWRITE) return 'overwrite';
    if (first !== SHOW_DIFF) return 'skip';
    try {
      const tmp = await this.fetcher.fetch(cfg, q.server.path, q.server.isAbsolute);
      await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(tmp), vscode.Uri.file(q.mine), q.diffTitle);
    } catch (err) {
      void vscode.window.showErrorMessage(`Couldn't get the server copy of ${q.server.path}: ${errorText(err)}`);
    }
    // Not modal, so the diff can be scrolled while deciding.
    const second = await vscode.window.showWarningMessage(`${message} Upload your copy over it?`, OVERWRITE, CANCEL);
    return second === OVERWRITE ? 'overwrite' : 'skip';
  }
}
