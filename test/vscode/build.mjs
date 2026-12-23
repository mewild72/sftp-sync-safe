// Bundles the in-editor tests into out/test/vscode/ (run by `npm run test:vscode`, after the extension build).
// runTests.js runs in plain Node; suite/index.js runs inside VS Code (so `vscode` stays external).
import * as esbuild from 'esbuild';

const common = { bundle: true, format: 'cjs', platform: 'node', target: 'node20', sourcemap: true, logLevel: 'warning' };

await esbuild.build({
  ...common,
  entryPoints: ['test/vscode/runTests.ts'],
  outfile: 'out/test/vscode/runTests.js',
  // Loaded from node_modules at run time; ssh2's optional native parts are found (or skipped) by ssh2 itself.
  external: ['@vscode/test-electron', 'ssh2'],
});

await esbuild.build({
  ...common,
  entryPoints: ['test/vscode/suite/index.ts'],
  outfile: 'out/test/vscode/suite/index.js',
  external: ['vscode'],
});
