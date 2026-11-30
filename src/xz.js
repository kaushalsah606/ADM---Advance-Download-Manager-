'use strict';
// A native .xz decoder (no 7-Zip needed): the xz container (stream header, blocks, index, footer; concatenated streams and
// padding) with the LZMA2 filter, and the CRC32 / CRC64 / SHA-256 checks. Other filters (BCJ, delta) are refused with
// `unsupported`, so the caller can hand the file to 7-Zip.
// The decoder reads the file through a small buffer and writes through a callback; it pauses between LZMA2 chunks
// (at most 2 MB each), so decoding a big archive never blocks the app for long.
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');

const bad = msg => Object.assign(new Error('The .xz file is damaged: ' + msg), { damaged: true });

// ---------------------------------------------------------------- input: a file read in pieces
class Input {
  constructor(fd, start = 0, end = Infinity) { this.fd = fd; this.pos = start; this.end = end; this.buf = Buffer.alloc(1 << 20); this.bufStart = start; this.bufLen = 0; }
  byte() {
    if (this.pos >= this.end) throw bad('unexpected end');
    let i = this.pos - this.bufStart;
    if (i < 0 || i >= this.bufLen) {
      this.bufStart = this.pos;
      this.bufLen = fs.readSync(this.fd, this.buf, 0, Math.min(this.buf.length, this.end - this.pos), this.pos);
      if (!this.bufLen) throw bad('unexpected end');
      i = 0;
    }
    this.pos++;
    return this.buf[i];
  }
  bytes(n) { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = this.byte(); return b; }
  varint() { // xz's multibyte integer: 7 bits a byte, little end first, at most 9 bytes
    let v = 0, mul = 1;
    for (let i = 0; i < 9; i++) { const b = this.byte(); v += (b & 0x7f) * mul; if (!(b & 0x80)) { if (i && b === 0) throw bad('integer'); return v; } mul *= 128; }
    throw bad('integer');
  }
}

// ---------------------------------------------------------------- checks
const CRC64_LO = new Uint32Array(256), CRC64_HI = new Uint32Array(256);
(() => { // CRC-64/XZ (ECMA-182, reflected): polynomial 0xC96C5795D7870F42 as two 32-bit halves
  const PH = 0xC96C5795, PL = 0xD7870F42;
  for (let n = 0; n < 256; n++) {
    let lo = n, hi = 0;
    for (let k = 0; k < 8; k++) { const bit = lo & 1; lo = ((lo >>> 1) | ((hi & 1) << 31)) >>> 0; hi = hi >>> 1; if (bit) { lo = (lo ^ PL) >>> 0; hi = (hi ^ PH) >>> 0; } }
    CRC64_LO[n] = lo; CRC64_HI[n] = hi;
  }
})();
class Crc64 {
  constructor() { this.lo = 0xffffffff; this.hi = 0xffffffff; }
  update(buf) {
    let lo = this.lo, hi = this.hi;
    for (let i = 0; i < buf.length; i++) { const t = (lo ^ buf[i]) & 0xff; lo = ((lo >>> 8) | ((hi & 0xff) << 24)) >>> 0; hi = hi >>> 8; lo = (lo ^ CRC64_LO[t]) >>> 0; hi = (hi ^ CRC64_HI[t]) >>> 0; }
    this.lo = lo; this.hi = hi;
  }
  digest() { const b = Buffer.alloc(8); b.writeUInt32LE((this.lo ^ 0xffffffff) >>> 0, 0); b.writeUInt32LE((this.hi ^ 0xffffffff) >>> 0, 4); return b; }
}
class Crc32 { constructor() { this.v = 0; } update(b) { this.v = zlib.crc32(b, this.v); } digest() { const b = Buffer.alloc(4); b.writeUInt32LE(this.v >>> 0); return b; } }
const CHECK_SIZE = { 0: 0, 1: 4, 4: 8, 10: 32 };
function checker(type) {
  if (type === 0) return { update() {}, digest: () => Buffer.alloc(0) };
  if (type === 1) return new Crc32();
  if (type === 4) return new Crc64();
  if (type === 10) { const h = crypto.createHash('sha256'); return { update: b => h.update(b), digest: () => h.digest() }; }
  throw Object.assign(new Error('This .xz file uses an unknown check'), { unsupported: true });
}

// ---------------------------------------------------------------- LZMA / LZMA2
const LIT_STATES = 7, POS_STATES_MAX = 16, DIST_STATES = 4, DIST_SLOTS = 64, DIST_MODEL_START = 4, DIST_MODEL_END = 14, FULL_DISTANCES = 128, ALIGN_BITS = 4;

