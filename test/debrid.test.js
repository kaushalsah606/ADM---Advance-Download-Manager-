'use strict';
// Debrid accounts: each service's API (Real-Debrid, AllDebrid, Premiumize, TorBox, Mega-Debrid) is stood in for by a local
// server that answers like the documented API and points at a local "fast server" with the file.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const debrid = require('../src/debrid');
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-debrid-'));
const FILE = crypto.randomBytes(400 * 1024);
const log = [];
let fileBase = '';
const fileServer = http.createServer((req, res) => {
  if (!/^\/dl\/ok\//.test(req.url)) { res.writeHead(404); return res.end(); }
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const h = { 'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream' };
  if (m) { const a = +m[1], b = m[2] ? Math.min(+m[2], FILE.length - 1) : FILE.length - 1; res.writeHead(206, { ...h, 'Content-Range': `bytes ${a}-${b}/${FILE.length}`, 'Content-Length': b - a + 1 }); return res.end(FILE.subarray(a, b + 1)); }
  res.writeHead(200, { ...h, 'Content-Length': FILE.length }); res.end(FILE);
});
const KEY = 'K-123';
const readBody = req => new Promise(r => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => r(Object.fromEntries(new URLSearchParams(b)))); });
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
let torboxReadyAfter = 2, torboxPolls = 0, expireOnce = false;
const api = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), auth = req.headers.authorization || '', body = req.method === 'POST' ? await readBody(req) : {};
  log.push({ path: u.pathname, auth, body, q: Object.fromEntries(u.searchParams) });
  const direct = name => `${fileBase}/dl/ok/${name}`;
  const p = u.pathname;
  if (p === '/rest/1.0/unrestrict/link') {
    if (auth !== 'Bearer ' + KEY) return json(res, 401, { error: 'bad_token', error_code: 8 });
    if (/unsupported/.test(body.link)) return json(res, 503, { error: 'hoster_unsupported', error_code: 16 });
    if (expireOnce) { expireOnce = false; return json(res, 200, { download: `${fileBase}/dl/expired/x.bin`, filename: 'movie.mkv', filesize: FILE.length }); }
    return json(res, 200, { download: direct('rd.bin'), filename: 'movie.mkv', filesize: FILE.length });
  }
  if (p === '/rest/1.0/user') return auth === 'Bearer ' + KEY ? json(res, 200, { username: 'neo', type: 'premium', expiration: '2030-01-01T00:00:00.000Z' }) : json(res, 401, { error: 'bad_token' });
  if (p === '/v4/link/unlock') return auth === 'Bearer ' + KEY ? json(res, 200, { status: 'success', data: { link: '', delayed: 77, filename: 'ad.bin', filesize: FILE.length } }) : json(res, 200, { status: 'error', error: { code: 'AUTH_BAD_APIKEY', message: 'The auth apikey is invalid' } });
  if (p === '/v4/link/delayed') return json(res, 200, { status: 'success', data: { status: 2, link: direct('ad.bin') } });
  if (p === '/api/transfer/directdl') return json(res, 200, { status: 'success', content: [{ path: 'folder/pm.bin', size: FILE.length, link: direct('pm.bin') }] });
  if (p === '/v1/api/webdl/createwebdownload') return json(res, 200, { success: true, data: { webdownload_id: 55, hash: 'h' } });
  if (p === '/v1/api/webdl/mylist') { torboxPolls++; return json(res, 200, { success: true, data: { id: 55, name: 'tb.bin', progress: torboxPolls / torboxReadyAfter, download_finished: torboxPolls >= torboxReadyAfter, files: [{ id: 9, short_name: 'tb.bin', size: FILE.length }] } }); }
  if (p === '/v1/api/webdl/requestdl') return u.searchParams.get('token') === KEY && u.searchParams.get('web_id') === '55' && u.searchParams.get('file_id') === '9' ? json(res, 200, { success: true, data: direct('tb.bin') }) : json(res, 200, { success: false, error: 'BAD_TOKEN' });
  if (p === '/api.php' && u.searchParams.get('action') === 'connectUser') return u.searchParams.get('login') === 'me' && u.searchParams.get('password') === 'pw' ? json(res, 200, { response_code: 'ok', token: 'T1', vip_end: 1999999999, email: 'me@x' }) : json(res, 200, { response_code: 'UNKNOWN_USER', response_text: 'Wrong login' });
  if (p === '/api.php' && u.searchParams.get('action') === 'getLink') return json(res, 200, { response_code: 'ok', debridLink: '"' + direct('md.bin') + '"' });
  json(res, 404, { error: 'not found' });
});

