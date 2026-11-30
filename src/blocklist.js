'use strict';
// IP blocklists for torrents: peers whose address is in the list are refused.
// Reads the usual formats, plain or gzipped: PeerGuardian / P2P text (`name:1.2.3.4-1.2.3.255`), eMule's `.dat`
// (`001.002.003.004 - 001.002.003.255 , 000 , name`, an access level of 128 or more allows the range), plain ranges
// (`1.2.3.4-1.2.3.255`), CIDR blocks (`1.2.3.0/24`) and single addresses. Lines it cannot read are skipped. The ranges
// are merged and kept sorted, so a peer is checked by a binary search.
const zlib = require('zlib');

const MAX_TEXT = 200 * 1024 * 1024;
const ip4 = s => { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s.trim()); if (!m) return null; const p = m.slice(1).map(Number); return p.some(x => x > 255) ? null : ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]; };

/** List text (or a gzipped buffer) -> { starts: Uint32Array, ends: Uint32Array } (merged, sorted), and how many lines counted. */
function parse(input) {
  let buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input));
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf, { maxOutputLength: MAX_TEXT });
  const ranges = [];
  for (const raw of buf.toString('latin1').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line[0] === '#' || line.startsWith('//')) continue;
    let a = null, b = null, m;
    if ((m = /^(\d{1,3}(?:\.\d{1,3}){3})\s*-\s*(\d{1,3}(?:\.\d{1,3}){3})\s*,\s*(\d+)/.exec(line))) { // eMule .dat
      if (+m[3] >= 128) continue;
      a = ip4(m[1]); b = ip4(m[2]);
    } else if ((m = /(\d{1,3}(?:\.\d{1,3}){3})\s*-\s*(\d{1,3}(?:\.\d{1,3}){3})\s*$/.exec(line))) { a = ip4(m[1]); b = ip4(m[2]); } // P2P (name:a-b) or a-b
    else if ((m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(line)) && +m[2] <= 32) { const base = ip4(m[1]), bits = +m[2]; if (base !== null) { const mask = bits ? (0xffffffff << (32 - bits)) >>> 0 : 0; a = (base & mask) >>> 0; b = (a + (2 ** (32 - bits)) - 1) >>> 0; } }
    else if ((m = /^(\d{1,3}(?:\.\d{1,3}){3})$/.exec(line))) a = b = ip4(m[1]);
    if (a === null || b === null || b < a) continue;
    ranges.push([a, b]);
  }
  ranges.sort((x, y) => x[0] - y[0]);
  const merged = [];
  for (const r of ranges) { const last = merged[merged.length - 1]; if (last && r[0] <= last[1] + 1) { if (r[1] > last[1]) last[1] = r[1]; } else merged.push([r[0], r[1]]); }
  return { starts: Uint32Array.from(merged, r => r[0]), ends: Uint32Array.from(merged, r => r[1]), lines: ranges.length };
}

/** Is `host` (an IPv4 address; IPv4-mapped IPv6 too) in the list? */
function blocked(list, host) {
  if (!list || !list.starts.length) return false;
  const v = ip4(String(host).replace(/^::ffff:/i, ''));
  if (v === null) return false;
  let lo = 0, hi = list.starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list.starts[mid] > v) hi = mid - 1;
    else if (list.ends[mid] < v) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Saved form: a small binary file (pairs of 32-bit start and end). */
const toBuffer = l => { const b = Buffer.alloc(l.starts.length * 8); for (let i = 0; i < l.starts.length; i++) { b.writeUInt32LE(l.starts[i], i * 8); b.writeUInt32LE(l.ends[i], i * 8 + 4); } return b; };
const fromBuffer = b => { const n = Math.floor(b.length / 8), starts = new Uint32Array(n), ends = new Uint32Array(n); for (let i = 0; i < n; i++) { starts[i] = b.readUInt32LE(i * 8); ends[i] = b.readUInt32LE(i * 8 + 4); } return { starts, ends, lines: n }; };

module.exports = { parse, blocked, toBuffer, fromBuffer };