class Dict {
  // the window grows with the data up to the declared dictionary size, so a small file never allocates a big dictionary
  constructor(size, out) { this.size = size; this.buf = new Uint8Array(Math.min(size, 1 << 20)); this.pos = 0; this.full = 0; this.start = 0; this.out = out; this.total = 0; }
  reset() { this.pos = 0; this.full = 0; this.start = 0; }
  put(b) {
    if (this.pos === this.buf.length) { // only before the window first fills: grow it
      const next = new Uint8Array(Math.min(this.size, this.buf.length * 2)); next.set(this.buf); this.buf = next;
    }
    this.buf[this.pos++] = b; this.total++;
    if (this.full < this.size) this.full++;
    if (this.pos === this.size) { this.flush(); this.pos = 0; this.start = 0; }
  }
  get(dist) { let i = this.pos - dist - 1; if (i < 0) i += this.size; return this.buf[i]; }
  repeat(dist, len) {
    if (dist >= this.full) throw bad('a match points before the start');
    for (let i = 0; i < len; i++) this.put(this.get(dist));
  }
  flush() { if (this.pos > this.start) { this.out(this.buf.subarray(this.start, this.pos)); this.start = this.pos; } }
}

class Lzma {
  constructor(dict) { this.dict = dict; this.lc = 0; this.lp = 0; this.pb = 0; }
  props(byte) {
    if (byte > 224) throw bad('LZMA properties');
    this.lc = byte % 9; byte = Math.floor(byte / 9); this.lp = byte % 5; this.pb = Math.floor(byte / 5);
    if (this.lc + this.lp > 4) throw bad('LZMA properties');
  }
  resetState() {
    this.state = 0; this.rep0 = this.rep1 = this.rep2 = this.rep3 = 0;
    const P = n => new Uint16Array(n).fill(1024);
    this.isMatch = P(12 * POS_STATES_MAX); this.isRep = P(12); this.isRepG0 = P(12); this.isRepG1 = P(12); this.isRepG2 = P(12); this.isRep0Long = P(12 * POS_STATES_MAX);
    this.literal = P(0x300 << (this.lc + this.lp));
    this.distSlot = P(DIST_STATES * DIST_SLOTS); this.distSpecial = P(FULL_DISTANCES - DIST_MODEL_END); this.distAlign = P(1 << ALIGN_BITS);
    const len = () => ({ choice: P(1), choice2: P(1), low: P(POS_STATES_MAX << 3), mid: P(POS_STATES_MAX << 3), high: P(256) });
    this.matchLen = len(); this.repLen = len();
  }
  // range decoder over `inp` (one LZMA2 chunk)
  rcInit(inp) {
    this.inp = inp;
    if (inp.byte() !== 0) throw bad('range coder');
    this.code = 0; for (let i = 0; i < 4; i++) this.code = ((this.code << 8) | inp.byte()) >>> 0;
    this.range = 0xffffffff;
  }
  bit(probs, i) {
    if (this.range < 0x1000000) { this.range = (this.range << 8) >>> 0; this.code = ((this.code << 8) | this.inp.byte()) >>> 0; }
    const p = probs[i], bound = (this.range >>> 11) * p;
    if (this.code < bound) { this.range = bound; probs[i] = p + ((2048 - p) >>> 5); return 0; }
    this.code = (this.code - bound) >>> 0; this.range = (this.range - bound) >>> 0; probs[i] = p - (p >>> 5); return 1;
  }
  tree(probs, base, bits) { let s = 1; for (let i = 0; i < bits; i++) s = (s << 1) | this.bit(probs, base + s); return s - (1 << bits); }
  reverse(probs, base, bits) { let s = 1, v = 0; for (let i = 0; i < bits; i++) { const b = this.bit(probs, base + s); s = (s << 1) | b; v += b * (2 ** i); } return v; }
  direct(bits) {
    let v = 0;
    for (let i = 0; i < bits; i++) {
      if (this.range < 0x1000000) { this.range = (this.range << 8) >>> 0; this.code = ((this.code << 8) | this.inp.byte()) >>> 0; }
      this.range >>>= 1;
      let b = 0;
      if (this.code >= this.range) { this.code = (this.code - this.range) >>> 0; b = 1; }
      v = v * 2 + b;
    }
    return v;
  }
  len(L, posState) {
    if (!this.bit(L.choice, 0)) return this.tree(L.low, posState << 3, 3);
    if (!this.bit(L.choice2, 0)) return 8 + this.tree(L.mid, posState << 3, 3);
    return 16 + this.tree(L.high, 0, 8);
  }
  /** Decodes until `outSize` more bytes were produced. */
  decode(outSize) {
    const d = this.dict, pbMask = (1 << this.pb) - 1, lpMask = (1 << this.lp) - 1;
    const end = d.total + outSize;
    while (d.total < end) {
      const posState = d.total & pbMask, s = this.state;
      if (!this.bit(this.isMatch, (s << 4) + posState)) { // a literal
        const prev = d.full ? d.get(0) : 0;
        const base = 0x300 * (((d.total & lpMask) << this.lc) + (prev >>> (8 - this.lc)));
        let sym = 1;
        if (s < LIT_STATES) { while (sym < 0x100) sym = (sym << 1) | this.bit(this.literal, base + sym); }
        else {
          let match = d.get(this.rep0), offset = 0x100;
          while (sym < 0x100) { match <<= 1; const mb = match & offset; const b = this.bit(this.literal, base + offset + mb + sym); sym = (sym << 1) | b; offset &= b ? mb : ~mb; }
        }
        d.put(sym & 0xff);
        this.state = s < 4 ? 0 : s < 10 ? s - 3 : s - 6;
        continue;
      }
      let len;
      if (!this.bit(this.isRep, s)) { // a new match
        this.rep3 = this.rep2; this.rep2 = this.rep1; this.rep1 = this.rep0;
        len = this.len(this.matchLen, posState);
        this.state = s < LIT_STATES ? 7 : 10;
        const slot = this.tree(this.distSlot, Math.min(len, DIST_STATES - 1) * DIST_SLOTS, 6);
        if (slot < DIST_MODEL_START) this.rep0 = slot;
        else {
          const limit = (slot >>> 1) - 1;
          let dist = (2 | (slot & 1)) * (2 ** limit);
          if (slot < DIST_MODEL_END) dist += this.reverse(this.distSpecial, dist - slot - 1, limit);
          else { dist += this.direct(limit - ALIGN_BITS) * (1 << ALIGN_BITS); dist += this.reverse(this.distAlign, 0, ALIGN_BITS); }
          if (dist === 0xffffffff) throw bad('end marker inside LZMA2');
          this.rep0 = dist;
        }
      } else {
        if (!this.bit(this.isRepG0, s)) {
          if (!this.bit(this.isRep0Long, (s << 4) + posState)) { this.state = s < LIT_STATES ? 9 : 11; d.repeat(this.rep0, 1); continue; } // short rep
        } else {
          let dist;
          if (!this.bit(this.isRepG1, s)) dist = this.rep1;
          else { if (!this.bit(this.isRepG2, s)) dist = this.rep2; else { dist = this.rep3; this.rep3 = this.rep2; } this.rep2 = this.rep1; }
          this.rep1 = this.rep0; this.rep0 = dist;
        }
        len = this.len(this.repLen, posState);
        this.state = s < LIT_STATES ? 8 : 11;
      }
      const n = len + 2;
      if (d.total + n > end) throw bad('a match runs past the chunk');
      d.repeat(this.rep0, n);
    }
  }
}

