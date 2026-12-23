import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ParsedKey } from 'ssh2';
import {
  CANCEL, fingerprintOf, HostKeyError, HostKeyVerifier, hostIdOf, TRUST_FIRST, TRUST_NEW,
} from '../../../src/remote/HostKeyVerifier';
import { keyTypeOfBlob, type KnownHostEntry, type KnownHostsSource, NO_KNOWN_HOSTS } from '../../../src/remote/KnownHosts';
import { ssh2 } from '../../../src/remote/ssh2lib';
import type { Prompter } from '../../../src/types';
import { MemoryHostKeys, MemoryLogger, ScriptedPrompter } from '../../helpers/fakes';

const newKey = () => (ssh2.utils.parseKey(ssh2.utils.generateKeyPairSync('ed25519').public) as ParsedKey).getPublicSSH();
const entry = (key: Buffer, revoked = false): KnownHostEntry =>
  ({ revoked, hosts: 'example.com', keyType: keyTypeOfBlob(key)!, key, line: 1 });
const known = (entries: KnownHostEntry[]): KnownHostsSource => ({ lookup: async () => entries });

function setup(opts: { choices?: (string | undefined)[]; knownHosts?: KnownHostsSource } = {}) {
  const store = new MemoryHostKeys();
  const prompter = new ScriptedPrompter([], opts.choices ?? []);
  const logger = new MemoryLogger();
  const v = new HostKeyVerifier(store, opts.knownHosts ?? NO_KNOWN_HOSTS, prompter, logger);
  return { store, prompter, logger, v };
}

describe('fingerprints', () => {
  it('OpenSSH SHA256 format without padding; hostId lowercased', () => {
    const k = newKey();
    const fp = fingerprintOf(k);
    expect(fp).toBe(`SHA256:${createHash('sha256').update(k).digest('base64').replace(/=+$/, '')}`);
    expect(fp).not.toContain('=');
    expect(hostIdOf('Example.COM', 2222)).toBe('example.com:2222');
  });
});

