import { describe, expect, it } from 'vitest';
import { TestModePrompter } from '../../../src/ui/TestModePrompter';
import { CANCEL, TRUST_FIRST, TRUST_NEW } from '../../../src/remote/HostKeyVerifier';
import { ScriptedPrompter } from '../../helpers/fakes';

describe('TestModePrompter (in-editor test hook)', () => {
  it('is the real prompter unless both test mode and SFTP_SAFE_TEST=1 are set', () => {
    const real = new ScriptedPrompter();
    expect(TestModePrompter.wrap(real, false, { SFTP_SAFE_TEST: '1' })).toBe(real);
    expect(TestModePrompter.wrap(real, true, {})).toBe(real);
    expect(TestModePrompter.wrap(real, true, { SFTP_SAFE_TEST: 'yes' })).toBe(real);
    expect(TestModePrompter.wrap(real, true, { SFTP_SAFE_TEST: '1' })).not.toBe(real);
  });

  it('answers only the first-connection trust question; a changed key and everything else go to the user', async () => {
    const real = new ScriptedPrompter(['typed'], [CANCEL, 'Not now']);
    const p = TestModePrompter.wrap(real, true, { SFTP_SAFE_TEST: '1' });
    expect(await p.choose('First connection to h:22 ...', [TRUST_FIRST, CANCEL], true)).toBe(TRUST_FIRST);
    expect(await p.choose('WARNING: the identity of h:22 has changed', [CANCEL, TRUST_NEW], true)).toBe(CANCEL);
    expect(await p.choose('Remember this password?', ['Remember', 'Not now'])).toBe('Not now');
    expect(await p.askSecret('t', 'p')).toBe('typed');
    expect(real.asked).toHaveLength(3);
  });
});
