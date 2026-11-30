'use strict';
process.env.ADM_NO_BROWSER = '1'; // the integration test never opens a real browser here
// The app's side of the browser extension: downloads from submitted forms (POST sent again), the browser's proxy for
// one download, "Test browser integration" (test page, test download, the extension's report), capture by MIME type,
// and the native-messaging files for Linux / macOS browsers (Firefox-based ones included).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Manager } = require('../src/manager');
const { createServer } = require('../src/server');
const U = require('../src/util');
const nm = require('../src/nativemessaging');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-bint-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const FILE = Buffer.alloc(200 * 1024, 5);
const seen = [];
const origin = http.createServer((req, res) => {
  const parts = []; req.on('data', d => parts.push(d)); req.on('end', () => {
    const body = Buffer.concat(parts).toString();
    seen.push({ method: req.method, url: req.url, body, type: req.headers['content-type'] || '', range: req.headers.range || '' });
    if (req.url === '/form-redirect') { res.writeHead(303, { Location: '/file.bin' }); return res.end(); }
    if (req.url === '/getfile') {
      if (req.method !== 'POST' || new URLSearchParams(body).get('ticket') !== 'T 42&x') { res.writeHead(403); return res.end('no form'); }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="from-form.bin"', 'Content-Length': FILE.length }); return res.end(FILE);
    }
    if (req.url === '/file.bin') { res.writeHead(200, { 'Content-Length': FILE.length }); return res.end(FILE); }
    res.writeHead(404); res.end();
  });
});
const proxied = [];
const proxy = http.createServer((req, res) => { // a plain HTTP proxy (absolute URLs) that forwards to the origin
  proxied.push(req.url);
  const u = new URL(req.url);
  const up = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: req.headers }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  req.pipe(up);
});
let base, proxyPort;
test.before(async () => {
  await new Promise(r => origin.listen(0, '127.0.0.1', r)); base = 'http://127.0.0.1:' + origin.address().port;
  await new Promise(r => proxy.listen(0, '127.0.0.1', r)); proxyPort = proxy.address().port;
});
test.after(() => { origin.close(); proxy.close(); });
const waitDone = (m, id, ms = 20000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout ' + JSON.stringify(m.view(m.get(id))))), ms);
  const check = () => { const v = m.view(m.get(id)); if (v.status === 'complete' || v.status === 'error') { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});

test('a request with a body: sent as a form; a 303 after it is followed with a GET (as browsers do)', async () => {
  seen.length = 0;
  const { res, url } = await U.open(base + '/form-redirect', { method: 'POST', body: 'a=1&b=2' });
  res.resume(); await new Promise(r => res.on('end', r));
  assert.strictEqual(url, base + '/file.bin');
  assert.deepStrictEqual(seen.map(x => [x.method, x.url, x.body]), [['POST', '/form-redirect', 'a=1&b=2'], ['GET', '/file.bin', '']]);
  assert.match(seen[0].type, /x-www-form-urlencoded/);
});

test('a download from a submitted form: the form is sent again (POST, one connection), never just to read the file information', async () => {
  const m = new Manager({ dataDir: path.join(tmp, 'form') }).load();
  m.setSettings({ confirmDownloads: true });
  try {
    seen.length = 0;
    const post = { body: new URLSearchParams({ ticket: 'T 42&x', agree: 'yes' }).toString(), type: 'application/x-www-form-urlencoded' };
    const p = m.propose({ url: base + '/getfile', post, source: 'browser' });
    assert.ok(p.proposal);
    assert.strictEqual(m.proposals.get(p.id).status, 'ready', 'ready at once: not probed');
    assert.strictEqual(seen.length, 0, 'nothing was sent to the site before the user said yes');
    const acc = m.proposalAccept(p.id, { fileName: m.proposals.get(p.id).fileName, saveDir: path.join(tmp, 'out'), category: 'general' }); // the guessed name left as it is
    const v = acc.download;
    const r = await waitDone(m, v.id);
    assert.strictEqual(r.fileName, 'from-form.bin', 'the server name, not the guess from the address');
    assert.strictEqual(r.status, 'complete', r.error);
    assert.ok(fs.readFileSync(path.join(tmp, 'out', 'from-form.bin')).equals(FILE));
    assert.ok(seen.length >= 1 && seen.every(x => x.method === 'POST' && new URLSearchParams(x.body).get('agree') === 'yes'), JSON.stringify(seen.map(x => x.method)));
    assert.strictEqual(m.get(v.id)._maxConns(), 1);
    // nonsense is not kept
    const bad = m.add({ url: base + '/file.bin', post: { body: 7 }, startNow: false });
    assert.ok(!m.get(bad.id).rec.post);
  } finally { await m.shutdown(); }
});

test('the browser\'s proxy (passed by the extension) is used for that download only', async () => {
  const m = new Manager({ dataDir: path.join(tmp, 'proxy') }).load();
  try {
    proxied.length = 0;
    const v = m.add({ url: base + '/file.bin', browserProxy: { http: { host: '127.0.0.1', port: proxyPort }, bypass: [] }, saveDir: path.join(tmp, 'outp'), category: 'general', startNow: true, fileName: 'via-proxy.bin' });
    const r = await waitDone(m, v.id);
    assert.strictEqual(r.status, 'complete', r.error);
    assert.ok(proxied.length >= 1 && proxied.every(u => u === base + '/file.bin'), JSON.stringify(proxied));
    proxied.length = 0;
    const w = m.add({ url: base + '/file.bin', saveDir: path.join(tmp, 'outp'), category: 'general', startNow: true, fileName: 'direct.bin' });
    assert.strictEqual((await waitDone(m, w.id)).status, 'complete');
    assert.strictEqual(proxied.length, 0, 'other downloads keep the app\'s own setting');
    assert.ok(!m.get(m.add({ url: base + '/x', browserProxy: { http: { host: 'bad host!', port: 1 } }, startNow: false }).id).rec.proxy, 'a bad proxy address is not kept');
  } finally { await m.shutdown(); }
});

test('"Test browser integration": the test page and file need no token; the download handed over by the extension is recorded, not added', async () => {
  const m = new Manager({ dataDir: path.join(tmp, 'it') }).load();
  const s = createServer(m, { port: 0, token: 'tk' });
  const port = await s.listen();
  const api = (method, p, b) => fetch('http://127.0.0.1:' + port + p, { method, headers: { 'X-Token': 'tk', 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(r => r.json());
  try {
    const t = await api('POST', '/api/integration-test', {});
    assert.match(t.page, /^http:\/\/127\.0\.0\.1:\d+\/integration-test\/[0-9a-f]{18}$/);
    const page = await (await fetch(t.page)).text();
    assert.match(page, /adm-integration-test\.zip/);
    const zip = await fetch(t.page + '/adm-integration-test.zip');
    assert.match(zip.headers.get('content-disposition'), /attachment/);
    assert.strictEqual((await zip.arrayBuffer()).byteLength, 22);
    assert.strictEqual((await api('GET', '/api/integration-test/' + t.id)).served, true);
    // the extension takes it over: capture-check says yes, propose records it
    assert.strictEqual(m.captureCheck({ url: t.page + '/adm-integration-test.zip', browserDownload: true }).capture, true);
    const before = m.downloads.size;
    assert.deepStrictEqual(await api('POST', '/api/propose', { url: t.page + '/adm-integration-test.zip', browser: 'LibreWolf', source: 'browser' }), { ok: true, integrationTest: true });
    const r = await api('GET', '/api/integration-test/' + t.id);
    assert.strictEqual(r.taken.browser, 'LibreWolf');
    assert.strictEqual(m.downloads.size, before, 'not added to the list');
    // an address that only looks like it is a normal download
    assert.ok(!m._integrationHit({ url: 'http://127.0.0.1:' + port + '/integration-test/000000000000000000/adm-integration-test.zip' }));
    // the extension's own check
    await api('POST', '/api/extension/report', { browser: 'Zen', version: '1.2.0', checks: [{ name: 'Takes over downloads', ok: true }, { name: 'x', ok: 'maybe' }] });
    const rep = await api('GET', '/api/extension/reports');
    assert.strictEqual(rep[0].browser, 'Zen'); assert.strictEqual(rep[0].checks[1].ok, null);
    // other API routes still need the token
    assert.strictEqual((await fetch('http://127.0.0.1:' + port + '/api/extension/reports')).status, 401);
  } finally { s.server.close(); await m.shutdown(); }
});

test('capture by type: an address without an extension is taken by its MIME type (a form\'s /getfile, download.php?id=)', () => {
  const m = new Manager({ dataDir: path.join(tmp, 'cc') });
  assert.strictEqual(m.captureCheck({ url: 'https://example.com/getfile', mime: 'application/zip', browserDownload: true }).capture, true);
  assert.strictEqual(m.captureCheck({ url: 'https://example.com/download.php?id=7', mime: 'application/x-msdownload', browserDownload: true }).capture, m.settings.fileTypes.includes('exe'));
  assert.strictEqual(m.captureCheck({ url: 'https://example.com/page', mime: 'text/html', browserDownload: false }).capture, false);
});

for (const platform of ['linux', 'darwin']) {
  test(`native messaging on ${platform}: a manifest for each installed browser (Firefox-based ones get the Firefox one), none for the others`, () => {
    const home = path.join(tmp, 'home-' + platform), data = path.join(tmp, 'data-' + platform);
    const dirs = nm.unixDirs(home, platform);
    for (const name of ['chrome', 'firefox', 'librewolf', 'zen']) fs.mkdirSync(dirs.find(d => d[0] === name)[1], { recursive: true }); // these "are installed"
    const r = nm.install(data, { home, platform });
    assert.deepStrictEqual(r.browsers.map(b => b.browser).sort(), ['chrome', 'firefox', 'librewolf', 'zen']);
    const read = n => JSON.parse(fs.readFileSync(r.browsers.find(b => b.browser === n).file, 'utf8'));
    assert.deepStrictEqual(read('librewolf').allowed_extensions, nm.FIREFOX_IDS);
    assert.deepStrictEqual(read('zen').allowed_extensions, nm.FIREFOX_IDS);
    assert.ok(read('chrome').allowed_origins[0].startsWith('chrome-extension://'));
    assert.strictEqual(read('firefox').path, path.join(data, 'native-messaging', 'host.sh'));
    assert.match(fs.readFileSync(path.join(data, 'native-messaging', 'host.sh'), 'utf8'), /^#!\/bin\/sh\nexec .*--native-host --data/);
    assert.ok(!fs.existsSync(dirs.find(d => d[0] === 'waterfox')[1]), 'nothing is created for a browser that is not installed');
    if (platform === 'linux') assert.ok(r.browsers.find(b => b.browser === 'librewolf').file.includes(path.join('.librewolf', 'native-messaging-hosts')));
    else assert.ok(r.browsers.find(b => b.browser === 'firefox').file.includes(path.join('Library', 'Application Support', 'Mozilla', 'NativeMessagingHosts')));
    nm.uninstall(data, { home, platform, registry: false });
    assert.ok(r.browsers.every(b => !fs.existsSync(b.file)));
  });
}

test('the extension manifests: Safari has no downloads / webRequest / native messaging (it has none of them); proxy is only optional', () => {
  const read = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'extension', f), 'utf8'));
  const sf = read('manifest.safari.json');
  for (const p of ['downloads', 'webRequest', 'nativeMessaging', 'proxy']) assert.ok(!sf.permissions.includes(p), p);
  assert.ok(sf.browser_specific_settings.safari);
  for (const f of ['manifest.json', 'manifest.firefox.json']) { const m = read(f); assert.deepStrictEqual(m.optional_permissions, ['proxy']); assert.ok(!m.permissions.includes('proxy')); }
  assert.strictEqual(sf.version, read('manifest.json').version);
});

test('the extension reads the browser\'s proxy: Chrome fixed servers (SOCKS / HTTP, an HTTPS proxy left out), Firefox manual; off by default', async () => {
  const load = (proxyValue, store = {}) => {
    const ev = () => ({ addListener() {} });
    const chrome = {
      storage: { local: { get: async () => store, set: async () => {} } }, alarms: { create() {}, onAlarm: ev() },
      runtime: { onStartup: ev(), onInstalled: ev(), onMessage: ev(), sendNativeMessage: async () => { throw new Error('none'); }, getManifest: () => ({ version: '1' }) },
      downloads: { onCreated: ev() }, webRequest: { onBeforeRequest: ev(), onBeforeSendHeaders: ev(), onHeadersReceived: ev() },
      tabs: { onRemoved: ev(), onUpdated: ev() }, contextMenus: { onClicked: ev(), removeAll() {} }, action: {},
      proxy: { settings: { get: async () => ({ value: proxyValue }) } },
    };
    const ctx = { chrome, navigator: { userAgent: 'Edg/150' }, URL, URLSearchParams, TextDecoder, fetch: async () => { throw new Error('offline'); }, setTimeout, console };
    require('vm').runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8'), ctx);
    return ctx;
  };
  const chromeFixed = { mode: 'fixed_servers', rules: { proxyForHttp: { scheme: 'http', host: 'proxy.lan', port: 3128 }, proxyForHttps: { scheme: 'https', host: 'tls.proxy', port: 443 }, bypassList: ['<local>'] } };
  assert.strictEqual(await load(chromeFixed).browserProxy(), null, 'off unless switched on');
  const on = { passProxy: true };
  assert.deepStrictEqual(JSON.parse(JSON.stringify(await load(chromeFixed, on).browserProxy())), { bypass: ['<local>'], http: { host: 'proxy.lan', port: 3128 } });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(await load({ mode: 'fixed_servers', rules: { singleProxy: { scheme: 'socks5', host: '10.0.0.1', port: 1080 } } }, on).browserProxy())), { bypass: [], socks: { host: '10.0.0.1', port: 1080 }, socksVersion: 5 });
  assert.strictEqual(await load({ mode: 'pac_script', pacScript: { url: 'http://x/p.pac' } }, on).browserProxy(), null);
  assert.strictEqual(await load({ mode: 'direct' }, on).browserProxy(), null);
  const ff = await load({ proxyType: 'manual', http: 'proxy.lan:8080', httpProxyAll: true, socks: '', passthrough: 'localhost, .lan' }, on).browserProxy();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(ff)), { http: { host: 'proxy.lan', port: 8080 }, https: { host: 'proxy.lan', port: 8080 }, socks: null, socksVersion: 5, bypass: ['localhost', '.lan'] });
  // the multipart form body is rebuilt with the same fields
  const fb = load(null).formBody({ formData: { a: ['1'], b: ['x y', 'z'] } }, 'multipart/form-data; boundary=zzz');
  assert.match(fb.type, /^multipart\/form-data; boundary=----ADMForm/);
  const b = fb.type.split('boundary=')[1];
  assert.strictEqual(fb.body, `--${b}\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--${b}\r\nContent-Disposition: form-data; name="b"\r\n\r\nx y\r\n--${b}\r\nContent-Disposition: form-data; name="b"\r\n\r\nz\r\n--${b}--\r\n`);
  assert.strictEqual(load(null).formBody({ formData: { q: ['a b&c'] } }, '').body, 'q=a+b%26c');
  assert.strictEqual(load(null).formBody({ raw: [{ file: 'C:/x.bin' }] }, 'application/octet-stream'), null, 'a form with a file is left to the browser');
});
