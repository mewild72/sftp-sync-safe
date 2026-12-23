import { describe, expect, it } from 'vitest';
import { RuntimeRegistry } from '../../../src/ui/RuntimeRegistry';
import type { LocalStores } from '../../../src/ui/LocalStores';
import { FakeConnection, MemoryRemoteFs } from '../../helpers/MemoryRemoteFs';
import { FixedConflicts, MemoryHistory, MemoryLogger, MemoryState } from '../../helpers/fakes';
import { makeConfig } from '../../helpers/config';
import { RecentWritesMap } from '../../../src/core/RecentWritesMap';

function registry(): RuntimeRegistry {
  const stores = { stateFor: async () => new MemoryState(), historyFor: () => new MemoryHistory() } as unknown as LocalStores;
  return new RuntimeRegistry({
    connections: { get: () => new FakeConnection(new MemoryRemoteFs()), disposeAll: async () => undefined },
    stores,
    recent: new RecentWritesMap(),
    conflicts: new FixedConflicts('overwrite'),
    logger: new MemoryLogger(),
    configs: () => [],
  });
}

describe('RuntimeRegistry pause / resume (all profiles)', () => {
  it('pauses every queue, and queues made while paused start paused', async () => {
    const reg = registry();
    const a = await reg.get(makeConfig({ profile: 'test' }));
    reg.pauseAll();
    expect(reg.isPaused).toBe(true);
    expect(a.queue.isPaused).toBe(true);
    const b = await reg.get(makeConfig({ profile: 'live' }));
    expect(b.queue.isPaused).toBe(true);
    const deploy = b.makeQueue(async () => undefined);
    expect(deploy.isPaused).toBe(true);
    reg.resumeAll();
    expect([reg.isPaused, a.queue.isPaused, b.queue.isPaused, deploy.isPaused]).toEqual([false, false, false, false]);
  });

  it('progress listeners get the queue, and see the paused flag', async () => {
    const reg = registry();
    const rt = await reg.get(makeConfig());
    const seen: Array<{ paused?: true; same: boolean }> = [];
    reg.onProgress((_rt, p, _id, queue) => seen.push({ paused: p.paused, same: queue === rt.queue }));
    reg.pauseAll();
    expect(seen[seen.length - 1]).toEqual({ paused: true, same: true });
  });

  it('counts waiting files across queues', async () => {
    const reg = registry();
    const rt = await reg.get(makeConfig());
    reg.pauseAll();
    const p = rt.queue.add([{ kind: 'upload', rel: 'a', source: 'command' }, { kind: 'upload', rel: 'b', source: 'command' }]);
    expect(reg.waitingCount).toBe(2);
    rt.queue.cancel();
    expect(await p).toEqual({ ok: 0, skipped: 2, failed: [] });
    expect(reg.waitingCount).toBe(0);
  });
});