/** LZMA2 data at `inp` -> through `dict`. Yields between chunks. */
async function lzma2(inp, dict) {
  const z = new Lzma(dict);
  let needProps = true, needDictReset = true;
  for (let n = 0; ; n++) {
    const c = inp.byte();
    if (c === 0) { dict.flush(); return; }
    if (c === 1 || c === 2) { // uncompressed chunk (1: with a dictionary reset)
      if (c === 1) { dict.flush(); dict.reset(); needDictReset = false; } else if (needDictReset) throw bad('missing dictionary reset');
      const size = ((inp.byte() << 8) | inp.byte()) + 1;
      for (let i = 0; i < size; i++) dict.put(inp.byte());
    } else if (c >= 0x80) {
      const reset = (c >>> 5) & 3;
      const usize = ((c & 0x1f) * 65536) + ((inp.byte() << 8) | inp.byte()) + 1;
      const csize = ((inp.byte() << 8) | inp.byte()) + 1;
      if (reset === 3) { dict.flush(); dict.reset(); needDictReset = false; } else if (needDictReset) throw bad('missing dictionary reset');
      if (reset >= 2) { z.props(inp.byte()); needProps = false; } else if (needProps) throw bad('missing LZMA properties');
      if (reset >= 1) z.resetState();
      const before = inp.pos;
      z.rcInit(inp);
      z.decode(usize);
      if (z.range < 0x1000000) { z.range = (z.range << 8) >>> 0; z.code = ((z.code << 8) | inp.byte()) >>> 0; } // the last normalisation of the chunk
      if (inp.pos !== before + csize || z.code !== 0) throw bad('chunk size');
    } else throw bad('LZMA2 control byte');
    dict.flush();
    if (n % 4 === 3) await new Promise(r => setImmediate(r)); // let the app breathe between chunks
  }
}

