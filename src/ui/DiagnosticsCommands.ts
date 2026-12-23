import * as vscode from 'vscode';
import type { ResolvedConfig } from '../types';
import type { RemoteFsFactory } from '../remote/ConnectionManager';
import { ConnectionTester, NodeNetProbe } from '../diagnostics/ConnectionTester';
import { fileSettingLocator } from '../diagnostics/settingLocator';
import { stepLines, summary } from '../diagnostics/report';
import type { ConfigPicker } from './ConfigPicker';
import type { OutputLogger } from './OutputLogger';
import { profileLabel } from './scanScope';

const SHOW_OUTPUT = 'Show Output';

/** SFTP: Test Connection. Results go to the output panel; a short pop-up gives the outcome. */
export class DiagnosticsCommands {
  constructor(
    private readonly picker: ConfigPicker,
    private readonly logger: OutputLogger,
    private readonly connect: RemoteFsFactory,
  ) {}

  async testConnection(uri?: vscode.Uri): Promise<void> {
    const cfg = await this.picker.pick(uri, 'Test the connection to which server?');
    if (!cfg) return;
    const label = profileLabel(cfg);
    this.logger.show();
    this.logger.info(`Test connection: ${label} (${cfg.protocol}, ${hostLine(cfg)})`);

    const tester = new ConnectionTester({
      probe: new NodeNetProbe(),
      connect: this.connect,
      locate: fileSettingLocator,
      onStep: (r) => {
        const [first, ...rest] = stepLines(r);
        const log = r.status === 'fail' ? this.logger.error.bind(this.logger) : r.status === 'warn' ? this.logger.warn.bind(this.logger) : this.logger.info.bind(this.logger);
        log(first);
        for (const line of rest) log(line);
      },
    });

    const results = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Testing connection to ${label}...` },
      () => tester.run(cfg),
    );
    const { text, failed } = summary(label, results);
    this.logger.info(`Test connection finished: ${failed ? 'failed' : 'passed'}`);
    const show = failed ? vscode.window.showErrorMessage(text, SHOW_OUTPUT) : vscode.window.showInformationMessage(text, SHOW_OUTPUT);
    if ((await show) === SHOW_OUTPUT) this.logger.show();
  }
}

function hostLine(cfg: ResolvedConfig): string {
  const hops = cfg.hop === undefined ? 0 : Array.isArray(cfg.hop) ? cfg.hop.length : 1;
  return `${cfg.host}:${cfg.port}${hops > 0 ? ` via ${hops} jump host${hops > 1 ? 's' : ''}` : ''}`;
}
