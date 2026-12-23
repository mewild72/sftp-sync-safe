import { describe, expect, it } from 'vitest';
import type { HistoryEntry, LocalEntry, RemoteEntry } from '../../../src/types';
import { RemoteError } from '../../../src/types';
import { profileIdOf, remoteUriParts } from '../../../src/ui/remoteUri';
import { TtlCache } from '../../../src/ui/TtlCache';
import { describeEntry, groupByDay, mergeNewestFirst } from '../../../src/ui/historyGroups';
import { configErrorText, hashCandidates, isNotFound, prefixKeys, profileLabel, profileName, scopedMatcher, scopePrefix } from '../../../src/ui/scanScope';

describe('remote uri', () => {
  it('uses a stable short hash of the profile key as authority', () => {
    const key = 'C:\\site\\.vscode\\sftp.json#0#live';
    expect(profileIdOf(key)).toMatch(/^[0-9a-f]{16}$/);
    expect(profileIdOf(key)).toBe(profileIdOf(key));
    expect(profileIdOf(key)).not.toBe(profileIdOf('C:\\site\\.vscode\\sftp.json#0#dev'));
    const parts = remoteUriParts(key, 'srv//site/a b#c.php');
    expect(parts).toEqual({ scheme: 'sftp', authority: profileIdOf(key), path: '/srv/site/a b#c.php' });
    expect(parts.authority).not.toContain('site');
  });
});

describe('TtlCache', () => {
  it('expires after ttl and deletes by prefix', () => {
    let now = 0;
    const c = new TtlCache<number>(30000, () => now);
    c.set('p1\n/a', 1);
    c.set('p1\n/b', 2);
    c.set('p2\n/a', 3);
    now = 29999;
    expect(c.get('p1\n/a')).toBe(1);
    c.deletePrefix('p1\n');
    expect(c.get('p1\n/b')).toBeUndefined();
    expect(c.get('p2\n/a')).toBe(3);
    now = 30000;
    expect(c.get('p2\n/a')).toBeUndefined();
  });
});

describe('history grouping', () => {
  const e = (time: string, over: Partial<HistoryEntry> = {}): HistoryEntry => ({ time, profile: 'live', action: 'upload', rel: 'a.php', result: 'ok', ...over });
  it('groups newest-first entries by local day with Today/Yesterday', () => {
    const now = new Date(2026, 11, 23, 12, 0);
    const items = [e(new Date(2026, 11, 23, 9).toISOString()), e(new Date(2026, 11, 23, 8).toISOString()), e(new Date(2026, 11, 22, 23).toISOString()), e(new Date(2026, 11, 1, 10).toISOString())];
    const groups = groupByDay(items, (x) => x.time, now);
    expect(groups.map((g) => [g.label, g.items.length])).toEqual([['Today', 2], ['Yesterday', 1], ['2026-12-01', 1]]);
  });
  it('describes entries in plain words', () => {
    const d = describeEntry(e('2026-12-23T10:05:00Z', { result: 'failed', message: 'permission denied' }));
    expect(d.label).toBe('a.php');
    expect(d.description).toContain('uploaded');
    expect(d.description).toContain('FAILED');
    expect(d.tooltip).toContain('permission denied');
    expect(describeEntry(e('2026-12-23T10:05:00Z', { action: 'deploy', rel: '', commit: 'abcdef123' })).label).toBe('abcdef1');
  });
  it('merges lists newest first', () => {
    const m = mergeNewestFirst([[e('2026-12-23T10:00:00Z')], [e('2026-12-23T11:00:00Z'), e('2026-12-22T11:00:00Z')]], (x) => x.time);
    expect(m.map((x) => x.time)).toEqual(['2026-12-23T11:00:00Z', '2026-12-23T10:00:00Z', '2026-12-22T11:00:00Z']);
  });
});

describe('scan scope', () => {
  it('builds folder prefixes', () => {
    expect(scopePrefix('')).toBe('');
    expect(scopePrefix(undefined)).toBe('');
    expect(scopePrefix('css')).toBe('css/');
    expect(scopePrefix('css\\img/')).toBe('css/img/');
  });
  it('keeps ignore rules relative to the profile root', () => {
    const seen: string[] = [];
    const m = scopedMatcher({ ignores: (rel) => (seen.push(rel), rel.startsWith('css/skip')) }, 'css/');
    expect(m.ignores('skip.css', false)).toBe(true);
    expect(m.ignores('ok.css', false)).toBe(false);
    expect(seen).toEqual(['css/skip.css', 'css/ok.css']);
  });
  it('re-keys scans under the prefix', () => {
    const map = new Map([['a.css', { rel: 'a.css', type: 'file' as const, size: 1, mtime: 1 }]]);
    const out = prefixKeys(map, 'css/');
    expect([...out.keys()]).toEqual(['css/a.css']);
    expect(out.get('css/a.css')?.rel).toBe('css/a.css');
    expect(prefixKeys(map, '')).toBe(map);
  });
  it('picks only same-size files without a record for server hashing', () => {
    const local = new Map<string, LocalEntry>([
      ['a', { rel: 'a', type: 'file', size: 5, mtime: 1 }],
      ['b', { rel: 'b', type: 'file', size: 5, mtime: 1 }],
      ['c', { rel: 'c', type: 'file', size: 6, mtime: 1 }],
      ['d', { rel: 'd', type: 'dir', size: 0, mtime: 1 }],
      ['e', { rel: 'e', type: 'file', size: 5, mtime: 1 }],
    ]);
    const remote = new Map<string, RemoteEntry>([
      ['a', { name: 'a', type: 'file', size: 5, mtime: 2 }],
      ['b', { name: 'b', type: 'file', size: 5, mtime: 2 }],
      ['c', { name: 'c', type: 'file', size: 5, mtime: 2 }],
      ['d', { name: 'd', type: 'dir', size: 0, mtime: 2 }],
    ]);
    expect(hashCandidates(local, remote, (rel) => rel === 'b')).toEqual(['a']);
  });
  it('labels, errors', () => {
    expect(profileName({ name: 'site', profile: 'live' })).toBe('live');
    expect(profileName({ name: 'site' })).toBe('site');
    expect(profileLabel({ name: 'site', profile: 'live' })).toBe('site (live)');
    expect(isNotFound(new RemoteError('NOT_FOUND', 'x'))).toBe(true);
    expect(isNotFound(new Error('x'))).toBe(false);
    expect(configErrorText({ file: 'f', line: 12, key: 'profiles.live.host', message: 'must be text' })).toBe('sftp.json line 12: profiles.live.host: must be text');
    expect(configErrorText({ file: 'f', line: 1, key: '', message: 'Comma expected' })).toBe('sftp.json line 1: Comma expected');
  });
});
