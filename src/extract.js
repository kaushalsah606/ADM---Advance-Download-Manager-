'use strict';
// Extracting finished archives: zip (stored / deflate, Zip64), tar, tar.gz / tgz and single .gz files here; 7z, rar,
// xz, bz2, zst (and zips with other compression methods) through an installed 7-Zip.
//
// Everything in an archive is read defensively: a name must be a plain relative path (no "..", no absolute path,
// drive letter, stream name ":" or device name such as CON), or the entry is skipped; links are never created; a
// zip entry must unpack to exactly the size and CRC-32 its directory gives, and its data must not overlap another
// entry's (a zip bomb's trick). A damaged zip entry is reported with the byte range it occupies, so that range can
// be downloaded again (see Manager.repair).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

const MAX_ENTRIES = 200000;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** The kind of archive a file name says it is, or null. */
function kindOf(name) {
  const n = String(name).toLowerCase();
  if (/\.(tar\.gz|tgz)$/.test(n)) return 'tgz';
  if (/\.zip$/.test(n)) return 'zip';
  if (/\.tar$/.test(n)) return 'tar';
  if (/\.gz$/.test(n)) return 'gz';
  if (/\.(tar\.xz|txz)$/.test(n)) return 'txz'; // read by the app itself (src/xz.js)
  if (/\.xz$/.test(n)) return 'xz';
  if (/\.(7z|rar|tar\.bz2|tbz2?|bz2|tar\.zst|zst|cab|iso)$/.test(n) || /\.(part0*1\.rar|r00|7z\.001|zip\.001)$/.test(n)) return '7z';
  return null;
}

/** The folder name for an archive's contents: its name without the archive extension(s). */
function baseName(name) {
  return String(name).replace(/\.(7z|zip|rar|tar)\.\d{3}$/i, '').replace(/\.(tar\.gz|tar\.xz|tar\.bz2|tar\.zst|tgz|txz|tbz2?|zip|tar|gz|7z|rar|xz|bz2|zst|cab|iso)$/i, '').replace(/\.part0*1$/i, '') || 'extracted';
}

