import * as fs from 'node:fs/promises';
import type { ResolvedConfig } from '../types';
import { findKeyOffset, lineOf, parseJsonc } from '../config/jsonc';
import type { SettingLocator } from './ConnectionTester';

/**
 * Finds the line of a setting in the config's sftp.json: the active profile's value first,
 * then the top-level one. Handles files holding an array of configs.
 */
export const fileSettingLocator: SettingLocator = async (cfg: ResolvedConfig, key: string) => {
  const text = await fs.readFile(cfg.configPath, 'utf8');
  const isArray = Array.isArray(parseJsonc(text).value);
  const base: (string | number)[] = isArray ? [cfg.configIndex] : [];
  const paths = cfg.profile ? [[...base, 'profiles', cfg.profile, key], [...base, key]] : [[...base, key]];
  for (const p of paths) {
    const offset = findKeyOffset(text, p);
    if (offset !== undefined) return lineOf(text, offset);
  }
  return undefined;
};
