'use strict';
// SFTP (SSH File Transfer Protocol v3) client with no dependencies: SSH-2 transport on node:crypto.
//  key exchange   curve25519-sha256            host keys   ssh-ed25519, ecdsa-sha2-nistp256, rsa-sha2-256/512
//  ciphers        aes128-ctr, aes256-ctr       MACs        hmac-sha2-256, hmac-sha2-512, hmac-sha1
//  authentication password, public key (PEM / PKCS#8 RSA, EC P-256 or Ed25519 keys)
// The host key is remembered on first use ("trust on first use") and a changed key is refused.
const crypto = require('crypto');
const fs = require('fs');
const U = require('./util');
const { dial } = require('./ftp');

const CLIENT_ID = 'SSH-2.0-AdvanceDownloadManager_1.1';

// ---- wire helpers ----
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const str = s => { const b = Buffer.isBuffer(s) ? s : Buffer.from(s); return Buffer.concat([u32(b.length), b]); };
const mpint = b => { // unsigned big-endian bytes -> SSH mpint
  let i = 0; while (i < b.length && b[i] === 0) i++;
  const v = b.subarray(i);
  return str(v.length && v[0] & 0x80 ? Buffer.concat([Buffer.from([0]), v]) : v);
};
const nameList = a => str(a.join(','));

class Reader {
  constructor(b, o = 0) { this.b = b; this.o = o; }
  byte() { return this.b[this.o++]; }
  u32() { const v = this.b.readUInt32BE(this.o); this.o += 4; return v; }
  u64() { const v = Number(this.b.readBigUInt64BE(this.o)); this.o += 8; return v; }
  string() { const n = this.u32(); if (this.o + n > this.b.length) throw new Error('SSH: malformed data'); const v = this.b.subarray(this.o, this.o + n); this.o += n; return v; }
  rest() { return this.b.subarray(this.o); }
}

const sha = alg => d => crypto.createHash(alg).update(d).digest();
const MSG = { DISCONNECT: 1, IGNORE: 2, UNIMPL: 3, DEBUG: 4, SERVICE_REQ: 5, SERVICE_ACC: 6, EXT_INFO: 7, KEXINIT: 20, NEWKEYS: 21, KEX_INIT_C: 30, KEX_REPLY: 31,
  AUTH_REQ: 50, AUTH_FAIL: 51, AUTH_OK: 52, AUTH_BANNER: 53, AUTH_PK_OK: 60, GLOBAL_REQ: 80, REQ_FAIL: 82,
  CH_OPEN: 90, CH_CONFIRM: 91, CH_FAIL: 92, CH_WINDOW: 93, CH_DATA: 94, CH_EXT_DATA: 95, CH_EOF: 96, CH_CLOSE: 97, CH_REQ: 98, CH_SUCCESS: 99, CH_FAILURE: 100 };

const CIPHERS = { 'aes128-ctr': { name: 'aes-128-ctr', key: 16, iv: 16, block: 16 }, 'aes256-ctr': { name: 'aes-256-ctr', key: 32, iv: 16, block: 16 } };
const MACS = { 'hmac-sha2-256': { alg: 'sha256', len: 32 }, 'hmac-sha2-512': { alg: 'sha512', len: 64 }, 'hmac-sha1': { alg: 'sha1', len: 20 } };
const KEXS = ['curve25519-sha256', 'curve25519-sha256@libssh.org'];
const HOSTKEYS = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'rsa-sha2-512', 'rsa-sha2-256'];

const sshError = (msg, fatal) => Object.assign(new Error(msg), fatal ? { fatal: true } : {});

// ---- known hosts (trust on first use) ----
let knownFile = null;
const knownMem = new Map();
function setKnownHostsFile(f) { knownFile = f; }
function checkHostKey(host, port, blob) {
  const id = `${host}:${port}`, fp = 'SHA256:' + crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
  let db = knownMem;
  if (knownFile) { try { db = new Map(Object.entries(JSON.parse(fs.readFileSync(knownFile, 'utf8')))); } catch { db = new Map(); } }
  const old = db.get(id);
  if (old && old !== fp) throw sshError(`The host key of ${id} has CHANGED (was ${old}, now ${fp}). Someone may be intercepting the connection. Remove the entry from the known-hosts file only if the server was reinstalled.`, true);
  if (!old) {
    db.set(id, fp);
    if (knownFile) { try { fs.mkdirSync(require('path').dirname(knownFile), { recursive: true }); fs.writeFileSync(knownFile, JSON.stringify(Object.fromEntries(db), null, 1)); } catch { /* cannot remember: still safe for this session */ } }
  }
}

