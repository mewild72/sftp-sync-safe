import { describe, expect, it } from 'vitest';
import { CATEGORIES, emptyCounts, finalizePlan } from '../../../src/core/planUtils';
import type { PlanAction } from '../../../src/types';

const act = (over: Partial<PlanAction> = {}): PlanAction => ({ kind: 'download', rel: 'a', category: 'newOnServer', checked: true, ...over });
const plan = (actions: PlanAction[]) => ({ title: 't', direction: 'download' as const, actions, counts: emptyCounts() });
const cfg = { previewThreshold: 2, live: false };

describe('planUtils', () => {
  it('emptyCounts has every category at 0', () => {
    const c = emptyCounts();
    expect(Object.keys(c).sort()).toEqual([...CATEGORIES].sort());
    expect(Object.values(c).every((v) => v === 0)).toBe(true);
  });
  it('small plain plans run straight away', () => {
    expect(finalizePlan(cfg, plan([act(), act({ rel: 'b' })]), true).needsConfirm).toBe(false);
    expect(finalizePlan(cfg, plan([]), true).needsConfirm).toBe(false);
  });
  it('a ticked delete needs confirm; an unticked one changes nothing', () => {
    expect(finalizePlan(cfg, plan([act({ kind: 'deleteLocal', checked: false })]), true).needsConfirm).toBe(false);
    expect(finalizePlan(cfg, plan([act({ kind: 'deleteRemote' })]), false).needsConfirm).toBe(true);
  });
  it('any conflict needs confirm', () => {
    expect(finalizePlan(cfg, plan([act({ category: 'changedInBoth', checked: false })]), true).needsConfirm).toBe(true);
  });
  it('more ticked actions than the threshold need confirm', () => {
    const three = [act({ rel: 'a' }), act({ rel: 'b' }), act({ rel: 'c' })];
    expect(finalizePlan(cfg, plan(three), true).needsConfirm).toBe(true);
    const unticked = three.map((a) => ({ ...a, checked: false }));
    expect(finalizePlan(cfg, plan(unticked), true).needsConfirm).toBe(false);
  });
  it('live bulk runs need confirm, live single runs do not', () => {
    const live = { previewThreshold: 20, live: true };
    expect(finalizePlan(live, plan([act()]), true).needsConfirm).toBe(true);
    expect(finalizePlan(live, plan([act()]), false).needsConfirm).toBe(false);
    expect(finalizePlan(live, plan([]), true).needsConfirm).toBe(false);
  });
});
