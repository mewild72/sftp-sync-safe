import { randomBytes } from 'node:crypto';
import type { Category, Plan, PlanAction, ActionKind } from '../types';

/** run = tick boxes + Run/Cancel; readonly = Compare Project; results = what ran and what failed. */
export type PreviewMode = 'run' | 'readonly' | 'results';

/** Order of the groups in the preview. 'same' is never listed, only counted. */
export const GROUP_ORDER: Category[] = ['newOnServer', 'changedOnServer', 'changedInBoth', 'changedLocally', 'onlyLocal'];

export const GROUP_LABELS: Record<Category, string> = {
  newOnServer: 'New on server',
  changedOnServer: 'Changed on server',
  changedInBoth: 'Changed in both',
  changedLocally: 'Changed locally only',
  onlyLocal: 'Only local',
  same: 'The same',
};

const KIND_LABELS: Record<ActionKind, string> = {
  upload: 'upload',
  download: 'download',
  deleteRemote: 'Delete on server',
  deleteLocal: 'Delete local copy',
  mkdirRemote: 'create folder on server',
  mkdirLocal: 'create local folder',
};

export type RowStatus = 'ok' | 'failed' | 'notRun';

export interface RowVM {
  /** Index into plan.actions; the webview sends these back. */
  index: number;
  rel: string;
  kind: ActionKind;
  kindLabel: string;
  reason?: string;
  size?: number;
  sizeText: string;
  checked: boolean;
  danger: boolean;
  status?: RowStatus;
}

export interface GroupVM {
  category: Category;
  label: string;
  count: number;
  rows: RowVM[];
}

export interface PlanVM {
  title: string;
  subtitle?: string;
  groups: GroupVM[];
  sameCount: number;
  checkedCount: number;
  checkedSize: number;
  checkedSizeText: string;
  /** Results mode only. */
  summary?: string;
}

export interface RunResults {
  ran: PlanAction[];
  ok: number;
  skipped: number;
  failed: string[];
}

/** Human size: 0 B, 512 B, 1.5 KB, 3.2 MB. Self-contained: its source is reused inside the webview. */
export function formatSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = Math.max(0, Number(bytes) || 0);
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return i === 0 ? `${Math.round(n)} B` : `${n.toFixed(1)} ${units[i]}`;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

export function makeNonce(): string {
  return randomBytes(16).toString('base64').replace(/[^A-Za-z0-9]/g, '');
}

function isDanger(kind: ActionKind): boolean {
  return kind === 'deleteRemote' || kind === 'deleteLocal';
}

/** Groups a plan for display. Actions in category 'same' (rare) go with "Changed locally only". */
export function buildPlanViewModel(plan: Plan, results?: RunResults): PlanVM {
  // Results may hold copies of the actions; match by kind + rel.
  const ranKeys = new Set((results?.ran ?? []).map((a) => `${a.kind}:${a.rel}`));
  const byCat = new Map<Category, RowVM[]>();
  plan.actions.forEach((a, index) => {
    const cat = a.category === 'same' ? 'changedLocally' : a.category;
    const rows = byCat.get(cat) ?? [];
    let status: RowStatus | undefined;
    if (results) {
      if (!ranKeys.has(`${a.kind}:${a.rel}`)) status = 'notRun';
      else status = results.failed.includes(a.rel) ? 'failed' : 'ok';
    }
    rows.push({
      index,
      rel: a.rel,
      kind: a.kind,
      kindLabel: KIND_LABELS[a.kind] ?? a.kind,
      reason: a.reason,
      size: a.size,
      sizeText: a.size === undefined ? '' : formatSize(a.size),
      checked: a.checked,
      danger: isDanger(a.kind),
      status,
    });
    byCat.set(cat, rows);
  });
  const groups: GroupVM[] = [];
  for (const category of GROUP_ORDER) {
    const rows = byCat.get(category);
    if (rows?.length) groups.push({ category, label: GROUP_LABELS[category], count: rows.length, rows });
  }
  const checked = plan.actions.filter((a) => a.checked);
  const checkedSize = checked.reduce((s, a) => s + (a.size ?? 0), 0);
  const vm: PlanVM = {
    title: plan.title,
    subtitle: plan.subtitle,
    groups,
    sameCount: plan.counts?.same ?? 0,
    checkedCount: checked.length,
    checkedSize,
    checkedSizeText: formatSize(checkedSize),
  };
  if (results) {
    const parts = [`${results.ok} done`];
    if (results.skipped) parts.push(`${results.skipped} skipped`);
    parts.push(`${results.failed.length} failed`);
    vm.summary = parts.join(', ');
  }
  return vm;
}

