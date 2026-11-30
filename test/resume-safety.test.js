'use strict';
// Resume safety: the file changing on the server while we download it, and a server that stops honouring Range requests.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-resume-'));
const A = crypto.randomBytes(3 * 1024 * 1024);
const B = crypto.randomBytes(3 * 1024 * 1024); // same size, different content
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const mk = (name, s = {}) => { const m = new Manager({ dataDir: path.join(tmp, name, 'data') }).load(); m.setSettings({ minSplitBytes: 64 * 1024, rampMs: 30, smartSplit: false, ...s }); return m; }; // several requests per file: a small local file is split anyway
const done = (m, id, ms = 30000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout; ' + JSON.stringify(m.view(m.get(id))))), ms);
  const check = () => { const v = m.view(m.get(id)); if (v.status === 'complete' || v.status === 'error') { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});

// per-path behaviour: the probe (Range: bytes=0-0) always sees version A; later requests see what `after` says
const hits = {};
const origin = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x').pathname;
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const n = hits[u] = (hits[u] || 0) + 1;
  const probe = range && range[1] === '0' && range[2] === '0';
  const useB = !probe && n > 1 && u === '/changed';
  const DATA = useB ? B : A;
  const etag = u === '/changed' ? (useB ? '"v2"' : '"v1"') : '"x"';
  if (u === '/norange' && !probe && n > 1) { // resume support disappears after the probe: plain 200 with the whole file
    res.writeHead(200, { 'Content-Length': DATA.length, ETag: etag });
    return res.end(DATA);
  }
  const s = range ? +range[1] : 0, e = range && range[2] ? Math.min(+range[2], DATA.length - 1) : DATA.length - 1;
  const body = DATA.subarray(s, e + 1);
  const h = { 'Content-Length': body.length, 'Accept-Ranges': 'bytes', ETag: etag };
  if (range) h['Content-Range'] = `bytes ${s}-${e}/${DATA.length}`;
  res.writeHead(range ? 206 : 200, h);
  res.end(body);
});
let base;
test.before(async () => { await new Promise(r => origin.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${origin.address().port}`; });
test.after(() => { origin.closeAllConnections?.(); origin.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

test('the file is replaced on the server while downloading: restarted, final file is the new one', async () => {
  const m = mk('changed', { maxConnections: 4 });
  const v = m.add({ url: base + '/changed', saveDir: path.join(tmp, 'changed', 'o'), queue: null, startNow: true });
  const d = await done(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.strictEqual(sha(fs.readFileSync(path.join(d.saveDir, d.fileName))), sha(B), 'must be the complete NEW file, not a mix');
  assert.ok(m.get(v.id).rec.changeRestarts >= 1);
  assert.match(m.view(m.get(v.id)).warning || '', /changed on the server/i);
  await m.shutdown();
});

test('the server stops honouring Range requests: the file is still downloaded (as one stream)', async () => {
  const m = mk('norange', { maxConnections: 4 });
  const v = m.add({ url: base + '/norange', saveDir: path.join(tmp, 'norange', 'o'), queue: null, startNow: true });
  const d = await done(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.strictEqual(sha(fs.readFileSync(path.join(d.saveDir, d.fileName))), sha(A));
  assert.strictEqual(m.get(v.id).rec.noRange, true);
  assert.match(m.view(m.get(v.id)).warning || '', /no longer supports resuming/i);
  await m.shutdown();
});

test('an unchanged file is not restarted (strong validators agree)', async () => {
  const m = mk('same', { maxConnections: 4 });
  const v = m.add({ url: base + '/same', saveDir: path.join(tmp, 'same', 'o'), queue: null, startNow: true });
  const d = await done(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.ok(!m.get(v.id).rec.changeRestarts);
  assert.strictEqual(sha(fs.readFileSync(path.join(d.saveDir, d.fileName))), sha(A));
  await m.shutdown();
});
