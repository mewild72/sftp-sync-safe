import { describe, expect, it } from 'vitest';
import { modalItems } from '../../../src/ui/VscodePrompter';

describe('modalItems', () => {
  it('marks a trailing Cancel as the close button, so VS Code adds no second Cancel', () => {
    expect(modalItems(['Delete from LIVE', 'Cancel'])).toEqual([
      { title: 'Delete from LIVE' },
      { title: 'Cancel', isCloseAffordance: true },
    ]);
  });

  it('leaves a leading Cancel as an ordinary button, so it stays the default', () => {
    expect(modalItems(['Cancel', 'Trust new key'])).toEqual([{ title: 'Cancel' }, { title: 'Trust new key' }]);
  });

  it('adds nothing when there is no Cancel option', () => {
    expect(modalItems(['Remember', 'Not now'])).toEqual([{ title: 'Remember' }, { title: 'Not now' }]);
  });
});
