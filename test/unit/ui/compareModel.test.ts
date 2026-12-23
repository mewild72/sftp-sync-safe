import { describe, expect, it } from 'vitest';
import type { Category, Plan, PlanAction } from '../../../src/types';
import { emptyCounts } from '../../../src/core/planUtils';
import {
  CompareResults,
  changesServer,
  deleteQuestion,
  fileActions,
  fileAllows,
  fileContextValue,
  groupActions,
  groupContextValue,
  normalizeScope,
  openKind,
  overwriteQuestion,
  overwritesChanges,
  scopeLabel,
  timeAgo,
  type CompareMeta,
  type ListedCategory,
} from '../../../src/ui/compareModel';

function plan(actions: PlanAction[], same = 0): Plan {
  return { title: 'Compare project', direction: 'download', actions, counts: { ...emptyCounts(), same }, needsConfirm: false };
}

const A = (rel: string, category: Category, kind: PlanAction['kind'] = 'download', reason?: string): PlanAction => ({
  kind, rel, category, checked: false, size: 10, reason,
});

const META: CompareMeta = {
  profileKey: '/w/.vscode/sftp.json#0#test',
  profileLabel: 'My site (test)',
  scope: { folders: [''], files: [] },
  at: 1_000_000,
};

const ALL: ListedCategory[] = ['newOnServer', 'changedOnServer', 'changedInBoth', 'changedLocally', 'onlyLocal'];

/** The regexes package.json uses for the row icons and the right-click menu. */
const inlineMatch = (ctx: string, a: string) => new RegExp(`[|]i:${a}[|]`).test(ctx);
const menuMatch = (ctx: string, a: string) => new RegExp(`[|][im]:${a}[|]`).test(ctx);

describe('actions per category', () => {
  it('offers only what makes sense on each row', () => {
    expect(fileActions('newOnServer')).toEqual({ inline: ['download', 'deleteRemote'], menu: [] });
    expect(fileActions('changedOnServer')).toEqual({ inline: ['diff', 'download'], menu: [] });
    expect(fileActions('changedInBoth')).toEqual({ inline: ['diff'], menu: ['download', 'upload'] });
    expect(fileActions('changedLocally')).toEqual({ inline: ['diff', 'upload'], menu: [] });
    expect(fileActions('onlyLocal')).toEqual({ inline: ['upload', 'deleteLocal'], menu: [] });
  });

  it('never offers an upload of a server-only change or a delete of a file on both sides', () => {
    expect(fileAllows('changedOnServer', 'upload')).toBe(false);
    expect(fileAllows('newOnServer', 'upload')).toBe(false);
    for (const c of ['changedOnServer', 'changedInBoth', 'changedLocally'] as ListedCategory[]) {
      expect(fileAllows(c, 'deleteRemote')).toBe(false);
      expect(fileAllows(c, 'deleteLocal')).toBe(false);
    }
  });

  it('group headers: whole-group actions only where sensible, none for conflicts', () => {
    expect(groupActions('newOnServer')).toEqual(['download', 'deleteRemote']);
    expect(groupActions('changedOnServer')).toEqual(['download']);
    expect(groupActions('changedInBoth')).toEqual([]);
    expect(groupActions('changedLocally')).toEqual(['upload']);
    expect(groupActions('onlyLocal')).toEqual(['upload', 'deleteLocal']);
  });

  it('context values match the package.json menu regexes', () => {
    const conflict = fileContextValue('changedInBoth');
    expect(conflict).toBe('sftpSafe.cmpFile|i:diff|m:download|m:upload|');
    expect(inlineMatch(conflict, 'diff')).toBe(true);
    expect(inlineMatch(conflict, 'download')).toBe(false);
    expect(menuMatch(conflict, 'download')).toBe(true);
    expect(menuMatch(conflict, 'deleteRemote')).toBe(false);
    for (const c of ALL) {
      for (const a of ['download', 'upload', 'diff', 'deleteRemote', 'deleteLocal'] as const) {
        expect(menuMatch(fileContextValue(c), a)).toBe(fileAllows(c, a));
        expect(inlineMatch(groupContextValue(c), a)).toBe(groupActions(c).includes(a));
      }
    }
    // 'deleteRemote' must not match a 'delete' prefix of something else, and vice versa.
    expect(inlineMatch(fileContextValue('onlyLocal'), 'deleteRemote')).toBe(false);
  });

  it('click opens a diff, or the one copy there is', () => {
    expect(openKind('newOnServer')).toBe('server');
    expect(openKind('onlyLocal')).toBe('local');
    expect(openKind('changedInBoth')).toBe('diff');
    expect(openKind('changedLocally')).toBe('diff');
  });

  it('knows which actions replace the other side\'s changes, and which change the server', () => {
    expect(overwritesChanges('download', 'changedInBoth')).toBe(true);
    expect(overwritesChanges('upload', 'changedInBoth')).toBe(true);
    expect(overwritesChanges('download', 'changedOnServer')).toBe(false);
    expect(overwritesChanges('upload', 'changedLocally')).toBe(false);
    expect(overwritesChanges('download', 'changedLocally')).toBe(true);
    expect(changesServer('upload')).toBe(true);
    expect(changesServer('deleteRemote')).toBe(true);
    expect(changesServer('download')).toBe(false);
    expect(changesServer('deleteLocal')).toBe(false);
  });
});

