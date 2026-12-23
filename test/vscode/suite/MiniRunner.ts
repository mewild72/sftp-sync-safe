/**
 * A tiny test runner for the in-editor suite (no mocha needed): runs async tests in order, each with a
 * time limit, prints one line per test and throws at the end if any failed (which fails the VS Code run).
 */
export type TestFn = () => Promise<void> | void;

export class MiniRunner {
  private readonly tests: Array<{ name: string; fn: TestFn; timeoutMs: number }> = [];

  test(name: string, fn: TestFn, timeoutMs = 60_000): void {
    this.tests.push({ name, fn, timeoutMs });
  }

  async run(): Promise<void> {
    const failed: string[] = [];
    for (const t of this.tests) {
      const started = Date.now();
      try {
        await this.withTimeout(t);
        console.log(`  ok    ${t.name} (${Date.now() - started} ms)`);
      } catch (err) {
        failed.push(t.name);
        console.log(`  FAIL  ${t.name}\n${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      }
    }
    console.log(`${this.tests.length - failed.length} passed, ${failed.length} failed`);
    if (failed.length) throw new Error(`In-editor tests failed: ${failed.join('; ')}`);
  }

  private async withTimeout(t: { name: string; fn: TestFn; timeoutMs: number }): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(t.fn),
        new Promise<never>((_r, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out after ${t.timeoutMs} ms`)), t.timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Polls check() until it returns a value (not undefined) or the time is up. */
export async function waitFor<T>(what: string, check: () => Promise<T | undefined>, timeoutMs = 30_000, everyMs = 250): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`waited ${timeoutMs} ms for ${what}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
