'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { EventEmitter } = require('events');
const U = require('./util');
const ftp = require('./ftp');
const hls = require('./hls');
const { Limiter } = require('./limiter');
const { Tuner } = require('./tuner');
const policy = require('./policy');
const multipart = require('./multipart');
const dash = require('./dash');
const rtmp = require('./rtmp');
const { Jar } = require('./httpauth');
const checksum = require('./checksum');
const siteRules = require('./siterules');
const links = require('./links');
const webpage = require('./webpage');
const debrid = require('./debrid');
const dnsLib = require('./dns');
const zipLib = require('./zip');
const torrent = require('./torrent');
const sftp = require('./sftp');
const hostLimits = require('./hostlimits');
const { execFile, spawn } = require('child_process');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Advance Download Manager/1.0';

/** A connection collects this many received bytes before writing them in one go ... */
const WRITE_BATCH = 512 * 1024;
/** ... or writes what it has after this long, so a slow connection still shows progress. */
const WRITE_EVERY_MS = 1000;
/** Received but not yet written, for the whole download: only beyond this does the network wait for the disk. */
const HOLD_MAX = 64 * 1024 * 1024;
/** Files from this size on are made sparse on Windows (NTFS would otherwise fill everything before a far write with zeros first). */
const SPARSE_FROM = 64 * 1024 * 1024;
/** Dropping a slow connection: after SHED_GRACE_MS on its request, a connection slower than 1/SHED_RATIO of the others'
 *  median speed, with more than SHED_LEFT_S seconds of work left at its own pace, reconnects. */
const SHED_GRACE_MS = 2000;
const SHED_RATIO = 4;
const SHED_LEFT_S = 2;
const SHED_MAX_PER_SEGMENT = 3;
/** A request still waiting for its first byte after 2x the server's first-byte time (at least this) is stuck: a free connection takes its part. */
const STUCK_MIN_MS = 200;
/** ... and after this long when that time is not known (FTP, SFTP). */
const STUCK_UNKNOWN_MS = 5000;

/**
 * Writes one connection's data at its place in the file without making the connection wait: received bytes are
 * collected into batches and written in the background while the connection keeps reading. The connection only
 * waits when the whole download holds more than HOLD_MAX unwritten bytes (the disk is slower than the network).
 * `onWritten(end)` is called once every byte before `end` is on disk, so saved positions never claim unwritten bytes.
 */
class Writer {
  constructor(dl, fh, at, onWritten) {
    this.dl = dl; this.fh = fh; this.at = at; this.onWritten = onWritten;
    this.bufs = []; this.len = 0; this.since = Date.now();
    this.busy = null; this.err = null;
  }

  /** Queue bytes that belong right after the ones queued before (synchronous: nothing else can run in between). */
  push(buf) {
    if (this.err) throw this.err;
    this.bufs.push(buf); this.len += buf.length; this.dl._held += buf.length;
    if (this.len >= WRITE_BATCH || Date.now() - this.since >= WRITE_EVERY_MS) this._kick();
  }

  /** Wait while the download holds too much unwritten data. */
  async room() {
    while (this.dl._held > HOLD_MAX && this.busy && !this.err) await this.busy;
    if (this.err) throw this.err;
  }

  _kick() {
    if (this.busy || !this.len || this.err) return;
    const bufs = this.bufs, n = this.len, at = this.at;
    this.bufs = []; this.len = 0; this.since = Date.now(); this.at += n;
    this.busy = writeAll(this.fh, bufs, n, at).then(() => {
      this.dl._held -= n; this.busy = null;
      this.onWritten(at + n);
      if (this.len >= WRITE_BATCH) this._kick();
    }, e => {
      this.dl._held -= n; this.busy = null;
      this.err = Object.assign(e, { fatal: true });
    });
  }

  /** Write everything still queued. */
  async drain() {
    while (!this.err && (this.busy || this.len)) { if (!this.busy) this._kick(); await this.busy; }
    if (this.err) { this.dl._held -= this.len; this.bufs = []; this.len = 0; throw this.err; }
  }
}

async function writeAll(fh, bufs, n, at) {
  const buf = bufs.length === 1 ? bufs[0] : Buffer.concat(bufs, n);
  let off = 0;
  while (off < n) {
    const { bytesWritten } = await fh.write(buf, off, n - off, at + off);
    if (!bytesWritten) throw new Error('Could not write to the disk');
    off += bytesWritten;
  }
}

/** One upload limit for all torrents together (Options: torrentUploadKBps), applied while downloading and sharing. */
let uploadLimiter = null;
function torrentUpload(s) {
  if (!uploadLimiter) uploadLimiter = new Limiter();
  const rate = Math.max(0, +s.torrentUploadKBps || 0) * 1024;
  if (uploadLimiter.rate !== rate) uploadLimiter.configure({ speedLimit: rate }); // only when it changes: configuring empties the bucket
  return uploadLimiter;
}

/**
 * Torrent network options. With "torrents through SOCKS5" on, peers and HTTP trackers go through the SOCKS5 proxy of
 * Options → Proxy, and everything that can't (uTP, UDP trackers, the DHT, local discovery, incoming connections) is off.
 */
function torrentNet(s, dht) {
  if (!s.torrentSocks) return { proxy: s.proxy, dht };
  const sx = s.proxy && s.proxy.socks;
  if (!sx || !sx.host) throw Object.assign(new Error('Torrents go through a SOCKS5 proxy (Options → Torrents), but no SOCKS5 proxy is set in Options → Proxy'), { fatal: true });
  const socks = { type: 'socks', host: sx.host, port: +sx.port || 1080, user: sx.user || '', pass: sx.pass || '', version: 5 };
  const none = { host: '', port: 0, user: '', pass: '' };
  return { proxy: { mode: 'manual', http: none, https: none, ftp: none, socks: sx, bypass: [] }, socks, dht: null, transports: { tcp: true, utp: false } };
}

/** One torrent's own upload limit (KB/s, set in its details), on top of the overall one. */
function ownUpload(rec) {
  const rate = Math.max(0, +rec.uploadLimit || 0) * 1024;
  if (!rate) return null;
  if (!rec._upLimiter) Object.defineProperty(rec, '_upLimiter', { value: new Limiter(), writable: true, enumerable: false });
  if (rec._upLimiter.rate !== rate) rec._upLimiter.configure({ speedLimit: rate });
  return rec._upLimiter;
}
const takeUpFor = (s, rec, signal) => async n => { await torrentUpload(s).take(n, signal); const own = ownUpload(rec); if (own) await own.take(n, signal); };

/** Mark a file sparse (Windows / NTFS) or clear the mark again. Best effort: other file systems keep the normal behaviour. */
function setSparse(file, on) {
  if (process.platform !== 'win32') return Promise.resolve(false);
  return new Promise(resolve => {
    execFile('fsutil', ['sparse', 'setflag', file, ...(on ? [] : ['0'])], { windowsHide: true, timeout: 5000 }, err => resolve(!err));
  });
}

/**
 * One download. Segmented, resumable download engine:
 *  - dynamic segmentation with the "in-half division rule" (a free connection takes the
 *    largest remaining segment and splits it in half),
 *  - connection reuse (a worker that finishes a segment immediately claims another),
 *  - positions persisted so pause / crash / power loss resumes correctly,
 *  - resume validated against ETag / Last-Modified (optionally ignoring mtime changes).
 *
 * rec.segments = [{ s, p, e }]  start, next-byte-to-write, exclusive end
 */
class Download extends EventEmitter {
  constructor(rec, ctx) {
    super();
    this.rec = rec;
    this.ctx = ctx; // { settings(), limiter, uniqueName(dir,name,id) }
    this.running = false;
    this.speed = 0;
    this.conns = 0;
    this._bytes = 0;
    this._lastSample = { t: Date.now(), b: 0 };
    this._done = Promise.resolve();
    this.own = new Limiter(); // per-file Speed Limiter tab
  }

  get destPath() { return path.join(this.rec.saveDir, this.rec.fileName); }
  // file parts are stored in a temporary directory; default is next to the destination
  /** Extension of the unfinished file. Chosen once when a download starts (Options > Save To); downloads begun before that setting existed keep '.sgpart'. */
  get partExt() { return this.rec.partExt || '.sgpart'; }
  get partPath() {
    const t = this.ctx.settings().tempDir;
    return t ? path.join(t, this.rec.id + this.partExt) : this.destPath + this.partExt;
  }

  setSpeedLimit(bps) {
    this.rec.speedLimit = Math.max(0, bps | 0);
    this.own.configure({ speedLimit: this.rec.speedLimit });
  }

  _turbo() { return this.ctx.settings().turbo === true; }

  async _take(n, signal) {
    if (this._turbo()) return; // Turbo mode: no global / per-file speed limit
    await this.ctx.limiter.take(n, signal);
    if (this.own.rate) await this.own.take(n, signal);
  }

  downloaded() {
    const r = this.rec;
    if (r.status === 'complete') return r.size || r.bytesDone || 0;
    if (r.hls) return r.hls.bytes;
    if (r.zip) return r.zip.bytes + (this._zipCur || 0);
    if (r.dash) return r.dash.tracks.reduce((a, t) => a + t.bytes, 0);
    // received bytes count at once (some still wait in memory to be written); the saved positions (g.p) only count written ones
    if (r.segments && r.segments.length) return r.segments.reduce((a, g) => a + Math.max(0, Math.min(this.running ? this._head(g) : g.p, g.e) - g.s), 0);
    return r.bytesDone || 0;
  }

  /** Playlist/manifest downloads have no length up front: estimate it from the bytes per segment so far. */
  progress() {
    const r = this.rec;
    const tracks = r.hls ? [r.hls] : r.dash ? r.dash.tracks : null;
    if (!tracks) return null;
    let size = 0;
    for (const t of tracks) {
      if (t.next) size += (t.bytes / t.next) * t.segments.length;
      else if (t.estBytes) size += t.estBytes; // not started yet: bandwidth x duration from the manifest
      else return { size: null };
    }
    return { size: Math.round(size) };
  }

  /** Remove every temporary file of this download. */
  async cleanup() {
    for (const p of [this.partPath, this.partPath + '.mux', this.partPath + '.t0', this.partPath + '.t1', this.partPath + '.t2']) await fsp.rm(p, { force: true }).catch(() => {});
    await fsp.rm(this.partPath + '.pieces', { force: true, recursive: true }).catch(() => {}); // a torrent's pieces kept aside for unticked files
  }

  sample() {
    const now = Date.now();
    const dt = (now - this._lastSample.t) / 1000;
    if (dt <= 0) return;
    const inst = (this._bytes - this._lastSample.b) / dt;
    this.speed = this.running ? (this.speed ? this.speed * 0.6 + inst * 0.4 : inst) : 0;
    this._lastSample = { t: now, b: this._bytes };
  }

  _login() {
    const r = this.rec, s = this.ctx.settings();
    if (r.username) return { user: r.username, pass: r.password };
    try {
      const host = new URL(r.url).hostname;
      const login = (s.siteLogins || []).find(l => U.globMatch(l.pattern, host));
      if (login) return { user: login.user, pass: login.pass };
    } catch { /* ignore */ }
    return {};
  }

  _headers() {
    const r = this.rec, s = this.ctx.settings();
    const site = this._site();
    const h = { 'User-Agent': site.userAgent || this._uaOverride || r.userAgent || s.userAgent || UA, Accept: '*/*', 'Accept-Encoding': 'identity' };
    const referer = this._pageReferer || r.referer;
    if (referer) h.Referer = referer;
    if (r.cookie) h.Cookie = r.cookie;
    if (s.browserHeaders !== false) { // browser-like request headers
      h['Accept-Language'] = this._lang();
      h['Accept-Charset'] = '*';
      if (referer) { try { h.Origin = new URL(referer).origin; } catch { /* no origin */ } }
      if (r.probed && r.resumable === false) { h['Cache-Control'] = 'no-cache'; h.Pragma = 'no-cache'; } // known non-resumable server
    }
    if (site.headers) { // the site rule's headers replace the same ones the download has
      for (const [k, v] of Object.entries(site.headers)) { for (const x of Object.keys(h)) if (x.toLowerCase() === k.toLowerCase()) delete h[x]; h[k] = v; }
    }
    return h;
  }

