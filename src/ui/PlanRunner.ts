import * as vscode from 'vscode';
import type { JobSource, Plan, PlanAction, ResolvedConfig } from '../types';
import type { LiveGuard } from '../core/LiveGuard';
import type { QueueOptions, QueueSummary } from '../core/TransferQueue';
import type { PlanPreview } from './PlanPreview';
import { sameLine } from './planView';

const SHOW_LIST = 'Show list';

export interface PlanQueue {
  runPlan(plan: Plan, source: JobSource, opts?: QueueOptions): Promise<QueueSummary>;
}

/** Lets the runner say "the user already agreed to overwrite these" (see VscodeConflictResolver). */
export interface OverwriteApprover {
  approve(cfg: ResolvedConfig, rels: string[]): () => void;
}

export interface RunPlanOptions extends QueueOptions {
  source: JobSource;
  /** Always show the preview (git deploys). */
  alwaysPreview?: boolean;
  /** No "nothing to do" message and no results page: the caller reports (Upload to All Profiles). */
  quiet?: boolean;
  /** The caller already asked the live-site question for this profile: don't ask again. */
  liveApproved?: boolean;
}

export interface PlanRunOutcome {
  ran: PlanAction[];
  summary: QueueSummary;
}

/**
 * The shared "plan -> preview when risky -> live guard -> queue -> results" step used by
 * project commands, folder transfers and git deploys.
 */
export class PlanRunner {
  constructor(
    private readonly preview: PlanPreview,
    private readonly guard: LiveGuard,
    private readonly approver: OverwriteApprover,
  ) {}

  /** Undefined = cancelled or nothing to do. */
  async run(cfg: ResolvedConfig, plan: Plan, queue: PlanQueue, opts: RunPlanOptions): Promise<PlanRunOutcome | undefined> {
    if (plan.actions.length === 0) {
      if (opts.quiet) return undefined;
      const same = sameLine(plan.counts?.same ?? 0);
      void vscode.window.showInformationMessage(`${plan.title}: nothing to do${same ? ` (${same})` : ''}.`);
      return undefined;
    }
    const checked = plan.actions.filter((a) => a.checked).map((a) => ({ ...a }));
    let ticked: PlanAction[] | undefined;
    if (opts.alwaysPreview || plan.needsConfirm) {
      ticked = await this.preview.choose(plan);
    } else if (checked.length === 0) {
      if (opts.quiet) return undefined;
      // Only unticked items (e.g. files on one side only, offered for delete): say so, offer the list.
      const choice = await vscode.window.showInformationMessage(
        `${plan.title}: nothing to transfer. ${plan.actions.length} item(s) listed but not ticked.`,
        SHOW_LIST,
      );
      if (choice !== SHOW_LIST) return undefined;
      ticked = await this.preview.choose(plan);
    } else {
      ticked = checked;
    }
    const previewed = ticked !== checked;
    if (!ticked) return undefined;
    if (ticked.length === 0) {
      void vscode.window.showInformationMessage(`${plan.title}: nothing was ticked, so nothing ran.`);
      return undefined;
    }
    // The live guard is about changing the server; downloads don't.
    const changesServer = ticked.filter((a) => a.kind === 'upload' || a.kind === 'deleteRemote' || a.kind === 'mkdirRemote');
    if (changesServer.length && !opts.liveApproved && !(await this.guard.allow(cfg, 'bulk', `${plan.title}: ${changesServer.length} change(s) on the server`))) return undefined;

    const { source, alwaysPreview: _a, quiet, liveApproved: _l, ...queueOpts } = opts;
    // Uploads the preview listed as server changes were ticked knowingly: don't ask again per file.
    const knowing = previewed
      ? ticked.filter((a) => a.kind === 'upload' && (a.category === 'changedOnServer' || a.category === 'changedInBoth')).map((a) => a.rel)
      : [];
    const release = this.approver.approve(cfg, knowing);
    let summary: QueueSummary;
    try {
      summary = await queue.runPlan({ ...plan, actions: ticked }, source, queueOpts);
    } finally {
      release();
    }
    if (!quiet) this.preview.showResults(plan, { ran: ticked, ...summary });
    return { ran: ticked, summary };
  }
}
