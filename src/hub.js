'use strict';
// Packages from code and model sites, listed through their public APIs:
//  - a GitHub release (github.com/owner/repo/releases/tag/v1, …/releases/latest, or just github.com/owner/repo for
//    the latest release): its files, each with the SHA-256 GitHub publishes for it;
//  - a Hugging Face model, dataset or space (huggingface.co/org/name, …/tree/<branch>/<folder>): every file of the
//    repository or of one folder, each large file with its SHA-256.
// What an API sends is read defensively: a file's path must be a plain relative path, its address is built here from
// the repository and the names (never taken from the answer), at most MAX_FILES files and MAX_PAGES pages are read.
const U = require('./util');
const { safeRel } = require('./extract');

const MAX_FILES = 20000;
const MAX_PAGES = 200;
const ANSWER_MAX = 32 * 1024 * 1024;
const enc = p => p.split('/').map(encodeURIComponent).join('/');

async function getJson(url, net) {
  const { res } = await U.open(url, { ...net, headers: { 'User-Agent': 'Advance-Download-Manager', Accept: 'application/json', ...(net.extraHeaders || {}) } });
  const chunks = []; let n = 0;
  for await (const c of res) { chunks.push(c); n += c.length; if (n > ANSWER_MAX) { res.destroy(); throw new Error('The site sent too large an answer'); } }
  if (res.statusCode === 404) throw Object.assign(new Error('Not found on the site (is the address right, and is it public?)'), { status: 404 });
  if (res.statusCode === 401 || res.statusCode === 403) throw Object.assign(new Error(`The site refused the request (${res.statusCode}): it may be private, gated, or the request limit was reached`), { status: 400 });
  if (res.statusCode >= 400) throw Object.assign(new Error(`The site answered HTTP ${res.statusCode}`), { status: 502 });
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('The site sent an answer that is not JSON'); }
  return { body, link: res.headers.link || '' };
}

// ---------------- GitHub ----------------

/** github.com address -> { owner, repo, tag|null } or null */
function parseGithub(url, web = 'https://github.com') {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.origin !== new URL(web).origin) return null;
  const p = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (p.length < 2 || !/^[\w.-]+$/.test(p[0]) || !/^[\w.-]+$/.test(p[1])) return null;
  const repo = p[1].replace(/\.git$/, '');
  if (p.length === 2) return { owner: p[0], repo, tag: null };
  if (p[2] !== 'releases') return null;
  if (p.length === 3 || (p.length === 4 && p[3] === 'latest')) return { owner: p[0], repo, tag: null };
  if (p[3] === 'tag' && p[4]) return { owner: p[0], repo, tag: p.slice(4).join('/') };
  return null;
}

async function listGithub(url, net = {}, bases = {}) {
  const web = bases.githubWeb || 'https://github.com', api = bases.githubApi || 'https://api.github.com';
  const g = parseGithub(url, web);
  if (!g) throw Object.assign(new Error('Not a GitHub repository or release address'), { status: 400 });
  const path = g.tag ? `/repos/${g.owner}/${g.repo}/releases/tags/${encodeURIComponent(g.tag)}` : `/repos/${g.owner}/${g.repo}/releases/latest`;
  const { body } = await getJson(api + path, { ...net, extraHeaders: { Accept: 'application/vnd.github+json' } });
  const tag = String(body.tag_name || g.tag || '');
  if (!tag) throw new Error('GitHub sent a release without a tag');
  const files = [];
  for (const a of Array.isArray(body.assets) ? body.assets.slice(0, MAX_FILES) : []) {
    const name = safeRel(String(a.name || ''));
    if (!name || name.includes('/')) continue;
    const m = /^sha256:([0-9a-f]{64})$/i.exec(String(a.digest || ''));
    files.push({ name, size: +a.size || null, url: `${web}/${g.owner}/${g.repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`, hash: m ? { type: 'sha256', value: m[1].toLowerCase() } : null });
  }
  // the source code of the tag, as GitHub offers it on the release page
  files.push({ name: `${g.repo}-${tag.replace(/[^\w.-]+/g, '_')}-source.zip`, size: null, url: `${web}/${g.owner}/${g.repo}/archive/refs/tags/${encodeURIComponent(tag)}.zip`, hash: null });
  return { title: U.sanitizeName(`${g.repo} ${tag}`), files };
}

// ---------------- Hugging Face ----------------

/** huggingface.co address -> { type: 'model'|'dataset'|'space', id, rev, path } or null */
function parseHf(url, web = 'https://huggingface.co') {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.origin !== new URL(web).origin) return null;
  let p = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  let type = 'model';
  if (p[0] === 'datasets' || p[0] === 'spaces') { type = p[0].slice(0, -1); p = p.slice(1); }
  if (!p.length || ['api', 'docs', 'models', 'blog', 'settings', 'login', 'join', 'pricing'].includes(p[0]) && type === 'model') return null;
  const at = p.findIndex(x => x === 'tree' || x === 'blob' || x === 'resolve');
  const idParts = at >= 0 ? p.slice(0, at) : p.slice(0, 2);
  if (!idParts.length || idParts.length > 2 || idParts.some(x => !/^[\w.-]+$/.test(x))) return null;
  const rev = at >= 0 && p[at + 1] ? p[at + 1] : 'main';
  const sub = at >= 0 ? p.slice(at + 2).join('/') : '';
  if (sub && !safeRel(sub)) return null;
  return { type, id: idParts.join('/'), rev, path: sub };
}

async function listHf(url, net = {}, bases = {}) {
  const web = bases.hfWeb || 'https://huggingface.co';
  const h = parseHf(url, web);
  if (!h) throw Object.assign(new Error('Not a Hugging Face model, dataset or space address'), { status: 400 });
  const prefix = h.type === 'model' ? '' : h.type + 's/';
  let next = `${web}/api/${h.type}s/${h.id}/tree/${encodeURIComponent(h.rev)}${h.path ? '/' + enc(h.path) : ''}?recursive=true&expand=false`;
  const files = [];
  for (let page = 0; next && page < MAX_PAGES && files.length < MAX_FILES; page++) {
    const { body, link } = await getJson(next, net);
    for (const e of Array.isArray(body) ? body : []) {
      if (!e || e.type !== 'file') continue;
      const full = safeRel(String(e.path || ''));
      if (!full || (h.path && !full.startsWith(h.path + '/'))) continue;
      const rel = h.path ? full.slice(h.path.length + 1) : full;
      const sha = e.lfs && /^[0-9a-f]{64}$/i.test(String(e.lfs.oid || '')) ? String(e.lfs.oid).toLowerCase() : null; // small files carry a git hash, not the file's
      files.push({ name: rel, size: +(e.lfs && e.lfs.size) || +e.size || null, url: `${web}/${prefix}${h.id}/resolve/${encodeURIComponent(h.rev)}/${enc(full)}`, hash: sha ? { type: 'sha256', value: sha } : null });
      if (files.length >= MAX_FILES) break;
    }
    const m = /<([^>]+)>;\s*rel="next"/.exec(link);
    next = null;
    if (m) { try { const n = new URL(m[1], web); if (n.origin === new URL(web).origin && n.pathname.startsWith(`/api/${h.type}s/`)) next = n.href; } catch { /* stop */ } }
  }
  const last = h.path ? h.path.split('/').pop() : h.id.split('/').pop();
  return { title: U.sanitizeName(last + (h.rev !== 'main' ? ' ' + h.rev : '')), files };
}

module.exports = { parseGithub, listGithub, parseHf, listHf };
