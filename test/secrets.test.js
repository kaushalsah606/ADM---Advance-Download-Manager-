'use strict';
// Passwords and keys kept in the system's password store instead of the settings file: what is moved, migration of
// an old settings file, a store that fails, switching to the file and back; and (on Windows) the real Credential Manager.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../src/secrets');
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-secrets-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const PW = ['hunter2-site', 'proxy-pw', 'socks-pw', 'debrid-key-123', 'debrid-pw', 'dial-pw', 'rule-proxy-pw'];
const fill = m => m.setSettings({
  siteLogins: [{ pattern: '*.example.com', user: 'ann', pass: PW[0] }, { pattern: 'files.test', user: 'bob', pass: '' }],
  proxy: { ...m.settings.proxy, http: { host: 'p', port: 8080, user: 'u', pass: PW[1] }, socks: { host: 's', port: 1080, user: 'u', pass: PW[2], version: 5 } },
  debrid: { ...m.settings.debrid, service: 'realdebrid', apiKey: PW[3], password: PW[4] },
  dialup: { ...m.settings.dialup, pass: PW[5] },
  siteRules: [{ pattern: 'cdn.test', proxy: 'http://x:1', proxyUser: 'r', proxyPass: PW[6] }],
});
const fileText = dir => fs.readFileSync(path.join(dir, 'state.json'), 'utf8');

test('split / join: every secret is taken out and put back by its place (list entries by pattern and user)', () => {
  const st = { proxy: { http: { pass: 'a' }, https: { pass: '' } }, debrid: { apiKey: 'k' }, siteLogins: [{ pattern: 'x', user: 'u', pass: 'p' }, { pattern: 'y', user: 'v', pass: 'q' }] };
  const { clean, secrets } = S.split(st);
  assert.strictEqual(JSON.stringify(clean).includes('"a"') || JSON.stringify(clean).includes('"p"'), false);
  assert.strictEqual(st.proxy.http.pass, 'a', 'the settings in memory are untouched');
  clean.siteLogins.reverse(); // order changed: still matched
  const back = S.join(clean, secrets);
  assert.deepStrictEqual(back.siteLogins.map(x => x.pass), ['q', 'p']);
  assert.strictEqual(back.proxy.http.pass, 'a'); assert.strictEqual(back.debrid.apiKey, 'k');
});

test('the settings file holds no password; a new start reads them back from the store', async () => {
  const dir = path.join(tmp, 'a'), store = S.memoryBackend();
  const m = new Manager({ dataDir: dir, secretBackend: store }).load();
  fill(m); m.saveNow(); await m.flushSecrets();
  const text = fileText(dir);
  for (const p of PW) assert.ok(!text.includes(p), 'not in the file: ' + p);
  assert.ok(JSON.parse(text).secretId, 'the file points at its entry in the store');
  assert.strictEqual(store.map.size, 1);
  for (const p of PW) assert.ok([...store.map.values()][0].includes(p), 'in the store: ' + p);
  assert.deepStrictEqual(m.secretStatus().inStore, true);
  await m.shutdown();
  const m2 = new Manager({ dataDir: dir, secretBackend: store }).load();
  assert.strictEqual(m2.settings.siteLogins[0].pass, PW[0]);
  assert.strictEqual(m2.settings.proxy.socks.pass, PW[2]);
  assert.strictEqual(m2.settings.debrid.apiKey, PW[3]);
  assert.strictEqual(m2.settings.siteRules[0].proxyPass, PW[6]);
  // a password that was cleared stays cleared
  m2.setSettings({ dialup: { ...m2.settings.dialup, pass: '' } }); await m2.flushSecrets(); await m2.shutdown();
  const m3 = new Manager({ dataDir: dir, secretBackend: store }).load();
  assert.strictEqual(m3.settings.dialup.pass, '');
  await m3.shutdown();
});

