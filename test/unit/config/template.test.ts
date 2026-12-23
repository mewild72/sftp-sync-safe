import { describe, expect, it } from 'vitest';
import { parseJsonc } from '../../../src/config/jsonc';
import { listProfiles, validateAndResolve } from '../../../src/config/schema';
import { configTemplate } from '../../../src/config/template';

describe('configTemplate', () => {
  it('is valid JSONC with comments, test and live profiles and a secret password', () => {
    const text = configTemplate('my "site"');
    expect(text).toMatch(/\/\//);
    const { value, error } = parseJsonc(text);
    expect(error).toBeUndefined();
    expect(listProfiles(value)).toEqual(['test', 'live']);
    expect((value as { password: string }).password).toBe('secret:sftp:my "site":default:password');
    const r = validateAndResolve(value, { text, file: '/w/.vscode/sftp.json', workspaceRoot: '/w', configIndex: 0, profile: 'live' });
    expect(r.errors).toEqual([]);
    expect(r.config).toMatchObject({ name: 'my "site"', live: true, liveGuard: { uploadOnSave: 'ask', watcher: 'off', bulk: 'ask' }, unknownKeys: [] });
  });
});
