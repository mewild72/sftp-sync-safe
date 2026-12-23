import { describe, expect, it } from 'vitest';
import { planFromGitChanges } from '../../../src/git/gitPlan';
import type { GitChange, IgnoreMatcher } from '../../../src/types';
import { makeConfig } from '../../helpers/config';

const ignore: IgnoreMatcher = { ignores: (rel) => rel.startsWith('.vscode/') || rel === 'secret.txt' };
const cfg = makeConfig();

const changes: GitChange[] = [
  { status: 'A', path: 'site/new.php' },
  { status: 'M', path: 'site/css/a b.css' },
  { status: 'D', path: 'site/old.php' },
  { status: 'R', path: 'site/to.php', oldPath: 'site/from.php' },
  { status: 'M', path: 'README.md' }, // outside the prefix
  { status: 'M', path: 'site/secret.txt' }, // ignored
  { status: 'R', path: 'site/moved-in.php', oldPath: 'other/x.php' }, // old path outside prefix
];

describe('planFromGitChanges', () => {
  it('maps changes under the prefix; deletes listed unticked when deletes are off', () => {
    const plan = planFromGitChanges(cfg, changes, { title: 'Deploy', subtitle: 's', allowDelete: false, ignore, repoRelPrefix: 'site/' });
    expect(plan.title).toBe('Deploy');
    expect(plan.subtitle).toBe('s');
    expect(plan.direction).toBe('upload');
    expect(plan.needsConfirm).toBe(true);
    const view = plan.actions.map((a) => [a.kind, a.rel, a.checked, a.reason]);
    expect(view).toEqual([
      ['upload', 'new.php', true, 'added in git'],
      ['upload', 'css/a b.css', true, 'changed in git'],
      ['deleteRemote', 'old.php', false, 'deleted in git; deletes are off'],
      ['upload', 'to.php', true, 'renamed from from.php'],
      ['deleteRemote', 'from.php', false, 'renamed to to.php; deletes are off'],
      ['upload', 'moved-in.php', true, 'renamed from other/x.php'],
    ]);
    expect(plan.counts.changedLocally).toBe(4);
    expect(plan.counts.newOnServer).toBe(2);
  });

  it('ticks deletes when allowed', () => {
    const plan = planFromGitChanges(cfg, changes, { title: 'Deploy', allowDelete: true, ignore, repoRelPrefix: 'site' });
    const deletes = plan.actions.filter((a) => a.kind === 'deleteRemote');
    expect(deletes.map((a) => [a.rel, a.checked, a.reason])).toEqual([
      ['old.php', true, 'deleted in git'],
      ['from.php', true, 'renamed to to.php'],
    ]);
  });

  it('works with an empty prefix and always needs confirm, even for one small upload', () => {
    const plan = planFromGitChanges(cfg, [{ status: 'M', path: 'a.txt' }, { status: 'M', path: '.vscode/sftp.json' }], {
      title: 'Deploy',
      allowDelete: false,
      ignore,
      repoRelPrefix: '',
    });
    expect(plan.actions.map((a) => a.rel)).toEqual(['a.txt']);
    expect(plan.needsConfirm).toBe(true);
  });

  it('drops a delete when the same path is also uploaded', () => {
    const plan = planFromGitChanges(
      cfg,
      [
        { status: 'R', path: 'b.txt', oldPath: 'a.txt' },
        { status: 'A', path: 'a.txt' },
      ],
      { title: 'Deploy', allowDelete: true, ignore, repoRelPrefix: '' },
    );
    expect(plan.actions.map((a) => [a.kind, a.rel])).toEqual([
      ['upload', 'b.txt'],
      ['upload', 'a.txt'],
    ]);
  });
});
