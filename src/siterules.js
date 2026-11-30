'use strict';
// Site rules (Options > Connection > Site rules): for every download from a site, a User-Agent, extra request
// headers, a number of connections and a proxy of its own (none, or one just for that site).
//
// A rule: { pattern, userAgent, headers, connections, proxy, proxyUser, proxyPass, browserTls }
//   pattern      example.com, *.example.com (its subdomains), files*.example.net; with a scheme in front
//                (https://example.com) only for that scheme
//   headers      "Name: value" lines; a header the download already has is replaced
//   proxy        '' = as in Options, 'none' = straight to the site, or host:port, http://host:port, socks5://host:port
//   browserTls   connect the way a browser does (a TLS hello with a browser's cipher suites and curves)
// Each setting comes from the first rule that names the site and sets it, so a narrower rule goes above a wider one.
const U = require('./util');

function matches(rule, u) {
  let pat = String(rule.pattern || '').trim().toLowerCase();
  if (!pat) return false;
  const sm = /^([a-z][a-z0-9+.-]*):\/\//.exec(pat);
  if (sm) {
    if (sm[1] !== u.protocol.replace(':', '').toLowerCase()) return false;
    pat = pat.slice(sm[0].length);
  }
  pat = pat.replace(/\/.*$/, '');
  return U.globMatch(pat, u.hostname.toLowerCase());
}

/** "Name: value" lines -> { name: value } (names as typed). Bad lines are skipped. */
function parseHeaders(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (m && m[2]) out[m[1]] = m[2];
  }
  return out;
}

/** A rule's proxy text -> a proxy configuration as Options keeps one, or null for "as in Options". */
function proxyConfig(text, user = '', pass = '') {
  const t = String(text || '').trim();
  if (!t) return null;
  if (/^(none|direct|no proxy)$/i.test(t)) return { mode: 'none', bypass: [] };
  const m = /^(?:(https?|socks[45]h?):\/\/)?([^:/\s]+):(\d{1,5})\/?$/i.exec(t);
  if (!m) return null;
  const scheme = (m[1] || 'http').toLowerCase(), one = { host: m[2], port: +m[3], user, pass };
  const empty = { host: '', port: 0, user: '', pass: '' };
  if (scheme.startsWith('socks')) return { mode: 'manual', http: empty, https: empty, ftp: empty, socks: { ...one, version: scheme[5] === '4' ? 4 : 5 }, bypass: [] };
  return { mode: 'manual', http: one, https: one, ftp: empty, socks: { ...empty, version: 5 }, bypass: [] };
}

/** What the rules say for a download's address: { userAgent, headers, connections, proxy } (only the parts set). */
function forUrl(rules, url) {
  const out = {};
  let u;
  try { u = new URL(url); } catch { return out; }
  for (const r of rules || []) {
    if (!r || !matches(r, u)) continue;
    if (out.userAgent === undefined && r.userAgent && String(r.userAgent).trim()) out.userAgent = String(r.userAgent).trim();
    if (out.headers === undefined && r.headers && Object.keys(parseHeaders(r.headers)).length) out.headers = parseHeaders(r.headers);
    if (out.connections === undefined && +r.connections > 0) out.connections = Math.min(128, +r.connections | 0);
    if (out.proxy === undefined && proxyConfig(r.proxy)) out.proxy = proxyConfig(r.proxy, r.proxyUser || '', r.proxyPass || '');
    if (out.browserTls === undefined && r.browserTls) out.browserTls = true;
  }
  return out;
}

/** Check a rule list from the settings; drops what cannot work. */
function clean(rules) {
  return (Array.isArray(rules) ? rules : []).filter(r => r && String(r.pattern || '').trim()).slice(0, 500).map(r => ({
    pattern: String(r.pattern).trim(), userAgent: String(r.userAgent || '').trim(), headers: String(r.headers || ''),
    connections: Math.max(0, Math.min(128, +r.connections | 0)), proxy: String(r.proxy || '').trim(),
    proxyUser: String(r.proxyUser || ''), proxyPass: String(r.proxyPass || ''), browserTls: r.browserTls === true,
  }));
}

module.exports = { forUrl, parseHeaders, proxyConfig, clean, matches };
