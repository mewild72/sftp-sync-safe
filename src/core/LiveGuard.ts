import type { GuardMode, Prompter, ResolvedConfig } from '../types';

export type GuardTrigger = 'uploadOnSave' | 'watcher' | 'bulk';

export const UPLOAD_TO_LIVE = 'Upload to LIVE';
export const CANCEL = 'Cancel';

/** Guard mode for a trigger. Profiles not marked live always allow. */
export function liveGuardMode(cfg: ResolvedConfig, trigger: GuardTrigger): GuardMode {
  if (!cfg.live) return 'allow';
  return cfg.liveGuard?.[trigger] ?? 'ask';
}

/** Decides whether an upload to a live profile may go ahead ('ask' shows a modal question). */
export class LiveGuard {
  constructor(private readonly prompter: Prompter) {}

  async allow(cfg: ResolvedConfig, trigger: GuardTrigger, what: string): Promise<boolean> {
    const mode = liveGuardMode(cfg, trigger);
    if (mode === 'allow') return true;
    if (mode === 'off') return false;
    const name = cfg.profile ? `${cfg.name} (${cfg.profile})` : cfg.name;
    const answer = await this.prompter.choose(
      `"${name}" is a LIVE server. Upload ${what} to it now?`,
      [UPLOAD_TO_LIVE, CANCEL],
      true,
    );
    return answer === UPLOAD_TO_LIVE;
  }
}
