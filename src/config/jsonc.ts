/**
 * Small JSONC reader: JSON plus // and /* *\/ comments and trailing commas.
 * Builds a tree with source offsets so callers can point at the line of a key,
 * or replace one value in the text without touching anything else.
 */

export type JsonPath = (string | number)[];

export interface JsonNodeBase {
  /** Offset of the first character of the value. */
  offset: number;
  /** Length of the value's source text. */
  length: number;
}

export interface JsonProperty {
  key: string;
  keyOffset: number;
  value: JsonNode;
}

export type JsonNode =
  | (JsonNodeBase & { type: 'object'; properties: JsonProperty[] })
  | (JsonNodeBase & { type: 'array'; items: JsonNode[] })
  | (JsonNodeBase & { type: 'string'; value: string })
  | (JsonNodeBase & { type: 'number'; value: number })
  | (JsonNodeBase & { type: 'boolean'; value: boolean })
  | (JsonNodeBase & { type: 'null' });

export class JsoncSyntaxError extends Error {
  constructor(public readonly offset: number, message: string) {
    super(message);
    this.name = 'JsoncSyntaxError';
  }
}

const NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

/** Recursive-descent parser over one text. Create one per parse. */
export class JsoncParser {
  private pos = 0;

  constructor(private readonly text: string) {
    if (text.charCodeAt(0) === 0xfeff) this.pos = 1; // byte order mark
  }

  parse(): JsonNode {
    this.skipTrivia();
    if (this.pos >= this.text.length) throw new JsoncSyntaxError(this.pos, 'The file is empty');
    const node = this.parseValue();
    this.skipTrivia();
    if (this.pos < this.text.length) throw new JsoncSyntaxError(this.pos, 'Unexpected text after the end of the JSON value');
    return node;
  }

  private parseValue(): JsonNode {
    const ch = this.text[this.pos];
    const start = this.pos;
    switch (ch) {
      case '{': return this.parseObject();
      case '[': return this.parseArray();
      case '"': {
        const value = this.parseString();
        return { type: 'string', value, offset: start, length: this.pos - start };
      }
      case undefined: throw new JsoncSyntaxError(this.pos, 'Unexpected end of file, expected a value');
    }
    for (const [word, node] of [['true', true], ['false', false], ['null', null]] as const) {
      if (this.text.startsWith(word, this.pos)) {
        this.pos += word.length;
        return node === null
          ? { type: 'null', offset: start, length: word.length }
          : { type: 'boolean', value: node, offset: start, length: word.length };
      }
    }
    NUMBER_RE.lastIndex = this.pos;
    const m = NUMBER_RE.exec(this.text);
    if (m) {
      this.pos += m[0].length;
      return { type: 'number', value: Number(m[0]), offset: start, length: m[0].length };
    }
    throw new JsoncSyntaxError(this.pos, `Unexpected character '${ch}', expected a value`);
  }

  private parseObject(): JsonNode {
    const start = this.pos++;
    const properties: JsonProperty[] = [];
    for (;;) {
      this.skipTrivia();
      if (this.text[this.pos] === '}') break;
      if (this.text[this.pos] !== '"') throw new JsoncSyntaxError(this.pos, this.pos >= this.text.length
        ? "Unexpected end of file, expected '}'"
        : 'Expected a key in double quotes');
      const keyOffset = this.pos;
      const key = this.parseString();
      this.skipTrivia();
      if (this.text[this.pos] !== ':') throw new JsoncSyntaxError(this.pos, `Expected ':' after "${key}"`);
      this.pos++;
      this.skipTrivia();
      properties.push({ key, keyOffset, value: this.parseValue() });
      this.skipTrivia();
      if (this.text[this.pos] === ',') { this.pos++; continue; }
      if (this.text[this.pos] === '}') break;
      throw new JsoncSyntaxError(this.pos, "Expected ',' or '}' (is a comma missing?)");
    }
    this.pos++;
    return { type: 'object', properties, offset: start, length: this.pos - start };
  }

  private parseArray(): JsonNode {
    const start = this.pos++;
    const items: JsonNode[] = [];
    for (;;) {
      this.skipTrivia();
      if (this.text[this.pos] === ']') break;
      items.push(this.parseValue());
      this.skipTrivia();
      if (this.text[this.pos] === ',') { this.pos++; continue; }
      if (this.text[this.pos] === ']') break;
      throw new JsoncSyntaxError(this.pos, "Expected ',' or ']' (is a comma missing?)");
    }
    this.pos++;
    return { type: 'array', items, offset: start, length: this.pos - start };
  }

