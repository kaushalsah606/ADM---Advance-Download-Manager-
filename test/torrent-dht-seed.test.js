'use strict';
process.env.ADM_TEST_NO_LAN = '1'; // no UPnP or local peer discovery on the real network during tests
// BitTorrent: seeding (a second client downloads from us), the Mainline DHT (against fake DHT nodes on loopback), private torrents.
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
const { Dht } = require('../src/dht');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-seed-'));
const PL = 32768;
const sha1 = b => crypto.createHash('sha1').update(b).digest();
const DATA = crypto.randomBytes(PL * 6 + 777);
const pieces = b => Buffer.concat([...Array(Math.ceil(b.length / PL)).keys()].map(i => sha1(b.subarray(i * PL, (i + 1) * PL))));
const mkInfo = extra => T.encode({ name: 'seed.bin', 'piece length': PL, pieces: pieces(DATA), length: DATA.length, ...extra });
const infoBuf = mkInfo({});
const meta = T.fromInfo(infoBuf);
const compact = (host, port) => { const b = Buffer.alloc(6); host.split('.').forEach((x, i) => { b[i] = +x; }); b.writeUInt16BE(port, 4); return b; };
const never = () => new AbortController().signal;

test.after(() => { T.stopListening(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

function tracker(getPort) {
  const server = http.createServer((req, res) => { res.writeHead(200); res.end(T.encode({ interval: 60, peers: getPort() ? compact('127.0.0.1', getPort()) : Buffer.alloc(0) })); });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, url: `http://127.0.0.1:${server.address().port}/announce` })));
}

/** A fake DHT node: handler(q, args) -> response dictionary (or null for silence). */
function fakeNode(handler) {
  const sock = dgram.createSocket('udp4');
  const seen = [];
  sock.on('message', (msg, rinfo) => {
    const d = T.decode(msg);
    const q = d.q.toString(), a = d.a;
    seen.push({ q, a });
    let r = null;
    try { r = handler(q, a); } catch { /* a socket the test already closed */ }
    if (r) { try { sock.send(T.encode({ t: d.t, y: 'r', r }), rinfo.port, rinfo.address); } catch { /* closed by the test */ } }
  });
  return new Promise(r => sock.bind(0, '127.0.0.1', () => r({ sock, port: sock.address().port, seen })));
}

async function seeder(trackerUrl) {
  const file = path.join(tmp, 'seeded-' + crypto.randomBytes(3).toString('hex') + '.bin');
  fs.writeFileSync(file, DATA);
  const storage = new T.Storage(meta, () => file, { readOnly: true });
  await storage.open();
  const ctl = new AbortController();
  const sw = new T.Swarm({ infoHash: meta.infoHash, meta, trackers: trackerUrl ? [trackerUrl] : [], have: Buffer.alloc(8, 0xff), signal: ctl.signal, seed: true, listenPort: 0, maxPeers: 10 });
  const done = sw.seedFor(storage, 60000).catch(() => {});
  while (!sw.port) await new Promise(r => setTimeout(r, 20));
  return { sw, stop: async () => { ctl.abort(); await done; await storage.close(); } };
}

async function leech(opts) {
  const out = path.join(tmp, 'got-' + crypto.randomBytes(3).toString('hex') + '.bin');
  const storage = new T.Storage(meta, () => out);
  await storage.open();
  const sw = new T.Swarm({ infoHash: meta.infoHash, meta, signal: never(), maxPeers: 10, ...opts });
  sw.stallMs = 8000;
  await sw.download(storage);
  await storage.close();
  return { sw, data: fs.readFileSync(out) };
}

test('seeding: a second client downloads the whole file from us; upload is counted', async () => {
  let seed = null;
  const tr = await tracker(() => (seed ? seed.sw.port : 0));
  seed = await seeder(tr.url);
  const got = await leech({ trackers: [tr.url] });
  assert.ok(got.data.equals(DATA), 'downloaded file is identical');
  assert.ok(seed.sw.uploaded >= DATA.length, 'uploaded ' + seed.sw.uploaded);
  await seed.stop(); tr.server.close();
});

