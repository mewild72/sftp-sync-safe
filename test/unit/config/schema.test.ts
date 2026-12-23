import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseJsonc } from '../../../src/config/jsonc';
import { defaultProfileOf, listProfiles, normalizeRemotePath, validateAndResolve } from '../../../src/config/schema';

const ws = path.resolve('/work/site');
const file = path.join(ws, '.vscode', 'sftp.json');

function run(text: string, opts: { profile?: string; configIndex?: number } = {}) {
  const raw = parseJsonc(text).value;
  return validateAndResolve(raw, { text, file, workspaceRoot: ws, configIndex: opts.configIndex ?? 0, profile: opts.profile });
}

describe('validateAndResolve defaults', () => {
  it('applies the documented defaults for sftp', () => {
    const { config, errors } = run('{"host": "h"}');
    expect(errors).toEqual([]);
    expect(config).toMatchObject({
      name: 'site', profile: undefined, localRoot: ws, configPath: file, configIndex: 0,
      protocol: 'sftp', host: 'h', port: 22, interactiveAuth: false, secure: false, connectTimeout: 10000,
      remotePath: '/', uploadOnSave: false, downloadOnOpen: false, ignore: ['.vscode', '.git', '.DS_Store'],
      uploadIgnore: [], downloadIgnore: [], watcher: undefined,
      syncOption: { delete: false, skipCreate: false, ignoreExisting: false, update: false },
      concurrency: 8, idleTimeout: 600, live: false,
      liveGuard: { uploadOnSave: 'allow', watcher: 'allow', bulk: 'ask' },
      checkBeforeOverwrite: true, atomicUpload: true, previewThreshold: 20, remoteHash: 'auto',
      deploy: { allowedBranches: ['master'], allowDelete: false, markerPath: undefined },
      remoteExplorer: { filesExclude: [], order: 0 }, unknownKeys: [],
    });
  });

  it('reads remoteExplorer (old plugin key), merges it per profile and checks its values', () => {
    const r = run('{"host": "h", "remoteExplorer": {"filesExclude": ["**/*.log", "cache/"], "order": 2},'
      + ' "profiles": {"p": {"remoteExplorer": {"order": -1}}}}', { profile: 'p' });
    expect(r.errors).toEqual([]);
    expect(r.config?.remoteExplorer).toEqual({ filesExclude: ['**/*.log', 'cache/'], order: -1 });
    expect(run('{"host": "h", "remoteExplorer": {"order": 1.5}}').config?.remoteExplorer).toEqual({ filesExclude: [], order: 1.5 });
    const bad = run('{\n "host": "h",\n "remoteExplorer": {"filesExclude": ".git", "order": "1"}\n}');
    expect(bad.errors.map((e) => [e.key, e.line, e.message])).toEqual([
      ['remoteExplorer.filesExclude', 3, 'must be a list of text values, e.g. ["node_modules"]'],
      ['remoteExplorer.order', 3, 'must be a number, e.g. 1'],
    ]);
    expect(run('{"host": "h", "remoteExplorer": {"foo": 1}}').config?.unknownKeys).toEqual(['remoteExplorer.foo']);
  });

  it('uses ftp defaults', () => {
    const { config } = run('{"host": "h", "protocol": "ftp"}');
    expect(config).toMatchObject({ port: 21, concurrency: 2 });
  });

  it('keeps an explicit empty ignore list', () => {
    expect(run('{"host": "h", "ignore": []}').config?.ignore).toEqual([]);
  });

  it('fills watcher defaults when watcher is given', () => {
    expect(run('{"host": "h", "watcher": {"files": "**/*.css"}}').config?.watcher)
      .toEqual({ files: '**/*.css', autoUpload: true, autoDelete: false });
  });

  it('maps context to an absolute localRoot and names the config after it', () => {
    const { config } = run('{"host": "h", "context": "public/www"}');
    expect(config?.localRoot).toBe(path.join(ws, 'public', 'www'));
    expect(config?.name).toBe('www');
  });

  it('rejects a context outside the workspace', () => {
    const { config, errors } = run('{\n "host": "h",\n "context": "../other"\n}');
    expect(config).toBeUndefined();
    expect(errors[0]).toMatchObject({ key: 'context', line: 3 });
  });

  it('normalises remotePath to POSIX', () => {
    expect(run('{"host": "h", "remotePath": "\\\\home\\\\u\\\\www\\\\"}').config?.remotePath).toBe('/home/u/www');
    expect(normalizeRemotePath('/a//b/../c/')).toBe('/a/c');
    expect(normalizeRemotePath('')).toBe('/');
    expect(normalizeRemotePath('/')).toBe('/');
  });

  it('resolves ignoreFile against the workspace root', () => {
    expect(run('{"host": "h", "ignoreFile": ".sftpignore"}').config?.ignoreFile).toBe(path.join(ws, '.sftpignore'));
  });

  it('passphrase false means none; true means ask', () => {
    expect(run('{"host": "h", "passphrase": false}').config?.passphrase).toBeUndefined();
    expect(run('{"host": "h", "passphrase": true}').config?.passphrase).toBe(true);
  });

  it('accepts hops as object or array', () => {
    expect(run('{"host": "h", "hop": {"host": "j", "port": 2222}}').config?.hop).toEqual({ host: 'j', port: 2222 });
    expect(run('{"host": "h", "hop": [{"host": "j"}, {"host": "k"}]}').config?.hop).toEqual([{ host: 'j' }, { host: 'k' }]);
    expect(run('{"host": "h", "hop": [{"port": 1}]}').errors[0]).toMatchObject({ key: 'hop[0]', message: 'host is required' });
  });
});