function hostKeyObject(blob) {
  const r = new Reader(blob);
  const type = r.string().toString();
  if (type === 'ssh-ed25519') return { type, key: crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: r.string().toString('base64url') }, format: 'jwk' }) };
  if (type === 'ssh-rsa') { const e = r.string(), n = r.string(); return { type, key: crypto.createPublicKey({ key: { kty: 'RSA', n: n.toString('base64url'), e: e.toString('base64url') }, format: 'jwk' }) }; }
  if (type === 'ecdsa-sha2-nistp256') {
    r.string(); const q = r.string();
    return { type, key: crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: q.subarray(1, 33).toString('base64url'), y: q.subarray(33, 65).toString('base64url') }, format: 'jwk' }) };
  }
  throw sshError('Unsupported SSH host key type: ' + type, true);
}

function verifySignature(blob, sigField, H) {
  const { type, key } = hostKeyObject(blob);
  const sr = new Reader(sigField);
  const alg = sr.string().toString(), sig = sr.string();
  if (type === 'ssh-ed25519') return alg === 'ssh-ed25519' && crypto.verify(null, H, key, sig);
  if (type === 'ssh-rsa') return crypto.verify(alg === 'rsa-sha2-512' ? 'sha512' : 'sha256', H, key, sig);
  const rr = new Reader(sig), r = rr.string(), s = rr.string();
  const pad = b => { b = b[0] === 0 ? b.subarray(1) : b; return Buffer.concat([Buffer.alloc(32 - b.length), b]); };
  return crypto.verify('sha256', H, { key, dsaEncoding: 'ieee-p1363' }, Buffer.concat([pad(r), pad(s)]));
}

// ---- private keys: PEM / PKCS#8 (Node) and the unencrypted "OpenSSH private key" format (ssh-keygen default) ----
const big = b => BigInt('0x' + (b.length ? b.toString('hex') : '0'));
const strip = b => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; return b.subarray(i); };
const b64 = b => strip(b).toString('base64url');
const unbig = n => { let h = n.toString(16); if (h.length % 2) h = '0' + h; return Buffer.from(h, 'hex'); };

function loadPrivateKey(pem) {
  if (!/BEGIN OPENSSH PRIVATE KEY/.test(pem)) return crypto.createPrivateKey(pem);
  const raw = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  const magic = 'openssh-key-v1\0';
  if (raw.toString('latin1', 0, magic.length) !== magic) throw new Error('not an OpenSSH key');
  const r = new Reader(raw, magic.length);
  const cipher = r.string().toString(), kdf = r.string().toString(); r.string();
  if (cipher !== 'none' || kdf !== 'none') throw sshError('The SFTP key file is protected by a passphrase: use a key without one (ssh-keygen -p -N "")', true);
  if (r.u32() !== 1) throw new Error('OpenSSH key file with several keys');
  r.string();
  const k = new Reader(r.string());
  if (k.u32() !== k.u32()) throw new Error('corrupt OpenSSH key');
  const type = k.string().toString();
  if (type === 'ssh-ed25519') {
    k.string(); const priv = k.string();
    return crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), priv.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
  }
  if (type === 'ssh-rsa') {
    const n = k.string(), e = k.string(), d = k.string(), qi = k.string(), p = k.string(), q = k.string();
    const D = big(d), P = big(p), Q = big(q);
    return crypto.createPrivateKey({ key: { kty: 'RSA', n: b64(n), e: b64(e), d: b64(d), p: b64(p), q: b64(q), dp: b64(unbig(D % (P - 1n))), dq: b64(unbig(D % (Q - 1n))), qi: b64(qi) }, format: 'jwk' });
  }
  if (type === 'ecdsa-sha2-nistp256') {
    k.string(); const Qp = k.string(), d = k.string();
    return crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x: Qp.subarray(1, 33).toString('base64url'), y: Qp.subarray(33, 65).toString('base64url'), d: b64(d) }, format: 'jwk' });
  }
  throw sshError('Unsupported SFTP key type: ' + type, true);
}