  /** What the site rules say for this download (Options > Connection > Site rules). */
  _site() { return siteRules.forUrl(this.ctx.settings().siteRules, this.rec.url); }
  /** The proxy for this download: the site rule's own, or the one in Options. */
  _proxy() { return this._site().proxy || this.rec.proxy || this.ctx.settings().proxy; } // a site rule's, the browser's (passed by the extension), Options'

  _lang() {
    try { return Intl.DateTimeFormat().resolvedOptions().locale || 'en-US'; } catch { return 'en-US'; }
  }

  /** Options shared by every request of this download: credentials (sent only when challenged), cookie jar, auth cache. */
  _net(extra = {}) {
    const s = this.ctx.settings();
    const { user, pass } = this._login();
    this._jar = this._jar || new Jar();
    this._authCache = this._authCache || {};
    const browserTls = !!(this._browserTls || this._site().browserTls || s.browserTls);
    const post = this.rec.post && !extra.noPost ? { method: 'POST', body: this.rec.post.body, contentType: this.rec.post.type } : {};
    return { ...post, proxy: this._proxy(), timeout: s.timeoutMs, jar: this._jar, authCache: this._authCache, browserTls, lookup: dnsLib.lookupFor(s.dns), ...(user ? { auth: { user, pass } } : {}), ...extra };
  }

  get isFtp() { return ftp.isFtpUrl(this.rec.url); } // ftp://, ftps:// (implicit TLS), ftpes:// (explicit TLS)
  /** Login for FTP(S), and whether a self-signed FTPS certificate is accepted (Options > Connection). */
  _ftpCreds() { return { ...this._login(), allowSelfSigned: !!this.ctx.settings().ftpsSelfSigned, lookup: dnsLib.lookupFor(this.ctx.settings().dns) }; }
  get isSftp() { return /^sftp:/i.test(this.rec.url); }

  /** User name / password, plus the private key file of the settings (SFTP public-key login). */
  _sftpCreds() {
    const c = { ...this._login(), lookup: dnsLib.lookupFor(this.ctx.settings().dns) }; // the chosen DNS (Options > Connection > DNS)
    const f = this.ctx.settings().sftpKeyFile;
    if (f) { try { c.key = fs.readFileSync(f, 'utf8'); } catch { throw U.fatal('Cannot read the SFTP key file: ' + f); } }
    return c;
  }

  _maxConns() {
    const s = this.ctx.settings();
    let n = this.rec.maxConnections || s.maxConnections || 16;
    if (this.rec.post) return 1; // every request submits the form again: one connection
    if (this.isSftp) n = Math.min(n, 6); // every connection is a full SSH login: servers limit them
    if (s.turbo === true) n = Math.max(n, s.turboConnections || 32);
    try {
      const host = new URL(this.rec.url).hostname;
      const ex = (s.exceptions || []).find(x => U.globMatch(x.pattern, host));
      if (ex) n = Math.min(n, ex.connections);
    } catch { /* ignore */ }
    const rule = this._site().connections;
    if (rule) n = Math.min(n, rule);
    return Math.max(1, n);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this._userStop = false;
    this._keep = false;
    this.rec.keptPartial = undefined;
    this._fatal = null;
    this.abort = new AbortController();
    this.rec.status = 'downloading';
    this.rec.error = null;
    this.rec.lastTry = Date.now();
    this.own.configure({ speedLimit: this.rec.speedLimit || 0 });
    this.emit('state');
    this._done = this._run();
  }

  stop() {
    if (this._seed) return this.stopSeeding().then(() => this.stop());
    if (!this.running) return Promise.resolve();
    this._userStop = true;
    this.abort.abort();
    return this._done;
  }

  /** A running download that cannot be resumed (no ranges): can it be stopped and kept as it is? */
  get canKeep() { return this.running && this.rec.probed && !this.rec.resumable && !this.rec.kind && !this.isFtp && !this.isSftp; }

  /** "Stop and keep": end a download that cannot be resumed where it is, and keep what arrived as the finished file. */
  async stopKeep() {
    if (!this.canKeep) throw Object.assign(new Error('Only a download whose server cannot resume it can be stopped and kept'), { status: 409 });
    this._keep = true;
    this._userStop = true;
    this.abort.abort();
    await this._done;
    return this.rec.status === 'complete';
  }

  async _run() {
    await this._runOnce();
    while (this._retryCorrupt) { // corrupt data (-> one connection), the file changed on the server, or resuming stopped working: start again (bounded, see _runOnce)
      this._retryCorrupt = false;
      this._fatal = null;
      this.abort = new AbortController();
      this.rec.status = 'downloading';
      this.rec.error = null;
      this.emit('state');
      await this._runOnce();
    }
    this.running = false;
    this.speed = 0;
    this.conns = 0;
    this.emit('end');
  }

  async _runOnce() {
    const rec = this.rec;
    const signal = this.abort.signal;
    let fh = null;
    this._held = 0;
    this._first = null;
    try {
      const tmpDir = this.ctx.settings().tempDir;
      if (tmpDir) await fsp.mkdir(tmpDir, { recursive: true });
      if (!rec.partExt && !rec.segments.length && !rec.bytesDone && !rec.hls && !rec.dash && !(rec.torrent && rec.torrent.started)) rec.partExt = sanitizePartExt(this.ctx.settings().partExtension);
      if (rec.kind === 'dashlive') { // a live DASH stream, recorded segment by segment until Stop
        const kept = await this._dashLiveRun(signal);
        if (this._fatal) throw this._fatal;
        if (!kept) { this._markPaused(); return; }
        await this._finish();
        return;
      }
      if (rec.kind === 'ffstream') { // live HLS / DASH, SAMPLE-AES HLS, rtmpt: recorded by FFmpeg
        const kept = await this._ffRun(signal);
        if (this._fatal) throw this._fatal;
        if (!kept) { this._markPaused(); return; }
        await this._finish();
        return;
      }
      if (rec.kind === 'rtmp') {
        fh = await this._rtmpOpen();
        await this._rtmpLoop(fh, signal);
      } else if (rec.kind === 'torrent') {
        await this._torrentRun(signal);
        if (this._fatal) throw this._fatal;
        if (signal.aborted) { this._markPaused(); return; }
        return;
      } else if (rec.kind === 'dash') {
        await this._dashRun(signal);
        if (this._fatal) throw this._fatal;
        if (signal.aborted) { this._markPaused(); return; }
        await this._dashFinish();
        return;
      } else if (rec.kind === 'zipfiles') {
        await this._zipFilesRun(signal);
        if (this._fatal) throw this._fatal;
        if (signal.aborted) { this._markPaused(); return; }
        rec.status = 'complete'; rec.completed = Date.now(); rec.error = null; rec.bytesDone = rec.size;
        return;
      } else if (rec.kind === 'hls') {
        fh = await this._hlsOpen(signal);
        await this._hlsLoop(fh, signal);
      } else {
        // a new download asks for the whole file from byte 0: the first connection keeps reading that answer (no extra round trip)
        const isNew = !rec.segments.length && !rec.bytesDone;
        const probe = await this._probe(signal, { keep: isNew });
        this._applyProbe(probe);
        if (probe.first) {
          if (rec.resumable && !rec.segments.length) this._first = probe.first;
          else probe.first.destroy();
        }
        await fsp.mkdir(rec.saveDir, { recursive: true });
        const fresh = !rec.segments.length && !rec.bytesDone;
        if (fresh && this.ctx.settings().checkDiskSpace !== false) await this._checkFreeSpace(rec.size);
        if (fresh) {
          if (!rec.overwrite) rec.fileName = this.ctx.uniqueName(rec.saveDir, rec.fileName, rec.id);
          await fsp.rm(this.partPath, { force: true });
        }
        const exists = fs.existsSync(this.partPath);
        fh = await fsp.open(this.partPath, exists ? 'r+' : 'w+');
        rec.resumable ? await this._segmented(fh, signal) : await this._stream(fh, probe, signal);
      }
      if (this._fatal) throw this._fatal;
      if (signal.aborted && !rec.keptPartial) { this._markPaused(); return; }
      await fh.sync(); await fh.close(); fh = null;
      await this._finish();
    } catch (e) {
      if (this._fatal) e = this._fatal;
      if (e.liveDash && rec.kind === 'dash' && !signal.aborted) { // a live DASH manifest: recorded by the live reader
        rec.kind = 'dashlive'; rec.dash = undefined; rec.segments = []; rec.bytesDone = 0; rec.size = null; rec.resumable = false;
        rec.warning = 'A live stream: it is recorded until you press Stop, which keeps the recording';
        this._fatal = null; this._retryCorrupt = true;
        return;
      }
      if (e.viaFfmpeg && rec.kind !== 'ffstream' && !signal.aborted) {
        // a stream the built-in readers can't take (live, SAMPLE-AES, an HTTP tunnel): FFmpeg records it instead
        if (fh) { await fh.close().catch(() => {}); fh = null; }
        rec.ff = { from: rec.kind, live: !!e.live, input: e.url || rec.url };
        rec.kind = 'ffstream'; rec.hls = undefined; rec.dash = undefined; rec.segments = []; rec.bytesDone = 0; rec.size = null; rec.resumable = false;
        rec.warning = e.live ? 'A live stream: it is recorded until you press Stop, which keeps the recording' : e.message + ': downloaded with FFmpeg';
        this._fatal = null;
        this._retryCorrupt = true;
        return;
      }
      if (e.changed || e.resumeLost) {
        // the server's file is not the one we were downloading, or it stopped honouring Range requests: the saved part is worthless
        if (e.changed) {
          rec.changeRestarts = (rec.changeRestarts || 0) + 1;
          if (rec.changeRestarts > 2) rec.noChangeCheck = true; // validators that keep changing (CDN nodes): rely on the overlap check from now on
          rec.warning = 'The file changed on the server: downloading it again from the start';
        } else {
          rec.noRange = true;
          rec.warning = 'The server no longer supports resuming: downloading again from the start';
        }
        rec.segments = []; rec.bytesDone = 0;
        if (fh) { await fh.close().catch(() => {}); fh = null; }
        await fsp.rm(this.partPath, { force: true }).catch(() => {});
        this._retryCorrupt = true;
        return;
      }
      if (e.corrupt && !rec.singleConn) {
        rec.singleConn = true;
        rec.warning = 'Data corruption detected: downloading again with one connection';
        rec.segments = []; rec.bytesDone = 0;
        if (fh) { await fh.close().catch(() => {}); fh = null; }
        await fsp.rm(this.partPath, { force: true }).catch(() => {});
        this._retryCorrupt = true;
        return;
      }
      if (signal.aborted && !this._fatal) {
        this._markPaused();
      } else {
        rec.status = 'error';
        rec.authRealm = e.realm !== undefined ? e.realm : null; // lets the UI ask for a user name and password
        rec.error = e.message || String(e);
        rec.fatal = !!e.fatal;
      }
    } finally {
      if (this._first) { this._first.destroy(); this._first = null; } // the probe's answer was never read (stopped, or an error first)
      if (fh) await fh.close().catch(() => {});
    }
  }

  /** Fail at the start, with a clear message, instead of at 90 % when the disk is full. Skipped when the size is unknown or the free space cannot be read. */
  async _checkFreeSpace(size) {
    if (!(size > 0) || typeof fsp.statfs !== 'function') return;
    const need = new Map(); // folder -> bytes needed there (the part file, and the final file when it is on another drive)
    const add = (dir, n) => need.set(dir, (need.get(dir) || 0) + n);
    const tmp = this.ctx.settings().tempDir;
    add(tmp || this.rec.saveDir, size);
    if (tmp) add(this.rec.saveDir, size);
    for (const [dir, n] of need) {
      let st;
      try { st = await fsp.statfs(dir); } catch { continue; }
      const free = st.bavail * st.bsize;
      if (free < n) throw U.fatal(`Not enough free disk space in ${dir}: ${(n / 1048576).toFixed(0)} MB needed, ${(free / 1048576).toFixed(0)} MB free`);
    }
  }