test.before(async () => {
  for (const s of [fileServer, api]) await new Promise(r => s.listen(0, '127.0.0.1', r));
  fileBase = `http://127.0.0.1:${fileServer.address().port}`;
  const b = `http://127.0.0.1:${api.address().port}`;
  for (const s of ['REALDEBRID', 'ALLDEBRID', 'PREMIUMIZE', 'TORBOX', 'MEGADEBRID']) process.env['ADM_DEBRID_BASE_' + s] = b;
  process.env.ADM_DEBRID_POLL_MS = '20';
});
test.after(() => { for (const s of [fileServer, api]) { s.closeAllConnections?.(); s.close(); } fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

const mk = (name, d) => { const m = new Manager({ dataDir: path.join(tmp, name, 'data') }).load(); m.setSettings({ minSplitBytes: 64 * 1024, debrid: { ...m.settings.debrid, ...d } }); return m; };
const done = (m, id, ms = 20000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout ' + JSON.stringify(m.view(m.get(id))))), ms);
  const check = () => { const v = m.view(m.get(id)); if (v.status === 'complete' || v.status === 'error') { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});
const HOSTER = 'https://rapidgator.net/file/abc123/movie.mkv.html';

for (const [service, extra, name] of [['realdebrid', { apiKey: KEY }, 'movie.mkv'], ['alldebrid', { apiKey: KEY }, 'ad.bin'], ['premiumize', { apiKey: KEY }, 'pm.bin'], ['torbox', { apiKey: KEY }, 'tb.bin'], ['megadebrid', { login: 'me', password: 'pw' }, 'md.bin']]) {
  test(`${debrid.SERVICES[service].name}: a file-host link is downloaded through the account, intact, with the file's name`, async () => {
    torboxPolls = 0;
    const m = mk(service, { service, ...extra });
    const v = m.add({ url: HOSTER, saveDir: path.join(tmp, service, 'o'), queue: null, startNow: true });
    assert.ok(m.get(v.id).rec.debrid, 'rapidgator.net is in the account\'s host list');
    const d = await done(m, v.id);
    assert.strictEqual(d.status, 'complete', d.error);
    assert.ok(fs.readFileSync(path.join(d.saveDir, d.fileName)).equals(FILE));
    assert.strictEqual(d.fileName, name);
    if (service === 'torbox') assert.ok(torboxPolls >= 2, 'waited until TorBox had the file');
    await m.shutdown();
  });
}

test('the key goes only to the service, as the service documents it; a link can be sent straight to the host instead', async () => {
  log.length = 0;
  const m = mk('auth', { service: 'realdebrid', apiKey: KEY });
  await done(m, m.add({ url: HOSTER, saveDir: path.join(tmp, 'auth', 'o'), queue: null, startNow: true }).id);
  const call = log.find(x => x.path === '/rest/1.0/unrestrict/link');
  assert.strictEqual(call.auth, 'Bearer ' + KEY);
  assert.strictEqual(call.body.link, HOSTER);
  assert.ok(!m.add({ url: HOSTER + '?x=2', saveDir: path.join(tmp, 'auth', 'o2'), queue: null, startNow: false, debrid: false }).debrid && !m.get([...m.downloads.keys()].pop()).rec.debrid, 'chosen in the add window: straight from the host');
  assert.ok(!m.get(m.add({ url: 'https://example.org/file.zip', queue: null, startNow: false }).id).rec.debrid, 'other sites are not sent to the account');
  assert.ok(m.get(m.add({ url: 'https://example.org/other.zip', queue: null, startNow: false, debrid: true }).id).rec.debrid, 'but can be, when chosen');
  m.setSettings({ debrid: { ...m.settings.debrid, service: '' } });
  assert.ok(!m.get(m.add({ url: HOSTER + '?x=3', queue: null, startNow: false, debrid: true }).id).rec.debrid, 'no service: never');
  await m.shutdown();
});

test('errors from the service are explained; an expired direct address is asked for again once', async () => {
  const m = mk('errors', { service: 'realdebrid', apiKey: 'wrong' });
  const a = await done(m, m.add({ url: HOSTER, saveDir: path.join(tmp, 'errors', 'o'), queue: null, startNow: true }).id);
  assert.strictEqual(a.status, 'error');
  assert.match(a.error, /Real-Debrid: bad_token/);
  m.setSettings({ debrid: { ...m.settings.debrid, apiKey: KEY } });
  const b = await done(m, m.add({ url: 'https://rapidgator.net/file/unsupported', saveDir: path.join(tmp, 'errors', 'o2'), queue: null, startNow: true }).id);
  assert.match(b.error, /hoster_unsupported/);
  // a download whose saved debrid address no longer works: asked for again, and it finishes
  const v = m.add({ url: HOSTER + '?again', saveDir: path.join(tmp, 'errors', 'o3'), queue: null, startNow: false });
  Object.assign(m.get(v.id).rec, { debridUrl: `${fileBase}/dl/expired/x.bin`, debridAt: Date.now() });
  m.start(v.id);
  const c = await done(m, v.id);
  assert.strictEqual(c.status, 'complete', c.error);
  await m.shutdown();
});

test('Check account: who is signed in and until when it is premium; a wrong key or login says so', async () => {
  assert.deepStrictEqual(await debrid.check({ service: 'realdebrid', apiKey: KEY }), { ok: true, user: 'neo', premium: true, premiumUntil: '2030-01-01T00:00:00.000Z' });
  assert.strictEqual((await debrid.check({ service: 'realdebrid', apiKey: 'x' })).ok, false);
  assert.strictEqual((await debrid.check({ service: 'megadebrid', login: 'me', password: 'pw' })).ok, true);
  assert.match((await debrid.check({ service: 'megadebrid', login: 'me', password: 'no' })).message, /Wrong login/);
  assert.ok(debrid.matches(['rapidgator.net', '*.1fichier.com'], 'https://www.rapidgator.net/x') && debrid.matches(['*.1fichier.com'], 'https://a.1fichier.com/x') && !debrid.matches(['rapidgator.net'], 'https://evilrapidgator.net/x'));
});
