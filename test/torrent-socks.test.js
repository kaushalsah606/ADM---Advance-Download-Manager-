'use strict';
process.env.ADM_TEST_NO_LAN = '1'; // no UPnP or local peer discovery on the real network during tests
// Torrents through a SOCKS5 proxy (peers and HTTP trackers go through it; UDP trackers, uTP, DHT and incoming
// connections are off), a per-torrent upload limit, and the DHT closing its socket when no torrent runs.
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const http = require('http');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const T = require('../src/torrent');
T.allowLocalNetwork(true); // the test tracker and peer are on this computer
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-torrent-socks-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const PL = 32768;
const sha1 = b => crypto.createHash('sha1').update(b).digest();
const DATA = crypto.randomBytes(PL * 4 + 999);
const pieces = b => Buffer.concat([...Array(Math.ceil(b.length / PL)).keys()].map(i => sha1(b.subarray(i * PL, (i + 1) * PL))));
const INFO = T.encode({ name: 'through-socks.bin', 'piece length': PL, pieces: pieces(DATA), length: DATA.length });
const HASH = sha1(INFO);

// a seeder that speaks just enough of the wire protocol (handshake, BEP 9 metadata, bitfield, unchoke, pieces)
function seeder() {
  const n = Math.ceil(DATA.length / PL);
  const server = net.createServer(sock => {
    let buf = Buffer.alloc(0), shook = false;
    sock.on('error', () => {});
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (!shook) {
          if (buf.length < 68) return;
          buf = buf.subarray(68); shook = true;
          const hs = Buffer.alloc(68); hs[0] = 19; hs.write('BitTorrent protocol', 1, 'latin1'); hs[25] = 0x10;
          HASH.copy(hs, 28); Buffer.from('-SEED00-123456789012').copy(hs, 48); sock.write(hs);
          sock.write(T.frame(20, Buffer.concat([Buffer.from([0]), T.encode({ m: { ut_metadata: 3 }, metadata_size: INFO.length })])));
          const bits = Buffer.alloc(Math.ceil(n / 8)); for (let i = 0; i < n; i++) bits[i >> 3] |= 0x80 >> (i & 7);
          sock.write(T.frame(5, bits));
          continue;
        }
        if (buf.length < 4) return;
        const len = buf.readUInt32BE(0);
        if (buf.length < 4 + len) return;
        const m = buf.subarray(4, 4 + len); buf = buf.subarray(4 + len);
        if (!len) continue;
        if (m[0] === 2) sock.write(T.frame(1));
        else if (m[0] === 6) {
          const idx = m.readUInt32BE(1), begin = m.readUInt32BE(5), l = m.readUInt32BE(9);
          const head = Buffer.alloc(8); head.writeUInt32BE(idx, 0); head.writeUInt32BE(begin, 4);
          sock.write(T.frame(7, Buffer.concat([head, DATA.subarray(idx * PL + begin, idx * PL + begin + l)])));
        } else if (m[0] === 20 && m[1] === 3) {
          const { value } = T.decodePrefix(m.subarray(2));
          sock.write(T.frame(20, Buffer.concat([Buffer.from([2]), T.encode({ msg_type: 1, piece: value.piece, total_size: INFO.length }), INFO.subarray(value.piece * 16384, (value.piece + 1) * 16384)])));
        }
      }
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port })));
}

// a SOCKS5 server (no authentication) that records where each CONNECT went
function socks5() {
  const targets = [];
  const server = net.createServer(c => {
    c.on('error', () => {});
    c.once('data', () => {
      c.write(Buffer.from([5, 0]));
      c.once('data', req => {
        let host, at;
        if (req[3] === 1) { host = [...req.subarray(4, 8)].join('.'); at = 8; } else { host = req.subarray(5, 5 + req[4]).toString(); at = 5 + req[4]; }
        const port = req.readUInt16BE(at);
        targets.push(host + ':' + port);
        const up = net.connect({ host, port }, () => {
          c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          c.pipe(up); up.pipe(c);
        });
        up.on('error', () => c.destroy());
      });
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port, targets })));
}

