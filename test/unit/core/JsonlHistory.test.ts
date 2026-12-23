import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { JsonlHistory } from '../../../src/core/JsonlHistory';
import type { HistoryEntry } from '../../../src/types';
import { TempDirs } from './tmpdir';

const tmp = new TempDirs();
afterEach(() => tmp.cleanup());

const DAY = 86400000;
const NOW = Date.parse('2026-06-01T12:00:00Z');
const entry = (daysAgo: number, over: Partial<HistoryEntry> = {}): HistoryEntry => ({
  time: new Date(NOW - daysAgo * DAY).toISOString(),
  profile: 'p',
  action: 'upload',
  rel: 'a.txt',
  result: 'ok',
  ...over,
});

describe('JsonlHistory', () => {
  it('appends one JSON line per entry, creating the folder', async () => {
    const file = path.join(await tmp.make(), '.vscode', 'sftp-history.jsonl');
    const h = new JsonlHistory(file, 90, () => NOW);
    await h.append(entry(1));
    await h.append(entry(0, { rel: 'b.txt' }));
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1]).rel).toBe('b.txt');
  });

  it('reads newest first and filters by profile, rel and since', async () => {
    const file = path.join(await tmp.make(), 'h.jsonl');
    const h = new JsonlHistory(file, 90, () => NOW);
    await h.append(entry(3, { rel: 'old.txt' }));
    await h.append(entry(1, { profile: 'live' }));
    await h.append(entry(2, { rel: 'mid.txt' }));
    await h.append(entry(0));
    const all = await h.read();
    expect(all.map((e) => e.time)).toEqual([0, 1, 2, 3].map((d) => entry(d).time));
    expect((await h.read({ profile: 'live' })).map((e) => e.profile)).toEqual(['live']);
    expect((await h.read({ rel: 'a.txt' })).length).toBe(2);
    expect((await h.read({ since: new Date(NOW - 1.5 * DAY) })).length).toBe(2);
  });

  it('keeps file order reversed for entries with the same time', async () => {
    const h = new JsonlHistory(path.join(await tmp.make(), 'h.jsonl'), 90, () => NOW);
    await h.append(entry(0, { rel: 'first' }));
    await h.append(entry(0, { rel: 'second' }));
    expect((await h.read()).map((e) => e.rel)).toEqual(['second', 'first']);
  });

  it('prunes entries older than the retention when opened', async () => {
    const file = path.join(await tmp.make(), 'h.jsonl');
    await fs.writeFile(file, [entry(100), entry(91), entry(89), entry(1)].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const h = new JsonlHistory(file, 90, () => NOW);
    expect((await h.read()).length).toBe(2);
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    const h7 = new JsonlHistory(file, 7, () => NOW);
    expect((await h7.read()).length).toBe(1);
  });

  it('does not rewrite the file when nothing is old', async () => {
    const dir = await tmp.make();
    const file = path.join(dir, 'h.jsonl');
    await fs.writeFile(file, JSON.stringify(entry(1)) + '\n');
    const before = (await fs.stat(file)).mtimeMs;
    const h = new JsonlHistory(file, 90, () => NOW);
    await h.read();
    expect((await fs.stat(file)).mtimeMs).toBe(before);
    expect(await fs.readdir(dir)).toEqual(['h.jsonl']);
  });

  it('skips broken lines and works with a missing file', async () => {
    const file = path.join(await tmp.make(), 'h.jsonl');
    const h0 = new JsonlHistory(file, 90, () => NOW);
    expect(await h0.read()).toEqual([]);
    await fs.writeFile(file, JSON.stringify(entry(1)) + '\nnot json\n{"time":"bad"}\r\n{"rel":"cut');
    const h = new JsonlHistory(file, 90, () => NOW);
    expect((await h.read()).length).toBe(1);
    await h.append(entry(0, { rel: 'after' }));
    expect((await h.read())[0].rel).toBe('after');
  });

  it('appends issued together all land', async () => {
    const h = new JsonlHistory(path.join(await tmp.make(), 'h.jsonl'), 90, () => NOW);
    await Promise.all(Array.from({ length: 20 }, (_, i) => h.append(entry(0, { rel: `f${i}` }))));
    expect((await h.read()).length).toBe(20);
  });
});
