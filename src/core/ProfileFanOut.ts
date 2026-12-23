/** Counts from one profile's upload. */
export interface ProfileRunCounts {
  ok: number;
  skipped: number;
  failed: string[];
}

/** One profile to upload to. `error` = its settings couldn't be read, so it is reported and skipped. */
export interface FanOutTarget<C> {
  label: string;
  cfg?: C;
  error?: string;
}

export type ProfileStatus = 'done' | 'declined' | 'error';

export interface ProfileOutcome extends ProfileRunCounts {
  profile: string;
  status: ProfileStatus;
  /** Plain words for 'declined' / 'error'. */
  note?: string;
}

export interface FanOutSteps<C> {
  /** The live-site check: false = skip just this profile. */
  approve(cfg: C, label: string): Promise<boolean>;
  /** Uploads through the normal path; resolves when that profile's transfers are done. */
  upload(cfg: C, label: string): Promise<ProfileRunCounts>;
  errorText(err: unknown): string;
}

const NONE: ProfileRunCounts = { ok: 0, skipped: 0, failed: [] };

/**
 * "Upload to All Profiles": runs the same upload against each profile one after another (so only one
 * profile's connections are open at a time), and collects one outcome per profile. A failure or a
 * "no" for one profile never stops the others.
 */
export class ProfileFanOut<C> {
  constructor(private readonly steps: FanOutSteps<C>) {}

  async run(targets: Array<FanOutTarget<C>>): Promise<ProfileOutcome[]> {
    const out: ProfileOutcome[] = [];
    for (const t of targets) out.push(await this.one(t));
    return out;
  }

  private async one(t: FanOutTarget<C>): Promise<ProfileOutcome> {
    const base = { profile: t.label, ...NONE, failed: [] as string[] };
    if (!t.cfg) return { ...base, status: 'error', note: t.error ?? 'its settings could not be read' };
    try {
      if (!(await this.steps.approve(t.cfg, t.label))) return { ...base, status: 'declined', note: 'skipped (LIVE, not confirmed)' };
      const counts = await this.steps.upload(t.cfg, t.label);
      return { ...base, ...counts, failed: [...counts.failed], status: 'done' };
    } catch (err) {
      return { ...base, status: 'error', note: this.steps.errorText(err) };
    }
  }

  /** One line per profile, e.g. "test: 12 uploaded, 1 failed". */
  /** The question before anything is uploaded: "Upload css/site.css to 3 servers: test, stage, live?" */
  static question(what: string, labels: string[]): string {
    const n = labels.length;
    return `Upload ${what} to ${n} server${n === 1 ? '' : 's'}: ${labels.join(', ')}?`;
  }

  static lines(outcomes: ProfileOutcome[]): string[] {
    return outcomes.map((o) => {
      if (o.status === 'declined') return `${o.profile}: ${o.note}`;
      if (o.status === 'error') return `${o.profile}: failed (${o.note})`;
      const parts = [`${o.ok} uploaded`];
      if (o.failed.length) parts.push(`${o.failed.length} failed`);
      if (o.skipped) parts.push(`${o.skipped} unchanged or skipped`);
      return `${o.profile}: ${parts.join(', ')}`;
    });
  }

  static anyFailed(outcomes: ProfileOutcome[]): boolean {
    return outcomes.some((o) => o.status === 'error' || o.failed.length > 0);
  }
}
