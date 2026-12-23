import { describe, expect, it } from 'vitest';
import { ProgressBar, TransferProgressText } from '../../../src/ui/transferProgress';

const up = { kind: 'upload' as const, source: 'command' as const };
const down = { kind: 'download' as const, source: 'command' as const };

describe('TransferProgressText', () => {
  it('names the direction in the title', () => {
    expect(TransferProgressText.title('My site (test)', [up, { kind: 'mkdirRemote', source: 'command' }])).toBe('SFTP: Uploading to My site (test)');
    expect(TransferProgressText.title('My site', [down])).toBe('SFTP: Downloading from My site');
    expect(TransferProgressText.title('My site', [up, down])).toBe('SFTP: Transferring with My site');
    expect(TransferProgressText.title('My site', [{ ...down, source: 'sync' }])).toBe('SFTP: Syncing My site');
    expect(TransferProgressText.title('My site', [{ ...up, source: 'deploy' }])).toBe('SFTP: Deploying to My site');
  });

  it('message: count, files at once, current file', () => {
    expect(TransferProgressText.message({ done: 48, total: 126, failed: 0, current: 'css/site.css' }, 8)).toBe('48 of 126 files · 8 at once · css/site.css');
    expect(TransferProgressText.message({ done: 5, total: 9, failed: 2 }, 4)).toBe('5 of 9 files (2 failed) · 4 at once');
  });

  it('message says paused and where to resume', () => {
    expect(TransferProgressText.message({ done: 48, total: 126, failed: 0, current: 'a', paused: true }, 8)).toBe('Paused · 48 of 126 files · Resume from the status bar');
  });

  it('opens only for runs of more than 5 files that are not finished', () => {
    expect(TransferProgressText.shouldOpen({ done: 0, total: 5, failed: 0 })).toBe(false);
    expect(TransferProgressText.shouldOpen({ done: 0, total: 6, failed: 0 })).toBe(true);
    expect(TransferProgressText.shouldOpen({ done: 6, total: 6, failed: 0 })).toBe(false);
  });
});

describe('ProgressBar', () => {
  it('turns done/total into forward-only increments', () => {
    const b = new ProgressBar();
    expect(b.increment({ done: 1, total: 4, failed: 0 })).toBe(25);
    expect(b.increment({ done: 1, total: 4, failed: 0 })).toBe(0);
    expect(b.increment({ done: 2, total: 4, failed: 0 })).toBe(25);
    // More files were added: the bar holds instead of going back.
    expect(b.increment({ done: 2, total: 8, failed: 0 })).toBe(0);
    expect(b.increment({ done: 8, total: 8, failed: 0 })).toBe(50);
  });
});
