'use strict';
const http = require('http');
const https = require('https');
const tls = require('tls');
const { pickProxy, socksAgentFor } = require('./proxy');
const httpauth = require('./httpauth');

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal && signal.aborted) return reject(abortError());
  const t = setTimeout(() => { if (signal) signal.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(t); reject(abortError()); };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
});

function abortError() { const e = new Error('Aborted'); e.name = 'AbortError'; e.aborted = true; return e; }

// "*.example.com" style wildcard (exception / proxy-bypass lists)
function globMatch(pattern, str) {
  const re = new RegExp('^' + String(pattern).trim().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
  return re.test(str);
}

function parseDisposition(h) {
  if (!h) return null;
  let m = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(h);
  if (m) { try { return decodeURIComponent(m[2].trim().replace(/^"|"$/g, '')); } catch { /* fall through */ } }
  m = /filename\s*=\s*"([^"]+)"/i.exec(h) || /filename\s*=\s*([^;]+)/i.exec(h);
  return m ? m[1].trim() : null;
}

function sanitizeName(n) {
  n = String(n || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').trim().replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = '_' + n;
  if (n.length > 200) { // shorten the name, never the extension (it decides the category and how Windows opens the file)
    const m = /\.[^.\s]{1,16}$/.exec(n);
    n = m ? n.slice(0, 200 - m[0].length) + m[0] : n.slice(0, 200);
  }
  return n || 'download';
}

// extension for a name without one (Content-Type of the answer)
const MIME_EXT = {
  'application/octet-stream': '', 'binary/octet-stream': '',
  // archives
  'application/zip': '.zip', 'application/x-zip-compressed': '.zip', 'application/x-rar-compressed': '.rar', 'application/vnd.rar': '.rar',
  'application/x-7z-compressed': '.7z', 'application/gzip': '.gz', 'application/x-gzip': '.gz', 'application/x-tar': '.tar',
  'application/x-bzip2': '.bz2', 'application/x-xz': '.xz', 'application/zstd': '.zst', 'application/x-iso9660-image': '.iso',
  'application/vnd.ms-cab-compressed': '.cab', 'application/java-archive': '.jar',
  // programs
  'application/x-msdownload': '.exe', 'application/x-dosexec': '.exe', 'application/vnd.microsoft.portable-executable': '.exe',
  'application/x-msi': '.msi', 'application/x-ms-installer': '.msi', 'application/vnd.android.package-archive': '.apk',
  'application/x-apple-diskimage': '.dmg', 'application/vnd.debian.binary-package': '.deb', 'application/x-debian-package': '.deb',
  'application/x-rpm': '.rpm', 'application/x-redhat-package-manager': '.rpm', 'application/x-bittorrent': '.torrent',
  // documents
  'application/pdf': '.pdf', 'text/plain': '.txt', 'text/csv': '.csv', 'text/markdown': '.md', 'text/rtf': '.rtf', 'application/rtf': '.rtf',
  'application/json': '.json', 'application/xml': '.xml', 'text/xml': '.xml', 'text/html': '.html', 'application/epub+zip': '.epub',
  'application/msword': '.doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.oasis.opendocument.text': '.odt', 'application/vnd.oasis.opendocument.spreadsheet': '.ods',
  'application/vnd.oasis.opendocument.presentation': '.odp', 'application/postscript': '.ps',
  // images
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp', 'image/avif': '.avif', 'image/bmp': '.bmp',
  'image/tiff': '.tiff', 'image/svg+xml': '.svg', 'image/x-icon': '.ico', 'image/vnd.microsoft.icon': '.ico', 'image/heic': '.heic',
  'image/heif': '.heif', 'image/vnd.adobe.photoshop': '.psd',
  // audio
  'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.aac', 'audio/wav': '.wav',
  'audio/x-wav': '.wav', 'audio/flac': '.flac', 'audio/x-flac': '.flac', 'audio/ogg': '.ogg', 'audio/opus': '.opus', 'audio/webm': '.weba',
  'audio/x-ms-wma': '.wma', 'audio/midi': '.mid',
  // video
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/x-matroska': '.mkv', 'video/quicktime': '.mov', 'video/x-msvideo': '.avi',
  'video/x-ms-wmv': '.wmv', 'video/x-flv': '.flv', 'video/mpeg': '.mpg', 'video/3gpp': '.3gp', 'video/mp2t': '.ts', 'video/ogg': '.ogv',
};

function nameFromUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    return last || u.hostname;
  } catch { return 'download'; }
}

