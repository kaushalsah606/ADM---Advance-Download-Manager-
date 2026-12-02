'use strict';
// Talks only to the local Advance Download Manager server (127.0.0.1). It pairs itself: it asks the app, the user presses Allow once in the app,
// and the app hands the extension its API token. (A token can still be pasted by hand in Options.)
const DEFAULTS = {
  enabled: true, videoButton: true, port: 6800, token: '', pairState: 'offline', minSizeKB: 0,
  magnetLinks: true, // magnet: links clicked on pages open in the app
  fallback: true,   // the app isn't running: "Download with…" downloads in the browser instead
  passProxy: false, // send the browser's proxy (or the VPN extension's) with each download (needs the optional "proxy" permission)
  types: 'zip rar 7z exe msi iso pdf mp3 mp4 mkv avi mov apk dmg gz tar m4a flac wav webm'.split(' '),
};
const media = new Map(); // tabId -> Map(url -> item)

const cfg = async () => ({ ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) });

// ---- pairing ----
const PORTS = [6800, 6810, 6811, 6812, 6813, 6814, 6815, 6816, 6817, 6818, 6819];
// Safari has no downloads API (the extension can't take over downloads there) and its own "browser" namespace
const HAS_DOWNLOADS = !!(chrome.downloads && chrome.downloads.onCreated);
let browserLabel = null;
/** The browser's own name: Firefox-based ones (LibreWolf, Waterfox, Floorp, Zen) say it through getBrowserInfo. */
async function browserName() {
  if (browserLabel) return browserLabel;
  const ua = navigator.userAgent;
  let n = 'Chrome';
  try {
    if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.getBrowserInfo) n = (await browser.runtime.getBrowserInfo()).name || 'Firefox';
    else if (/Safari\//.test(ua) && !/(Chrome|Chromium|Edg)\//.test(ua)) n = 'Safari';
    else if (/Edg\//.test(ua)) n = 'Edge';
    else if (/OPR\//.test(ua)) n = 'Opera';
    else if (/Vivaldi/.test(ua)) n = 'Vivaldi';
    else if (navigator.brave && await navigator.brave.isBrave()) n = 'Brave';
  } catch { /* keep the guess */ }
  return (browserLabel = n);
}
const NATIVE_HOST = 'com.advance_download_manager.host';
/** Native messaging: the browser starts the app's host, which hands over port + token (no Allow prompt: the browser already checked who we are). null when it is not set up or the app is not running. */
async function pairNative() {
  try {
    const r = await chrome.runtime.sendNativeMessage(NATIVE_HOST, { type: 'connect' });
    if (r && r.ok && r.port && r.token) { await chrome.storage.local.set({ port: r.port, token: r.token, pairState: 'connected' }); return 'connected'; }
  } catch { /* host not registered (portable copy / older install) or app not running: use the local-port pairing */ }
  return null;
}
let launching = null;
/** The app is not running: its native-messaging helper starts it (in the background, no main window) and hands over port + token once it answers. */
function launchApp() {
  if (launching) return launching;
  launching = (async () => {
    try {
      const r = await chrome.runtime.sendNativeMessage(NATIVE_HOST, { type: 'launch' });
      if (r && r.ok && r.port && r.token) { await chrome.storage.local.set({ port: r.port, token: r.token, pairState: 'connected' }); return true; }
    } catch { /* helper not registered (portable copy, Safari) */ }
    return false;
  })().finally(() => { launching = null; });
  return launching;
}
/** Connected to a running app: starts it first when it is closed. */
async function ensureApp() {
  let c = await cfg();
  if (c.token) {
    try { const r = await fetch(`http://127.0.0.1:${c.port}/api/extension/summary`, { headers: { 'X-Token': c.token } }); if (r.ok) return true; } catch { /* not running */ }
  }
  if (await launchApp()) return true;
  c = await cfg();
  return !!c.token && (await pairNow()) === 'connected';
}
let pairing = null;
/** Ask the app for the token. Returns 'connected' | 'waiting' (the user has not pressed Allow yet) | 'denied' | 'offline'. */
function pairNow() {
  if (pairing) return pairing;
  pairing = (async () => {
    if (await pairNative() === 'connected') return 'connected';
    const c = await cfg();
    for (const port of [c.port, ...PORTS.filter(p => p !== c.port)]) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/pair`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Advance Download Manager Integration', browser: await browserName() }),
        });
        if (r.status === 200) { const j = await r.json(); await chrome.storage.local.set({ port: j.port, token: j.token, pairState: 'connected' }); return 'connected'; }
        if (r.status === 202) { const j = await r.json(); const st = j.denied ? 'denied' : 'waiting'; await chrome.storage.local.set({ port, pairState: st }); return st; }
      } catch { /* nothing listening on this port */ }
    }
    await chrome.storage.local.set({ pairState: 'offline' });
    return 'offline';
  })().finally(() => { pairing = null; });
  return pairing;
}
// keep trying (once a minute) until connected; also at install and browser start
chrome.alarms.create('adm-pair', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(async a => { if (a.name === 'adm-pair') { const c = await cfg(); if (!c.token) pairNow(); } });
chrome.runtime.onStartup.addListener(() => { pairNow(); });

/** Sends a download to the app: true when it took it. */
async function send(url, referrer, extra = {}) { return (await sendTo(url, referrer, extra)).ok; }
/** { ok, offline }: offline when the app isn't running or isn't connected (then the browser can download it itself). */
async function sendTo(url, referrer, extra = {}, retried = false) {
  let c = await cfg();
  if (!c.token) {
    const st = (await launchApp()) ? 'connected' : await pairNow();
    if (st !== 'connected') { badge(st === 'waiting' ? 'ALLOW' : 'OFF', '#c62828'); return { ok: false, offline: true }; }
    c = await cfg();
  }
  let cookie = '';
  try { cookie = (await chrome.cookies.getAll({ url })).map(k => `${k.name}=${k.value}`).join('; '); } catch { /* optional */ }
  try {
    const r = await fetch(`http://127.0.0.1:${c.port}/api/propose`, { // the app shows "Download File Info" (or starts at once if the user turned that off)
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Token': c.token },
      body: JSON.stringify({ url, referer: referrer || '', cookie, startNow: true, queue: null, source: 'browser', browser: await browserName(), ...(await proxyField()), ...extra }),
    });
    if (r.status === 401) { await chrome.storage.local.set({ token: '', pairState: 'offline' }); pairNow(); }
    badge(r.ok ? 'OK' : 'ERR', r.ok ? '#16874a' : '#c62828');
    return { ok: r.ok, offline: false };
  } catch {
    if (!retried && await launchApp()) return sendTo(url, referrer, extra, true); // the app was closed: started, try again
    badge('OFF', '#c62828'); return { ok: false, offline: true };
  }
}

// ---- the app isn't running: the browser downloads it itself ("Download with…" from the menu or the popup)
const handedBack = new Set();
async function handBack(url) {
  const c = await cfg();
  if (!c.fallback || !HAS_DOWNLOADS || !/^(https?|ftp):/i.test(url || '')) return false;
  handedBack.add(url); setTimeout(() => handedBack.delete(url), 60000); // not taken over again by our own listener
  try { await chrome.downloads.download({ url }); badge('WEB', '#5f6b7a'); return true; } catch { handedBack.delete(url); return false; }
}
async function sendOrHandBack(url, referrer, extra = {}) {
  const r = await sendTo(url, referrer, extra);
  if (!r.ok && r.offline) return handBack(url);
  return r.ok;
}

// ---- the browser's proxy (or a VPN extension's), passed with each download when switched on
async function browserProxy() {
  const c = await cfg();
  if (!c.passProxy || !chrome.proxy || !chrome.proxy.settings) return null;
  try {
    const { value } = await chrome.proxy.settings.get({});
    if (!value) return null;
    if (value.mode !== undefined) { // Chrome, Edge, Brave, Opera, Vivaldi
      if (value.mode !== 'fixed_servers' || !value.rules) return null; // direct, system, PAC: the app keeps its own setting
      const r = value.rules, out = { bypass: r.bypassList || [] };
      const put = (key, sv) => {
        if (!sv || !sv.host || sv.scheme === 'https' || sv.scheme === 'quic') return; // a proxy reached over TLS: not supported by the app
        if (/^socks/.test(sv.scheme || '')) { out.socks = { host: sv.host, port: sv.port || 1080 }; out.socksVersion = sv.scheme === 'socks4' ? 4 : 5; } else out[key] = { host: sv.host, port: sv.port || 80 };
      };
      if (r.singleProxy) { put('http', r.singleProxy); put('https', r.singleProxy); }
      put('http', r.proxyForHttp); put('https', r.proxyForHttps);
      return out.http || out.https || out.socks ? out : null;
    }
    if (value.proxyType === 'manual') { // Firefox and the browsers built on it
      const hp = s => { const m = /^\[?([^\]\s]+?)\]?:(\d+)$/.exec(String(s || '').replace(/^\w+:\/\//, '')); return m ? { host: m[1], port: +m[2] } : null; };
      const out = { http: hp(value.http), https: value.httpProxyAll ? hp(value.http) : hp(value.ssl), socks: hp(value.socks), socksVersion: value.socksVersion === 4 ? 4 : 5, bypass: String(value.passthrough || '').split(/[,\s]+/).filter(Boolean) };
      return out.http || out.https || out.socks ? out : null;
    }
  } catch { /* no permission */ }
  return null;
}
const proxyField = async () => { const p = await browserProxy(); return p ? { browserProxy: p } : {}; };

// ---- downloads that start from a submitted form (POST): the form is kept for a minute so the app can send it again
const pendingForms = new Map(); // requestId -> { url, body, at }
const forms = new Map();        // url -> { post: { body, type } } | { unsupported: true }
const prune = (m, ms) => { const now = Date.now(); for (const [k, v] of m) if (now - v.at > ms) m.delete(k); };
function formBody(rb, type) {
  if (rb.error) return null;
  if (rb.formData) {
    const pairs = Object.entries(rb.formData).flatMap(([k, vs]) => [].concat(vs).map(v => [k, String(v)]));
    if (/^multipart\/form-data/i.test(type || '')) {
      const b = '----ADMForm' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      const q = s => s.replace(/"/g, '%22').replace(/\r|\n/g, ' ');
      return { body: pairs.map(([k, v]) => '--' + b + '\r\nContent-Disposition: form-data; name="' + q(k) + '"\r\n\r\n' + v + '\r\n').join('') + '--' + b + '--\r\n', type: 'multipart/form-data; boundary=' + b };
    }
    return { body: new URLSearchParams(pairs).toString(), type: 'application/x-www-form-urlencoded' };
  }
  if (rb.raw && rb.raw.length && rb.raw.every(p => p.bytes) && /^(text\/plain|application\/x-www-form-urlencoded)/i.test(type || '')) {
    return { body: rb.raw.map(p => new TextDecoder().decode(p.bytes)).join(''), type: type.split(';')[0] };
  }
  return null; // files in the form, or binary data: left to the browser
}
if (chrome.webRequest && chrome.webRequest.onBeforeRequest) {
  const filter = { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame'] };
  try {
    chrome.webRequest.onBeforeRequest.addListener(d => {
      if (d.method !== 'POST' || !d.requestBody) return;
      prune(pendingForms, 30000);
      pendingForms.set(d.requestId, { url: d.url, rb: d.requestBody, at: Date.now() });
    }, filter, ['requestBody']);
    chrome.webRequest.onBeforeSendHeaders.addListener(d => {
      const p = pendingForms.get(d.requestId);
      if (!p) return;
      pendingForms.delete(d.requestId);
      const type = ((d.requestHeaders || []).find(h => h.name.toLowerCase() === 'content-type') || {}).value || (p.rb.formData ? 'application/x-www-form-urlencoded' : '');
      const post = formBody(p.rb, type);
      prune(forms, 120000);
      forms.set(p.url, post ? { post, at: Date.now() } : { unsupported: true, at: Date.now() });
      setTimeout(() => { const v = forms.get(p.url); if (v && Date.now() - v.at >= 119000) forms.delete(p.url); }, 120000); // never kept longer than two minutes
    }, filter, ['requestHeaders']);
  } catch { /* a browser without request bodies */ }
}
function badge(text, color) {
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeText({ text });
  setTimeout(() => chrome.action.setBadgeText({ text: '' }), 2500);
}

async function get(path) {
  const c = await cfg();
  if (!c.token) throw new Error('not connected');
  const r = await fetch(`http://127.0.0.1:${c.port}${path}`, { headers: { 'X-Token': c.token } });
  if (r.status === 401) { await chrome.storage.local.set({ token: '', pairState: 'offline' }); pairNow(); }
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
async function call(path, body) {
  const c = await cfg();
  const r = await fetch(`http://127.0.0.1:${c.port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Token': c.token }, body: JSON.stringify(body) });
  if (r.status === 401) { await chrome.storage.local.set({ token: '', pairState: 'offline' }); pairNow(); } // token changed: pair again
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

// 1) take over downloads. Advance Download Manager decides (File Types tab: extensions, MIME types, excluded sites and addresses);
//    if it is not running the browser keeps the download.
// Alt held while clicking a link: the browser downloads it itself (the content script says so before the download starts)
const bypassed = new Map(); // url -> time
const isBypassed = (...urls) => { const now = Date.now(); for (const [u, t] of bypassed) if (now - t > 20000) bypassed.delete(u); return urls.some(u => u && bypassed.has(u)); };
if (HAS_DOWNLOADS) chrome.downloads.onCreated.addListener(async item => {
  if (isBypassed(item.url, item.finalUrl)) { bypassed.delete(item.url); bypassed.delete(item.finalUrl); return; }
  if (handedBack.has(item.url) || handedBack.has(item.finalUrl)) { handedBack.delete(item.url); handedBack.delete(item.finalUrl); return; } // ours: the app wasn't running
  const c = await cfg();
  const url = item.finalUrl || item.url;
  if (!c.enabled || !/^(https?|ftp|sftp|magnet):/i.test(url)) return;
  // started from a submitted form: the app sends the same form again (when the answer came straight back, not after a redirect)
  const form = forms.get(item.url);
  const fromForm = form && (!item.finalUrl || item.finalUrl === item.url);
  if (fromForm && form.unsupported) return; // a form with files or binary data: the browser keeps it
  if (form) forms.delete(item.url);
  if (c.minSizeKB && item.fileSize > 0 && item.fileSize < c.minSizeKB * 1024) return;
  const ask = () => call('/api/capture-check', { url, mime: item.mime || '', size: item.fileSize || 0, extraTypes: c.types, browserDownload: true });
  let verdict;
  try { if (!c.token) throw new Error('not connected'); verdict = await ask(); } catch {
    if (!(await ensureApp())) { if (!c.token) pairNow(); return; } // the app cannot be started: the browser keeps this download
    try { verdict = await ask(); } catch { return; }
  }
  if (!verdict.capture) return;
  const ok = await send(url, item.referrer, { ...(item.incognito ? { private: true } : {}), ...(fromForm ? { post: form.post } : {}) }); // from a private window: the app does not keep it in its saved list
  if (ok) await dropBrowserCopy(item.id);
});
/** The app has the download: the browser's copy goes (cancelled; a small file the browser already finished is deleted from disk), and leaves the list. */
async function dropBrowserCopy(id) {
  try { await chrome.downloads.cancel(id); } catch { /* already finished */ }
  try {
    const [d] = await chrome.downloads.search({ id });
    if (d && d.state === 'complete' && d.exists !== false && chrome.downloads.removeFile) await chrome.downloads.removeFile(id);
  } catch { /* nothing on disk */ }
  try { await chrome.downloads.erase({ id }); } catch { /* gone */ }
}

// "Download all images": every picture on the page at the largest size it lists (srcset, <picture>, lazy-loading data-src,
// links to image files), sent like "Download all links" so the app shows the same selection dialog
async function collectImages(tab) {
  const c = await cfg();
  if (!c.token) { await pairNow(); return badge('ALLOW', '#c62828'); }
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => {
      const out = new Map();
      const abs = u => { try { const x = new URL(u, location.href); return /^https?:$/.test(x.protocol) ? x.href : ''; } catch { return ''; } };
      const largest = set => { // "a.jpg 320w, b.jpg 1280w" or "a.jpg 1x, b.jpg 2x" -> the biggest candidate
        let best = '', bw = -1;
        for (const part of String(set || '').split(/,\s+(?=\S)/)) {
          const [u, d] = part.trim().split(/\s+/);
          const w = d ? parseFloat(d) * (/x$/.test(d) ? 1000 : 1) : 1;
          if (u && w > bw) { bw = w; best = u; }
        }
        return best;
      };
      const add = (u, text) => { const a = abs(u); if (a && !/^data:/.test(u) && !out.has(a)) out.set(a, { url: a, text: (text || '').trim().slice(0, 200) }); };
      for (const img of document.images) {
        const pic = img.closest('picture');
        const sources = pic ? [...pic.querySelectorAll('source[srcset]')].map(s => largest(s.srcset)) : [];
        add(largest(img.getAttribute('srcset') || img.dataset.srcset) || sources[0] || img.dataset.src || img.dataset.original || img.dataset.lazySrc || img.currentSrc || img.src, img.alt || img.title);
      }
      for (const a of document.querySelectorAll('a[href]')) if (/\.(jpe?g|png|gif|webp|avif|bmp|tiff?|heic)(\?|#|$)/i.test(a.href)) add(a.href, a.textContent || a.title); // a link to the full picture beats its thumbnail
      return [...out.values()].filter(x => !/\.svg(\?|#|$)/i.test(x.url));
    },
  });
  try {
    const r = await call('/api/collect', { links: result, referer: tab.url, title: tab.title, kind: 'images' });
    chrome.tabs.create({ url: `http://127.0.0.1:${c.port}/#collect=${r.id}` }); return r.id;
  } catch { badge('OFF', '#c62828'); }
}

// "Download all links": collect every link on the page and let Advance Download Manager show its selection dialog
async function collectLinks(tab, { selection = false } = {}) {
  const c = await cfg();
  if (!c.token) { await pairNow(); return badge('ALLOW', '#c62828'); }
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [selection],
    func: onlySelection => {
      if (!onlySelection) return [...document.querySelectorAll('a[href]')].map(a => ({ url: a.href, text: (a.textContent || a.title || '').trim() }));
      // the links inside the selected part of the page, and addresses written in the selected text
      const sel = getSelection(), out = [];
      for (let i = 0; i < sel.rangeCount; i++) {
        const r = sel.getRangeAt(i), box = r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentNode;
        for (const a of [...box.querySelectorAll('a[href]'), ...(box.closest ? [box.closest('a[href]')] : [])]) if (a && r.intersectsNode(a)) out.push({ url: a.href, text: (a.textContent || '').trim() });
      }
      for (const m of String(sel).matchAll(/\b((?:https?|ftp):\/\/[^\s<>"']+|magnet:\?[^\s<>"']+)/gi)) out.push({ url: m[1], text: '' });
      return out;
    },
  });
  if (selection && !result.length) return badge('NONE', '#5f6b7a');
  try {
    const r = await call('/api/collect', { links: result, referer: tab.url, title: tab.title });
    chrome.tabs.create({ url: `http://127.0.0.1:${c.port}/#collect=${r.id}` }); return r.id;
  } catch { badge('OFF', '#c62828'); }
}

// "Download this video": hand the page of a video to the app. yt-dlp (inside the app) reads it and offers the qualities; the browser's cookies for the site
// are sent along so videos that need a login (private, age-restricted, Instagram ...) work.
async function cookiesFor(urls) {
  const seen = new Map();
  for (const u of urls.slice(0, 3)) {
    try { for (const k of await chrome.cookies.getAll({ url: u })) seen.set(k.domain + '|' + k.path + '|' + k.name, { name: k.name, value: k.value, domain: k.domain, path: k.path, secure: k.secure, httpOnly: k.httpOnly, expirationDate: k.expirationDate }); } catch { /* optional */ }
  }
  return [...seen.values()].slice(0, 400);
}
async function sendVideo({ urls, title, tabId, tabUrl }, retried = false) {
  let c = await cfg();
  if (!c.token) { const st = (await launchApp()) ? 'connected' : await pairNow(); if (st !== 'connected') { badge(st === 'waiting' ? 'ALLOW' : 'OFF', '#c62828'); return { ok: false, message: st === 'waiting' ? 'Press Allow in Advance Download Manager' : 'Advance Download Manager is not running' }; } c = await cfg(); }
  const list = [...new Set([...(urls || []), tabUrl].filter(u => /^https?:/i.test(u || '')))].slice(0, 4);
  if (!list.length) return { ok: false, message: 'No page address' };
  try {
    const r = await call('/api/video/open', {
      urls: list, title: title || '', referer: tabUrl || list[0], userAgent: navigator.userAgent, source: 'browser',
      cookies: await cookiesFor(list), media: [...((media.get(tabId) || new Map()).values())].slice(0, 12),
    });
    badge('OK', '#16874a');
    return { ok: true, id: r.id };
  } catch {
    if (!retried && await ensureApp()) return sendVideo({ urls, title, tabId, tabUrl }, true); // the app was closed: started, try again
    badge('OFF', '#c62828'); return { ok: false, message: 'Advance Download Manager is not running' };
  }
}

// 2) sniff media (video / audio / HLS) per tab, like a media panel on web players
chrome.webRequest.onHeadersReceived.addListener(d => {
  if (d.tabId < 0 || d.statusCode >= 400) return;
  const h = n => (d.responseHeaders.find(x => x.name.toLowerCase() === n) || {}).value || '';
  const type = h('content-type').toLowerCase(), len = +h('content-length') || 0;
  const path = (() => { try { return new URL(d.url).pathname.toLowerCase(); } catch { return ''; } })();
  const isHls = /mpegurl/.test(type) || path.endsWith('.m3u8');
  const big = len === 0 || len > 300 * 1024;
  const isMedia = isHls || ((type.startsWith('video/') || type.startsWith('audio/')) && big) || (/\.(mp4|webm|mkv|mp3|m4a|flv)$/.test(path) && len > 300 * 1024);
  if (!isMedia) return;
  if (!media.has(d.tabId)) media.set(d.tabId, new Map());
  const m = media.get(d.tabId);
  if (!m.has(d.url)) m.set(d.url, { url: d.url, type: isHls ? 'HLS stream' : type, size: len, at: Date.now() });
  chrome.action.setBadgeBackgroundColor({ tabId: d.tabId, color: '#1769e0' });
  chrome.action.setBadgeText({ tabId: d.tabId, text: String(m.size) });
}, { urls: ['<all_urls>'] }, ['responseHeaders']);
chrome.tabs.onRemoved.addListener(id => media.delete(id));
chrome.tabs.onUpdated.addListener((id, info) => {
  if (info.status === 'loading' && info.url) { media.delete(id); chrome.action.setBadgeText({ tabId: id, text: '' }); }
});

// 3) context menu + popup messaging
// links to video pages (YouTube, TikTok, Facebook, Instagram, ...) are sent as videos: the app then offers the qualities
const VIDEO_PAGE = /^https?:\/\/([\w-]+\.)*(youtube\.com\/(watch\?|shorts\/|live\/)|youtu\.be\/|tiktok\.com\/(@[\w.-]+\/video\/|v\/)|facebook\.com\/(watch|reel|[^/]+\/videos)|fb\.watch\/|instagram\.com\/(reels?|p|tv)\/|(twitter|x)\.com\/\w+\/status\/|vimeo\.com\/\d+|dailymotion\.com\/video\/|reddit\.com\/r\/\w+\/comments\/|twitch\.tv\/(videos|clip))/i;
const looksLikeUrl = t => /^((https?|ftp|sftp):\/\/\S+|magnet:\?\S+)$/i.test(String(t || '').trim());
function buildMenus() {
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    chrome.contextMenus.create({ id: 'sg-sel', title: 'Download selected link with Advance Download Manager', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'sg-link', title: 'Download with Advance Download Manager', contexts: ['link', 'video', 'audio', 'image'] });
  chrome.contextMenus.create({ id: 'sg-all', title: 'Download all links with Advance Download Manager', contexts: ['page'] });
    chrome.contextMenus.create({ id: 'sg-sel-all', title: 'Download all links in the selection with Advance Download Manager', contexts: ['selection'] });
  chrome.contextMenus.create({ id: 'sg-img', title: 'Download all images with Advance Download Manager', contexts: ['page', 'image'] });
    chrome.contextMenus.create({ id: 'sg-video', title: 'Download video from this page with Advance Download Manager', contexts: ['page', 'video'] });
  });
}
chrome.runtime.onInstalled.addListener(() => { pairNow(); buildMenus(); });
chrome.runtime.onStartup.addListener(buildMenus);
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'sg-all') return collectLinks(tab);
  if (info.menuItemId === 'sg-sel-all') return collectLinks(tab, { selection: true });
  if (info.menuItemId === 'sg-img') return collectImages(tab);
  if (info.menuItemId === 'sg-video') return sendVideo({ urls: [info.frameUrl, info.pageUrl], title: tab && tab.title, tabId: tab && tab.id, tabUrl: tab && tab.url });
  if (info.menuItemId === 'sg-sel') { const t = String(info.selectionText || '').trim(); if (looksLikeUrl(t)) return VIDEO_PAGE.test(t) ? sendVideo({ urls: [t], title: tab && tab.title, tabId: tab && tab.id, tabUrl: tab && tab.url }) : sendOrHandBack(t, info.pageUrl || (tab && tab.url)); return; }
  const url = info.linkUrl || info.srcUrl;
  if (!url) return;
  if (info.linkUrl && VIDEO_PAGE.test(info.linkUrl)) return sendVideo({ urls: [info.linkUrl, info.pageUrl], title: tab && tab.title, tabId: tab && tab.id, tabUrl: tab && tab.url });
  sendOrHandBack(url, info.pageUrl || (tab && tab.url), tab && tab.incognito ? { private: true } : {});
});
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.type === 'media') { reply([...(media.get(msg.tabId) || new Map()).values()]); return; }
  if (msg.type === 'collect') { collectLinks(msg.tab).then(() => reply(true)); return true; }
  if (msg.type === 'collect-images') { collectImages(msg.tab).then(() => reply(true)); return true; }
  if (msg.type === 'video') { sendVideo({ urls: msg.urls, title: msg.title, tabId: sender.tab && sender.tab.id, tabUrl: sender.tab && sender.tab.url }).then(reply); return true; }
  if (msg.type === 'videoPage') { sendVideo({ urls: [msg.tab.url], title: msg.tab.title, tabId: msg.tab.id, tabUrl: msg.tab.url }).then(reply); return true; }
  if (msg.type === 'pair') { pairNow().then(reply); return true; }
  if (msg.type === 'send') { sendOrHandBack(msg.url, msg.referrer).then(reply); return true; }
  if (msg.type === 'selftest') { selfTest({ download: msg.download !== false }).then(reply); return true; }
  if (msg.type === 'bypass') { bypassed.set(msg.url, Date.now()); reply(true); return; }
  if (msg.type === 'magnet') { cfg().then(c => (c.magnetLinks === false ? { ok: false, disabled: true } : sendTo(msg.url, msg.referrer || (sender.tab && sender.tab.url)))).then(r => reply({ ok: !!r.ok, disabled: !!r.disabled })); return true; }
  if (msg.type === 'add') { addFromPopup(msg.url, msg.referrer).then(reply); return true; }
  if (msg.type === 'summary') { get('/api/extension/summary?host=' + encodeURIComponent(msg.host || '')).then(r => reply({ ok: true, ...r }), () => reply({ ok: false })); return true; }
  if (msg.type === 'site') { call('/api/extension/site', { host: msg.host, takeover: msg.takeover }).then(r => reply({ ok: true, ...r }), () => reply({ ok: false })); return true; }
  if (msg.type === 'control') { call('/api/downloads/' + encodeURIComponent(msg.id) + '/' + (msg.action === 'start' ? 'start' : msg.action === 'open' ? 'open' : 'stop'), msg.action === 'open' ? { what: 'file' } : {}).then(() => reply(true), () => reply(false)); return true; }
  if (msg.type === 'sites') { (msg.set ? fetchPut('/api/extension/sites', { sites: msg.set }) : get('/api/extension/summary')).then(r => reply({ ok: true, sites: r.noTakeoverSites }), () => reply({ ok: false })); return true; }
  if (msg.type === 'openApp') { openApp().then(reply); return true; }
});

