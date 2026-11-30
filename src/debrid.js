'use strict';
// Debrid accounts: a paid service downloads from a file host on its own fast connection and gives back a direct address.
//   Real-Debrid   POST /rest/1.0/unrestrict/link   (Bearer)              -> download, filename, filesize
//   AllDebrid     POST /v4/link/unlock             (Bearer)              -> data.link, data.filename, data.filesize (data.delayed: poll /v4/link/delayed)
//   Premiumize    POST /api/transfer/directdl      (Bearer)              -> content[0].link, path, size
//   TorBox        POST /v1/api/webdl/createwebdownload (Bearer), wait in /webdl/mylist until download_finished,
//                 GET /v1/api/webdl/requestdl?token=&web_id=&file_id=   -> data (the address)
//   Mega-Debrid   api.php?action=connectUser&login=&password= -> token; POST api.php?action=getLink&token= (link) -> debridLink
// The key (or login) stays in the app's settings; it is sent only to the chosen service. Bases can be replaced for tests.

const SERVICES = {
  realdebrid: { name: 'Real-Debrid', base: 'https://api.real-debrid.com', key: 'API token' },
  alldebrid: { name: 'AllDebrid', base: 'https://api.alldebrid.com', key: 'API key' },
  premiumize: { name: 'Premiumize', base: 'https://www.premiumize.me', key: 'API key' },
  torbox: { name: 'TorBox', base: 'https://api.torbox.app', key: 'API key' },
  megadebrid: { name: 'Mega-Debrid', base: 'https://www.mega-debrid.eu', login: true },
};
const base = id => (process.env['ADM_DEBRID_BASE_' + id.toUpperCase()] || SERVICES[id].base).replace(/\/+$/, '');
const sleep = (ms, signal) => new Promise((resolve, reject) => { const t = setTimeout(resolve, ms); if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' })); }, { once: true }); });
const POLL_MS = () => +process.env.ADM_DEBRID_POLL_MS || 5000; // how often a service that is still preparing the file is asked again
const fail = (msg, fatal = true) => Object.assign(new Error(msg), { fatal, debrid: true });

async function req(url, { method = 'GET', bearer, form, signal } = {}) {
  const r = await fetch(url, { method, signal, headers: { 'User-Agent': 'AdvanceDownloadManager', Accept: 'application/json', ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}), ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }, body: form ? new URLSearchParams(form).toString() : undefined });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, j, text };
}

