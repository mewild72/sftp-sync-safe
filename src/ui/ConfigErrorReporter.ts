import * as vscode from 'vscode';
import type { ConfigError } from '../types';
import { configErrorText } from './scanScope';

const OPEN = 'Open sftp.json';

/** Shows sftp.json problems in the Problems panel and once as a warning with a button to the line. */
export class ConfigErrorReporter implements vscode.Disposable {
  private readonly diagnostics = vscode.languages.createDiagnosticCollection('sftpSafe');
  private lastShown = '';

  report(errors: ConfigError[]): void {
    this.diagnostics.clear();
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const e of errors) {
      const line = Math.max(0, e.line - 1);
      const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, 1000), e.key ? `${e.key}: ${e.message}` : e.message, vscode.DiagnosticSeverity.Error);
      d.source = 'SFTP';
      byFile.set(e.file, [...(byFile.get(e.file) ?? []), d]);
    }
    for (const [file, list] of byFile) this.diagnostics.set(vscode.Uri.file(file), list);

    const key = JSON.stringify(errors);
    if (errors.length === 0 || key === this.lastShown) {
      this.lastShown = key;
      return;
    }
    this.lastShown = key;
    const first = errors[0];
    const more = errors.length > 1 ? ` (and ${errors.length - 1} more)` : '';
    void vscode.window.showWarningMessage(`${configErrorText(first)}${more}. That server is not used until this is fixed.`, OPEN).then(async (choice) => {
      if (choice !== OPEN) return;
      const line = Math.max(0, first.line - 1);
      await vscode.window.showTextDocument(vscode.Uri.file(first.file), { selection: new vscode.Range(line, 0, line, 0) });
    });
  }

  dispose(): void {
    this.diagnostics.dispose();
  }
}