// 4) "Test browser integration": each part checked, and a real test download from the app's test page
async function selfTest({ download = true } = {}) {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok, detail });
  const name = await browserName();
  let c = await cfg();
  const nat = await pairNative();
  add('Connects without a prompt (native messaging)', nat === 'connected' ? true : null, nat === 'connected' ? 'The app\'s helper is registered for ' + name : 'Not set up for this browser: the extension connects through the local port instead');
  const st = c.token ? 'connected' : await pairNow();
  c = await cfg();
  let verdict = null;
  try { verdict = await call('/api/capture-check', { url: 'https://example.com/file.zip', mime: 'application/zip', browserDownload: true, extraTypes: c.types }); } catch { /* below */ }
  add('Advance Download Manager is running and connected', !!verdict, verdict ? 'Port ' + c.port : st === 'waiting' ? 'Press Allow in the app' : st === 'denied' ? 'The connection was refused in the app' : 'The app is not running, or not on ports 6800-6819');
  if (!HAS_DOWNLOADS) add('Takes over downloads', false, name + ' does not let extensions take over downloads: use the right-click menu or the toolbar button');
  else add('Takes over downloads', c.enabled ? (verdict ? verdict.capture === true : null) : false, !c.enabled ? 'Switched off in the toolbar popup' : verdict ? (verdict.capture ? 'A .zip download goes to the app' : 'The app would not take a .zip (' + verdict.reason + ')') : '');
  add('Gives downloads back to the browser when the app is closed', c.fallback && HAS_DOWNLOADS ? true : null, c.fallback ? (HAS_DOWNLOADS ? 'On' : 'Not possible in ' + name) : 'Off in the extension options');
  add('Downloads from submitted forms', !!(chrome.webRequest && chrome.webRequest.onBeforeRequest) ? true : null, chrome.webRequest ? 'The form is sent again by the app' : 'Not possible in ' + name);
  let cookies = true; try { await chrome.cookies.getAll({ url: 'https://example.com/' }); } catch { cookies = false; }
  add('Sends the site\'s cookies with downloads', cookies, cookies ? '' : 'No cookie access');
  if (c.passProxy) { const p = await browserProxy(); add('Passes the browser\'s proxy / VPN', true, p ? [p.http && 'HTTP ' + p.http.host + ':' + p.http.port, p.socks && 'SOCKS' + p.socksVersion + ' ' + p.socks.host + ':' + p.socks.port].filter(Boolean).join(', ') : 'The browser connects directly (or through a PAC script): the app uses its own setting'); }
  else add('Passes the browser\'s proxy / VPN', null, 'Off (extension options)');
  if (download && verdict && HAS_DOWNLOADS && c.enabled) { // the real thing: the app's test page starts a download, which should reach the app
    let ok = false, detail = '';
    try {
      const t = await call('/api/integration-test', { open: false });
      const tab = await chrome.tabs.create({ url: t.page, active: false });
      for (let i = 0; i < 40 && !ok; i++) {
        await new Promise(r => setTimeout(r, 250));
        const r = await fetch('http://127.0.0.1:' + c.port + '/api/integration-test/' + t.id, { headers: { 'X-Token': c.token } }).then(x => x.json());
        if (r.taken) { ok = true; detail = 'A test download was taken over by the app'; } else if (r.served && i > 12) { detail = 'The browser downloaded the test file itself'; break; }
      }
      try { await chrome.tabs.remove(tab.id); } catch { /* closed */ }
      if (!ok && !detail) detail = 'No download reached the app';
    } catch (e) { detail = 'Could not run: ' + e.message; }
    add('A real test download', ok, detail);
  }
  let version = ''; try { version = chrome.runtime.getManifest().version; } catch { /* none */ }
  if (verdict) await call('/api/extension/report', { browser: name, version, checks }).catch(() => {});
  return { browser: name, version, checks };
}