describe('texts', () => {
  it('time ago', () => {
    const t = 1_000_000_000;
    expect(timeAgo(t, t)).toBe('just now');
    expect(timeAgo(t, t + 30_000)).toBe('just now');
    expect(timeAgo(t, t + 60_000)).toBe('1 min ago');
    expect(timeAgo(t, t + 2 * 60_000)).toBe('2 min ago');
    expect(timeAgo(t, t + 60 * 60_000)).toBe('1 hour ago');
    expect(timeAgo(t, t + 5 * 3600_000)).toBe('5 hours ago');
    expect(timeAgo(t, t + 26 * 3600_000)).toBe('1 day ago');
    expect(timeAgo(t, t + 3 * 86400_000)).toBe('3 days ago');
    expect(timeAgo(t, t - 5000)).toBe('just now');
  });

  it('delete questions name the count and the side', () => {
    expect(deleteQuestion('deleteRemote', 3, 'My site (live)')).toBe("Delete 3 files on the server My site (live)? This can't be undone.");
    expect(deleteQuestion('deleteLocal', 1, 'x')).toBe('Delete 1 file on this computer? This can\'t be undone.');
  });

  it('overwrite questions list a few names', () => {
    expect(overwriteQuestion('download', ['a.php'])).toBe('Download 1 file over your local changes? (a.php)');
    expect(overwriteQuestion('upload', ['a', 'b', 'c', 'd', 'e'])).toBe('Upload 5 files over changes made on the server? (a, b, c and 2 more)');
  });

  it('scope labels', () => {
    expect(scopeLabel({ folders: [''], files: [] })).toBe('whole project');
    expect(scopeLabel({ folders: ['css/'], files: [] })).toBe('folder css/');
    expect(scopeLabel({ folders: [], files: ['index.php'] })).toBe('index.php');
    expect(scopeLabel({ folders: [], files: ['a', 'b', 'c'] })).toBe('3 files');
    expect(scopeLabel({ folders: ['a/', 'b/'], files: ['c'] })).toBe('2 folders and 1 file');
  });
});

describe('normalizeScope', () => {
  it('drops folders and files already inside a chosen folder, and duplicates', () => {
    expect(normalizeScope({ folders: ['css', 'css/img', 'js/'], files: ['css/a.css', 'index.php', 'index.php', 'jsx.txt'] })).toEqual({
      folders: ['js/', 'css/'],
      files: ['index.php', 'jsx.txt'],
    });
  });
  it('the whole project swallows everything', () => {
    expect(normalizeScope({ folders: ['sub', ''], files: ['a.txt'] })).toEqual({ folders: [''], files: [] });
  });
  it('accepts Windows separators', () => {
    expect(normalizeScope({ folders: ['a\\b'], files: ['c\\d.txt'] })).toEqual({ folders: ['a/b/'], files: ['c/d.txt'] });
  });
});

