'use strict';
// Whole-file checksums: one the user typed, or one the server announced for the file.
//
// Where a checksum came from decides what a mismatch means: one the user gave (or a Metalink's) must match, or the
// download fails; a server's own announcement is only a warning (servers announce the hash of what they store, which
// is not always what they send).
const crypto = require('crypto');
const fs = require('fs');

const ALGO = { md5: 'md5', 'sha-1': 'sha1', sha1: 'sha1', 'sha-256': 'sha256', sha256: 'sha256', 'sha-384': 'sha384', sha384: 'sha384', 'sha-512': 'sha512', sha512: 'sha512' };
const BY_LENGTH = { 32: 'md5', 40: 'sha1', 64: 'sha256', 96: 'sha384', 128: 'sha512' };
const STRENGTH = ['md5', 'sha1', 'sha256', 'sha384', 'sha512'];

/**
 * What the user typed: "sha256:abc…", "SHA-256 abc…", "abc… (sha1)", or the bare hex value (the algorithm is
 * told by its length). -> { type, value } or null.
 */
function parseUser(text) {
  const words = String(text || '').trim().split(/[\s:=(),;]+/).filter(Boolean);
  const hex = words.find(w => /^[0-9a-f]+$/i.test(w) && BY_LENGTH[w.length]);
  if (!hex) return null;
  const named = words.find(w => ALGO[w.toLowerCase()]);
  const type = named ? ALGO[named.toLowerCase()] : BY_LENGTH[hex.length];
  return LENGTH[type] === hex.length ? { type, value: hex.toLowerCase() } : null;
}

const LENGTH = { md5: 32, sha1: 40, sha256: 64, sha384: 96, sha512: 128 };
const b64hex = b => { try { const x = Buffer.from(String(b).trim(), 'base64'); return x.length ? x.toString('hex') : ''; } catch { return ''; } };

/**
 * The strongest whole-file hash a response announces, or null. `full` says the response carries the whole file:
 * Content-MD5 describes the body sent, so it is only the file's for a full answer. Digest (RFC 3230), Repr-Digest
 * (RFC 9530) and x-goog-hash describe the whole file even on a partial answer.
 */
function fromHeaders(h, full) {
  const found = [];
  const add = (algo, hex) => { const type = ALGO[String(algo).toLowerCase()]; if (type && /^[0-9a-f]+$/.test(hex) && hex.length === LENGTH[type]) found.push({ type, value: hex }); };
  for (const part of String(h['repr-digest'] || '').split(',')) { const m = /^\s*([\w-]+)=:([^:]+):/.exec(part); if (m) add(m[1], b64hex(m[2])); }
  for (const part of String(h.digest || '').split(',')) { const m = /^\s*([\w-]+)=([A-Za-z0-9+/=]+)\s*$/.exec(part); if (m) add(m[1], b64hex(m[2])); }
  for (const part of String(h['x-goog-hash'] || '').split(',')) { const m = /^\s*md5=([A-Za-z0-9+/=]+)/.exec(part); if (m) add('md5', b64hex(m[1])); }
  if (full && h['content-md5']) add('md5', b64hex(h['content-md5']));
  found.sort((a, b) => STRENGTH.indexOf(b.type) - STRENGTH.indexOf(a.type));
  return found[0] || null;
}

/** Hash a file. Resolves to the hex digest. */
function hashFile(file, type) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash(type);
    fs.createReadStream(file).on('data', d => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

module.exports = { parseUser, fromHeaders, hashFile, STRENGTH };
