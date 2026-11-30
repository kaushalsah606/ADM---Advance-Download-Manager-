'use strict';
// Click'n'Load: link sites send their links (plain, or AES-encrypted with the key in a script that is never run) to 127.0.0.1;
// a site is asked about once (allow once / always / block), and the links open in the link list, never straight away.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cnl = require('../src/clicknload');
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-cnl-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

/** What a link site sends: the links encrypted with AES-128-CBC (key = IV), the key inside a little script. */
function encrypted(links, keyHex = '31323334353637383930393837363534') {
  const key = Buffer.from(keyHex, 'hex');
  let plain = Buffer.from(links.join('\r\n'));
  plain = Buffer.concat([plain, Buffer.alloc((16 - plain.length % 16) % 16)]);
  const c = crypto.createCipheriv('aes-128-cbc', key, key); c.setAutoPadding(false);
  return { crypted: Buffer.concat([c.update(plain), c.final()]).toString('base64'), jk: `function f(){ return '${keyHex}'; }` };
}
const post = (port, p, form, site = 'https://links.example/folder/1') => fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: new URL(site).origin, Referer: site }, body: new URLSearchParams(form).toString() });

test('the encrypted form is decrypted with the key read out of the script (the script itself is never run)', () => {
  const e = encrypted(['https://host.example/a.part1.rar', 'https://host.example/a.part2.rar']);
  assert.deepStrictEqual(cnl.decrypt(e.crypted, e.jk), ['https://host.example/a.part1.rar', 'https://host.example/a.part2.rar']);
  assert.strictEqual(cnl.keyOf('function f(){ require("child_process").exec("calc"); }'), null, 'no key: nothing is evaluated');
  assert.deepStrictEqual(cnl.linksOf('javascript:alert(1)\nhttps://ok.example/x\nfile:///c:/x'), ['https://ok.example/x']);
});

test('a site is asked about first; "Always allow" opens its next links at once; "Block" drops them for good', async () => {
  const m = new Manager({ dataDir: path.join(tmp, 'm', 'data') }).load();
  const asks = [], shows = [];
  m.on('cnl-ask', x => asks.push(x)); m.on('collect', x => shows.push(x));
  const c = await m.startClickNLoad({ port: 0 });
  assert.ok(c && c.port > 0);
  const check = await (await fetch(`http://127.0.0.1:${c.port}/jdcheck.js`)).text();
  assert.match(check, /jdownloader=true/, 'answers like a download manager');

  const e = encrypted(['https://host.example/show.part1.rar', 'https://host.example/show.part2.rar']);
  const r = await post(c.port, '/flash/addcrypted2', { ...e, passwords: 'pw123', source: 'https://links.example/folder/1', package: 'My Show' });
  assert.strictEqual((await r.text()).trim(), 'success');
  await new Promise(res => setTimeout(res, 50));
  assert.strictEqual(asks.length, 1, 'asked first');
  assert.strictEqual(shows.length, 0, 'nothing shown before the answer');
  assert.strictEqual(asks[0].site, 'links.example');
  const col = m.collection(asks[0].id);
  assert.strictEqual(col.password, 'pw123', 'the password comes along for the archive');
  assert.strictEqual(col.title, 'My Show');
  assert.deepStrictEqual(col.packages.map(p => p.name), ['show']);
  m.clickNLoadAnswer(asks[0].id, { allow: true, remember: true });
  assert.strictEqual(shows.length, 1, 'shown after "Always allow"');
  assert.ok([...m.downloads.values()].length === 0, 'nothing is downloaded by itself');

  await post(c.port, '/flash/add', { urls: 'https://host.example/next.zip\nhttps://host.example/more.zip' });
  await new Promise(res => setTimeout(res, 50));
  assert.strictEqual(asks.length, 1, 'not asked again');
  assert.strictEqual(shows.length, 2, 'shown at once');

  await post(c.port, '/flash/add', { urls: 'https://host.example/x.zip' }, 'https://spam.example/');
  await new Promise(res => setTimeout(res, 50));
  m.clickNLoadAnswer(asks[1].id, { allow: false, remember: true });
  await post(c.port, '/flash/add', { urls: 'https://host.example/y.zip' }, 'https://spam.example/');
  await new Promise(res => setTimeout(res, 50));
  assert.strictEqual(asks.length, 2, 'a blocked site is not asked again');
  assert.strictEqual(shows.length, 2, 'and its links never show');
  assert.deepStrictEqual(m.settings.clickNLoadSites.map(s => [s.host, s.allow]), [['links.example', true], ['spam.example', false]]);

  const bad = await post(c.port, '/flash/addcrypted2', { crypted: 'not-base64!', jk: 'nothing' });
  assert.strictEqual(bad.status, 400);
  await m.shutdown();
});

test('a port another program already uses (JDownloader) is not an error', async () => {
  const net = require('net');
  const busy = net.createServer(); await new Promise(r => busy.listen(0, '127.0.0.1', r));
  const r = await cnl.start(() => {}, { port: busy.address().port });
  assert.strictEqual(r.port, 0);
  assert.match(r.error, /already uses port/);
  busy.close();
});
