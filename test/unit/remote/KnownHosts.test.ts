import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  hostsFieldMatches, KnownHostsFiles, keyTypeOfBlob, lookupName, parseKnownHosts,
} from '../../../src/remote/KnownHosts';
import { ssh2 } from '../../../src/remote/ssh2lib';
import type { ParsedKey } from 'ssh2';

const blobOf = (type: 'ed25519' | 'ecdsa') => {
  const k = type === 'ecdsa' ? ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 }) : ssh2.utils.generateKeyPairSync('ed25519');
  return (ssh2.utils.parseKey(k.public) as ParsedKey).getPublicSSH();
};
const line = (hosts: string, blob: Buffer, marker = '') =>
  `${marker ? marker + ' ' : ''}${hosts} ${keyTypeOfBlob(blob)} ${blob.toString('base64')} comment`;
const hashed = (name: string) => {
  const salt = randomBytes(20);
  return `|1|${salt.toString('base64')}|${createHmac('sha1', salt).update(name).digest('base64')}`;
};

describe('known_hosts parser', () => {
  const ed = blobOf('ed25519');
  const ec = blobOf('ecdsa');

  it('reads plain lines, skips comments, blanks, bad lines and @cert-authority', () => {
    const text = [
      '# a comment',
      '',
      line('example.com,1.2.3.4', ed),
      line('*.example.org', ec),
      'garbage line',
      'host ssh-ed25519 !!!notbase64',
      line('ca.example.com', ed, '@cert-authority'),
      line('bad.example.com', ed, '@revoked'),
    ].join('\r\n');
    const es = parseKnownHosts(text);
    expect(es.map((e) => [e.hosts, e.keyType, e.revoked, e.line])).toEqual([
      ['example.com,1.2.3.4', 'ssh-ed25519', false, 3],
      ['*.example.org', 'ecdsa-sha2-nistp256', false, 4],
      ['bad.example.com', 'ssh-ed25519', true, 8],
    ]);
    expect(es[0].key.equals(ed)).toBe(true);
  });

  it('lookup names: port 22 plain, other ports [host]:port, lowercased', () => {
    expect(lookupName('Example.COM', 22)).toBe('example.com');
    expect(lookupName('Example.com', 2222)).toBe('[example.com]:2222');
  });

  it('matches plain lists, wildcards, negation and ports', () => {
    expect(hostsFieldMatches('example.com,1.2.3.4', 'example.com')).toBe(true);
    expect(hostsFieldMatches('EXAMPLE.com', 'example.com')).toBe(true);
    expect(hostsFieldMatches('example.com', 'other.com')).toBe(false);
    expect(hostsFieldMatches('*.example.org', 'www.example.org')).toBe(true);
    expect(hostsFieldMatches('web?.example.org', 'web1.example.org')).toBe(true);
    expect(hostsFieldMatches('*.example.org,!secret.example.org', 'secret.example.org')).toBe(false);
    expect(hostsFieldMatches('[example.com]:2222', '[example.com]:2222')).toBe(true);
    expect(hostsFieldMatches('example.com', '[example.com]:2222')).toBe(false);
    expect(hostsFieldMatches('[example.com]:2222', 'example.com')).toBe(false);
  });

  it('matches hashed entries for the plain and the [host]:port form', () => {
    expect(hostsFieldMatches(hashed('example.com'), 'example.com')).toBe(true);
    expect(hostsFieldMatches(hashed('example.com'), 'other.com')).toBe(false);
    expect(hostsFieldMatches(hashed('[example.com]:2222'), '[example.com]:2222')).toBe(true);
    expect(hostsFieldMatches(hashed('[example.com]:2222'), 'example.com')).toBe(false);
    expect(hostsFieldMatches('|1|broken', 'example.com')).toBe(false);
  });

  it('KnownHostsFiles: reads every file given (injected reader), several key types, missing file = empty', async () => {
    const files: Record<string, string> = {
      a: [line('example.com', ed), line(hashed('example.com'), ec), line('[example.com]:2222', ec)].join('\n'),
      b: line('example.com', ec, '@revoked'),
    };
    const src = new KnownHostsFiles(['a', 'missing', 'b'], async (f) => {
      if (!(f in files)) throw Object.assign(new Error('nope'), { code: 'ENOENT' });
      return files[f];
    });
    const at22 = await src.lookup('EXAMPLE.com', 22);
    expect(at22.map((e) => [e.keyType, e.revoked])).toEqual([
      ['ssh-ed25519', false], ['ecdsa-sha2-nistp256', false], ['ecdsa-sha2-nistp256', true],
    ]);
    const at2222 = await src.lookup('example.com', 2222);
    expect(at2222).toHaveLength(1);
    expect(await src.lookup('nobody.example', 22)).toEqual([]);
  });
});