  _markPaused() {
    const rec = this.rec;
    rec.status = 'paused';
    if (rec.speedLimit && !rec.rememberLimit) { rec.speedLimit = 0; this.own.configure({ speedLimit: 0 }); }
    if (!rec.resumable) { rec.bytesDone = 0; rec.segments = []; } // cannot resume without Range support
  }

  /** What the server says about the file. With `keep`, an HTTP server that sends parts is asked for the whole file
   *  (`Range: bytes=0-`) and its answer is kept open as `first`: the download's first connection reads on from it. */
  async _probe(signal, { keep = false } = {}) {
    const rec = this.rec, s = this.ctx.settings();
    if (this.isSftp) {
      const p = await sftp.probe(rec.url, this._sftpCreds(), s.timeoutMs, signal, this._proxy());
      return { url: rec.url, res: null, size: p.size, resumable: p.resumable, etag: null, lastModified: p.lastModified, ctype: '', name: p.name };
    }
    if (this.isFtp) {
      const p = await ftp.probe(rec.url, this._ftpCreds(), s.timeoutMs, signal, this._proxy());
      return { url: rec.url, res: null, size: p.size, resumable: p.resumable, etag: null, lastModified: p.lastModified, ctype: '', name: p.name };
    }
    // Metalink downloads carry mirrors: the first address that answers is used
    if (rec.debrid && /^https?:/i.test(rec.url)) { // through the debrid account: its direct address (kept 3 hours; asked again once if it no longer works)
      const fresh = !rec.debridUrl || Date.now() - (rec.debridAt || 0) > 3 * 3600 * 1000;
      if (fresh) await this._debridUnlock(signal);
      try { return await this._probeHttp(rec.debridUrl, signal, keep); } catch (e) {
        if (signal.aborted || fresh || e.realm !== undefined) throw e;
        await this._debridUnlock(signal);
        return this._probeHttp(rec.debridUrl, signal, keep);
      }
    }
    const urls = [links.direct(rec.url), ...(rec.mirrors || [])];
    let lastErr;
    for (const u of urls) {
      try { return await this._probeHttp(u, signal, keep); } catch (e) {
        if (signal.aborted || e.realm !== undefined || urls.length === 1) throw e;
        lastErr = e;
      }
    }
    throw lastErr;
  }