/** An archive's entry name -> a safe relative path (forward slashes), or null when it must not be written. */
function safeRel(name) {
  const n = String(name).replace(/\\/g, '/');
  if (!n || n.startsWith('/') || /^[a-z]:/i.test(n) || /[\x00-\x1f:*?"<>|]/.test(n)) return null;
  const parts = n.split('/').filter(p => p !== '' && p !== '.');
  if (!parts.length || parts.some(p => p === '..' || RESERVED.test(p) || /[. ]$/.test(p))) return null;
  return parts.join('/');
}

function inside(root, rel) {
  const full = path.resolve(root, ...rel.split('/'));
  const r = path.resolve(root);
  if (full !== r && !full.startsWith(r + path.sep)) return null;
  return full;
}

async function readAt(fh, pos, len) {
  const buf = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const { bytesRead } = await fh.read(buf, got, len - got, pos + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return got === len ? buf : buf.subarray(0, got);
}

// ---------------- zip ----------------

/** The central directory of a zip file: [{ name, method, flags, crc, csize, size, offset, dir }]. */
async function zipEntries(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const size = (await fh.stat()).size;
    const tailLen = Math.min(size, 65557);
    const tail = await readAt(fh, size - tailLen, tailLen);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
    if (e < 0) throw Object.assign(new Error('Not a zip file (no central directory)'), { badArchive: true });
    let count = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16);
    const eocdAt = size - tailLen + e;
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) { // Zip64: the real numbers are in the Zip64 end record
      const loc = await readAt(fh, eocdAt - 20, 20);
      if (loc.length < 20 || loc.readUInt32LE(0) !== 0x07064b50) throw Object.assign(new Error('Damaged Zip64 archive'), { badArchive: true });
      const rec = await readAt(fh, Number(loc.readBigUInt64LE(8)), 56);
      if (rec.readUInt32LE(0) !== 0x06064b50) throw Object.assign(new Error('Damaged Zip64 archive'), { badArchive: true });
      count = Number(rec.readBigUInt64LE(32)); cdSize = Number(rec.readBigUInt64LE(40)); cdOff = Number(rec.readBigUInt64LE(48));
    }
    if (count > MAX_ENTRIES || cdSize > 256 * 1024 * 1024 || cdOff + cdSize > size) throw Object.assign(new Error('The archive directory is damaged or too large'), { badArchive: true });
    const cd = await readAt(fh, cdOff, cdSize);
    const out = [];
    for (let p = 0; p + 46 <= cd.length && out.length < count;) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw Object.assign(new Error('The archive directory is damaged'), { badArchive: true });
      const flags = cd.readUInt16LE(p + 8), method = cd.readUInt16LE(p + 10), crc = cd.readUInt32LE(p + 16);
      let csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24), offset = cd.readUInt32LE(p + 42);
      const nl = cd.readUInt16LE(p + 28), el = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32);
      const name = cd.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nl);
      const extra = cd.subarray(p + 46 + nl, p + 46 + nl + el);
      for (let x = 0; x + 4 <= extra.length;) { // Zip64 extra field: the 64-bit values of the fields set to 0xffffffff, in order
        const id = extra.readUInt16LE(x), len = extra.readUInt16LE(x + 2);
        if (id === 0x0001) {
          let q = x + 4;
          const next = () => { const v = q + 8 <= x + 4 + len ? Number(extra.readBigUInt64LE(q)) : null; q += 8; return v; };
          if (usize === 0xffffffff) usize = next() ?? usize;
          if (csize === 0xffffffff) csize = next() ?? csize;
          if (offset === 0xffffffff) offset = next() ?? offset;
        }
        x += 4 + len;
      }
      out.push({ name, method, flags, crc, csize, size: usize, offset, dir: name.endsWith('/'), time: cd.readUInt16LE(p + 12), aes: method === 99 ? require('./zipcrypt').aesExtra(extra) : null });
      p += 46 + nl + el + cl;
    }
    return { entries: out, size, cdOff };
  } finally { await fh.close(); }
}

/** Where an entry's compressed data lies in the file: [dataStart, dataEnd). Reads its local header. */
async function dataRange(fh, en) {
  const h = await readAt(fh, en.offset, 30);
  if (h.length < 30 || h.readUInt32LE(0) !== 0x04034b50) return null;
  const start = en.offset + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
  return [start, start + en.csize];
}

/** Counts bytes and the CRC-32 of what passes through; fails once more than `max` bytes pass. */
function checker(max) {
  const t = new Transform({
    transform(chunk, enc, cb) {
      t.bytes += chunk.length;
      if (t.bytes > max) return cb(Object.assign(new Error('An entry unpacks to more than its declared size'), { damaged: true }));
      t.crc = zlib.crc32(chunk, t.crc);
      cb(null, chunk);
    },
  });
  t.bytes = 0; t.crc = 0;
  return t;
}

/**
 * Check (and with `dest`, extract) every entry of a zip. -> { files, damaged: [{ name, from, to }], unsupported: [names] }
 * `damaged` ranges are byte ranges of the archive file that hold the broken entries.
 */
