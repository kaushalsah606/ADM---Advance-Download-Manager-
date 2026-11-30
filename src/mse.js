'use strict';
// BitTorrent Message Stream Encryption (MSE / PE), the encryption peers use so the traffic is not plain BitTorrent:
// a Diffie-Hellman exchange (768-bit prime, generator 2) gives a shared secret S; both sides prove they know the
// torrent's info-hash (SKEY) without sending it; everything after that is RC4 (the first 1024 key bytes dropped).
//   initiate(sock, infoHash, { ia })   we connect: resolves an encrypted socket (ia = our first bytes, the handshake)
//   accept(sock, first, skeyFor)       a peer connected: resolves { sock, infoHash, data } (data = its first bytes)
// The encrypted socket has the socket methods the peer connection uses (write, on('data'), setTimeout, destroy …).
const crypto = require('crypto');
const { EventEmitter } = require('events');

const P = BigInt('0xFFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A63A36210000000000090563');
const G = 2n;
const KEY_LEN = 96;
const VC = Buffer.alloc(8);
const CRYPTO_RC4 = 0x02, CRYPTO_PLAIN = 0x01;
const MAX_PAD = 512;

const sha1 = (...parts) => crypto.createHash('sha1').update(Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : p)))).digest();
const toBuf = n => Buffer.from(n.toString(16).padStart(KEY_LEN * 2, '0'), 'hex');
const toBig = b => BigInt('0x' + b.toString('hex'));
function modPow(b, e, m) { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; e >>= 1n; b = (b * b) % m; } return r; }
const xor = (a, b) => { const o = Buffer.alloc(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] ^ b[i]; return o; };
const pad = () => crypto.randomBytes(crypto.randomInt(0, MAX_PAD + 1));

/** RC4 (in JavaScript: OpenSSL 3, which Node uses, keeps it only in its legacy provider). */
class RC4 {
  constructor(key) {
    const s = new Uint8Array(256);
    for (let i = 0; i < 256; i++) s[i] = i;
    for (let i = 0, j = 0; i < 256; i++) { j = (j + s[i] + key[i % key.length]) & 255; const t = s[i]; s[i] = s[j]; s[j] = t; }
    this.s = s; this.i = 0; this.j = 0;
  }
  process(buf) {
    const s = this.s, out = Buffer.allocUnsafe(buf.length);
    let i = this.i, j = this.j;
    for (let k = 0; k < buf.length; k++) {
      i = (i + 1) & 255; j = (j + s[i]) & 255;
      const t = s[i]; s[i] = s[j]; s[j] = t;
      out[k] = buf[k] ^ s[(s[i] + s[j]) & 255];
    }
    this.i = i; this.j = j;
    return out;
  }
}
const rc4 = key => { const r = new RC4(key); r.process(Buffer.alloc(1024)); return r; }; // the first 1024 bytes are dropped

function keyPair() {
  const x = toBig(crypto.randomBytes(20)) || 1n; // a 160-bit private key, as the protocol asks
  return { x, y: toBuf(modPow(G, x, P)) };
}
const secret = (theirY, x) => toBuf(modPow(toBig(theirY), x, P));

/** The encrypted socket: decrypts what arrives, encrypts what is written. */
class EncryptedSocket extends EventEmitter {
  constructor(raw, enc, dec, transport) {
    super();
    this.raw = raw; this.enc = enc; this.dec = dec; this.encrypted = true; this.transport = transport;
    this.remoteAddress = raw.remoteAddress; this.remotePort = raw.remotePort;
    raw.removeAllListeners('data');
    raw.on('data', d => this.emit('data', this.dec.process(d)));
    raw.on('error', e => this.emit('error', e));
    raw.on('close', () => this.emit('close'));
    raw.on('end', () => this.emit('end'));
  }
  write(b, cb) { return this.raw.write(this.enc.process(Buffer.from(b)), cb); }
  end(b) { if (b) this.write(b); this.raw.end(); }
  destroy(e) { this.raw.destroy(e); }
  setNoDelay(v) { if (this.raw.setNoDelay) this.raw.setNoDelay(v); return this; }
  setTimeout(ms, cb) { if (this.raw.setTimeout) this.raw.setTimeout(ms, cb); return this; }
  pause() { if (this.raw.pause) this.raw.pause(); return this; }
  resume() { if (this.raw.resume) this.raw.resume(); return this; }
  get destroyed() { return !!this.raw.destroyed; }
}

/** Collects what arrives until `need(buf)` returns a result (or throws), within `ms`. */
function collect(sock, first, need, ms) {
  return new Promise((resolve, reject) => {
    let buf = first || Buffer.alloc(0), done = false;
    const finish = (err, v) => { if (done) return; done = true; clearTimeout(t); sock.removeListener('data', onData); sock.removeListener('close', onClose); sock.removeListener('error', onErr); err ? reject(err) : resolve(v); };
    const check = () => { try { const r = need(buf); if (r) finish(null, r); } catch (e) { finish(e); } };
    const onData = d => { buf = Buffer.concat([buf, d]); check(); };
    const onClose = () => finish(new Error('the peer closed the connection during the encryption handshake'));
    const onErr = e => finish(e);
    const t = setTimeout(() => finish(new Error('the encryption handshake timed out')), ms);
    sock.on('data', onData); sock.once('close', onClose); sock.once('error', onErr);
    check();
  });
}

