'use strict';
// FTPS: ftps:// (implicit TLS, TLS from the first byte) and ftpes:// (explicit TLS: AUTH TLS, then PBSZ / PROT P).
// The mock server encrypts its data connections and records whether the login was encrypted and the TLS session reused.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const tls = require('tls');
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-ftps-'));
const KEY = fs.readFileSync(path.join(__dirname, 'fixtures', 'ftps-test-key.pem'));
const CERT = fs.readFileSync(path.join(__dirname, 'fixtures', 'ftps-test-cert.pem'));
const FILE = crypto.randomBytes(3 * 1024 * 1024 + 77);
const log = { plainLogins: 0, tlsLogins: 0, dataTls: 0, dataReused: 0, retrs: 0 };
// one TLS context for every connection, as a real server has: its session tickets let data connections resume the control session
const tlsServer = tls.createServer({ key: KEY, cert: CERT });
const serverTls = raw => new tls.TLSSocket(raw, { isServer: true, server: tlsServer, secureContext: tlsServer._sharedCreds });

/** One FTP control session over `sock`; `secure` = the control connection is already TLS (implicit FTPS). */
function session(sock, { secure, offerTls = true }) {
  let buf = '', user = '', rest = 0, prot = false, dataSrv = null, dataSock = null, pending = null, isTls = secure;
  const say = s => sock.write(s + '\r\n');
  const onData = d => { buf += d; let i; while ((i = buf.indexOf('\r\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 2); handle(line); } };
  sock.on('data', onData); sock.on('error', () => {});
  sock.on('close', () => { dataSrv && dataSrv.close(); });
  say('220 mock ftps');
  function handle(line) {
    const [cmd, ...more] = line.split(' '); const arg = more.join(' ');
    switch (cmd.toUpperCase()) {
      case 'AUTH':
        if (!offerTls) return say('502 no TLS here');
        say('234 go ahead');
        sock.removeListener('data', onData);
        sock = serverTls(sock);
        sock.on('data', onData); sock.on('error', () => {});
        isTls = true;
        break;
      case 'USER': user = arg; say('331 need pass'); break;
      case 'PASS': if (user === 'u' && arg === 'p') { isTls ? log.tlsLogins++ : log.plainLogins++; say('230 ok'); } else say('530 denied'); break;
      case 'PBSZ': say('200 PBSZ=0'); break;
      case 'PROT': prot = arg === 'P'; say('200 protection ' + arg); break;
      case 'TYPE': say('200 binary'); break;
      case 'SIZE': arg === 'pub/big.bin' ? say('213 ' + FILE.length) : say('550 no such file'); break;
      case 'MDTM': say('213 20240101000000'); break;
      case 'REST': rest = +arg; say('350 restarting'); break;
      case 'EPSV':
        dataSrv = net.createServer(raw => {
          raw.on('error', () => {});
          if (prot) {
            const t = serverTls(raw);
            t.on('error', () => {});
            t.once('secure', () => { log.dataTls++; if (t.isSessionReused()) log.dataReused++; });
            dataSock = t;
          } else dataSock = raw;
          if (pending) { const p = pending; pending = null; p(); }
        });
        dataSrv.listen(0, '127.0.0.1', () => say(`229 Entering Extended Passive Mode (|||${dataSrv.address().port}|)`));
        break;
      case 'RETR': {
        log.retrs++;
        const go = () => {
          say('150 opening');
          const body = FILE.subarray(rest); rest = 0; let off = 0;
          const pump = () => { if (dataSock.destroyed) return; if (off >= body.length) return dataSock.end(() => say('226 done')); dataSock.write(body.subarray(off, off + 65536)); off += 65536; setImmediate(pump); };
          pump();
        };
        dataSock ? go() : (pending = go);
        break;
      }
      case 'QUIT': say('221 bye'); sock.end(); break;
      default: say('502 not implemented');
    }
  }
}

const explicit = net.createServer(s => session(s, { secure: false }));
const noTls = net.createServer(s => session(s, { secure: false, offerTls: false }));
const implicit = net.createServer(raw => { const s = serverTls(raw); s.on('error', () => {}); s.once('secure', () => session(s, { secure: true })); });
const port = srv => srv.address().port;

test.before(async () => { for (const s of [explicit, noTls, implicit]) await new Promise(r => s.listen(0, '127.0.0.1', r)); });
test.after(() => { for (const s of [explicit, noTls, implicit]) s.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

const mk = (name, s = {}) => { const m = new Manager({ dataDir: path.join(tmp, name, 'data') }).load(); m.setSettings({ minSplitBytes: 256 * 1024, ftpsSelfSigned: true, ...s }); return m; };
const done = (m, id, ms = 30000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout ' + JSON.stringify(m.view(m.get(id))))), ms);
  const check = () => { const v = m.view(m.get(id)); if (v.status === 'complete' || v.status === 'error') { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});

test('ftpes:// (explicit TLS): the login and every data connection are encrypted, the TLS session is reused; segmented', async () => {
  Object.assign(log, { plainLogins: 0, tlsLogins: 0, dataTls: 0, dataReused: 0, retrs: 0 });
  const m = mk('explicit');
  const v = m.add({ url: `ftpes://u:p@127.0.0.1:${port(explicit)}/pub/big.bin`, saveDir: path.join(tmp, 'explicit', 'o'), queue: null, startNow: true });
  const d = await done(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.ok(fs.readFileSync(path.join(d.saveDir, d.fileName)).equals(FILE), 'the file arrived intact');
  assert.strictEqual(log.plainLogins, 0, 'the password never went over a plain connection');
  assert.ok(log.tlsLogins >= 1);
  assert.ok(log.retrs >= 2, 'several connections (segmented): ' + log.retrs);
  assert.strictEqual(log.dataTls, log.retrs, 'every data connection is TLS');
  assert.strictEqual(log.dataReused, log.dataTls, 'and reuses the control connection\'s TLS session');
  await m.shutdown();
});

test('ftps:// (implicit TLS, TLS from the first byte) downloads the file', async () => {
  Object.assign(log, { plainLogins: 0, tlsLogins: 0, dataTls: 0, dataReused: 0, retrs: 0 });
  const m = mk('implicit');
  const v = m.add({ url: `ftps://u:p@127.0.0.1:${port(implicit)}/pub/big.bin`, saveDir: path.join(tmp, 'implicit', 'o'), queue: null, startNow: true });
  const d = await done(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.ok(fs.readFileSync(path.join(d.saveDir, d.fileName)).equals(FILE));
  assert.strictEqual(log.plainLogins, 0);
  assert.ok(log.dataTls >= 1 && log.dataReused === log.dataTls);
  await m.shutdown();
});

test('a self-signed certificate is refused unless allowed, with a message that says where to allow it; no TLS on offer is a clear error', async () => {
  const m = mk('strict', { ftpsSelfSigned: false });
  const v = m.add({ url: `ftpes://u:p@127.0.0.1:${port(explicit)}/pub/big.bin`, saveDir: path.join(tmp, 'strict', 'o'), queue: null, startNow: true });
  const d = await done(m, v.id);
  assert.strictEqual(d.status, 'error');
  assert.match(d.error, /certificate could not be verified.*self-signed FTPS certificates in Options/);
  const w = m.add({ url: `ftpes://u:p@127.0.0.1:${port(noTls)}/pub/big.bin`, saveDir: path.join(tmp, 'strict', 'o2'), queue: null, startNow: true });
  const e = await done(m, w.id);
  assert.strictEqual(e.status, 'error');
  assert.match(e.error, /does not offer TLS/);
  await m.shutdown();
});