async function zipRun(file, dest = null, signal = null, password = '') {
  const zc = require('./zipcrypt');
  const { entries, cdOff } = await zipEntries(file);
  const fh = await fsp.open(file, 'r');
  const damaged = [], unsupported = [], encrypted = [];
  let files = 0;
  try {
    const ranges = [];
    for (const en of entries) {
      if (signal && signal.aborted) throw Object.assign(new Error('Stopped'), { aborted: true });
      const r = await dataRange(fh, en);
      if (!r || r[1] > cdOff) { damaged.push({ name: en.name, from: en.offset, to: Math.min(cdOff, en.offset + 30 + en.csize + 1024) }); continue; }
      ranges.push([en.offset, r[1], en.name]);
      if (en.dir) { if (dest) { const rel = safeRel(en.name); const full = rel && inside(dest, rel); if (full) await fsp.mkdir(full, { recursive: true }); } continue; }
      const method = en.method === 99 && en.aes ? en.aes.method : en.method; // AES entries name their real method in the 0x9901 field
      if (method !== 0 && method !== 8) { unsupported.push(en.name); continue; }
      if (en.flags & 1 && !password) { encrypted.push(en.name); continue; } // needs the archive password
      if (en.flags & 0x40) { unsupported.push(en.name); continue; } // PKWARE's strong encryption: 7-Zip
      const rel = safeRel(en.name);
      const full = dest ? rel && inside(dest, rel) : null;
      if (dest && !full) continue; // an unsafe name is never written
      // encryption: where the encrypted data lies, and the decryptor (a wrong password stops here, before anything is written)
      let from = r[0], to = r[1], decrypt = null, tag = null;
      if (en.flags & 1 && en.aes) {
        const k = zc.AES[en.aes.strength];
        if (!k || en.csize < k.salt + 12) { damaged.push({ name: en.name, from: en.offset, to: r[1] }); continue; }
        const head = await readAt(fh, r[0], k.salt + 2);
        decrypt = zc.aesDecrypt(zc.aesKeys(en.aes.strength, head.subarray(0, k.salt), head.subarray(k.salt), password));
        tag = await readAt(fh, r[1] - 10, 10);
        from = r[0] + k.salt + 2; to = r[1] - 10;
      } else if (en.flags & 1) {
        if (en.csize < 12) { damaged.push({ name: en.name, from: en.offset, to: r[1] }); continue; }
        const keys = zc.zipCryptoKeys(password, await readAt(fh, r[0], 12), en.flags & 8 ? (en.time >>> 8) & 0xff : en.crc >>> 24);
        decrypt = zc.zipCryptoDecrypt(keys);
        from = r[0] + 12;
      }
      if (method === 0 && to - from !== en.size) { damaged.push({ name: en.name, from: en.offset, to: r[1] }); continue; }
      const chk = checker(en.size);
      const src = to > from ? fs.createReadStream(file, { start: from, end: to - 1 }) : require('stream').Readable.from([]);
      const steps = [src];
      if (decrypt) steps.push(decrypt);
      if (method === 8) steps.push(zlib.createInflateRaw());
      steps.push(chk);
      let out = null;
      if (full) { await fsp.mkdir(path.dirname(full), { recursive: true }); out = full + '.adm-tmp'; steps.push(fs.createWriteStream(out)); }
      else steps.push(new (require('stream').Writable)({ write(c, e, cb) { cb(); } }));
      try {
        await pipeline(steps);
        if (tag && !decrypt.tag().equals(tag)) throw new Error('AES tag'); // the data was changed (or damaged)
        const crcChecked = !(en.aes && en.aes.version === 2); // AE-2 leaves the CRC out: the tag checks the data
        if (chk.bytes !== en.size || (crcChecked && (chk.crc >>> 0) !== (en.crc >>> 0))) throw new Error('CRC');
        if (out) { await fsp.rm(full, { force: true }); await fsp.rename(out, full); }
        files++;
      } catch (e) {
        if (out) await fsp.rm(out, { force: true }).catch(() => {});
        if (e.aborted) throw e;
        damaged.push({ name: en.name, from: en.offset, to: r[1] });
      }
    }
    ranges.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < ranges.length; i++) if (ranges[i][0] < ranges[i - 1][1]) throw Object.assign(new Error('Entries of this archive overlap (a zip bomb\'s trick): not extracted'), { badArchive: true });
  } finally { await fh.close(); }
  return { files, damaged, unsupported, encrypted };
}

// ---------------- tar ----------------

function octal(buf, a, b) {
  if (buf[a] & 0x80) { let v = 0; for (let i = a + 1; i < b; i++) v = v * 256 + buf[i]; return v; } // base-256 (GNU, big files)
  const s = buf.toString('latin1', a, b).replace(/\0.*$/, '').trim();
  return s ? parseInt(s, 8) : 0;
}
const cstr = (buf, a, b) => { const z = buf.indexOf(0, a); return buf.toString('utf8', a, z >= 0 && z < b ? z : b); };