// ---- SSH transport ----
class Ssh {
  constructor(sock, timeout) {
    this.sock = sock; this.timeout = timeout;
    this.raw = Buffer.alloc(0); this.line = Buffer.alloc(0); this.gotId = false;
    this.inSeq = 0; this.outSeq = 0; this.dec = null; this.enc = null; this.macIn = null; this.macOut = null;
    this.inbox = []; this.waiters = []; this.err = null;
    this.chan = { remote: 0, window: 0, max: 32768, buf: [], bufLen: 0, eof: false, closed: false, consumed: 0 };
    sock.on('data', d => { try { this._onData(d); } catch (e) { this._fail(e); } });
    sock.on('error', e => this._fail(e));
    sock.on('close', () => this._fail(new Error('SFTP connection closed')));
  }

  _fail(e) { if (this.err) return; this.err = e; this._wake(); try { this.sock.destroy(); } catch { /* gone */ } }
  _wake() { const w = this.waiters; this.waiters = []; w.forEach(f => f()); }
  _wait() { return new Promise(r => this.waiters.push(r)); }
  async _until(pred) { for (;;) { if (this.err) throw this.err; const v = pred(); if (v) return v; await this._wait(); } }

  // incoming bytes: identification line first, then binary packets
  _onData(d) {
    if (!this.gotId) {
      this.line = Buffer.concat([this.line, d]);
      for (;;) {
        const nl = this.line.indexOf(10);
        if (nl < 0) { if (this.line.length > 65536) throw sshError('SSH: no identification string', true); return; }
        const text = this.line.subarray(0, nl).toString('latin1').replace(/\r$/, '');
        this.line = this.line.subarray(nl + 1);
        if (text.startsWith('SSH-')) {
          if (!/^SSH-(2\.0|1\.99)-/.test(text)) throw sshError('Server does not speak SSH 2: ' + text, true);
          this.serverId = text; this.gotId = true; d = this.line; this.line = Buffer.alloc(0); break;
        }
      }
      if (!d.length) { this._wake(); return; }
    }
    this.raw = Buffer.concat([this.raw, d]);
    this._packets();
    this._wake();
  }

  _packets() {
    for (;;) {
      if (this.hold) return; // NEWKEYS seen: the rest is encrypted with keys we have not installed yet
      const blk = this.dec ? this.dec.block : 8, macLen = this.macIn ? this.macIn.len : 0;
      if (this.raw.length < blk) return;
      let head = this.raw.subarray(0, blk);
      if (this.dec && !this.headPlain) { this.headPlain = this.dec.cipher.update(head); }
      const plainHead = this.dec ? this.headPlain : head;
      const len = plainHead.readUInt32BE(0);
      if (len < 12 || len > 262144) throw sshError('SSH: bad packet length', true);
      const total = 4 + len;
      if (this.raw.length < total + macLen) return;
      const rest = this.dec ? this.dec.cipher.update(this.raw.subarray(blk, total)) : this.raw.subarray(blk, total);
      const packet = Buffer.concat([plainHead, rest]);
      if (this.macIn) {
        const seq = u32(this.inSeq);
        const mac = crypto.createHmac(this.macIn.alg, this.macIn.key).update(seq).update(packet).digest();
        if (!crypto.timingSafeEqual(mac, this.raw.subarray(total, total + macLen))) throw sshError('SSH: MAC check failed', true);
      }
      this.headPlain = null;
      this.raw = this.raw.subarray(total + macLen);
      this.inSeq = (this.inSeq + 1) >>> 0;
      const pad = packet[4];
      this._dispatch(packet.subarray(5, total - pad));
    }
  }

  _dispatch(p) {
    const t = p[0];
    const c = this.chan;
    switch (t) {
      case MSG.IGNORE: case MSG.DEBUG: case MSG.EXT_INFO: case MSG.AUTH_BANNER: return;
      case MSG.DISCONNECT: throw sshError('SSH: server closed the connection: ' + (p.length > 9 ? new Reader(p, 5).string().toString() : ''), false);
      case MSG.GLOBAL_REQ: { const r = new Reader(p, 1); r.string(); if (r.byte()) this.send(Buffer.from([MSG.REQ_FAIL])); return; }
      case MSG.CH_WINDOW: c.window += new Reader(p, 5).u32(); return;
      case MSG.CH_DATA: { const d = new Reader(p, 5).string(); c.buf.push(Buffer.from(d)); c.bufLen += d.length; return; }
      case MSG.CH_EXT_DATA: return;
      case MSG.CH_EOF: c.eof = true; return;
      case MSG.CH_CLOSE: c.closed = true; return;
      case MSG.CH_REQ: { const r = new Reader(p, 5); r.string(); if (r.byte()) this.send(Buffer.concat([Buffer.from([MSG.CH_FAILURE]), u32(c.remote)])); return; }
      case MSG.NEWKEYS: this.hold = true; this.inbox.push(Buffer.from(p)); return;
      default: this.inbox.push(Buffer.from(p));
    }
  }

