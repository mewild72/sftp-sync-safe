import type { Connection } from '../types';

/**
 * Server clock minus local clock, in ms (serverNow - localNow). 0 when it can't be measured.
 * The server time comes from the mtime of a temp file it writes in probeDir. Most servers store whole
 * seconds, so a whole-second reading is moved to the middle of its second, and offsets under 1 s count as 0.
 */
export async function measureClockOffset(conn: Connection, probeDir: string, now: () => number = () => Date.now()): Promise<number> {
  try {
    const before = now();
    const server = await conn.run(async (fs) => (fs.serverNow ? fs.serverNow(probeDir) : undefined));
    const after = now();
    if (server === undefined || !Number.isFinite(server)) return 0;
    const serverMid = server % 1000 === 0 ? server + 500 : server;
    const offset = Math.round(serverMid - (before + after) / 2);
    return Math.abs(offset) < 1000 ? 0 : offset;
  } catch {
    return 0;
  }
}
