import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { OutsideRootSaves } from '../../../src/core/OutsideRootSaves';
import type { ResolvedConfig } from '../../../src/types';
import { FakeConnection, MemoryRemoteFs } from '../../helpers/MemoryRemoteFs';
import { makeConfig } from '../../helpers/config';
import { FixedConflicts, MemoryLogger } from '../../helpers/fakes';

const FILE = '/etc/app/settings.ini';
let dir: string;
let remote: MemoryRemoteFs;
let conflicts: FixedConflicts;
let edited: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-outside-'));
  edited = path.join(dir, 'settings.ini');
  await fs.writeFile(edited, 'editor text');
  remote = new MemoryRemoteFs();
  remote.put(FILE, 'original', 1000);
  conflicts = new FixedConflicts('skip');
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function make(over: Partial<ResolvedConfig> = {}) {
  return new OutsideRootSaves({ cfg: makeConfig(over), conn: new FakeConnection(remote), conflicts, logger: new MemoryLogger() });
}

describe('OutsideRootSaves', () => {
  it('saves without asking when the server copy is as it was when opened', async () => {
    const saves = make();
    await saves.recordRead(FILE);
    expect(await saves.save(edited, FILE)).toBe('ok');
    expect(remote.get(FILE)).toBe('editor text');
    expect(conflicts.asked).toEqual([]);
  });

  it('asks when the server copy changed since it was opened; skip keeps the server copy', async () => {
    const saves = make();
    await saves.recordRead(FILE);
    remote.put(FILE, 'changed by someone', 2000);
    expect(await saves.save(edited, FILE)).toBe('skipped');
    expect(remote.get(FILE)).toBe('changed by someone');
    expect(conflicts.asked).toEqual([FILE]);
    expect(conflicts.contexts).toEqual([{ localFile: edited, remotePath: FILE }]);
  });

  it('overwrites when the answer is overwrite, then compares with the saved version', async () => {
    conflicts.answer = 'overwrite';
    const saves = make();
    await saves.recordRead(FILE);
    remote.put(FILE, 'changed', 2000);
    expect(await saves.save(edited, FILE)).toBe('ok');
    expect(remote.get(FILE)).toBe('editor text');
    // A second save right after doesn't ask again: the record is what we just wrote.
    expect(await saves.save(edited, FILE)).toBe('ok');
    expect(conflicts.asked).toEqual([FILE]);
  });

  it('only the time changed still counts as changed', async () => {
    const saves = make();
    await saves.recordRead(FILE);
    remote.put(FILE, 'original', 5000);
    expect(await saves.save(edited, FILE)).toBe('skipped');
  });

  it('does not ask when checkBeforeOverwrite is off, when nothing was read, or when the file is gone', async () => {
    const off = make({ checkBeforeOverwrite: false });
    await off.recordRead(FILE);
    remote.put(FILE, 'changed', 2000);
    expect(await off.save(edited, FILE)).toBe('ok');

    remote.put(FILE, 'changed again', 3000);
    expect(await make().save(edited, FILE)).toBe('ok');

    const gone = make();
    await gone.recordRead(FILE);
    remote.nodes.delete(FILE);
    expect(await gone.save(edited, FILE)).toBe('ok');
    expect(conflicts.asked).toEqual([]);
  });

  it('forget drops what was read', async () => {
    const saves = make();
    await saves.recordRead(FILE);
    remote.put(FILE, 'changed', 2000);
    saves.forget(FILE);
    expect(await saves.save(edited, FILE)).toBe('ok');
    expect(conflicts.asked).toEqual([]);
  });
});
