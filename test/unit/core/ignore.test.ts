import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { IgnoreRules } from '../../../src/core/ignore';
import { makeConfig } from '../../helpers/config';
import { MemoryLogger } from '../../helpers/fakes';
import { TempDirs } from './tmpdir';

const tmp = new TempDirs();
afterEach(() => tmp.cleanup());

describe('IgnoreRules', () => {
  it('always ignores the extension files and .git, whatever the settings', async () => {
    const { base, upload, download } = await IgnoreRules.create(makeConfig({ ignore: [] }));
    for (const m of [base, upload, download]) {
      expect(m.ignores('.vscode/sftp.json', false)).toBe(true);
      expect(m.ignores('.vscode/sftp-state.json', false)).toBe(true);
      expect(m.ignores('.vscode/sftp-history.jsonl', false)).toBe(true);
      expect(m.ignores('.git', true)).toBe(true);
      expect(m.ignores('.git/config', false)).toBe(true);
      expect(m.ignores('css/.index.php.sftp-tmp-ab12', false)).toBe(true);
      expect(m.ignores('.sftp-deploy.json', false)).toBe(true);
      expect(m.ignores('sub/.sftp-deploy.json', false)).toBe(true);
      expect(m.ignores('.sftp-clock-12ab', false)).toBe(true);
      expect(m.ignores('tmp/.sftp-clock-x', false)).toBe(true);
      expect(m.ignores('.vscode/settings.json', false)).toBe(false);
      expect(m.ignores('index.php', false)).toBe(false);
    }
  });

  it('applies cfg.ignore with gitignore rules, including files inside ignored folders', async () => {
    const { base } = await IgnoreRules.create(makeConfig({ ignore: ['node_modules', '*.log', '/build', 'cache/', '!keep.log'] }));
    expect(base.ignores('node_modules', true)).toBe(true);
    expect(base.ignores('node_modules/x/y.js', false)).toBe(true);
    expect(base.ignores('src/node_modules', true)).toBe(true);
    expect(base.ignores('logs/a.log', false)).toBe(true);
    expect(base.ignores('keep.log', false)).toBe(false);
    expect(base.ignores('build', true)).toBe(true);
    expect(base.ignores('src/build', true)).toBe(false);
    // "cache/" matches folders only
    expect(base.ignores('cache', true)).toBe(true);
    expect(base.ignores('cache', false)).toBe(false);
    expect(base.ignores('cache/a.txt', false)).toBe(true);
  });

  it('accepts Windows separators, leading ./ and trailing slashes in rel paths', async () => {
    const { base } = await IgnoreRules.create(makeConfig({ ignore: ['vendor\\lib'] }));
    expect(base.ignores('vendor/lib', true)).toBe(true);
    expect(base.ignores('vendor\\lib\\a.php', false)).toBe(true);
    expect(base.ignores('./vendor/lib/', true)).toBe(true);
    expect(base.ignores('', true)).toBe(false);
    expect(base.ignores('../outside', false)).toBe(false);
  });

  it('upload and download add their own lists on top of base', async () => {
    const m = await IgnoreRules.create(makeConfig({ ignore: ['tmp'], uploadIgnore: ['uploads'], downloadIgnore: ['*.sql'] }));
    expect(m.upload.ignores('uploads/a.jpg', false)).toBe(true);
    expect(m.download.ignores('uploads/a.jpg', false)).toBe(false);
    expect(m.base.ignores('uploads/a.jpg', false)).toBe(false);
    expect(m.download.ignores('dump.sql', false)).toBe(true);
    expect(m.upload.ignores('dump.sql', false)).toBe(false);
    for (const x of [m.base, m.upload, m.download]) expect(x.ignores('tmp/x', false)).toBe(true);
  });

  it('reads ignoreFile relative to localRoot, skipping comments and blank lines', async () => {
    const root = await tmp.make();
    await fs.writeFile(path.join(root, '.sftpignore'), '\uFEFF# comment\r\n\r\n*.bak\r\nsecret/\n');
    const { base } = await IgnoreRules.create(makeConfig({ localRoot: root, ignoreFile: '.sftpignore' }));
    expect(base.ignores('a.bak', false)).toBe(true);
    expect(base.ignores('secret', true)).toBe(true);
    expect(base.ignores('# comment', false)).toBe(false);
    expect(base.ignores('a.txt', false)).toBe(false);
  });

  it('reads an absolute ignoreFile path', async () => {
    const root = await tmp.make();
    const other = await tmp.make();
    const file = path.join(other, 'ign');
    await fs.writeFile(file, 'x.txt\n');
    const { base } = await IgnoreRules.create(makeConfig({ localRoot: root, ignoreFile: file }));
    expect(base.ignores('x.txt', false)).toBe(true);
  });

  it('warns and carries on when ignoreFile is missing', async () => {
    const root = await tmp.make();
    const log = new MemoryLogger();
    const { base } = await IgnoreRules.create(makeConfig({ localRoot: root, ignoreFile: 'missing.txt', ignore: ['a'] }), log);
    expect(base.ignores('a', false)).toBe(true);
    expect(log.lines.some((l) => l.startsWith('warn') && l.includes('missing.txt') && l.includes('not found'))).toBe(true);
    // No logger: still no crash.
    await expect(IgnoreRules.create(makeConfig({ localRoot: root, ignoreFile: 'missing.txt' }))).resolves.toBeDefined();
  });
});
