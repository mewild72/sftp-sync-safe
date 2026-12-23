import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionManager, ManagedConnection, type ConnectionState, type Timers } from '../../../src/remote/ConnectionManager';
import { RemoteError, type RemoteFs, type ResolvedConfig } from '../../../src/types';
import { makeConfig } from '../../helpers/config';
import { MemoryLogger } from '../../helpers/fakes';
import { MemoryRemoteFs } from '../../helpers/MemoryRemoteFs';

/** Fake fs that can report a dropped connection. */
class DroppableFs extends MemoryRemoteFs {
  private listeners: Array<() => void> = [];
  onClose(l: () => void) { this.listeners.push(l); }
  drop() { for (const l of this.listeners) l(); }
}

type Step = 'ok' | RemoteError;

/** Factory that follows a script of results, then succeeds. */
class ScriptedFactory {
  calls: number[] = [];
  made: DroppableFs[] = [];
  constructor(public script: Step[] = []) {}
  fn = async (_cfg: ResolvedConfig): Promise<RemoteFs> => {
    this.calls.push(Date.now());
    const step = this.script.shift() ?? 'ok';
    if (step !== 'ok') throw step;
    const fs = new DroppableFs();
    this.made.push(fs);
    return fs;
  };
}

const timers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const refused = () => new RemoteError('CONNECT_FAILED', 'Could not connect to h:22: connection refused');

