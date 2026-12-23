import * as path from 'node:path';
import type { ConfigError, GuardMode, HopConfig, ResolvedConfig } from '../types';
import { findNode, lineOf, parseTree, type JsonNode, type JsonPath } from './jsonc';

/** Context of one config object inside one sftp.json. */
export interface SchemaContext {
  text: string;
  file: string;
  workspaceRoot: string;
  configIndex: number;
  profile?: string;
}

type Obj = Record<string, unknown>;

/** Returned by a check when the value is wrong (the error is already recorded). */
const INVALID = Symbol('invalid');
type Checked<T> = T | typeof INVALID;
type Check<T = unknown> = (value: unknown, at: JsonPath, issues: Issues) => Checked<T>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Dotted key for messages: profiles.live.liveGuard.bulk, hop[0].host. */
export function dottedKey(at: JsonPath): string {
  return at.reduce<string>((s, seg) => (typeof seg === 'number' ? `${s}[${seg}]` : s ? `${s}.${seg}` : seg), '');
}

/** Maps a key path to a 1-based line in the file text; falls back to the nearest parent that exists. */
export class KeyLocator {
  private readonly root: JsonNode | undefined;
  private readonly prefix: JsonPath;

  constructor(private readonly text: string, configIndex: number) {
    this.root = parseTree(text);
    this.prefix = this.root?.type === 'array' ? [configIndex] : [];
  }

  line(at: JsonPath): number {
    if (!this.root) return 1;
    const full = [...this.prefix, ...at];
    for (let n = full.length; n >= 0; n--) {
      const found = findNode(this.root, full.slice(0, n));
      if (found) return lineOf(this.text, found.keyOffset ?? found.node.offset);
    }
    return 1;
  }
}

/** Collects errors and unknown keys for one validation run. */
export class Issues {
  readonly errors: ConfigError[] = [];
  readonly unknownKeys: string[] = [];

  constructor(private readonly file: string, private readonly locator: KeyLocator) {}

  error(at: JsonPath, message: string): typeof INVALID {
    this.errors.push({ file: this.file, line: this.locator.line(at), key: dottedKey(at), message });
    return INVALID;
  }

  unknown(at: JsonPath): void {
    this.unknownKeys.push(dottedKey(at));
  }
}

// ---------------------------------------------------------------- small checks

const str: Check<string> = (v, at, is) => (typeof v === 'string' ? v : is.error(at, 'must be text in double quotes'));
const bool: Check<boolean> = (v, at, is) => (typeof v === 'boolean' ? v : is.error(at, 'must be true or false'));

function int(min: number, max = Number.MAX_SAFE_INTEGER): Check<number> {
  const range = max === Number.MAX_SAFE_INTEGER ? `${min} or more` : `from ${min} to ${max}`;
  return (v, at, is) =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : is.error(at, `must be a whole number ${range}`);
}

function listWords(words: readonly unknown[]): string {
  const w = words.map((x) => (typeof x === 'string' ? x : String(x)));
  return w.length === 1 ? w[0] : `${w.slice(0, -1).join(', ')} or ${w[w.length - 1]}`;
}

function oneOf<T>(...allowed: readonly T[]): Check<T> {
  return (v, at, is) => (allowed.includes(v as T) ? (v as T) : is.error(at, `must be ${listWords(allowed)}`));
}

const strList: Check<string[]> = (v, at, is) =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : is.error(at, 'must be a list of text values, e.g. ["node_modules"]');

const plainObject: Check<Obj> = (v, at, is) => (isObj(v) ? v : is.error(at, 'must be an object { ... }'));

const secretValue: Check<string | boolean> = (v, at, is) =>
  typeof v === 'string' || typeof v === 'boolean' ? v : is.error(at, 'must be text, "secret:<name>" or true (ask)');

const algorithms: Check<Record<string, string[]>> = (v, at, is) => {
  if (!isObj(v)) return is.error(at, 'must be an object { ... }');
  let ok = true;
  for (const [k, list] of Object.entries(v)) if (strList(list, [...at, k], is) === INVALID) ok = false;
  return ok ? (v as Record<string, string[]>) : INVALID;
};

