'use strict';
// Native messaging: framing, the connect handshake against a real server, manifests, and the host process end to end.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Manager } = require('../src/manager');
const { createServer } = require('../src/server');
const nh = require('../src/nativehost');
const nm = require('../src/nativemessaging');

const BIN = path.join(__dirname, '..', 'bin', 'advance-download-manager.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-nm-'));
const dataDir = path.join(tmp, 'data');
let m, srv, port;
test.before(async () => {
  m = new Manager({ dataDir }).load();
  srv = createServer(m, { port: 0 });
  port = await srv.listen();
});
test.after(async () => { await m.shutdown(); srv.server.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

test('framing: length-prefixed JSON survives being split across chunks', () => {
  const d = new nh.Decoder();
  const buf = Buffer.concat([nh.encode({ a: 1 }), nh.encode({ b: 'é' })]);
  const got = [...d.push(buf.subarray(0, 3)), ...d.push(buf.subarray(3, 9)), ...d.push(buf.subarray(9))];
  assert.deepStrictEqual(got, [{ a: 1 }, { b: 'é' }]);
  assert.throws(() => new nh.Decoder().push(Buffer.from([0xff, 0xff, 0xff, 0x7f])), /too large/);
});

test('connect: offline when no app runs, token + port when it does', async () => {
  assert.deepStrictEqual(await nh.handle({ type: 'connect' }, { dataDir }), { ok: false, error: 'offline' });
  fs.writeFileSync(path.join(dataDir, 'session.json'), JSON.stringify({ port, token: srv.token }));
  assert.deepStrictEqual(await nh.handle({ type: 'connect' }, { dataDir }), { ok: true, port, token: srv.token });
  fs.writeFileSync(path.join(dataDir, 'session.json'), JSON.stringify({ port, token: 'wrong' }));
  assert.strictEqual((await nh.handle({ type: 'connect' }, { dataDir })).ok, false); // a stale token is not handed out
  assert.strictEqual((await nh.handle({ type: 'nope' }, { dataDir })).error, 'unknown-type');
  assert.strictEqual((await nh.handle({ type: 'ping' }, { dataDir })).ok, true);
});

test('launch: the app is started when it is closed, then port + token are handed over', async () => {
  fs.writeFileSync(path.join(dataDir, 'session.json'), JSON.stringify({ port, token: srv.token }));
  let started = 0;
  assert.deepStrictEqual(await nh.handle({ type: 'launch' }, { dataDir, launch: () => { started++; return true; } }), { ok: true, port, token: srv.token, started: false });
  assert.strictEqual(started, 0, 'a running app is not started again');
  fs.rmSync(path.join(dataDir, 'session.json'));
  const launch = () => { started++; setTimeout(() => fs.writeFileSync(path.join(dataDir, 'session.json'), JSON.stringify({ port, token: srv.token })), 300); return true; }; // the app comes up a moment later
  assert.deepStrictEqual(await nh.handle({ type: 'launch' }, { dataDir, launch, launchWaitMs: 5000 }), { ok: true, port, token: srv.token, started: true });
  assert.strictEqual(started, 1);
  fs.rmSync(path.join(dataDir, 'session.json'));
  assert.deepStrictEqual(await nh.handle({ type: 'launch' }, { dataDir, launch: () => false }), { ok: false, error: 'cannot-start' });
  assert.deepStrictEqual(await nh.handle({ type: 'launch' }, { dataDir, launch: () => true, launchWaitMs: 600 }), { ok: false, error: 'timeout' });
  // what is started: the Windows app in the tray when it is next to the engine, else the engine itself without opening a page
  const calls = [], run = (cmd, args, o) => { calls.push({ cmd, args, o }); return { on() {}, unref() {} }; };
  const exeDir = path.join(tmp, 'app'); fs.mkdirSync(exeDir, { recursive: true }); fs.writeFileSync(path.join(exeDir, 'AdvanceDownloadManager.exe'), '');
  assert.ok(nh.startApp(dataDir, { execPath: path.join(exeDir, 'adm-engine.exe'), packaged: true, platform: 'win32', run }));
  assert.deepStrictEqual(calls[0].args, ['--minimized', '--from-browser']);
  assert.match(calls[0].cmd, /AdvanceDownloadManager\.exe$/);
  assert.strictEqual(calls[0].o.detached, true); assert.strictEqual(calls[0].o.stdio, 'ignore'); // stdout is the browser's channel
  assert.strictEqual(calls[0].o.env.ADM_DATA_DIR, dataDir);
  nh.startApp(dataDir, { execPath: '/usr/bin/node', packaged: false, platform: 'linux', run });
  assert.deepStrictEqual(calls[1].args.slice(1), ['--no-open', '--data', dataDir]);
});

test('caller check: unknown Chrome extension origins are refused', () => {
  const ok = ['chrome-extension://' + nm.CHROME_IDS[0] + '/'];
  assert.strictEqual(nh.callerAllowed(['x', ok[0]], ok), true);
  assert.strictEqual(nh.callerAllowed(['x', 'chrome-extension://evil/'], ok), false);
  assert.strictEqual(nh.callerAllowed(['x', 'C:\\manifest.json', 'id@x'], ok), true); // Firefox passes other arguments
});

test('the pinned Chrome ID matches the "key" in extension/manifest.json', () => {
  const read = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'extension', f), 'utf8'));
  const hash = crypto.createHash('sha256').update(Buffer.from(read('manifest.json').key, 'base64')).digest().subarray(0, 16);
  const id = [...hash].map(b => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 15))).join('');
  assert.strictEqual(id, nm.CHROME_IDS[0]);
  for (const f of ['manifest.json', 'manifest.firefox.json']) assert.ok(read(f).permissions.includes('nativeMessaging'), f);
  assert.deepStrictEqual(nm.FIREFOX_IDS, [read('manifest.firefox.json').browser_specific_settings.gecko.id]);
});