  async _probeHttp(target, signal, keep = false, hop = 0) {
    const s = this.ctx.settings();
    const t0 = Date.now();
    const { res, url } = await U.open(target, {
      headers: { ...this._headers(), Range: keep ? 'bytes=0-' : 'bytes=0-0' }, signal, ...this._net(),
    });
    const cfHeaders = /cloudflare/i.test(res.headers.server || '') || !!res.headers['cf-ray'] || !!res.headers['cf-mitigated'];
    if (res.statusCode === 403 && !this._altTried && !this._site().userAgent) {
      // some servers refuse what does not look like a browser, others refuse a browser's User-Agent from a non-browser: try the other once
      res.resume();
      this._altTried = true;
      if (/Advance Download Manager/.test(this._headers()['User-Agent'])) { this._uaOverride = U.BROWSER_UA; this._browserTls = true; } else this._uaOverride = UA;
      return this._probeHttp(target, signal, keep, hop);
    }
    if ([403, 429, 503].includes(res.statusCode) && cfHeaders) { // a Cloudflare bot check: say so instead of a bare "HTTP 403"
      const body = await readText(res, 200000).catch(() => '');
      if (webpage.cloudflare(res.statusCode, res.headers, body)) throw Object.assign(U.fatal(webpage.CLOUDFLARE_MESSAGE), { cloudflare: true });
      throw httpError(res.statusCode);
    }
    if ((res.statusCode === 200 || res.statusCode === 206) && hop < 5 && !this._noFollow && s.followPages !== false && /^text\/html/i.test(res.headers['content-type'] || '') && !res.headers['content-disposition'] && this._wantsFile(url)) {
      // a web page instead of the file: "your download starts in a moment", Google Drive's virus-scan warning, a meta refresh
      res.destroy();
      const page = await this._readPage(url, signal);
      const nx = page != null && webpage.next(page, url);
      if (nx) { this._pageReferer = url; this._followed = nx.why; return this._probeHttp(nx.url, signal, keep, hop + 1); }
      this._noFollow = true; // nothing to follow: ask again and treat the page as the answer
      return this._probeHttp(target, signal, keep, hop);
    }
    this._ttfb = Math.max(1, Date.now() - t0); // what a new connection to this server costs before its first byte
    const sc = res.statusCode;
    if (sc === 401 || sc === 407) {
      res.resume();
      const realm = /realm="?([^",]+)/i.exec(res.headers['www-authenticate'] || '');
      throw Object.assign(U.fatal(sc === 401 ? 'Authorization required (401)' : 'Proxy authorization required (407)'), { realm: realm ? realm[1] : '' });
    }
    if (sc >= 400 && sc !== 416) { res.resume(); throw httpError(sc); }
    // text/html answers are discarded answers for non-HTML files: expired links and login walls come back as a web page
    if (s.rejectHtmlForFiles !== false && (sc === 200 || sc === 206) && !res.headers['content-disposition'] &&
        /^text\/html/i.test(res.headers['content-type'] || '')) {
      let ext = '';
      try { ext = path.extname(new URL(url).pathname).slice(1).toLowerCase(); } catch { /* none */ }
      if (ext && ext !== 'htm' && ext !== 'html' && (s.fileTypes || []).includes(ext)) {
        res.destroy();
        throw U.fatal('The server returned a web page instead of the file (the link may have expired or may need a login)');
      }
    }
    const out = {
      url, res: null, size: null, resumable: false,
      etag: res.headers.etag || null, lastModified: res.headers['last-modified'] || null,
      ctype: (res.headers['content-type'] || '').split(';')[0].trim(),
      name: U.parseDisposition(res.headers['content-disposition']),
      serverHash: checksum.fromHeaders(res.headers, sc === 200), // the hash the server announces for the whole file
    };
    if (sc === 206) {
      let cr = res.headers['content-range'] || '';
      const ct = res.headers['content-type'] || '';
      const plain = !!cr && !multipart.isByteranges(ct);
      if (!cr && multipart.isByteranges(ct) && multipart.boundaryOf(ct)) { // the total size is inside the first part
        const head = await multipart.firstPartHeaders(res, multipart.boundaryOf(ct));
        cr = (/content-range:\s*([^\r\n]+)/i.exec(head) || [])[1] || '';
      }
      const m = /\/(\d+)\s*$/.exec(cr);
      if (m) { out.size = +m[1]; out.resumable = out.size > 0; }
      // the answer to bytes=0- carries the file from its first byte: keep reading it (a plain answer that starts at 0 only)
      if (keep && plain && out.resumable && /^bytes\s+0-/i.test(cr)) out.first = res;
      else res.destroy();
    } else if (sc === 416) {
      res.resume(); out.size = 0;
    } else {
      const cl = res.headers['content-length'];
      out.size = cl != null && cl !== '' ? +cl : null;
      out.res = res;
    }
    return out;
  }

  async _debridUnlock(signal) {
    const rec = this.rec, cfg = this.ctx.settings().debrid || {};
    const r = await debrid.unlock(rec.url, cfg, { signal, onWait: t => { rec.warning = t; } });
    rec.debridUrl = r.url; rec.debridAt = Date.now(); rec.warning = ''; if (r.name) rec.debridName = U.sanitizeName(r.name);
    if (r.name && !rec.nameFixed && !(rec.segments.length || rec.bytesDone)) rec.fileName = U.sanitizeName(r.name);
  }

  /** Is a file (not a web page) expected from this address? Web pages themselves (.html, .php ...) are left as they are. */
  _wantsFile(url) {
    const rec = this.rec;
    const name = rec.nameFixed ? rec.fileName : (() => { try { return new URL(url).pathname; } catch { return ''; } })();
    return !/\.(s?html?|xhtml|php\d?|aspx?|jsp|cgi|cfm)$/i.test(name);
  }

  /** The text of a web page (at most 512 KB), or null. */
  async _readPage(url, signal) {
    try {
      const { res } = await U.open(url, { headers: { ...this._headers(), Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }, signal, ...this._net() });
      if (res.statusCode !== 200 || !/^text\/html/i.test(res.headers['content-type'] || '') || +res.headers['content-length'] > 4 * 1024 * 1024) { res.destroy(); return null; }
      return await readText(res, 512 * 1024);
    } catch (e) { if (signal.aborted) throw e; return null; }
  }

  _applyProbe(p) {
    const rec = this.rec, s = this.ctx.settings();
    const had = rec.segments.length || rec.bytesDone;
    const changed = had && (
      (rec.size != null && p.size != null && rec.size !== p.size) ||
      (rec.etag && p.etag && rec.etag !== p.etag) ||
      (!s.ignoreModTime && rec.lastModified && p.lastModified && rec.lastModified !== p.lastModified));
    const lostResume = had && rec.resumable && !p.resumable;
    if (changed || lostResume) {
      if (lostResume && !changed) rec.warning = 'The server no longer supports resuming: downloading again from the start';
      fs.rmSync(this.partPath, { force: true });
      rec.segments = []; rec.bytesDone = 0;
    }
    if (rec.noRange) p.resumable = false; // a server that answered a Range request with the whole file once: stream it
    rec.size = p.size; rec.resumable = p.resumable; rec.probed = true;
    rec.etag = p.etag; rec.lastModified = p.lastModified; rec.finalUrl = p.url; rec.contentType = p.ctype;
    if (p.serverHash && (!rec.checksum || rec.checksum.origin === 'server')) rec.checksum = { ...p.serverHash, origin: 'server' }; // a hash the user or a site gave wins
    if (!rec.nameFixed && !(rec.segments.length || rec.bytesDone)) {
      let n = p.name || rec.debridName || U.nameFromUrl(p.url); // the server's name, then the debrid service's, then the address's
      const mx = U.MIME_EXT[(p.ctype || '').toLowerCase()];
      if (!path.extname(n) && mx) n += mx;
      rec.fileName = U.sanitizeName(n);
      this.ctx.categorize && this.ctx.categorize(rec);
    }
  }

  // ---- segmented, resumable download (see src/policy.js) ----
  async _segmented(fh, signal) {
    const rec = this.rec, s = this.ctx.settings();
    if (rec.size === 0) return;
    if (!rec.segments.length) {
      // sparse first: setting the size of a normal NTFS file and writing far into it makes Windows write zeros up to there (seconds on big files)
      if (rec.size >= SPARSE_FROM && this.ctx.settings().sparseFiles !== false) rec.sparse = await setSparse(this.partPath, true);
      await fh.truncate(rec.size);
      rec.segments = [{ s: 0, p: 0, e: rec.size }];
    }
    this._active = new Set();
    this._recv = new WeakSet(); // segments whose connection has already received data
    this._heads = new Map();    // segment -> position up to which data was received (written or still in memory)
    this._reqs = new Set();     // requests running now: { seg, t0, tFirst, bytes, ctl, first } (slow-connection check)
    this._reqOf = new Map();    // segment -> its running request
    this._sheds = new WeakMap(); // segment -> how often its connection was dropped for being slow
    this._recvNow = 0; this._peakRecv = 0; this._refusals = 0;
    this._errs = 0;
    this._host = hostOf(rec.finalUrl || rec.url);
    this._cap = rec.singleConn ? 0 : hostLimits.capFor(this._host); // what this server allowed last time it refused connections
    this._capAt = 0;
    this._live = 0;
    // one connection per 10 KB still to download, never more than the configured maximum (and 32)
    const target = () => (rec.singleConn ? 1 : Math.min(policy.connectionsFor(rec.size - this.downloaded(), this._maxConns(), this._turbo()), this._cap || Infinity));
    const workers = [];
    const spawn = k => { for (let i = 0; i < k; i++) workers.push(this._worker(fh, signal)); this._lastStart = Date.now(); };
    // Auto-tune: the number of connections follows the measured speed (more only while it helps, back when it does not, re-tested from time to time)
    const auto = s.autoTune !== false && !rec.singleConn;
    this._wset = new Set();
    const tuner = auto ? new Tuner({ start: this._tuneStart(), max: this._tuneMax() }) : null;
    this._tuner = tuner;
    spawn(auto ? Math.max(1, Math.min(tuner.n, target())) : 1); // legacy: one connection, more are added progressively
    while (!signal.aborted && !this._fatal && rec.segments.some(g => g.p < g.e)) {
      const turbo = this._turbo(), rampMs = this.ctx.settings().rampMs;
      await U.sleep(auto ? 40 : turbo ? 20 : Math.max(10, Math.min(200, rampMs / 2)), signal).catch(() => {});
      const live = this._live, want = target();
      this._shedSlow(Date.now());
      if (auto) {
        tuner.setMax(this._tuneMax()); // the settings (Turbo, connection limits) can change while downloading
        const goal = tuner.update(Date.now(), this._bytes);
        const running = this._running();
        if (running < Math.min(want, goal) && Date.now() - this._lastStart >= 150 && this._hasWork()) spawn(Math.min(want, goal) - running);
        else if (running > goal) this._retire(running - goal); // the tuner went back: stop the newest connections, their segments are taken over
        continue;
      }
      if (turbo) {
        // Turbo: open every wanted connection at once; no ramp-up, no link-speed check
        if (live < want && Date.now() - this._lastStart >= policy.TURBO_RAMP_MS && this._hasWork()) spawn(want - live);
        continue;
      }
      // TryStartNewOptionalConnections: >= 2 s since the last start, every connection already receiving data,
      // and the speed still below 85% of the link/limit speed; then the number of connections doubles.
      if (live < want && Date.now() - this._lastStart >= rampMs && this._hasWork() && this._allReceiving() && !this._atLinkCap()) {
        spawn(Math.min(want, policy.nextConnections(Math.max(1, live), s.gentleRamp)) - live);
      }
    }
    await Promise.all(workers);
    // the server turned connections away while others were receiving: remember how many it let through at once
    if (this._refusals >= 2 && this._peakRecv >= 1) hostLimits.learn(this._host, this._peakRecv);
    if (!signal.aborted && !this._fatal && rec.segments.some(g => g.p < g.e)) throw new Error('Download incomplete');
  }

  /** How far a segment has been received: its written position, or further while received bytes wait in memory. Splits start from here. */
  _head(g) { const h = this._heads && this._heads.get(g); return h > g.p ? h : g.p; }

  /**
   * Drop a connection that is far slower than the others, so it does not hold up the end of the download: its part goes
   * back to the pool and is fetched again over a new connection (a slow network path or server slot rarely survives one).
   */
  _shedSlow(now) {
    if (this.ctx.settings().shedSlow === false || this.rec.singleConn) return;
    if (!this._turbo() && (this.ctx.limiter.rate > 0 || this.own.rate > 0)) return; // a speed limit slows every connection on purpose
    if (now - (this._shedAt || 0) < 250) return;
    this._shedAt = now;
    const live = [];
    for (const r of this._reqs) if (r.bytes > 0 && now - r.t0 >= SHED_GRACE_MS && !r.ctl.signal.aborted) live.push({ r, v: r.bytes / ((now - r.t0) / 1000) });
    if (live.length < 2) return;
    let worst = null;
    for (const x of live) {
      const others = live.filter(y => y !== x).map(y => y.v).sort((a, b) => a - b);
      const median = others[others.length >> 1];
      const left = (x.r.seg.e - this._head(x.r.seg)) / Math.max(x.v, 1);
      if (x.v * SHED_RATIO < median && left > SHED_LEFT_S && (this._sheds.get(x.r.seg) || 0) < SHED_MAX_PER_SEGMENT && (!worst || x.v < worst.v)) worst = x;
    }
    if (!worst) return;
    this._sheds.set(worst.r.seg, (this._sheds.get(worst.r.seg) || 0) + 1);
    worst.r.shed = true;
    worst.r.ctl.abort(); // one at a time: the others' median is measured again before the next
  }

  /** Upper bound for the tuner: the user's limit for the current mode (and what the server is known to allow). */
  _tuneMax() { return Math.max(1, Math.min(this._maxConns(), this._cap || Infinity, this._turbo() ? policy.TURBO_MAX_CONNECTIONS : policy.HARD_MAX_CONNECTIONS)); }
  _tuneStart() { return Math.min(this._tuneMax(), this._turbo() ? 16 : 8); } // most servers allow 8 at once; Turbo starts higher
  /** Connections that are (still) meant to run: not already told to stop. */
  _running() { let n = 0; for (const w of this._wset) if (!w.ctl.signal.aborted) n++; return n; }
  /** Stop the k newest connections; the part of the file each was fetching goes back to the others. */
  _retire(k) {
    const list = [...this._wset].filter(w => !w.ctl.signal.aborted).sort((a, b) => b.born - a.born).slice(0, k);
    for (const w of list) w.ctl.abort();
  }

  _hasWork() {
    const minSplit = this.ctx.settings().minSplitBytes;
    if (this.rec.segments.some(g => !this._active.has(g) && g.p < g.e)) return true;
    for (const g of this._active) if (g.e - this._head(g) >= minSplit * 2 && this._worthSplitting(g)) return true;
    return false;
  }

  /** Some running part is big enough to split, but not worth it right now (see _worthSplitting): wait instead of leaving. */
  _heldBack() {
    const minSplit = this.ctx.settings().minSplitBytes;
    for (const g of this._active) if (g.e - this._head(g) >= minSplit * 2) return true;
    return false;
  }

  /**
   * A new connection needs about one first-byte time (`_ttfb`, measured on the first request) before it brings anything.
   * A part its connection will finish sooner than that is not split: splitting would only cost a request. The first
   * connection (the probe's answer, already flowing) is measured for a moment before it is split at all, so a small file
   * comes over the connection that is already open.
   */
  _worthSplitting(g) {
    const T = this._ttfb, r = this._reqOf && this._reqOf.get(g);
    if (!(T > 0) || !r || this.ctx.settings().smartSplit === false) return true;
    const now = Date.now(), hold = Math.min(Math.max(T, 20), 50);
    if (!r.tFirst) return !(r.first && now - r.t0 < hold + T); // the probe's answer before its first data
    const el = now - r.tFirst;
    if (el < hold) return !r.first; // too early to measure
    const rate = r.bytes / (el / 1000);
    return rate <= 0 || ((g.e - this._head(g)) / rate) * 1000 > T;
  }

  _allReceiving() { for (const g of this._active) if (!this._recv.has(g)) return false; return true; }

  _atLinkCap() {
    const caps = [this.ctx.limiter.rate, this.own.rate].filter(x => x > 0);
    return caps.length > 0 && this.speed >= policy.LINK_SPEED_FRACTION * Math.min(...caps);
  }

  _claim() {
    const segs = this.rec.segments;
    const free = segs.find(g => !this._active.has(g) && g.p < g.e);
    if (free) { this._active.add(free); return free; }
    const stuck = this._stuck();
    if (stuck) return stuck;
    // in-half division of the largest remaining active segment
    const minSplit = this.ctx.settings().minSplitBytes;
    let big = null, bigLeft = 0;
    for (const g of this._active) { const left = g.e - this._head(g); if (left >= minSplit * 2 && left > bigLeft && this._worthSplitting(g)) { big = g; bigLeft = left; } }
    if (!big) return null;
    // split what is not received yet: bytes waiting in memory to be written must stay with their connection
    const mid = this._head(big) + Math.floor(bigLeft / 2);
    const ng = { s: mid, p: mid, e: big.e };
    big.e = mid;
    segs.push(ng);
    segs.sort((a, b) => a.s - b.s);
    this._active.add(ng);
    return ng;
  }

  /**
   * Take over a part whose connection is stuck: its request has waited for the first byte more than twice the server's
   * first-byte time (at least STUCK_MIN_MS). The free connection asking for work gets the part; the stuck request is
   * cancelled. Without this, the stuck connection keeps the start of its part until its timeout (30 s).
   */
  _stuck() {
    if (this.ctx.settings().takeOverStuck === false) return null;
    const now = Date.now(), wait = this._ttfb > 0 ? Math.max(2 * this._ttfb, STUCK_MIN_MS) : STUCK_UNKNOWN_MS;
    let pick = null, pickLeft = 0;
    for (const g of this._active) {
      const r = this._reqOf.get(g);
      if (!r || r.first || r.tFirst || r.preempted || now - r.t0 < wait) continue;
      const left = g.e - g.p;
      if (left > pickLeft) { pick = r; pickLeft = left; }
    }
    if (!pick) return null;
    pick.preempted = true; // its worker leaves the part alone from now on (see _worker)
    this._reqOf.delete(pick.seg);
    pick.ctl.abort();
    return pick.seg; // stays in _active: it now belongs to the caller
  }

  async _worker(fh, signal) {
    const w = { ctl: new AbortController(), born: Date.now() };
    (this._wset || (this._wset = new Set())).add(w);
    const sig = AbortSignal.any([signal, w.ctl.signal]); // the download as a whole, or this one connection being retired by the tuner
    this._live++;
    try {
      while (!signal.aborted && !w.ctl.signal.aborted) {
        if (this._cap && this._live > this._cap) return; // over the connection count the server tolerates: retire this worker
        const seg = this._claim();
        if (!seg) {
          if (!this._heldBack()) return; // nothing left to take
          await U.sleep(10, sig).catch(() => {}); // a part may become worth splitting (or a connection may fail): look again
          continue;
        }
        this._recv.delete(seg);
        this.conns++;
        const req = { seg, t0: Date.now(), tFirst: 0, bytes: 0, ctl: new AbortController(), shed: false, first: !!this._first && seg.p === 0 };
        try {
          const before = seg.p;
          await this._fetchSegment(fh, seg, AbortSignal.any([sig, req.ctl.signal]), req);
          if (seg.p > before) this._errs = 0;
        } catch (e) {
          if (signal.aborted || w.ctl.signal.aborted) return; // stopped on purpose (download paused / connection retired)
          if (req.preempted) continue; // stuck: another connection took the part over
          if (req.shed && !e.fatal) continue; // dropped for being slow: take work again over a new connection
          // turned away before any data while other connections receive: the server limits connections
          if (!e.fatal && !this._recv.has(seg) && this._recvNow >= 1) this._refusals++;
          // a failing mirror is not the end: the next connection uses the next mirror (each mirror is allowed to fail once)
          const spare = this.rec.mirrors && this.rec.mirrors.length ? (this._shift = (this._shift || 0) + 1) <= this.rec.mirrors.length : false;
          if (e.fatal && !spare) { this._fatal = e; this.abort.abort(); return; }
          // many parallel connections failing: the server is pushing back. Shrink the connection count (at most -25% per second, never below 2)
          // instead of failing the download; in Turbo mode these errors are not counted towards the failure limit.
          if (this._live > 2 && Date.now() - (this._capAt || 0) > 1000) { this._cap = Math.max(2, Math.floor(Math.min(this._cap || Infinity, this._live) * 0.75)); this._capAt = Date.now(); }
          if (this._turbo() && this._live > 2) { await U.sleep(400, signal).catch(() => {}); continue; }
          const max = this.ctx.settings().maxSegmentErrors;
          if (++this._errs > max) { this._fatal = e; this.abort.abort(); return; }
          await U.sleep(Math.min(250 * 2 ** this._errs, 8000), signal).catch(() => {});
        } finally {
          this.conns--;
          if (!req.preempted) this._active.delete(seg); // a part taken over belongs to its new connection
        }
      }
    } finally { this._live--; this._wset.delete(w); }
  }

  /** Address for the next connection: connections are spread over the mirrors (Metalink); a failing connection moves on to the next one. */
  _mirrorUrl() {
    const rec = this.rec;
    const first = rec.finalUrl || rec.url;
    if (!rec.mirrors || !rec.mirrors.length) return first;
    const all = [first, ...rec.mirrors.filter(m => m !== first)];
    return all[((this._rr = (this._rr || 0) + 1) + (this._shift || 0)) % all.length];
  }

  _changedError(msg) { return Object.assign(U.fatal(msg), { changed: true }); }

  /** A ranged answer must describe the same file as the first one: same total size and (strong) ETag / Last-Modified. */
  _checkUnchanged(h) {
    const rec = this.rec;
    if (rec.noChangeCheck) return;
    const total = /\/(\d+)\s*$/.exec(h['content-range'] || '');
    if (total && rec.size != null && +total[1] !== rec.size) throw this._changedError('The file changed on the server (size)');
    if (rec.etag && h.etag && !rec.etag.startsWith('W/') && !h.etag.startsWith('W/') && rec.etag !== h.etag) throw this._changedError('The file changed on the server (ETag)');
    if (!this.ctx.settings().ignoreModTime && rec.lastModified && h['last-modified'] && rec.lastModified !== h['last-modified']) throw this._changedError('The file changed on the server (date)');
  }

  /** Chunk source for [seg.p, seg.e) over HTTP(S) or FTP. */
  async *_source(seg, signal) {
    const s = this.ctx.settings();
    if (this.isFtp) { yield* ftp.chunks(this.rec.url, this._ftpCreds(), seg.p, s.timeoutMs, signal, this._proxy()); return; }
    if (this.isSftp) { yield* sftp.chunks(this.rec.url, this._sftpCreds(), seg.p, seg.e, s.timeoutMs, signal, this._proxy()); return; }
    if (this._first && seg.p === 0) { // the probe's answer, already streaming the file from byte 0 (checked in _probeHttp)
      const res = this._first; this._first = null;
      const stop = () => res.destroy(new Error('aborted'));
      if (signal.aborted) return stop();
      signal.addEventListener('abort', stop, { once: true });
      try { yield* res; } finally { signal.removeEventListener('abort', stop); }
      return;
    }
    const { res } = await U.open(this._mirrorUrl(), {
      headers: { ...this._headers(), Range: `bytes=${seg.p}-${seg.e - 1}` }, signal, ...this._net(),
    });
    const sc = res.statusCode;
    if (sc === 416) { res.resume(); if (seg.p >= this.rec.size) { seg.p = seg.e; return; } throw this._changedError('The file on the server is shorter than expected (416)'); }
    if (sc !== 206) {
      res.resume();
      if (sc === 200) throw Object.assign(U.fatal('Server stopped honouring Range requests'), { resumeLost: true });
      throw httpError(sc);
    }
    this._checkUnchanged(res.headers);
    const ct = res.headers['content-type'] || '';
    if (multipart.isByteranges(ct)) { // some servers wrap even a single range in multipart/byteranges
      const boundary = multipart.boundaryOf(ct);
      if (!boundary) { res.resume(); throw U.fatal('multipart/byteranges answer without a boundary'); }
      yield* multipart.parts(res, boundary);
      return;
    }
    yield* res;
  }

  /**
   * Download [seg.p, seg.e).  The request starts 64 bytes
   * BEFORE the saved position and ends 64 bytes AFTER the segment: the leading bytes must equal what is already on disk
   * and the trailing bytes must equal what the neighbouring connection has written, otherwise the server is returning
   * inconsistent data and the download falls back to one connection.
   */
  async _fetchSegment(fh, seg, signal, req = null) {
    if (seg.p >= seg.e) return;
    const O = this.ctx.settings().verifyOverlap === false ? 0 : policy.OVERLAP;
    const from = seg.p - Math.min(O, seg.p);
    const reqEnd = Math.min(this.rec.size, seg.e + O);
    let pos = from, tailStart = -1, tailLen = 0, receiving = false;
    const tail = [];
    // received data is written in the background (Writer); seg.p only moves once the bytes are on disk
    const wr = new Writer(this, fh, seg.p, end => { if (end > seg.p) seg.p = end; });
    if (req) { this._reqs.add(req); this._reqOf.set(seg, req); }
    try {
      for await (const chunk of this._source({ p: from, e: reqEnd }, signal)) {
        if (req && req.preempted) break; // taken over while stuck: the part is another connection's now
        this._recv.add(seg);
        if (!receiving) { receiving = true; this._recvNow++; if (this._recvNow > this._peakRecv) this._peakRecv = this._recvNow; }
        if (req) { if (!req.tFirst) req.tFirst = Date.now(); req.bytes += chunk.length; }
        let buf = chunk;
        if (pos < seg.p) { // leading overlap: compare with the bytes stored earlier
          const n = Math.min(buf.length, seg.p - pos);
          await this._verify(fh, pos, buf.subarray(0, n));
          pos += n; buf = buf.subarray(n);
        }
        if (buf.length && pos < seg.e) { // normal write, bounded by the (possibly shrunk) segment end
          await this._take(Math.min(buf.length, seg.e - pos), signal);
          const n = Math.min(buf.length, seg.e - pos); // a split during the wait may have moved the end
          if (n > 0) {
            wr.push(buf.subarray(0, n));
            pos += n; this._heads.set(seg, pos); this._bytes += n; // before any wait: a split must not cut into these bytes
            buf = buf.subarray(n);
            await wr.room();
          }
        }
        if (buf.length && pos >= seg.e && O) { // trailing overlap: keep it for comparison with the neighbour
          if (tailStart < 0) tailStart = pos;
          const n = Math.min(buf.length, O - tailLen);
          if (n > 0) { tail.push(buf.subarray(0, n)); tailLen += n; }
          pos += buf.length;
        }
        if (pos >= reqEnd || tailLen >= O && O > 0) break; // segment done (or taken over by a split); reuse this worker
        if (!O && pos >= seg.e) break;
      }
    } finally {
      if (req) { this._reqs.delete(req); if (this._reqOf.get(seg) === req) this._reqOf.delete(seg); }
      if (receiving) this._recvNow--;
      try { await wr.drain(); } finally { if (receiving) this._heads.delete(seg); } // what arrived is kept, also when the connection failed or was stopped
    }
    if (tailLen) await this._verify(fh, tailStart, Buffer.concat(tail));
  }

  /** Compare received bytes with the bytes already stored - but only where some connection has really written them
   *  (everything below a segment's p). Regions not written yet (e.g. a neighbour that has not got there) are skipped. */
  async _verify(fh, pos, buf) {
    for (const g of this.rec.segments) {
      const lo = Math.max(pos, g.s), hi = Math.min(pos + buf.length, g.p);
      if (hi <= lo) continue;
      const cur = Buffer.alloc(hi - lo);
      const { bytesRead } = await fh.read(cur, 0, hi - lo, lo);
      if (bytesRead === hi - lo && !cur.equals(buf.subarray(lo - pos, hi - pos))) throw this._corruption(lo);
    }
  }

  _corruption(pos) {
    return Object.assign(new Error(`Data corruption detected near byte ${pos}: connections returned different data`), { fatal: true, corrupt: true });
  }

  // ---- single stream (server without range support / unknown length) ----
  async _stream(fh, probe, signal) {
    const rec = this.rec, s = this.ctx.settings();
    let res = probe.res;
    if (!res && this.isSftp) res = sftp.chunks(rec.url, this._sftpCreds(), 0, null, s.timeoutMs, signal, this._proxy());
    else if (!res && this.isFtp) res = ftp.chunks(rec.url, this._ftpCreds(), 0, s.timeoutMs, signal, this._proxy());
    else if (!res) {
      ({ res } = await U.open(rec.finalUrl || rec.url, { headers: this._headers(), signal, ...this._net() }));
      if (res.statusCode >= 400) { res.resume(); throw httpError(res.statusCode); }
    }
    rec.segments = [];
    rec.bytesDone = 0;
    this.conns = 1;
    let pos = 0;
    const wr = new Writer(this, fh, 0, () => {}); // a stream cannot be resumed: its progress is what was received
    try {
      for await (const buf of res) {
        await this._take(buf.length, signal);
        wr.push(buf);
        pos += buf.length; rec.bytesDone = pos; this._bytes += buf.length;
        await wr.room();
      }
    } catch (e) {
      if (!(this._keep && signal.aborted)) throw e;
    } finally { await wr.drain(); }
    // "Stop and keep": what arrived becomes the finished file (a radio, a camera feed, a file the server makes as it sends)
    if (this._keep && signal.aborted) { rec.size = pos; rec.keptPartial = true; return; }
    if (signal.aborted) return;
    if (rec.size != null && pos !== rec.size) throw new Error(`Connection closed early (${pos}/${rec.size})`);
    rec.size = pos;
  }

  // ---- files picked out of a zip on a server: each fetched on its own (only its bytes), unpacked and checked ----
  async _zipFilesRun(signal) {
    const rec = this.rec, z = rec.zip;
    rec.resumable = true; // file by file: a stopped one goes on with the next file not done
    const dir = this.destPath;
    await fsp.mkdir(dir, { recursive: true });
    const ctx = { headers: this._headers(), ...this._net() };
    this.conns = 1;
    while (z.next < z.entries.length && !signal.aborted) {
      const en = z.entries[z.next];
      const rel = require('./extract').safeRel(en.name);
      this._zipCur = 0;
      if (rel) {
        for (let attempt = 0; ; attempt++) {
          try {
            this._zipCur = 0;
            await zipLib.fetchEntry(rec.finalUrl || rec.url, ctx, en, path.join(dir, ...rel.split('/')), {
              signal, onBytes: n => { this._zipCur += n; this._bytes += n; }, take: n => this._take(n, signal),
            });
            break;
          } catch (e) {
            if (signal.aborted) return;
            if (e.fatal || attempt >= 4) throw e;
            await U.sleep(500 * 2 ** attempt, signal).catch(() => {});
          }
        }
      }
      z.bytes += en.compressed; this._zipCur = 0; z.next++;
      this.emit('state');
    }
  }

  // ---- HLS (m3u8): fetch segments concurrently, append in order; resumable at segment granularity ----
  _hlsCtx(signal) {
    return { headers: this._headers(), signal, ...this._net() };
  }

  async _hlsOpen(signal) {
    const rec = this.rec;
    if (!rec.hls) {
      const plan = await hls.loadPlan(rec.url, this._hlsCtx(signal));
      rec.hls = { ...plan, next: 0, bytes: 0 };
      if (!rec.nameFixed) {
        const base = U.nameFromUrl(rec.url).replace(/\.m3u8$/i, '') || 'stream';
        rec.fileName = U.sanitizeName(base + (plan.map ? '.mp4' : '.ts'));
        this.ctx.categorize && this.ctx.categorize(rec);
      }
    }
    rec.resumable = true;
    await fsp.mkdir(rec.saveDir, { recursive: true });
    if (rec.hls.next === 0) {
      rec.fileName = this.ctx.uniqueName(rec.saveDir, rec.fileName, rec.id);
      await fsp.rm(this.partPath, { force: true });
    }
    const fh = await fsp.open(this.partPath, fs.existsSync(this.partPath) ? 'r+' : 'w+');
    await fh.truncate(rec.hls.bytes); // drop any half-written tail from a previous run
    return fh;
  }

  async _hlsLoop(fh, signal) { return this._segmentLoop(this.rec.hls, fh, signal); }

  /** Fetch the segments of one plan (HLS playlist or one DASH track) concurrently and append them in order. */
  async _segmentLoop(h, fh, signal) {
    const ctx = this._hlsCtx(signal);
    const conc = Math.min(this._maxConns(), 8);
    const keyCache = new Map();
    const getKey = async idx => {
      if (!keyCache.has(idx)) keyCache.set(idx, hls.fetchBuf(h.keys[idx].uri, ctx));
      return keyCache.get(idx);
    };
    const grab = async seg => {
      for (let attempt = 0; ; attempt++) {
        try {
          let buf = await hls.fetchBuf(seg.u, { ...ctx, range: seg.r });
          if (seg.k >= 0) buf = hls.decrypt(buf, await getKey(seg.k), seg.seq, h.keys[seg.k].iv);
          return buf;
        } catch (e) {
          if (signal.aborted || e.fatal || attempt >= 4) throw e;
          await U.sleep(500 * 2 ** attempt, signal);
        }
      }
    };
    if (h.next === 0 && h.bytes === 0 && h.map) {
      const init = await hls.fetchBuf(h.map.url, { ...ctx, range: h.map.range });
      await fh.write(init, 0, init.length, 0);
      h.bytes = init.length;
    }
    this.conns = conc;
    while (h.next < h.segments.length && !signal.aborted) {
      const batch = h.segments.slice(h.next, h.next + conc);
      const bufs = await Promise.all(batch.map(grab));
      for (const b of bufs) {
        await this._take(b.length, signal);
        await fh.write(b, 0, b.length, h.bytes);
        h.bytes += b.length; h.next++; this._bytes += b.length;
      }
    }
  }

  // ---- RTMP: not resumable (a broken transfer restarts), written as FLV ----
  async _rtmpOpen() {
    const rec = this.rec;
    const info = rtmp.parseUrl(rec.url);
    if (!rec.nameFixed && !rec.segments.length) {
      rec.fileName = U.sanitizeName(info.fileBase + '.flv');
      this.ctx.categorize && this.ctx.categorize(rec);
    }
    rec.resumable = false; rec.size = null; rec.segments = []; rec.bytesDone = 0;
    await fsp.mkdir(rec.saveDir, { recursive: true });
    rec.fileName = this.ctx.uniqueName(rec.saveDir, rec.fileName, rec.id);
    await fsp.rm(this.partPath, { force: true });
    return fsp.open(this.partPath, 'w+');
  }

  async _rtmpLoop(fh, signal) {
    const rec = this.rec, s = this.ctx.settings();
    this.conns = 1;
    let pos = 0;
    for await (const buf of rtmp.play(rec.url, { signal, timeout: s.timeoutMs, onMeta: m => { if (m && typeof m.duration === 'number') rec.duration = m.duration; } })) {
      await this._take(buf.length, signal);
      await fh.write(buf, 0, buf.length, pos);
      pos += buf.length; rec.bytesDone = pos; this._bytes += buf.length;
    }
    if (!signal.aborted) rec.size = pos;
  }

  // ---- BitTorrent: .torrent file or magnet link; pieces are verified (SHA-1) and written straight to their place ----
  async _torrentFile(signal) {
    const url = this.rec.url;
    if (/^file:/i.test(url)) return fsp.readFile(require('url').fileURLToPath(url));
    return require('./hls').fetchBuf(url, this._hlsCtx(signal));
  }

  /** The torrent's metadata, from the saved info dictionary (null before a magnet link got it). */
  _torrentMeta() {
    const t = this.rec.torrent;
    return t && t.info ? torrent.fromInfo(Buffer.from(t.info, 'base64')) : null;
  }

  /** The ticked files: one flag per file (all of them when nothing was chosen). */
  _torrentWanted(meta) {
    const w = this.rec.torrent && this.rec.torrent.wanted;
    return meta.multi && Array.isArray(w) && w.length === meta.files.length && w.some(Boolean) ? w.map(Boolean) : meta.files.map(() => true);
  }

  /** Where a torrent's files are: a folder of its own in Save to (or Save to itself), or the one file. */
  _torrentStorage(meta, { readOnly = false } = {}) {
    const rec = this.rec, t = rec.torrent || {};
    const dir = t.noFolder ? rec.saveDir : path.join(rec.saveDir, rec.fileName);
    const single = rec.status === 'complete' ? this.destPath : this.partPath;
    return new torrent.Storage(meta, meta.multi ? f => path.join(dir, ...f.path) : () => single, {
      readOnly, wanted: this._torrentWanted(meta), aside: meta.multi ? this.partPath + '.pieces' : null,
    });
  }

  /** Trackers a public torrent gets besides its own: the user's own list and the public list (Options). */
  _extraTrackers() {
    return (this.ctx.torrentTrackers ? this.ctx.torrentTrackers() : []).filter(torrent.validTracker);
  }

  async _torrentRun(signal) {
    const rec = this.rec, s = this.ctx.settings();
    const t = rec.torrent || (rec.torrent = {});
    const take = n => this._take(n, signal);
    const allowLocal = s.torrentAllowLocal === true || torrent.localAllowed();
    let meta;
    if (t.info) meta = torrent.fromInfo(Buffer.from(t.info, 'base64'));
    else if (torrent.isMagnet(rec.url)) {
      const m = torrent.parseMagnet(rec.url);
      t.trackers = m.trackers;
      meta = await new torrent.Swarm({ infoHash: m.infoHash, trackers: [...m.trackers, ...this._extraTrackers()], signal, maxPeers: 30, take, allowLocal, ...torrentNet(s, this._dht()) }).fetchMetadata();
    } else {
      meta = torrent.parseTorrent(await this._torrentFile(signal));
      t.trackers = meta.trackers;
    }
    t.info = meta.infoBuf.toString('base64');
    t.hash = meta.infoHash.toString('hex');
    t.private = !!meta.private;
    // a public torrent also asks the user's own trackers and the public list; a private one only its own
    t.trackers = [...new Set((t.trackers || []).filter(torrent.validTracker).concat(meta.private ? [] : this._extraTrackers()))];
    rec.resumable = true; rec.probed = true;
    await fsp.mkdir(rec.saveDir, { recursive: true });
    if (!t.started) {
      if (!rec.nameFixed) { rec.fileName = U.sanitizeName(meta.name); this.ctx.categorize && this.ctx.categorize(rec); }
      if (!rec.overwrite && !t.noFolder) rec.fileName = this.ctx.uniqueName(rec.saveDir, rec.fileName, rec.id);
      if (!meta.multi) await fsp.rm(this.partPath, { force: true });
      t.started = true;
    }
    const wanted = this._torrentWanted(meta);
    const storage = this._torrentStorage(meta);
    await storage.open();
    const upload = s.torrentUploadWhileDownloading !== false;
    const sw = new torrent.Swarm({
      infoHash: meta.infoHash, meta, trackers: t.trackers, have: t.have ? Buffer.from(t.have, 'base64') : null,
      wantPieces: torrent.wantedPieces(meta, meta.multi ? wanted : null),
      order: t.sequential ? torrent.orderFor(meta, wanted, t.firstLast !== false) : null,
      signal, take, maxPeers: rec.maxConnections || s.torrentPeers || 50, allowLocal, ...torrentNet(s, this._dht()),
      // uploading while downloading: peers send more to those that send back (tit-for-tat)
      seed: upload, listenPort: upload ? s.torrentListenPort || 0 : undefined,
      takeUp: takeUpFor(s, rec, signal), onUpload: n => { rec.uploaded = (rec.uploaded || 0) + n; },
      onPiece: () => { t.have = sw.haveBitfield().toString('base64'); },
    });
    this._swarm = sw; this._storage = storage;
    const progress = () => { const [done, total] = sw.wantedBytes(); let part = 0; for (const [i, st] of sw.state) if (sw.want[i]) part += st.gotBytes; rec.size = total; rec.bytesDone = Math.min(total, done + part); };
    progress();
    sw.onBytes = n => { this._bytes += n; };
    const tick = setInterval(() => { this.conns = sw.connected; progress(); }, 500);
    try { await sw.download(storage); await storage.sync(); } finally { clearInterval(tick); this.conns = 0; progress(); await storage.close(); this._swarm = null; this._storage = null; }
    if (signal.aborted) return;
    if (!meta.multi) await this._finish();
    else { rec.bytesDone = rec.size; rec.status = 'complete'; rec.completed = Date.now(); rec.error = null; }
    this._startSeeding(meta);
  }

  /**
   * FFmpeg records the stream into the part file (copying the streams, no re-encoding). Live: until Stop, which ends the
   * recording cleanly ('q') and keeps it. Otherwise until the end; a pause starts it again later.
   * Resolves true when there is a file to keep, false when paused.
   */
  async _ffRun(signal) {
    const rec = this.rec, s = this.ctx.settings(), f = rec.ff;
    const ff = require('./video').resolveTool('ffmpeg', s.video && s.video.ffmpegPath);
    if (!ff) throw U.fatal('This stream needs FFmpeg: install it in Options → Video');
    if (!f.ext) { // the container: MPEG-TS for HLS (playable even when cut), Matroska for live DASH, FLV for RTMP, MP4 otherwise
      f.ext = f.from === 'rtmp' ? '.flv' : f.live ? (f.from === 'hls' ? '.ts' : '.mkv') : '.mp4';
      rec.fileName = U.sanitizeName(rec.fileName.replace(/\.(m3u8?|mpd|ts|mp4|flv|mkv)$/i, '') + f.ext);
      if (!rec.overwrite) rec.fileName = this.ctx.uniqueName(rec.saveDir, rec.fileName, rec.id);
    }
    const fmt = { '.ts': 'mpegts', '.mkv': 'matroska', '.flv': 'flv', '.mp4': 'mp4' }[f.ext];
    await fsp.mkdir(rec.saveDir, { recursive: true });
    await fsp.rm(this.partPath, { force: true });
    rec.bytesDone = 0;
    const http = /^https?:/i.test(f.input), h = this._headers();
    const headers = Object.entries(h).filter(([k]) => !/^(user-agent|accept-encoding)$/i.test(k)).map(([k, v]) => k + ': ' + v + '\r\n').join('');
    const args = ['-hide_banner', '-loglevel', 'error', '-y',
      ...(http ? ['-user_agent', h['User-Agent'], ...(headers ? ['-headers', headers] : [])] : []),
      ...(http && f.live ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '10'] : []),
      '-i', f.input, '-map', '0', '-c', 'copy', '-f', fmt, ...(fmt === 'mp4' ? ['-movflags', '+faststart'] : []),
      '-progress', 'pipe:1', '-nostats', this.partPath];
    const child = spawn(ff[0], [...ff.slice(1), ...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '', last = 0, quitting = false;
    child.stderr.on('data', d => { err = (err + d).slice(-4000); });
    child.stdin.on('error', () => {});
    let buf = '';
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        const m = /^total_size=(\d+)/.exec(line);
        if (m) { const n = +m[1]; if (n > last) { this._bytes += n - last; last = n; rec.bytesDone = n; } }
        const t = /^out_time_us=(\d+)/.exec(line);
        if (t) rec.recordedSeconds = Math.floor(+t[1] / 1e6);
      }
    });
    const onAbort = () => {
      if (f.live && !this._fatal) { quitting = true; try { child.stdin.write('q'); } catch { /* gone */ } setTimeout(() => child.kill(), 15000).unref(); } // a clean end: the file stays playable
      else child.kill();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    let missing = false;
    const code = await new Promise(resolve => { child.on('error', e => { missing = e.code === 'ENOENT'; err = e.message; resolve(-1); }); child.on('close', c => resolve(c)); });
    if (missing) throw U.fatal('This stream needs FFmpeg: install it in Options → Video (the FFmpeg set there was not found)');
    signal.removeEventListener('abort', onAbort);
    if (quitting) { rec.keptPartial = true; rec.warning = 'Live recording stopped by you and kept'; return fs.existsSync(this.partPath); }
    if (signal.aborted) return false;
    if (code !== 0) throw U.fatal('FFmpeg could not record the stream: ' + (err.trim().split(/\r?\n/).pop() || 'exit code ' + code));
    if (f.live) rec.warning = 'The live stream ended: the recording is complete';
    return true;
  }

  /** The Mainline DHT client, unless switched off in the options. */
  _dht() { return this.ctx.settings().torrentDht === false ? null : torrent.getDht(); }

  /** A torrent's details: files (ticked, how much is here), peers, trackers, pieces, sharing. */
  torrentInfo() {
    const rec = this.rec, t = rec.torrent || {}, meta = this._torrentMeta();
    const sw = this._swarm || (this._seed && this._seed.swarm) || null;
    const live = sw && sw.meta ? sw.info() : null;
    const out = {
      hash: t.hash || null, private: !!t.private, sequential: !!t.sequential, firstLast: t.firstLast !== false, noFolder: !!t.noFolder,
      running: !!this._swarm, seeding: !!this._seed, uploaded: rec.uploaded || 0, seededMs: (t.seededMs || 0) + (this._seed ? Date.now() - this._seed.since : 0),
      ratio: rec.size ? (rec.uploaded || 0) / rec.size : 0, files: [], peers: live ? live.peers : [], known: live ? live.known : 0,
      trackers: live ? live.trackers : (t.trackers || []).map(url => ({ url, status: 'waiting', peers: 0, error: '' })),
      pieces: '', partial: live ? live.partial : [], n: 0, magnet: t.hash ? torrent.magnetOf(t.hash, meta ? meta.name : rec.fileName, t.trackers || []) : rec.url,
    };
    if (!meta) return out;
    const n = Math.ceil(meta.total / meta.pieceLength), wanted = this._torrentWanted(meta);
    const have = live ? Buffer.from(live.pieces, 'base64') : t.have ? Buffer.from(t.have, 'base64') : Buffer.alloc(Math.ceil(n / 8));
    const has = i => rec.status === 'complete' && !meta.multi ? true : !!(have[i >> 3] & (0x80 >> (i & 7)));
    out.n = n; out.pieces = have.toString('base64'); out.pieceLength = meta.pieceLength; out.total = meta.total; out.name = meta.name;
    out.files = meta.files.map((f, i) => {
      const a = Math.floor(f.offset / meta.pieceLength), b = f.length ? Math.floor((f.offset + f.length - 1) / meta.pieceLength) : a - 1;
      let got = 0; for (let p = a; p <= b; p++) if (has(p)) got++;
      return { path: f.path.join('/'), size: f.length, wanted: wanted[i], done: b >= a ? got / (b - a + 1) : 1 };
    });
    return out;
  }

  /**
   * Change a torrent's choices: which files (`wanted`, one flag per file), download in order, first and last pieces
   * first. A running torrent takes them at once; one that needs a file it has not made yet starts again for it.
   */
  async setTorrentOptions({ wanted, sequential, firstLast } = {}) {
    const rec = this.rec, t = rec.torrent || (rec.torrent = {});
    const meta = this._torrentMeta();
    let grew = false;
    if (Array.isArray(wanted) && meta && meta.multi) {
      const w = meta.files.map((f, i) => !!wanted[i]);
      if (!w.some(Boolean)) throw Object.assign(new Error('Keep at least one file ticked'), { status: 400 });
      const before = this._torrentWanted(meta);
      grew = w.some((x, i) => x && !before[i]);
      t.wanted = w;
    }
    if (sequential !== undefined) t.sequential = !!sequential;
    if (firstLast !== undefined) t.firstLast = !!firstLast;
    const sw = this._swarm;
    if (sw && meta) {
      if (grew) { await this.stop(); this.start(); } // a newly ticked file is made and filled in when the torrent opens its files
      else {
        const w = this._torrentWanted(meta);
        sw.setWanted(torrent.wantedPieces(meta, meta.multi ? w : null));
        sw.setOrder(t.sequential ? torrent.orderFor(meta, w, t.firstLast !== false) : null);
      }
    } else if (grew && rec.status === 'complete' && meta) { // a finished torrent got a file back: it waits stopped until resumed
      rec.status = 'paused'; rec.completed = null;
    }
    this.emit('state');
  }

  /** Ask the trackers and the DHT for peers now (a running or sharing torrent). */
  reannounce() {
    const sw = this._swarm || (this._seed && this._seed.swarm);
    if (!sw) throw Object.assign(new Error('The torrent is not running'), { status: 409 });
    return sw.reannounce();
  }

  /** Add trackers: http, https or udp, never one on this computer or the local network. -> { added, refused } */
  async addTrackers(list) {
    const rec = this.rec, t = rec.torrent || (rec.torrent = {});
    const allowLocal = this.ctx.settings().torrentAllowLocal === true || torrent.localAllowed();
    const added = [], refused = [];
    for (const raw of list.map(x => String(x).trim()).filter(Boolean)) {
      if (!torrent.validTracker(raw)) { refused.push({ url: raw, why: 'not an http, https or udp tracker address' }); continue; }
      if (!allowLocal && await torrent.trackerIsLocal(raw)) { refused.push({ url: raw, why: 'on this computer or the local network: never contacted' }); continue; }
      if (!(t.trackers || []).includes(raw) && !added.includes(raw)) added.push(raw);
    }
    t.trackers = [...(t.trackers || []), ...added];
    const sw = this._swarm || (this._seed && this._seed.swarm);
    if (sw && added.length) sw.addTrackers(added);
    this.emit('state');
    return { added: added.length, refused };
  }

  /**
   * Recheck files: read every piece back and check it. A running torrent goes on afterwards and fetches what is missing;
   * a finished one with a damaged or missing piece becomes stopped, and resuming it fetches the piece again.
   */
  async recheckTorrent() {
    const rec = this.rec, t = rec.torrent || {};
    const meta = this._torrentMeta();
    if (!meta) throw Object.assign(new Error('The torrent has no file list yet'), { status: 409 });
    if (this._recheck) return this._recheck;
    const wasRunning = this.running;
    this._recheck = (async () => {
      await this.stopSeeding();
      if (wasRunning) await this.stop();
      const storage = this._torrentStorage(meta, { readOnly: true });
      const n = Math.ceil(meta.total / meta.pieceLength);
      let have;
      try {
        storage.readOnly = false; // open without creating anything: files that are missing read as zeros
        storage.handles = [];
        for (const [fi, f] of meta.files.entries()) {
          const p = storage.target(f);
          storage.handles.push(storage.wanted[fi] && fs.existsSync(p) ? await fsp.open(p, 'r') : null);
        }
        rec.recheck = 0; this.emit('state');
        have = await torrent.recheck(meta, storage, (i, total) => { rec.recheck = i / total; this.emit('state'); });
      } finally { await storage.close(); rec.recheck = undefined; }
      t.have = have.toString('base64');
      const want = torrent.wantedPieces(meta, meta.multi ? this._torrentWanted(meta) : null);
      let missing = 0, got = 0;
      for (let i = 0; i < n; i++) if (want[i]) { if (have[i >> 3] & (0x80 >> (i & 7))) got++; else missing++; }
      if (rec.status === 'complete' && missing) {
        if (!meta.multi && fs.existsSync(this.destPath)) await fsp.rename(this.destPath, this.partPath); // back to a part file: resuming fetches the damaged pieces
        rec.status = 'paused'; rec.completed = null;
      }
      rec.warning = missing ? `Recheck: ${missing} piece(s) missing or damaged, ${got} good` : `Recheck: all ${got} piece(s) are good`;
      this.emit('state');
      if (wasRunning && missing) this.start();
      return { good: got, missing };
    })().finally(() => { this._recheck = null; });
    return this._recheck;
  }

  /**
   * Keep sharing a finished torrent (Options > torrents): until it has sent `torrentSeedRatio` times its size, or has been
   * shared `torrentSeedMinutes` minutes over all its runs, whichever comes first (with neither set, it is not shared).
   * The files are opened read-only, so nothing the user changes can be damaged; a changed or moved file just ends sharing.
   */
  async _startSeeding(meta) {
    const s = this.ctx.settings(), rec = this.rec, t = rec.torrent || {};
    const minutes = +s.torrentSeedMinutes || 0, ratio = +s.torrentSeedRatio || 0;
    if ((minutes <= 0 && ratio <= 0) || this._seed || rec.status !== 'complete') return;
    const spent = t.seededMs || 0;
    if (minutes > 0 && spent >= minutes * 60000) return;
    if (ratio > 0 && (rec.uploaded || 0) >= ratio * (rec.size || meta.total)) return;
    const storage = this._torrentStorage(meta, { readOnly: true });
    try { await storage.open(); } catch { return; }
    const ctl = new AbortController();
    let ratioHit = false;
    const n = Math.ceil(meta.total / meta.pieceLength);
    const allFiles = !meta.multi || this._torrentWanted(meta).every(Boolean);
    const sw = new torrent.Swarm({
      infoHash: meta.infoHash, meta, trackers: t.trackers || [], have: allFiles || !t.have ? Buffer.alloc(Math.ceil(n / 8), 0xff) : Buffer.from(t.have, 'base64'),
      signal: ctl.signal, maxPeers: s.torrentPeers || 50, seed: true, listenPort: s.torrentListenPort || 0,
      allowLocal: s.torrentAllowLocal === true || torrent.localAllowed(), ...torrentNet(s, this._dht()),
      takeUp: takeUpFor(s, rec, ctl.signal),
      onUpload: n2 => {
        rec.uploaded = (rec.uploaded || 0) + n2;
        if (ratio > 0 && !ratioHit && rec.uploaded >= ratio * (rec.size || meta.total)) {
          ratioHit = true;
          rec.warning = `Shared up to a ratio of ${ratio.toFixed(2)}: sharing stopped`;
          setTimeout(() => ctl.abort(), 3000).unref(); // a moment for the blocks already sent to arrive (closing at once drops them)
        }
      },
    });
    const ms = minutes > 0 ? Math.min(minutes * 60000 - spent, 2 ** 31 - 1) : 20 * 24 * 3600 * 1000; // a timer holds at most ~24.8 days
    rec.seedUntil = minutes > 0 ? Date.now() + ms : 0;
    const since = Date.now();
    this._seed = {
      swarm: sw, since, stop: () => ctl.abort(),
      done: sw.seedFor(storage, ms).catch(() => {}).then(() => storage.close()).finally(() => { t.seededMs = (t.seededMs || 0) + (Date.now() - since); rec.seedUntil = 0; this._seed = null; this.emit('state'); }),
    };
    this.emit('state');
  }

  async stopSeeding() {
    const sd = this._seed;
    if (sd) { sd.stop(); await sd.done; }
  }

  // ---- DASH (.mpd): each track (video, audio) is downloaded like an HLS playlist, then merged ----
  async _dashRun(signal) {
    const rec = this.rec;
    if (!rec.dash) {
      const xml = (await hls.fetchBuf(rec.url, this._hlsCtx(signal))).toString('utf8');
      const tracks = dash.parseMpd(xml, rec.url);
      rec.dash = {
        done: 0,
        tracks: tracks.map(t => ({
          kind: t.kind, ext: t.ext, bandwidth: t.bandwidth, estBytes: Math.round((t.bandwidth * t.seconds) / 8), map: t.init,
          segments: t.segments.map(s => ({ u: s.u, r: s.r || null, k: -1, seq: 0 })), keys: [], next: 0, bytes: 0,
        })),
      };
      if (!rec.nameFixed) {
        const base = U.nameFromUrl(rec.url).replace(/\.mpd$/i, '') || 'stream';
        rec.fileName = U.sanitizeName(base + (tracks.some(t => t.kind === 'video') ? '.mp4' : tracks[0].ext));
        this.ctx.categorize && this.ctx.categorize(rec);
      }
    }
    rec.resumable = true;
    await fsp.mkdir(rec.saveDir, { recursive: true });
    if (rec.dash.tracks.every(t => t.next === 0 && t.bytes === 0)) {
      rec.fileName = this.ctx.uniqueName(rec.saveDir, rec.fileName, rec.id);
      await this.cleanup();
    }
    for (let i = rec.dash.done; i < rec.dash.tracks.length && !signal.aborted && !this._fatal; i++) {
      const t = rec.dash.tracks[i], p = this.partPath + '.t' + i;
      const fh = await fsp.open(p, fs.existsSync(p) ? 'r+' : 'w+');
      try { await fh.truncate(t.bytes); await this._segmentLoop(t, fh, signal); await fh.sync(); } finally { await fh.close(); }
      if (!signal.aborted && !this._fatal) rec.dash.done = i + 1;
    }
  }

  _mux(video, audio, out, format = 'mp4') {
    const s = this.ctx.settings();
    const cmd = require('./video').resolveTool('ffmpeg', s.video && s.video.ffmpegPath) || [].concat(s.ffmpeg || 'ffmpeg');
    return new Promise(resolve => {
      require('child_process').execFile(cmd[0], [...cmd.slice(1), '-y', '-i', video, '-i', audio, '-map', '0', '-map', '1', '-c', 'copy', '-f', format, out], { windowsHide: true, timeout: 600000 }, err => {
        if (!err) return resolve({ ok: true });
        resolve({ ok: false, reason: err.code === 'ENOENT'
          ? 'ffmpeg was not found: video and audio were saved as separate files (install ffmpeg, or set "ffmpeg" in the settings, to merge them)'
          : 'ffmpeg failed (' + String(err.message).split('\n')[0].slice(0, 160) + '): video and audio were saved as separate files' });
      });
    });
  }

  /**
   * A live DASH stream: from the live edge, each new segment of the best video and audio as soon as the manifest's clock
   * says it exists (number templates) or the re-read manifest lists it (timelines). Stop ends it; the tracks are joined
   * into one Matroska file (FFmpeg) or kept as they are. Resolves true when there is a recording to keep.
   */
  async _dashLiveRun(signal) {
    const rec = this.rec;
    const part = i => this.partPath + '.t' + i;
    const wait = ms => new Promise(r => { if (signal.aborted) return r(); const t = setTimeout(r, Math.max(0, ms)); signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
    const read = async () => dash.liveInfo((await hls.fetchBuf(rec.url, this._hlsCtx(signal))).toString('utf8'), rec.url);
    let info = await read();
    if (!info.dynamic) { rec.kind = 'dash'; rec.warning = ''; this._retryCorrupt = true; return false; } // it ended meanwhile: a normal download
    if (!rec.nameFixed) rec.fileName = U.sanitizeName((U.nameFromUrl(rec.url).replace(/\.mpd$/i, '') || 'live') + (info.tracks.length > 1 || info.tracks[0].kind === 'video' ? '.mkv' : info.tracks[0].ext));
    if (!rec.overwrite) rec.fileName = this.ctx.uniqueName(rec.saveDir, rec.fileName, rec.id);
    await fsp.mkdir(rec.saveDir, { recursive: true });
    rec.bytesDone = 0;
    const got = info.tracks.map(() => 0);
    const add = (i, n) => { got[i] += n; rec.bytesDone += n; this._bytes += n; };
    const files = [];
    for (let i = 0; i < info.tracks.length; i++) {
      await fsp.rm(part(i), { force: true });
      files.push(await fsp.open(part(i), 'w'));
      const init = dash.liveInitUrl(info.tracks[i]);
      if (init) { const b = await hls.fetchBuf(init, this._hlsCtx(signal)); await files[i].write(b); add(i, b.length); }
    }
    let ended = false;
    // the manifest is read again (timelines grow there; the stream may end)
    const refresh = (async () => {
      const every = Math.min(10, Math.max(1, info.update || 2)) * 1000;
      while (!signal.aborted && !ended) {
        await wait(every);
        if (signal.aborted || ended) break;
        try {
          const next = await read();
          if (next.periodId === info.periodId) next.tracks.forEach((t, i) => { if (info.tracks[i] && t.timeline) Object.assign(info.tracks[i], { timeline: t.timeline, startNumber: t.startNumber, pto: t.pto }); }); // the window moves: its first number moves with it
          if (!next.dynamic) ended = true;
        } catch { /* a missed refresh: the next one */ }
      }
    })();
    const recordTrack = async i => {
      const tr = info.tracks[i];
      let n = tr.timeline ? null : dash.liveEdgeNumber(info, tr, Date.now());
      let lastTime = tr.timeline && tr.timeline.length ? tr.timeline[Math.max(0, tr.timeline.length - 2)].t - 1 : -1;
      let failures = 0, since = 0;
      while (!signal.aborted && !ended) {
        let url, ready = Date.now(), dur = 2000;
        if (tr.timeline) {
          const idx = tr.timeline.findIndex(s => s.t > lastTime);
          if (idx < 0) { await wait(500); continue; } // not listed yet: the next refresh
          const s = tr.timeline[idx];
          url = dash.liveUrl(tr, { Time: s.t, Number: tr.startNumber + idx });
          dur = (s.d / tr.timescale) * 1000;
          lastTime = s.t;
        } else {
          ready = dash.liveReadyAt(info, tr, n);
          dur = (tr.duration / tr.timescale) * 1000;
          if (ready > Date.now()) { await wait(ready - Date.now() + 50); if (signal.aborted) break; }
          url = dash.liveUrl(tr, { Number: n, Time: Math.round((n - tr.startNumber) * tr.duration + tr.pto) });
        }
        try {
          const b = await hls.fetchBuf(url, this._hlsCtx(signal));
          await files[i].write(b); add(i, b.length);
          failures = 0; since = 0;
          if (!tr.timeline) n++;
        } catch (e) {
          if (signal.aborted) break;
          if (tr.timeline) { lastTime = lastTime - 1; await wait(1000); } // tried again
          else if (e.status === 404 && Date.now() - ready > Math.max(5000, 3 * dur)) { n++; since++; if (since > 5) n = dash.liveEdgeNumber(info, tr, Date.now()); } // a gap, or fallen behind: on to the live edge
          else await wait(Math.min(1000, dur / 2));
          if (++failures > 60) throw U.fatal('The live stream stopped answering: ' + e.message);
        }
      }
    };
    try { await Promise.all(info.tracks.map((t, i) => recordTrack(i))); } finally { ended = true; await refresh.catch(() => {}); for (const f of files) await f.close().catch(() => {}); }
    if (got.every(n => !n)) return false;
    // the recording: tracks joined into one Matroska file, or the single track as it is
    if (info.tracks.length === 1) await fsp.rename(part(0), this.partPath);
    else {
      const vi = info.tracks.findIndex(t => t.kind === 'video'), ai = info.tracks.findIndex(t => t.kind === 'audio');
      const r = await this._mux(part(vi), part(ai), this.partPath + '.mux', 'matroska');
      if (r.ok) { await fsp.rename(this.partPath + '.mux', this.partPath); for (let i = 0; i < info.tracks.length; i++) await fsp.rm(part(i), { force: true }); }
      else { // no FFmpeg: the video track is the file, the audio track sits next to it
        await fsp.rename(part(vi), this.partPath);
        const aName = this.ctx.uniqueName(rec.saveDir, rec.fileName.replace(/\.[^.]+$/, '') + '.audio' + info.tracks[ai].ext, rec.id);
        await fsp.rename(part(ai), path.join(rec.saveDir, aName)); rec.extraFiles = [aName];
        rec.fileName = rec.fileName.replace(/\.[^.]+$/, '') + info.tracks[vi].ext;
      }
    }
    rec.keptPartial = true;
    rec.warning = ended && !signal.aborted ? 'The live stream ended: the recording is complete' : 'Live recording stopped by you and kept';
    return true;
  }

  async _dashFinish() {
    const rec = this.rec, tr = rec.dash.tracks, part = i => this.partPath + '.t' + i;
    if (tr.length === 1) { await fsp.rename(part(0), this.partPath); return this._finish(); }
    const vi = tr.findIndex(t => t.kind === 'video'), ai = tr.findIndex(t => t.kind === 'audio');
    const muxed = this.partPath + '.mux';
    const r = await this._mux(part(vi), part(ai), muxed);
    if (r.ok) {
      await fsp.rename(muxed, this.partPath);
      await fsp.rm(part(vi), { force: true }); await fsp.rm(part(ai), { force: true });
      return this._finish();
    }
    // keep both tracks as separate files next to each other
    const base = rec.fileName.replace(/\.[^.]+$/, '');
    const vName = this.ctx.uniqueName(rec.saveDir, base + '.video' + tr[vi].ext, rec.id);
    const aName = this.ctx.uniqueName(rec.saveDir, base + '.audio' + tr[ai].ext, rec.id);
    await fsp.rename(part(vi), path.join(rec.saveDir, vName));
    await fsp.rename(part(ai), path.join(rec.saveDir, aName));
    await fsp.rm(muxed, { force: true });
    rec.fileName = vName;
    rec.size = (await fsp.stat(path.join(rec.saveDir, vName))).size;
    rec.extraFiles = [aName];
    rec.warning = r.reason;
    rec.dash = undefined; rec.segments = []; rec.bytesDone = rec.size;
    rec.status = 'complete'; rec.completed = Date.now(); rec.error = null;
  }

  /** "Set file creation date as provided by the server" (Last-Modified / FTP MDTM). */
  async _applyServerDate(dest) {
    const lm = this.rec.lastModified;
    if (!lm) return;
    let d = new Date(lm);
    const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/.exec(lm); // FTP MDTM: YYYYMMDDHHMMSS
    if (m) d = new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
    if (!isNaN(d)) await fsp.utimes(dest, new Date(), d).catch(() => {});
  }

  async _finish() {
    const rec = this.rec;
    const real = (await fsp.stat(this.partPath)).size;
    if (rec.size != null && real !== rec.size) throw new Error(`Size mismatch (${real}/${rec.size})`);
    if (rec.sparse) { await setSparse(this.partPath, false); rec.sparse = undefined; } // every byte is written now: a normal file again
    rec.verified = undefined;
    if (rec.checksum && !rec.keptPartial) { // a stream kept where it was stopped is not the whole file: no checksum can be for it
      const ck = rec.checksum;
      const got = await checksum.hashFile(this.partPath, ck.type);
      if (got === ck.value) rec.verified = ck.type;
      else if (ck.origin === 'server') rec.warning = `The server announced a ${ck.type.toUpperCase()} checksum the file does not match (servers sometimes announce the hash of what they store, not of what they send)`;
      else {
        // the downloaded data is wrong (bad mirror, damaged on the way): start again from scratch next time
        await fsp.rm(this.partPath, { force: true }).catch(() => {});
        rec.segments = []; rec.bytesDone = 0;
        const from = ck.origin === 'metalink' ? 'the Metalink' : ck.origin === 'published' ? 'the site' : 'you';
        throw U.fatal(`Checksum mismatch (${ck.type.toUpperCase()}): the file is not the one ${from} described`);
      }
    }
    let dest = this.destPath;
    if (rec.overwrite) await fsp.rm(dest, { force: true });
    if (fs.existsSync(dest)) { rec.fileName = this.ctx.uniqueName(rec.saveDir, rec.fileName, rec.id); dest = this.destPath; }
    try { await fsp.rename(this.partPath, dest); } catch (e) {
      if (e.code !== 'EXDEV') throw e;
      await fsp.copyFile(this.partPath, dest); await fsp.rm(this.partPath, { force: true }); // temp dir on another drive
    }
    if (this.ctx.settings().setFileDate) await this._applyServerDate(dest);
    rec.size = real;
    rec.segments = [];
    rec.hls = undefined;
    rec.dash = undefined;
    if (rec.speedLimit && !rec.rememberLimit) { rec.speedLimit = 0; this.own.configure({ speedLimit: 0 }); }
    rec.bytesDone = real;
    rec.status = 'complete';
    rec.completed = Date.now();
    rec.error = null;
  }
}

/** ".part" style extension for unfinished files: a dot and up to 16 letters, digits, "-" or "_"; anything else gives the default. */
function sanitizePartExt(x) {
  const e = String(x == null ? '' : x).trim();
  return /^\.[A-Za-z0-9_-]{1,16}$/.test(e) ? e : '.part';
}

/** The server a download talks to (host and port), for the learned connection limits. */
/** Up to `max` bytes of a response as text; the rest is not read. */
function readText(res, max) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    res.on('data', d => { chunks.push(d); n += d.length; if (n >= max) { res.destroy(); resolve(Buffer.concat(chunks).toString('utf8')); } });
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject); res.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function hostOf(url) { try { return new URL(url).host.toLowerCase(); } catch { return ''; } }

function httpError(sc) {
  const e = new Error(`HTTP ${sc}`);
  e.fatal = sc >= 400 && sc < 500 && sc !== 408 && sc !== 429;
  return e;
}

module.exports = { Download, sanitizePartExt, torrentNet };
