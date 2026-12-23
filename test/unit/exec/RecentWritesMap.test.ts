import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { RecentWritesMap } from '../../../src/core/RecentWritesMap';

describe('RecentWritesMap', () => {
  it('remembers a path for the default 3000 ms', () => {
    let now = 1000;
    const m = new RecentWritesMap({ now: () => now });
    const p = path.resolve('/x/a.txt');
    expect(m.isRecent(p)).toBe(false);
    m.mark(p);
    now += 3000;
    expect(m.isRecent(p)).toBe(true);
    now += 1;
    expect(m.isRecent(p)).toBe(false);
  });

  it('honours a custom ttl per mark and per map', () => {
    let now = 0;
    const m = new RecentWritesMap({ now: () => now, ttlMs: 100 });
    m.mark('/x/a');
    m.mark('/x/b', 1000);
    now = 101;
    expect(m.isRecent('/x/a')).toBe(false);
    expect(m.isRecent('/x/b')).toBe(true);
  });

  it('is case-insensitive when asked (default on Windows)', () => {
    const m = new RecentWritesMap({ caseInsensitive: true });
    m.mark('/X/Site/Index.PHP');
    expect(m.isRecent('/x/site/index.php')).toBe(true);
    const s = new RecentWritesMap({ caseInsensitive: false });
    s.mark('/X/Site/Index.PHP');
    expect(s.isRecent('/x/site/index.php')).toBe(false);
    expect(new RecentWritesMap()['caseless' as keyof RecentWritesMap]).toBe(process.platform === 'win32');
  });

  it('normalises paths', () => {
    const m = new RecentWritesMap();
    m.mark(path.join('/x', 'y', '..', 'a.txt'));
    expect(m.isRecent(path.resolve('/x/a.txt'))).toBe(true);
  });
});
