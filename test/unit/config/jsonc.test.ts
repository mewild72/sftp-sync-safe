import { describe, expect, it } from 'vitest';
import { findKeyOffset, lineOf, parseJsonc } from '../../../src/config/jsonc';

describe('parseJsonc', () => {
  it('reads plain JSON', () => {
    expect(parseJsonc('{"a": 1, "b": [true, false, null], "c": "x\\n\\u0041"}').value)
      .toEqual({ a: 1, b: [true, false, null], c: 'x\nA' });
  });

  it('allows comments and trailing commas', () => {
    const text = `// top\n{\n  /* block\n comment */ "a": 1, // end\n  "b": [1, 2,],\n}\n`;
    expect(parseJsonc(text)).toEqual({ value: { a: 1, b: [1, 2] } });
  });

  it('keeps // inside strings', () => {
    expect(parseJsonc('{"url": "http://x/*y*/"}').value).toEqual({ url: 'http://x/*y*/' });
  });

  it('skips a byte order mark', () => {
    expect(parseJsonc('\ufeff{"a": 1}').value).toEqual({ a: 1 });
  });

  it('reports a missing comma with its line', () => {
    const text = '{\n  "a": 1\n  "b": 2\n}';
    const r = parseJsonc(text);
    expect(r.value).toBeUndefined();
    expect(r.error?.message).toMatch(/comma/);
    expect(lineOf(text, r.error!.offset)).toBe(3);
  });

  it('reports unterminated strings and comments, and empty files', () => {
    expect(parseJsonc('{"a": "x\n}').error?.message).toMatch(/Unterminated string/);
    expect(parseJsonc('{ /* x').error?.message).toMatch(/Unterminated/);
    expect(parseJsonc('  // only a comment\n').error?.message).toMatch(/empty/);
    expect(parseJsonc('{"a": 1} x').error?.message).toMatch(/after the end/);
    expect(parseJsonc("{'a': 1}").error?.message).toMatch(/double quotes/);
  });
});

describe('lineOf', () => {
  it('counts lines from 1, CRLF too', () => {
    expect(lineOf('abc', 0)).toBe(1);
    expect(lineOf('a\r\nb\r\nc', 6)).toBe(3);
  });
});

describe('findKeyOffset', () => {
  const text = '[\n {"host": "a"},\n {\n  "profiles": {\n   "live": { "liveGuard": { "bulk": "x" } }\n  }\n }\n]';
  it('finds nested keys and array items', () => {
    const off = findKeyOffset(text, [1, 'profiles', 'live', 'liveGuard', 'bulk']);
    expect(off).toBeDefined();
    expect(text.slice(off!, off! + 6)).toBe('"bulk"');
    expect(lineOf(text, off!)).toBe(5);
    expect(lineOf(text, findKeyOffset(text, [0])!)).toBe(2);
    expect(findKeyOffset(text, [])).toBe(0);
  });
  it('returns undefined for missing paths or bad text', () => {
    expect(findKeyOffset(text, [0, 'nope'])).toBeUndefined();
    expect(findKeyOffset(text, [5])).toBeUndefined();
    expect(findKeyOffset('{', ['a'])).toBeUndefined();
  });
});