// ---------------------------------------------------------------- the container
const MAGIC = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);

/** Decodes the .xz file at `file`, giving the data to write(buf) (called synchronously, in order). -> { bytes } */
async function decompress(file, write, { signal } = {}) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const inp = new Input(fd, 0, size);
    let total = 0, streams = 0;
    while (inp.pos < size) {
      if (streams > 0) { // stream padding: zero bytes in fours, then maybe another stream
        let zeros = 0;
        while (inp.pos < size && inp.buf && peek(inp) === 0) { inp.byte(); zeros++; }
        if (zeros % 4) throw bad('stream padding');
        if (inp.pos >= size) break;
      }
      const head = inp.bytes(12);
      if (!head.subarray(0, 6).equals(MAGIC)) throw Object.assign(new Error('Not an .xz file'), { badArchive: true });
      if (head[6] !== 0 || zlib.crc32(head.subarray(6, 8)) !== head.readUInt32LE(8)) throw bad('stream header');
      const checkType = head[7] & 0x0f;
      if (!(checkType in CHECK_SIZE)) throw Object.assign(new Error('This .xz file uses an unknown check'), { unsupported: true });
      const records = [];
      for (;;) { // blocks, until the index
        if (signal && signal.aborted) throw Object.assign(new Error('Stopped'), { aborted: true });
        const start = inp.pos, first = inp.byte();
        if (first === 0) break; // the index
        const hsize = (first + 1) * 4;
        const h = Buffer.concat([Buffer.from([first]), inp.bytes(hsize - 1)]);
        if (zlib.crc32(h.subarray(0, hsize - 4)) !== h.readUInt32LE(hsize - 4)) throw bad('block header');
        const hin = { b: h, p: 2, byte() { return this.b[this.p++]; }, varint: Input.prototype.varint };
        const flags = h[1];
        if (flags & 0x3c) throw Object.assign(new Error('This .xz file uses features this app does not read'), { unsupported: true });
        const nf = (flags & 3) + 1;
        if (flags & 0x40) hin.varint(); if (flags & 0x80) hin.varint();
        let dictSize = 0;
        for (let i = 0; i < nf; i++) {
          const id = hin.varint(), psize = hin.varint();
          if (id !== 0x21 || i !== nf - 1 || psize !== 1) throw Object.assign(new Error('This .xz file uses a filter this app does not read (BCJ or delta): 7-Zip is needed'), { unsupported: true });
          const bits = hin.byte() & 0x3f;
          if (bits > 40) throw bad('dictionary size');
          dictSize = bits === 40 ? 0xffffffff : (2 | (bits & 1)) * (2 ** (Math.floor(bits / 2) + 11));
        }
        const check = checker(checkType);
        let produced = 0;
        const dict = new Dict(Math.max(4096, Math.min(dictSize, 1536 * 1024 * 1024)), b => { check.update(b); produced += b.length; write(b); });
        const dataStart = inp.pos;
        await lzma2(inp, dict);
        const csize = inp.pos - dataStart;
        while ((inp.pos - start) % 4) if (inp.byte() !== 0) throw bad('block padding');
        const want = inp.bytes(CHECK_SIZE[checkType]);
        if (!check.digest().equals(want)) throw bad('the check (' + ({ 1: 'CRC32', 4: 'CRC64', 10: 'SHA-256' })[checkType] + ') does not match');
        records.push([hsize + csize + CHECK_SIZE[checkType], produced]);
        total += produced;
      }
      // the index: the blocks' sizes, which must be the ones just read
      const count = inp.varint();
      if (count !== records.length) throw bad('index');
      for (const [unpadded, usize] of records) if (inp.varint() !== unpadded || inp.varint() !== usize) throw bad('index');
      while (inp.pos % 4) if (inp.byte() !== 0) throw bad('index padding');
      inp.bytes(4); // its CRC32
      const foot = inp.bytes(12);
      if (foot.readUInt16LE(10) !== 0x5a59 || foot[8] !== 0 || foot[9] !== checkType) throw bad('stream footer');
      streams++;
    }
    return { bytes: total };
  } finally { fs.closeSync(fd); }
}
function peek(inp) { const b = inp.byte(); inp.pos--; return b; }

/** Decodes `file` (.xz) into `out`. */
async function toFile(file, out, opts = {}) {
  const fd = fs.openSync(out, 'w');
  try { return await decompress(file, b => { let off = 0; while (off < b.length) off += fs.writeSync(fd, b, off, b.length - off); }, opts); } finally { fs.closeSync(fd); }
}

module.exports = { decompress, toFile, Crc64 };
