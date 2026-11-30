'use strict';
// Minimal FTP client: passive mode (EPSV/PASV), SIZE, MDTM, REST resume, RETR. Binary transfers only.
// FTPS: ftps:// = implicit TLS (port 990, TLS from the first byte), ftpes:// = explicit TLS (AUTH TLS on port 21).
// Both encrypt the data connections too (PROT P), reusing the control connection's TLS session, which most servers require.
const net = require('net');
const tls = require('tls');
const U = require('./util');
const { pickProxy, socksConnect } = require('./proxy');

// FTP can go through SOCKS (SOCKS applies to protocols that have no proxy of their own)
const socksFor = (cfg, host) => { const p = pickProxy(cfg, 'ftp', host); return p && p.type === 'socks' ? p : null; };

async function dial(host, port, timeout, signal, proxyCfg, lookup) {
  if (proxyCfg && proxyCfg.mode === 'pac') await require('./pac').prepare(host);
  const sp = socksFor(proxyCfg, host);
  if (sp) return socksConnect(sp, host, port, timeout);
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(U.abortError());
    const s = net.connect({ host, port, ...(lookup ? { lookup } : {}) }); // the chosen DNS (Options > Connection > DNS)
    s.setTimeout(timeout || 30000, () => s.destroy(new Error('FTP connection timed out')));
    const onAbort = () => s.destroy(U.abortError());
    signal && signal.addEventListener('abort', onAbort, { once: true });
    s.once('error', reject);
    s.once('connect', () => { s.removeListener('error', reject); resolve(s); });
  });
}

/** Wraps a connected socket in TLS (certificates are checked unless allowSelfSigned). */
function secure(sock, host, { session, allowSelfSigned } = {}) {
  const t = tls.connect({ socket: sock, servername: net.isIP(host) ? undefined : host, session, rejectUnauthorized: !allowSelfSigned, minVersion: 'TLSv1.2' });
  t.on('error', () => {}); // reported by whoever reads it
  return t;
}
const tlsError = e => /certificate|self.signed|unable to verify|CERT_|altnames/i.test(String(e && (e.code || '') + ' ' + (e.message || '')))
  ? Object.assign(new Error("FTPS: the server's certificate could not be verified (" + (e.code || e.message) + '). If you trust this server, allow self-signed FTPS certificates in Options → Connection.'), { fatal: true })
  : e;

class FtpConn {
  constructor(sock, proxyCfg, tlsOpts = null) {
    this.proxyCfg = proxyCfg;
    this.tlsOpts = tlsOpts; // { host, allowSelfSigned } when the data connections must be encrypted too
    this.buf = '';
    this.cur = null;
    this.replies = [];
    this.waiters = [];
    this.err = null;
    this._attach(sock);
  }

  _attach(sock) {
    this.sock = sock;
    sock.setEncoding('utf8');
    sock.on('data', this._onData = d => { this.buf += d; this._parse(); });
    sock.on('error', this._onErr = e => this._fail(tlsError(e)));
    sock.on('close', this._onClose = () => this._fail(new Error('FTP connection closed')));
    if (sock.encrypted) sock.on('session', s => { this.tlsSession = s; }); // TLS 1.3 sends it after the handshake
  }

  /** Explicit FTPS: AUTH TLS, then the control connection continues encrypted. */
  async upgrade(host, allowSelfSigned) {
    const r = await this.cmd('AUTH TLS');
    if (r.code !== 234) throw Object.assign(new Error(`FTPES: the server does not offer TLS (AUTH TLS: ${r.code} ${r.text})`), { fatal: true });
    const raw = this.sock;
    raw.removeListener('data', this._onData); raw.removeListener('error', this._onErr); raw.removeListener('close', this._onClose);
    const t = secure(raw, host, { allowSelfSigned });
    await new Promise((resolve, reject) => { t.once('secureConnect', resolve); t.once('error', e => reject(tlsError(e))); });
    this._attach(t);
    this.tlsSession = t.getSession();
    this.tlsOpts = { host, allowSelfSigned };
  }

  static async connect(host, port, timeout, signal, proxyCfg, { implicitTls = false, allowSelfSigned = false, lookup } = {}) {
    let sock = await dial(host, port, timeout, signal, proxyCfg, lookup);
    if (implicitTls) {
      sock = secure(sock, host, { allowSelfSigned });
      await new Promise((resolve, reject) => { sock.once('secureConnect', resolve); sock.once('error', e => reject(tlsError(e))); });
    }
    sock.setTimeout(timeout || 30000, () => sock.destroy(new Error('FTP connection timed out')));
    const onAbort = () => sock.destroy(U.abortError());
    signal && signal.addEventListener('abort', onAbort, { once: true });
    const c = new FtpConn(sock, proxyCfg, implicitTls ? { host, allowSelfSigned } : null);
    c.lookup = lookup;
    if (implicitTls) c.tlsSession = sock.getSession();
    return c;
  }

