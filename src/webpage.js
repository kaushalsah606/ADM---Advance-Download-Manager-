'use strict';
// When a server answers a download with a web page, the page often says where the file is:
//   - Google Drive's "can't scan this file for viruses" page: a form whose fields make the download address
//   - <meta http-equiv="refresh" content="5; url=...">: "your download will start in a moment"
//   - a "click here if the download does not start" link
// and a Cloudflare bot check ("Just a moment...") is recognised so it can be explained instead of a bare 403.

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", '#x27': "'", '#47': '/', '#x2F': '/' };
const unescapeHtml = s => String(s || '').replace(/&(#?[a-z0-9]+);/gi, (m, e) => ENT[e] || ENT[e.toLowerCase()] || (/^#\d+$/.test(e) ? String.fromCharCode(+e.slice(1)) : /^#x[0-9a-f]+$/i.test(e) ? String.fromCharCode(parseInt(e.slice(2), 16)) : m));

/** The attributes of one tag's text (`<meta a="1" b=2 c>`) -> { a: '1', b: '2', c: '' } (names in lower case). */
function attrs(tag) {
  const out = {};
  const re = /([^\s=<>"'/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  const body = tag.replace(/^<\s*[a-z0-9]+/i, '').replace(/\/?>$/, '');
  while ((m = re.exec(body))) out[m[1].toLowerCase()] = unescapeHtml(m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}
const abs = (href, base) => { try { const u = new URL(href, base); return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; } };
const PAGE_EXT = /\.(s?html?|xhtml|php\d?|aspx?|jsp|cgi|cfm)$/i;
const looksLikeFile = url => { try { const p = new URL(url).pathname; return /\.[a-z0-9]{1,8}$/i.test(p) && !PAGE_EXT.test(p); } catch { return false; } };
const START_TEXT = /(download|file)\s+(will\s+)?(start|begin)s?|starts?\s+(in\s+a\s+(moment|few\s+seconds)|shortly|automatically)|click\s+here|direct\s+(download\s+)?link|download\s+(anyway|now|manually)|(does\s+not|doesn'?t|did\s+not|didn'?t)\s+start|problems?\s+(with|downloading)/i;

/** Where the file is according to a web page that was sent instead of it -> { url, why } or null. */
function next(html, baseUrl) {
  const page = String(html || '').slice(0, 512 * 1024);
  // 1. Google Drive's virus-scan warning: <form id="download-form" action="https://drive.usercontent.google.com/download"> + hidden fields
  const form = /<form\b[^>]*\bid\s*=\s*["']?download-form["']?[^>]*>([\s\S]*?)<\/form>/i.exec(page);
  if (form) {
    const fa = attrs(/<form\b[^>]*>/i.exec(form[0])[0]);
    const action = abs(fa.action || '', baseUrl);
    if (action) {
      const u = new URL(action);
      for (const m of form[1].matchAll(/<input\b[^>]*>/gi)) { const a = attrs(m[0]); if (a.name && (a.type || 'hidden').toLowerCase() === 'hidden') u.searchParams.set(a.name, a.value || ''); }
      return { url: u.href, why: 'confirmed the download (Google Drive could not scan the file for viruses)' };
    }
  }
  // 2. <meta http-equiv="refresh" content="N; url=...">
  for (const m of page.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    if ((a['http-equiv'] || '').toLowerCase() !== 'refresh') continue;
    const t = /^\s*\d*(?:\.\d+)?\s*[;,]?\s*url\s*=\s*['"]?([^'"]+)['"]?\s*$/i.exec(a.content || '');
    const url = t && abs(t[1].trim(), baseUrl);
    if (url && url !== baseUrl) return { url, why: 'followed the page\'s automatic redirect' };
  }
  // 3. "your download will start shortly ... click here": a link to a file, on a page that says so
  if (START_TEXT.test(page.replace(/<[^>]+>/g, ' '))) {
    for (const m of page.matchAll(/<a\b[^>]*>([\s\S]{0,300}?)<\/a>/gi)) {
      const a = attrs(/<a\b[^>]*>/i.exec(m[0])[0]);
      const url = a.href && abs(a.href, baseUrl);
      if (!url || url === baseUrl) continue;
      if ('download' in a || looksLikeFile(url) || (START_TEXT.test(m[1].replace(/<[^>]+>/g, ' ')) && !PAGE_EXT.test(new URL(url).pathname))) return { url, why: 'followed the page\'s download link' };
    }
  }
  return null;
}

/** A Cloudflare bot check ("Just a moment...", "Attention Required!") answered instead of the file. */
function cloudflare(statusCode, headers, body = '') {
  const h = headers || {};
  if (String(h['cf-mitigated'] || '').toLowerCase() === 'challenge') return true;
  const cf = /cloudflare/i.test(h.server || '') || !!h['cf-ray'];
  return cf && [403, 429, 503].includes(statusCode) && /cf[-_]chl|challenge-platform|Just a moment|Attention Required|cf-browser-verification|turnstile/i.test(String(body).slice(0, 200000));
}
const CLOUDFLARE_MESSAGE = 'The site is protected by a Cloudflare bot check ("Just a moment…"), which only a real browser can pass. Start the download from your browser (the extension hands it over with the browser\'s login and cookies), or open the page in your browser once and try again.';

module.exports = { next, cloudflare, attrs, unescapeHtml, looksLikeFile, CLOUDFLARE_MESSAGE };