/** "N files the same" line, or '' when none. */
export function sameLine(n: number): string {
  if (n <= 0) return '';
  return n === 1 ? '1 file the same' : `${n} files the same`;
}

const STATUS_TEXT: Record<RowStatus, string> = { ok: 'done', failed: 'FAILED', notRun: 'not run' };

function renderRow(r: RowVM, mode: PreviewMode): string {
  const box =
    mode === 'run'
      ? `<input type="checkbox" class="pick" data-index="${r.index}" data-size="${r.size ?? 0}"${r.checked ? ' checked' : ''} aria-label="${escapeHtml(r.rel)}">`
      : '';
  const status = r.status ? `<span class="status ${r.status}">${STATUS_TEXT[r.status]}</span>` : '';
  return `<li class="row${r.danger ? ' danger' : ''}"><label>${box}<span class="kind">${escapeHtml(r.kindLabel)}</span>` +
    `<span class="rel">${escapeHtml(r.rel)}</span></label>` +
    `<span class="reason">${escapeHtml(r.reason ?? '')}</span><span class="size">${escapeHtml(r.sizeText)}</span>${status}</li>`;
}

function renderGroup(g: GroupVM, mode: PreviewMode): string {
  const all = mode === 'run' ? `<input type="checkbox" class="all" data-group="${g.category}" aria-label="Tick all in ${escapeHtml(g.label)}">` : '';
  return `<section data-group="${g.category}"><h2><label>${all}${escapeHtml(g.label)} <span class="count">(${g.count})</span></label></h2>` +
    `<ul>${g.rows.map((r) => renderRow(r, mode)).join('')}</ul></section>`;
}

const STYLE = `
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 0 16px 80px; }
h1 { font-size: 1.4em; margin: 16px 0 4px; }
.subtitle { color: var(--vscode-descriptionForeground); margin: 0 0 12px; }
h2 { font-size: 1.05em; margin: 18px 0 6px; border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 4px; }
.count { color: var(--vscode-descriptionForeground); font-weight: normal; }
ul { list-style: none; margin: 0; padding: 0; }
.row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto auto; gap: 12px; padding: 2px 0; align-items: baseline; }
.row label { display: flex; gap: 6px; align-items: baseline; min-width: 0; }
.rel { font-family: var(--vscode-editor-font-family); overflow-wrap: anywhere; }
.kind { color: var(--vscode-descriptionForeground); min-width: 9em; }
.danger .kind { color: var(--vscode-errorForeground); font-weight: bold; }
.reason, .size { color: var(--vscode-descriptionForeground); white-space: nowrap; }
.status.failed { color: var(--vscode-errorForeground); font-weight: bold; }
.status.ok { color: var(--vscode-testing-iconPassed, var(--vscode-foreground)); }
.status.notRun { color: var(--vscode-descriptionForeground); }
.same, .summary { margin-top: 16px; color: var(--vscode-descriptionForeground); }
.empty { margin-top: 16px; }
footer { position: fixed; left: 0; right: 0; bottom: 0; padding: 10px 16px; background: var(--vscode-editorWidget-background); border-top: 1px solid var(--vscode-panel-border); display: flex; gap: 10px; align-items: center; }
footer .total { flex: 1; }
button { font-family: inherit; font-size: inherit; padding: 4px 14px; border: 1px solid var(--vscode-button-border, transparent); color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; }
button:hover { background: var(--vscode-button-hoverBackground); }
button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
`;

