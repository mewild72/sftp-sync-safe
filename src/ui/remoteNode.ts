import type { RemoteEntry, ResolvedConfig } from '../types';
import { ConfigLoader } from '../config/ConfigLoader';
import { joinRemote } from '../core/paths';

/**
 * One row of the Remote Explorer (no vscode here, so selection and path logic can be tested).
 * A link node is shown as what it points to; a broken link is a 'file' node that can't be opened.
 */
export type RemoteNode =
  | { kind: 'root'; cfg: ResolvedConfig; path: string }
  | { kind: 'dir' | 'file'; cfg: ResolvedConfig; path: string; entry: RemoteEntry; link?: 'ok' | 'broken' };

export function isBrokenLink(node: RemoteNode): boolean {
  return node.kind !== 'root' && node.link === 'broken';
}

/** True for a symlink node (working or broken). */
export function isLink(node: RemoteNode): boolean {
  return node.kind !== 'root' && node.link !== undefined;
}

/** Stable tree id of a node: profile key + server path. Same path in the same profile = same id. */
export function nodeId(cfg: ResolvedConfig, remotePath: string): string {
  return `${ConfigLoader.profileKey(cfg)}\n${joinRemote(remotePath)}`;
}

/** Duck-type check for command arguments, which arrive untyped from the editor. */
export function isRemoteNode(x: unknown): x is RemoteNode {
  if (!x || typeof x !== 'object') return false;
  const n = x as Partial<RemoteNode>;
  return (n.kind === 'root' || n.kind === 'dir' || n.kind === 'file') && typeof n.path === 'string' && !!n.cfg;
}