function basicAuth(user, pass) {
  return 'Basic ' + Buffer.from(`${user}:${pass || ''}`).toString('base64');
}

// "Connect the way a browser does": the TLS hello offers Chrome's cipher suites, curves and signature algorithms in Chrome's
// order. Some sites refuse clients whose hello looks like a script's. (Node cannot copy every detail of Chrome's hello, such as
// its extension order, so this is browser-like, not identical.)
const BROWSER_TLS = {
  ciphers: ['TLS_AES_128_GCM_SHA256', 'TLS_AES_256_GCM_SHA384', 'TLS_CHACHA20_POLY1305_SHA256',
    'ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES128-GCM-SHA256', 'ECDHE-ECDSA-AES256-GCM-SHA384', 'ECDHE-RSA-AES256-GCM-SHA384',
    'ECDHE-ECDSA-CHACHA20-POLY1305', 'ECDHE-RSA-CHACHA20-POLY1305', 'ECDHE-RSA-AES128-SHA', 'ECDHE-RSA-AES256-SHA',
    'AES128-GCM-SHA256', 'AES256-GCM-SHA384', 'AES128-SHA', 'AES256-SHA'].join(':'),
  ecdhCurve: 'X25519:P-256:P-384',
  sigalgs: 'ecdsa_secp256r1_sha256:rsa_pss_rsae_sha256:rsa_pkcs1_sha256:ecdsa_secp384r1_sha384:rsa_pss_rsae_sha384:rsa_pkcs1_sha384:rsa_pss_rsae_sha512:rsa_pkcs1_sha512',
  minVersion: 'TLSv1.2', honorCipherOrder: false, ALPNProtocols: ['http/1.1'],
};
/** A browser's version of the request headers (with a Chrome User-Agent). */
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';

// HTTPS through an HTTP proxy using CONNECT
class TunnelAgent extends https.Agent {
  constructor(proxy, tlsOpts = {}) { super({ keepAlive: true }); this.proxy = proxy; this.tlsOpts = tlsOpts; }
  createConnection(options, cb) {
    const headers = {};
    if (this.proxy.user) headers['Proxy-Authorization'] = basicAuth(this.proxy.user, this.proxy.pass);
    const req = http.request({ host: this.proxy.host, port: this.proxy.port, method: 'CONNECT', path: `${options.host}:${options.port}`, headers });
    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return cb(new Error('Proxy CONNECT failed: ' + res.statusCode)); }
      cb(null, tls.connect({ ...this.tlsOpts, socket, servername: options.servername || options.host }));
    });
    req.once('error', cb);
    req.end();
  }
}
const tunnelAgents = new Map();
function tunnelFor(proxy, browser = false) {
  const k = `${proxy.host}:${proxy.port}:${proxy.user || ''}:${proxy.pass || ''}:${browser ? 'b' : ''}`;
  if (!tunnelAgents.has(k)) tunnelAgents.set(k, new TunnelAgent(proxy, browser ? BROWSER_TLS : {}));
  return tunnelAgents.get(k);
}
const plainAgent = new http.Agent({ keepAlive: true });
const secureAgent = new https.Agent({ keepAlive: true });
const browserAgent = new https.Agent({ keepAlive: true, ...BROWSER_TLS });
/** Closes the idle kept-alive connections (another network adapter was chosen: new ones leave from it). */
function dropIdleSockets() {
  for (const a of [plainAgent, secureAgent, browserAgent, ...tunnelAgents.values()]) for (const list of Object.values(a.freeSockets || {})) for (const s of list || []) s.destroy();
}

/**
 * Issue a request and follow redirects. Resolves with {res, url} once headers arrive;
 * the caller owns the response stream.
 */