const compact = port => { const b = Buffer.from([127, 0, 0, 1, 0, 0]); b.writeUInt16BE(port, 4); return b; };
const waitDone = (m, id, ms = 30000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout; ' + JSON.stringify(m.view(m.get(id))))), ms);
  const check = () => { const v = m.view(m.get(id)); if (v.status === 'complete' || v.status === 'error') { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});

test('torrents through SOCKS5: the tracker and the peer are reached through the proxy; the UDP tracker is never asked', async () => {
  const seed = await seeder();
  const proxy = await socks5();
  const announced = [];
  const tracker = http.createServer((req, res) => { announced.push(req.url); res.writeHead(200); res.end(T.encode({ interval: 60, peers: compact(seed.port) })); });
  await new Promise(r => tracker.listen(0, '127.0.0.1', r));
  const udp = dgram.createSocket('udp4'); let udpPackets = 0; udp.on('message', () => { udpPackets++; });
  await new Promise(r => udp.bind(0, '127.0.0.1', r));
  const trackers = [`http://127.0.0.1:${tracker.address().port}/announce`, `udp://127.0.0.1:${udp.address().port}/announce`];
  const magnet = `magnet:?xt=urn:btih:${HASH.toString('hex')}&${trackers.map(t => 'tr=' + encodeURIComponent(t)).join('&')}`;
  const m = new Manager({ dataDir: path.join(tmp, 'socks', 'data') }).load();
  m.setSettings({ torrentDht: false, torrentSocks: true, torrentUploadWhileDownloading: true, proxy: { ...m.settings.proxy, socks: { host: '127.0.0.1', port: proxy.port, user: '', pass: '', version: 5 } } });
  try {
    const v = m.add({ url: magnet, saveDir: path.join(tmp, 'out-socks'), category: 'general', startNow: false });
    m.start(v.id);
    const r = await waitDone(m, v.id);
    assert.strictEqual(r.status, 'complete', r.error);
    assert.ok(fs.readFileSync(path.join(tmp, 'out-socks', 'through-socks.bin')).equals(DATA));
    assert.ok(announced.length > 0, 'the HTTP tracker was asked');
    assert.ok(proxy.targets.includes('127.0.0.1:' + tracker.address().port), 'the tracker went through the proxy: ' + proxy.targets);
    assert.ok(proxy.targets.includes('127.0.0.1:' + seed.port), 'the peer went through the proxy: ' + proxy.targets);
    assert.strictEqual(udpPackets, 0, 'nothing was sent to the UDP tracker');
  } finally {
    await m.stopAll(); seed.server.close(); proxy.server.close(); tracker.close(); udp.close();
  }
});

test('torrents through SOCKS5 without a SOCKS5 proxy set: the torrent stops with a clear message, nothing is sent', async () => {
  const m = new Manager({ dataDir: path.join(tmp, 'nosocks', 'data') }).load();
  m.setSettings({ torrentDht: false, torrentSocks: true });
  try {
    const v = m.add({ url: `magnet:?xt=urn:btih:${HASH.toString('hex')}&tr=${encodeURIComponent('http://127.0.0.1:9/announce')}`, saveDir: path.join(tmp, 'out-nosocks'), category: 'general', startNow: false });
    m.start(v.id);
    const r = await waitDone(m, v.id);
    assert.strictEqual(r.status, 'error');
    assert.match(r.error, /no SOCKS5 proxy is set/);
  } finally { await m.stopAll(); }
});

test('a torrent\'s own upload limit is kept, shown and capped; 0 leaves only the overall limit', async () => {
  const m = new Manager({ dataDir: path.join(tmp, 'uplimit', 'data') }).load();
  m.setSettings({ torrentDht: false });
  try {
    const v = m.add({ url: `magnet:?xt=urn:btih:${HASH.toString('hex')}`, saveDir: path.join(tmp, 'out-up'), category: 'general', startNow: false });
    assert.strictEqual(m.setDownloadOptions(v.id, { uploadLimit: 64 }).uploadLimit, 64);
    assert.strictEqual(m.view(m.get(v.id)).uploadLimit, 64);
    assert.strictEqual(m.setDownloadOptions(v.id, { uploadLimit: -5 }).uploadLimit, 0);
  } finally { await m.stopAll(); }
});

test('the DHT closes its socket when no torrent has run for a while, and opens it again when one starts', async () => {
  T.idle.ms = 100;
  const dht = T.getDht();
  await dht.start();
  assert.ok(T.idle.dhtOpen);
  const ctl = new AbortController();
  const sw = new T.Swarm({ infoHash: HASH, trackers: [], signal: ctl.signal, dht: null });
  const run = sw.fetchMetadata().catch(() => {});
  await new Promise(r => setTimeout(r, 300));
  assert.ok(T.idle.dhtOpen, 'kept open while a torrent runs');
  ctl.abort(); await run;
  await new Promise(r => setTimeout(r, 400));
  assert.strictEqual(T.idle.active, 0);
  assert.ok(!T.idle.dhtOpen, 'closed when idle');
  await dht.start(); // a torrent starting later opens it again
  assert.ok(T.idle.dhtOpen);
  T.stopDht();
});