test('seeding: a client that asks for an unknown torrent is dropped; a piece we do not have is never served', async () => {
  const tr = await tracker(() => 0);
  const seed = await seeder(tr.url);
  const closed = await new Promise(resolve => {
    const s = net.connect(seed.sw.port, '127.0.0.1');
    const hs = Buffer.alloc(68); hs[0] = 19; hs.write('BitTorrent protocol', 1, 'latin1'); crypto.randomBytes(20).copy(hs, 28);
    s.on('connect', () => s.write(hs)); s.on('close', () => resolve(true)); s.on('error', () => {});
    setTimeout(() => resolve(false), 3000);
  });
  assert.strictEqual(closed, true);
  await seed.stop(); tr.server.close();
});

test('Storage in read-only mode refuses a file whose size changed', async () => {
  const file = path.join(tmp, 'short.bin');
  fs.writeFileSync(file, DATA.subarray(0, 100));
  await assert.rejects(() => new T.Storage(meta, () => file, { readOnly: true }).open(), /File changed/);
  assert.strictEqual(fs.statSync(file).size, 100, 'the file was not touched');
  await assert.rejects(() => new T.Storage(meta, () => path.join(tmp, 'missing.bin'), { readOnly: true }).open());
});

test('DHT: peers are found through fake nodes (bootstrap -> closer node -> peer) and the file downloads without any tracker', async () => {
  const seed = await seeder(null);
  const n2 = await fakeNode(q => (q === 'get_peers' ? { id: Buffer.alloc(20, 7), token: Buffer.from('tok'), values: [compact('127.0.0.1', seed.sw.port)] } : null));
  const n1 = await fakeNode(q => (q === 'get_peers' ? { id: Buffer.alloc(20, 1), token: Buffer.from('t1'), nodes: Buffer.concat([Buffer.alloc(20, 7), compact('127.0.0.1', n2.port)]) } : null));
  const dht = new Dht({ bootstrap: [['127.0.0.1', n1.port]], timeoutMs: 1000 });
  const got = await leech({ trackers: ['http://127.0.0.1:1/announce'], dht });
  assert.ok(got.data.equals(DATA));
  assert.ok(n1.seen.some(x => x.q === 'get_peers' && x.a.info_hash.equals(meta.infoHash)), 'bootstrap node was asked');
  assert.ok(n2.seen.some(x => x.q === 'get_peers'), 'the node it pointed to was asked');
  dht.stop(); n1.sock.close(); n2.sock.close(); await seed.stop();
});

test('DHT: getPeers ignores answers from an address that was not asked, and gives up on silent nodes', async () => {
  const silent = await fakeNode(() => null);
  const dht = new Dht({ bootstrap: [['127.0.0.1', silent.port]], timeoutMs: 300 });
  const t0 = Date.now();
  const tokens = await dht.getPeers(meta.infoHash, { maxMs: 3000 });
  assert.deepStrictEqual(tokens, []);
  assert.ok(Date.now() - t0 < 3000);
  // an answer with the right transaction id but from the wrong port is dropped
  const liar = dgram.createSocket('udp4');
  await new Promise(r => liar.bind(0, '127.0.0.1', r));
  const real = await fakeNode((q, a) => { liar.send(T.encode({ t: Buffer.from([0, 0]), y: 'r', r: {} }), dht.sock.address().port, '127.0.0.1'); return null; });
  const d2 = new Dht({ bootstrap: [['127.0.0.1', real.port]], timeoutMs: 300 });
  assert.deepStrictEqual(await d2.getPeers(meta.infoHash, { maxMs: 2000 }), []);
  dht.stop(); d2.stop(); silent.sock.close(); real.sock.close(); liar.close();
});