  send(payload) {
    const blk = this.enc ? this.enc.block : 8;
    let pad = blk - ((5 + payload.length) % blk);
    if (pad < 4) pad += blk;
    const packet = Buffer.concat([u32(1 + payload.length + pad), Buffer.from([pad]), payload, crypto.randomBytes(pad)]);
    let out = packet;
    if (this.macOut) {
      const mac = crypto.createHmac(this.macOut.alg, this.macOut.key).update(u32(this.outSeq)).update(packet).digest();
      out = Buffer.concat([this.enc.cipher.update(packet), mac]);
    } else if (this.enc) out = this.enc.cipher.update(packet);
    this.outSeq = (this.outSeq + 1) >>> 0;
    this.sock.write(out);
  }

  next(...types) {
    return this._until(() => { const i = this.inbox.findIndex(m => !types.length || types.includes(m[0])); return i >= 0 ? this.inbox.splice(i, 1)[0] : null; });
  }

  // ---- handshake ----
  async handshake(host, port) {
    this.sock.write(CLIENT_ID + '\r\n');
    await this._until(() => this.gotId);
    const cookie = crypto.randomBytes(16);
    const kexinit = Buffer.concat([Buffer.from([MSG.KEXINIT]), cookie, nameList(KEXS), nameList(HOSTKEYS),
      nameList(Object.keys(CIPHERS)), nameList(Object.keys(CIPHERS)), nameList(Object.keys(MACS)), nameList(Object.keys(MACS)),
      nameList(['none']), nameList(['none']), nameList([]), nameList([]), Buffer.from([0]), u32(0)]);
    this.send(kexinit);
    const sInit = await this.next(MSG.KEXINIT);
    const r = new Reader(sInit, 17);
    const lists = Array.from({ length: 10 }, () => r.string().toString().split(','));
    const pick = (mine, theirs, what) => { const v = mine.find(x => theirs.includes(x)); if (!v) throw sshError(`SSH: no common ${what} (server offers: ${theirs.join(', ')})`, true); return v; };
    const kex = pick(KEXS, lists[0], 'key exchange');
    pick(HOSTKEYS, lists[1], 'host key type');
    const encC = pick(Object.keys(CIPHERS), lists[2], 'cipher'), encS = pick(Object.keys(CIPHERS), lists[3], 'cipher');
    const macC = pick(Object.keys(MACS), lists[4], 'MAC'), macS = pick(Object.keys(MACS), lists[5], 'MAC');
    pick(['none'], lists[6], 'compression');

    const kp = crypto.generateKeyPairSync('x25519');
    const qc = Buffer.from(kp.publicKey.export({ format: 'jwk' }).x, 'base64url');
    this.send(Buffer.concat([Buffer.from([MSG.KEX_INIT_C]), str(qc)]));
    const reply = await this.next(MSG.KEX_REPLY);
    const rr = new Reader(reply, 1);
    const ks = rr.string(), qs = rr.string(), sig = rr.string();
    const shared = crypto.diffieHellman({ privateKey: kp.privateKey, publicKey: crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(qs).toString('base64url') }, format: 'jwk' }) });
    const K = mpint(shared);
    const H = sha('sha256')(Buffer.concat([str(CLIENT_ID), str(this.serverId), str(kexinit), str(sInit), str(ks), str(qc), str(qs), K]));
    if (!verifySignature(ks, sig, H)) throw sshError('SSH: the server\'s signature is invalid (possible man-in-the-middle)', true);
    checkHostKey(host, port, ks);
    this.sessionId = H;
    this.send(Buffer.from([MSG.NEWKEYS]));
    await this.next(MSG.NEWKEYS);
    const derive = (letter, n) => {
      let k = sha('sha256')(Buffer.concat([K, H, Buffer.from(letter), this.sessionId]));
      while (k.length < n) k = Buffer.concat([k, sha('sha256')(Buffer.concat([K, H, k]))]);
      return k.subarray(0, n);
    };
    const cC = CIPHERS[encC], cS = CIPHERS[encS], mC = MACS[macC], mS = MACS[macS];
    this.enc = { block: cC.block, cipher: crypto.createCipheriv(cC.name, derive('C', cC.key), derive('A', cC.iv)) };
    this.dec = { block: cS.block, cipher: crypto.createDecipheriv(cS.name, derive('D', cS.key), derive('B', cS.iv)) };
    this.macOut = { alg: mC.alg, len: mC.len, key: derive('E', mC.len) };
    this.macIn = { alg: mS.alg, len: mS.len, key: derive('F', mS.len) };
    // bytes that arrived together with NEWKEYS are encrypted: re-run the packet parser with the new state
    this.hold = false;
    this._packets();
    this._wake();
  }

  // ---- authentication ----
  async auth(user, pass, keyPem) {
    this.send(Buffer.concat([Buffer.from([MSG.SERVICE_REQ]), str('ssh-userauth')]));
    await this.next(MSG.SERVICE_ACC);
    const req = (method, extra) => Buffer.concat([Buffer.from([MSG.AUTH_REQ]), str(user), str('ssh-connection'), str(method), extra]);
    const outcome = async () => {
      const m = await this.next(MSG.AUTH_OK, MSG.AUTH_FAIL, MSG.AUTH_PK_OK);
      return m;
    };
    if (keyPem) {
      let priv;
      try { priv = loadPrivateKey(keyPem); } catch (e) { throw e.fatal ? e : sshError('Cannot read the SFTP private key (use an unencrypted OpenSSH, PEM or PKCS#8 key file)', true); }
      const pub = crypto.createPublicKey(priv), j = pub.export({ format: 'jwk' });
      let alg, blob, sign;
      if (j.kty === 'OKP') { alg = 'ssh-ed25519'; blob = Buffer.concat([str('ssh-ed25519'), str(Buffer.from(j.x, 'base64url'))]); sign = d => crypto.sign(null, d, priv); }
      else if (j.kty === 'RSA') { alg = 'rsa-sha2-256'; blob = Buffer.concat([str('ssh-rsa'), mpint(Buffer.from(j.e, 'base64url')), mpint(Buffer.from(j.n, 'base64url'))]); sign = d => crypto.sign('sha256', d, priv); }
      else if (j.kty === 'EC' && j.crv === 'P-256') {
        alg = 'ecdsa-sha2-nistp256';
        blob = Buffer.concat([str(alg), str('nistp256'), str(Buffer.concat([Buffer.from([4]), Buffer.from(j.x, 'base64url'), Buffer.from(j.y, 'base64url')]))]);
        sign = d => { const s = crypto.sign('sha256', d, { key: priv, dsaEncoding: 'ieee-p1363' }); return Buffer.concat([mpint(s.subarray(0, 32)), mpint(s.subarray(32))]); };
      } else throw sshError('Unsupported private key type', true);
      const body = Buffer.concat([Buffer.from([1]), str(alg), str(blob)]);
      const signedData = Buffer.concat([str(this.sessionId), Buffer.from([MSG.AUTH_REQ]), str(user), str('ssh-connection'), str('publickey'), body]);
      const sigBlob = sign(signedData);
      this.send(req('publickey', Buffer.concat([body, str(Buffer.concat([str(alg), str(sigBlob)]))])));
      if ((await outcome())[0] === MSG.AUTH_OK) return;
    }
    if (pass !== undefined && pass !== null && pass !== '') {
      this.send(req('password', Buffer.concat([Buffer.from([0]), str(pass)])));
      if ((await outcome())[0] === MSG.AUTH_OK) return;
    }
    throw Object.assign(sshError('SFTP login failed: wrong user name or password' + (keyPem ? ' / key' : ''), true), { realm: 'SFTP' });
  }

  // ---- channel with the sftp subsystem ----
  async openSftp() {
    const c = this.chan;
    c.window = 0;
    this.send(Buffer.concat([Buffer.from([MSG.CH_OPEN]), str('session'), u32(0), u32(4 * 1024 * 1024), u32(32768)]));
    const m = await this.next(MSG.CH_CONFIRM, MSG.CH_FAIL);
    if (m[0] === MSG.CH_FAIL) throw sshError('SFTP: the server refused to open a session channel', true);
    const r = new Reader(m, 5);
    c.remote = r.u32(); c.window = r.u32(); c.max = Math.min(r.u32(), 32768);
    this.send(Buffer.concat([Buffer.from([MSG.CH_REQ]), u32(c.remote), str('subsystem'), Buffer.from([1]), str('sftp')]));
    const ok = await this.next(MSG.CH_SUCCESS, MSG.CH_FAILURE);
    if (ok[0] === MSG.CH_FAILURE) throw sshError('The server does not offer the SFTP subsystem', true);
  }

  async sendData(buf) {
    const c = this.chan;
    for (let o = 0; o < buf.length;) {
      await this._until(() => c.closed || c.window > 0);
      if (c.closed) throw new Error('SFTP channel closed');
      const n = Math.min(buf.length - o, c.window, c.max);
      this.send(Buffer.concat([Buffer.from([MSG.CH_DATA]), u32(c.remote), str(buf.subarray(o, o + n))]));
      c.window -= n; o += n;
    }
  }

  /** Exactly n bytes of channel data. */
  async readData(n) {
    const c = this.chan;
    await this._until(() => c.bufLen >= n || c.closed || c.eof);
    if (c.bufLen < n) throw new Error('SFTP connection ended');
    const all = c.buf.length === 1 ? c.buf[0] : Buffer.concat(c.buf);
    const out = all.subarray(0, n);
    const left = all.subarray(n);
    c.buf = left.length ? [left] : []; c.bufLen = left.length;
    c.consumed += n;
    if (c.consumed >= 1024 * 1024) { this.send(Buffer.concat([Buffer.from([MSG.CH_WINDOW]), u32(c.remote), u32(c.consumed)])); c.consumed = 0; }
    return out;
  }

  close() { try { this.sock.destroy(); } catch { /* gone */ } }
}

