'use strict';
// BitTorrent client (download side): .torrent files and magnet links.
//  - bencode, .torrent / magnet parsing, info-hash
//  - HTTP(S) and UDP trackers (BEP 3, 15, 23 compact peers)
//  - peer wire protocol (BEP 3) with request pipelining, rarest-first piece choice and end-game
//  - magnet links: metadata is fetched from peers (BEP 9 / BEP 10 extension protocol)
//  - every piece is checked against its SHA-1 before it is written
//  - peers also come from the Mainline DHT (BEP 5, src/dht.js) unless the torrent is private
//  - optional seeding after the download (incoming connections, 4 upload slots, optional upload limit)
//  - uploading while downloading too, with tit-for-tat choking (the peers that send us most get our upload slots)
//  - choosing files (only the pieces of the ticked files are fetched; what a piece shares with an unticked file is kept
//    aside, so the piece can be checked), downloading in order (first and last pieces of each file first)
//  - peer exchange (BEP 11 ut_pex): peers tell each other about more peers (never for private torrents)
//  - trackers, peers and DHT nodes on this computer or the local network are never contacted (allowLocal to change it)
const mse = require('./mse');
const net = require('net');
const dgram = require('dgram');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { EventEmitter } = require('events');
const U = require('./util');

const BLOCK = 16384;
const PIPELINE = 12;
const UNCHOKE_SLOTS = 4; // peers we upload to at the same time
const FALLBACK_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
];

const sha1 = b => crypto.createHash('sha1').update(b).digest();
const { Endpoint } = require('./utp');
let utpOn = true;
/** uTP (BitTorrent over UDP) beside TCP: on unless switched off (or a proxy carries the torrents, which takes TCP only). */
function setUtp(on) { utpOn = !!on; }

// ---------------------------------------------------------------- addresses
let localDefault = false;
let blockFn = null;   // (host) -> true when the IP blocklist refuses it
let netHooks = {};    // { onListen(port), onStop(), onSwarm(hex, port, private), onSwarmEnd(hex) }: UPnP and local peer discovery
/** The IP blocklist's check (null: none). */
function setBlocklist(fn) { blockFn = typeof fn === 'function' ? fn : null; }
/** Told when the listening port opens or closes and when a torrent starts or stops taking connections. */
function setNetworkHooks(h) { netHooks = h || {}; }
const hook = (name, ...args) => { try { if (netHooks[name]) netHooks[name](...args); } catch { /* a hook never stops a torrent */ } };
/** Trackers, peers and DHT nodes on this computer or the local network are refused unless this is on (tests, LAN use). */
function allowLocalNetwork(on) { localDefault = !!on; }

/** Is `host` (a name or an IP address) on this computer or a private / local network? */
function isLocalAddress(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || /\.(localhost|local|lan|home\.arpa|internal|intranet|corp|home)$/.test(h)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const a = +m[1], b = +m[2];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 192 && b === 0 && +m[3] === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (h.includes(':')) {
    if (h === '::' || h === '::1') return true;
    const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (v4) return isLocalAddress(v4[1]);
    return /^(f[cd]|fe[89ab])/.test(h);
  }
  return !h.includes('.'); // a single-label name is a local one
}

const trackerChecks = new Map(); // host -> Promise<boolean> (true = local)
/** A tracker whose host is, or resolves to, a local address. Names are looked up once (cached). */
function trackerIsLocal(url) {
  let host;
  try { host = new URL(url).hostname.replace(/^\[|\]$/g, ''); } catch { return Promise.resolve(true); }
  if (isLocalAddress(host)) return Promise.resolve(true);
  if (/^[\d.]+$/.test(host) || host.includes(':')) return Promise.resolve(false);
  if (!trackerChecks.has(host)) {
    trackerChecks.set(host, new Promise(resolve => require('dns').lookup(host, { all: true }, (err, addrs) => resolve(!err && addrs.some(a => isLocalAddress(a.address))))));
    if (trackerChecks.size > 2000) trackerChecks.delete(trackerChecks.keys().next().value);
  }
  return trackerChecks.get(host);
}

/** A tracker address that may be kept: http, https or udp, with a host. */
const validTracker = t => { try { const u = new URL(String(t).trim()); return /^(https?|udp):$/.test(u.protocol) && !!u.hostname; } catch { return false; } };

/** A magnet link for a torrent: its hash, name and trackers. */
function magnetOf(infoHash, name, trackers = []) {
  const hex = Buffer.isBuffer(infoHash) ? infoHash.toString('hex') : String(infoHash);
  return 'magnet:?xt=urn:btih:' + hex + (name ? '&dn=' + encodeURIComponent(name) : '') + trackers.map(t => '&tr=' + encodeURIComponent(t)).join('');
}

// ---------------------------------------------------------------- bencode
function decodeAt(buf, pos, spans) {
  const c = buf[pos];
  if (c === 0x69) { // i<digits>e
    const e = buf.indexOf(0x65, pos);
    if (e < 0) throw new Error('bad bencode integer');
    const n = Number(buf.toString('latin1', pos + 1, e));
    if (!Number.isFinite(n)) throw new Error('bad bencode integer');
    return { v: n, end: e + 1 };
  }
  if (c === 0x6c) { // list
    const out = []; pos++;
    while (buf[pos] !== 0x65) { if (pos >= buf.length) throw new Error('bad bencode list'); const r = decodeAt(buf, pos); out.push(r.v); pos = r.end; }
    return { v: out, end: pos + 1 };
  }
  if (c === 0x64) { // dict
    const out = Object.create(null); pos++;
    while (buf[pos] !== 0x65) {
      if (pos >= buf.length) throw new Error('bad bencode dict');
      const k = decodeAt(buf, pos); pos = k.end;
      const start = pos;
      const r = decodeAt(buf, pos); pos = r.end;
      const key = k.v.toString('utf8');
      out[key] = r.v;
      if (spans) spans[key] = [start, pos];
    }
    return { v: out, end: pos + 1 };
  }
  if (c >= 0x30 && c <= 0x39) { // <len>:<bytes>
    const colon = buf.indexOf(0x3a, pos);
    if (colon < 0) throw new Error('bad bencode string');
    const len = Number(buf.toString('latin1', pos, colon));
    if (!(len >= 0) || colon + 1 + len > buf.length) throw new Error('bad bencode string');
    return { v: buf.subarray(colon + 1, colon + 1 + len), end: colon + 1 + len };
  }
  throw new Error('bad bencode data');
}

/** Decode a whole buffer. `spans` (optional) receives the [start, end) byte range of each top-level dictionary value. */
function decode(buf, spans) { return decodeAt(buf, 0, spans).v; }

/** Decode one value at the start of buf and tell where it ended (used by BEP 9 where raw data follows the dictionary). */
function decodePrefix(buf) { const r = decodeAt(buf, 0); return { value: r.v, end: r.end }; }

function encode(v) {
  if (typeof v === 'number') return Buffer.from(`i${Math.trunc(v)}e`);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([Buffer.from(b.length + ':'), b]); }
  if (Buffer.isBuffer(v)) return Buffer.concat([Buffer.from(v.length + ':'), v]);
  if (Array.isArray(v)) return Buffer.concat([Buffer.from('l'), ...v.map(encode), Buffer.from('e')]);
  const keys = Object.keys(v).filter(k => v[k] !== undefined).sort();
  return Buffer.concat([Buffer.from('d'), ...keys.flatMap(k => [encode(k), encode(v[k])]), Buffer.from('e')]);
}

