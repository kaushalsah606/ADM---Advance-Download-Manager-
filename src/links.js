'use strict';
// Addresses that stand for another one:
//   thunder://, flashget://, qqdl://   a normal address in base64 (Thunder adds AA...ZZ, FlashGet [FLASHGET]...[FLASHGET])
//   Google Drive / Docs                 the file's page -> the address that downloads it; Docs, Sheets, Slides -> Office export
const U = require('./util');

const b64 = s => {
  try { return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } catch { return ''; }
};
const usable = u => /^(https?|ftps?|ftpes|sftp|magnet):/i.test(u || '') && !/\s/.test(u);

/** thunder:// flashget:// qqdl:// -> the address inside; anything else unchanged. */
function unwrap(url) {
  const s = String(url || '').trim();
  let m = /^thunder:\/\/([A-Za-z0-9+/=_-]+)\/?$/i.exec(s);
  if (m) { const t = b64(m[1]); const x = /^AA([\s\S]*)ZZ$/.exec(t); const r = (x ? x[1] : t).trim(); return usable(r) ? r : s; }
  m = /^flashget:\/\/([A-Za-z0-9+/=_-]+)(?:&.*)?$/i.exec(s);
  if (m) { const t = b64(m[1]); const x = /^\[FLASHGET\]([\s\S]*)\[FLASHGET\]$/i.exec(t); const r = (x ? x[1] : t).trim(); return usable(r) ? r : s; }
  m = /^qqdl:\/\/([A-Za-z0-9+/=_-]+)\/?$/i.exec(s);
  if (m) { const r = b64(m[1]).trim(); return usable(r) ? r : s; }
  return s;
}
const isWrapped = url => /^(thunder|flashget|qqdl):\/\//i.test(String(url || '').trim());

const ID = '([-\\w]{10,})';
/**
 * A Google Drive or Docs address -> { url, kind } where url downloads the file, or null for other addresses.
 * Drive folders cannot be downloaded this way: throws a clear (fatal) error.
 */
function google(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.toLowerCase(), p = u.pathname;
  const direct = id => ({ url: `https://drive.usercontent.google.com/download?id=${id}&export=download`, kind: 'drive' });
  if (host === 'drive.google.com' || host === 'docs.google.com' || host === 'drive.usercontent.google.com') {
    let m;
    if (/^\/drive\/(u\/\d+\/)?folders\//.test(p) || /^\/(open|drive)/.test(p) && /folders/.test(u.search)) throw U.fatal('Google Drive folders cannot be downloaded as a whole yet: open the folder and download its files');
    if ((m = new RegExp('^/file/d/' + ID).exec(p))) return direct(m[1]);
    if (/^\/(open|uc)$/.test(p) && /^[-\w]{10,}$/.test(u.searchParams.get('id') || '')) return host === 'drive.usercontent.google.com' ? null : direct(u.searchParams.get('id'));
    if (host === 'docs.google.com') {
      if ((m = new RegExp('^/document/(?:u/\\d+/)?d/' + ID).exec(p))) return { url: `https://docs.google.com/document/d/${m[1]}/export?format=docx`, kind: 'docs' };
      if ((m = new RegExp('^/spreadsheets/(?:u/\\d+/)?d/' + ID).exec(p))) return { url: `https://docs.google.com/spreadsheets/d/${m[1]}/export?format=xlsx`, kind: 'docs' };
      if ((m = new RegExp('^/presentation/(?:u/\\d+/)?d/' + ID).exec(p))) return { url: `https://docs.google.com/presentation/d/${m[1]}/export/pptx`, kind: 'docs' };
      if ((m = new RegExp('^/drawings/(?:u/\\d+/)?d/' + ID).exec(p))) return { url: `https://docs.google.com/drawings/d/${m[1]}/export/png`, kind: 'docs' };
    }
  }
  return null;
}

/** The address a download really requests: unwrapped, and a Google page turned into its download address. */
function direct(url) {
  const plain = unwrap(url);
  const g = google(plain);
  return g ? g.url : plain;
}

module.exports = { unwrap, isWrapped, google, direct };
