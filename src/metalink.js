'use strict';
// Metalink (.meta4 = RFC 5854 / Metalink 4, .metalink = Metalink 3.0): a file with its mirrors and checksums.
const crypto = require('crypto');
const fs = require('fs');

const isMetalinkUrl = u => { try { return /\.(meta4|metalink)$/i.test(new URL(u).pathname); } catch { return false; } };

const HASH_ALGO = { md5: 'md5', 'sha-1': 'sha1', sha1: 'sha1', 'sha-256': 'sha256', sha256: 'sha256', 'sha-384': 'sha384', sha384: 'sha384', 'sha-512': 'sha512', sha512: 'sha512' };
const STRENGTH = ['md5', 'sha1', 'sha256', 'sha384', 'sha512'];

const unxml = s => String(s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1));
  return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[e.toLowerCase()];
}).trim();

function attrsOf(s) {
  const out = {};
  for (const m of s.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1].toLowerCase()] = unxml(m[2] !== undefined ? m[2] : m[3]);
  return out;
}

/** Every <tag attrs>text</tag> (or self-closing) of `tag` inside `xml`. */
function elements(xml, tag) {
  const out = [];
  const re = new RegExp(`<${tag}(\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</${tag}\\s*>)`, 'gi');
  for (const m of xml.matchAll(re)) out.push({ attrs: attrsOf(m[1] || ''), text: m[2] !== undefined ? unxml(m[2].replace(/<[^>]+>/g, '')) : '', inner: m[2] || '' });
  return out;
}

/** -> [{ name, size, hash: { type, value } | null, urls: [url, ...best first] }] */
function parse(xml) {
  const files = [];
  for (const f of elements(xml.replace(/<!--[\s\S]*?-->/g, ''), 'file')) {
    const name = (f.attrs.name || '').replace(/\\/g, '/').split('/').filter(x => x && x !== '..').join('/');
    if (!name) continue;
    const size = +(elements(f.inner, 'size')[0] || {}).text || null;
    let best = null;
    for (const h of elements(f.inner, 'hash')) {
      const algo = HASH_ALGO[(h.attrs.type || '').toLowerCase()];
      const value = h.text.toLowerCase();
      if (!algo || !/^[0-9a-f]+$/.test(value)) continue;
      if (!best || STRENGTH.indexOf(algo) > STRENGTH.indexOf(best.type)) best = { type: algo, value };
    }
    const urls = [];
    // v4: <url priority="1">  (lower is better)   v3: <url preference="100">  (higher is better), type="http|https|ftp|sftp|bittorrent"
    for (const u of elements(f.inner, 'url')) {
      const href = u.text;
      if (!/^(https?|ftps?|ftpes|sftp):\/\//i.test(href)) continue;
      const pri = u.attrs.priority !== undefined ? +u.attrs.priority : u.attrs.preference !== undefined ? 101 - +u.attrs.preference : 50;
      urls.push({ href, pri: isNaN(pri) ? 50 : pri });
    }
    urls.sort((a, b) => a.pri - b.pri);
    if (urls.length) files.push({ name, size, hash: best, urls: [...new Set(urls.map(u => u.href))] });
  }
  return files;
}

/** Hash a file and compare with a { type, value } checksum. Resolves true / false. */
function verify(file, hash) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash(hash.type);
    fs.createReadStream(file).on('data', d => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex') === hash.value.toLowerCase()));
  });
}

module.exports = { isMetalinkUrl, parse, verify };
