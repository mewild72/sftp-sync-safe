import type { Prompter } from '../types';
import { TRUST_FIRST } from '../remote/HostKeyVerifier';

/**
 * Test-only hook for the in-editor tests (test/vscode). A test can't click the first-connection
 * "Trust and connect" question, so this answers that one question; everything else goes to the real prompter.
 * Active only when BOTH hold: VS Code runs the extension in test mode (extensionTestsPath, set only by
 * @vscode/test-electron) and the env var SFTP_SAFE_TEST=1. Otherwise wrap() returns the real prompter unchanged.
 * A changed server key is never auto-trusted.
 */
export class TestModePrompter implements Prompter {
  static wrap(real: Prompter, inExtensionTests: boolean, env: NodeJS.ProcessEnv = process.env): Prompter {
    return inExtensionTests && env.SFTP_SAFE_TEST === '1' ? new TestModePrompter(real) : real;
  }

  private constructor(private readonly real: Prompter) {}

  askSecret(title: string, prompt: string): Promise<string | undefined> {
    return this.real.askSecret(title, prompt);
  }

  async choose(message: string, options: string[], modal?: boolean): Promise<string | undefined> {
    // Only the first-connection question offers TRUST_FIRST (a changed key offers a different answer).
    return options.includes(TRUST_FIRST) ? TRUST_FIRST : this.real.choose(message, options, modal);
  }
}
