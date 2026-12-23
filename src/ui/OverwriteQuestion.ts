import * as path from 'node:path';
import type { OverwriteContext, ResolvedConfig } from '../types';
import { toLocal } from '../core/paths';

/**
 * Words and diff sides for one "changed on the server" question (no vscode here, so it can be tested).
 * The right side of the diff is the file about to be uploaded: the editor's text for a remote-editor save,
 * the committed version for a committed-only deploy, otherwise the working copy.
 */
export class OverwriteQuestion {
  /** Server path to fetch: rel under remotePath, or the absolute path when outside it. */
  readonly server: { path: string; isAbsolute: boolean };
  /** Local file shown on the right of the diff. */
  readonly mine: string;
  readonly message: string;
  readonly diffTitle: string;

  constructor(cfg: ResolvedConfig, rel: string, ctx: OverwriteContext = {}) {
    this.server = ctx.remotePath ? { path: ctx.remotePath, isAbsolute: true } : { path: rel, isAbsolute: false };
    const working = ctx.remotePath ? undefined : toLocal(cfg, rel);
    this.mine = ctx.localFile ?? working ?? '';
    const isWorkingCopy = working !== undefined && path.resolve(this.mine) === path.resolve(working);
    const name = path.posix.basename(ctx.remotePath ?? rel);
    this.message = ctx.remotePath
      ? `${ctx.remotePath} changed on the server since you opened it.`
      : `${rel} changed on the server since you last downloaded it.`;
    this.diffTitle = `${name}: server ↔ ${isWorkingCopy ? 'local' : 'yours'}`;
  }

  /** Whether there is a local file to compare with. */
  get canDiff(): boolean {
    return this.mine !== '';
  }
}
