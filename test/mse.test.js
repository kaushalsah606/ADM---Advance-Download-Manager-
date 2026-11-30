'use strict';
process.env.ADM_TEST_NO_LAN = '1';
// BitTorrent peer encryption (MSE/PE): RC4 and the handshake both ways, a torrent the other side doesn't have, and
// real transfers between two of the app's own torrent engines: encrypted ("required": plain is refused, and the
// wire carries no plain BitTorrent), and "prefer" with a peer that has no encryption (plain fallback).
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const mse = require('../src/mse');
const T = require('../src/torrent');
T.allowLocalNetwork(true);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-mse-'));
test.after(() => { T.setEncryption('prefer'); T.stopListening(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
const sha1 = b => crypto.createHash('sha1').update(b).digest();

test('RC4 matches the standard test vectors', () => {
  assert.strictEqual(new mse.RC4(Buffer.from('Key')).process(Buffer.from('Plaintext')).toString('hex'), 'bbf316e8d940af0ad3');
  assert.strictEqual(new mse.RC4(Buffer.from('Wiki')).process(Buffer.from('pedia')).toString('hex'), '1021bf0420');
  assert.strictEqual(new mse.RC4(Buffer.from('Secret')).process(Buffer.from('Attack at dawn')).toString('hex'), '45a01f645fc35b383552544b9bf5');
});

/** A connected pair of TCP sockets, and every byte that crossed the wire in each direction. */
async function pair() {
  const wire = { ab: [], ba: [] };
  let serverSide;
  const srv = net.createServer(s => { serverSide = s; });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const a = net.connect(srv.address().port, '127.0.0.1');
  await new Promise(r => a.once('connect', r));
  while (!serverSide) await new Promise(r => setTimeout(r, 5));
  a.on('data', d => wire.ba.push(d)); serverSide.on('data', d => wire.ab.push(d));
  return { a, b: serverSide, wire, close: () => { a.destroy(); serverSide.destroy(); srv.close(); } };
}

test('the handshake both ways: the first bytes arrive inside it, data flows encrypted both ways, nothing plain on the wire', async () => {
  const ih = crypto.randomBytes(20), other = crypto.randomBytes(20);
  // the receiver's first bytes are taken the way incoming() does, then handed to accept()
  const q = await pair();
  try {
    const hello = Buffer.concat([Buffer.from([19]), Buffer.from('BitTorrent protocol'), Buffer.alloc(8), ih, Buffer.from('-AD0000-123456789012')]);
    const got = new Promise(resolve => q.b.once('data', d => resolve(mse.accept(q.b, d, h => [other, ih].find(x => mse.req2Hash(x).equals(h)) || null))));
    const [aEnc, bRes] = await Promise.all([mse.initiate(q.a, ih, { ia: hello }), got]);
    assert.ok(bRes.infoHash.equals(ih), 'the receiver found the torrent from the hashed info-hash');
    assert.ok(bRes.data.subarray(0, hello.length).equals(hello), 'our handshake arrived inside the encrypted one');
    const toB = [], toA = [];
    bRes.sock.on('data', d => toB.push(d)); aEnc.on('data', d => toA.push(d));
    aEnc.write(Buffer.from('piece data from A')); bRes.sock.write(Buffer.from('reply from B'));
    await new Promise(r => setTimeout(r, 100));
    assert.strictEqual(Buffer.concat(toB).toString(), 'piece data from A');
    assert.strictEqual(Buffer.concat(toA).toString(), 'reply from B');
    const wire = Buffer.concat([...q.wire.ab, ...q.wire.ba]);
    for (const plain of ['BitTorrent protocol', 'piece data from A', 'reply from B']) assert.strictEqual(wire.indexOf(plain), -1, plain + ' never appears on the wire');
    assert.strictEqual(wire.indexOf(ih), -1, 'the info-hash never appears on the wire');
  } finally { q.close(); }
});

test('a peer asking for a torrent we don\'t have is refused; a peer with no encryption is noticed at once', async () => {
  const q = await pair();
  try {
    const got = new Promise(resolve => q.b.once('data', d => resolve(mse.accept(q.b, d, () => null).then(() => 'accepted', e => { q.b.destroy(); return e.message; }))));
    const init = mse.initiate(q.a, crypto.randomBytes(20)).catch(e => 'initiator: ' + e.message);
    assert.match(await got, /a torrent we do not have/);
    await init;
  } finally { q.close(); }
  const r = await pair();
  try {
    r.b.once('data', () => r.b.write(Buffer.concat([Buffer.from([19]), Buffer.from('BitTorrent protocol'), Buffer.alloc(48)]))); // answers in the clear
    const t0 = Date.now();
    await assert.rejects(mse.initiate(r.a, crypto.randomBytes(20)), e => e.plain === true);
    assert.ok(Date.now() - t0 < 2000, 'no waiting for a timeout');
  } finally { r.close(); }
});

// ---- real transfers between two of the app's torrent engines ----
const PL = 16384;
const DATA = crypto.randomBytes(PL * 6 + 333);
const pieces = Buffer.concat([...Array(Math.ceil(DATA.length / PL)).keys()].map(i => sha1(DATA.subarray(i * PL, (i + 1) * PL))));
const meta = T.fromInfo(T.encode({ name: 'enc.bin', 'piece length': PL, pieces, length: DATA.length }));
fs.writeFileSync(path.join(tmp, 'enc.bin'), DATA);

async function seeder() {
  const st = new T.Storage(meta, () => path.join(tmp, 'enc.bin'), { readOnly: true });
  await st.open();
  const ctl = new AbortController();
  const sw = new T.Swarm({ infoHash: meta.infoHash, meta, have: Buffer.alloc(Math.ceil(Math.ceil(DATA.length / PL) / 8), 0xff), signal: ctl.signal, seed: true, listenPort: 0, maxPeers: 10, transports: { tcp: true, utp: false } });
  sw.seedFor(st, 60000).catch(() => {});
  while (!sw.port) await new Promise(r => setTimeout(r, 20));
  return { sw, port: sw.port, stop: async () => { ctl.abort(); await st.close().catch(() => {}); } };
}
async function leech(name, port, encryption, ms = 30000) {
  const out = path.join(tmp, name);
  const st = new T.Storage(meta, () => path.join(out, 'enc.bin'));
  await st.open();
  const sw = new T.Swarm({ infoHash: meta.infoHash, meta, signal: AbortSignal.timeout(ms), maxPeers: 5, transports: { tcp: true, utp: false }, encryption });
  sw.addPeer('127.0.0.1', port);
  let encrypted = null;
  const shook = sw._shook.bind(sw);
  sw._shook = c => { encrypted = !!c.encrypted; return shook(c); }; // the connection the handshake completed on
  try { await sw.download(st); } finally { await st.close(); }
  return { file: fs.readFileSync(path.join(out, 'enc.bin')), encrypted };
}

test('a real transfer, encryption required on both sides: complete and correct, over an encrypted connection', async () => {
  T.setEncryption('require'); // the seeder's listener refuses plain BitTorrent
  const s = await seeder();
  try {
    const r = await leech('req', s.port, 'require');
    assert.ok(r.file.equals(DATA), 'the file arrived whole');
    assert.strictEqual(r.encrypted, true);
  } finally { await s.stop(); T.stopListening(); T.setEncryption('prefer'); }
});

test('"prefer" with a peer that has no encryption: tried encrypted, then plain, and the file still arrives', async () => {
  T.setEncryption('off'); // the seeder knows only plain BitTorrent
  const s = await seeder();
  try {
    const r = await leech('pref', s.port, 'prefer');
    assert.ok(r.file.equals(DATA));
    assert.strictEqual(r.encrypted, false, 'fell back to plain');
  } finally { await s.stop(); T.stopListening(); T.setEncryption('prefer'); }
  // and "require" against it gets nothing
  T.setEncryption('off');
  const s2 = await seeder();
  try {
    await assert.rejects(leech('req2', s2.port, 'require', 3000)); // never connects: plain BitTorrent is not accepted
  } finally { await s2.stop(); T.stopListening(); T.setEncryption('prefer'); }
});
