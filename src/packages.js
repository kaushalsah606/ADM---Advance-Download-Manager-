'use strict';
// Link grabber packages: links from a page are put together the way they belong.
//   - the volumes of one split archive (name.part1.rar ..., name.r00 ..., name.7z.001 ..., name.zip + name.z01 ...) are one package
//   - the other links on the page's own site are a package named after the page; the rest is "Various files"
// Each package has its own folder, archive password, "Extract when done" and "Delete archives after extracting".
// Links are checked online first (404 / 410 = offline, unticked).
const path = require('path');
const U = require('./util');

/** A file name that is one volume of a split archive -> { set, kind, index, first } (set: the archive's name without volume number), or null. */
function volumeOf(name) {
  const n = String(name || '');
  let m;
  if ((m = /^(.*)\.part0*(\d+)\.rar$/i.exec(n))) return { set: m[1], kind: 'rar', index: +m[2], first: +m[2] === 1 };
  if ((m = /^(.*)\.r(\d{2,3})$/i.exec(n))) return { set: m[1], kind: 'rar-old', index: +m[2] + 1, first: false };
  if ((m = /^(.*)\.(7z|zip|rar|tar)\.(\d{3})$/i.exec(n))) return { set: m[1], kind: m[2].toLowerCase() + '-split', index: +m[3], first: +m[3] === 1 };
  if ((m = /^(.*)\.z(\d{2})$/i.exec(n))) return { set: m[1], kind: 'zip-split', index: +m[2], first: false };
  return null;
}

/** Group a set's members: which names belong to the same archive as `name` among `names` (an old-style .rar or a .zip joins its .r00 / .z01 parts). */
function archiveSets(names) {
  const sets = new Map(); // key -> { name, kind, members: [names], first }
  const add = (key, name, kind, first) => {
    const s = sets.get(key) || { name: key.split('|')[1], kind, members: [], first: null };
    s.members.push(name); if (first) s.first = name; sets.set(key, s);
  };
  for (const n of names) {
    const v = volumeOf(n);
    if (v) add((v.kind === 'rar-old' ? 'rar-old' : v.kind === 'zip-split' ? 'zip-split' : v.kind) + '|' + v.set, n, v.kind, v.first);
  }
  for (const n of names) { // the main file of old-style rar / split zip sets: name.rar (first) with name.r00..., name.zip (opened first) with name.z01...
    let m;
    if ((m = /^(.*)\.rar$/i.exec(n)) && !/\.part\d+\.rar$/i.test(n) && sets.has('rar-old|' + m[1])) add('rar-old|' + m[1], n, 'rar-old', true);
    if ((m = /^(.*)\.zip$/i.exec(n)) && sets.has('zip-split|' + m[1])) add('zip-split|' + m[1], n, 'zip-split', true);
  }
  return [...sets.values()].filter(s => s.members.length > 1 || s.first); // a single "x.7z.001" is still an archive to open
}

const host = u => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };
const safeFolder = s => String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 100);

/**
 * Packages for a page's links: [{ key, name, folder, archive, first }] and each item's `pkg` key.
 * items: [{ url, name }]; referer / title: the page.
 */
function group(items, { referer = '', title = '' } = {}) {
  const packages = [];
  const byName = new Map(items.map(i => [i.name, i]));
  for (const s of archiveSets(items.map(i => i.name))) {
    const key = 'a' + packages.length;
    packages.push({ key, name: s.name, folder: safeFolder(s.name), archive: true, first: s.first || s.members.slice().sort()[0], volumes: s.members.length });
    for (const n of s.members) { const it = byName.get(n); if (it && !it.pkg) it.pkg = key; }
  }
  const page = host(referer);
  const pageTitle = safeFolder(String(title || '').replace(/\s*[-|–]\s*[^-|–]*$/, '')) || page || 'Page';
  let own = null, rest = null;
  for (const it of items) {
    if (it.pkg) continue;
    if (page && host(it.url) === page) { if (!own) { own = { key: 'p', name: pageTitle, folder: '', archive: false }; packages.push(own); } it.pkg = 'p'; }
    else { if (!rest) { rest = { key: 'v', name: 'Various files', folder: '', archive: false }; packages.push(rest); } it.pkg = 'v'; }
  }
  return packages;
}

/** Is a link online? -> { state: 'online' | 'offline' | 'unknown', size, name, reason } (asks for one byte; never downloads the file). */
async function check(url, { headers = {}, timeout = 10000, net = {} } = {}) {
  if (!/^https?:/i.test(url)) return { state: 'unknown', reason: 'not checked' };
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeout);
  try {
    const { res } = await U.open(url, { ...net, headers: { ...headers, Range: 'bytes=0-0' }, signal: ac.signal, timeout });
    const sc = res.statusCode, h = res.headers;
    res.destroy();
    if (sc === 404 || sc === 410) return { state: 'offline', reason: 'HTTP ' + sc };
    if (sc >= 400) return { state: 'unknown', reason: 'HTTP ' + sc };
    const total = /\/(\d+)\s*$/.exec(h['content-range'] || '');
    const size = total ? +total[1] : sc === 200 && h['content-length'] ? +h['content-length'] : null;
    const name = U.parseDisposition(h['content-disposition']);
    if (/^text\/html/i.test(h['content-type'] || '') && !name && /\.[a-z0-9]{1,8}$/i.test(new URL(url).pathname) && !/\.html?$/i.test(new URL(url).pathname)) return { state: 'unknown', reason: 'a web page instead of the file (a login or a waiting page?)', size: null };
    return { state: 'online', size, name: name || '' };
  } catch (e) {
    return { state: 'unknown', reason: ac.signal.aborted ? 'no answer' : (e.message || 'error') };
  } finally { clearTimeout(t); }
}

/** Runs `fn` over `list` with at most `n` at a time. */
async function pool(list, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) { const k = i++; await fn(list[k], k); } }));
}

module.exports = { volumeOf, archiveSets, group, check, pool, safeFolder, basename: path.basename };
