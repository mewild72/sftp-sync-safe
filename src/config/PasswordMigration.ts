import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import type { SecretStore } from '../types';
import { findNode, lineOf, JsoncParser, type JsonNode, type JsonPath } from './jsonc';
import { SecretResolver } from './SecretResolver';

/** One plain-text password or passphrase found in sftp.json. */
interface PlainSecret {
  keyPath: JsonPath;
  line: number;
  /** The decoded value. Never log it. */
  value: string;
  /** Source span of the string token, quotes included. */
  start: number;
  end: number;
  /** Secret name to store it under (before making it unique). */
  name: string;
}

const KINDS = ['password', 'passphrase'] as const;

/** Finds plain password/passphrase values in one sftp.json text. */
class PlainSecretFinder {
  private readonly found: PlainSecret[] = [];

  constructor(private readonly text: string, private readonly workspaceRoot: string) {}

  find(): PlainSecret[] {
    const root = new JsoncParser(this.text).parse();
    if (root.type === 'array') root.items.forEach((item, i) => this.config(item, [i]));
    else this.config(root, []);
    return this.found;
  }

  private config(node: JsonNode, at: JsonPath): void {
    if (node.type !== 'object') return;
    const name = this.configName(node);
    this.level(node, at, `sftp:${name}:default`);
    const profiles = findNode(node, ['profiles'])?.node;
    if (profiles?.type !== 'object') return;
    for (const p of profiles.properties) this.level(p.value, [...at, 'profiles', p.key], `sftp:${name}:${p.key}`);
  }

  /** password, passphrase and hop credentials of one level (top level or one profile). */
  private level(node: JsonNode, at: JsonPath, base: string): void {
    this.fields(node, at, base);
    const hop = node.type === 'object' ? findNode(node, ['hop'])?.node : undefined;
    if (hop?.type === 'object') this.fields(hop, [...at, 'hop'], `${base}:hop0`);
    if (hop?.type === 'array') hop.items.forEach((h, i) => this.fields(h, [...at, 'hop', i], `${base}:hop${i}`));
  }

  private fields(node: JsonNode, at: JsonPath, base: string): void {
    if (node.type !== 'object') return;
    for (const kind of KINDS) {
      const v = findNode(node, [kind])?.node;
      if (v?.type !== 'string' || v.value === '' || SecretResolver.referencedName(v.value) !== undefined) continue;
      this.found.push({
        keyPath: [...at, kind],
        line: lineOf(this.text, v.offset),
        value: v.value,
        start: v.offset,
        end: v.offset + v.length,
        name: `${base}:${kind}`,
      });
    }
  }

  /** Same rule as the schema: "name", else the folder name of workspace + context. */
  private configName(node: JsonNode): string {
    const n = findNode(node, ['name'])?.node;
    if (n?.type === 'string' && n.value) return n.value;
    const ctx = findNode(node, ['context'])?.node;
    const folder = ctx?.type === 'string' && ctx.value.trim() ? path.resolve(this.workspaceRoot, ctx.value.trim()) : this.workspaceRoot;
    return path.basename(folder);
  }
}

/**
 * Moves plain passwords and passphrases out of sftp.json into the secret store,
 * leaving `"secret:<name>"` in their place. All other bytes of the file stay as they are.
 */
export class PasswordMigration {
  constructor(private readonly store: SecretStore) {}

  async findPlain(configPath: string): Promise<Array<{ keyPath: (string | number)[]; line: number }>> {
    const found = await this.scan(configPath);
    return found.secrets.map(({ keyPath, line }) => ({ keyPath, line }));
  }

  /** Returns how many values were moved. */
  async migrate(configPath: string): Promise<number> {
    const { text, secrets } = await this.scan(configPath);
    if (secrets.length === 0) return 0;

    const names = await this.uniqueNames(secrets);
    // Store first: if writing the file fails, the old file still works and the secrets are harmless.
    for (let i = 0; i < secrets.length; i++) await this.store.set(names[i], secrets[i].value);

    let out = text;
    const order = secrets.map((s, i) => ({ s, name: names[i] })).sort((a, b) => b.s.start - a.s.start);
    for (const { s, name } of order) out = out.slice(0, s.start) + JSON.stringify(`secret:${name}`) + out.slice(s.end);

    await this.writeAtomic(configPath, out);
    return secrets.length;
  }

  private async scan(configPath: string): Promise<{ text: string; secrets: PlainSecret[] }> {
    const text = await fsp.readFile(configPath, 'utf8');
    const workspaceRoot = path.dirname(path.dirname(path.resolve(configPath)));
    return { text, secrets: new PlainSecretFinder(text, workspaceRoot).find() };
  }

  /** Adds "#2", "#3"... when a name is taken by a different value (in this file or already stored). */
  private async uniqueNames(secrets: PlainSecret[]): Promise<string[]> {
    const taken = new Map<string, string>();
    const names: string[] = [];
    for (const s of secrets) {
      let name = s.name;
      for (let n = 2; ; n++) {
        const inFile = taken.get(name);
        const stored = inFile === undefined ? await this.store.get(name) : inFile;
        if (stored === undefined || stored === s.value) break;
        name = `${s.name}#${n}`;
      }
      taken.set(name, s.value);
      names.push(name);
    }
    return names;
  }

  private async writeAtomic(file: string, text: string): Promise<void> {
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}`);
    await fsp.writeFile(tmp, text, 'utf8');
    try {
      await fsp.rename(tmp, file);
    } catch (err) {
      await fsp.rm(tmp, { force: true });
      throw err;
    }
  }
}
