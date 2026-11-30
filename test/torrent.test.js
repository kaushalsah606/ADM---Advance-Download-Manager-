'use strict';
process.env.ADM_TEST_NO_LAN = '1'; // no UPnP or local peer discovery on the real network during tests
// BitTorrent: bencode, .torrent / magnet parsing, HTTP + UDP trackers, peer wire (against a mock seeder),
// magnet metadata exchange (BEP 9), piece verification, multi-file layout, resume.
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
T.allowLocalNetwork(true); // the test trackers, peers and DHT nodes are on this computer
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'advance-download-manager-torrent-'));
const PL = 32768;
const sha1 = b => crypto.createHash('sha1').update(b).digest();
const FILES = [['a.bin', crypto.randomBytes(300000)], ['sub/b.bin', crypto.randomBytes(PL * 3)], ['c.txt', Buffer.from('hello torrent')]];
const ALL = Buffer.concat(FILES.map(f => f[1]));
const pieces = b => Buffer.concat([...Array(Math.ceil(b.length / PL)).keys()].map(i => sha1(b.subarray(i * PL, (i + 1) * PL))));
const multiInfo = T.encode({ name: 'bundle', 'piece length': PL, pieces: pieces(ALL), files: FILES.map(([p, d]) => ({ length: d.length, path: p.split('/') })) });
const SINGLE = crypto.randomBytes(PL * 5 + 1234);
const singleInfo = T.encode({ name: 'single.bin', 'piece length': PL, pieces: pieces(SINGLE), length: SINGLE.length });

// ---- mock seeder (speaks the wire protocol, BEP 9 metadata) ----
function seeder(infoBuf, data, { corruptOnce = false, noExt = false } = {}) {
  const infoHash = sha1(infoBuf);
  const nPieces = Math.ceil(data.length / PL);
  const stats = { requests: 0, corrupted: 0, conns: 0 };
  let corrupted = !corruptOnce;
  const server = net.createServer(sock => {
    stats.conns++;
    let buf = Buffer.alloc(0), shook = false;
    sock.on('error', () => {});
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (!shook) {
          if (buf.length < 68) return;
          buf = buf.subarray(68); shook = true;
          const hs = Buffer.alloc(68); hs[0] = 19; hs.write('BitTorrent protocol', 1, 'latin1'); if (!noExt) hs[25] = 0x10;
          infoHash.copy(hs, 28); Buffer.from('-SEED00-123456789012').copy(hs, 48); sock.write(hs);
          if (!noExt) sock.write(T.frame(20, Buffer.concat([Buffer.from([0]), T.encode({ m: { ut_metadata: 3 }, metadata_size: infoBuf.length })])));
          const bits = Buffer.alloc(Math.ceil(nPieces / 8)); for (let i = 0; i < nPieces; i++) bits[i >> 3] |= 0x80 >> (i & 7);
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
          stats.requests++;
          const idx = m.readUInt32BE(1), begin = m.readUInt32BE(5), l = m.readUInt32BE(9);
          let block = Buffer.from(data.subarray(idx * PL + begin, idx * PL + begin + l));
          if (!corrupted && idx === 2) { corrupted = true; stats.corrupted++; block = Buffer.alloc(block.length, 0xee); }
          const head = Buffer.alloc(8); head.writeUInt32BE(idx, 0); head.writeUInt32BE(begin, 4);
          sock.write(T.frame(7, Buffer.concat([head, block])));
        } else if (m[0] === 20 && m[1] === 3) { // metadata request
          const { value } = T.decodePrefix(m.subarray(2));
          const piece = value.piece, part = infoBuf.subarray(piece * 16384, (piece + 1) * 16384);
          sock.write(T.frame(20, Buffer.concat([Buffer.from([2]), T.encode({ msg_type: 1, piece, total_size: infoBuf.length }), part])));
        }
      }
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port, infoHash, stats })));
}

const compact = (host, port) => { const b = Buffer.alloc(6); host.split('.').forEach((x, i) => { b[i] = +x; }); b.writeUInt16BE(port, 4); return b; };

function httpTracker(getPeer) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(200);
    res.end(T.encode({ interval: 60, peers: compact('127.0.0.1', getPeer()) }));
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, url: `http://127.0.0.1:${server.address().port}/announce`, seen })));
}