async function tarRun(file, dest) {
  const fh = await fsp.open(file, 'r');
  let files = 0, pos = 0, longName = null, pax = {};
  try {
    const size = (await fh.stat()).size;
    for (let n = 0; pos + 512 <= size && n < MAX_ENTRIES; n++) {
      const h = await readAt(fh, pos, 512);
      if (h.every(b => b === 0)) break; // end of archive
      let sum = 0; for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
      if (sum !== octal(h, 148, 156)) throw Object.assign(new Error('Damaged tar archive (header checksum)'), { badArchive: true });
      const type = String.fromCharCode(h[156] || 48), len = octal(h, 124, 136);
      const dataAt = pos + 512;
      pos = dataAt + Math.ceil(len / 512) * 512;
      if (type === 'L') { longName = (await readAt(fh, dataAt, len)).toString('utf8').replace(/\0+$/, ''); continue; }
      if (type === 'x') {
        const text = (await readAt(fh, dataAt, len)).toString('utf8');
        for (let i = 0; i < text.length;) { const sp = text.indexOf(' ', i), l = parseInt(text.slice(i, sp), 10); if (!(l > 0)) break; const kv = text.slice(sp + 1, i + l - 1), eq = kv.indexOf('='); pax[kv.slice(0, eq)] = kv.slice(eq + 1); i += l; }
        continue;
      }
      if (type === 'g') continue;
      const prefix = h.toString('latin1', 257, 262) === 'ustar' ? cstr(h, 345, 500) : '';
      const name = pax.path || longName || (prefix ? prefix + '/' : '') + cstr(h, 0, 100);
      const fileLen = pax.size !== undefined ? +pax.size : len;
      longName = null; pax = {};
      if (type !== '0' && type !== '7' && type !== '5') continue; // links, devices, fifos: never created
      const rel = safeRel(name), full = rel && inside(dest, rel);
      if (!full) continue;
      if (type === '5') { await fsp.mkdir(full, { recursive: true }); continue; }
      if (dataAt + fileLen > size) throw Object.assign(new Error('Damaged tar archive (cut short)'), { badArchive: true });
      await fsp.mkdir(path.dirname(full), { recursive: true });
      await pipeline(fileLen ? fh.createReadStream({ start: dataAt, end: dataAt + fileLen - 1, autoClose: false }) : require('stream').Readable.from([]), fs.createWriteStream(full));
      files++;
    }
  } finally { await fh.close(); }
  return { files, damaged: [], unsupported: [] };
}

// ---------------- 7-Zip ----------------

/** The 7-Zip program: the setting, the usual install folders, or 7z on the PATH. */
function sevenZip(configured) {
  const c = [configured, process.env.ProgramFiles && path.join(process.env.ProgramFiles, '7-Zip', '7z.exe'), process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], '7-Zip', '7z.exe')].filter(Boolean);
  for (const p of c) if (fs.existsSync(p)) return p;
  return process.platform === 'win32' ? null : '7z';
}

function run7z(exe, file, dest, password = '') {
  return new Promise((resolve, reject) => {
    // x = with folders, -y = yes to questions, -aou = keep both on a name clash, -snl- = never create links, -p<password> (-p- = none): never a password prompt
    execFile(exe, ['x', '-y', '-aou', '-snl-', password ? '-p' + password : '-p-', '-o' + dest, '--', file], { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 6 * 3600 * 1000 }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return reject(Object.assign(new Error('7-Zip is needed for this archive: install it from 7-zip.org'), { no7z: true }));
      const said = String(stderr || stdout || err && err.message || '');
      if (err && /Wrong password|encrypted|password/i.test(said)) return reject(Object.assign(new Error(password ? 'The archive password is wrong' : 'The archive is protected by a password: give it in the package (Download all links) and extract again'), { password: true }));
      if (err) return reject(new Error('7-Zip could not extract it: ' + said.trim().split('\n').slice(-3).join(' ')));
      resolve({ files: (String(stdout).match(/^Files: (\d+)/m) || [0, 0])[1] | 0, damaged: [], unsupported: [] });
    });
  });
}

