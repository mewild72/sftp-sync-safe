import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseJsonc } from '../../../src/config/jsonc';
import { PasswordMigration } from '../../../src/config/PasswordMigration';
import { MemorySecrets } from '../../helpers/fakes';

let tmp: string;
let file: string;
beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'sftp-mig-'));
  await fsp.mkdir(path.join(tmp, 'mysite', '.vscode'), { recursive: true });
  file = path.join(tmp, 'mysite', '.vscode', 'sftp.json');
});
afterEach(async () => { await fsp.rm(tmp, { recursive: true, force: true }); });

const CRLF_TEXT = [
  '// my settings',
  '{',
  '  "host": "h",   // the host',
  '  "password": "p\\"w1",',
  '  "passphrase": true,',
  '  "hop": [{ "host": "j", "password": "hoppw" }],',
  '  "profiles": {',
  '    "live": { "password": "livepw", },',
  '    "test": { "password": "secret:already" },',
  '    "empty": { "password": "" },',
  '  },',
  '}',
  '',
].join('\r\n');

describe('PasswordMigration', () => {
  it('finds plain passwords with their lines', async () => {
    await fsp.writeFile(file, CRLF_TEXT);
    const found = await new PasswordMigration(new MemorySecrets()).findPlain(file);
    expect(found).toEqual([
      { keyPath: ['password'], line: 4 },
      { keyPath: ['hop', 0, 'password'], line: 6 },
      { keyPath: ['profiles', 'live', 'password'], line: 8 },
    ]);
  });

  it('moves them to the store and keeps every other byte, CRLF included', async () => {
    await fsp.writeFile(file, CRLF_TEXT);
    const store = new MemorySecrets();
    expect(await new PasswordMigration(store).migrate(file)).toBe(3);

    expect(Object.fromEntries(store.map)).toEqual({
      'sftp:mysite:default:password': 'p"w1',
      'sftp:mysite:default:hop0:password': 'hoppw',
      'sftp:mysite:live:password': 'livepw',
    });
    const expected = CRLF_TEXT
      .replace('"p\\"w1"', '"secret:sftp:mysite:default:password"')
      .replace('"hoppw"', '"secret:sftp:mysite:default:hop0:password"')
      .replace('"livepw"', '"secret:sftp:mysite:live:password"');
    expect(await fsp.readFile(file, 'utf8')).toBe(expected);
    expect(await new PasswordMigration(store).findPlain(file)).toEqual([]);
    expect(await new PasswordMigration(store).migrate(file)).toBe(0);
    expect((await fsp.readdir(path.dirname(file)))).toEqual(['sftp.json']);
  });

  it('uses name and context for array files and keeps names unique', async () => {
    const text = '[\n {"name": "a", "host": "h", "password": "one"},\n {"host": "h", "context": "sub", "password": "two"},\n {"name": "a", "host": "h", "password": "three"}\n]\n';
    await fsp.writeFile(file, text);
    const store = new MemorySecrets();
    store.map.set('sftp:sub:default:password', 'two');
    expect(await new PasswordMigration(store).migrate(file)).toBe(3);
    const value = parseJsonc(await fsp.readFile(file, 'utf8')).value as Array<{ password: string }>;
    expect(value.map((v) => v.password)).toEqual([
      'secret:sftp:a:default:password', 'secret:sftp:sub:default:password', 'secret:sftp:a:default:password#2',
    ]);
    expect(store.map.get('sftp:a:default:password#2')).toBe('three');
  });

  it('keeps a byte order mark', async () => {
    await fsp.writeFile(file, '\ufeff{"host": "h", "password": "x"}');
    await new PasswordMigration(new MemorySecrets()).migrate(file);
    expect(await fsp.readFile(file, 'utf8')).toBe('\ufeff{"host": "h", "password": "secret:sftp:mysite:default:password"}');
  });
});