const mk = name => { const m = new Manager({ dataDir: path.join(tmp, name, 'data') }).load(); m.setSettings({ torrentDht: false }); return m; }; // only the test's own trackers and peers, never the real DHT
const waitDone = (m, id, ms = 30000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout; ' + JSON.stringify(m.view(m.get(id))))), ms);
  const check = () => { const v = m.view(m.get(id)); if (v.status === 'complete' || v.status === 'error') { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

test('bencode round trip and torrent / magnet parsing', () => {
  const v = { a: 1, b: [Buffer.from('x'), 'yy', -5], c: { z: 0 } };
  const back = T.decode(T.encode(v));
  assert.strictEqual(back.a, 1); assert.strictEqual(back.b[1].toString(), 'yy'); assert.strictEqual(back.b[2], -5); assert.strictEqual(back.c.z, 0);
  const file = T.encode({ announce: 'http://t/a', info: T.decode(multiInfo) });
  const meta = T.parseTorrent(file);
  assert.strictEqual(meta.infoHash.toString('hex'), sha1(multiInfo).toString('hex'));
  assert.strictEqual(meta.total, ALL.length);
  assert.deepStrictEqual(meta.files.map(f => f.path.join('/')), ['a.bin', 'sub/b.bin', 'c.txt']);
  assert.deepStrictEqual(meta.trackers, ['http://t/a']);
  const hex = meta.infoHash.toString('hex');
  const mg = T.parseMagnet(`magnet:?xt=urn:btih:${hex}&dn=My+File&tr=udp%3A%2F%2Ft.example%3A80%2Fannounce&tr=http%3A%2F%2Fh%2Fa`);
  assert.strictEqual(mg.infoHash.toString('hex'), hex); assert.strictEqual(mg.name, 'My File'); assert.strictEqual(mg.trackers.length, 2);
  const b32 = 'MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43UOV3HO6DZPI'.slice(0, 32); // 20 bytes of base32
  assert.strictEqual(T.parseMagnet(`magnet:?xt=urn:btih:${b32}`).infoHash.length, 20);
  assert.throws(() => T.parseMagnet('magnet:?dn=x'));
  assert.throws(() => T.parseTorrent(Buffer.from('d3:fooi1ee')));
});

test('path traversal in a torrent is neutralised', () => {
  const evil = T.encode({ name: '../x', 'piece length': PL, pieces: pieces(Buffer.alloc(5)), files: [{ length: 5, path: ['..', '..', 'etc', 'passwd'] }] });
  const meta = T.fromInfo(evil);
  assert.ok(meta.files[0].path.every(p => p !== '..' && !p.includes('/')));
  assert.ok(!meta.name.includes('/') && meta.name !== '..');
});

test('HTTP tracker and UDP tracker announce', async () => {
  const tr = await httpTracker(() => 4242);
  const a = await T.announce(tr.url, { infoHash: sha1(multiInfo), peerId: Buffer.alloc(20, 1), port: 6881, downloaded: 0, left: 10, event: 'started' }, new AbortController().signal);
  assert.deepStrictEqual(a.peers, [{ host: '127.0.0.1', port: 4242 }]);
  assert.match(tr.seen[0], /info_hash=%[0-9a-f]{2}/); assert.match(tr.seen[0], /compact=1/);
  tr.server.close();

  const udp = dgram.createSocket('udp4');
  await new Promise(r => udp.bind(0, '127.0.0.1', r));
  const connId = Buffer.from('0102030405060708', 'hex');
  udp.on('message', (m, rinfo) => {
    const action = m.readUInt32BE(8);
    if (action === 0) { const r = Buffer.alloc(16); r.writeUInt32BE(0, 0); m.copy(r, 4, 12, 16); connId.copy(r, 8); udp.send(r, rinfo.port, rinfo.address); }
    else if (action === 1 && m.subarray(0, 8).equals(connId)) { const r = Buffer.alloc(20); r.writeUInt32BE(1, 0); m.copy(r, 4, 12, 16); r.writeUInt32BE(30, 8); udp.send(Buffer.concat([r, compact('10.1.2.3', 6999)]), rinfo.port, rinfo.address); }
  });
  const u = await T.announce(`udp://127.0.0.1:${udp.address().port}/announce`, { infoHash: sha1(multiInfo), peerId: Buffer.alloc(20, 2), port: 6881, downloaded: 0, left: 10, event: 'started' }, new AbortController().signal);
  assert.deepStrictEqual(u.peers, [{ host: '10.1.2.3', port: 6999 }]);
  assert.strictEqual(u.interval, 30);
  udp.close();
});

test('.torrent over HTTP: multi-file torrent is downloaded, verified and laid out in a folder', async () => {
  const seed = await seeder(multiInfo, ALL);
  const tr = await httpTracker(() => seed.port);
  const file = T.encode({ announce: tr.url, info: T.decode(multiInfo) });
  const web = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/x-bittorrent' }); res.end(file); });
  await new Promise(r => web.listen(0, '127.0.0.1', r));
  const m = mk('multi');
  const v = m.add({ url: `http://127.0.0.1:${web.address().port}/bundle.torrent`, saveDir: path.join(tmp, 'out-multi'), category: 'general', startNow: false });
  assert.strictEqual(v.kind, 'torrent');
  m.start(v.id);
  const r = await waitDone(m, v.id);
  assert.strictEqual(r.status, 'complete', r.error);
  const dir = path.join(tmp, 'out-multi', 'bundle');
  for (const [p, d] of FILES) assert.ok(fs.readFileSync(path.join(dir, ...p.split('/'))).equals(d), p);
  assert.strictEqual(r.size, ALL.length);
  seed.server.close(); tr.server.close(); web.close(); m.stopAll && await m.stopAll();
});

test('magnet link: metadata comes from the peer, bad piece is detected and re-fetched', async () => {
  const seed = await seeder(singleInfo, SINGLE, { corruptOnce: true });
  const tr = await httpTracker(() => seed.port);
  const hex = sha1(singleInfo).toString('hex');
  const m = mk('magnet');
  const v = m.add({ url: `magnet:?xt=urn:btih:${hex}&dn=wrongname&tr=${encodeURIComponent(tr.url)}`, saveDir: path.join(tmp, 'out-magnet'), category: 'general', startNow: false });
  assert.strictEqual(v.kind, 'torrent');
  m.start(v.id);
  const r = await waitDone(m, v.id);
  assert.strictEqual(r.status, 'complete', r.error);
  assert.ok(fs.readFileSync(path.join(tmp, 'out-magnet', 'single.bin')).equals(SINGLE));
  assert.strictEqual(seed.stats.corrupted, 1);
  assert.ok(!fs.existsSync(path.join(tmp, 'out-magnet', 'single.bin.part')));
  seed.server.close(); tr.server.close();
});

test('pause and resume continue with the pieces that are already verified', async () => {
  const seed = await seeder(singleInfo, SINGLE);
  const tr = await httpTracker(() => seed.port);
  const file = T.encode({ announce: tr.url, info: T.decode(singleInfo) });
  const fp = path.join(tmp, 'resume.torrent'); fs.writeFileSync(fp, file);
  const m = mk('resume');
  const v = m.add({ url: require('url').pathToFileURL(fp).href, saveDir: path.join(tmp, 'out-resume'), category: 'general', startNow: false });
  // pre-seed the saved state as if the first 2 pieces had been downloaded earlier
  const d = m.get(v.id);
  d.rec.fileName = 'single.bin';
  const have = Buffer.from([0b11000000]);
  d.rec.torrent = { info: singleInfo.toString('base64'), trackers: [tr.url], have: have.toString('base64'), started: true };
  fs.mkdirSync(path.join(tmp, 'out-resume'), { recursive: true });
  const part = Buffer.alloc(SINGLE.length); SINGLE.copy(part, 0, 0, PL * 2);
  fs.writeFileSync(d.partPath, part);
  m.start(v.id);
  const r = await waitDone(m, v.id);
  assert.strictEqual(r.status, 'complete', r.error);
  assert.ok(fs.readFileSync(path.join(tmp, 'out-resume', 'single.bin')).equals(SINGLE));
  assert.ok(seed.stats.requests < Math.ceil(SINGLE.length / 16384), 'only the missing pieces were requested: ' + seed.stats.requests);
  seed.server.close(); tr.server.close();
});

test('no peers: the download ends with a clear error', async () => {
  const tr = await httpTracker(() => 1); // port 1: nothing listens
  const m = mk('nopeers');
  m.setSettings({});
  const v = m.add({ url: `magnet:?xt=urn:btih:${'ab'.repeat(20)}&tr=${encodeURIComponent(tr.url)}`, saveDir: path.join(tmp, 'out-np'), category: 'general', startNow: false });
  const d = m.get(v.id);
  const orig = T.Swarm.prototype.stallMs;
  T.Swarm.prototype.stallMs = 2500;
  m.start(v.id);
  let r;
  try { r = await waitDone(m, v.id, 20000); } finally { T.Swarm.prototype.stallMs = orig; await m.stopAll(); } // a failure must not leave it dialling
  assert.strictEqual(r.status, 'error');
  assert.match(r.error, /peer/i);
  tr.server.close();
  void d;
});