// ---------------------------------------------------------------- torrent / magnet
const cleanPart = p => String(p).replace(/[\\/<>:"|?*\x00-\x1f]/g, '_').replace(/^\.+$/, '_').trim() || '_';

/** The `info` dictionary -> { infoHash, name, pieceLength, pieces, files:[{path:[..], length, offset}], total, multi } */
function fromInfo(infoBuf) {
  const info = decode(infoBuf);
  const pieceLength = info['piece length'];
  if (!(pieceLength > 0) || !Buffer.isBuffer(info.pieces) || info.pieces.length % 20) throw new Error('Invalid torrent: bad piece data');
  const name = cleanPart((info['name.utf-8'] || info.name || Buffer.from('torrent')).toString('utf8'));
  let files = [], offset = 0;
  const multi = Array.isArray(info.files);
  if (multi) {
    for (const f of info.files) {
      const parts = (f['path.utf-8'] || f.path || []).map(x => x.toString('utf8')).filter(x => x && x !== '..' && x !== '.').map(cleanPart);
      if (!parts.length || !(f.length >= 0)) throw new Error('Invalid torrent: bad file entry');
      files.push({ path: parts, length: f.length, offset }); offset += f.length;
    }
  } else {
    if (!(info.length >= 0)) throw new Error('Invalid torrent: no length');
    files = [{ path: [name], length: info.length, offset: 0 }]; offset = info.length;
  }
  if (!files.length) throw new Error('Invalid torrent: no files');
  const total = offset;
  if (info.pieces.length / 20 !== Math.ceil(total / pieceLength)) throw new Error('Invalid torrent: piece count does not match the size');
  return { infoHash: sha1(infoBuf), infoBuf, name, pieceLength, pieces: info.pieces, files, total, multi, private: info.private === 1 };
}

function trackersOf(root) {
  const out = [];
  const add = b => { if (b) { const s = b.toString('utf8').trim(); if (/^(https?|udp):\/\//i.test(s) && !out.includes(s)) out.push(s); } };
  if (Array.isArray(root['announce-list'])) for (const tier of root['announce-list']) for (const t of [].concat(tier)) add(t);
  add(root.announce);
  return out;
}

function parseTorrent(buf) {
  const spans = {};
  const root = decode(buf, spans);
  if (!root.info || !spans.info) throw new Error('Not a torrent file (no info dictionary)');
  const meta = fromInfo(buf.subarray(spans.info[0], spans.info[1]));
  meta.trackers = trackersOf(root);
  return meta;
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32(s) {
  let bits = 0, val = 0; const out = [];
  for (const ch of s.toUpperCase().replace(/=+$/, '')) {
    const i = B32.indexOf(ch); if (i < 0) throw new Error('bad base32');
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

const isMagnet = u => /^magnet:\?/i.test(String(u).trim());
const isTorrentUrl = u => { try { return /\.torrent$/i.test(new URL(u).pathname); } catch { return false; } };

function parseMagnet(uri) {
  const q = new URLSearchParams(String(uri).trim().replace(/^magnet:\?/i, ''));
  const xt = q.getAll('xt').find(x => /^urn:btih:/i.test(x));
  if (!xt) throw new Error('Magnet link without a BitTorrent hash (xt=urn:btih:...)');
  const h = xt.slice(9);
  const infoHash = /^[0-9a-f]{40}$/i.test(h) ? Buffer.from(h, 'hex') : h.length === 32 ? base32(h) : null;
  if (!infoHash || infoHash.length !== 20) throw new Error('Magnet link has an invalid hash');
  const trackers = q.getAll('tr').filter(t => /^(https?|udp):\/\//i.test(t));
  return { infoHash, name: q.get('dn') || '', trackers };
}

// ---------------------------------------------------------------- trackers
const pct = b => [...b].map(x => '%' + x.toString(16).padStart(2, '0')).join('');

function compactPeers(buf) {
  const out = [];
  for (let i = 0; i + 6 <= buf.length; i += 6) out.push({ host: `${buf[i]}.${buf[i + 1]}.${buf[i + 2]}.${buf[i + 3]}`, port: buf.readUInt16BE(i + 4) });
  return out.filter(p => p.port > 0);
}

async function announceHttp(tracker, p, signal) {
  const q = `info_hash=${pct(p.infoHash)}&peer_id=${pct(p.peerId)}&port=${p.port}&uploaded=${p.uploaded || 0}&downloaded=${p.downloaded}&left=${p.left}&compact=1&numwant=80` +
    (p.event ? '&event=' + p.event : '');
  const { res } = await U.open(tracker + (tracker.includes('?') ? '&' : '?') + q, { headers: { 'User-Agent': 'Advance-Download-Manager' }, signal, timeout: 15000, proxy: p.proxy });
  if (res.statusCode >= 400) { res.resume(); throw new Error('Tracker answered HTTP ' + res.statusCode); }
  const parts = []; for await (const c of res) parts.push(c);
  const r = decode(Buffer.concat(parts));
  if (r['failure reason']) throw new Error('Tracker: ' + r['failure reason'].toString());
  let peers = [];
  if (Buffer.isBuffer(r.peers)) peers = compactPeers(r.peers);
  else if (Array.isArray(r.peers)) peers = r.peers.map(x => ({ host: x.ip.toString(), port: x.port })).filter(x => x.port > 0);
  return { peers, interval: r.interval || 1800 };
}

async function announceUdp(tracker, p, signal) {
  const u = new URL(tracker);
  const sock = dgram.createSocket('udp4');
  const onAbort = () => sock.close();
  signal && signal.addEventListener('abort', onAbort, { once: true });
  const exchange = (packet, tx, minLen) => new Promise((resolve, reject) => {
    let tries = 0, timer;
    const onMsg = m => {
      if (m.length < minLen && !(m.length >= 8 && m.readUInt32BE(0) === 3)) return;
      if (m.readUInt32BE(4) !== tx) return;
      clearTimeout(timer); sock.off('message', onMsg);
      if (m.readUInt32BE(0) === 3) return reject(new Error('Tracker: ' + m.toString('utf8', 8)));
      resolve(m);
    };
    const send = () => {
      if (signal && signal.aborted) { sock.off('message', onMsg); return reject(U.abortError()); } // the abort handler already closed the socket
      if (++tries > 3) { sock.off('message', onMsg); return reject(new Error('UDP tracker did not answer')); }
      try {
        sock.send(packet, +u.port || 80, u.hostname, err => { if (err) { clearTimeout(timer); sock.off('message', onMsg); reject(err); } });
      } catch (e) { sock.off('message', onMsg); return reject(e); }
      timer = setTimeout(send, 4000 * tries);
    };
    sock.on('message', onMsg);
    send();
  });
  try {
    const tx1 = crypto.randomBytes(4).readUInt32BE(0);
    const c = Buffer.alloc(16);
    c.writeBigUInt64BE(0x41727101980n, 0); c.writeUInt32BE(0, 8); c.writeUInt32BE(tx1, 12);
    const cr = await exchange(c, tx1, 16);
    const connId = cr.subarray(8, 16);
    const tx2 = crypto.randomBytes(4).readUInt32BE(0);
    const a = Buffer.alloc(98);
    connId.copy(a, 0); a.writeUInt32BE(1, 8); a.writeUInt32BE(tx2, 12);
    p.infoHash.copy(a, 16); p.peerId.copy(a, 36);
    a.writeBigUInt64BE(BigInt(p.downloaded), 56); a.writeBigUInt64BE(BigInt(p.left), 64); a.writeBigUInt64BE(BigInt(p.uploaded || 0), 72);
    a.writeUInt32BE({ completed: 1, started: 2, stopped: 3 }[p.event] || 0, 80);
    a.writeInt32BE(-1, 92); a.writeUInt16BE(p.port, 96);
    const ar = await exchange(a, tx2, 20);
    return { peers: compactPeers(ar.subarray(20)), interval: ar.readUInt32BE(8) || 1800 };
  } finally {
    signal && signal.removeEventListener('abort', onAbort);
    try { sock.close(); } catch { /* already closed */ }
  }
}

const announce = (tracker, p, signal) => {
  // UDP trackers can't go through a SOCKS5 proxy (CONNECT is TCP): skipped rather than leaking the address
  if (/^udp:/i.test(tracker)) return p.socks ? Promise.reject(new Error('UDP tracker skipped: torrents go through the SOCKS5 proxy')) : announceUdp(tracker, p, signal);
  return announceHttp(tracker, p, signal);
};

// ---------------------------------------------------------------- storage
class Storage {
  /**
   * `target(file)` -> absolute path of each file. `wanted`: one flag per file (all when left out): an unticked file is
   * never created; the bytes a piece shares with one are kept in `aside` (a folder of whole pieces), so the piece can
   * be checked again later and the file filled in if it is ticked.
   */
  constructor(meta, target, { readOnly = false, wanted = null, aside = null } = {}) {
    this.meta = meta; this.target = target; this.handles = []; this.readOnly = readOnly;
    this.wanted = wanted && wanted.length === meta.files.length ? wanted.map(Boolean) : meta.files.map(() => true);
    this.aside = aside;
  }

  /** The pieces that overlap file `i`: [first, last]. */
  piecesOf(i) {
    const f = this.meta.files[i], L = this.meta.pieceLength;
    if (!f.length) return [Math.floor(f.offset / L), Math.floor(f.offset / L) - 1];
    return [Math.floor(f.offset / L), Math.floor((f.offset + f.length - 1) / L)];
  }

  _asidePath(index) { return path.join(this.aside, index + '.piece'); }

  async open() {
    for (const [fi, f] of this.meta.files.entries()) {
      if (!this.wanted[fi]) { this.handles.push(null); continue; }
      const p = this.target(f);
      if (this.readOnly) { // seeding: never change the user's files; a missing or resized file means we cannot seed
        const h = await fsp.open(p, 'r');
        this.handles.push(h);
        if ((await h.stat()).size !== f.length) { await this.close(); throw new Error('File changed: ' + p); }
        continue;
      }
      await fsp.mkdir(path.dirname(p), { recursive: true });
      const h = await fsp.open(p, fs.existsSync(p) ? 'r+' : 'w+');
      if ((await h.stat()).size !== f.length) await h.truncate(f.length);
      this.handles.push(h);
    }
    // a file ticked since: what was kept aside of its pieces goes into it
    if (this.aside && !this.readOnly && fs.existsSync(this.aside)) {
      for (const name of await fsp.readdir(this.aside)) {
        const m = /^(\d+)\.piece$/.exec(name);
        if (!m) continue;
        const buf = await fsp.readFile(path.join(this.aside, name)).catch(() => null);
        if (buf) await this._span(+m[1] * this.meta.pieceLength, buf.length, (h, from, n, at) => (h ? h.write(buf, from, n, at) : null));
      }
    }
  }

  /** Does piece `index` share bytes with an unticked file? */
  touchesUnwanted(index) {
    const L = this.meta.pieceLength, a = index * L, b = Math.min(this.meta.total, a + L);
    return this.meta.files.some((f, i) => !this.wanted[i] && f.length && f.offset < b && f.offset + f.length > a);
  }

  async _span(offset, length, op) {
    const { files } = this.meta;
    let i = 0;
    while (i < files.length && files[i].offset + files[i].length <= offset) i++;
    let done = 0;
    while (done < length && i < files.length) {
      const f = files[i];
      const inFile = offset + done - f.offset;
      const n = Math.min(length - done, f.length - inFile);
      if (n > 0) await op(this.handles[i] || null, done, n, inFile);
      done += n; i++;
    }
  }

  async write(index, buf) {
    if (this.aside && this.touchesUnwanted(index)) { // keep the whole piece aside: the unticked file's part has nowhere else to go
      await fsp.mkdir(this.aside, { recursive: true });
      await fsp.writeFile(this._asidePath(index), buf);
    }
    return this._span(index * this.meta.pieceLength, buf.length, (h, from, n, at) => (h ? h.write(buf, from, n, at) : null));
  }

  /** Bytes [begin, begin + length) of piece `index` (seeding). */
  async readRange(index, begin, length) {
    const buf = Buffer.alloc(length);
    let kept = null;
    await this._span(index * this.meta.pieceLength + begin, length, async (h, from, n, at) => {
      if (h) return h.read(buf, from, n, at);
      if (kept === null) kept = this.aside ? await fsp.readFile(this._asidePath(index)).catch(() => Buffer.alloc(0)) : Buffer.alloc(0);
      kept.copy(buf, from, begin + from, begin + from + n);
    });
    return buf;
  }

  read(index, length) { return this.readRange(index, 0, length); }

  async sync() { await Promise.all(this.handles.map(h => h && h.sync().catch(() => {}))); }
  async close() { await Promise.all(this.handles.map(h => h && h.close().catch(() => {}))); this.handles = []; }
}

// ---------------------------------------------------------------- download order
/**
 * Pieces in the order "Download in order" fetches them: the ticked files one after another, sorted by name, each from
 * its start; with `firstLast`, each file's first and last pieces come first (a video player reads both before playing).
 */
function orderFor(meta, wanted = null, firstLast = true) {
  const L = meta.pieceLength, out = [], seen = new Set();
  const push = i => { if (!seen.has(i)) { seen.add(i); out.push(i); } };
  const files = meta.files.map((f, i) => ({ f, i })).filter(x => x.f.length && (!wanted || wanted[x.i])).sort((a, b) => a.f.path.join('/').localeCompare(b.f.path.join('/')));
  const span = f => [Math.floor(f.offset / L), Math.floor((f.offset + f.length - 1) / L)];
  if (firstLast) for (const { f } of files) { const [a, b] = span(f); push(a); push(b); if (b - 1 > a) push(b - 1); }
  for (const { f } of files) { const [a, b] = span(f); for (let i = a; i <= b; i++) push(i); }
  return out;
}

/** One flag per piece: does it hold bytes of a ticked file? */
function wantedPieces(meta, wanted) {
  const n = Math.ceil(meta.total / meta.pieceLength), want = new Uint8Array(n);
  if (!wanted) return want.fill(1);
  const L = meta.pieceLength;
  meta.files.forEach((f, i) => { if (!wanted[i] || !f.length) return; for (let p = Math.floor(f.offset / L); p <= Math.floor((f.offset + f.length - 1) / L); p++) want[p] = 1; });
  return want;
}

/** Read every piece back and check it: -> the bitfield of the good ones. */
async function recheck(meta, storage, onProgress) {
  const n = Math.ceil(meta.total / meta.pieceLength), have = Buffer.alloc(Math.ceil(n / 8));
  for (let i = 0; i < n; i++) {
    const len = i === n - 1 ? meta.total - i * meta.pieceLength : meta.pieceLength;
    let buf = null;
    try { buf = await storage.read(i, len); } catch { buf = null; }
    if (buf && sha1(buf).equals(meta.pieces.subarray(i * 20, i * 20 + 20))) have[i >> 3] |= 0x80 >> (i & 7);
    if (onProgress && (i % 64 === 0 || i === n - 1)) await onProgress(i + 1, n);
  }
  return have;
}

const compactOf = peers => Buffer.concat(peers.filter(p => /^\d+\.\d+\.\d+\.\d+$/.test(p.host) && p.port > 0).map(p => { const b = Buffer.alloc(6); p.host.split('.').forEach((x, i) => { b[i] = +x; }); b.writeUInt16BE(p.port, 4); return b; }));

// ---------------------------------------------------------------- swarm
const HANDSHAKE_LEN = 68;
const frame = (id, payload = Buffer.alloc(0)) => {
  const b = Buffer.alloc(5 + payload.length);
  b.writeUInt32BE(1 + payload.length, 0); b[4] = id; payload.copy(b, 5);
  return b;
};

class Conn {
  /** inbound: { sock, buf } for a connection a peer opened to us (its handshake already read); otherwise we connect to `peer`. */
  constructor(swarm, peer, inbound) {
    this.s = swarm; this.peer = peer;
    this.amChoking = true; this.peerInterested = false; this.inbound = !!inbound;
    this.buf = Buffer.alloc(0); this.shook = false; this.choked = true; this.interested = false;
    this.bits = null; this.out = new Map(); this.cur = -1; this.bad = 0; this.closed = false;
    this.ext = { ut: 0, size: 0, pex: 0 }; this.supportsExt = false; this.busy = false; this.metaAsked = false;
    this.down = 0; this.up = 0; this.haveCount = 0; this.client = ''; this.pexSent = new Set();
    this.sock = null; this.transport = inbound ? inbound.sock.transport || (inbound.sock instanceof net.Socket ? 'tcp' : 'utp') : '';
    this.encrypted = !!(inbound && inbound.sock.encrypted);
    const attach = sock => {
      this.sock = sock;
      sock.setNoDelay(true);
      sock.setTimeout(inbound ? 120000 : 30000, () => this.close());
      sock.on('data', d => { this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d; this._drain(); });
      sock.on('error', () => this.close());
      sock.on('close', () => this.close());
    };
    const handshake = () => {
      const hs = Buffer.alloc(HANDSHAKE_LEN);
      hs[0] = 19; hs.write('BitTorrent protocol', 1, 'latin1');
      hs[25] = 0x10; // extension protocol (BEP 10)
      swarm.infoHash.copy(hs, 28); swarm.peerId.copy(hs, 48);
      return hs;
    };
    const hello = () => this.sock.write(handshake());
    if (inbound) { attach(inbound.sock); this.buf = inbound.buf; hello(); setImmediate(() => this._drain()); }
    else {
      const mode = swarm.encryption || encryptionMode;
      const plain = () => dial(peer.host, peer.port, swarm.transports, swarm.socks).then(sock => {
        if (this.closed) return sock.destroy();
        this.transport = sock instanceof net.Socket ? 'tcp' : 'utp';
        attach(sock); hello();
      }, () => this.close());
      if (mode === 'off' || peer.plainOnly) plain();
      else {
        // encrypted (MSE/PE), our handshake inside it; a peer without encryption is tried again in the clear ("prefer")
        dial(peer.host, peer.port, swarm.transports, swarm.socks).then(sock => {
          if (this.closed) return sock.destroy();
          const transport = sock instanceof net.Socket ? 'tcp' : 'utp';
          sock.transport = transport;
          return mse.initiate(sock, swarm.infoHash, { ia: handshake(), timeout: mode === 'require' ? 20000 : 10000 }).then(enc => {
            if (this.closed) return enc.destroy();
            this.transport = transport; this.encrypted = true;
            attach(enc);
          }, e => {
            sock.destroy();
            if (this.closed) return;
            if (mode === 'require') return this.close();
            peer.plainOnly = true; // remembered for this peer
            void e;
            plain();
          });
        }, () => this.close());
      }
    }
  }

  send(b) { if (!this.closed && this.sock) this.sock.write(b); }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { if (this.sock) this.sock.destroy(); } catch { /* gone */ }
    this.s._lost(this);
  }

  async _drain() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (!this.closed) {
        if (!this.shook) {
          if (this.buf.length < HANDSHAKE_LEN) break;
          const h = this.buf;
          if (h[0] !== 19 || h.toString('latin1', 1, 20) !== 'BitTorrent protocol' || !h.subarray(28, 48).equals(this.s.infoHash)) return this.close();
          if (h.subarray(48, 68).equals(this.s.peerId)) { this.s.banned.add(this.peer.host + ':' + this.peer.port); return this.close(); } // we connected to ourselves
          this.supportsExt = !!(h[25] & 0x10);
          this.shook = true; this.buf = h.subarray(HANDSHAKE_LEN);
          this.s._shook(this);
          continue;
        }
        if (this.buf.length < 4) break;
        const len = this.buf.readUInt32BE(0);
        if (len > 32 * 1024 * 1024) return this.close();
        if (this.buf.length < 4 + len) break;
        const m = this.buf.subarray(4, 4 + len);
        this.buf = this.buf.subarray(4 + len);
        if (len) await this._message(m[0], m.subarray(1));
      }
    } catch { this.close(); } finally { this.busy = false; }
    if (!this.closed && this.shook && this.buf.length >= 4 && this.buf.length >= 4 + this.buf.readUInt32BE(0)) this._drain();
  }

  async _message(id, p) {
    const s = this.s;
    switch (id) {
      case 0: this.choked = true; break;
      case 1: this.choked = false; s._fill(this); break;
      case 2: this.peerInterested = true; s._serveState(this); break;
      case 3: this.peerInterested = false; s._serveState(this); break;
      case 6: if (p.length >= 12) await s._serve(this, p.readUInt32BE(0), p.readUInt32BE(4), p.readUInt32BE(8)); break;
      case 4: if (s.meta && p.length >= 4) { const i = p.readUInt32BE(0); if (!this.bits) this.bits = new Uint8Array(s.n); if (i < s.n) { if (!this.bits[i]) { s.avail[i]++; this.haveCount++; } this.bits[i] = 1; s._interest(this); } } break;
      case 5: {
        if (!s.meta) break;
        this.bits = new Uint8Array(s.n);
        for (let i = 0; i < s.n; i++) if (p[i >> 3] & (0x80 >> (i & 7))) { this.bits[i] = 1; s.avail[i]++; this.haveCount++; }
        s._interest(this);
        break;
      }
      case 7: if (p.length >= 9) await s._block(this, p.readUInt32BE(0), p.readUInt32BE(4), p.subarray(8)); break;
      case 20: await this._extended(p); break;
      default: break;
    }
  }

  async _extended(p) {
    const s = this.s;
    if (!p.length) return;
    if (p[0] === 0) { // extension handshake
      const d = decode(p.subarray(1));
      const m = d.m || {};
      this.ext.ut = m.ut_metadata || 0;
      this.ext.pex = m.ut_pex || 0;
      this.ext.size = d.metadata_size || 0;
      if (Buffer.isBuffer(d.v)) this.client = d.v.toString('utf8').replace(/[\x00-\x1f]/g, '').slice(0, 40);
      s._extReady(this);
    } else if (p[0] === 1) { // our ut_pex id: peers this peer knows
      if (s.meta && s.meta.private) return;
      const d = decode(p.subarray(1));
      if (Buffer.isBuffer(d.added)) for (const x of compactPeers(d.added).slice(0, 50)) s.addPeer(x.host, x.port, 'pex');
    } else if (p[0] === 2) { // our ut_metadata id
      const { value, end } = decodePrefix(p.subarray(1));
      if (value.msg_type === 0) s._serveMetadata(this, value.piece);
      else if (value.msg_type === 1) s._metaPiece(this, value.piece, p.subarray(1 + end), value.total_size);
      else if (value.msg_type === 2) this.close(); // peer rejected the request
    }
  }

  extSend(extId, dict, data) {
    const payload = Buffer.concat([Buffer.from([extId]), encode(dict), data || Buffer.alloc(0)]);
    this.send(frame(20, payload));
  }
}

class Swarm extends EventEmitter {
  /**
   * o: { infoHash, trackers, meta?, storage?, have?, signal, take(n), maxPeers, proxy,
   *      onBytes(n), onPiece(index) }
   */
  constructor(o) {
    super();
    Object.assign(this, { maxPeers: 50, take: async () => {}, takeUp: async () => {}, trackers: [], dht: null, seed: false, seeding: false, allowLocal: localDefault, pex: true, wantPieces: null, order: null, transports: { tcp: true, utp: utpOn }, socks: null, ...o });
    if (this.socks) { this.transports = { tcp: true, utp: false }; this.dht = null; this.listenPort = undefined; } // nothing that would go around the proxy
    this.trackers = [...this.trackers]; this.trackerInfo = new Map(); this.orderAt = 0;
    this.uploaded = 0; this.port = 0;
    this.peerId = Buffer.concat([Buffer.from('-AD0110-'), crypto.randomBytes(12)]);
    this.conns = new Set(); this.known = new Map(); this.banned = new Set();
    this.bytes = 0; this.verified = 0; this.running = false;
    this.meta = o.meta || null;
    if (this.meta) this._initPieces(o.have);
    this.metaParts = null;
    this.lastProgress = Date.now();
  }

  get connected() { let n = 0; for (const c of this.conns) if (c.shook) n++; return n; }

  _initPieces(have) {
    const m = this.meta;
    this.n = Math.ceil(m.total / m.pieceLength);
    this.done = new Uint8Array(this.n);
    this.avail = new Uint16Array(this.n);
    this.state = new Map(); // active pieces: index -> { len, got, req, buf, gotBytes }
    this.want = this.wantPieces && this.wantPieces.length === this.n ? this.wantPieces : new Uint8Array(this.n).fill(1);
    this.verified = 0;
    if (have) for (let i = 0; i < this.n; i++) if (have[i >> 3] & (0x80 >> (i & 7))) { this.done[i] = 1; this.verified += this.pieceLen(i); }
    this._countRemaining();
    this.bytes = this.verified;
  }

  _countRemaining() { let r = 0; for (let i = 0; i < this.n; i++) if (this.want[i] && !this.done[i]) r++; this.remaining = r; }

  /** The ticked files changed (a flag per piece): fetch only what they need. */
  setWanted(want) {
    if (!this.meta) { this.wantPieces = want; return; }
    this.want = want;
    for (const i of [...this.state.keys()]) if (!want[i]) this.state.delete(i);
    this._countRemaining();
    for (const c of this.conns) { if (!c.bits) continue; c.interested = false; this._interest(c); }
    if (!this.remaining && this._finished) this._finished();
  }

  /** Download in order (a list of piece indexes, see orderFor) or, with null, rarest first. */
  setOrder(order) { this.order = order && order.length ? order : null; this.orderAt = 0; }

  /** Bytes of the ticked files' pieces: [verified, total]. */
  wantedBytes() {
    let done = 0, total = 0;
    for (let i = 0; i < this.n; i++) if (this.want[i]) { const l = this.pieceLen(i); total += l; if (this.done[i]) done += l; }
    return [done, total];
  }

  /** For the details panel: peers, trackers, pieces. */
  info() {
    const pieces = Buffer.alloc(this.n ? Math.ceil(this.n / 8) : 0);
    if (this.n) for (let i = 0; i < this.n; i++) if (this.done[i]) pieces[i >> 3] |= 0x80 >> (i & 7);
    return {
      peers: [...this.conns].filter(c => c.shook).map(c => ({
        address: c.peer.host + ':' + c.peer.port, client: c.client, down: c.down, up: c.up, downRate: c.rateDown || 0, upRate: c.rateUp || 0,
        progress: this.n ? Math.min(1, c.haveCount / this.n) : 0, choked: c.choked, choking: c.amChoking, inbound: c.inbound, source: c.peer.source || '', transport: c.transport, encrypted: !!c.encrypted,
      })),
      known: this.known.size,
      trackers: (this.trackers.length ? this.trackers : FALLBACK_TRACKERS).map(t => ({ url: t, status: 'waiting', peers: 0, error: '', ...(this.trackerInfo.get(t) || {}) })),
      pieces: this.n ? pieces.toString('base64') : '', partial: [...(this.state ? this.state.keys() : [])], n: this.n || 0,
      uploaded: this.uploaded, dhtPeers: this.dhtPeers || 0,
    };
  }

  /** Ask the trackers and the DHT for peers now. */
  reannounce() {
    if (!this.running) return false;
    this._announce('').catch(() => {});
    if (this.dht && !(this.meta && this.meta.private)) this.dht.getPeers(this.infoHash, { signal: this.sig, onPeers: ps => { for (const p of ps) this.addPeer(p.host, p.port, 'dht'); } }).catch(() => {});
    return true;
  }

  /** More trackers (already checked by the caller); a running torrent asks them at once. */
  addTrackers(list) {
    let n = 0;
    for (const t of list) if (!this.trackers.includes(t)) { this.trackers.push(t); n++; }
    if (n && this.running) this._announce('').catch(() => {});
    return n;
  }

  pieceLen(i) { const m = this.meta; return i === this.n - 1 ? m.total - i * m.pieceLength : m.pieceLength; }

  haveBitfield() {
    const b = Buffer.alloc(Math.ceil(this.n / 8));
    for (let i = 0; i < this.n; i++) if (this.done[i]) b[i >> 3] |= 0x80 >> (i & 7);
    return b;
  }

  // ---- discovery ----
  async _announce(event) {
    const list = this.trackers.length ? this.trackers : FALLBACK_TRACKERS;
    const left = this.meta ? Math.max(0, this.wantedBytes()[1] - this.wantedBytes()[0]) : 1;
    const results = await Promise.allSettled(list.map(async t => {
      const info = this.trackerInfo.get(t) || { status: 'waiting', peers: 0, error: '', at: 0 };
      this.trackerInfo.set(t, info);
      if (!this.allowLocal && await trackerIsLocal(t)) { Object.assign(info, { status: 'refused', error: 'On this computer or the local network: never contacted', at: Date.now() }); throw new Error(info.error); }
      try {
        const r = await announce(t, { infoHash: this.infoHash, peerId: this.peerId, port: this.port || 6881, downloaded: this.verified, uploaded: this.uploaded, left, event, proxy: this.proxy, socks: this.socks }, this.sig);
        Object.assign(info, { status: 'ok', peers: r.peers.length, error: '', at: Date.now(), interval: r.interval });
        return r;
      } catch (e) { Object.assign(info, { status: 'error', error: e.message, at: Date.now() }); throw e; }
    }));
    let interval = 1800, any = false;
    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      any = true; interval = Math.min(interval, r.value.interval);
      for (const p of r.value.peers) this.addPeer(p.host, p.port, 'tracker');
    }
    this.lastAnnounceOk = any;
    return interval;
  }

  addPeer(host, port, source = '', { local = false } = {}) {
    if (!(port > 0 && port < 65536)) return;
    // a peer list cannot point us at this computer or the local network: only a peer that announced itself there (local peer discovery) is taken
    if (!this.allowLocal && !local && isLocalAddress(host)) return;
    if (blockFn && blockFn(host)) return; // in the IP blocklist
    const k = host + ':' + port;
    if (!this.known.has(k) && !this.banned.has(host) && !this.banned.has(k) && this.known.size < 5000) this.known.set(k, { host, port, tries: 0, active: false, source });
  }

  async _announceLoop() {
    let event = 'started';
    while (this.running && !this.sig.aborted) {
      let wait = 30;
      try {
        const interval = await this._announce(event);
        event = '';
        wait = this.connected < 5 ? Math.min(interval, 60) : Math.min(interval, 600);
      } catch { /* try again */ }
      await U.sleep(wait * 1000, this.sig).catch(() => {});
    }
  }

  /** Mainline DHT: look for peers now and then (never for private torrents); when seeding, also announce our port. */
  async _dhtLoop() {
    const dht = this.dht;
    if (!dht) return;
    while (this.running && !this.sig.aborted) {
      if (this.meta && this.meta.private) return;
      let targets = [];
      try { targets = await dht.getPeers(this.infoHash, { signal: this.sig, onPeers: ps => { for (const p of ps) this.addPeer(p.host, p.port, 'dht'); this.dhtPeers = (this.dhtPeers || 0) + ps.length; } }); } catch { /* try again later */ }
      if (this.seed && this.port && targets.length) { try { await dht.announce(this.infoHash, this.port, targets); } catch { /* optional */ } }
      await U.sleep((this.connected < 5 ? 60 : 600) * 1000, this.sig).catch(() => {});
    }
  }

  // ---- seeding: serve pieces we have to peers that connect to us (or that we connect to) ----
  _accept(sock, buf) {
    if (!this.running || !this.seed || this.conns.size >= this.maxPeers + 20) return sock.destroy();
    const c = new Conn(this, { host: sock.remoteAddress || '', port: sock.remotePort || 0, tries: 0, active: true, inbound: true }, { sock, buf });
    this.conns.add(c);
  }

  _unchoked() { let n = 0; for (const c of this.conns) if (!c.amChoking) n++; return n; }

  _serveState(c) {
    if (!this.seed || !this.meta) return;
    if (c.peerInterested && c.amChoking && this._unchoked() < UNCHOKE_SLOTS) { c.amChoking = false; c.send(frame(1)); }
    else if (!c.peerInterested && !c.amChoking) { c.amChoking = true; c.send(frame(0)); this._unchokeNext(); }
  }

  _unchokeNext() { for (const o of this.conns) if (o.shook && o.peerInterested && o.amChoking) this._serveState(o); }

  /**
   * Tit-for-tat, every 10 s: while downloading, our upload slots go to the peers that sent us the most lately; while
   * only sharing, to those that take the most. One more slot rotates (every 30 s) to give a new peer its chance.
   */
  _rechoke() {
    if (!this.seed || !this.meta) return;
    const interested = [...this.conns].filter(c => c.shook && c.peerInterested && !c.closed);
    const score = c => (this.seeding ? c.up - (c.upMark || 0) : c.down - (c.downMark || 0));
    interested.sort((a, b) => score(b) - score(a));
    const keep = new Set(interested.slice(0, UNCHOKE_SLOTS - 1));
    if (!this.optimistic || !interested.includes(this.optimistic) || keep.has(this.optimistic) || Date.now() - (this.optAt || 0) > 30000) {
      const rest = interested.filter(c => !keep.has(c));
      this.optimistic = rest.length ? rest[Math.floor(Math.random() * rest.length)] : null; this.optAt = Date.now();
    }
    if (this.optimistic) keep.add(this.optimistic);
    for (const c of this.conns) {
      c.downMark = c.down; c.upMark = c.up;
      if (!c.shook) continue;
      if (keep.has(c) && c.amChoking) { c.amChoking = false; c.send(frame(1)); }
      else if (!keep.has(c) && !c.amChoking) { c.amChoking = true; c.send(frame(0)); }
    }
  }

  /** Peer exchange, every 60 s: tell each peer that speaks ut_pex about the peers we are connected to. */
  _sendPex() {
    if (!this.pex || !this.meta || this.meta.private) return;
    const live = [...this.conns].filter(c => c.shook && !c.inbound).map(c => c.peer);
    const liveKeys = new Set(live.map(p => p.host + ':' + p.port));
    for (const c of this.conns) {
      if (!c.shook || !c.ext.pex) continue;
      const added = live.filter(p => p !== c.peer && !c.pexSent.has(p.host + ':' + p.port)).slice(0, 50);
      const dropped = [...c.pexSent].filter(k => !liveKeys.has(k)).slice(0, 50).map(k => { const i = k.lastIndexOf(':'); return { host: k.slice(0, i), port: +k.slice(i + 1) }; });
      if (!added.length && !dropped.length) continue;
      for (const p of added) c.pexSent.add(p.host + ':' + p.port);
      for (const p of dropped) c.pexSent.delete(p.host + ':' + p.port);
      c.extSend(c.ext.pex, { added: compactOf(added), 'added.f': Buffer.alloc(added.length), dropped: compactOf(dropped) });
    }
  }

  async _serve(c, piece, begin, len) {
    if (!this.seed || c.amChoking || !this.meta || !this.storage) return;
    if (piece >= this.n || !this.done[piece] || len <= 0 || len > 131072 || begin + len > this.pieceLen(piece)) return c.close();
    await this.takeUp(len);
    if (c.closed) return;
    const data = await this.storage.readRange(piece, begin, len);
    const head = Buffer.alloc(8); head.writeUInt32BE(piece, 0); head.writeUInt32BE(begin, 4);
    c.send(frame(7, Buffer.concat([head, data])));
    this.uploaded += len; c.up += len;
    this.onUpload && this.onUpload(len);
  }

  _serveMetadata(c, piece) {
    if (!this.seed || !this.meta || !c.ext.ut) return;
    const info = this.meta.infoBuf, part = info.subarray(piece * BLOCK, (piece + 1) * BLOCK);
    if (part.length) c.extSend(c.ext.ut, { msg_type: 1, piece, total_size: info.length }, part);
    else c.extSend(c.ext.ut, { msg_type: 2, piece });
  }

  _connectMore() {
    if (!this.running) return;
    for (const p of this.known.values()) {
      if (this.conns.size >= this.maxPeers) break;
      if (p.active || p.tries >= 3 || (p.next && p.next > Date.now())) continue;
      p.active = true; p.tries++;
      const c = new Conn(this, p);
      this.conns.add(c);
    }
  }

  // ---- connection callbacks ----
  _shook(c) {
    c.peer.tries = 0;
    if (c.supportsExt) c.extSend(0, { m: this.meta && this.meta.private ? { ut_metadata: 2 } : { ut_metadata: 2, ut_pex: 1 }, v: 'Advance Download Manager', metadata_size: this.meta ? this.meta.infoBuf.length : undefined });
    if (this.seed && this.meta && this.verified > 0) c.send(frame(5, this.haveBitfield()));
  }

  _lost(c) {
    this.conns.delete(c);
    if (!c.amChoking) { c.amChoking = true; this._unchokeNext(); }
    c.peer.active = false;
    c.peer.next = Date.now() + 20000 * Math.max(1, c.peer.tries);
    if (c.bits) for (let i = 0; i < this.n; i++) if (c.bits[i] && this.avail[i]) this.avail[i]--;
    for (const { piece, block } of c.out.values()) { const st = this.state && this.state.get(piece); if (st && st.req[block] > 0) st.req[block]--; }
    c.out.clear();
    if (this.running) this._connectMore();
  }

  _interest(c) {
    if (c.interested) return;
    for (let i = 0; i < this.n; i++) if (c.bits[i] && !this.done[i] && this.want[i]) { c.interested = true; c.send(frame(2)); if (!c.choked) this._fill(c); return; }
  }

  // ---- metadata (magnet links) ----
  _extReady(c) {
    if (this.meta || !c.ext.ut || !c.ext.size || c.ext.size > 64 * 1024 * 1024 || c.metaAsked) return;
    c.metaAsked = true;
    if (!this.metaParts) this.metaParts = { size: c.ext.size, parts: new Map() };
    if (this.metaParts.size !== c.ext.size) return;
    const total = Math.ceil(c.ext.size / BLOCK);
    for (let i = 0; i < total; i++) if (!this.metaParts.parts.has(i)) c.extSend(c.ext.ut, { msg_type: 0, piece: i });
  }

  _metaPiece(c, piece, data) {
    const mp = this.metaParts;
    if (this.meta || !mp || mp.size !== c.ext.size) return;
    mp.parts.set(piece, Buffer.from(data));
    const total = Math.ceil(mp.size / BLOCK);
    if (mp.parts.size < total) return;
    const info = Buffer.concat([...Array(total).keys()].map(i => mp.parts.get(i)));
    if (info.length === mp.size && sha1(info).equals(this.infoHash)) {
      try { this.meta = fromInfo(info); this._metaDone && this._metaDone(this.meta); } catch (e) { this._fail(e); }
    } else { mp.parts.clear(); this.metaParts = null; c.close(); for (const o of this.conns) o.metaAsked = false; for (const o of this.conns) if (o.shook) this._extReady(o); }
  }

  // ---- piece scheduling ----
  _active(i) {
    let st = this.state.get(i);
    if (!st) {
      const len = this.pieceLen(i), nb = Math.ceil(len / BLOCK);
      st = { len, nb, got: new Uint8Array(nb), req: new Uint8Array(nb), buf: Buffer.allocUnsafe(len), gotBytes: 0 };
      this.state.set(i, st);
    }
    return st;
  }

  _pick(c, i) { // a block of piece i that this connection may request
    const st = this.state.get(i);
    if (!st) return null;
    for (let b = 0; b < st.nb; b++) if (!st.got[b] && !st.req[b]) return b;
    return null;
  }

  _nextBlock(c) {
    if (c.cur >= 0 && !this.done[c.cur] && this.want[c.cur] && c.bits[c.cur]) { const b = this._pick(c, c.cur); if (b !== null) return [c.cur, b]; }
    for (const i of this.state.keys()) if (c.bits[i] && !this.done[i] && this.want[i]) { const b = this._pick(c, i); if (b !== null) { c.cur = i; return [i, b]; } }
    // a new piece: rarest first
    if (this.state.size < Math.max(8, this.maxPeers >> 1)) {
      let best = -1;
      if (this.order) { // download in order: the first piece still missing that this peer has
        const o = this.order;
        while (this.orderAt < o.length && (this.done[o[this.orderAt]] || !this.want[o[this.orderAt]])) this.orderAt++;
        for (let k = this.orderAt; k < o.length; k++) { const i = o[k]; if (!this.done[i] && this.want[i] && c.bits[i] && !this.state.has(i)) { best = i; break; } }
      } else { // rarest first
        let rare = 65536, ties = 0;
        for (let i = 0; i < this.n; i++) {
          if (this.done[i] || !this.want[i] || !c.bits[i] || this.state.has(i)) continue;
          if (this.avail[i] < rare) { rare = this.avail[i]; best = i; ties = 1; } else if (this.avail[i] === rare && Math.random() * ++ties < 1) best = i;
        }
      }
      if (best >= 0) { this._active(best); c.cur = best; return [best, 0]; }
    }
    // end-game: nothing new to ask for, so ask for blocks that other connections are still fetching
    for (const [i, st] of this.state) {
      if (!c.bits[i] || this.done[i]) continue;
      for (let b = 0; b < st.nb; b++) if (!st.got[b] && !c.out.has(i + ':' + b)) return [i, b];
    }
    return null;
  }

  _fill(c) {
    if (!this.meta || c.closed || c.choked || !c.bits) return;
    while (c.out.size < PIPELINE) {
      const r = this._nextBlock(c);
      if (!r) break;
      const [piece, block] = r;
      const st = this.state.get(piece);
      const begin = block * BLOCK, len = Math.min(BLOCK, st.len - begin);
      const p = Buffer.alloc(12); p.writeUInt32BE(piece, 0); p.writeUInt32BE(begin, 4); p.writeUInt32BE(len, 8);
      c.out.set(piece + ':' + block, { piece, block, t: Date.now() });
      st.req[block]++;
      c.send(frame(6, p));
    }
  }

  async _block(c, piece, begin, data) {
    const key = piece + ':' + (begin / BLOCK);
    const asked = c.out.get(key);
    if (!asked || begin % BLOCK) return; // not requested
    c.out.delete(key);
    const st = this.state.get(piece);
    if (!st) return;
    const block = asked.block;
    if (st.req[block]) st.req[block]--;
    if (st.got[block]) { this._fill(c); return; }
    if (data.length !== Math.min(BLOCK, st.len - begin)) return c.close();
    await this.take(data.length);
    if (this.done[piece] || !this.state.has(piece) || st.got[block]) { this._fill(c); return; }
    data.copy(st.buf, begin);
    st.got[block] = 1; st.gotBytes += data.length; this.bytes += data.length; c.down += data.length; this.lastProgress = Date.now();
    this.onBytes && this.onBytes(data.length);
    if (st.gotBytes === st.len) await this._complete(c, piece, st);
    this._fill(c);
  }

  async _complete(c, piece, st) {
    const m = this.meta;
    if (!sha1(st.buf).equals(m.pieces.subarray(piece * 20, piece * 20 + 20))) {
      this.bytes -= st.gotBytes; st.got.fill(0); st.req.fill(0); st.gotBytes = 0;
      for (const o of this.conns) for (const [k, v] of o.out) if (v.piece === piece) o.out.delete(k);
      if (++c.bad >= 3) { this.banned.add(c.peer.host); c.close(); }
      return;
    }
    this.state.delete(piece);
    this.done[piece] = 1; if (this.want[piece]) this.remaining--; this.verified += st.len;
    await this.storage.write(piece, st.buf);
    this.onPiece && this.onPiece(piece);
    if (this.seed) { const have = Buffer.alloc(4); have.writeUInt32BE(piece, 0); for (const o of this.conns) if (o.shook) o.send(frame(4, have)); }
    for (const o of this.conns) { for (const [k, v] of o.out) if (v.piece === piece) { o.out.delete(k); o.send(frame(8, (() => { const b = Buffer.alloc(12); b.writeUInt32BE(piece, 0); b.writeUInt32BE(v.block * BLOCK, 4); b.writeUInt32BE(Math.min(BLOCK, st.len - v.block * BLOCK), 8); return b; })())); } }
    if (!this.remaining) this._finished && this._finished();
  }

  _fail(e) { this._failed && this._failed(e); }

  // ---- run ----
  async _run(ready, label) {
    this.running = true;
    this.lastProgress = Date.now();
    this.ctl = new AbortController();
    this.sig = AbortSignal.any([this.signal, this.ctl.signal]); // ends the tracker loop when this run is over
    const timers = [];
    const hex = this.infoHash.toString('hex');
    active.add(this); clearTimeout(idleTimer);
    if (this.seed && this.listenPort !== undefined) { try { this.port = await listen(this.listenPort); if (!swarms.has(hex)) swarms.set(hex, new Set()); swarms.get(hex).add(this); hook('onSwarm', hex, this.port, !!(this.meta && this.meta.private)); } catch { this.port = 0; } }
    const stop = () => { this.running = false; this.ctl.abort(); timers.forEach(clearInterval); const mine = swarms.get(hex); if (mine && mine.delete(this) && !mine.size) { swarms.delete(hex); hook('onSwarmEnd', hex); if (!swarms.size) stopListening(); } for (const c of [...this.conns]) c.close(); if (active.delete(this) && !active.size) idleSoon(); };
    return new Promise((resolve, reject) => {
      const end = (fn, v) => { stop(); this.signal.removeEventListener('abort', onAbort); fn(v); };
      const onAbort = () => end(reject, U.abortError());
      if (this.signal.aborted) return onAbort();
      this.signal.addEventListener('abort', onAbort, { once: true });
      this._failed = e => end(reject, e);
      ready(v => end(resolve, v));
      this._announceLoop();
      this._dhtLoop();
      timers.push(setInterval(() => {
        this._connectMore();
        const now = Date.now();
        for (const c of this.conns) {
          for (const v of c.out.values()) if (now - v.t > 60000) { c.close(); break; }
          if (this.meta && c.shook && c.bits) this._fill(c);
          c.rateDown = c.down - (c.lastDown || 0); c.lastDown = c.down; c.rateUp = c.up - (c.lastUp || 0); c.lastUp = c.up;
        }
        this.ticks = (this.ticks || 0) + 1;
        if (this.ticks % 10 === 0) this._rechoke();
        if (this.ticks % 60 === 5) this._sendPex();
        if (!this.seeding && now - this.lastProgress > this.stallMs && this.connected === 0) end(reject, new Error(this.known.size ? 'Could not connect to any peer' : this.dht ? 'No peers found (trackers and DHT returned none)' : 'No peers found (the tracker returned none)'));
      }, 1000));
      this._connectMore();
    });
  }

  /** Magnet links: ask peers for the info dictionary. Resolves with the parsed metadata. */
  fetchMetadata() {
    return this._run(done => { this._metaDone = m => done(m); }, 'metadata');
  }

  /** All pieces are on disk: serve them to peers for `ms` milliseconds (or until the signal aborts). Resolves when the time is up. */
  seedFor(storage, ms) {
    this.storage = storage; this.seed = true; this.seeding = true;
    return this._run(done => { const t = setTimeout(() => done(), ms); this.signal.addEventListener('abort', () => clearTimeout(t), { once: true }); }, 'seed');
  }

  /** Download all missing pieces into `storage`. */
  download(storage) {
    this.storage = storage;
    if (!this.remaining) return Promise.resolve();
    return this._run(done => { this._finished = () => done(); }, 'pieces');
  }
}
Swarm.prototype.stallMs = 90000;

// ---------------------------------------------------------------- incoming connections (one listener for all seeding torrents)
// Idle: when no torrent has run for a while, the DHT's socket is closed (it opens again by itself when a torrent starts)
const active = new Set();
let idleTimer = null, idleMs = 15000;
function idleSoon() { clearTimeout(idleTimer); idleTimer = setTimeout(() => { if (!active.size && sharedDht) sharedDht.stop(); }, idleMs); if (idleTimer.unref) idleTimer.unref(); }
const swarms = new Map(); // info-hash (hex) -> the Swarms of that torrent that accept connections (one sharing a finished copy is asked first)
const pickSwarm = set => { if (!set) return null; const list = [...set].filter(x => x.running); return list.find(x => x.seeding) || list[0] || null; };
let listener = null;     // Promise of { server, port }
let utpListen = null;    // the uTP endpoint on the listening port (UDP)
let utpClient = null;    // Promise of an endpoint for outgoing uTP while nothing listens

function utpEndpoint() {
  if (utpListen) return Promise.resolve(utpListen);
  if (!utpClient) { utpClient = Endpoint.bind(0); utpClient.catch(() => { utpClient = null; }); }
  return utpClient;
}

/**
 * A connection to a peer: TCP first; uTP too when TCP has not answered within a second, or refused (the many peers that
 * take only uTP). The first that connects is used, the other one dropped.
 */
function dial(host, port, transports = { tcp: true, utp: utpOn }, socks = null) {
  // through a SOCKS5 proxy: TCP only (uTP is UDP and would go around the proxy)
  if (socks) return require('./proxy').socksConnect(socks, host, port, 20000);
  return new Promise((resolve, reject) => {
    let done = false, tries = 0, failed = 0, tcp = null, utp = null;
    const finish = (err, sock) => {
      if (done) { if (sock) sock.destroy(); return; }
      done = true; clearTimeout(later); clearTimeout(giveUp);
      for (const x of [tcp, utp]) if (x && x !== sock) x.destroy();
      err ? reject(err) : resolve(sock);
    };
    const fail = () => { if (++failed >= tries && !done && (!transports.utp || utp || !transports.tcp)) finish(new Error('could not connect')); };
    const tryUtp = () => {
      if (done || utp !== null || !transports.utp) return;
      tries++; utp = false;
      utpEndpoint().then(ep => {
        if (done) return;
        utp = ep.connect(port, host);
        utp.once('connect', () => finish(null, utp));
        utp.once('error', fail);
        utp.once('close', () => { if (!done) fail(); });
      }, fail);
    };
    if (transports.tcp) {
      tries++;
      tcp = net.connect({ host, port });
      tcp.once('connect', () => finish(null, tcp));
      tcp.once('error', () => { tryUtp(); fail(); });
    }
    const later = setTimeout(tryUtp, transports.tcp ? 1000 : 0);
    const giveUp = setTimeout(() => finish(new Error('connection timed out')), 20000);
  });
}

function listen(port) {
  if (!listener) {
    listener = new Promise((resolve, reject) => {
      const server = net.createServer(sock => incoming(sock));
      server.unref();
      const up = async () => {
        const p = server.address().port;
        if (utpOn) { try { utpListen = await Endpoint.bind(p); utpListen.on('connection', sock => incoming(sock)); } catch { utpListen = null; } } // uTP on the same port (UDP)
        hook('onListen', p); resolve({ server, port: p });
      };
      server.once('error', e => { // the wanted port is taken: let the system choose
        if (e.code === 'EADDRINUSE' && port) { server.removeAllListeners('error'); server.once('error', reject); server.listen(0, up); } else reject(e);
      });
      server.listen(port || 0, up);
    });
    listener.catch(() => { listener = null; });
  }
  return listener.then(l => l.port);
}

/** A peer connected to us (TCP or uTP): read its handshake, hand it to the swarm of that torrent. */
function incoming(sock) {
        let buf = Buffer.alloc(0);
        sock.on('error', () => {});
        if (blockFn && blockFn(sock.remoteAddress || '')) return sock.destroy(); // in the IP blocklist
        const timer = setTimeout(() => sock.destroy(), 10000);
        const onData = d => {
          buf = Buffer.concat([buf, d]);
          if (buf.length < 20) return;
          if (!mse.isPlainHandshake(buf)) { // an encrypted handshake (MSE/PE)
            clearTimeout(timer); sock.removeListener('data', onData);
            if (encryptionMode === 'off') return sock.destroy();
            sock.transport = sock instanceof net.Socket ? 'tcp' : 'utp';
            const skeyFor = h => { for (const hex of swarms.keys()) { const ih = Buffer.from(hex, 'hex'); if (mse.req2Hash(ih).equals(h)) return ih; } return null; };
            mse.accept(sock, buf, skeyFor).then(r => {
              const sw = pickSwarm(swarms.get(r.infoHash.toString('hex')));
              if (!sw) return r.sock.destroy();
              sw._accept(r.sock, r.data);
            }, () => sock.destroy());
            return;
          }
          if (buf.length < HANDSHAKE_LEN) return;
          clearTimeout(timer); sock.removeListener('data', onData); sock.pause();
          if (encryptionMode === 'require') return sock.destroy(); // plain BitTorrent refused
          const sw = pickSwarm(swarms.get(buf.subarray(28, 48).toString('hex')));
          if (!sw) return sock.destroy();
          sock.resume();
          sw._accept(sock, buf);
        };
        sock.on('data', onData);
}

/** Peer encryption (MSE/PE): 'prefer' (encrypted, plain when a peer has no encryption), 'require', or 'off'. */
let encryptionMode = 'prefer';
function setEncryption(mode) { encryptionMode = ['prefer', 'require', 'off'].includes(mode) ? mode : 'prefer'; }

function stopListening() {
  const l = listener; listener = null;
  if (l) hook('onStop');
  if (utpListen) { utpListen.close(); utpListen = null; }
  if (l) l.then(x => x.server.close(), () => {});
}

let sharedDht = null;
/** One DHT client (one UDP socket) for all torrents. */
/** Local peer discovery found `host:port` for a torrent we run: every swarm of it that takes connections gets the peer. */
function localPeerFound(hex, host, port) {
  const set = swarms.get(String(hex).toLowerCase());
  if (!set) return 0;
  let n = 0;
  for (const sw of set) if (sw.running && !(sw.meta && sw.meta.private)) { sw.addPeer(host, port, 'lpd', { local: true }); sw._connectMore(); n++; }
  return n;
}

let dhtNodesFile = null;
/** Where the DHT keeps the nodes that answered (the app's data folder). */
function setDhtNodesFile(f) { dhtNodesFile = f; }
function getDht() { if (!sharedDht) sharedDht = new (require('./dht').Dht)({ nodesFile: dhtNodesFile }); return sharedDht; }
function stopDht() { if (sharedDht) { sharedDht.stop(); sharedDht = null; } }

module.exports = { setEncryption, encryptionMode: () => encryptionMode, Conn, getDht, stopDht, idle: { set ms(v) { idleMs = v; }, get active() { return active.size; }, get dhtOpen() { return !!(sharedDht && sharedDht.sock); } }, listen, stopListening, encode, decode, decodePrefix, parseTorrent, parseMagnet, fromInfo, isMagnet, isTorrentUrl, Swarm, Storage, FALLBACK_TRACKERS, BLOCK, announce, compactPeers, sha1, frame,
  setDhtNodesFile, setUtp, dial, setBlocklist, setNetworkHooks, localPeerFound, allowLocalNetwork, localAllowed: () => localDefault, isLocalAddress, trackerIsLocal, validTracker, magnetOf, orderFor, wantedPieces, recheck, compactOf };
