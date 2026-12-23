import * as vscode from 'vscode';
import type { Logger } from '../types';

/** Logger writing to the "SFTP Sync Safe" output channel. Callers never pass secrets. */
export class OutputLogger implements Logger, vscode.Disposable {
  private readonly channel: vscode.LogOutputChannel;

  constructor() {
    this.channel = vscode.window.createOutputChannel('SFTP Sync Safe', { log: true });
  }

  info(msg: string): void {
    this.channel.info(msg);
  }

  warn(msg: string): void {
    this.channel.warn(msg);
  }

  error(msg: string, err?: unknown): void {
    const detail = err instanceof Error ? err.message : err === undefined ? '' : String(err);
    this.channel.error(detail && !msg.includes(detail) ? `${msg} (${detail})` : msg);
  }

  show(): void {
    this.channel.show(true);
  }

  dispose(): void {
    this.channel.dispose();
  }
}
