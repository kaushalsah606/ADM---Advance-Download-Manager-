'use strict';
// Custom DNS: the wire format, plain DNS (UDP, TCP when the answer is cut), DNS-over-TLS and DNS-over-HTTPS against local
// servers, unknown names, and a real download whose server name only the custom DNS knows.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dgram = require('dgram');
const net = require('net');
const tls = require('tls');
const http = require('http');
const http2 = require('http2');
const dns = require('../src/dns');
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-dns-'));
const KEY = fs.readFileSync(path.join(__dirname, 'fixtures', 'ftps-test-key.pem'));
const CERT = fs.readFileSync(path.join(__dirname, 'fixtures', 'ftps-test-cert.pem'));
const ZONE = { 'files.adm-test': '127.0.0.1', 'target.adm-test': '127.0.0.9' }; // names only these servers know
const asked = [];

/** An answer to a query: A records from ZONE, a CNAME for alias.adm-test, NXDOMAIN for others; `cut` sets TC (too long for UDP). */
function answer(q, { cut = false } = {}) {
  let off = 12; const labels = [];
  while (q[off]) { labels.push(q.subarray(off + 1, off + 1 + q[off]).toString()); off += 1 + q[off]; }
  const name = labels.join('.'), type = q.readUInt16BE(off + 1), question = q.subarray(12, off + 5);
  asked.push(name + '/' + type);
  const h = Buffer.alloc(12); q.copy(h, 0, 0, 2);
  const rr = [];
  const ptr = Buffer.from([0xc0, 12]); // the question's name, by pointer
  if (name === 'alias.adm-test') { // CNAME to target.adm-test, then its A record
    const target = Buffer.concat([Buffer.from([6]), Buffer.from('target'), Buffer.from([8]), Buffer.from('adm-test'), Buffer.from([0])]);
    const c = Buffer.alloc(10); c.writeUInt16BE(5, 0); c.writeUInt16BE(1, 2); c.writeUInt32BE(300, 4); c.writeUInt16BE(target.length, 8);
    rr.push(Buffer.concat([ptr, c, target]));
    if (type === 1) { const a = Buffer.alloc(10); a.writeUInt16BE(1, 0); a.writeUInt16BE(1, 2); a.writeUInt32BE(300, 4); a.writeUInt16BE(4, 8); rr.push(Buffer.concat([target, a, Buffer.from([127, 0, 0, 9])])); }
  } else if (ZONE[name] && type === 1) {
    const a = Buffer.alloc(10); a.writeUInt16BE(1, 0); a.writeUInt16BE(1, 2); a.writeUInt32BE(300, 4); a.writeUInt16BE(4, 8);
    rr.push(Buffer.concat([ptr, a, Buffer.from(ZONE[name].split('.').map(Number))]));
  }
  const nx = !ZONE[name] && name !== 'alias.adm-test';
  h.writeUInt16BE(0x8180 | (cut ? 0x0200 : 0) | (nx ? 3 : 0), 2); h.writeUInt16BE(1, 4); h.writeUInt16BE(cut ? 0 : rr.length, 6);
  return Buffer.concat([h, question, ...(cut ? [] : rr)]);
}
const tcpFrame = handler => sock => { let buf = Buffer.alloc(0); sock.on('error', () => {}); sock.on('data', d => { buf = Buffer.concat([buf, d]); if (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) { const a = handler(buf.subarray(2, 2 + buf.readUInt16BE(0))); const l = Buffer.alloc(2); l.writeUInt16BE(a.length); sock.end(Buffer.concat([l, a])); } }); };