  private parseString(): string {
    const start = this.pos++;
    let out = '';
    for (;;) {
      const ch = this.text[this.pos];
      if (ch === undefined || ch === '\n' || ch === '\r') throw new JsoncSyntaxError(start, 'Unterminated string');
      if (ch === '"') { this.pos++; return out; }
      if (ch === '\\') {
        const esc = this.text[this.pos + 1];
        if (esc === 'u') {
          const hex = this.text.slice(this.pos + 2, this.pos + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new JsoncSyntaxError(this.pos, 'Bad \\u escape in string');
          out += String.fromCharCode(parseInt(hex, 16));
          this.pos += 6;
        } else if (esc !== undefined && ESCAPES[esc] !== undefined) {
          out += ESCAPES[esc];
          this.pos += 2;
        } else {
          throw new JsoncSyntaxError(this.pos, 'Bad escape in string');
        }
        continue;
      }
      out += ch;
      this.pos++;
    }
  }

  private skipTrivia(): void {
    const t = this.text;
    while (this.pos < t.length) {
      const ch = t[this.pos];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\ufeff') { this.pos++; continue; }
      if (ch === '/' && t[this.pos + 1] === '/') {
        while (this.pos < t.length && t[this.pos] !== '\n') this.pos++;
        continue;
      }
      if (ch === '/' && t[this.pos + 1] === '*') {
        const end = t.indexOf('*/', this.pos + 2);
        if (end < 0) throw new JsoncSyntaxError(this.pos, 'Unterminated /* comment');
        this.pos = end + 2;
        continue;
      }
      return;
    }
  }
}

/** Turns a tree back into a plain value. */
export function nodeToValue(node: JsonNode): unknown {
  switch (node.type) {
    case 'object': {
      const o: Record<string, unknown> = {};
      for (const p of node.properties) o[p.key] = nodeToValue(p.value);
      return o;
    }
    case 'array': return node.items.map(nodeToValue);
    case 'null': return null;
    default: return node.value;
  }
}

/** Parses JSONC into a tree, or undefined on a syntax error. */
export function parseTree(text: string): JsonNode | undefined {
  try {
    return new JsoncParser(text).parse();
  } catch (e) {
    if (e instanceof JsoncSyntaxError) return undefined;
    throw e;
  }
}

/** Finds the node at a path (last duplicate key wins, like the parsed value). */
export function findNode(root: JsonNode, keyPath: JsonPath): { node: JsonNode; keyOffset?: number } | undefined {
  let node = root;
  let keyOffset: number | undefined;
  for (const seg of keyPath) {
    if (node.type === 'object' && typeof seg === 'string') {
      const prop = [...node.properties].reverse().find((p) => p.key === seg);
      if (!prop) return undefined;
      node = prop.value;
      keyOffset = prop.keyOffset;
    } else if (node.type === 'array' && typeof seg === 'number') {
      const item = node.items[seg];
      if (!item) return undefined;
      node = item;
      keyOffset = undefined;
    } else {
      return undefined;
    }
  }
  return { node, keyOffset };
}

// ---------------------------------------------------------------- contract API

export function parseJsonc(text: string): { value: unknown; error?: { offset: number; message: string } } {
  try {
    return { value: nodeToValue(new JsoncParser(text).parse()) };
  } catch (e) {
    if (e instanceof JsoncSyntaxError) return { value: undefined, error: { offset: e.offset, message: e.message } };
    throw e;
  }
}

/** 1-based line number of an offset. */
export function lineOf(text: string, offset: number): number {
  let line = 1;
  const end = Math.min(Math.max(offset, 0), text.length);
  for (let i = 0; i < end; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/**
 * Offset of a key (its opening quote) for object paths, or of the element for array indexes.
 * Empty path = the root value. Undefined when the path is not in the text.
 */
export function findKeyOffset(text: string, keyPath: JsonPath): number | undefined {
  const root = parseTree(text);
  if (!root) return undefined;
  const found = findNode(root, keyPath);
  if (!found) return undefined;
  return found.keyOffset ?? found.node.offset;
}
