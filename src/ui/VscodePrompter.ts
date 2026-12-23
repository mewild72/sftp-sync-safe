import * as vscode from 'vscode';
import type { Prompter } from '../types';

/** Prompter on VS Code input boxes and message dialogs. */
export class VscodePrompter implements Prompter {
  async askSecret(title: string, prompt: string): Promise<string | undefined> {
    return vscode.window.showInputBox({ title, prompt, password: true, ignoreFocusOut: true });
  }

  async choose(message: string, options: string[], modal = false): Promise<string | undefined> {
    return modal
      ? vscode.window.showWarningMessage(message, { modal: true }, ...options)
      : vscode.window.showInformationMessage(message, ...options);
  }
}