  _parse() {
    const lines = this.buf.split(/\r?\n/);
    this.buf = lines.pop();
    for (const line of lines) {
      if (!this.cur) {
        const m = /^(\d{3})([ -])(.*)$/.exec(line);
        if (!m) continue;
        this.cur = { code: +m[1], lines: [m[3]] };
        if (m[2] === ' ') this._done();
      } else {
        this.cur.lines.push(line);
        if (line.startsWith(this.cur.code + ' ')) this._done();
      }
    }
  }

  _done() {
    const r = { code: this.cur.code, text: this.cur.lines.join('\n') };
    this.cur = null;
    const w = this.waiters.shift();
    w ? w.resolve(r) : this.replies.push(r);
  }

  _fail(e) {
    this.err = this.err || e;
    for (const w of this.waiters.splice(0)) w.reject(this.err);
  }

  reply() {
    if (this.replies.length) return Promise.resolve(this.replies.shift());
    if (this.err) return Promise.reject(this.err);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  async cmd(line, ok) {
    this.sock.write(line + '\r\n');
    const r = await this.reply();
    if (ok && !ok.includes(r.code)) {
      const e = new Error(`FTP ${line.split(' ')[0]} failed: ${r.code} ${r.text}`);
      e.fatal = r.code >= 500 && r.code < 600;
      e.ftpCode = r.code;
      throw e;
    }
    return r;
  }

  async login(user, pass, { explicitTls = false, host = '', allowSelfSigned = false } = {}) {
    const hello = await this.reply();
    if (hello.code !== 220) throw Object.assign(new Error('FTP server refused connection: ' + hello.text), { fatal: hello.code >= 500 });
    if (explicitTls) await this.upgrade(host, allowSelfSigned); // before the password is sent
    let r = await this.cmd('USER ' + user);
    if (r.code === 331) r = await this.cmd('PASS ' + pass);
    if (r.code !== 230 && r.code !== 202) throw Object.assign(new Error(`FTP login failed (${r.code})`), { fatal: true });
    if (this.tlsOpts) { await this.cmd('PBSZ 0'); await this.cmd('PROT P', [200]); } // encrypted data connections
    await this.cmd('TYPE I', [200]);
  }

  /** Open a passive data connection. */
  async dataSocket(host, signal) {
    let port;
    const e = await this.cmd('EPSV');
    if (e.code === 229) port = +/\(\|\|\|(\d+)\|\)/.exec(e.text)[1];
    else {
      const p = await this.cmd('PASV', [227]);
      const m = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(p.text);
      if (!m) throw new Error('Bad PASV reply');
      port = +m[5] * 256 + +m[6];
    }
    const data = await dial(host, port, 30000, signal, this.proxyCfg, this.lookup);
    // the TLS handshake starts now; the server answers it once the command that uses the connection was sent
    return this.tlsOpts ? secure(data, this.tlsOpts.host, { session: this.tlsSession, allowSelfSigned: this.tlsOpts.allowSelfSigned }) : data;
  }

  close() { try { this.sock.write('QUIT\r\n'); } catch { /* ignore */ } this.sock.destroy(); }
}

function target(urlStr, creds) {
  const u = new URL(urlStr);
  const scheme = u.protocol.replace(':', '').toLowerCase();
  return {
    scheme, implicitTls: scheme === 'ftps', explicitTls: scheme === 'ftpes',
    host: u.hostname, port: +u.port || (scheme === 'ftps' ? 990 : 21),
    user: decodeURIComponent(u.username) || creds.user || 'anonymous',
    pass: decodeURIComponent(u.password) || creds.pass || 'anonymous@advance-download-manager',
    path: decodeURIComponent(u.pathname).replace(/^\//, ''),
  };
}

async function session(urlStr, creds, timeout, signal, proxyCfg) {
  const t = target(urlStr, creds);
  const allowSelfSigned = !!creds.allowSelfSigned;
  const c = await FtpConn.connect(t.host, t.port, timeout, signal, proxyCfg, { implicitTls: t.implicitTls, allowSelfSigned, lookup: creds.lookup });
  try { await c.login(t.user, t.pass, { explicitTls: t.explicitTls, host: t.host, allowSelfSigned }); } catch (e) { c.close(); throw e; }
  return { c, t };
}

async function probe(urlStr, creds, timeout, signal, proxyCfg) {
  const { c, t } = await session(urlStr, creds, timeout, signal, proxyCfg);
  try {
    const sz = await c.cmd('SIZE ' + t.path);
    if (sz.code !== 213) throw Object.assign(new Error(`FTP: file not available (${sz.code})`), { fatal: sz.code >= 500 });
    const size = +sz.text.trim();
    let lastModified = null;
    const md = await c.cmd('MDTM ' + t.path).catch(() => null);
    if (md && md.code === 213) lastModified = md.text.trim();
    const rest = await c.cmd('REST 0').catch(() => null);
    return { size, lastModified, resumable: !!(rest && rest.code === 350) && size > 0, name: t.path.split('/').pop() };
  } finally { c.close(); }
}

/** Async generator of data chunks starting at byte `start`. */
async function* chunks(urlStr, creds, start, timeout, signal, proxyCfg) {
  const { c, t } = await session(urlStr, creds, timeout, signal, proxyCfg);
  let data;
  try {
    data = await c.dataSocket(t.host, signal);
    if (start > 0) await c.cmd('REST ' + start, [350]);
    const r = await c.cmd('RETR ' + t.path);
    if (r.code !== 150 && r.code !== 125) throw Object.assign(new Error(`FTP RETR failed: ${r.code} ${r.text}`), { fatal: r.code >= 500 });
    yield* data;
  } finally {
    if (data) data.destroy();
    c.close();
  }
}

/** One line of an FTP listing (MLSD facts, or LIST in the Unix or DOS layout) -> { name, dir, size } or null. */
function parseListLine(line, mlsd) {
  const l = line.replace(/\r$/, '');
  if (!l.trim()) return null;
  if (mlsd) {
    const sp = l.indexOf(' ');
    if (sp < 0) return null;
    const facts = {};
    for (const f of l.slice(0, sp).split(';')) { const eq = f.indexOf('='); if (eq > 0) facts[f.slice(0, eq).toLowerCase()] = f.slice(eq + 1); }
    const name = l.slice(sp + 1), type = (facts.type || '').toLowerCase();
    if (type === 'cdir' || type === 'pdir' || !name) return null;
    if (type !== 'dir' && type !== 'file') return null; // links and devices are not followed
    return { name, dir: type === 'dir', size: type === 'file' && facts.size ? +facts.size : null };
  }
  const unix = /^([-dl])[rwxsStT-]{9}\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\w{3}\s+\d{1,2}\s+[\d:]{4,5}\s+(.+)$/.exec(l);
  if (unix) {
    if (unix[1] === 'l') return null;
    return { name: unix[3], dir: unix[1] === 'd', size: unix[1] === 'd' ? null : +unix[2] };
  }
  const dos = /^\d{2}-\d{2}-\d{2,4}\s+\d{1,2}:\d{2}(?:AM|PM)?\s+(<DIR>|\d+)\s+(.+)$/i.exec(l);
  if (dos) return { name: dos[2], dir: /<DIR>/i.test(dos[1]), size: /<DIR>/i.test(dos[1]) ? null : +dos[1] };
  return null;
}

/** The entries of an FTP folder: [{ name, dir, size }] ("." and ".." left out). */
async function list(urlStr, creds, timeout, signal, proxyCfg) {
  const { c, t } = await session(urlStr, creds, timeout, signal, proxyCfg);
  try {
    const dir = t.path.replace(/\/+$/, '');
    for (const cmd of ['MLSD', 'LIST']) {
      const data = await c.dataSocket(t.host, signal);
      const chunks = [];
      const ended = new Promise(resolve => { data.on('data', d => chunks.push(d)); data.on('end', resolve); data.on('close', resolve); data.on('error', resolve); });
      const r = await c.cmd(cmd + (dir ? ' ' + dir : ''));
      if (r.code !== 150 && r.code !== 125) {
        data.destroy();
        if (cmd === 'MLSD' && r.code >= 500) continue; // not supported: LIST
        throw Object.assign(new Error(`FTP: cannot list the folder (${r.code} ${r.text})`), { fatal: r.code >= 500 });
      }
      await ended;
      await c.reply().catch(() => null); // 226 transfer complete
      const out = [];
      for (const line of Buffer.concat(chunks).toString('utf8').split('\n')) {
        const e = parseListLine(line, cmd === 'MLSD');
        if (e && e.name !== '.' && e.name !== '..') out.push(e);
      }
      return out;
    }
    return [];
  } finally { c.close(); }
}

const isFtpUrl = u => /^(ftps?|ftpes):\/\//i.test(String(u || ''));

module.exports = { probe, chunks, dial, list, parseListLine, isFtpUrl, target };
