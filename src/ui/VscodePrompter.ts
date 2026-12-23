import * as vscode from 'vscode';
import type { Prompter } from '../types';

const CANCEL = 'Cancel';

/** Prompter on VS Code input boxes and message dialogs. */
export class VscodePrompter implements Prompter {
  async askSecret(title: string, prompt: string): Promise<string | undefined> {
    return vscode.window.showInputBox({ title, prompt, password: true, ignoreFocusOut: true });
  }

  async choose(message: string, options: string[], modal = false): Promise<string | undefined> {
    if (!modal) return vscode.window.showInformationMessage(message, ...options);
    const answer = await vscode.window.showWarningMessage(message, { modal: true }, ...modalItems(options));
    return answer?.title;
  }
}

/**
 * A modal dialog always gets VS Code's own Cancel unless one item is marked as the close affordance,
 * so a trailing "Cancel" option is marked to avoid showing two Cancel buttons. A "Cancel" listed first
 * stays an ordinary button on purpose: it keeps Cancel as the default (Enter) button, as in the
 * changed-server-identity warning.
 */
export function modalItems(options: string[]): vscode.MessageItem[] {
  return options.map((title, i) => (title === CANCEL && i > 0 ? { title, isCloseAffordance: true } : { title }));
}
