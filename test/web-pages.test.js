'use strict';
// Pages instead of files ("your download starts in a moment", meta refresh, Google Drive's virus-scan form), Cloudflare bot
// checks, a retry with another User-Agent on 403, thunder:// / flashget:// / qqdl:// links and Google Drive / Docs addresses.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Manager } = require('../src/manager');
const links = require('../src/links');
const webpage = require('../src/webpage');
const U = require('../src/util');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-pages-'));
const FILE = crypto.randomBytes(300 * 1024);
const hits = [];
const html = (res, body, sc = 200, h = {}) => { res.writeHead(sc, { 'Content-Type': 'text/html; charset=utf-8', ...h }); res.end(body); };
const file = (req, res, name) => {
  const h = { 'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream', ...(name ? { 'Content-Disposition': `attachment; filename="${name}"` } : {}) };
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (m) { const a = +m[1], b = m[2] ? Math.min(+m[2], FILE.length - 1) : FILE.length - 1; res.writeHead(206, { ...h, 'Content-Range': `bytes ${a}-${b}/${FILE.length}`, 'Content-Length': b - a + 1 }); return res.end(FILE.subarray(a, b + 1)); }
  res.writeHead(200, { ...h, 'Content-Length': FILE.length }); res.end(FILE);
};
const origin = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  hits.push({ path: u.pathname, ua: req.headers['user-agent'], referer: req.headers.referer || '' });
  switch (u.pathname) {
    case '/dl/123': return html(res, '<html><head><meta http-equiv="refresh" content="3; url=/mirror/tool-setup.exe"></head><body>Your download will start in 3 seconds…</body></html>');
    case '/mirror/tool-setup.exe': return file(req, res);
    case '/get/77': return html(res, '<p>Your download will start shortly.</p><p>Problems downloading? <a href="/about">About us</a> <a href="/files/77/archive.zip">click here</a></p>');
    case '/files/77/archive.zip': return file(req, res);
    case '/scan': return html(res, '<form id="download-form" action="/confirmed" method="get"><input type="hidden" name="id" value="abc"><input type="hidden" name="export" value="download"><input type="hidden" name="confirm" value="t"><input type="hidden" name="uuid" value="u-1"><input type="submit" value="Download anyway"></form>');
    case '/confirmed': return u.searchParams.get('confirm') === 't' && u.searchParams.get('uuid') === 'u-1' ? file(req, res, 'big video.mp4') : html(res, 'no', 403);
    case '/cf': return html(res, '<!DOCTYPE html><title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script>', 403, { Server: 'cloudflare', 'cf-ray': '8f-AMS' });
    case '/cf-plain': return html(res, 'Forbidden', 403, { Server: 'cloudflare', 'cf-ray': '8f-AMS' });
    case '/browsers-only.bin': return /Chrome\//.test(req.headers['user-agent'] || '') ? file(req, res) : html(res, 'no download programs', 403);
    case '/page.html': return html(res, '<meta http-equiv="refresh" content="0; url=/mirror/tool-setup.exe">a page');
    case '/loop': return html(res, '<meta http-equiv="refresh" content="0; url=/loop2">');
    case '/loop2': return html(res, '<meta http-equiv="refresh" content="0; url=/loop">');
    default: return html(res, 'not found', 404);
  }
});
let base;
test.before(async () => { await new Promise(r => origin.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${origin.address().port}`; });
test.after(() => { origin.closeAllConnections?.(); origin.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

const mk = (name, s = {}) => { const m = new Manager({ dataDir: path.join(tmp, name, 'data') }).load(); m.setSettings({ minSplitBytes: 64 * 1024, retryIntervalMs: 200, ...s }); return m; };
const done = (m, id, ms = 20000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout ' + JSON.stringify(m.view(m.get(id))))), ms);
  const check = () => { const v = m.view(m.get(id)); if (v.status === 'complete' || v.status === 'error') { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});
const get = (m, name, url, extra = {}) => m.add({ url, saveDir: path.join(tmp, name, 'o'), queue: null, startNow: true, ...extra });
const body = d => fs.readFileSync(path.join(d.saveDir, d.fileName));

// ---------------------------------------------------------------- pure functions
test('thunder:// flashget:// qqdl:// give the address inside; anything else is left alone', () => {
  const real = 'https://cdn.example.org/files/movie.mkv';
  assert.strictEqual(links.unwrap('thunder://' + Buffer.from('AA' + real + 'ZZ').toString('base64')), real);
  assert.strictEqual(links.unwrap('flashget://' + Buffer.from('[FLASHGET]' + real + '[FLASHGET]').toString('base64') + '&abc'), real);
  assert.strictEqual(links.unwrap('qqdl://' + Buffer.from(real).toString('base64')), real);
  assert.strictEqual(links.unwrap('thunder://' + Buffer.from('AAjavascript:alert(1)ZZ').toString('base64')).startsWith('thunder://'), true, 'only real download addresses come out');
  assert.strictEqual(links.unwrap('https://example.org/x'), 'https://example.org/x');
});

test('Google Drive and Docs addresses become download / Office export addresses; folders are refused clearly', () => {
  const D = 'https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp&export=download';
  assert.strictEqual(links.direct('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing'), D);
  assert.strictEqual(links.direct('https://drive.google.com/open?id=1AbCdEfGhIjKlMnOp'), D);
  assert.strictEqual(links.direct('https://drive.google.com/uc?id=1AbCdEfGhIjKlMnOp&export=download'), D);
  assert.strictEqual(links.direct('https://docs.google.com/document/d/1AbCdEfGhIjKlMnOp/edit'), 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOp/export?format=docx');
  assert.strictEqual(links.direct('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOp/edit#gid=0'), 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOp/export?format=xlsx');
  assert.strictEqual(links.direct('https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOp/edit'), 'https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOp/export/pptx');
  assert.throws(() => links.direct('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp'), /folders cannot be downloaded/);
  assert.strictEqual(links.direct('https://example.org/file/d/1AbCdEfGhIjKlMnOp'), 'https://example.org/file/d/1AbCdEfGhIjKlMnOp');
});

test('a page says where the file is: Drive\'s virus-scan form, a meta refresh, a "click here" link; ordinary pages say nothing', () => {
  const b = 'https://site.example/dl/1';
  assert.strictEqual(webpage.next('<meta content="5;URL=\'/f/a.zip\'" http-equiv="Refresh">', b).url, 'https://site.example/f/a.zip');
  assert.strictEqual(webpage.next('<form id="download-form" action="https://drive.usercontent.google.com/download"><input type="hidden" name="id" value="X1"><input type="hidden" name="confirm" value="t"><input type="hidden" name="uuid" value="9&amp;9"></form>', b).url,
    'https://drive.usercontent.google.com/download?id=X1&confirm=t&uuid=9%269');
  assert.strictEqual(webpage.next('Your download will start shortly. <a href="/home">Home</a> <a href="https://cdn.site.example/x/setup.msi">click here</a>', b).url, 'https://cdn.site.example/x/setup.msi');
  assert.strictEqual(webpage.next('<a href="/files/a.zip">a.zip</a> just a list of files', b), null, 'a link alone is not followed');
  assert.strictEqual(webpage.next('<meta http-equiv="refresh" content="0; url=javascript:alert(1)">', b), null);
  assert.ok(webpage.cloudflare(403, { server: 'cloudflare' }, '<title>Just a moment...</title>'));
  assert.ok(webpage.cloudflare(503, { 'cf-mitigated': 'challenge' }, ''));
  assert.ok(!webpage.cloudflare(403, { server: 'cloudflare' }, 'Forbidden'));
  assert.ok(!webpage.cloudflare(403, { server: 'nginx' }, 'Just a moment'));
});

// ---------------------------------------------------------------- downloads
test('"your download will start in 3 seconds" (meta refresh) and "click here" pages lead to the file; the page is the referer', async () => {
  const m = mk('follow');
  const a = await done(m, get(m, 'follow', base + '/dl/123').id);
  assert.strictEqual(a.status, 'complete', a.error);
  assert.strictEqual(a.fileName, 'tool-setup.exe');
  assert.ok(body(a).equals(FILE));
  assert.ok(hits.some(h => h.path === '/mirror/tool-setup.exe' && h.referer === base + '/dl/123'), 'the page is sent as the referer');
  const b = await done(m, get(m, 'follow', base + '/get/77').id);
  assert.strictEqual(b.fileName, 'archive.zip');
  assert.ok(body(b).equals(FILE));
  await m.shutdown();
});

test('a virus-scan warning form (as Google Drive sends) is confirmed and the file keeps its own name', async () => {
  const m = mk('scan');
  const d = await done(m, get(m, 'scan', base + '/scan').id);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.strictEqual(d.fileName, 'big video.mp4');
  assert.ok(body(d).equals(FILE));
  await m.shutdown();
});

test('a .html page is downloaded as it is; following can be switched off; a redirect loop stops', async () => {
  const m = mk('nofollow');
  const p = await done(m, get(m, 'nofollow', base + '/page.html').id);
  assert.strictEqual(p.status, 'complete');
  assert.match(body(p).toString(), /a page/, 'the page itself');
  m.setSettings({ followPages: false });
  const q = await done(m, get(m, 'nofollow', base + '/dl/123', { fileName: 'raw-page' }).id);
  assert.match(body(q).toString(), /will start in 3 seconds/, 'not followed when switched off');
  m.setSettings({ followPages: true });
  const l = await done(m, get(m, 'nofollow', base + '/loop').id);
  assert.ok(['complete', 'error'].includes(l.status), 'it ends: ' + l.status);
  await m.shutdown();
});

test('Cloudflare\'s bot check is explained instead of "HTTP 403"; a plain 403 from Cloudflare stays a 403', async () => {
  const m = mk('cf');
  const d = await done(m, get(m, 'cf', base + '/cf.zip'.replace('.zip', '')).id);
  assert.strictEqual(d.status, 'error');
  assert.match(d.error, /Cloudflare bot check/);
  const e = await done(m, get(m, 'cf', base + '/cf-plain').id);
  assert.match(e.error, /403/);
  assert.doesNotMatch(e.error, /Cloudflare bot check/);
  await m.shutdown();
});

test('a 403 for a download program: tried again once like a browser (its User-Agent and TLS), and then it works', async () => {
  const m = mk('ua');
  hits.length = 0;
  const d = await done(m, get(m, 'ua', base + '/browsers-only.bin').id);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.ok(body(d).equals(FILE));
  const tried = hits.filter(h => h.path === '/browsers-only.bin').map(h => /Chrome\//.test(h.ua) ? 'browser' : 'app');
  assert.deepStrictEqual(tried.slice(0, 2), ['app', 'browser'], 'first as itself, then as a browser');
  assert.ok(tried.slice(1).every(t => t === 'browser'), 'every following request too');
  await m.shutdown();
});

test('thunder:// links are added as the address inside', async () => {
  const m = mk('thunder');
  const v = get(m, 'thunder', 'thunder://' + Buffer.from('AA' + base + '/mirror/tool-setup.exe' + 'ZZ').toString('base64'));
  assert.strictEqual(m.get(v.id).rec.url, base + '/mirror/tool-setup.exe');
  const d = await done(m, v.id);
  assert.ok(body(d).equals(FILE));
  assert.strictEqual(m.captureCheck({ url: 'qqdl://' + Buffer.from(base + '/a.zip').toString('base64') }).capture, true);
  await m.shutdown();
});

test('browser-like TLS: the hello offers a browser\'s cipher suites first (checked on the options the request uses)', () => {
  assert.match(U.BROWSER_TLS.ciphers, /^TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:ECDHE-ECDSA-AES128-GCM-SHA256/);
  assert.strictEqual(U.BROWSER_TLS.ecdhCurve, 'X25519:P-256:P-384');
  assert.match(U.BROWSER_UA, /Chrome\/\d+/);
  const r = require('../src/siterules');
  assert.strictEqual(r.forUrl(r.clean([{ pattern: '*.example.com', browserTls: true }]), 'https://cdn.example.com/a').browserTls, true);
  assert.strictEqual(r.forUrl(r.clean([{ pattern: '*.example.com', browserTls: 'yes' }]), 'https://cdn.example.com/a').browserTls, undefined, 'only a real switch');
});