test('an old settings file with plain passwords is moved into the store on the first start', async () => {
  const dir = path.join(tmp, 'b');
  const old = new Manager({ dataDir: dir, secretBackend: null }); // the file only (tests default to it)
  old.load(); fill(old); old.saveNow(); await old.shutdown();
  assert.ok(fileText(dir).includes(PW[0]), 'the old file has them in plain text');
  const store = S.memoryBackend();
  const m = new Manager({ dataDir: dir, secretBackend: store }).load();
  await m.flushSecrets();
  for (const p of PW) assert.ok(!fileText(dir).includes(p), 'gone from the file: ' + p);
  assert.strictEqual(m.settings.siteLogins[0].pass, PW[0], 'still known');
  await m.shutdown();
});

test('a store that can\'t be read or written: the passwords are never lost, they stay in the file', async () => {
  const dir = path.join(tmp, 'c'), good = S.memoryBackend();
  const m = new Manager({ dataDir: dir, secretBackend: good }).load(); fill(m); m.saveNow(); await m.shutdown();
  // unreadable at start: nothing in the store is changed; a password set now goes to the file
  const locked = { ...good, label: 'locked', readSync: () => { throw new Error('keyring locked'); }, write: async () => { throw new Error('should not write'); } };
  const m2 = new Manager({ dataDir: dir, secretBackend: locked }).load();
  assert.strictEqual(m2.secretStatus().ok, false);
  m2.setSettings({ siteLogins: [...m2.settings.siteLogins, { pattern: 'new.test', user: 'n', pass: 'brand-new-pw' }] });
  await m2.shutdown();
  assert.ok(fileText(dir).includes('brand-new-pw'));
  const m3 = new Manager({ dataDir: dir, secretBackend: good }).load(); // the store works again: both are known
  assert.strictEqual(m3.settings.siteLogins[0].pass, PW[0]);
  assert.strictEqual(m3.settings.siteLogins.find(x => x.pattern === 'new.test').pass, 'brand-new-pw');
  await m3.flushSecrets(); await new Promise(r => setTimeout(r, 1700)); await m3.flushSecrets(); // its next save moves the new one in
  m3.saveNow(); await m3.flushSecrets();
  assert.ok(!fileText(dir).includes('brand-new-pw'));
  await m3.shutdown();
  // writing fails: the file gets them back at once
  const dir2 = path.join(tmp, 'd');
  const broken = { ...S.memoryBackend(), label: 'broken', write: async () => { throw new Error('no secret service'); } };
  const m4 = new Manager({ dataDir: dir2, secretBackend: broken }).load(); fill(m4); await m4.flushSecrets();
  assert.ok(fileText(dir2).includes(PW[0]), 'kept in the file after the failed write');
  assert.strictEqual(m4.secretStatus().ok, false);
  await m4.shutdown();
});

test('choosing "the settings file" moves them back and clears the store; choosing the store again moves them in', async () => {
  const dir = path.join(tmp, 'e'), store = S.memoryBackend();
  const m = new Manager({ dataDir: dir, secretBackend: store }).load(); fill(m); await m.flushSecrets();
  assert.strictEqual(store.map.size, 1);
  m.setSettings({ secretStore: 'file' }); await new Promise(r => setTimeout(r, 50));
  assert.ok(fileText(dir).includes(PW[3])); assert.strictEqual(store.map.size, 0);
  m.setSettings({ secretStore: 'system' }); await m.flushSecrets();
  assert.ok(!fileText(dir).includes(PW[3])); assert.strictEqual(store.map.size, 1);
  await m.shutdown();
});

test('Windows Credential Manager: write, read back (big, quotes, non-ASCII), shrink, remove', { skip: process.platform !== 'win32' }, async () => {
  const b = S.backends.wincred, id = 'adm-test-' + process.pid + '-' + Date.now();
  try {
    assert.strictEqual(b.readSync(id), null);
    const big = JSON.stringify({ a: 'pässwörd "q" \'s\' $env:X `t` 密码', long: 'x'.repeat(6000) });
    await b.write(id, big);
    assert.strictEqual(b.readSync(id), big);
    await b.write(id, '{"small":1}');
    assert.strictEqual(b.readSync(id), '{"small":1}');
  } finally { await b.remove(id); }
  assert.strictEqual(b.readSync(id), null);
});
