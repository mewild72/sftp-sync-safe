import type { Category, Plan, PlanAction, ResolvedConfig } from '../types';

export const CATEGORIES: Category[] = ['newOnServer', 'changedOnServer', 'changedInBoth', 'changedLocally', 'onlyLocal', 'same'];

export function emptyCounts(): Record<Category, number> {
  return { newOnServer: 0, changedOnServer: 0, changedInBoth: 0, changedLocally: 0, onlyLocal: 0, same: 0 };
}

function isDelete(a: PlanAction): boolean {
  return a.kind === 'deleteRemote' || a.kind === 'deleteLocal';
}

/**
 * Decides whether a plan must be previewed before it runs:
 * any ticked delete, any conflict, more checked actions than previewThreshold, or a bulk run on a live profile.
 */
export function finalizePlan(cfg: Pick<ResolvedConfig, 'previewThreshold' | 'live'>, plan: Omit<Plan, 'needsConfirm'>, bulk: boolean): Plan {
  const checked = plan.actions.filter((a) => a.checked);
  const needsConfirm =
    checked.some(isDelete) ||
    plan.actions.some((a) => a.category === 'changedInBoth') ||
    checked.length > cfg.previewThreshold ||
    (cfg.live && bulk && checked.length > 0);
  return { ...plan, needsConfirm };
}
