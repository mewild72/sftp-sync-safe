import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { OverwriteQuestion } from '../../../src/ui/OverwriteQuestion';
import { makeConfig } from '../../helpers/config';

const cfg = makeConfig({ localRoot: path.resolve('/work/site') });

describe('OverwriteQuestion', () => {
  it('compares with the working copy when nothing else is being uploaded', () => {
    const q = new OverwriteQuestion(cfg, 'css/a.css');
    expect(q.server).toEqual({ path: 'css/a.css', isAbsolute: false });
    expect(q.mine).toBe(path.join(cfg.localRoot, 'css', 'a.css'));
    expect(q.diffTitle).toBe('a.css: server ↔ local');
    expect(q.message).toBe('css/a.css changed on the server since you last downloaded it.');
    expect(q.canDiff).toBe(true);
  });

  it('compares with the content being saved (remote editor), not the working copy', () => {
    const editorText = path.resolve('/tmp/x/a.css');
    const q = new OverwriteQuestion(cfg, 'css/a.css', { localFile: editorText });
    expect(q.mine).toBe(editorText);
    expect(q.diffTitle).toBe('a.css: server ↔ yours');
  });

  it('says local when the file given is the working copy itself', () => {
    const q = new OverwriteQuestion(cfg, 'css/a.css', { localFile: path.join(cfg.localRoot, 'css', 'a.css') });
    expect(q.diffTitle).toBe('a.css: server ↔ local');
  });

  it('outside remotePath: fetches by absolute path and words it as opened', () => {
    const editorText = path.resolve('/tmp/y/settings.ini');
    const q = new OverwriteQuestion(cfg, '/etc/app/settings.ini', { localFile: editorText, remotePath: '/etc/app/settings.ini' });
    expect(q.server).toEqual({ path: '/etc/app/settings.ini', isAbsolute: true });
    expect(q.mine).toBe(editorText);
    expect(q.message).toBe('/etc/app/settings.ini changed on the server since you opened it.');
    expect(q.diffTitle).toBe('settings.ini: server ↔ yours');
    expect(new OverwriteQuestion(cfg, '/etc/x', { remotePath: '/etc/x' }).canDiff).toBe(false);
  });
});
