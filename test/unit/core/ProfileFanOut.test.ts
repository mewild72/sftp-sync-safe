import { describe, expect, it } from 'vitest';
import { ProfileFanOut, type FanOutSteps, type ProfileRunCounts } from '../../../src/core/ProfileFanOut';

interface Cfg { name: string; live?: boolean }

function steps(over: Partial<FanOutSteps<Cfg>> = {}, log: string[] = []): FanOutSteps<Cfg> {
  return {
    approve: async (c) => { log.push(`approve:${c.name}`); return true; },
    upload: async (c): Promise<ProfileRunCounts> => { log.push(`upload:${c.name}`); return { ok: 2, skipped: 0, failed: [] }; },
    errorText: (e) => (e instanceof Error ? e.message : String(e)),
    ...over,
  };
}

describe('ProfileFanOut', () => {
  it('runs profiles one after another, never two at once', async () => {
    const log: string[] = [];
    let running = 0;
    let max = 0;
    const f = new ProfileFanOut<Cfg>(steps({
      upload: async (c) => {
        running++; max = Math.max(max, running);
        log.push(`start:${c.name}`);
        await new Promise((r) => setTimeout(r, 5));
        log.push(`end:${c.name}`);
        running--;
        return { ok: 1, skipped: 0, failed: [] };
      },
    }, log));
    const out = await f.run([{ label: 'test', cfg: { name: 'test' } }, { label: 'stage', cfg: { name: 'stage' } }]);
    expect(max).toBe(1);
    expect(log.filter((l) => !l.startsWith('approve'))).toEqual(['start:test', 'end:test', 'start:stage', 'end:stage']);
    expect(out.map((o) => o.status)).toEqual(['done', 'done']);
  });

  it('a "no" at the live check skips only that profile', async () => {
    const log: string[] = [];
    const f = new ProfileFanOut<Cfg>(steps({ approve: async (c) => !c.live }, log));
    const out = await f.run([
      { label: 'test', cfg: { name: 'test' } },
      { label: 'live', cfg: { name: 'live', live: true } },
      { label: 'stage', cfg: { name: 'stage' } },
    ]);
    expect(out.map((o) => o.status)).toEqual(['done', 'declined', 'done']);
    expect(log).toEqual(['upload:test', 'upload:stage']);
  });

  it('an error or a settings problem in one profile does not stop the others', async () => {
    const f = new ProfileFanOut<Cfg>(steps({
      upload: async (c) => {
        if (c.name === 'bad') throw new Error('Connection refused');
        return { ok: 3, skipped: 1, failed: ['a.php'] };
      },
    }));
    const out = await f.run([
      { label: 'broken', error: 'sftp.json line 4: profiles.broken.port: must be a number' },
      { label: 'bad', cfg: { name: 'bad' } },
      { label: 'good', cfg: { name: 'good' } },
    ]);
    expect(out).toEqual([
      { profile: 'broken', status: 'error', note: 'sftp.json line 4: profiles.broken.port: must be a number', ok: 0, skipped: 0, failed: [] },
      { profile: 'bad', status: 'error', note: 'Connection refused', ok: 0, skipped: 0, failed: [] },
      { profile: 'good', status: 'done', ok: 3, skipped: 1, failed: ['a.php'] },
    ]);
    expect(ProfileFanOut.anyFailed(out)).toBe(true);
  });

  it('writes one plain line per profile', () => {
    const lines = ProfileFanOut.lines([
      { profile: 'test', status: 'done', ok: 12, skipped: 0, failed: [] },
      { profile: 'stage', status: 'done', ok: 11, skipped: 2, failed: ['x'] },
      { profile: 'live', status: 'declined', note: 'skipped (LIVE, not confirmed)', ok: 0, skipped: 0, failed: [] },
      { profile: 'old', status: 'error', note: 'timed out', ok: 0, skipped: 0, failed: [] },
    ]);
    expect(lines).toEqual([
      'test: 12 uploaded',
      'stage: 11 uploaded, 1 failed, 2 unchanged or skipped',
      'live: skipped (LIVE, not confirmed)',
      'old: failed (timed out)',
    ]);
    expect(ProfileFanOut.anyFailed([{ profile: 'a', status: 'declined', ok: 0, skipped: 0, failed: [] }])).toBe(false);
  });
});

describe('ProfileFanOut.question', () => {
  it('names the item and every server', () => {
    expect(ProfileFanOut.question('css/site.css', ['My site (test)', 'My site (live)'])).toBe('Upload css/site.css to 2 servers: My site (test), My site (live)?');
    expect(ProfileFanOut.question('the project', ['Solo'])).toBe('Upload the project to 1 server: Solo?');
  });
});
