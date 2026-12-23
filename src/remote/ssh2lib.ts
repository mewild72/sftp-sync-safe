/**
 * ssh2 is CommonJS; under plain Node ESM only some names are visible as named exports.
 * This picks the real module object so Client, Server and utils always work (Node, vitest, esbuild).
 */
import * as ssh2ns from 'ssh2';

type Ssh2Module = typeof ssh2ns;
const mod = ssh2ns as Ssh2Module & { default?: Ssh2Module };

export const ssh2: Ssh2Module = mod.default && mod.default.Client ? mod.default : mod;
