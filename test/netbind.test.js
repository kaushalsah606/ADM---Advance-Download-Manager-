'use strict';
// Network adapter binding with a kill switch. The adapter list is simulated (os.networkInterfaces is replaced), so the
// tests can make "the VPN" disappear and come back without touching the computer's real adapters.
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const http = require('http');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const netbind = require('../src/netbind');
const { Manager } = require('../src/manager');

const realIfaces = os.networkInterfaces;
let fake = null; // { name: [addresses] } added to the real list, or null
os.networkInterfaces = () => ({ ...realIfaces(), ...(fake || {}) });
const up = (ip = '127.0.0.1') => { fake = { TestVPN: [{ address: ip, family: 'IPv4', internal: false, netmask: '255.0.0.0', cidr: ip + '/8', mac: '00:00:00:00:00:00' }] }; };
const down = () => { fake = null; };
const lanIp = (() => { for (const list of Object.values(realIfaces())) for (const a of list) if (!a.internal && (a.family === 'IPv4' || a.family === 4)) return a.address; return null; })();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-netbind-'));
test.after(() => { netbind.configure({ name: '' }); os.networkInterfaces = realIfaces; fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

test('the adapter list and the chosen adapter\'s state', () => {
  up('10.8.0.2');
  assert.ok(netbind.adapters().some(a => a.name === 'TestVPN' && a.ipv4 === '10.8.0.2'));
  netbind.configure({ name: 'TestVPN', killSwitch: true });
  assert.deepStrictEqual([netbind.state().up, netbind.state().ipv4], [true, '10.8.0.2']);
  assert.deepStrictEqual(netbind.bindFor('93.184.216.34'), { localAddress: '10.8.0.2', family: 4 });
  assert.strictEqual(netbind.bindFor('127.0.0.1'), null, 'this computer is never bound');
  assert.strictEqual(netbind.bindFor('localhost'), null);
  assert.deepStrictEqual(netbind.toolArgs(), ['--source-address', '10.8.0.2']);
  down();
  assert.strictEqual(netbind.state().up, false);
  assert.throws(() => netbind.bindFor('93.184.216.34'), e => e.adapterDown);
  assert.throws(() => netbind.toolArgs(), /Kill switch/);
  netbind.configure({ name: 'TestVPN', killSwitch: false });
  assert.strictEqual(netbind.bindFor('93.184.216.34'), null, 'without the kill switch: any adapter while it is down');
  netbind.configure({ name: '' });
  assert.strictEqual(netbind.bindFor('93.184.216.34'), null);
});

test('connections leave from the adapter\'s address (TCP through net and http; UDP)', { skip: !lanIp && 'no network address on this computer' }, async () => {
  const from = [];
  const srv = http.createServer((req, res) => { from.push(req.socket.remoteAddress.replace(/^::ffff:/, '')); res.end('ok'); });
  await new Promise(r => srv.listen(0, '0.0.0.0', r));
  const port = srv.address().port;
  const get = () => new Promise((resolve, reject) => http.get(`http://${lanIp}:${port}/`, { agent: false }, res => { res.resume(); res.on('end', resolve); }).on('error', reject));
  const raw = () => new Promise((resolve, reject) => { const s = net.connect(port, lanIp, () => { s.end('GET / HTTP/1.0\r\n\r\n'); }); s.on('data', () => {}); s.on('close', resolve); s.on('error', reject); });
  try {
    // bound to the real network address: works, and the server sees it
    up(lanIp); netbind.configure({ name: 'TestVPN', killSwitch: true });
    await get(); await raw();
    assert.deepStrictEqual(from, [lanIp, lanIp]);
    const u = dgram.createSocket('udp4');
    await new Promise((resolve, reject) => u.send(Buffer.from('x'), 9, lanIp, e => (e ? reject(e) : resolve())));
    assert.strictEqual(u.address().address, lanIp, 'the UDP socket is bound to the adapter');
    u.close();
    // "the adapter" has 127.0.0.1: the connection must leave from it, so it arrives from 127.0.0.1 or (Windows, which
    // sends from an address only through its own adapter) can't be made at all. Unbound, it would arrive from lanIp.
    up('127.0.0.1'); from.length = 0;
    for (const go of [get, raw]) {
      try { await go(); assert.deepStrictEqual(from.splice(0), ['127.0.0.1']); } catch (e) { assert.ok(/ENETUNREACH|EADDRNOTAVAIL|EINVAL|EHOSTUNREACH/.test(e.code), e.message); }
    }
  } finally { srv.close(); netbind.configure({ name: '' }); }
});

test('kill switch: with the adapter gone nothing is sent (TCP, HTTP, UDP fail at once); this computer still works', async () => {
  down();
  netbind.configure({ name: 'TestVPN', killSwitch: true });
  try {
    let connected = false;
    const srv = net.createServer(() => { connected = true; });
    await new Promise(r => srv.listen(0, '0.0.0.0', r));
    const target = lanIp || '192.0.2.1';
    await assert.rejects(new Promise((resolve, reject) => net.connect(srv.address().port, target, resolve).on('error', reject)), e => e.code === 'EADAPTERDOWN');
    await assert.rejects(new Promise((resolve, reject) => http.get(`http://${target}:${srv.address().port}/`, resolve).on('error', reject)), e => e.code === 'EADAPTERDOWN');
    const u = dgram.createSocket('udp4');
    await assert.rejects(new Promise((resolve, reject) => { u.on('error', reject); u.send(Buffer.from('x'), 53, '192.0.2.1', e => (e ? reject(e) : resolve())); }), e => e.code === 'EADAPTERDOWN');
    try { u.close(); } catch { /* never bound */ }
    assert.strictEqual(connected, false);
    // the app's own page and local tools are not affected
    await new Promise((resolve, reject) => net.connect(srv.address().port, '127.0.0.1', function () { this.destroy(); resolve(); }).on('error', reject));
    srv.close();
  } finally { netbind.configure({ name: '' }); }
});

test('the manager pauses downloads when the adapter goes away and continues them when it is back', async () => {
  const body = Buffer.alloc(3 * 1024 * 1024, 7);
  const srv = http.createServer((req, res) => {
    const m = /bytes=(\d+)-/.exec(req.headers.range || ''), start = m ? +m[1] : 0;
    res.writeHead(m ? 206 : 200, { 'Content-Length': body.length - start, 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': `bytes ${start}-${body.length - 1}/${body.length}` } : {}) });
    let at = start; // slowly: 64 KB every 20 ms
    const t = setInterval(() => { if (at >= body.length) { clearInterval(t); return res.end(); } res.write(body.subarray(at, at + 65536)); at += 65536; }, 20);
    res.on('close', () => clearInterval(t));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  up('10.8.0.2');
  const m = new Manager({ dataDir: path.join(tmp, 'mgr') }).load();
  m.setSettings({ adapter: { name: 'TestVPN', killSwitch: true }, maxConnections: 1, autoTune: false });
  try {
    const v = m.add({ url: `http://127.0.0.1:${srv.address().port}/big.bin`, saveDir: path.join(tmp, 'out'), category: 'general', startNow: false });
    m.start(v.id);
    await new Promise(r => setTimeout(r, 400));
    assert.ok(m.get(v.id).running, 'downloading while the adapter is connected');
    down(); m._adapterTick();
    await new Promise(r => setTimeout(r, 300));
    let r = m.view(m.get(v.id));
    assert.strictEqual(r.status, 'paused'); assert.match(r.warning, /Waiting for the network adapter "TestVPN"/);
    // starting it by hand while the adapter is gone: it waits too
    m.start(v.id); assert.ok(!m.get(v.id).running);
    up('10.8.0.2'); m._adapterTick();
    r = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('not finished: ' + JSON.stringify(m.view(m.get(v.id))))), 20000);
      const check = () => { const x = m.view(m.get(v.id)); if (x.status === 'complete' || x.status === 'error') { clearTimeout(t); m.off('update', check); resolve(x); } };
      m.on('update', check); check();
    });
    assert.strictEqual(r.status, 'complete', r.error);
    assert.strictEqual(r.warning, '');
    assert.strictEqual(fs.statSync(path.join(tmp, 'out', 'big.bin')).size, body.length);
  } finally { await m.shutdown(); srv.close(); down(); }
});

test('name lookups go through the adapter too; with the adapter gone, no lookup is made at all', async () => {
  // a DNS server that answers every A question with 10.9.8.7 and records where each question came from
  const asked = [];
  const srv = dgram.createSocket('udp4');
  srv.on('message', (q, from) => {
    asked.push(from.address);
    let i = 12; while (q[i]) i += q[i] + 1; const qEnd = i + 5;
    const head = Buffer.from(q.subarray(0, 12)); head.writeUInt16BE(0x8180, 2); head.writeUInt16BE(1, 6); head.writeUInt16BE(0, 8); head.writeUInt16BE(0, 10);
    const type = q.readUInt16BE(i + 1);
    if (type !== 1) { head.writeUInt16BE(0, 6); return srv.send(Buffer.concat([head, q.subarray(12, qEnd)]), from.port, from.address); }
    const ans = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 10, 9, 8, 7]);
    srv.send(Buffer.concat([head, q.subarray(12, qEnd), ans]), from.port, from.address);
  });
  await new Promise(r => srv.bind(0, '127.0.0.1', r));
  const dns = require('dns');
  try {
    up('127.0.0.1');
    netbind.configure({ name: 'TestVPN', killSwitch: true, dnsServers: ['127.0.0.1:' + srv.address().port] });
    const a = await new Promise((resolve, reject) => dns.lookup('bound.example.test', (e, addr) => (e ? reject(e) : resolve(addr))));
    assert.strictEqual(a, '10.9.8.7');
    assert.deepStrictEqual([...new Set(asked)], ['127.0.0.1'], 'asked from the adapter\'s address');
    assert.strictEqual((await dns.promises.lookup('bound.example.test')).address, '10.9.8.7', 'the promise form too');
    assert.strictEqual(await new Promise(r => dns.lookup('localhost', (e, addr) => r(addr))) !== '10.9.8.7', true, 'this computer: the system\'s own lookup');
    down(); asked.length = 0;
    await assert.rejects(new Promise((resolve, reject) => dns.lookup('bound.example.test', (e, addr) => (e ? reject(e) : resolve(addr)))), e => e.code === 'EADAPTERDOWN');
    assert.strictEqual(asked.length, 0, 'kill switch: no question was sent');
    netbind.configure({ name: '' });
    assert.strictEqual(dns.lookup.name, 'lookup', 'the system\'s lookup is back when no adapter is chosen');
  } finally { srv.close(); netbind.configure({ name: '' }); down(); }
});
