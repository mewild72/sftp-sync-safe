import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { sha256Buffer, sha256File } from '../../../src/core/hash';
import { TempDirs } from './tmpdir';

const tmp = new TempDirs();
afterEach(() => tmp.cleanup());

const HELLO = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

describe('hash', () => {
  it('hashes buffers and strings', () => {
    expect(sha256Buffer(Buffer.from('hello'))).toBe(HELLO);
    expect(sha256Buffer('hello')).toBe(HELLO);
  });
  it('hashes files, including empty and large ones', async () => {
    const d = await tmp.make();
    await fs.writeFile(path.join(d, 'a'), 'hello');
    await fs.writeFile(path.join(d, 'e'), '');
    const big = Buffer.alloc(3 * 1024 * 1024, 7);
    await fs.writeFile(path.join(d, 'big'), big);
    expect(await sha256File(path.join(d, 'a'))).toBe(HELLO);
    expect(await sha256File(path.join(d, 'e'))).toBe(EMPTY);
    expect(await sha256File(path.join(d, 'big'))).toBe(sha256Buffer(big));
  });
  it('rejects for a missing file', async () => {
    const d = await tmp.make();
    await expect(sha256File(path.join(d, 'nope'))).rejects.toThrow();
  });
});