/** We connect: the encryption handshake, with `ia` (our BitTorrent handshake) sent inside it. */
async function initiate(sock, infoHash, { ia = Buffer.alloc(0), timeout = 20000 } = {}) {
  const transport = sock.transport || (sock.constructor && sock.constructor.name === 'Socket' ? 'tcp' : 'utp');
  const { x, y } = keyPair();
  sock.write(Buffer.concat([y, pad()]));
  // their public key (the first 96 bytes), then S and the keys
  const yb = await collect(sock, null, b => {
    if (isPlainHandshake(b)) throw Object.assign(new Error('the peer has no encryption'), { plain: true }); // it answered in the clear
    return b.length >= KEY_LEN ? { yb: b.subarray(0, KEY_LEN), rest: b.subarray(KEY_LEN) } : null;
  }, timeout);
  const S = secret(yb.yb, x);
  const encA = rc4(sha1('keyA', S, infoHash)), decB = rc4(sha1('keyB', S, infoHash));
  const vcPattern = rc4(sha1('keyB', S, infoHash)).process(VC); // what their encrypted VC looks like
  const head = Buffer.alloc(8); // VC is zeros; crypto_provide; len(PadC) = 0; len(IA)
  head.writeUInt32BE(CRYPTO_RC4, 0); head.writeUInt16BE(0, 4); head.writeUInt16BE(ia.length, 6);
  sock.write(Buffer.concat([sha1('req1', S), xor(sha1('req2', infoHash), sha1('req3', S)), encA.process(Buffer.concat([VC, head, ia]))]));
  // their answer: PadB (up to 512 bytes), then encrypted VC, crypto_select, len(PadD), PadD, and the stream
  const ans = await collect(sock, yb.rest, b => {
    const at = b.indexOf(vcPattern);
    if (at < 0) { if (b.length > MAX_PAD + 8) throw new Error('the peer did not answer the encryption handshake'); return null; }
    if (b.length < at + 14) return null;
    const probe = rc4(sha1('keyB', S, infoHash)).process(b.subarray(at, at + 14)); // look ahead without moving decB
    const padD = probe.readUInt16BE(12);
    if (padD > MAX_PAD) throw new Error('bad encryption handshake from the peer');
    if (b.length < at + 14 + padD) return null;
    return { at, padD, b };
  }, timeout);
  const plain = decB.process(ans.b.subarray(ans.at));
  const select = plain.readUInt32BE(8);
  if (select !== CRYPTO_RC4) throw new Error('the peer chose no encryption');
  const out = new EncryptedSocket(sock, encA, decB, transport);
  const leftover = plain.subarray(14 + ans.padD);
  if (leftover.length) setImmediate(() => out.emit('data', leftover));
  return out;
}

/**
 * A peer connected and its first bytes are not a plain BitTorrent handshake: the encryption handshake.
 * skeyFor(hash) -> the info-hash whose HASH('req2', infoHash) it is, or null (a torrent we don't run).
 */
async function accept(sock, first, skeyFor, { timeout = 20000, allowPlain = false } = {}) {
  const transport = sock.transport || (sock.constructor && sock.constructor.name === 'Socket' ? 'tcp' : 'utp');
  const ya = await collect(sock, first, b => (b.length >= KEY_LEN ? { ya: b.subarray(0, KEY_LEN), rest: b.subarray(KEY_LEN) } : null), timeout);
  const { x, y } = keyPair();
  sock.write(Buffer.concat([y, pad()]));
  const S = secret(ya.ya, x);
  const req1 = sha1('req1', S), req3 = sha1('req3', S);
  const got = await collect(sock, ya.rest, b => {
    const at = b.indexOf(req1);
    if (at < 0) { if (b.length > MAX_PAD + 20) throw new Error('not an encryption handshake'); return null; }
    if (b.length < at + 40 + 14) return null;
    const infoHash = skeyFor(xor(b.subarray(at + 20, at + 40), req3));
    if (!infoHash) throw Object.assign(new Error('a torrent we do not have'), { unknown: true });
    const dec = rc4(sha1('keyA', S, infoHash));
    const head = dec.process(b.subarray(at + 40, at + 54)); // VC, crypto_provide, len(PadC)
    if (!head.subarray(0, 8).equals(VC)) throw new Error('bad encryption handshake from the peer');
    const padC = head.readUInt16BE(12);
    if (padC > MAX_PAD) throw new Error('bad encryption handshake from the peer');
    if (b.length < at + 54 + padC + 2) return null;
    const iaLen = dec.process(b.subarray(at + 54, at + 54 + padC + 2)).readUInt16BE(padC);
    if (b.length < at + 56 + padC + iaLen) return null;
    return { infoHash, provide: head.readUInt32BE(8), at, padC, iaLen, b };
  }, timeout);
  if (!(got.provide & CRYPTO_RC4) && !(allowPlain && got.provide & CRYPTO_PLAIN)) throw new Error('the peer offers no encryption we accept');
  const decA = rc4(sha1('keyA', S, got.infoHash)), encB = rc4(sha1('keyB', S, got.infoHash));
  const plain = decA.process(got.b.subarray(got.at + 40)); // the same bytes again, now with the stream that continues
  const ia = plain.subarray(14 + got.padC + 2, 14 + got.padC + 2 + got.iaLen);
  const rest = plain.subarray(14 + got.padC + 2 + got.iaLen);
  const answer = Buffer.alloc(14); answer.writeUInt32BE(CRYPTO_RC4, 8); answer.writeUInt16BE(0, 12); // VC, crypto_select = RC4, no PadD
  sock.write(encB.process(answer));
  return { sock: new EncryptedSocket(sock, encB, decA, transport), infoHash: got.infoHash, data: Buffer.concat([ia, rest]) };
}

/** Is this the start of a plain BitTorrent handshake? (otherwise it may be an encrypted one) */
const isPlainHandshake = b => b.length >= 20 && b[0] === 19 && b.toString('latin1', 1, 20) === 'BitTorrent protocol';
const req2Hash = infoHash => sha1('req2', infoHash);

module.exports = { initiate, accept, isPlainHandshake, req2Hash, RC4, EncryptedSocket, P };
