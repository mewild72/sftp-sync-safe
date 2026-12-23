import { describe, expect, it } from 'vitest';
import type { Plan, PlanAction } from '../../../src/types';
import { emptyCounts } from '../../../src/core/planUtils';
import { buildPlanViewModel, escapeHtml, formatSize, pickActions, renderPlanHtml, sameLine } from '../../../src/ui/planView';

function plan(actions: PlanAction[], same = 0): Plan {
  return { title: 'Download project', direction: 'download', actions, counts: { ...emptyCounts(), same }, needsConfirm: false };
}

const A = (rel: string, category: PlanAction['category'], checked = true, kind: PlanAction['kind'] = 'download', size = 100): PlanAction => ({
  kind, rel, category, checked, size,
});

describe('formatSize', () => {
  it('formats bytes, KB, MB', () => {
    expect(formatSize(0)).toBe('0 B');
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(3 * 1024 * 1024)).toBe('3.0 MB');
    expect(formatSize(-5)).toBe('0 B');
  });
  it('works when its source is evaluated alone (as inside the webview)', () => {
    const fmt = new Function(`return (${formatSize.toString()})`)() as (n: number) => string;
    expect(fmt(2048)).toBe('2.0 KB');
  });
});

describe('buildPlanViewModel', () => {
  it('groups in the fixed order with counts and skips empty groups', () => {
    const vm = buildPlanViewModel(plan([
      A('local.txt', 'onlyLocal', false, 'deleteLocal'),
      A('b.php', 'changedOnServer'),
      A('a.php', 'newOnServer'),
      A('c.php', 'changedInBoth', false),
    ], 7));
    expect(vm.groups.map((g) => g.label)).toEqual(['New on server', 'Changed on server', 'Changed in both', 'Only local']);
    expect(vm.groups.map((g) => g.count)).toEqual([1, 1, 1, 1]);
    expect(vm.sameCount).toBe(7);
    expect(vm.checkedCount).toBe(2);
    expect(vm.checkedSize).toBe(200);
    const del = vm.groups[3].rows[0];
    expect(del.danger).toBe(true);
    expect(del.kindLabel).toMatch(/^Delete/);
    expect(del.checked).toBe(false);
  });

  it('marks results: done, failed, not run', () => {
    const p = plan([A('a', 'newOnServer'), A('b', 'newOnServer'), A('c', 'newOnServer', false)]);
    const vm = buildPlanViewModel(p, { ran: [{ ...p.actions[0] }, { ...p.actions[1] }], ok: 1, skipped: 0, failed: ['b'] });
    expect(vm.groups[0].rows.map((r) => r.status)).toEqual(['ok', 'failed', 'notRun']);
    expect(vm.summary).toBe('1 done, 1 failed');
  });
});

describe('renderPlanHtml', () => {
  const p = plan([A('<x>.php', 'newOnServer'), A('y.php', 'changedInBoth', false)], 3);
  it('has a strict CSP with the nonce and escapes names', () => {
    const html = renderPlanHtml(buildPlanViewModel(p), 'run', { nonce: 'N1', cspSource: 'vscode-resource:' });
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("script-src 'nonce-N1'");
    expect(html).toContain('<script nonce="N1">');
    expect(html).toContain('&lt;x&gt;.php');
    expect(html).not.toContain('<x>.php');
    expect(html).toContain('3 files the same');
    expect(html).toContain('id="run"');
    expect(html).not.toMatch(/https?:\/\//);
    expect((html.match(/class="pick"/g) ?? []).length).toBe(2);
    expect(html).toMatch(/data-index="1"[^>]*aria-label="y.php"/);
    expect(html).not.toMatch(/data-index="1"[^>]* checked/);
  });
  it('read-only mode has no tick boxes and no Run button', () => {
    const html = renderPlanHtml(buildPlanViewModel(p), 'readonly', { nonce: 'N', cspSource: 'x' });
    expect(html).not.toContain('class="pick"');
    expect(html).not.toContain('id="run"');
    expect(html).toContain('Close');
  });
});

describe('pickActions', () => {
  it('returns ticked copies for valid indexes only', () => {
    const p = plan([A('a', 'newOnServer', false), A('b', 'newOnServer')]);
    const got = pickActions(p, [0, 0, 5, -1, 'x', 1.5]);
    expect(got.map((a) => a.rel)).toEqual(['a']);
    expect(got[0].checked).toBe(true);
    expect(p.actions[0].checked).toBe(false);
    expect(pickActions(p, 'nope')).toEqual([]);
  });
});

describe('small helpers', () => {
  it('sameLine and escapeHtml', () => {
    expect(sameLine(0)).toBe('');
    expect(sameLine(1)).toBe('1 file the same');
    expect(escapeHtml(`a&b"'<>`)).toBe('a&amp;b&quot;&#39;&lt;&gt;');
  });
});