// ---- SFTP v3 ----
const FX = { INIT: 1, VERSION: 2, OPEN: 3, CLOSE: 4, READ: 5, FSTAT: 8, STAT: 17, STATUS: 101, HANDLE: 102, DATA: 103, ATTRS: 105 };
const READ_SIZE = 32768, PIPE = 16;

class Sftp {
  constructor(ssh) { this.ssh = ssh; this.id = 1; }

  async _send(type, body) { await this.ssh.sendData(Buffer.concat([u32(1 + body.length), Buffer.from([type]), body])); }
  async _recv() {
    const len = (await this.ssh.readData(4)).readUInt32BE(0);
    if (len < 1 || len > 1024 * 1024) throw new Error('SFTP: bad packet');
    const p = await this.ssh.readData(len);
    return { type: p[0], r: new Reader(p, 1) };
  }

  async init() {
    await this._send(FX.INIT, u32(3));
    const { type } = await this._recv();
    if (type !== FX.VERSION) throw new Error('SFTP: unexpected answer to INIT');
  }

  _status(r) {
    r.u32(); const code = r.u32(), msg = r.rest().length > 4 ? r.string().toString() : '';
    return { code, msg };
  }

  _fail(st, what) {
    return sshError(`SFTP: ${what}: ${st.msg || ['ok', 'end of file', 'no such file', 'permission denied', 'failure'][st.code] || 'error ' + st.code}`, st.code === 2 || st.code === 3);
  }