describe('profiles', () => {
  const text = `{
  "host": "h",
  "remotePath": "/test",
  "liveGuard": { "watcher": "ask" },
  "defaultProfile": "test",
  "profiles": {
    "test": { "uploadOnSave": true },
    "live": {
      "remotePath": "/live",
      "live": true,
      "liveGuard": { "bulk": "off" },
    },
  },
}`;

  it('merges the chosen profile over the root keys', () => {
    const { config, errors } = run(text, { profile: 'live' });
    expect(errors).toEqual([]);
    expect(config).toMatchObject({
      profile: 'live', remotePath: '/live', live: true, uploadOnSave: false,
      liveGuard: { uploadOnSave: 'allow', watcher: 'ask', bulk: 'off' },
    });
  });

  it('uses root keys only when no profile is chosen', () => {
    expect(run(text).config).toMatchObject({ profile: undefined, remotePath: '/test', live: false });
  });

  it('lists profiles and the default', () => {
    const raw = parseJsonc(text).value;
    expect(listProfiles(raw)).toEqual(['test', 'live']);
    expect(defaultProfileOf(raw)).toBe('test');
    expect(listProfiles({ host: 'h' })).toEqual([]);
    expect(defaultProfileOf(42)).toBeUndefined();
  });

  it('reports an unknown profile', () => {
    const r = run(text, { profile: 'staging' });
    expect(r.config).toBeUndefined();
    expect(r.errors[0].message).toMatch(/profile "staging" does not exist \(profiles: test, live\)/);
    expect(run(text.replace('"defaultProfile": "test"', '"defaultProfile": "tst"'), { profile: 'tst' }).errors[0])
      .toMatchObject({ key: 'defaultProfile', line: 5 });
  });

  it('reports type errors inside a profile with dotted key and line', () => {
    const bad = text.replace('"bulk": "off"', '"bulk": "never"');
    const r = run(bad, { profile: 'live' });
    expect(r.config).toBeUndefined();
    expect(r.errors).toEqual([{ file, line: 11, key: 'profiles.live.liveGuard.bulk', message: 'must be allow, ask or off' }]);
  });

  it('treats root-only keys in a profile as unknown', () => {
    const r = run('{"host": "h", "profiles": {"p": {"context": "x", "watcher": {}}}}', { profile: 'p' });
    expect(r.config?.unknownKeys).toEqual(['profiles.p.context', 'profiles.p.watcher']);
    expect(r.config?.localRoot).toBe(ws);
  });
});

describe('errors and unknown keys', () => {
  it('lists unknown keys without an error, and ignores legacy keys silently', () => {
    const r = run('{"host": "h", "foo": 1, "syncOption": {"bar": true}, "remoteTimeOffsetInHours": 2, "useTempFile": true, "openSsh": true, "filePerm": 644, "remoteExplorer": {}}');
    expect(r.errors).toEqual([]);
    expect(r.config?.unknownKeys).toEqual(['foo', 'syncOption.bar']);
  });

  it('gives one error per bad key with its line', () => {
    const text = '{\n "host": "h",\n "port": "22",\n "protocol": "scp",\n "ignore": "node_modules",\n "secure": "yes"\n}';
    const r = run(text);
    expect(r.config).toBeUndefined();
    expect(r.errors.map((e) => [e.key, e.line, e.message])).toEqual([
      ['port', 3, 'must be a whole number from 1 to 65535'],
      ['protocol', 4, 'must be sftp or ftp'],
      ['ignore', 5, 'must be a list of text values, e.g. ["node_modules"]'],
      ['secure', 6, 'must be false, true, control or implicit'],
    ]);
  });

  it('requires host', () => {
    const r = run('{\n "username": "u"\n}');
    expect(r.errors).toEqual([{ file, line: 1, key: '', message: 'host is required' }]);
  });

  it('rejects a non-object config', () => {
    expect(run('[1]').errors[0].message).toMatch(/must be an object/);
  });

  it('picks the object by configIndex in an array file and finds lines there', () => {
    const text = '[\n {"host": "a"},\n {\n  "host": "b",\n  "port": 0\n }\n]';
    expect(run(text, { configIndex: 0 }).config?.host).toBe('a');
    expect(run(text, { configIndex: 1 }).errors[0]).toMatchObject({ key: 'port', line: 5 });
  });
});
