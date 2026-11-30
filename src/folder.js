'use strict';
// Whole folders: an FTP folder, or a web server's "Index of" page, with every file in it and its subfolders.
// Each file keeps its place in the folder tree (`name` is its relative path), so they download into the same tree.
const ftp = require('./ftp');
const U = require('./util');
const { safeRel } = require('./extract');

const MAX_FILES = 10000;
const MAX_DIRS = 2000;
const MAX_DEPTH = 12;
const PAGE_MAX = 4 * 1024 * 1024;

const looksLikeFolder = url => { try { const u = new URL(url); return /^(https?|ftp):$/.test(u.protocol) && u.pathname.endsWith('/') && !u.search; } catch { return false; } };

/** FTP: every file under the folder. -> [{ name (relative path), size, url }] */
async function listFtp(url, { creds = {}, timeout = 30000, signal = null, proxy = null } = {}) {
  const root = new URL(url.endsWith('/') ? url : url + '/');
  const files = [];
  const queue = [{ rel: '', depth: 0 }];
  let dirs = 0;
  while (queue.length && files.length < MAX_FILES) {
    if (signal && signal.aborted) throw U.abortError();
    const { rel, depth } = queue.shift();
    if (++dirs > MAX_DIRS) break;
    const here = new URL(rel.split('/').filter(Boolean).map(encodeURIComponent).join('/') + (rel ? '/' : ''), root).href;
    for (const e of await ftp.list(here, creds, timeout, signal, proxy)) {
      const r = safeRel((rel ? rel + '/' : '') + e.name);
      if (!r) continue;
      if (e.dir) { if (depth + 1 < MAX_DEPTH) queue.push({ rel: r, depth: depth + 1 }); continue; }
      files.push({ name: r, size: e.size, url: new URL(r.split('/').map(encodeURIComponent).join('/'), root).href });
      if (files.length >= MAX_FILES) break;
    }
  }
  return files;
}

/** The links of an HTML page (href values), at most PAGE_MAX bytes of it. */
async function pageLinks(url, net) {
  const { res, url: final } = await U.open(url, { ...net, headers: { ...(net.headers || {}), Accept: 'text/html,*/*' } });
  if (res.statusCode >= 400) { res.resume(); throw Object.assign(new Error(`HTTP ${res.statusCode} for ${url}`), { fatal: res.statusCode < 500 }); }
  if (!/html/i.test(res.headers['content-type'] || 'text/html')) { res.destroy(); return { final, links: [] }; }
  const chunks = []; let n = 0;
  for await (const c of res) { chunks.push(c); n += c.length; if (n > PAGE_MAX) { res.destroy(); break; } }
  const html = Buffer.concat(chunks).toString('utf8');
  const links = [];
  for (const m of html.matchAll(/<a\s[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) links.push((m[1] ?? m[2] ?? m[3] ?? '').replace(/&amp;/g, '&'));
  return { final, links };
}

/**
 * A web server's folder listing ("Index of /…"): files and subfolders below the address, never above it or on
 * another site. -> [{ name (relative path), size: null, url }]
 */
async function listIndex(url, net = {}, signal = null) {
  const start = new URL(url.endsWith('/') ? url : url + '/');
  const files = [], seen = new Set();
  const queue = [{ href: start.href, depth: 0 }];
  let dirs = 0;
  while (queue.length && files.length < MAX_FILES) {
    if (signal && signal.aborted) throw U.abortError();
    const { href, depth } = queue.shift();
    if (seen.has(href) || ++dirs > MAX_DIRS) continue;
    seen.add(href);
    const { links } = await pageLinks(href, { ...net, signal });
    for (const l of links) {
      let u;
      try { u = new URL(l, href); } catch { continue; }
      u.hash = '';
      if (u.search || u.origin !== start.origin || !u.pathname.startsWith(start.pathname) || u.pathname === start.pathname) continue; // sort links, parents, other sites
      let rel;
      try { rel = decodeURIComponent(u.pathname.slice(start.pathname.length)); } catch { continue; }
      if (u.pathname.endsWith('/')) {
        if (depth + 1 < MAX_DEPTH && u.pathname.startsWith(new URL(href).pathname) && u.pathname !== new URL(href).pathname) queue.push({ href: u.href, depth: depth + 1 });
        continue;
      }
      const r = safeRel(rel);
      if (!r || seen.has(u.href)) continue;
      seen.add(u.href);
      files.push({ name: r, size: null, url: u.href });
      if (files.length >= MAX_FILES) break;
    }
  }
  return files;
}

/** The folder's own name, for the folder its files go into. */
function folderName(url) {
  try { const p = new URL(url).pathname.split('/').filter(Boolean); return U.sanitizeName(decodeURIComponent(p[p.length - 1] || new URL(url).hostname)); } catch { return 'folder'; }
}

module.exports = { listFtp, listIndex, looksLikeFolder, folderName };