  async request(type, body) {
    const id = this.id++;
    await this._send(type, Buffer.concat([u32(id), body]));
    const m = await this._recv();
    return m;
  }

  async open(p) {
    const m = await this.request(FX.OPEN, Buffer.concat([str(p), u32(1), u32(0)]));
    if (m.type === FX.STATUS) throw this._fail(this._status(m.r), 'cannot open ' + p);
    m.r.u32(); return m.r.string();
  }

  async fstat(h) {
    const m = await this.request(FX.FSTAT, str(h));
    if (m.type === FX.STATUS) throw this._fail(this._status(m.r), 'cannot read file attributes');
    m.r.u32();
    const flags = m.r.u32(), out = { size: null, mtime: null };
    if (flags & 1) out.size = m.r.u64();
    if (flags & 2) { m.r.u32(); m.r.u32(); }
    if (flags & 4) m.r.u32();
    if (flags & 8) { m.r.u32(); out.mtime = m.r.u32(); }
    return out;
  }

  async close(h) { try { await this.request(FX.CLOSE, str(h)); } catch { /* connection going away */ } }

  /** Pipelined reads of [start, end): yields the data in order. */
  async *read(h, start, end) {
    const pending = new Map(); // id -> { off, len }
    const done = new Map(); // off -> Buffer
    let nextReq = start, expect = start, eofAt = Infinity;
    const retry = [];
    const send = async (off, len) => {
      const id = this.id++;
      pending.set(id, { off, len });
      await this._send(FX.READ, Buffer.concat([u32(id), str(h), u64(off), u32(len)]));
    };
    for (;;) {
      while (pending.size < PIPE && (retry.length || (nextReq < end && nextReq < eofAt))) {
        if (retry.length) { const q = retry.shift(); await send(q.off, q.len); continue; }
        const len = Math.min(READ_SIZE, end - nextReq);
        await send(nextReq, len); nextReq += len;
      }
      if (expect >= end || expect >= eofAt) return;
      if (!pending.size) throw new Error('SFTP: stalled');
      const m = await this._recv();
      const id = m.r.u32(), req = pending.get(id);
      if (!req) continue;
      pending.delete(id);
      if (m.type === FX.DATA) {
        const d = Buffer.from(m.r.string());
        if (d.length) done.set(req.off, d);
        if (d.length < req.len) { if (d.length) retry.push({ off: req.off + d.length, len: req.len - d.length }); else eofAt = Math.min(eofAt, req.off); }
      } else if (m.type === FX.STATUS) {
        const code = m.r.u32();
        if (code === 1) eofAt = Math.min(eofAt, req.off); else throw this._fail({ code, msg: m.r.rest().length > 4 ? m.r.string().toString() : '' }, 'read failed');
      }
      for (;;) {
        const d = done.get(expect);
        if (!d) break;
        done.delete(expect); expect += d.length;
        yield d;
      }
    }
  }
}