test('install writes valid manifests and a launcher; uninstall removes them', () => {
  const r = nm.install(dataDir, { registry: false, platform: 'win32', extraChromeIds: ['storeid'] }); // the Windows layout (Linux and macOS: test/browser-integration.test.js)
  const chrome = JSON.parse(fs.readFileSync(r.files.chromeFile, 'utf8'));
  const firefox = JSON.parse(fs.readFileSync(r.files.firefoxFile, 'utf8'));
  assert.strictEqual(chrome.name, nm.HOST_NAME);
  assert.strictEqual(chrome.type, 'stdio');
  assert.ok(path.isAbsolute(chrome.path) && fs.existsSync(chrome.path));
  assert.deepStrictEqual(chrome.allowed_origins, ['chrome-extension://' + nm.CHROME_IDS[0] + '/', 'chrome-extension://storeid/']);
  assert.deepStrictEqual(firefox.allowed_extensions, nm.FIREFOX_IDS);
  assert.match(fs.readFileSync(r.files.cmdFile, 'utf8'), /--native-host --data/);
  assert.strictEqual(nm.install(dataDir, { registry: false, platform: 'win32', extraChromeIds: ['storeid'] }).changed, false); // idempotent
  nm.uninstall(dataDir, { registry: false, platform: 'win32' });
  assert.ok(!fs.existsSync(path.dirname(r.files.cmdFile)));
});

function runHost(origin) {
  const p = spawn(process.execPath, [BIN, '--native-host', '--data', dataDir, origin], { stdio: ['pipe', 'pipe', 'inherit'] });
  const out = [];
  p.stdout.on('data', d => out.push(d));
  const closed = new Promise(r => p.on('close', r));
  return { p, out, closed };
}

test('the host process answers over stdio and exits when the browser closes it', async () => {
  fs.writeFileSync(path.join(dataDir, 'session.json'), JSON.stringify({ port, token: srv.token }));
  const h = runHost('chrome-extension://' + nm.CHROME_IDS[0] + '/');
  h.p.stdin.write(nh.encode({ type: 'connect' }));
  await new Promise(r => setTimeout(r, 1500));
  h.p.stdin.end();
  assert.strictEqual(await h.closed, 0);
  assert.deepStrictEqual(new nh.Decoder().push(Buffer.concat(h.out)), [{ ok: true, port, token: srv.token }]); // only protocol data on stdout
});

test('a host started for a foreign extension exits without answering', async () => {
  const h = runHost('chrome-extension://evilevilevilevilevilevilevilevil/');
  h.p.stdin.write(nh.encode({ type: 'connect' }));
  assert.strictEqual(await h.closed, 1);
  assert.strictEqual(Buffer.concat(h.out).length, 0);
});