describe('HostKeyVerifier', () => {
  it('first connection asks; trust stores the key; next time no question', async () => {
    const k = newKey();
    const { store, prompter, v } = setup({ choices: [TRUST_FIRST] });
    const id = await v.verify('Example.com', 22, k);
    expect(id).toMatchObject({ hostId: 'example.com:22', fingerprint: fingerprintOf(k), keyType: 'ssh-ed25519', source: 'accepted' });
    expect(prompter.asked).toHaveLength(1);
    expect(prompter.asked[0]).toContain('First connection to example.com:22');
    expect(prompter.asked[0]).toContain(fingerprintOf(k));
    expect(prompter.asked[0]).toContain('(ssh-ed25519)');
    expect(prompter.asked[0]).toMatch(/Trust and connect\|Cancel$/);
    expect(await store.get('example.com:22')).toBe(fingerprintOf(k));

    // New verifier (new session), same store: silent.
    const again = new HostKeyVerifier(store, NO_KNOWN_HOSTS, prompter, new MemoryLogger());
    expect((await again.verify('example.com', 22, k)).source).toBe('saved');
    expect(prompter.asked).toHaveLength(1);
  });

  it('first connection cancelled -> HostKeyError CANCELLED, nothing stored', async () => {
    const { store, v } = setup({ choices: [CANCEL] });
    const err = await v.verify('example.com', 22, newKey()).catch((e) => e);
    expect(err).toBeInstanceOf(HostKeyError);
    expect(err).toMatchObject({ code: 'CANCELLED', problem: 'unknown' });
    expect(await store.list()).toEqual([]);
  });

  it('dismissed dialog (undefined) counts as cancel', async () => {
    const { v } = setup({ choices: [undefined] });
    await expect(v.verify('example.com', 22, newKey())).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('changed key: warns with both fingerprints, Cancel first; cancel keeps the old key', async () => {
    const old = newKey();
    const now = newKey();
    const { store, prompter, logger, v } = setup({ choices: [CANCEL] });
    await store.set('example.com:22', fingerprintOf(old));
    const err = await v.verify('example.com', 22, now).catch((e) => e);
    expect(err).toBeInstanceOf(HostKeyError);
    expect(err).toMatchObject({ code: 'CANCELLED', problem: 'changed', previous: fingerprintOf(old), fingerprint: fingerprintOf(now) });
    expect(err.message).toContain('has changed');
    const q = prompter.asked[0];
    expect(q).toContain('identity of example.com:22 has changed');
    expect(q).toContain('intercepting');
    expect(q).toContain(fingerprintOf(old));
    expect(q).toContain(fingerprintOf(now));
    expect(q).toMatch(/Cancel\|Trust the new key$/);
    expect(await store.get('example.com:22')).toBe(fingerprintOf(old));
    expect(logger.lines.some((l) => l.startsWith('warn') && l.includes('changed'))).toBe(true);
  });

  it('changed key: trust the new key replaces it', async () => {
    const now = newKey();
    const { store, v } = setup({ choices: [TRUST_NEW] });
    await store.set('example.com:22', fingerprintOf(newKey()));
    expect((await v.verify('example.com', 22, now)).source).toBe('accepted');
    expect(await store.get('example.com:22')).toBe(fingerprintOf(now));
  });

  it('known_hosts match connects silently and stores nothing', async () => {
    const k = newKey();
    const { store, prompter, v } = setup({ knownHosts: known([entry(newKey()), entry(k)]) });
    expect((await v.verify('example.com', 22, k)).source).toBe('known_hosts');
    expect(prompter.asked).toEqual([]);
    expect(await store.list()).toEqual([]);
  });

  it('known_hosts has a different key of the same type -> treated as changed', async () => {
    const listed = newKey();
    const { prompter, v } = setup({ knownHosts: known([entry(listed)]), choices: [CANCEL] });
    const err = await v.verify('example.com', 22, newKey()).catch((e) => e);
    expect(err).toMatchObject({ problem: 'changed', previous: fingerprintOf(listed) });
    expect(prompter.asked[0]).toContain(fingerprintOf(listed));
  });

  it('known_hosts with only other key types is no record: first-time question', async () => {
    const other: KnownHostEntry = { ...entry(newKey()), keyType: 'ssh-rsa' };
    const { prompter, v } = setup({ knownHosts: known([other]), choices: [TRUST_FIRST] });
    await v.verify('example.com', 22, newKey());
    expect(prompter.asked[0]).toContain('First connection');
  });

  it('@revoked key is refused without a question, even if saved', async () => {
    const k = newKey();
    const { store, prompter, v } = setup({ knownHosts: known([entry(k, true)]), choices: [TRUST_NEW] });
    await store.set('example.com:22', fingerprintOf(k));
    const err = await v.verify('example.com', 22, k).catch((e) => e);
    expect(err).toMatchObject({ code: 'CANCELLED', problem: 'revoked' });
    expect(prompter.asked).toEqual([]);
  });

  it('parallel connects to one server share one question', async () => {
    const k = newKey();
    let release!: (v: string) => void;
    let asks = 0;
    const slow: Prompter = {
      askSecret: async () => undefined,
      choose: () => { asks++; return new Promise<string>((r) => { release = r; }); },
    };
    const v = new HostKeyVerifier(new MemoryHostKeys(), NO_KNOWN_HOSTS, slow, new MemoryLogger());
    const paused: string[] = [];
    const a = v.verify('example.com', 22, k, { beforePrompt: () => paused.push('a') });
    const b = v.verify('example.com', 22, k, { beforePrompt: () => paused.push('b') });
    await new Promise((r) => setTimeout(r, 10));
    expect(asks).toBe(1);
    release(TRUST_FIRST);
    expect((await a).source).toBe('accepted');
    expect((await b).source).toBe('accepted');
    expect(paused.sort()).toEqual(['a', 'b']);
    // Later connects in the session: no question.
    expect((await v.verify('example.com', 22, k)).source).toBe('saved');
    expect(asks).toBe(1);
  });

  it('parallel connects share a cancel too; a later connect asks again', async () => {
    const k = newKey();
    const { prompter, v } = setup({ choices: [CANCEL, TRUST_FIRST] });
    const [a, b] = await Promise.allSettled([v.verify('example.com', 22, k), v.verify('example.com', 22, k)]);
    expect(a.status).toBe('rejected');
    expect(b.status).toBe('rejected');
    expect(prompter.asked).toHaveLength(1);
    expect((await v.verify('example.com', 22, k)).source).toBe('accepted');
    expect(prompter.asked).toHaveLength(2);
  });

  it('hops are separate servers: each is checked under its own host:port', async () => {
    const hopKey = newKey();
    const targetKey = newKey();
    const { store, prompter, v } = setup({ choices: [TRUST_FIRST, TRUST_FIRST] });
    await v.verify('jump.example.com', 22, hopKey);
    await v.verify('10.0.0.5', 2222, targetKey);
    expect(prompter.asked[0]).toContain('jump.example.com:22');
    expect(prompter.asked[1]).toContain('10.0.0.5:2222');
    expect(await store.get('jump.example.com:22')).toBe(fingerprintOf(hopKey));
    expect(await store.get('10.0.0.5:2222')).toBe(fingerprintOf(targetKey));
  });

  it('forget clears the store and the session answer', async () => {
    const k = newKey();
    const { store, prompter, v } = setup({ choices: [TRUST_FIRST, CANCEL] });
    await v.verify('example.com', 22, k);
    await v.forget('example.com:22');
    expect(await store.get('example.com:22')).toBeUndefined();
    await expect(v.verify('example.com', 22, k)).rejects.toMatchObject({ problem: 'unknown' });
    expect(prompter.asked).toHaveLength(2);
  });

  it('a store that fails to save still trusts for this session, with a warning', async () => {
    const k = newKey();
    const store = new MemoryHostKeys();
    store.set = async () => { throw new Error('disk full'); };
    const logger = new MemoryLogger();
    const prompter = new ScriptedPrompter([], [TRUST_FIRST]);
    const v = new HostKeyVerifier(store, NO_KNOWN_HOSTS, prompter, logger);
    await v.verify('example.com', 22, k);
    expect((await v.verify('example.com', 22, k)).source).toBe('saved');
    expect(logger.lines.some((l) => l.includes('Could not save'))).toBe(true);
  });
});
