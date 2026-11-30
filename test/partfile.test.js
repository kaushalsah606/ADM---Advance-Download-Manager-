'use strict';
// Unfinished-file extension setting, and the free-disk-space check.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Manager, normalizeSettings } = require('../src/manager');
const { sanitizePartExt } = require('../src/download');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-part-'));
const DATA = crypto.randomBytes(2 * 1024 * 1024);
const mk = (name, s = {}) => { const m = new Manager({ dataDir: path.join(tmp, name, 'data') }).load(); m.setSettings({ minSplitBytes: 64 * 1024, rampMs: 30, ...s }); return m; };
const waitFor = (m, id, pred, ms = 30000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout; ' + JSON.stringify(m.view(m.get(id))))), ms);
  const check = () => { const v = m.view(m.get(id)); if (pred(v)) { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});
const done = (m, id) => waitFor(m, id, x => x.status === 'complete' || x.status === 'error');

const HUGE = 2 ** 50; // 1 PiB, a size no disk has room for
const origin = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x').pathname;
  const r = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const total = u === '/huge' ? HUGE : DATA.length;
  const s = r ? +r[1] : 0, e = r && r[2] ? Math.min(+r[2], total - 1) : total - 1;
  const len = Math.min(e - s + 1, DATA.length);
  const slow = u === '/slow';
  const h = { 'Content-Length': r ? e - s + 1 : total, 'Accept-Ranges': 'bytes' };
  if (r) h['Content-Range'] = `bytes ${s}-${e}/${total}`;
  res.writeHead(r ? 206 : 200, h);
  if (u === '/huge') return res.end(r && e === s ? DATA.subarray(0, 1) : undefined);
  let off = 0;
  const body = DATA.subarray(s, s + len);
  const pump = () => { if (res.destroyed) return; res.write(body.subarray(off, off + 16384)); off += 16384; off >= body.length ? res.end() : setTimeout(pump, slow ? 20 : 0); };
  pump();
});
let base;
test.before(async () => { await new Promise(r => origin.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${origin.address().port}`; });
test.after(() => { origin.closeAllConnections?.(); origin.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

test('sanitizePartExt accepts ".part"-style extensions only', () => {
  assert.strictEqual(sanitizePartExt('.tmp'), '.tmp');
  assert.strictEqual(sanitizePartExt(' .my-part_1 '), '.my-part_1');
  for (const bad of ['', 'part', '.', '..', '.a/b', '.a b', '.x'.repeat(20), null, undefined, '.é']) assert.strictEqual(sanitizePartExt(bad), '.part', String(bad));
  assert.strictEqual(normalizeSettings({ partExtension: 'bad!' }).partExtension, '.part');
  assert.strictEqual(normalizeSettings({}).checkDiskSpace, true);
});

test('the unfinished file carries the configured extension and is renamed when done', async () => {
  const m = mk('ext', { partExtension: '.tmp', maxConnections: 2 });
  const out = path.join(tmp, 'ext', 'o');
  const v = m.add({ url: base + '/slow', saveDir: out, queue: null, startNow: true });
  const seen = await waitFor(m, v.id, x => x.done > 100 * 1024);
  assert.ok(fs.existsSync(path.join(out, seen.fileName + '.tmp')), 'part file next to the destination with the chosen extension');
  assert.ok(!fs.existsSync(path.join(out, seen.fileName + '.part')));
  const d = await done(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.deepStrictEqual(fs.readdirSync(out), [d.fileName]);
  await m.shutdown();
});

test('a download started before a setting change keeps its own extension when resumed', async () => {
  const dataDir = path.join(tmp, 'keep', 'data');
  let m = mk('keep', { partExtension: '.aaa', maxConnections: 2 });
  const out = path.join(tmp, 'keep', 'o');
  const v = m.add({ url: base + '/slow', saveDir: out, queue: null, startNow: true });
  const seen = await waitFor(m, v.id, x => x.done > 100 * 1024);
  await m.stop(v.id);
  await m.shutdown();
  m = new Manager({ dataDir }).load();
  m.setSettings({ minSplitBytes: 64 * 1024, rampMs: 30, partExtension: '.bbb' });
  m.start(v.id);
  const d = await done(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.strictEqual(m.get(v.id).rec.partExt, '.aaa');
  assert.strictEqual(fs.statSync(path.join(out, seen.fileName)).size, DATA.length);
  await m.shutdown();
});

test('a file that cannot fit on the disk fails at once with a clear message; the check can be switched off', async () => {
  let m = mk('space');
  let v = m.add({ url: base + '/huge', saveDir: path.join(tmp, 'space', 'o'), queue: null, startNow: true });
  let d = await done(m, v.id);
  assert.strictEqual(d.status, 'error');
  assert.match(d.error, /Not enough free disk space/);
  assert.ok(!fs.existsSync(path.join(tmp, 'space', 'o', d.fileName + '.part')), 'nothing was allocated');
  await m.shutdown();
  m = mk('space2', { checkDiskSpace: false });
  v = m.add({ url: base + '/huge', saveDir: path.join(tmp, 'space2', 'o'), queue: null, startNow: true });
  d = await waitFor(m, v.id, x => x.status === 'error' || x.status === 'downloading');
  assert.doesNotMatch(d.error || '', /Not enough free disk space/);
  await m.stop(v.id); await m.shutdown();
});
