import { describe, expect, it } from 'vitest';
import { SecretResolver } from '../../../src/config/SecretResolver';
import { makeConfig } from '../../helpers/config';
import { MemorySecrets, ScriptedPrompter } from '../../helpers/fakes';

describe('SecretResolver', () => {
  it('names secrets by config, profile and kind', () => {
    expect(SecretResolver.secretName(makeConfig({ name: 'site' }), 'password')).toBe('sftp:site:default:password');
    expect(SecretResolver.secretName(makeConfig({ name: 'site', profile: 'live' }), 'passphrase')).toBe('sftp:site:live:passphrase');
  });

  it('returns plain values and undefined as they are', async () => {
    const r = new SecretResolver(new MemorySecrets(), new ScriptedPrompter());
    expect(await r.password(makeConfig({ password: 'pw' }))).toBe('pw');
    expect(await r.password(makeConfig())).toBeUndefined();
    expect(await r.passphrase(makeConfig({ passphrase: 'pp' }))).toBe('pp');
    expect(await r.passphrase(makeConfig({ passphrase: false }))).toBeUndefined();
  });

  it('reads secret: values from the store without asking', async () => {
    const store = new MemorySecrets();
    store.map.set('mine', 's3cret');
    const p = new ScriptedPrompter();
    expect(await new SecretResolver(store, p).password(makeConfig({ password: 'secret:mine' }))).toBe('s3cret');
    expect(p.asked).toEqual([]);
  });

  it('asks when the secret is missing and remembers on request', async () => {
    const store = new MemorySecrets();
    const p = new ScriptedPrompter(['typed'], ['Remember']);
    const r = new SecretResolver(store, p);
    expect(await r.password(makeConfig({ password: 'secret:mine' }))).toBe('typed');
    expect(store.map.get('mine')).toBe('typed');
    expect(p.asked[1]).toMatch(/^choose:Remember/);
  });

  it('keeps a not-remembered value for the session only', async () => {
    const store = new MemorySecrets();
    const p = new ScriptedPrompter(['typed'], ['Not now']);
    const r = new SecretResolver(store, p);
    const cfg = makeConfig({ password: 'secret:mine' });
    expect(await r.password(cfg)).toBe('typed');
    expect(store.map.size).toBe(0);
    expect(await r.password(cfg)).toBe('typed');
    expect(p.asked).toHaveLength(2);
  });

  it('returns undefined when the user cancels', async () => {
    const r = new SecretResolver(new MemorySecrets(), new ScriptedPrompter([undefined]));
    expect(await r.password(makeConfig({ password: 'secret:x' }))).toBeUndefined();
  });

  it('asks for passphrase true and stores it under secretName', async () => {
    const store = new MemorySecrets();
    const cfg = makeConfig({ name: 'site', profile: 'live', passphrase: true });
    const r = new SecretResolver(store, new ScriptedPrompter(['pp'], ['Remember']));
    expect(await r.passphrase(cfg)).toBe('pp');
    expect(store.map.get('sftp:site:live:passphrase')).toBe('pp');
    const again = new SecretResolver(store, new ScriptedPrompter());
    expect(await again.passphrase(cfg)).toBe('pp');
  });

  it('forget removes stored and session values', async () => {
    const store = new MemorySecrets();
    store.map.set('mine', 'a');
    store.map.set('sftp:site:default:passphrase', 'b');
    store.map.set('other', 'c');
    const cfg = makeConfig({ name: 'site', password: 'secret:mine', passphrase: true });
    const p = new ScriptedPrompter(['new'], ['Not now']);
    const r = new SecretResolver(store, p);
    await r.forget(cfg);
    expect([...store.map.keys()]).toEqual(['other']);
    expect(await r.password(cfg)).toBe('new');
  });
});

describe('SecretResolver slots and change', () => {
  it('lists the saved secrets a config reads, including hops and passphrase:true', () => {
    const cfg = makeConfig({
      name: 'site',
      profile: 'live',
      password: 'secret:site-pw',
      passphrase: true,
      hop: [{ host: 'jump1', password: 'secret:jump-pw' }, { host: 'jump2', password: 'plain' }],
    });
    expect(SecretResolver.slots(cfg)).toEqual([
      { name: 'site-pw', label: 'Password' },
      { name: 'sftp:site:live:passphrase', label: 'Key passphrase' },
      { name: 'jump-pw', label: 'Password of jump host 1 (jump1)' },
    ]);
  });

  it('a plain or missing password is not a saved secret', () => {
    expect(SecretResolver.slots(makeConfig({ password: 'plain' }))).toEqual([]);
    expect(SecretResolver.slots(makeConfig({ password: undefined }))).toEqual([]);
  });

  it('change replaces the stored value and the next connection uses it', async () => {
    const store = new MemorySecrets();
    await store.set('site-pw', 'old');
    const r = new SecretResolver(store, new ScriptedPrompter());
    const cfg = makeConfig({ password: 'secret:site-pw' });
    expect(await r.password(cfg)).toBe('old');
    await r.change('site-pw', 'new');
    expect(await r.password(cfg)).toBe('new');
  });

  it('change also replaces a value only kept for this session', async () => {
    const store = new MemorySecrets();
    const r = new SecretResolver(store, new ScriptedPrompter(['typed'], ['Not now']));
    const cfg = makeConfig({ password: 'secret:x' });
    expect(await r.password(cfg)).toBe('typed');
    await r.change('x', 'new');
    expect(await r.password(cfg)).toBe('new');
  });
});