/** Validates an object with known sub-keys; unknown sub-keys are reported, not errors. */
function shape(fields: Record<string, Check>, required: string[] = []): Check<Obj> {
  return (v, at, is) => {
    if (!isObj(v)) return is.error(at, 'must be an object { ... }');
    const out: Obj = {};
    let ok = true;
    for (const [k, val] of Object.entries(v)) {
      const check = fields[k];
      if (!check) { is.unknown([...at, k]); continue; }
      const r = check(val, [...at, k], is);
      if (r === INVALID) ok = false; else out[k] = r;
    }
    for (const k of required) if (!(k in v)) { is.error(at, `${k} is required`); ok = false; }
    return ok ? out : INVALID;
  };
}

const hopShape = shape(
  { host: str, port: int(1, 65535), username: str, password: str, privateKeyPath: str, passphrase: secretValue, agent: str },
  ['host'],
);

const hop: Check<HopConfig | HopConfig[]> = (v, at, is) => {
  if (!Array.isArray(v)) return hopShape(v, at, is) as Checked<HopConfig>;
  const list = v.map((h, i) => hopShape(h, [...at, i], is));
  return list.includes(INVALID) ? INVALID : (list as unknown as HopConfig[]);
};

const filesValue: Check<string | false> = (v, at, is) =>
  typeof v === 'string' || v === false ? v : is.error(at, 'must be a glob text like "**/*" or false');

const guard = oneOf<GuardMode>('allow', 'ask', 'off');

// ---------------------------------------------------------------- key table

/** Keys allowed at the top level and inside profiles. */
const SHARED_FIELDS: Record<string, Check> = {
  name: str,
  protocol: oneOf('sftp', 'ftp'),
  host: str,
  port: int(1, 65535),
  username: str,
  password: str,
  privateKeyPath: str,
  passphrase: secretValue,
  agent: str,
  interactiveAuth: bool,
  hop,
  algorithms,
  secure: oneOf<boolean | string>(false, true, 'control', 'implicit'),
  secureOptions: plainObject,
  connectTimeout: int(0),
  remotePath: str,
  uploadOnSave: bool,
  downloadOnOpen: oneOf<boolean | string>(false, true, 'confirm'),
  ignore: strList,
  ignoreFile: str,
  uploadIgnore: strList,
  downloadIgnore: strList,
  syncOption: shape({ delete: bool, skipCreate: bool, ignoreExisting: bool, update: bool }),
  concurrency: int(1, 64),
  idleTimeout: int(0),
  live: bool,
  liveGuard: shape({ uploadOnSave: guard, watcher: guard, bulk: guard }),
  checkBeforeOverwrite: bool,
  atomicUpload: bool,
  previewThreshold: int(0),
  remoteHash: oneOf('auto', 'off'),
  deploy: shape({ allowedBranches: strList, allowDelete: bool, markerPath: str }),
};

/** Keys allowed only at the top level. profiles/defaultProfile are handled separately. */
const ROOT_ONLY_FIELDS: Record<string, Check> = {
  context: str,
  watcher: shape({ files: filesValue, autoUpload: bool, autoDelete: bool }),
};

/** Old-plugin keys: accepted with any value, no warning, not used. */
const LEGACY_KEYS = new Set([
  'remoteTimeOffsetInHours', 'useTempFile', 'openSsh', 'limitOpenFilesOnRemote',
  'sshConfigPath', 'sshCustomParams', 'remoteExplorer', 'filePerm', 'dirPerm',
]);

/** Object keys whose profile value merges into the top-level value key by key. */
const MERGED_OBJECTS = new Set(['syncOption', 'liveGuard', 'deploy']);

/** Validates one level (top level or one profile) into checked values. */
class LevelValidator {
  constructor(private readonly issues: Issues) {}

  validate(src: Obj, at: JsonPath, isRoot: boolean): Obj {
    const out: Obj = {};
    for (const [key, value] of Object.entries(src)) {
      if (LEGACY_KEYS.has(key)) continue;
      if (isRoot && (key === 'profiles' || key === 'defaultProfile')) continue;
      const check = SHARED_FIELDS[key] ?? (isRoot ? ROOT_ONLY_FIELDS[key] : undefined);
      if (!check) { this.issues.unknown([...at, key]); continue; }
      const r = check(value, [...at, key], this.issues);
      if (r !== INVALID) out[key] = r;
    }
    return out;
  }
}