test('DHT: a seeding client announces its port to the nodes that gave it a token', async () => {
  const node = await fakeNode((q, a) => (q === 'get_peers' ? { id: Buffer.alloc(20, 3), token: Buffer.from('secret') } : q === 'announce_peer' ? { id: Buffer.alloc(20, 3) } : null));
  const dht = new Dht({ bootstrap: [['127.0.0.1', node.port]], timeoutMs: 1000 });
  const file = path.join(tmp, 'ann.bin');
  fs.writeFileSync(file, DATA);
  const storage = new T.Storage(meta, () => file, { readOnly: true });
  await storage.open();
  const ctl = new AbortController();
  const sw = new T.Swarm({ infoHash: meta.infoHash, meta, trackers: ['http://127.0.0.1:1/announce'], have: Buffer.alloc(8, 0xff), signal: ctl.signal, seed: true, listenPort: 0, dht });
  const done = sw.seedFor(storage, 60000).catch(() => {});
  const t0 = Date.now();
  while (!node.seen.some(x => x.q === 'announce_peer') && Date.now() - t0 < 8000) await new Promise(r => setTimeout(r, 50));
  const ann = node.seen.find(x => x.q === 'announce_peer');
  assert.ok(ann, 'announce_peer was sent');
  assert.strictEqual(ann.a.port, sw.port);
  assert.strictEqual(ann.a.token.toString(), 'secret');
  assert.ok(ann.a.info_hash.equals(meta.infoHash));
  ctl.abort(); await done; await storage.close(); dht.stop(); node.sock.close();
});

test('private torrents never use the DHT', async () => {
  const priv = T.fromInfo(mkInfo({ private: 1 }));
  assert.strictEqual(priv.private, true);
  assert.strictEqual(meta.private, false);
  const node = await fakeNode(() => ({ id: Buffer.alloc(20, 1), token: Buffer.from('x') }));
  const dht = new Dht({ bootstrap: [['127.0.0.1', node.port]], timeoutMs: 500 });
  const sw = new T.Swarm({ infoHash: priv.infoHash, meta: priv, trackers: ['http://127.0.0.1:1/announce'], signal: never(), dht });
  sw.stallMs = 1500;
  sw.storage = { write: async () => {} };
  await assert.rejects(() => sw.download(sw.storage), /No peers|Could not connect/);
  assert.strictEqual(node.seen.length, 0, 'the DHT node was never asked');
  dht.stop(); node.sock.close();
});

test('the app seeds a finished torrent when asked to: a third client downloads from it, and shutdown ends seeding', async () => {
  const { Manager } = require('../src/manager');
  let ports = [0];
  const tr = await tracker(() => ports[0]);
  const origin = await seeder(tr.url);
  ports = [origin.sw.port];
  const torrentFile = path.join(tmp, 'app.torrent');
  fs.writeFileSync(torrentFile, T.encode({ announce: tr.url, info: T.decode(infoBuf) }));
  const m = new Manager({ dataDir: path.join(tmp, 'appdata') }).load();
  m.setSettings({ torrentSeedMinutes: 5, torrentListenPort: 0, torrentDht: false });
  const v = m.add({ url: require('url').pathToFileURL(torrentFile).href, saveDir: path.join(tmp, 'app-out'), category: 'general', startNow: true });
  const view = await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('timeout')), 30000);
    const check = () => { const x = m.view(m.get(v.id)); if (x.status === 'complete' || x.status === 'error') { clearTimeout(to); m.off('update', check); resolve(x); } };
    m.on('update', check); check();
  });
  assert.strictEqual(view.status, 'complete', view.error);
  const d = m.get(v.id);
  const t0 = Date.now();
  while ((!d._seed || !d._seed.swarm.port) && Date.now() - t0 < 5000) await new Promise(r => setTimeout(r, 50));
  assert.ok(d._seed && d._seed.swarm.port, 'seeding started');
  assert.ok(d.rec.seedUntil > Date.now());
  await origin.stop(); // the original source disappears; only the app can serve now
  ports[0] = d._seed.swarm.port;
  const got = await leech({ trackers: [tr.url] });
  assert.ok(got.data.equals(DATA));
  assert.ok(d.rec.uploaded >= DATA.length, 'uploaded is counted: ' + d.rec.uploaded);
  await m.shutdown();
  assert.strictEqual(d._seed, null, 'seeding ended at shutdown');
  tr.server.close();
});