// ---------------- entry point ----------------

/** A free folder name next to the archive. */
function freeDir(dir, name) {
  let n = name, i = 1;
  while (fs.existsSync(path.join(dir, n))) n = `${name}_${++i}`;
  return path.join(dir, n);
}

/**
 * Extract `file` into a new folder next to it (named after the archive). -> { dir, files }.
 * Throws with `damaged` (zip ranges to download again) when entries are broken.
 */
async function extract(file, { sevenZipPath = '', signal = null, password = '', force7z = false } = {}) {
  const kind = force7z && kindOf(file) ? '7z' : kindOf(file); // split archives (name.zip + name.z01 ...) are opened by 7-Zip
  if (!kind) throw Object.assign(new Error('Not an archive this app can extract'), { status: 400 });
  const dir = freeDir(path.dirname(file), baseName(path.basename(file)));
  await fsp.mkdir(dir, { recursive: true });
  try {
    let r;
    if (kind === 'zip') {
      r = await zipRun(file, dir, signal, password);
      if (r.encrypted && r.encrypted.length) throw Object.assign(new Error('The archive is protected by a password: give it in the package (Download all links) and extract again'), { password: true });
      if (r.damaged.length) throw Object.assign(new Error(`${r.damaged.length} damaged file(s) in the archive`), { damaged: r.damaged });
      if (r.unsupported.length) { // other compression methods or encryption: 7-Zip can do those
        const exe = sevenZip(sevenZipPath);
        if (!exe) throw new Error(`${r.unsupported.length} file(s) use a compression method or encryption that needs 7-Zip (install it from 7-zip.org)`);
        await fsp.rm(dir, { recursive: true, force: true }); await fsp.mkdir(dir, { recursive: true });
        r = await run7z(exe, file, dir, password);
      }
    } else if (kind === 'tar') r = await tarRun(file, dir);
    else if (kind === 'tgz' || kind === 'gz') {
      const out = kind === 'gz' ? path.join(dir, safeRel(path.basename(file).replace(/\.gz$/i, '')) || 'file') : path.join(dir, '.adm-unpacked.tar');
      await pipeline(fs.createReadStream(file), zlib.createGunzip(), fs.createWriteStream(out));
      if (kind === 'tgz') { try { r = await tarRun(out, dir); } finally { await fsp.rm(out, { force: true }); } }
      else r = { files: 1 };
    } else if (kind === 'txz' || kind === 'xz') { // LZMA2 natively; an .xz with other filters (BCJ, delta) goes to 7-Zip
      const out = kind === 'xz' ? path.join(dir, safeRel(path.basename(file).replace(/\.xz$/i, '')) || 'file') : path.join(dir, '.adm-unpacked.tar');
      try {
        await require('./xz').toFile(file, out, { signal });
        if (kind === 'txz') { try { r = await tarRun(out, dir); } finally { await fsp.rm(out, { force: true }); } }
        else r = { files: 1 };
      } catch (e) {
        await fsp.rm(out, { force: true }).catch(() => {});
        const exe = e.unsupported && sevenZip(sevenZipPath);
        if (!exe) throw e.unsupported ? Object.assign(new Error(e.message), { no7z: true }) : e;
        await fsp.rm(dir, { recursive: true, force: true }); await fsp.mkdir(dir, { recursive: true });
        r = await run7z(exe, file, dir, password);
      }
    } else {
      const exe = sevenZip(sevenZipPath);
      if (!exe) throw Object.assign(new Error('7-Zip is needed for this archive: install it from 7-zip.org'), { no7z: true });
      r = await run7z(exe, file, dir, password);
    }
    return { dir, files: r.files };
  } catch (e) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); // nothing half-extracted stays
    throw e;
  }
}

module.exports = { extract, kindOf, baseName, safeRel, zipEntries, zipRun, tarRun, sevenZip };