// ---- public API ----
function target(urlStr, creds) {
  const u = new URL(urlStr);
  let p = decodeURIComponent(u.pathname);
  if (p.startsWith('/~/')) p = p.slice(3); // relative to the home folder
  return {
    host: u.hostname.replace(/^\[|\]$/g, ''), port: +u.port || 22,
    user: decodeURIComponent(u.username) || creds.user || '',
    pass: u.password ? decodeURIComponent(u.password) : creds.pass,
    key: creds.key, path: p,
  };
}

async function session(urlStr, creds, timeout, signal, proxyCfg) {
  const t = target(urlStr, creds || {});
  if (!t.user) throw Object.assign(sshError('SFTP needs a user name', true), { realm: 'SFTP' });
  const sock = await dial(t.host, t.port, timeout, signal, proxyCfg, creds && creds.lookup);
  sock.setTimeout(timeout || 30000, () => sock.destroy(new Error('SFTP connection timed out')));
  const onAbort = () => sock.destroy(U.abortError());
  signal && signal.addEventListener('abort', onAbort, { once: true });
  const ssh = new Ssh(sock, timeout);
  try {
    await ssh.handshake(t.host, t.port);
    await ssh.auth(t.user, t.pass, t.key);
    await ssh.openSftp();
    const sftp = new Sftp(ssh);
    await sftp.init();
    return { ssh, sftp, t };
  } catch (e) {
    ssh.close();
    if (signal && signal.aborted) throw U.abortError();
    throw e;
  }
}

async function probe(urlStr, creds, timeout, signal, proxyCfg) {
  const { ssh, sftp, t } = await session(urlStr, creds, timeout, signal, proxyCfg);
  try {
    const h = await sftp.open(t.path);
    const a = await sftp.fstat(h);
    await sftp.close(h);
    if (a.size == null) throw sshError('SFTP: the server did not report a file size', true);
    return { size: a.size, resumable: a.size > 0, lastModified: a.mtime ? new Date(a.mtime * 1000).toUTCString() : null, name: t.path.split('/').pop() };
  } finally { ssh.close(); }
}

/** Async generator of data chunks for [start, end) (end omitted: to the end of the file). */
async function* chunks(urlStr, creds, start, end, timeout, signal, proxyCfg) {
  const { ssh, sftp, t } = await session(urlStr, creds, timeout, signal, proxyCfg);
  try {
    const h = await sftp.open(t.path);
    if (end == null) end = (await sftp.fstat(h)).size;
    yield* sftp.read(h, start, end);
    await sftp.close(h);
  } finally { ssh.close(); }
}

module.exports = { probe, chunks, setKnownHostsFile };
