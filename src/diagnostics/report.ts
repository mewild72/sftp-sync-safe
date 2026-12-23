import type { StepResult, StepStatus } from './ConnectionTester';

const MARK: Record<StepStatus, string> = { ok: 'OK  ', warn: 'WARN', fail: 'FAIL', skipped: '--  ' };

/** Output panel lines for one step: "OK    Port 22 open    answered in 41 ms", then "Try:" lines. */
export function stepLines(r: StepResult): string[] {
  const lines = [`${MARK[r.status]}  ${r.title.padEnd(22)} ${r.detail}`];
  if (r.advice.length > 0) {
    lines.push('      Try:');
    for (const a of r.advice) lines.push(`      - ${a}`);
  }
  return lines;
}

/** Pop-up text for the finished test. */
export function summary(label: string, results: StepResult[]): { text: string; failed: boolean } {
  const failed = results.find((r) => r.status === 'fail');
  if (failed) return { text: `Connection test for ${label} failed at "${failed.title}": ${failed.detail}.`, failed: true };
  const warns = results.filter((r) => r.status === 'warn').length;
  return {
    text: warns > 0 ? `Connection test for ${label} passed, with ${warns} note${warns > 1 ? 's' : ''}.` : `Connection test for ${label} passed.`,
    failed: false,
  };
}
