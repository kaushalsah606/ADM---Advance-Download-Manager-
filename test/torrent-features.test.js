'use strict';
process.env.ADM_TEST_NO_LAN = '1'; // no UPnP or local peer discovery on the real network during tests
// BitTorrent: choosing files, download in order, recheck, trackers (added, refused when local), the details panel,
// peer exchange, a share-ratio limit, and that nothing on this computer or the local network is contacted by default.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const T = require('../src/torrent');
T.allowLocalNetwork(true); // the test tracker and peers are on this computer
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-tfeat-'));
const PL = 16384;
const sha1 = b => crypto.createHash('sha1').update(b).digest();
const FILES = [['a.bin', crypto.randomBytes(PL * 2 + 100)], ['b.bin', crypto.randomBytes(PL + 50)], ['c/d.bin', crypto.randomBytes(PL * 3 + 7)]];
const ALL = Buffer.concat(FILES.map(f => f[1]));
const pieces = Buffer.concat([...Array(Math.ceil(ALL.length / PL)).keys()].map(i => sha1(ALL.subarray(i * PL, (i + 1) * PL))));
const infoBuf = T.encode({ name: 'pack', 'piece length': PL, pieces, files: FILES.map(([n, d]) => ({ length: d.length, path: n.split('/') })) });
const meta = T.fromInfo(infoBuf);
const compact = (host, port) => { const b = Buffer.alloc(6); host.split('.').forEach((x, i) => { b[i] = +x; }); b.writeUInt16BE(port, 4); return b; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// the original source: all three files, shared from a folder
const srcDir = path.join(tmp, 'src', 'pack');
for (const [n, d] of FILES) { fs.mkdirSync(path.dirname(path.join(srcDir, n)), { recursive: true }); fs.writeFileSync(path.join(srcDir, n), d); }
let seedPort = 0, seedSw = null, seedStorage = null;
const seedCtl = new AbortController();
const tracker = http.createServer((req, res) => { res.writeHead(200); res.end(T.encode({ interval: 60, peers: seedPort ? compact('127.0.0.1', seedPort) : Buffer.alloc(0) })); });
let trackerUrl, torrentUrl;

test.before(async () => {
  await new Promise(r => tracker.listen(0, '127.0.0.1', r));
  trackerUrl = `http://127.0.0.1:${tracker.address().port}/announce`;
  const tf = path.join(tmp, 'pack.torrent');
  fs.writeFileSync(tf, T.encode({ announce: trackerUrl, info: T.decode(infoBuf) }));
  torrentUrl = pathToFileURL(tf).href;
  const storage = seedStorage = new T.Storage(meta, f => path.join(srcDir, ...f.path), { readOnly: true });
  await storage.open();
  seedSw = new T.Swarm({ infoHash: meta.infoHash, meta, trackers: [trackerUrl], have: Buffer.alloc(8, 0xff), signal: seedCtl.signal, seed: true, listenPort: 0, maxPeers: 20 });
  seedSw.seedFor(storage, 10 * 60000).catch(() => {});
  while (!seedSw.port) await sleep(20);
  seedPort = seedSw.port;
});
test.after(async () => { seedCtl.abort(); tracker.close(); T.stopListening(); if (seedStorage) await seedStorage.close().catch(() => {}); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

const mk = (name, s = {}) => { const m = new Manager({ dataDir: path.join(tmp, name, 'data') }).load(); m.setSettings({ torrentDht: false, torrentListenPort: 0, ...s }); return m; };
const waitFor = (m, id, pred, ms = 30000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => { m.off('update', check); reject(new Error('timeout; ' + JSON.stringify(m.view(m.get(id))))); }, ms);
  const check = () => { const v = m.view(m.get(id)); if (pred(v)) { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});
const finished = (m, id) => waitFor(m, id, v => v.status === 'complete' || v.status === 'error');

test('nothing on this computer or the local network is contacted by default', async () => {
  for (const h of ['127.0.0.1', '10.1.2.3', '192.168.0.9', '172.20.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::5', 'localhost', 'router', 'nas.local', '224.0.0.1']) assert.strictEqual(T.isLocalAddress(h), true, h);
  for (const h of ['8.8.8.8', '1.1.1.1', '2001:4860::8888', 'tracker.opentrackr.org', '172.32.0.1']) assert.strictEqual(T.isLocalAddress(h), false, h);
  T.allowLocalNetwork(false);
  try {
    const sw = new T.Swarm({ infoHash: meta.infoHash, meta, trackers: [trackerUrl], signal: new AbortController().signal });
    sw.addPeer('127.0.0.1', 5000); sw.addPeer('192.168.1.10', 5000); sw.addPeer('8.8.8.8', 5000);
    assert.deepStrictEqual([...sw.known.keys()], ['8.8.8.8:5000'], 'only the public peer is kept');
    sw.sig = new AbortController().signal;
    await sw._announce('started');
    assert.strictEqual(sw.info().trackers[0].status, 'refused', 'the tracker on this computer is never asked');
  } finally { T.allowLocalNetwork(true); }
});

test('download in order: the ticked files one after another, first and last pieces first', () => {
  const o = T.orderFor(meta, [true, false, true], true);
  // a.bin = pieces 0-2, d.bin = pieces 3-6 (b.bin shares pieces 2 and 3)
  assert.deepStrictEqual(o.slice(0, 6), [0, 2, 1, 3, 6, 5], 'first and last pieces of each file come first');
  assert.deepStrictEqual(new Set(o).size, o.length, 'no piece twice');
  assert.deepStrictEqual(T.orderFor(meta, null, false), [0, 1, 2, 2, 3, 3, 4, 5, 6].filter((x, i, a) => a.indexOf(x) === i));
  assert.deepStrictEqual([...T.wantedPieces(meta, [false, true, false])], [0, 0, 1, 1, 0, 0, 0]);
});

test('choose files: only the ticked file is made; ticking more later downloads the rest', async () => {
  const m = mk('pick');
  const l = await m.listFiles({ url: torrentUrl });
  assert.strictEqual(l.kind, 'torrent');
  assert.deepStrictEqual(l.files.map(f => f.name), ['a.bin', 'b.bin', 'c/d.bin']);
  const out = path.join(tmp, 'pick', 'out');
  const v = m.addListed({ id: l.id, indexes: [1], saveDir: out, queue: null, startNow: true }).downloads[0];
  const d1 = await finished(m, v.id);
  assert.strictEqual(d1.status, 'complete', d1.error);
  const dir = path.join(out, 'pack');
  assert.ok(fs.readFileSync(path.join(dir, 'b.bin')).equals(FILES[1][1]));
  assert.ok(!fs.existsSync(path.join(dir, 'a.bin')) && !fs.existsSync(path.join(dir, 'c', 'd.bin')), 'unticked files are not made');
  assert.ok(d1.size < ALL.length, 'the size is what the ticked file needs');
  const info = m.torrentInfo(v.id);
  assert.deepStrictEqual(info.files.map(f => f.wanted), [false, true, false]);
  assert.strictEqual(info.files[1].done, 1);
  assert.ok(info.magnet.startsWith('magnet:?xt=urn:btih:' + meta.infoHash.toString('hex')) && info.magnet.includes(encodeURIComponent(trackerUrl)));
  await m.torrentOptions(v.id, { wanted: [true, true, true] });
  assert.strictEqual(m.view(m.get(v.id)).status, 'paused', 'a finished torrent that got files back waits until resumed');
  m.start(v.id);
  const d2 = await finished(m, v.id);
  assert.strictEqual(d2.status, 'complete', d2.error);
  for (const [n, data] of FILES) assert.ok(fs.readFileSync(path.join(dir, ...n.split('/'))).equals(data), n);
  await m.shutdown();
});

test('recheck: a damaged piece is found, the torrent stops, and resuming fetches it again', async () => {
  const m = mk('recheck');
  const v = m.add({ url: torrentUrl, saveDir: path.join(tmp, 'recheck', 'out'), queue: null, startNow: true });
  const d = await finished(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  const file = path.join(d.saveDir, d.fileName, 'a.bin');
  const fd = fs.openSync(file, 'r+'); fs.writeSync(fd, Buffer.from([FILES[0][1][5] ^ 0xff]), 0, 1, 5); fs.closeSync(fd);
  const r = await m.torrentCommand(v.id, 'recheck');
  assert.deepStrictEqual([r.missing, r.good], [1, meta.pieces.length / 20 - 1]);
  assert.strictEqual(m.view(m.get(v.id)).status, 'paused');
  assert.match(m.view(m.get(v.id)).warning, /1 piece\(s\) missing or damaged/);
  m.start(v.id);
  const d2 = await finished(m, v.id);
  assert.strictEqual(d2.status, 'complete', d2.error);
  assert.ok(fs.readFileSync(file).equals(FILES[0][1]), 'the damaged piece was downloaded again');
  await m.shutdown();
});

test('add trackers: valid ones are kept, local ones refused; download in order can be switched on', async () => {
  const m = mk('trackers');
  const v = m.add({ url: torrentUrl, saveDir: path.join(tmp, 'trackers', 'out'), queue: null, startNow: true });
  await finished(m, v.id);
  T.allowLocalNetwork(false);
  try {
    const r = await m.torrentCommand(v.id, 'trackers', { trackers: 'udp://127.0.0.1:6969/announce\nhttps://tracker.example.com/announce\nnot a tracker\nftp://x.example/announce' });
    assert.strictEqual(r.added, 1);
    assert.deepStrictEqual(r.refused.map(x => x.url), ['udp://127.0.0.1:6969/announce', 'not a tracker', 'ftp://x.example/announce']);
  } finally { T.allowLocalNetwork(true); }
  assert.ok(m.get(v.id).rec.torrent.trackers.includes('https://tracker.example.com/announce'));
  await m.torrentOptions(v.id, { sequential: true, firstLast: false });
  assert.deepStrictEqual([m.view(m.get(v.id)).torrent.sequential, m.view(m.get(v.id)).torrent.firstLast], [true, false]);
  await m.shutdown();
});

test('own trackers are added to public torrents; the details show peers and trackers', async () => {
  const m = mk('own', { torrentOwnTrackers: 'udp://own.tracker.example:1337/announce\nbad' });
  const v = m.add({ url: torrentUrl, saveDir: path.join(tmp, 'own', 'out'), queue: null, startNow: true });
  const d = await finished(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  const t = m.get(v.id).rec.torrent;
  assert.ok(t.trackers.includes('udp://own.tracker.example:1337/announce') && !t.trackers.includes('bad'), JSON.stringify(t.trackers));
  assert.ok(m.torrentInfo(v.id).trackers.some(x => x.url === 'udp://own.tracker.example:1337/announce'), 'the details list it');
  await m.shutdown();
});

test('peer exchange: peers we are connected to are passed on; peers we are told about are tried', async () => {
  const sw = new T.Swarm({ infoHash: meta.infoHash, meta, signal: new AbortController().signal });
  const sent = [];
  const fake = (host, port, pex) => ({ shook: true, inbound: false, peer: { host, port }, ext: { pex }, pexSent: new Set(), extSend: (id, d) => sent.push({ to: host, id, d }) });
  const a = fake('8.8.4.4', 6881, 3), b = fake('9.9.9.9', 51413, 0), c = fake('1.0.0.1', 6000, 5);
  sw.conns = new Set([a, b, c]);
  sw._sendPex();
  assert.deepStrictEqual(sent.map(x => x.to).sort(), ['1.0.0.1', '8.8.4.4'], 'only peers that speak ut_pex get it');
  const toA = sent.find(x => x.to === '8.8.4.4');
  assert.strictEqual(toA.id, 3);
  assert.deepStrictEqual(T.compactPeers(toA.d.added).map(p => p.host).sort(), ['1.0.0.1', '9.9.9.9']);
  sent.length = 0; sw._sendPex();
  assert.strictEqual(sent.length, 0, 'nothing new: nothing sent again');
  // receiving: what a peer tells us (our ut_pex id is 1) goes to the known peers; a private torrent ignores it
  const msg = Buffer.concat([Buffer.from([1]), T.encode({ added: Buffer.concat([compact('5.6.7.8', 7000), compact('6.7.8.9', 7001)]) })]);
  const pub = new T.Swarm({ infoHash: meta.infoHash, meta, signal: new AbortController().signal });
  await T.Conn.prototype._extended.call({ s: pub, ext: {} }, msg);
  assert.deepStrictEqual([...pub.known.values()].map(p => [p.host, p.source]), [['5.6.7.8', 'pex'], ['6.7.8.9', 'pex']]);
  const priv = new T.Swarm({ infoHash: meta.infoHash, meta: { ...meta, private: true }, signal: new AbortController().signal });
  await T.Conn.prototype._extended.call({ s: priv, ext: {} }, msg);
  assert.strictEqual(priv.known.size, 0, 'a private torrent takes no peers from peer exchange');
});

test('a share-ratio limit stops sharing once the torrent has sent that much', async () => {
  const m = mk('ratio', { torrentSeedRatio: 1 });
  const v = m.add({ url: torrentUrl, saveDir: path.join(tmp, 'ratio', 'out'), queue: null, startNow: true });
  const d = await finished(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  const dl = m.get(v.id);
  for (let i = 0; i < 100 && !(dl._seed && dl._seed.swarm.port); i++) await sleep(50);
  assert.ok(dl._seed, 'sharing started (a ratio is set)');
  // another client downloads everything from the app only (the original source goes away: in this one process it would take the connection)
  seedCtl.abort(); seedPort = 0;
  for (let i = 0; i < 50 && seedSw.running; i++) await sleep(20);
  const port = dl._seed.swarm.port;
  const out = path.join(tmp, 'ratio', 'leech');
  const st = new T.Storage(meta, f => path.join(out, ...f.path));
  await st.open();
  const sw = new T.Swarm({ infoHash: meta.infoHash, meta, signal: new AbortController().signal, maxPeers: 5 });
  sw.addPeer('127.0.0.1', port);
  await sw.download(st); await st.close();
  for (let i = 0; i < 100 && dl._seed; i++) await sleep(50);
  assert.ok(dl.rec.uploaded >= ALL.length, 'uploaded: ' + dl.rec.uploaded);
  assert.strictEqual(dl._seed, null, 'sharing stopped at the ratio');
  assert.match(dl.rec.warning, /ratio of 1\.00/);
  await m.shutdown();
});