// 5) popup: a link typed or pasted, opening the app, keyboard shortcuts
/** A link from the popup's box: video pages are read as videos, everything else downloaded. */
async function addFromPopup(url, referrer) {
  url = String(url || '').trim();
  if (!looksLikeUrl(url)) return { ok: false, message: 'Not a link (http://, https://, ftp://, sftp:// or magnet:)' };
  if (VIDEO_PAGE.test(url)) { const r = await sendVideo({ urls: [url], title: '', tabUrl: url }); return { ok: r.ok, message: r.message || '' }; }
  const ok = await sendOrHandBack(url, referrer || '');
  return { ok, message: ok ? '' : 'Advance Download Manager is not running' };
}
async function fetchPut(path, body) {
  const c = await cfg();
  const r = await fetch(`http://127.0.0.1:${c.port}${path}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Token': c.token }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
/** Opens the app's window (its page, in a tab when there is no window of its own). */
async function openApp() {
  let c = await cfg();
  if (!c.token && (await pairNow()) !== 'connected') return { ok: false, message: 'Advance Download Manager is not running' };
  c = await cfg();
  const url = `http://127.0.0.1:${c.port}/`;
  const [open] = await chrome.tabs.query({ url: url + '*' }).catch(() => []);
  if (open) { await chrome.tabs.update(open.id, { active: true }); if (open.windowId != null && chrome.windows) chrome.windows.update(open.windowId, { focused: true }).catch(() => {}); }
  else await chrome.tabs.create({ url });
  return { ok: true };
}
if (chrome.commands && chrome.commands.onCommand) chrome.commands.onCommand.addListener(async (command, tab) => {
  if (!tab) [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (command === 'open-app') return openApp();
  if (!tab || !/^https?:/i.test(tab.url || '')) return;
  if (command === 'download-video') return sendVideo({ urls: [tab.url], title: tab.title, tabId: tab.id, tabUrl: tab.url });
  if (command === 'download-all-links') return collectLinks(tab);
});