function open(urlStr, opts = {}, redirects = 0) {
  if (opts.proxy && opts.proxy.mode === 'pac') { // PAC's dnsResolve() is synchronous: resolve the host first
    let host = null;
    try { host = new URL(urlStr).hostname; } catch { /* reported below */ }
    if (host && opts._prepared !== host) return require('./pac').prepare(host).then(() => open(urlStr, { ...opts, _prepared: host }, redirects));
  }
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch { return reject(fatal('Invalid URL')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(fatal('Unsupported protocol: ' + u.protocol));
    const secure = u.protocol === 'https:';
    const proxy = pickProxy(opts.proxy, secure ? 'https' : 'http', u.hostname, u.href);
    const o = { method: opts.method || 'GET', headers: { ...(opts.headers || {}) }, signal: opts.signal };
    const body = opts.body != null ? Buffer.from(opts.body) : null;
    if (body) { o.headers['Content-Type'] = opts.contentType || 'application/x-www-form-urlencoded'; o.headers['Content-Length'] = body.length; }
    // cookies learnt from earlier Set-Cookie headers (redirect chains, probe -> segment requests)
    if (opts.jar) { const c = opts.jar.header(u.hostname, o.headers.Cookie); if (c) o.headers.Cookie = c; }
    // credentials are only sent after the server asks (401), then cached for the following requests of this download
    const cached = opts.auth && opts.authCache && opts.authCache[u.host];
    if (cached && !o.headers.Authorization) {
      const r = httpauth.respond([{ scheme: cached.scheme, params: cached.params }], opts.auth, o.method, u.pathname + u.search, cached);
      if (r) { o.headers.Authorization = r.header; cached.state = r.state; }
    }
    if (proxy && proxy.type === 'socks') {
      o.hostname = u.hostname; o.port = u.port || (secure ? 443 : 80); o.path = u.pathname + u.search;
      o.agent = socksAgentFor(proxy, secure);
    } else if (proxy && !secure) {
      o.host = proxy.host; o.port = proxy.port; o.path = u.href; o.headers.Host = u.host;
      o.agent = plainAgent;
      if (proxy.user) o.headers['Proxy-Authorization'] = basicAuth(proxy.user, proxy.pass);
    } else {
      o.hostname = u.hostname; o.port = u.port || (secure ? 443 : 80); o.path = u.pathname + u.search;
      o.agent = proxy ? tunnelFor(proxy, secure && opts.browserTls) : secure ? (opts.browserTls ? browserAgent : secureAgent) : plainAgent;
      if (!proxy && opts.lookup) o.lookup = opts.lookup; // Options > Connection > DNS
    }
    const req = (secure ? https : http).request(o, res => {
      const sc = res.statusCode;
      if (opts.jar) opts.jar.store(u.hostname, res.headers['set-cookie']);
      if (sc === 401 && opts.auth && opts.auth.user && !opts._authTried) { // answer the challenge once (Digest preferred over Basic)
        const challenges = httpauth.parseChallenges(res.headers['www-authenticate']);
        const r = httpauth.respond(challenges, opts.auth, o.method, u.pathname + u.search);
        if (!r && !proxy && challenges.some(c => c.scheme === 'ntlm')) { // NTLM authenticates the connection: 3 messages on one socket
          res.resume();
          const base = { ...o }; delete base.agent;
          return resolve(require('./ntlm').authenticate({ lib: secure ? https : http, options: base, creds: opts.auth, timeout: opts.timeout || 30000 }).then(r2 => ({ res: r2, url: u.href })));
        }
        if (r) {
          res.resume();
          if (opts.authCache) opts.authCache[u.host] = { scheme: r.scheme, params: r.params, state: r.state };
          return resolve(open(urlStr, { ...opts, _authTried: true, headers: { ...(opts.headers || {}), Authorization: r.header } }, redirects));
        }
      }
      if ([301, 302, 303, 307, 308].includes(sc) && res.headers.location) {
        res.resume();
        if (redirects >= 10) return reject(fatal('Too many redirects'));
        const next = new URL(res.headers.location, u).href;
        const h = { ...(opts.headers || {}) };
        const sameHost = new URL(next).host === u.host;
        if (!sameHost) delete h.Authorization;
        const toGet = body && sc !== 307 && sc !== 308; // a form's answer redirects to the file: fetched with GET
        return resolve(open(next, { ...opts, headers: h, _authTried: sameHost ? opts._authTried : false, ...(toGet ? { method: 'GET', body: null } : {}) }, redirects + 1));
      }
      resolve({ res, url: u.href });
    });
    req.setTimeout(opts.timeout || 30000, () => req.destroy(new Error('Connection timed out')));
    req.on('error', e => {
      // a pooled keep-alive socket the server already closed: transparently retry once on a fresh connection
      if (req.reusedSocket && !opts._retried && ['ECONNRESET', 'EPIPE'].includes(e.code)) return resolve(open(urlStr, { ...opts, _retried: true }, redirects));
      reject(e);
    });
    req.end(body || undefined);
  });
}

function fatal(msg) { const e = new Error(msg); e.fatal = true; return e; }

module.exports = { sleep, abortError, globMatch, parseDisposition, sanitizeName, nameFromUrl, MIME_EXT, open, fatal, basicAuth, BROWSER_TLS, BROWSER_UA, dropIdleSockets };
