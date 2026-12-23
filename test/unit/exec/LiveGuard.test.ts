import { describe, expect, it } from 'vitest';
import { LiveGuard, liveGuardMode } from '../../../src/core/LiveGuard';
import { makeConfig } from '../../helpers/config';
import { ScriptedPrompter } from '../../helpers/fakes';
import type { Prompter } from '../../../src/types';

const live = makeConfig({ live: true, liveGuard: { uploadOnSave: 'allow', watcher: 'off', bulk: 'ask' } });

describe('liveGuardMode', () => {
  it('allows everything on a profile that is not live', () => {
    const cfg = makeConfig({ live: false, liveGuard: { uploadOnSave: 'off', watcher: 'off', bulk: 'off' } });
    expect(liveGuardMode(cfg, 'bulk')).toBe('allow');
    expect(liveGuardMode(cfg, 'watcher')).toBe('allow');
  });
  it('uses the per-trigger mode on a live profile', () => {
    expect(liveGuardMode(live, 'uploadOnSave')).toBe('allow');
    expect(liveGuardMode(live, 'watcher')).toBe('off');
    expect(liveGuardMode(live, 'bulk')).toBe('ask');
  });
});

describe('LiveGuard', () => {
  it('allow -> true without asking, off -> false without asking', async () => {
    const p = new ScriptedPrompter();
    const g = new LiveGuard(p);
    expect(await g.allow(live, 'uploadOnSave', 'a.php')).toBe(true);
    expect(await g.allow(live, 'watcher', 'a.php')).toBe(false);
    expect(p.asked).toEqual([]);
  });

  it('ask -> modal with "Upload to LIVE" / "Cancel"', async () => {
    const calls: Array<{ msg: string; options: string[]; modal?: boolean }> = [];
    const answers = ['Upload to LIVE', 'Cancel', undefined];
    const p: Prompter = {
      askSecret: async () => undefined,
      choose: async (msg, options, modal) => { calls.push({ msg, options, modal }); return answers.shift(); },
    };
    const g = new LiveGuard(p);
    const cfg = { ...live, profile: 'production' };
    expect(await g.allow(cfg, 'bulk', '12 files')).toBe(true);
    expect(await g.allow(cfg, 'bulk', '12 files')).toBe(false);
    expect(await g.allow(cfg, 'bulk', '12 files')).toBe(false);
    expect(calls[0].options).toEqual(['Cancel', 'Upload to LIVE']);
    expect(calls[0].modal).toBe(true);
    expect(calls[0].msg).toContain('production');
    expect(calls[0].msg).toContain('LIVE');
    expect(calls[0].msg).toContain('12 files');
  });
});

describe('LiveGuard delete wording', () => {
  it('asks about deleting on the LIVE server, with a Delete from LIVE button', async () => {
    const p = new ScriptedPrompter([], ['Delete from LIVE']);
    const ok = await new LiveGuard(p).allow(makeConfig({ name: 'My site', profile: 'live', live: true }), 'bulk', '3 files', 'delete');
    expect(ok).toBe(true);
    expect(p.asked[0]).toBe('choose:Delete 3 files on the LIVE server "My site (live)" now?:Cancel|Delete from LIVE');
  });
});