describe('CompareResults', () => {
  const p = plan(
    [
      A('new/b.txt', 'newOnServer'),
      A('new/a.txt', 'newOnServer'),
      A('srv.php', 'changedOnServer', 'download', 'changed on server'),
      A('both.php', 'changedInBoth'),
      A('mine.css', 'changedLocally'),
      A('local.txt', 'onlyLocal', 'deleteLocal', 'not on server'),
      A('emptydir/', 'newOnServer', 'mkdirLocal'),
      A('gone/', 'onlyLocal', 'deleteLocal'),
    ],
    12,
  );
  const r = CompareResults.fromPlans(META, [p]);

  it('groups in the fixed order with sorted files, leaves out folder-only rows, counts the same', () => {
    const groups = r.groups();
    expect(groups.map((g) => [g.label, g.entries.length])).toEqual([
      ['New on server', 2],
      ['Changed on server', 1],
      ['Changed in both', 1],
      ['Changed locally only', 1],
      ['Only local', 1],
    ]);
    expect(groups[0].entries.map((e) => e.rel)).toEqual(['new/a.txt', 'new/b.txt']);
    expect(r.entry('srv.php')?.reason).toBe('changed on server');
    expect(r.total).toBe(6);
    expect(r.sameText()).toBe('12 files the same');
  });

  it('skips empty groups', () => {
    const one = CompareResults.fromPlans(META, [plan([A('x', 'onlyLocal', 'deleteLocal')])]);
    expect(one.groups().map((g) => g.category)).toEqual(['onlyLocal']);
    expect(one.sameText()).toBe('');
  });

  it('merges several plans (folders + files) and adds up the same counts', () => {
    const merged = CompareResults.fromPlans(META, [plan([A('a/x', 'newOnServer')], 2), plan([A('b.txt', 'changedLocally')], 3)]);
    expect(merged.total).toBe(2);
    expect(merged.sameCount).toBe(5);
  });

  it('header text: profile and time ago', () => {
    expect(r.description(META.at + 2 * 60_000)).toBe('My site (test) · 2 min ago');
  });

  it('targets: rows allowed for the action, whole groups from headers, no duplicates', () => {
    expect(r.targets([{ kind: 'group', category: 'newOnServer' }, { kind: 'file', rel: 'new/a.txt' }], 'download').map((e) => e.rel)).toEqual([
      'new/a.txt',
      'new/b.txt',
    ]);
    // Upload isn't offered for server changes: ignored even when selected.
    expect(r.targets([{ kind: 'file', rel: 'srv.php' }, { kind: 'file', rel: 'mine.css' }], 'upload').map((e) => e.rel)).toEqual(['mine.css']);
    // Conflicts: no whole-group action, but one row can be downloaded from the menu.
    expect(r.targets([{ kind: 'group', category: 'changedInBoth' }], 'download')).toEqual([]);
    expect(r.targets([{ kind: 'file', rel: 'both.php' }], 'download').map((e) => e.rel)).toEqual(['both.php']);
    expect(r.targets([{ kind: 'same' }, { kind: 'file', rel: 'nope' }], 'download')).toEqual([]);
    expect(r.targets([{ kind: 'group', category: 'onlyLocal' }], 'deleteRemote')).toEqual([]);
  });

  it('after an action: files move to where a new compare puts them, or to the same count', () => {
    // Downloaded both new files: now the same. Uploaded mine.css but the server changed meanwhile: a conflict.
    const again = plan([A('mine.css', 'changedInBoth')], 2);
    const next = r.withRecompared(['new/a.txt', 'new/b.txt', 'mine.css'], again);
    expect(next.entry('new/a.txt')).toBeUndefined();
    expect(next.entry('mine.css')?.category).toBe('changedInBoth');
    expect(next.sameCount).toBe(14);
    expect(next.groups().map((g) => g.category)).toEqual(['changedOnServer', 'changedInBoth', 'onlyLocal']);
    // The original is unchanged.
    expect(r.total).toBe(6);
  });

  it('after a delete: files gone from both sides drop out without being counted as the same', () => {
    const next = r.withRecompared(['local.txt'], plan([], 0));
    expect(next.entry('local.txt')).toBeUndefined();
    expect(next.sameCount).toBe(12);
    expect(next.total).toBe(5);
  });
});
