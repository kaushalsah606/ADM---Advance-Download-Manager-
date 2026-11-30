'use strict';
// Metalink: parsing (v4 and v3), mirrors (fail-over and spreading), checksum verification.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const ml = require('../src/metalink');
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'advance-download-manager-metalink-'));
const DATA = crypto.randomBytes(1024 * 1024);
const SHA = crypto.createHash('sha256').update(DATA).digest('hex');
const mk = name => { const m = new Manager({ dataDir: path.join(tmp, name, 'data') }).load(); m.setSettings({ minSplitBytes: 64 * 1024, rampMs: 30, smartSplit: false }); return m; }; // the tests count connections: a small local file is split anyway
const waitDone = (m, id, ms = 30000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout; ' + JSON.stringify(m.view(m.get(id))))), ms);
  const check = () => { const v = m.view(m.get(id)); if (v.status === 'complete' || v.status === 'error') { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});

test('parses Metalink 4 and Metalink 3, best mirror first, strongest hash', () => {
  const v4 = `<?xml version="1.0"?><metalink xmlns="urn:ietf:params:xml:ns:metalink">
    <file name="dir/a.bin"><size>10</size><hash type="md5">AA</hash><hash type="sha-256">${'ab'.repeat(32)}</hash>
      <url priority="2">http://m2/a.bin</url><url priority="1">http://m1/a.bin?x=1&amp;y=2</url><url>magnet:?xt=urn:btih:abc</url></file></metalink>`;
  const f = ml.parse(v4);
  assert.strictEqual(f.length, 1);
  assert.strictEqual(f[0].name, 'dir/a.bin');
  assert.strictEqual(f[0].size, 10);
  assert.deepStrictEqual(f[0].hash, { type: 'sha256', value: 'ab'.repeat(32) });
  assert.deepStrictEqual(f[0].urls, ['http://m1/a.bin?x=1&y=2', 'http://m2/a.bin']);
  const v3 = `<metalink version="3.0"><files><file name="b.iso"><size>5</size>
    <verification><hash type="sha1">${'0'.repeat(40)}</hash></verification>
    <resources><url type="http" preference="50">http://low/b.iso</url><url type="ftp" preference="100">ftp://best/b.iso</url><url type="bittorrent">http://x/b.torrent</url></resources>
    </file></files></metalink>`;
  const g = ml.parse(v3);
  assert.strictEqual(g[0].hash.type, 'sha1');
  assert.strictEqual(g[0].urls[0], 'ftp://best/b.iso');
  assert.ok(ml.isMetalinkUrl('http://x/a.meta4') && ml.isMetalinkUrl('http://x/a.metalink?x=1') && !ml.isMetalinkUrl('http://x/a.zip'));
});

let hits, meta, origin, base;
test.before(async () => {
  hits = { good: 0, bad: 0, dead: 0 };
  origin = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/dead') { hits.dead++; res.writeHead(404); return res.end(); }
    if (u.pathname === '/meta.meta4') {
      res.writeHead(200, { 'Content-Type': 'application/metalink4+xml' });
      return res.end(meta);
    }
    const body = u.pathname === '/bad' ? Buffer.alloc(DATA.length, 7) : DATA;
    hits[u.pathname === '/bad' ? 'bad' : 'good']++;
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const s = range ? +range[1] : 0, e = range && range[2] ? Math.min(+range[2], body.length - 1) : body.length - 1;
    const h = { 'Content-Length': e - s + 1, 'Accept-Ranges': 'bytes' };
    if (range) h['Content-Range'] = `bytes ${s}-${e}/${body.length}`;
    res.writeHead(range ? 206 : 200, h);
    res.end(body.subarray(s, e + 1));
  });
  await new Promise(r => origin.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${origin.address().port}`;
});
test.after(() => { origin.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

test('Metalink address: dead first mirror fails over, file is verified', async () => {
  meta = `<metalink xmlns="urn:ietf:params:xml:ns:metalink"><file name="pkg.bin"><size>${DATA.length}</size>
    <hash type="sha-256">${SHA}</hash>
    <url priority="1">${base}/dead</url><url priority="2">${base}/good</url></file></metalink>`;
  const m = mk('failover');
  const [v] = await m.addMetalink({ url: base + '/meta.meta4', saveDir: path.join(tmp, 'out1'), category: 'general', startNow: false });
  assert.strictEqual(v.fileName, 'pkg.bin');
  m.start(v.id);
  const r = await waitDone(m, v.id);
  assert.strictEqual(r.status, 'complete', r.error);
  assert.strictEqual(crypto.createHash('sha256').update(fs.readFileSync(path.join(tmp, 'out1', 'pkg.bin'))).digest('hex'), SHA);
  assert.ok(hits.dead >= 1);
});

test('Metalink address: wrong checksum from a bad mirror is rejected', async () => {
  meta = `<metalink xmlns="urn:ietf:params:xml:ns:metalink"><file name="evil.bin"><size>${DATA.length}</size>
    <hash type="sha-256">${SHA}</hash><url priority="1">${base}/bad</url></file></metalink>`;
  const m = mk('badhash');
  const [v] = await m.addMetalink({ url: base + '/meta.meta4', saveDir: path.join(tmp, 'out2'), category: 'general', startNow: false });
  m.start(v.id);
  const r = await waitDone(m, v.id);
  assert.strictEqual(r.status, 'error');
  assert.match(r.error, /Checksum mismatch/);
  assert.ok(!fs.existsSync(path.join(tmp, 'out2', 'evil.bin')));
});

test('connections are spread over the mirrors', async () => {
  hits.good = 0; hits.bad = 0;
  meta = `<metalink xmlns="urn:ietf:params:xml:ns:metalink"><file name="two.bin"><hash type="sha-256">${SHA}</hash>
    <url priority="1">${base}/good</url><url priority="2">${base}/good2</url></file></metalink>`;
  const seenPaths = new Set();
  origin.on('request', req => seenPaths.add(new URL(req.url, 'http://x').pathname));
  const m = mk('spread');
  const [v] = await m.addMetalink({ url: base + '/meta.meta4', saveDir: path.join(tmp, 'out3'), category: 'general', startNow: false });
  m.start(v.id);
  const r = await waitDone(m, v.id);
  assert.strictEqual(r.status, 'complete', r.error);
  assert.ok(seenPaths.has('/good') && seenPaths.has('/good2'), [...seenPaths].join());
});