let udp, tcp, dot, doh, cutUdp, cutTcp;
const port = s => s.address().port;
test.before(async () => {
  udp = dgram.createSocket('udp4'); udp.on('message', (m, r) => udp.send(answer(m), r.port, r.address));
  await new Promise(r => udp.bind(0, '127.0.0.1', r));
  // a plain server whose UDP answers are "too long": the TCP one on the same port has the records
  cutUdp = dgram.createSocket('udp4'); cutUdp.on('message', (m, r) => cutUdp.send(answer(m, { cut: true }), r.port, r.address));
  await new Promise(r => cutUdp.bind(0, '127.0.0.1', r));
  cutTcp = net.createServer(tcpFrame(q => answer(q))); await new Promise(r => cutTcp.listen(port(cutUdp), '127.0.0.1', r));
  dot = tls.createServer({ key: KEY, cert: CERT }, tcpFrame(q => answer(q))); await new Promise(r => dot.listen(0, '127.0.0.1', r));
  doh = http2.createSecureServer({ key: KEY, cert: CERT }, (req, res) => {
    const chunks = []; req.on('data', d => chunks.push(d));
    req.on('end', () => { if (req.method !== 'POST' || req.url !== '/dns-query' || req.headers['content-type'] !== 'application/dns-message') { res.writeHead(400); return res.end(); } res.writeHead(200, { 'content-type': 'application/dns-message' }); res.end(answer(Buffer.concat(chunks))); });
  });
  await new Promise(r => doh.listen(0, '127.0.0.1', r));
});
test.after(() => { udp.close(); cutUdp.close(); cutTcp.close(); dot.close(); doh.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

test('wire format: a query and an answer with a compressed name and a CNAME chain', () => {
  const q = dns.encodeQuery('files.adm-test', 1, 0x1234);
  assert.strictEqual(q.readUInt16BE(0), 0x1234);
  const a = dns.decodeAnswer(answer(q));
  assert.deepStrictEqual(a.records.map(r => [r.name, r.type, r.data]), [['files.adm-test', 1, '127.0.0.1']]);
  const c = dns.decodeAnswer(answer(dns.encodeQuery('alias.adm-test', 1)));
  assert.deepStrictEqual(c.records.map(r => r.data), ['target.adm-test', '127.0.0.9']);
  assert.throws(() => dns.encodeQuery('bad..name', 1), /Not a host name/);
});

test('the providers: their fixed addresses and TLS names; NextDNS needs its configuration ID', () => {
  assert.deepStrictEqual(dns.serverOf({ provider: 'cloudflare', transport: 'tls' }), { transport: 'tls', host: '1.1.1.1', port: 853, tlsName: 'cloudflare-dns.com' });
  assert.strictEqual(dns.serverOf({ provider: 'quad9', transport: 'https' }).doh, 'https://dns.quad9.net/dns-query');
  assert.strictEqual(dns.serverOf({ provider: 'nextdns', transport: 'https', nextdnsId: 'ab12cd' }).doh, 'https://dns.nextdns.io/ab12cd');
  assert.strictEqual(dns.serverOf({ provider: 'nextdns', transport: 'tls', nextdnsId: 'ab12cd' }).tlsName, 'ab12cd.dns.nextdns.io');
  assert.throws(() => dns.serverOf({ provider: 'nextdns', transport: 'https' }), /configuration ID/);
  assert.strictEqual(dns.serverOf({ provider: 'system' }), null);
  assert.deepStrictEqual(dns.serverOf({ provider: 'custom', transport: 'plain', custom: '192.0.2.53' }), { transport: 'plain', host: '192.0.2.53', port: 53, tlsName: undefined });
});

for (const [kind, cfg] of [['plain DNS (UDP)', () => ({ provider: 'custom', transport: 'plain', custom: '127.0.0.1:' + port(udp) })],
  ['plain DNS, answer too long for UDP: asked again over TCP', () => ({ provider: 'custom', transport: 'plain', custom: '127.0.0.1:' + port(cutUdp) })],
  ['DNS-over-TLS', () => ({ provider: 'custom', transport: 'tls', custom: 'localhost:' + port(dot) })],
  ['DNS-over-HTTPS (HTTP/2)', () => ({ provider: 'custom', transport: 'https', custom: `https://localhost:${port(doh)}/dns-query` })]]) {
  test(`${kind}: names are found, CNAMEs followed, unknown names are "not found" (not handed to the system)`, async () => {
    const r = new dns.Resolver({ ...cfg(), fallback: true }, { ca: CERT, timeout: 3000 });
    assert.deepStrictEqual(await r.resolve('files.adm-test'), [{ address: '127.0.0.1', family: 4 }]);
    assert.deepStrictEqual((await r.resolve('alias.adm-test')).map(x => x.address), ['127.0.0.9']);
    await assert.rejects(r.resolve('nothing.adm-test'), e => e.code === 'ENOTFOUND');
    asked.length = 0;
    await r.resolve('files.adm-test');
    assert.strictEqual(asked.length, 0, 'the second time comes from the cache');
  });
}

test('the hosts file, localhost and IP addresses never go to the custom server; an unreachable one falls back to the system when allowed', async () => {
  asked.length = 0;
  const r = new dns.Resolver({ provider: 'custom', transport: 'plain', custom: '127.0.0.1:' + port(udp) });
  assert.deepStrictEqual(await r.resolve('192.0.2.7'), [{ address: '192.0.2.7', family: 4 }]);
  assert.ok((await r.resolve('localhost')).length >= 1);
  assert.strictEqual(asked.length, 0);
  const dead = { provider: 'custom', transport: 'plain', custom: '127.0.0.1:9' };
  await assert.rejects(new dns.Resolver({ ...dead, fallback: false }, { timeout: 500 }).resolve('files.adm-test'), /did not answer|ECONNREFUSED/);
  const lookup = new dns.Resolver({ ...dead, fallback: true }, { timeout: 500 }).lookup();
  const out = await new Promise(res => lookup('localhost.', { all: true }, (e, list) => res(e ? 'error' : list)));
  assert.ok(Array.isArray(out), 'answered by the system instead');
});

test('a download from a server whose name only the chosen DNS knows', async () => {
  const FILE = crypto.randomBytes(200 * 1024);
  const origin = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || ''); const h = { 'Accept-Ranges': 'bytes' };
    if (m) { const a = +m[1], b = m[2] ? Math.min(+m[2], FILE.length - 1) : FILE.length - 1; res.writeHead(206, { ...h, 'Content-Range': `bytes ${a}-${b}/${FILE.length}`, 'Content-Length': b - a + 1 }); return res.end(FILE.subarray(a, b + 1)); }
    res.writeHead(200, { ...h, 'Content-Length': FILE.length }); res.end(FILE);
  });
  await new Promise(r => origin.listen(0, '127.0.0.1', r));
  const m = new Manager({ dataDir: path.join(tmp, 'dl', 'data') }).load();
  m.setSettings({ minSplitBytes: 64 * 1024, retryIntervalMs: 200, dns: { provider: 'custom', transport: 'plain', custom: '127.0.0.1:' + port(udp), fallback: false } });
  const v = m.add({ url: `http://files.adm-test:${port(origin)}/data.bin`, saveDir: path.join(tmp, 'dl', 'o'), queue: null, startNow: true });
  const d = await new Promise(res => { const t = setInterval(() => { const x = m.view(m.get(v.id)); if (x.status === 'complete' || x.status === 'error') { clearInterval(t); res(x); } }, 30); });
  assert.strictEqual(d.status, 'complete', d.error);
  assert.ok(fs.readFileSync(path.join(d.saveDir, d.fileName)).equals(FILE));
  assert.ok(asked.includes('files.adm-test/1'), 'the name was asked of the chosen server');
  await m.shutdown(); origin.closeAllConnections?.(); origin.close();
});
