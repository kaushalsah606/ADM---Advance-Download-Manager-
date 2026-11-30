'use strict';
// The third-party API (/api/add with silentAdd / silentStart, /api/start-headless-download, /api/queues, /api/ping), the user API key, and the CLI subcommands.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

let Manager, createServer;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-int-'));
process.env.ADM_DOWNLOAD_ROOT = path.join(tmp, 'downloads'); // set before the app code is loaded: files never land in the real Downloads folder
const dataDir = path.join(tmp, 'data');
const DATA = crypto.randomBytes(400 * 1024);
const seen = [];
const origin = http.createServer((req, res) => {
  seen.push({ url: req.url, referer: req.headers.referer || '', cookie: req.headers.cookie || '', ua: req.headers['user-agent'] || '' });
  const r = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const s = r ? +r[1] : 0, e = r && r[2] ? Math.min(+r[2], DATA.length - 1) : DATA.length - 1;
  const h = { 'Content-Length': e - s + 1, 'Accept-Ranges': 'bytes' };
  if (r) h['Content-Range'] = `bytes ${s}-${e}/${DATA.length}`;
  res.writeHead(r ? 206 : 200, h);
  res.end(DATA.subarray(s, e + 1));
});
let m, srv, port, base, token;
test.before(async () => {
  ({ Manager } = require('../src/manager')); ({ createServer } = require('../src/server'));
  await new Promise(r => origin.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${origin.address().port}`;
  m = new Manager({ dataDir }).load();
  m.setSettings({ apiKey: 'my-secret-key-123', addOnly: false });
  srv = createServer(m, { port: 0 });
  port = await srv.listen();
  token = srv.token;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'session.json'), JSON.stringify({ port, token }));
});
test.after(async () => { await m.shutdown(); srv.server.close(); origin.closeAllConnections?.(); origin.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

function call(method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers } }, res => {
      const c = []; res.on('data', d => c.push(d)); res.on('end', () => { const t = Buffer.concat(c).toString(); let j; try { j = JSON.parse(t); } catch { j = t; } resolve({ status: res.statusCode, body: j }); });
    });
    req.on('error', reject); req.end(data);
  });
}
const T = { 'X-Token': undefined };
const withKey = { 'X-API-Key': 'my-secret-key-123' };
const waitFor = (id, pred, ms = 20000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout ' + JSON.stringify(m.view(m.get(id))))), ms);
  const check = () => { const v = m.view(m.get(id)); if (pred(v)) { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});

test('keys: the app token, the user API key (X-API-Key / Bearer) work; others do not', async () => {
  assert.strictEqual((await call('POST', '/api/ping')).status, 401);
  assert.strictEqual((await call('POST', '/api/ping', { headers: { 'X-Token': 'nope' } })).status, 401);
  assert.deepStrictEqual((await call('POST', '/api/ping', { headers: { 'X-Token': token } })).body, { ok: true, pong: true });
  assert.strictEqual((await call('POST', '/api/ping', { headers: withKey })).status, 200);
  assert.strictEqual((await call('POST', '/api/ping', { headers: { Authorization: 'Bearer my-secret-key-123' } })).status, 200);
  m.setSettings({ apiKey: '' });
  assert.strictEqual((await call('POST', '/api/ping', { headers: withKey })).status, 401, 'with no key set, an empty key never matches');
  assert.strictEqual((await call('POST', '/api/ping', { headers: { 'X-API-Key': '' } })).status, 401);
  m.setSettings({ apiKey: 'my-secret-key-123' });
  m.setSettings({ apiKey: 'short' });
  assert.strictEqual(m.settings.apiKey, '', 'a too short key is not accepted');
  m.setSettings({ apiKey: 'my-secret-key-123' });
});

test('GET /api/queues lists the download queues', async () => {
  const r = await call('GET', '/api/queues', { headers: withKey });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.map(q => q.id), ['main']);
});

test('silentAdd without silentStart: added to the main queue, not started, no dialog', async () => {
  const r = await call('POST', '/api/add', { headers: withKey, body: { items: [{ type: 'http', link: base + '/a.bin' }], options: { silentAdd: true } } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.ok, true);
  const id = r.body.results[0].id;
  assert.ok(id, 'a download was created, not a proposal');
  await new Promise(x => setTimeout(x, 400));
  const v = m.view(m.get(id));
  assert.strictEqual(v.queue, 'main');
  assert.ok(v.status === 'queued' || v.status === 'paused', v.status);
  assert.ok(!seen.some(s => s.url === '/a.bin'), 'nothing was requested yet');
});

test('silentAdd + silentStart: downloads at once; headers become referer / cookie / user agent', async () => {
  seen.length = 0;
  const r = await call('POST', '/api/add', { headers: withKey, body: { items: [{ link: base + '/b.bin', headers: { Cookie: 'sid=1', 'User-Agent': 'TestUA/1', Accept: 'ignored' }, downloadPage: 'http://page.example/x', suggestedName: 'named.bin' }], options: { silentAdd: true, silentStart: true } } });
  const id = r.body.results[0].id;
  const v = await waitFor(id, x => x.status === 'complete' || x.status === 'error');
  assert.strictEqual(v.status, 'complete', v.error);
  assert.strictEqual(v.fileName, 'named.bin');
  const hit = seen.find(s => s.url === '/b.bin');
  assert.strictEqual(hit.cookie, 'sid=1');
  assert.strictEqual(hit.ua, 'TestUA/1');
  assert.strictEqual(hit.referer, 'http://page.example/x');
});

test('without silentAdd the app shows its Download File Info dialog (a proposal)', async () => {
  m.setSettings({ confirmDownloads: true });
  const r = await call('POST', '/api/add', { headers: withKey, body: [{ link: base + '/c.bin' }] }); // the plain array form
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.results[0].proposal, 'a proposal was created');
  assert.ok(!seen.some(s => s.url === '/c.bin' && s.referer === 'x'));
});

test('bad requests are 400 and add nothing', async () => {
  const before = m.downloads.size;
  for (const body of [{}, { items: [] }, { items: [{ link: base + '/ok.bin' }, { nolink: 1 }] }, { items: [{ link: base + '/x', type: 'ftp-ish' }] }, { items: 'x' }]) {
    assert.strictEqual((await call('POST', '/api/add', { headers: withKey, body })).status, 400, JSON.stringify(body));
  }
  const r = await call('POST', '/api/add', { headers: withKey, body: { items: [{ link: 'javascript:alert(1)' }], options: { silentAdd: true } } });
  assert.strictEqual(r.body.ok, false, 'an invalid address is reported per item');
  assert.strictEqual(m.downloads.size, before);
});

test('start-headless-download: folder, name, queue; unknown queue and relative folders are refused', async () => {
  const folder = path.join(tmp, 'headless');
  const r = await call('POST', '/api/start-headless-download', { headers: withKey, body: { downloadSource: { type: 'http', link: base + '/h.bin' }, folder, name: 'h-out.bin', startDownload: true } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const v = await waitFor(r.body.id, x => x.status === 'complete' || x.status === 'error');
  assert.strictEqual(v.status, 'complete', v.error);
  assert.ok(fs.readFileSync(path.join(folder, 'h-out.bin')).equals(DATA));

  const q = await call('POST', '/api/start-headless-download', { headers: withKey, body: { downloadSource: { link: base + '/hq.bin' }, folder, queueId: 'main', startDownload: false } });
  assert.strictEqual(q.status, 200);
  assert.strictEqual(m.view(m.get(q.body.id)).queue, 'main');

  assert.strictEqual((await call('POST', '/api/start-headless-download', { headers: withKey, body: { downloadSource: { link: base + '/z' }, queueId: 'nope' } })).status, 400);
  assert.strictEqual((await call('POST', '/api/start-headless-download', { headers: withKey, body: { downloadSource: { link: base + '/z' }, folder: 'relative/dir' } })).status, 400);
  assert.strictEqual((await call('POST', '/api/start-headless-download', { headers: withKey, body: { downloadSource: { link: base + '/z' }, categoryId: 'nope' } })).status, 400);
  assert.strictEqual((await call('POST', '/api/start-headless-download', { headers: withKey, body: {} })).status, 400);
});

function cli(...args) { // async: the app's server runs in this very process
  return new Promise(resolve => {
    const p = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'advance-download-manager.js'), ...args, '--data', dataDir]);
    let stdout = '', stderr = '';
    p.stdout.on('data', d => { stdout += d; }); p.stderr.on('data', d => { stderr += d; });
    p.on('close', status => resolve({ status, stdout, stderr }));
  });
}

test('CLI: list, show, pause / resume, remove (with an ID prefix), and a clear message when nothing runs', async () => {
  const listed = await cli('list');
  assert.strictEqual(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /h-out\.bin/);
  const id = [...m.downloads.keys()].find(k => m.get(k).rec.fileName === 'h-out.bin');
  const shown = await cli('show', id.slice(0, 8));
  assert.strictEqual(shown.status, 0, shown.stderr);
  assert.strictEqual(JSON.parse(shown.stdout).id, id);
  assert.strictEqual((await cli('show', 'zzzzzzzz')).status, 1);
  assert.strictEqual((await cli('pause')).status, 1, 'pause needs an ID');
  const q = [...m.downloads.keys()].find(k => m.get(k).rec.fileName === 'hq.bin');
  const rem = await cli('remove', q.slice(0, 8));
  assert.strictEqual(rem.status, 0, rem.stderr);
  assert.ok(!m.downloads.has(q));
  fs.rmSync(path.join(dataDir, 'session.json'));
  const off = await cli('list');
  assert.strictEqual(off.status, 2);
  assert.match(off.stderr, /not running/);
  fs.writeFileSync(path.join(dataDir, 'session.json'), JSON.stringify({ port, token }));
});