/** Which hosts go through the account: "rapidgator.net *.1fichier.com" -> does the address match? */
function matches(patterns, url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return false; }
  return (patterns || []).some(p => { const s = String(p).trim().toLowerCase().replace(/^www\./, ''); if (!s) return false; const re = new RegExp('^' + s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$'); return re.test(host) || host.endsWith('.' + s); });
}

/** A hoster link -> { url, name, size } through the account in settings.debrid. onWait(text) reports a service that is still fetching the file. */
async function unlock(link, cfg, { signal, onWait } = {}) {
  const id = cfg && cfg.service;
  const svc = SERVICES[id];
  if (!svc) throw fail('No debrid service is chosen (Options → Site Logins)');
  const key = String(cfg.apiKey || '').trim();
  if (!svc.login && !key) throw fail(`The ${svc.name} ${svc.key} is missing (Options → Site Logins)`);
  const b = base(id);
  if (id === 'realdebrid') {
    const { status, j } = await req(b + '/rest/1.0/unrestrict/link', { method: 'POST', bearer: key, form: { link }, signal });
    if (status !== 200 || !j || !j.download) throw fail(`Real-Debrid: ${(j && j.error) || 'HTTP ' + status}`, ![34, 18].includes(j && j.error_code) && status !== 429 && status < 500);
    return { url: j.download, name: j.filename || '', size: +j.filesize || null };
  }
  if (id === 'alldebrid') {
    const { j } = await req(b + '/v4/link/unlock', { method: 'POST', bearer: key, form: { link }, signal });
    if (!j || j.status !== 'success') { const e = (j && j.error) || {}; throw fail(`AllDebrid: ${e.message || e.code || 'no answer'}`, !/TEMPORARY|TOO_MANY|HOST_FULL|NO_SERVER/.test(e.code || '')); }
    let d = j.data || {};
    for (let n = 0; d.delayed && !d.link && n < 120; n++) { // a delayed link: the service prepares it first
      if (onWait) onWait('AllDebrid is preparing the link');
      await sleep(POLL_MS(), signal);
      const r = await req(b + '/v4/link/delayed', { method: 'POST', bearer: key, form: { id: d.delayed }, signal });
      const x = (r.j && r.j.data) || {};
      if (x.status === 3) throw fail('AllDebrid could not prepare the link');
      if (x.status === 2 && x.link) d = { ...d, link: x.link };
    }
    if (!d.link) throw fail('AllDebrid did not give a link', false);
    return { url: d.link, name: d.filename || '', size: +d.filesize || null };
  }
  if (id === 'premiumize') {
    const { j } = await req(b + '/api/transfer/directdl', { method: 'POST', bearer: key, form: { src: link }, signal });
    const c = j && j.status === 'success' && Array.isArray(j.content) ? j.content.slice().sort((x, y) => (+y.size || 0) - (+x.size || 0))[0] : null;
    if (!c || !c.link) throw fail(`Premiumize: ${(j && j.message) || 'no file'}`, !/transient|limit/i.test((j && j.code) || ''));
    return { url: c.link, name: String(c.path || '').split('/').pop(), size: +c.size || null };
  }
  if (id === 'torbox') {
    const c = await req(b + '/v1/api/webdl/createwebdownload', { method: 'POST', bearer: key, form: { link }, signal });
    const webId = c.j && c.j.success && c.j.data && c.j.data.webdownload_id;
    if (!webId) throw fail(`TorBox: ${(c.j && (c.j.detail || c.j.error)) || 'HTTP ' + c.status}`, c.status !== 429);
    let item = null;
    for (let n = 0; n < 720; n++) { // TorBox fetches the file to its own servers first (up to an hour here)
      const r = await req(b + '/v1/api/webdl/mylist?bypass_cache=true&id=' + encodeURIComponent(webId), { bearer: key, signal });
      item = r.j && r.j.data;
      if (Array.isArray(item)) item = item.find(x => x && x.id === webId) || item[0];
      if (item && item.error) throw fail('TorBox: ' + item.error);
      if (item && (item.download_finished || item.download_present)) break;
      if (onWait) onWait(`TorBox is fetching the file${item && item.progress != null ? ' (' + Math.round(item.progress * (item.progress <= 1 ? 100 : 1)) + ' %)' : ''}`);
      await sleep(POLL_MS(), signal);
    }
    if (!item || !(item.download_finished || item.download_present)) throw fail('TorBox has not finished fetching the file yet; try again later', false);
    const file = Array.isArray(item.files) && item.files.length ? item.files.slice().sort((x, y) => (+y.size || 0) - (+x.size || 0))[0] : null;
    const q = new URLSearchParams({ token: key, web_id: String(webId), ...(file && file.id != null ? { file_id: String(file.id) } : {}) });
    const d = await req(b + '/v1/api/webdl/requestdl?' + q, { signal });
    if (!d.j || !d.j.success || typeof d.j.data !== 'string') throw fail(`TorBox: ${(d.j && (d.j.detail || d.j.error)) || 'no download address'}`, false);
    return { url: d.j.data, name: (file && (file.short_name || file.name)) || item.name || '', size: +((file && file.size) || item.size) || null };
  }
  if (id === 'megadebrid') {
    const login = String(cfg.login || '').trim(), password = String(cfg.password || '');
    if (!login || !password) throw fail('The Mega-Debrid login and password are missing (Options → Site Logins)');
    const t = await req(b + '/api.php?action=connectUser&login=' + encodeURIComponent(login) + '&password=' + encodeURIComponent(password), { signal });
    if (!t.j || t.j.response_code !== 'ok' || !t.j.token) throw fail('Mega-Debrid: ' + ((t.j && t.j.response_text) || 'login failed'));
    const g = await req(b + '/api.php?action=getLink&token=' + encodeURIComponent(t.j.token), { method: 'POST', form: { link }, signal });
    if (!g.j || g.j.response_code !== 'ok' || !g.j.debridLink) throw fail('Mega-Debrid: ' + ((g.j && g.j.response_text) || 'no link'));
    return { url: String(g.j.debridLink).replace(/^"|"$/g, ''), name: '', size: null };
  }
  throw fail('Unknown debrid service');
}

/** Does the account work? -> { ok, user, premiumUntil, message } */
async function check(cfg) {
  const id = cfg && cfg.service, svc = SERVICES[id];
  if (!svc) return { ok: false, message: 'No service chosen' };
  const b = base(id), key = String(cfg.apiKey || '').trim();
  try {
    if (id === 'realdebrid') { const { status, j } = await req(b + '/rest/1.0/user', { bearer: key }); return status === 200 && j ? { ok: true, user: j.username, premium: j.type === 'premium', premiumUntil: j.expiration || null } : { ok: false, message: (j && j.error) || 'HTTP ' + status }; }
    if (id === 'alldebrid') { const { j } = await req(b + '/v4/user', { bearer: key }); const u = j && j.data && j.data.user; return u ? { ok: true, user: u.username, premium: !!u.isPremium, premiumUntil: u.premiumUntil ? new Date(u.premiumUntil * 1000).toISOString() : null } : { ok: false, message: (j && j.error && j.error.message) || 'no answer' }; }
    if (id === 'premiumize') { const { j } = await req(b + '/api/account/info', { bearer: key }); return j && j.status === 'success' ? { ok: true, user: 'customer ' + j.customer_id, premium: !!j.premium_until, premiumUntil: j.premium_until ? new Date(j.premium_until * 1000).toISOString() : null } : { ok: false, message: (j && j.message) || 'no answer' }; }
    if (id === 'torbox') { const { j } = await req(b + '/v1/api/user/me', { bearer: key }); const u = j && j.success && j.data; return u ? { ok: true, user: u.email, premium: +u.plan > 0, premiumUntil: u.premium_expires_at || null } : { ok: false, message: (j && (j.detail || j.error)) || 'no answer' }; }
    if (id === 'megadebrid') { const { j } = await req(b + '/api.php?action=connectUser&login=' + encodeURIComponent(cfg.login || '') + '&password=' + encodeURIComponent(cfg.password || '')); return j && j.response_code === 'ok' ? { ok: true, user: j.email || cfg.login, premium: +j.vip_end * 1000 > Date.now(), premiumUntil: j.vip_end ? new Date(+j.vip_end * 1000).toISOString() : null } : { ok: false, message: (j && j.response_text) || 'login failed' }; }
  } catch (e) { return { ok: false, message: e.message }; }
  return { ok: false, message: 'Unknown service' };
}

/** File hosts sent through the account when none are set. */
const DEFAULT_HOSTS = ['rapidgator.net', 'rg.to', '1fichier.com', 'nitroflare.com', 'turbobit.net', 'katfile.com', 'ddownload.com', 'filefactory.com', 'uploaded.net', 'ul.to', 'hitfile.net', 'alfafile.net', 'mexashare.com', 'drop.download', 'fikper.com', 'filestore.me', 'mega.nz'];

module.exports = { SERVICES, unlock, check, matches, DEFAULT_HOSTS };