/** Normalises a remote path to POSIX: forward slashes, no "//" or "..", no trailing slash. */
export function normalizeRemotePath(p: string): string {
  const s = p.trim().replace(/\\/g, '/');
  if (s === '') return '/';
  const n = path.posix.normalize(s);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

/** Builds the final config from merged, checked values. */
class ConfigBuilder {
  constructor(private readonly ctx: SchemaContext, private readonly issues: Issues) {}

  build(v: Obj, profile: string | undefined, rawKeys: Set<string>): ResolvedConfig | undefined {
    const localRoot = this.localRoot(v.context as string | undefined);
    if (typeof v.host !== 'string' || v.host.trim() === '') {
      this.issues.error(rawKeys.has('host') ? ['host'] : [], v.host === undefined ? 'host is required' : 'host must not be empty');
    }
    if (localRoot === undefined || this.issues.errors.length) return undefined;

    const protocol = (v.protocol as ResolvedConfig['protocol']) ?? 'sftp';
    const isFtp = protocol === 'ftp';
    const watcher = v.watcher as Obj | undefined;
    const syncOption = (v.syncOption ?? {}) as Obj;
    const liveGuard = (v.liveGuard ?? {}) as Obj;
    const deploy = (v.deploy ?? {}) as Obj;
    const passphrase = v.passphrase === false ? undefined : (v.passphrase as string | true | undefined);

    return {
      name: (v.name as string | undefined) ?? path.basename(localRoot),
      profile,
      localRoot,
      configPath: this.ctx.file,
      configIndex: this.ctx.configIndex,
      protocol,
      host: (v.host as string).trim(),
      port: (v.port as number | undefined) ?? (isFtp ? 21 : 22),
      username: v.username as string | undefined,
      password: v.password as string | undefined,
      privateKeyPath: v.privateKeyPath as string | undefined,
      passphrase,
      agent: v.agent as string | undefined,
      interactiveAuth: (v.interactiveAuth as boolean | undefined) ?? false,
      hop: v.hop as ResolvedConfig['hop'],
      algorithms: v.algorithms as ResolvedConfig['algorithms'],
      secure: (v.secure as ResolvedConfig['secure'] | undefined) ?? false,
      secureOptions: v.secureOptions as ResolvedConfig['secureOptions'],
      connectTimeout: (v.connectTimeout as number | undefined) ?? 10000,
      remotePath: normalizeRemotePath((v.remotePath as string | undefined) ?? '/'),
      uploadOnSave: (v.uploadOnSave as boolean | undefined) ?? false,
      downloadOnOpen: (v.downloadOnOpen as ResolvedConfig['downloadOnOpen'] | undefined) ?? false,
      ignore: (v.ignore as string[] | undefined) ?? ['.vscode', '.git', '.DS_Store'],
      ignoreFile: typeof v.ignoreFile === 'string' ? path.resolve(this.ctx.workspaceRoot, v.ignoreFile) : undefined,
      uploadIgnore: (v.uploadIgnore as string[] | undefined) ?? [],
      downloadIgnore: (v.downloadIgnore as string[] | undefined) ?? [],
      watcher: watcher && {
        files: (watcher.files as string | false | undefined) ?? false,
        autoUpload: (watcher.autoUpload as boolean | undefined) ?? true,
        autoDelete: (watcher.autoDelete as boolean | undefined) ?? false,
      },
      syncOption: {
        delete: (syncOption.delete as boolean | undefined) ?? false,
        skipCreate: (syncOption.skipCreate as boolean | undefined) ?? false,
        ignoreExisting: (syncOption.ignoreExisting as boolean | undefined) ?? false,
        update: (syncOption.update as boolean | undefined) ?? false,
      },
      concurrency: (v.concurrency as number | undefined) ?? (isFtp ? 2 : 8),
      idleTimeout: (v.idleTimeout as number | undefined) ?? 600,
      live: (v.live as boolean | undefined) ?? false,
      liveGuard: {
        uploadOnSave: (liveGuard.uploadOnSave as GuardMode | undefined) ?? 'allow',
        watcher: (liveGuard.watcher as GuardMode | undefined) ?? 'allow',
        bulk: (liveGuard.bulk as GuardMode | undefined) ?? 'ask',
      },
      checkBeforeOverwrite: (v.checkBeforeOverwrite as boolean | undefined) ?? true,
      atomicUpload: (v.atomicUpload as boolean | undefined) ?? true,
      previewThreshold: (v.previewThreshold as number | undefined) ?? 20,
      remoteHash: (v.remoteHash as ResolvedConfig['remoteHash'] | undefined) ?? 'auto',
      deploy: {
        allowedBranches: (deploy.allowedBranches as string[] | undefined) ?? ['master'],
        allowDelete: (deploy.allowDelete as boolean | undefined) ?? false,
        markerPath: typeof deploy.markerPath === 'string' ? normalizeRemotePath(deploy.markerPath) : undefined,
      },
      unknownKeys: this.issues.unknownKeys,
    };
  }

  /** Workspace root + context, absolute; context must stay inside the workspace. */
  private localRoot(context: string | undefined): string | undefined {
    const root = path.resolve(this.ctx.workspaceRoot);
    if (context === undefined || context.trim() === '' || context.trim() === '.') return root;
    const resolved = path.resolve(root, context.trim());
    const rel = path.relative(root, resolved);
    if (path.isAbsolute(context.trim()) || rel.startsWith('..') || path.isAbsolute(rel)) {
      this.issues.error(['context'], 'must be a subfolder of the workspace, e.g. "site" or "public/www"');
      return undefined;
    }
    return resolved;
  }
}

/** Picks the config object for configIndex when given a whole array file. */
function configObject(raw: unknown, configIndex: number): unknown {
  return Array.isArray(raw) ? raw[configIndex] : raw;
}

// ---------------------------------------------------------------- contract API

/**
 * Checks one config object (or the whole file value: then configIndex picks the object),
 * merges the chosen profile over the top-level keys and applies defaults.
 * Returns no config when there is any error.
 */
export function validateAndResolve(raw: unknown, ctx: SchemaContext): { config?: ResolvedConfig; errors: ConfigError[] } {
  const issues = new Issues(ctx.file, new KeyLocator(ctx.text, ctx.configIndex));
  const src = configObject(raw, ctx.configIndex);
  if (!isObj(src)) {
    issues.error([], 'a config must be an object { "host": ..., ... }');
    return { errors: issues.errors };
  }

  const levels = new LevelValidator(issues);
  const merged = levels.validate(src, [], true);
  const rawKeys = new Set(Object.keys(src));

  if ('profiles' in src && !isObj(src.profiles)) issues.error(['profiles'], 'must be an object of named profiles { "test": { ... } }');
  if ('defaultProfile' in src && typeof src.defaultProfile !== 'string') issues.error(['defaultProfile'], 'must be text in double quotes');

  const profile = ctx.profile;
  if (profile !== undefined) {
    const profiles = isObj(src.profiles) ? src.profiles : {};
    const p = profiles[profile];
    const names = Object.keys(profiles);
    if (p === undefined) {
      const where = src.defaultProfile === profile ? ['defaultProfile'] : ['profiles'];
      issues.error(where, `profile "${profile}" does not exist (${names.length ? `profiles: ${names.join(', ')}` : 'no profiles defined'})`);
    } else if (!isObj(p)) {
      issues.error(['profiles', profile], 'must be an object { ... }');
    } else {
      const at = ['profiles', profile];
      for (const key of Object.keys(p)) {
        if (key in ROOT_ONLY_FIELDS || key === 'profiles' || key === 'defaultProfile') issues.unknown([...at, key]);
      }
      const values = levels.validate(
        Object.fromEntries(Object.entries(p).filter(([k]) => !(k in ROOT_ONLY_FIELDS) && k !== 'profiles' && k !== 'defaultProfile')),
        at,
        false,
      );
      for (const [k, v] of Object.entries(values)) {
        merged[k] = MERGED_OBJECTS.has(k) && isObj(merged[k]) ? { ...(merged[k] as Obj), ...(v as Obj) } : v;
        rawKeys.add(k);
      }
    }
  }

  const config = new ConfigBuilder(ctx, issues).build(merged, profile, rawKeys);
  return { config, errors: issues.errors };
}

/** Profile names of one config object, in file order. */
export function listProfiles(raw: unknown): string[] {
  return isObj(raw) && isObj(raw.profiles) ? Object.keys(raw.profiles) : [];
}

/** The defaultProfile of one config object, if it is text. */
export function defaultProfileOf(raw: unknown): string | undefined {
  return isObj(raw) && typeof raw.defaultProfile === 'string' ? raw.defaultProfile : undefined;
}
