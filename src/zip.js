'use strict';
// "Preview" of a remote zip before downloading: read the central directory with Range requests only.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { Transform, Readable } = require('stream');
const U = require('./util');
const { fetchBuf } = require('./hls');
const { safeRel } = require('./extract');

async function range(url, a, b, ctx) {
  const buf = await fetchBuf(url, { ...ctx, headers: { ...ctx.headers, Range: `bytes=${a}-${b}` } });
  return buf;
}

async function previewZip(url, ctx, size) {
  if (size == null) {
    const { res } = await U.open(url, { ...ctx, headers: { ...ctx.headers, Range: 'bytes=0-0' } });
    res.destroy();
    const m = /\/(\d+)\s*$/.exec(res.headers['content-range'] || '');
    if (res.statusCode !== 206 || !m) throw Object.assign(new Error('Server does not support range requests, cannot preview'), { status: 400 });
    size = +m[1];
  }
  const tailLen = Math.min(size, 65557);
  const tail = await range(url, size - tailLen, size - 1, ctx);
  let e = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw Object.assign(new Error('Not a zip file'), { status: 400 });
  const count = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16);
  if (cdOff === 0xffffffff || count === 0xffff) throw Object.assign(new Error('Zip64 archives are not previewable'), { status: 400 });
  if (cdSize > 8e6) throw Object.assign(new Error('Archive directory too large to preview'), { status: 400 });
  const cd = await range(url, cdOff, cdOff + cdSize - 1, ctx);
  const files = [];
  for (let p = 0; p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50 && files.length < 5000;) {
    const nl = cd.readUInt16LE(p + 28), el = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32);
    const flags = cd.readUInt16LE(p + 8);
    const name = cd.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nl);
    const method = cd.readUInt16LE(p + 10), encrypted = !!(flags & 1);
    files.push({
      name, compressed: cd.readUInt32LE(p + 20), size: cd.readUInt32LE(p + 24), encrypted,
      method, crc: cd.readUInt32LE(p + 16), offset: cd.readUInt32LE(p + 42), dir: name.endsWith('/'),
      // what can be fetched on its own: stored or deflated, not encrypted, a plain relative name
      fetchable: !name.endsWith('/') && !encrypted && (method === 0 || method === 8) && !!safeRel(name) && cd.readUInt32LE(p + 42) < cdOff,
    });
    p += 46 + nl + el + cl;
  }
  return { count, files, size, cdOff };
}

async function openRange(url, a, b, ctx, signal) {
  const { res } = await U.open(url, { ...ctx, signal, headers: { ...ctx.headers, Range: `bytes=${a}-${b}` } });
  const cr = /^bytes\s+(\d+)-(\d+)\//i.exec(res.headers['content-range'] || '');
  if (res.statusCode !== 206 || !cr || +cr[1] !== a) { res.destroy(); throw Object.assign(new Error(`The server did not send the part of the archive asked for (HTTP ${res.statusCode})`), { fatal: res.statusCode === 200 || res.statusCode === 416 }); }
  return res;
}

/**
 * Fetch one file out of a zip on a server, unpacked, into `dest`: only its own bytes (local header, then data) are
 * downloaded. Its size and CRC-32 must be what the archive's directory says. `onBytes(n)` counts compressed bytes.
 */
async function fetchEntry(url, ctx, en, dest, { signal = null, onBytes = () => {}, take = null } = {}) {
  const head = await range(url, en.offset, en.offset + 29, { ...ctx, signal });
  if (head.length < 30 || head.readUInt32LE(0) !== 0x04034b50) throw new Error(`The archive's entry ${en.name} is damaged on the server`);
  const start = en.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  const tmp = dest + '.adm-tmp';
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  let bytes = 0, crc = 0;
  const count = new Transform({
    async transform(c, e, cb) {
      try { if (take) await take(c.length); } catch (err) { return cb(err); }
      onBytes(c.length); cb(null, c);
    },
  });
  const check = new Transform({
    transform(c, e, cb) {
      bytes += c.length;
      if (bytes > en.size) return cb(new Error(`${en.name} unpacks to more than its declared size`));
      crc = zlib.crc32(c, crc); cb(null, c);
    },
  });
  const steps = [];
  if (en.compressed) steps.push(await openRange(url, start, start + en.compressed - 1, ctx, signal)); else steps.push(Readable.from([]));
  steps.push(count);
  if (en.method === 8) steps.push(zlib.createInflateRaw());
  steps.push(check, fs.createWriteStream(tmp));
  try {
    await pipeline(steps);
    if (bytes !== en.size || (crc >>> 0) !== (en.crc >>> 0)) throw new Error(`${en.name} arrived damaged (size or CRC-32 does not match)`);
    await fs.promises.rm(dest, { force: true });
    await fs.promises.rename(tmp, dest);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

module.exports = { previewZip, fetchEntry };