describe('ManagedConnection', () => {
  let logger: MemoryLogger;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    logger = new MemoryLogger();
  });
  afterEach(() => { vi.useRealTimers(); });

  function conn(factory: ScriptedFactory, over: Partial<ResolvedConfig> = {}) {
    const c = new ManagedConnection(makeConfig(over), factory.fn, logger, timers);
    const states: ConnectionState[] = [];
    c.onStateChange((s) => states.push(s));
    return { c, states };
  }

  it('connects lazily and reuses one connection', async () => {
    const f = new ScriptedFactory();
    const { c, states } = conn(f);
    expect(f.calls.length).toBe(0);
    expect(c.isConnected).toBe(false);
    expect(await c.run(async () => 1)).toBe(1);
    expect(await c.run(async () => 2)).toBe(2);
    expect(f.calls.length).toBe(1);
    expect(c.isConnected).toBe(true);
    expect(states).toEqual(['connecting', 'connected']);
    await c.dispose();
  });

  it('retries a failed connect with waits 2, 4, 8 s', async () => {
    const f = new ScriptedFactory([refused(), refused(), refused()]);
    const { c } = conn(f);
    const p = c.run(async () => 'done');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.calls).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(f.calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.calls).toEqual([0, 2000]);
    await vi.advanceTimersByTimeAsync(4000);
    expect(f.calls).toEqual([0, 2000, 6000]);
    await vi.advanceTimersByTimeAsync(8000);
    expect(f.calls).toEqual([0, 2000, 6000, 14000]);
    await expect(p).resolves.toBe('done');
    expect(logger.lines.some((l) => l.includes('Trying again in 2 s'))).toBe(true);
    await c.dispose();
  });

  it('gives up after 5 retries with a clear error', async () => {
    const f = new ScriptedFactory(Array.from({ length: 10 }, refused));
    const { c, states } = conn(f);
    const p = c.run(async () => 'never');
    const caught = p.catch((e) => e);
    await vi.advanceTimersByTimeAsync((2 + 4 + 8 + 16 + 32) * 1000);
    const err = await caught;
    expect(err).toBeInstanceOf(RemoteError);
    expect(err.code).toBe('CONNECT_FAILED');
    expect(err.message).toContain('gave up after 6 tries');
    expect(f.calls).toEqual([0, 2000, 6000, 14000, 30000, 62000]);
    expect(states.at(-1)).toBe('failed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries TIMEOUT like CONNECT_FAILED', async () => {
    const f = new ScriptedFactory([new RemoteError('TIMEOUT', 'no answer')]);
    const { c } = conn(f);
    const p = c.run(async () => 'ok');
    await vi.advanceTimersByTimeAsync(2000);
    await expect(p).resolves.toBe('ok');
    expect(f.calls.length).toBe(2);
    await c.dispose();
  });

  it('never retries AUTH_FAILED; the next run tries once more', async () => {
    const auth = new RemoteError('AUTH_FAILED', 'Login failed');
    const f = new ScriptedFactory([auth, new RemoteError('AUTH_FAILED', 'Login failed again')]);
    const { c, states } = conn(f);
    await expect(c.run(async () => 1)).rejects.toBe(auth);
    expect(f.calls.length).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(states).toEqual(['connecting', 'failed']);
    await expect(c.run(async () => 1)).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(f.calls.length).toBe(2);
    await expect(c.run(async () => 3)).resolves.toBe(3);
    expect(f.calls.length).toBe(3);
    await c.dispose();
  });

  it('shares one pending connect between parallel runs, and one failure', async () => {
    const auth = new RemoteError('AUTH_FAILED', 'Login failed');
    const f = new ScriptedFactory([auth]);
    const { c } = conn(f);
    const results = await Promise.allSettled([c.run(async () => 1), c.run(async () => 2), c.run(async () => 3)]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(f.calls.length).toBe(1);
  });

  it('SFTP: one RemoteFs, at most `concurrency` runs at once', async () => {
    const f = new ScriptedFactory();
    const { c } = conn(f, { protocol: 'sftp', concurrency: 2 });
    let active = 0;
    let peak = 0;
    const gates = Array.from({ length: 5 }, deferred);
    const runs = gates.map((g) => c.run(async () => {
      active++;
      peak = Math.max(peak, active);
      await g.promise;
      active--;
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(active).toBe(2);
    for (const g of gates) { g.resolve(); await vi.advanceTimersByTimeAsync(0); }
    await Promise.all(runs);
    expect(peak).toBe(2);
    expect(f.calls.length).toBe(1);
    await c.dispose();
  });

  it('FTP: pool of up to `concurrency` RemoteFs, one run each', async () => {
    const f = new ScriptedFactory();
    const { c } = conn(f, { protocol: 'ftp', concurrency: 3 });
    const busy = new Map<RemoteFs, number>();
    let overlap = false;
    let peak = 0;
    let active = 0;
    const gates = Array.from({ length: 6 }, deferred);
    const runs = gates.map((g) => c.run(async (fs) => {
      busy.set(fs, (busy.get(fs) ?? 0) + 1);
      if (busy.get(fs)! > 1) overlap = true;
      active++;
      peak = Math.max(peak, active);
      await g.promise;
      active--;
      busy.set(fs, busy.get(fs)! - 1);
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.calls.length).toBe(3);
    expect(c.openCount).toBe(3);
    for (const g of gates) { g.resolve(); await vi.advanceTimersByTimeAsync(0); }
    await Promise.all(runs);
    expect(overlap).toBe(false);
    expect(peak).toBe(3);
    expect(f.calls.length).toBe(3);
    await c.dispose();
  });

  it('FTP: when the server refuses more connections, works with the ones open', async () => {
    const f = new ScriptedFactory(['ok', new RemoteError('CONNECT_FAILED', 'Too many connections')]);
    const { c } = conn(f, { protocol: 'ftp', concurrency: 3 });
    const order: number[] = [];
    const gates = Array.from({ length: 3 }, deferred);
    const runs = gates.map((g, i) => c.run(async () => { order.push(i); await g.promise; }));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.calls.length).toBe(2);
    expect(c.openCount).toBe(1);
    for (const g of gates) { g.resolve(); await vi.advanceTimersByTimeAsync(0); }
    await Promise.all(runs);
    expect(order).toEqual([0, 1, 2]);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1); // only the idle timer
    await c.dispose();
  });

  it('closes after idleTimeout seconds unused and reconnects on the next run', async () => {
    const f = new ScriptedFactory();
    const { c, states } = conn(f, { idleTimeout: 10 });
    await c.run(async () => 1);
    await vi.advanceTimersByTimeAsync(9999);
    expect(f.made[0].closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.made[0].closed).toBe(true);
    expect(c.isConnected).toBe(false);
    expect(states.at(-1)).toBe('idle');
    await c.run(async () => 2);
    expect(f.calls.length).toBe(2);
    await c.dispose();
  });

  it('a run in progress keeps the connection open past idleTimeout', async () => {
    const f = new ScriptedFactory();
    const { c } = conn(f, { idleTimeout: 1 });
    const g = deferred();
    const p = c.run(async () => g.promise);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.made[0].closed).toBe(false);
    g.resolve();
    await p;
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.made[0].closed).toBe(true);
  });

  it('reconnects and repeats the call once when the connection drops during a run', async () => {
    const f = new ScriptedFactory();
    const { c } = conn(f);
    let tries = 0;
    const result = await c.run(async () => {
      tries++;
      if (tries === 1) throw new RemoteError('CONNECT_FAILED', 'Upload failed: connection lost on /a');
      return 'second time';
    });
    expect(result).toBe('second time');
    expect(f.calls.length).toBe(2);
    expect(f.made[0].closed).toBe(true);
    await c.dispose();
  });

  it('does not repeat the call twice', async () => {
    const f = new ScriptedFactory();
    const { c } = conn(f);
    let tries = 0;
    await expect(c.run(async () => {
      tries++;
      throw new RemoteError('CONNECT_FAILED', 'lost');
    })).rejects.toMatchObject({ code: 'CONNECT_FAILED' });
    expect(tries).toBe(2);
    await c.dispose();
  });

  it('does not retry ordinary errors such as NOT_FOUND', async () => {
    const f = new ScriptedFactory();
    const { c } = conn(f);
    let tries = 0;
    await expect(c.run(async () => { tries++; throw new RemoteError('NOT_FOUND', 'x'); })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(tries).toBe(1);
    await c.dispose();
  });

  it('notices a dropped connection and reconnects on the next run', async () => {
    const f = new ScriptedFactory();
    const { c, states } = conn(f);
    await c.run(async () => 1);
    f.made[0].drop();
    expect(c.isConnected).toBe(false);
    expect(states.at(-1)).toBe('idle');
    await c.run(async () => 2);
    expect(f.calls.length).toBe(2);
    await c.dispose();
  });

  it('dispose during a backoff wait cancels the connect', async () => {
    const f = new ScriptedFactory([refused(), refused()]);
    const { c, states } = conn(f);
    const p = c.run(async () => 1).catch((e) => e);
    await vi.advanceTimersByTimeAsync(0);
    await c.dispose();
    const err = await p;
    expect(err.code).toBe('CANCELLED');
    expect(vi.getTimerCount()).toBe(0);
    expect(states.at(-1)).toBe('closed');
    expect(f.calls.length).toBe(1);
  });
});

describe('ConnectionManager', () => {
  const logger = new MemoryLogger();

  it('gives one connection per profile key', () => {
    const f = new ScriptedFactory();
    const m = new ConnectionManager(f.fn, logger, timers);
    const a = m.get(makeConfig({ profile: 'dev' }));
    expect(m.get(makeConfig({ profile: 'dev' }))).toBe(a);
    expect(m.get(makeConfig({ profile: 'live' }))).not.toBe(a);
    expect(m.get(makeConfig({ profile: 'dev', configIndex: 1 }))).not.toBe(a);
    expect(ConnectionManager.keyOf(makeConfig({ profile: 'dev' }))).toBe('/tmp/local/.vscode/sftp.json#0#dev');
    expect(ConnectionManager.keyOf(makeConfig())).toBe('/tmp/local/.vscode/sftp.json#0#');
  });

  it('replaces the connection when the settings change', async () => {
    const f = new ScriptedFactory();
    const m = new ConnectionManager(f.fn, logger, timers);
    const a = m.get(makeConfig({ host: 'a' }));
    await a.run(async () => 1);
    const b = m.get(makeConfig({ host: 'b' }));
    expect(b).not.toBe(a);
    await vi.waitFor(() => expect(f.made[0].closed).toBe(true));
    await m.disposeAll();
  });

  it('disposeAll closes every connection', async () => {
    const f = new ScriptedFactory();
    const m = new ConnectionManager(f.fn, logger, timers);
    await m.get(makeConfig({ profile: 'a' })).run(async () => 1);
    await m.get(makeConfig({ profile: 'b' })).run(async () => 1);
    await m.disposeAll();
    expect(f.made.every((fs) => fs.closed)).toBe(true);
  });
});
