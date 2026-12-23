import { describe, expect, it } from 'vitest';
import { measureClockOffset } from '../../../src/core/clock';
import type { RemoteFs } from '../../../src/types';
import { FakeConnection, MemoryRemoteFs } from '../../helpers/MemoryRemoteFs';

const LOCAL = 1_700_000_000_000;

function conn(serverNow: number | undefined | 'throw' | 'missing') {
  const fs = new MemoryRemoteFs();
  if (serverNow === 'missing') (fs as Partial<RemoteFs>).serverNow = undefined;
  else
    fs.serverNow = async () => {
      if (serverNow === 'throw') throw new Error('no write access');
      return serverNow;
    };
  return new FakeConnection(fs);
}

describe('measureClockOffset', () => {
  it('returns server minus local in ms', async () => {
    expect(await measureClockOffset(conn(LOCAL + 3_600_123), '/tmp', () => LOCAL)).toBe(3_600_123);
    expect(await measureClockOffset(conn(LOCAL - 120_007), '/tmp', () => LOCAL)).toBe(-120_007);
  });
  it('centres whole-second server readings', async () => {
    expect(await measureClockOffset(conn(LOCAL + 5000), '/tmp', () => LOCAL)).toBe(5500);
  });
  it('treats offsets under one second as 0', async () => {
    expect(await measureClockOffset(conn(LOCAL + 400), '/tmp', () => LOCAL)).toBe(0);
    expect(await measureClockOffset(conn(LOCAL), '/tmp', () => LOCAL)).toBe(0);
  });
  it('uses the midpoint of the local time around the call', async () => {
    let t = LOCAL;
    const now = () => (t += 2000) - 2000; // before = LOCAL, after = LOCAL + 2000
    expect(await measureClockOffset(conn(LOCAL + 10_001), '/tmp', now)).toBe(9001);
  });
  it('gives 0 when the server cannot tell or fails', async () => {
    expect(await measureClockOffset(conn(undefined), '/tmp')).toBe(0);
    expect(await measureClockOffset(conn('throw'), '/tmp')).toBe(0);
    expect(await measureClockOffset(conn('missing'), '/tmp')).toBe(0);
  });
});
