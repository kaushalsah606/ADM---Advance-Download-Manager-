'use strict';
// Encrypted zip entries, read without 7-Zip:
//   WinZip AES (AE-1 / AE-2, compression method 99, extra field 0x9901): PBKDF2-HMAC-SHA1 (1000 rounds) gives the AES key,
//     the HMAC key and a 2-byte password check; the data is AES in counter mode with a little-endian counter starting at 1
//     (not the big-endian counter of Node's aes-*-ctr, so the key stream is made with AES-ECB); a 10-byte HMAC-SHA1 tag
//     over the encrypted data proves the password and the data.
//   Traditional PKWARE encryption ("ZipCrypto"): three 32-bit keys driven by CRC-32; a 12-byte header whose last byte
//     checks the password.
const crypto = require('crypto');
const { Transform } = require('stream');

const wrongPassword = () => Object.assign(new Error('The archive password is wrong'), { password: true });

// ---------------------------------------------------------------- WinZip AES
const AES = { 1: { key: 16, salt: 8 }, 2: { key: 24, salt: 12 }, 3: { key: 32, salt: 16 } };

/** The 0x9901 extra field -> { version, strength, method } or null. */
function aesExtra(extra) {
  for (let x = 0; x + 4 <= extra.length;) {
    const id = extra.readUInt16LE(x), len = extra.readUInt16LE(x + 2);
    if (id === 0x9901 && len >= 7 && x + 4 + len <= extra.length) return { version: extra.readUInt16LE(x + 4), strength: extra[x + 8], method: extra.readUInt16LE(x + 9) };
    x += 4 + len;
  }
  return null;
}

/** Keys for an AES entry from its salt and the password; throws when the 2-byte check says the password is wrong. */
function aesKeys(strength, salt, check, password) {
  const k = AES[strength];
  if (!k) throw Object.assign(new Error('Unknown AES strength in the zip'), { unsupported: true });
  const d = crypto.pbkdf2Sync(Buffer.from(String(password), 'utf8'), salt, 1000, k.key * 2 + 2, 'sha1');
  if (!d.subarray(k.key * 2).equals(check)) throw wrongPassword();
  return { enc: d.subarray(0, k.key), mac: d.subarray(k.key, k.key * 2) };
}

/** Decrypts an AES entry's data (between its password check and its 10-byte tag) and keeps the HMAC; .tag() after the end. */
function aesDecrypt({ enc, mac }) {
  const ecb = crypto.createCipheriv(`aes-${enc.length * 8}-ecb`, enc, null);
  ecb.setAutoPadding(false);
  const hmac = crypto.createHmac('sha1', mac);
  let counter = 1n, stream = Buffer.alloc(0), used = 0;
  const t = new Transform({
    transform(chunk, e, cb) {
      hmac.update(chunk);
      const out = Buffer.allocUnsafe(chunk.length);
      let i = 0;
      while (i < chunk.length) {
        if (used === stream.length) { // the next key-stream blocks: the counter as a little-endian 128-bit number, encrypted
          const n = Math.max(1, Math.ceil((chunk.length - i) / 16));
          const blocks = Buffer.alloc(n * 16);
          for (let b = 0; b < n; b++) { blocks.writeBigUInt64LE(counter & 0xffffffffffffffffn, b * 16); counter++; }
          stream = ecb.update(blocks); used = 0;
        }
        const take = Math.min(chunk.length - i, stream.length - used);
        for (let j = 0; j < take; j++) out[i + j] = chunk[i + j] ^ stream[used + j];
        i += take; used += take;
      }
      cb(null, out);
    },
  });
  t.tag = () => hmac.digest().subarray(0, 10);
  return t;
}

// ---------------------------------------------------------------- ZipCrypto
const CRC = new Uint32Array(256);
for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC[n] = c >>> 0; }
class ZipCryptoKeys {
  constructor(password) { this.k0 = 305419896; this.k1 = 591751049; this.k2 = 878082192; for (const b of Buffer.from(String(password), 'latin1')) this.update(b); }
  update(b) {
    this.k0 = (CRC[(this.k0 ^ b) & 0xff] ^ (this.k0 >>> 8)) >>> 0;
    this.k1 = (Math.imul((this.k1 + (this.k0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
    this.k2 = (CRC[(this.k2 ^ (this.k1 >>> 24)) & 0xff] ^ (this.k2 >>> 8)) >>> 0;
  }
  byte() { const t = (this.k2 | 2) & 0xffff; return (Math.imul(t, t ^ 1) >>> 8) & 0xff; }
  decrypt(buf) { const out = Buffer.allocUnsafe(buf.length); for (let i = 0; i < buf.length; i++) { const c = buf[i] ^ this.byte(); this.update(c); out[i] = c; } return out; }
  encrypt(buf) { const out = Buffer.allocUnsafe(buf.length); for (let i = 0; i < buf.length; i++) { const p = buf[i]; out[i] = p ^ this.byte(); this.update(p); } return out; }
}
/** The keys after the 12-byte header, or a wrong-password error (the header's last byte is the CRC's or the time's high byte). */
function zipCryptoKeys(password, header, checkByte) {
  const k = new ZipCryptoKeys(password);
  const h = k.decrypt(header);
  if (h[11] !== checkByte) throw wrongPassword();
  return k;
}
function zipCryptoDecrypt(keys) { return new Transform({ transform(chunk, e, cb) { cb(null, keys.decrypt(chunk)); } }); }

module.exports = { aesExtra, aesKeys, aesDecrypt, AES, ZipCryptoKeys, zipCryptoKeys, zipCryptoDecrypt, wrongPassword };