function script(mode: PreviewMode): string {
  return `
(function () {
  const vscode = acquireVsCodeApi();
  const fmt = (${formatSize.toString()});
  const total = document.getElementById('total');
  const picks = () => Array.from(document.querySelectorAll('input.pick'));
  function update() {
    let n = 0, s = 0;
    for (const c of picks()) if (c.checked) { n++; s += Number(c.dataset.size || 0); }
    if (total) total.textContent = n + ' ticked, ' + fmt(s);
    for (const a of document.querySelectorAll('input.all')) {
      const boxes = Array.from(document.querySelectorAll('section[data-group="' + a.dataset.group + '"] input.pick'));
      a.checked = boxes.length > 0 && boxes.every((b) => b.checked);
      a.indeterminate = !a.checked && boxes.some((b) => b.checked);
    }
  }
  document.addEventListener('change', (e) => {
    const t = e.target;
    if (t && t.classList && t.classList.contains('all')) {
      for (const b of document.querySelectorAll('section[data-group="' + t.dataset.group + '"] input.pick')) b.checked = t.checked;
    }
    update();
  });
  const run = document.getElementById('run');
  if (run) run.addEventListener('click', () => {
    vscode.postMessage({ type: 'run', indexes: picks().filter((c) => c.checked).map((c) => Number(c.dataset.index)) });
  });
  const cancel = document.getElementById('cancel');
  if (cancel) cancel.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
  ${mode === 'run' ? 'update();' : ''}
})();`;
}

/** Full webview HTML: strict CSP with a nonce, theme colours only, no external resources. */
export function renderPlanHtml(vm: PlanVM, mode: PreviewMode, opts: { nonce: string; cspSource: string }): string {
  const csp = `default-src 'none'; style-src ${opts.cspSource} 'nonce-${opts.nonce}'; script-src 'nonce-${opts.nonce}';`;
  const body = vm.groups.length
    ? vm.groups.map((g) => renderGroup(g, mode)).join('')
    : `<p class="empty">Nothing to do.</p>`;
  const same = sameLine(vm.sameCount);
  const footer =
    mode === 'run'
      ? `<footer><span class="total" id="total">${vm.checkedCount} ticked, ${escapeHtml(vm.checkedSizeText)}</span>` +
        `<button id="run">Run</button><button id="cancel" class="secondary">Cancel</button></footer>`
      : `<footer><span class="total">${escapeHtml(vm.summary ?? '')}</span><button id="cancel" class="secondary">Close</button></footer>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(vm.title)}</title>
<style nonce="${opts.nonce}">${STYLE}</style></head>
<body>
<h1>${escapeHtml(vm.title)}</h1>
${vm.subtitle ? `<p class="subtitle">${escapeHtml(vm.subtitle)}</p>` : ''}
${vm.summary ? `<p class="summary">${escapeHtml(vm.summary)}</p>` : ''}
${body}
${same ? `<p class="same">${escapeHtml(same)}</p>` : ''}
${footer}
<script nonce="${opts.nonce}">${script(mode)}</script>
</body></html>`;
}

/** Picks the actions whose indexes the webview sent back, ticked. Bad indexes are ignored. */
export function pickActions(plan: Plan, indexes: unknown): PlanAction[] {
  if (!Array.isArray(indexes)) return [];
  const seen = new Set<number>();
  const out: PlanAction[] = [];
  for (const i of indexes) {
    if (typeof i !== 'number' || !Number.isInteger(i) || seen.has(i) || i < 0 || i >= plan.actions.length) continue;
    seen.add(i);
    out.push({ ...plan.actions[i], checked: true });
  }
  return out;
}
