'use strict';
process.env.ADM_TEST_NO_LAN = '1';
// uTP (BitTorrent over UDP, BEP 29): reliable, in-order transfer both ways (also with lost packets), closing, a reset
// for an unknown connection, a peer that never answers, TCP-then-uTP dialing, and a torrent from a uTP-only peer.
const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Endpoint, parse, packet } = require('../src/utp');
const T = require('../src/torrent');
T.allowLocalNetwork(true);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-utp-'));
test.after(() => { T.stopListening(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

async function exchange(loss, size) {
  const a = await Endpoint.bind(0, '127.0.0.1'), b = await Endpoint.bind(0, '127.0.0.1');
  a.loss = loss; b.loss = loss;
  const up = crypto.randomBytes(size), down = crypto.randomBytes(size);
  const got = { srv: [], cli: [] };
  await new Promise((resolve, reject) => {
    let n = 0; const fin = () => { if (++n === 2) resolve(); };
    b.on('connection', s => { s.on('data', d => got.srv.push(d)); s.on('end', fin); s.write(down); s.end(); });
    const c = a.connect(b.port, '127.0.0.1');
    c.on('connect', () => { c.write(up); c.end(); });
    c.on('data', d => got.cli.push(d)); c.on('end', fin); c.on('error', reject);
  });
  a.close(); b.close();
  return { upOk: Buffer.concat(got.srv).equals(up), downOk: Buffer.concat(got.cli).equals(down) };
}

test('uTP: 2 MB each way arrive whole and in order, and the connection closes on both sides', async () => {
  const r = await exchange(0, 2 * 1024 * 1024);
  assert.deepStrictEqual(r, { upOk: true, downOk: true });
});

test('uTP: lost packets are sent again (2% lost each way on both sides)', async () => {
  const r = await exchange(0.02, 512 * 1024);
  assert.deepStrictEqual(r, { upOk: true, downOk: true });
});

test('uTP: when the answer to the SYN is lost, the data sent meanwhile still arrives from its first byte', async () => {
  const a = await Endpoint.bind(0, '127.0.0.1'), b = await Endpoint.bind(0, '127.0.0.1');
  const out = b._out.bind(b); let dropped = false;
  b._out = (buf, port, host) => { if (!dropped && parse(buf).type === 2) { dropped = true; return; } out(buf, port, host); }; // lose the first ST_STATE
  const down = crypto.randomBytes(64 * 1024), got = [];
  await new Promise((resolve, reject) => {
    b.on('connection', s => { s.write(down); s.end(); s.on('data', () => {}); }); // sends at once, before the client knows it is connected
    const c = a.connect(b.port, '127.0.0.1');
    c.on('connect', () => c.end());
    c.on('data', d => got.push(d)); c.on('end', resolve); c.on('error', reject);
  });
  a.close(); b.close();
  assert.ok(dropped, 'the answer to the SYN was lost');
  assert.ok(Buffer.concat(got).equals(down), `received ${Buffer.concat(got).length} of ${down.length} bytes, in order`);
});

test('uTP: packets are read as BEP 29 says; an unknown connection gets a reset', async () => {
  const p = parse(packet(4, 0x1234, 7, 9, 55, 1000, Buffer.from('hi')));
  assert.deepStrictEqual([p.type, p.connId, p.seq, p.ack, p.tsDiff, p.wnd, p.data.toString()], [4, 0x1234, 7, 9, 55, 1000, 'hi']);
  assert.strictEqual(parse(Buffer.from([0x45, 0, 1])), null, 'too short');
  const ep = await Endpoint.bind(0, '127.0.0.1');
  const raw = dgram.createSocket('udp4');
  await new Promise(r => raw.bind(0, '127.0.0.1', r));
  const reply = new Promise(r => raw.once('message', m => r(parse(m))));
  raw.send(packet(0, 999, 5, 0, 0, 1000, Buffer.from('x')), ep.port, '127.0.0.1');
  const rs = await reply;
  assert.strictEqual(rs.type, 3, 'ST_RESET');
  raw.close(); ep.close();
});

test('uTP: a peer that never answers gives up with a time-out', async () => {
  const silent = dgram.createSocket('udp4'); await new Promise(r => silent.bind(0, '127.0.0.1', r));
  const ep = await Endpoint.bind(0, '127.0.0.1');
  const t0 = Date.now();
  const err = await new Promise(r => { const c = ep.connect(silent.address().port, '127.0.0.1'); c.on('error', r); c.on('connect', () => r(null)); });
  assert.ok(err && err.code === 'ETIMEDOUT', String(err));
  assert.ok(Date.now() - t0 < 10000);
  ep.close(); silent.close();
});

test('dial: a peer that refuses TCP is reached over uTP', async () => {
  const ep = await Endpoint.bind(0, '127.0.0.1');
  ep.on('connection', s => { s.write('hello over utp'); s.end(); });
  const sock = await T.dial('127.0.0.1', ep.port, { tcp: true, utp: true }); // nothing listens on that TCP port
  const text = await new Promise(r => { let t = ''; sock.on('data', d => { t += d; }); sock.on('end', () => r(t)); });
  assert.strictEqual(text, 'hello over utp');
  assert.ok(!(sock instanceof require('net').Socket), 'the uTP socket');
  ep.close();
  await assert.rejects(T.dial('127.0.0.1', 1, { tcp: true, utp: false }), /could not connect/);
});

test('a torrent downloads from a peer that takes only uTP', async () => {
  const PL = 16384, DATA = crypto.randomBytes(PL * 5 + 99);
  const pieces = Buffer.concat([...Array(Math.ceil(DATA.length / PL)).keys()].map(i => crypto.createHash('sha1').update(DATA.subarray(i * PL, (i + 1) * PL)).digest()));
  const meta = T.fromInfo(T.encode({ name: 'u.bin', 'piece length': PL, pieces, length: DATA.length }));
  const src = path.join(tmp, 'src.bin'); fs.writeFileSync(src, DATA);
  const st = new T.Storage(meta, () => src, { readOnly: true }); await st.open();
  const ctl = new AbortController();
  const seed = new T.Swarm({ infoHash: meta.infoHash, meta, trackers: ['http://127.0.0.1:1/announce'], have: Buffer.alloc(1, 0xff), signal: ctl.signal, seed: true, listenPort: 0 });
  const seeding = seed.seedFor(st, 60000).catch(() => {});
  while (!seed.port) await new Promise(r => setTimeout(r, 20));
  const out = path.join(tmp, 'got.bin');
  const ls = new T.Storage(meta, () => out); await ls.open();
  const leech = new T.Swarm({ infoHash: meta.infoHash, meta, trackers: ['http://127.0.0.1:1/announce'], signal: new AbortController().signal, transports: { tcp: false, utp: true } });
  leech.stallMs = 15000;
  leech.addPeer('127.0.0.1', seed.port);
  const kinds = [];
  const accept = seed._accept.bind(seed);
  seed._accept = (sock, buf) => { kinds.push(sock instanceof require('net').Socket ? 'tcp' : 'utp'); return accept(sock, buf); };
  await leech.download(ls); await ls.close();
  assert.ok(fs.readFileSync(out).equals(DATA), 'every piece arrived and checked');
  assert.deepStrictEqual(kinds, ['utp'], 'the seed took the connection over uTP');
  ctl.abort(); await seeding; await st.close();
});
