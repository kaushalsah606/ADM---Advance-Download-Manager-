'use strict';
// Custom DNS (Options > Connection > DNS): the system's resolver (default), or Cloudflare, Google, Quad9, AdGuard, NextDNS
// (with its configuration ID) or your own server, over HTTPS (RFC 8484, default), TLS (RFC 7858) or plain DNS (UDP, TCP when
// the answer is too long). The well-known resolvers are reached at their fixed IP addresses (with their TLS names), so no
// lookup is needed to find them. Answers are kept for their TTL; CNAME chains are followed; on failure the system's resolver
// can be asked instead. Names in the hosts file, localhost and IP addresses always stay with the system.
const dgram = require('dgram');
const net = require('net');
const tls = require('tls');
const http2 = require('http2');
const fs = require('fs');
const path = require('path');
const sysDns = require('dns');

const PROVIDERS = {
  cloudflare: { name: 'Cloudflare', doh: 'https://cloudflare-dns.com/dns-query', ip: '1.1.1.1', tlsName: 'cloudflare-dns.com' },
  google: { name: 'Google', doh: 'https://dns.google/dns-query', ip: '8.8.8.8', tlsName: 'dns.google' },
  quad9: { name: 'Quad9', doh: 'https://dns.quad9.net/dns-query', ip: '9.9.9.9', tlsName: 'dns.quad9.net' },
  adguard: { name: 'AdGuard', doh: 'https://dns.adguard-dns.com/dns-query', ip: '94.140.14.14', tlsName: 'dns.adguard-dns.com' },
  nextdns: { name: 'NextDNS', doh: 'https://dns.nextdns.io/{id}', ip: '45.90.28.0', tlsName: '{id}.dns.nextdns.io' },
};
const TYPE = { A: 1, CNAME: 5, AAAA: 28 };

// ---------------------------------------------------------------- wire format (RFC 1035)
function encodeQuery(name, type, id = Math.floor(Math.random() * 65536)) {
  const labels = String(name).replace(/\.$/, '').split('.');
  if (labels.some(l => !l || Buffer.byteLength(l) > 63)) throw new Error('Not a host name: ' + name);
  const q = Buffer.concat([...labels.map(l => Buffer.concat([Buffer.from([Buffer.byteLength(l)]), Buffer.from(l)])), Buffer.from([0])]);
  const h = Buffer.alloc(12); h.writeUInt16BE(id, 0); h.writeUInt16BE(0x0100, 2); h.writeUInt16BE(1, 4); // recursion desired, one question
  const t = Buffer.alloc(4); t.writeUInt16BE(type, 0); t.writeUInt16BE(1, 2); // class IN
  return Buffer.concat([h, q, t]);
}
function readName(buf, off, depth = 0) {
  const parts = [];
  for (let jumps = 0; ;) {
    if (off >= buf.length) throw new Error('Bad DNS answer');
    const len = buf[off];
    if (len === 0) return { name: parts.join('.'), next: off + 1 };
    if ((len & 0xc0) === 0xc0) { // a pointer to an earlier name
      if (++jumps > 20 || depth > 5) throw new Error('Bad DNS answer');
      const ptr = ((len & 0x3f) << 8) | buf[off + 1];
      const r = readName(buf, ptr, depth + 1);
      parts.push(r.name);
      return { name: parts.filter(Boolean).join('.'), next: off + 2 };
    }
    parts.push(buf.subarray(off + 1, off + 1 + len).toString('latin1'));
    off += 1 + len;
  }
}
/** An answer -> { rcode, tc, records: [{ name, type, ttl, data }] } (A / AAAA as text, CNAME as a name). */
function decodeAnswer(buf) {
  if (buf.length < 12) throw new Error('Bad DNS answer');
  const flags = buf.readUInt16BE(2), qd = buf.readUInt16BE(4), an = buf.readUInt16BE(6);
  let off = 12;
  for (let i = 0; i < qd; i++) off = readName(buf, off).next + 4;
  const records = [];
  for (let i = 0; i < an; i++) {
    const n = readName(buf, off); off = n.next;
    const type = buf.readUInt16BE(off), ttl = buf.readUInt32BE(off + 4), len = buf.readUInt16BE(off + 8); off += 10;
    const rd = buf.subarray(off, off + len);
    let data = null;
    if (type === TYPE.A && len === 4) data = [...rd].join('.');
    else if (type === TYPE.AAAA && len === 16) data = Array.from({ length: 8 }, (_, k) => rd.readUInt16BE(k * 2).toString(16)).join(':').replace(/(^|:)0(:0)+(:|$)/, '::');
    else if (type === TYPE.CNAME) data = readName(buf, off).name;
    records.push({ name: n.name.toLowerCase(), type, ttl, data });
    off += len;
  }
  return { rcode: flags & 0xf, tc: !!(flags & 0x0200), records };
}

// ---------------------------------------------------------------- transports
// DNS-over-HTTPS over HTTP/2 (some servers, such as Quad9's, speak nothing else); one connection per server is kept open
const h2sessions = new Map();
function h2session(server) {
  const u = new URL(server.doh);
  const key = (server.ip || u.hostname) + '|' + u.host;
  let s = h2sessions.get(key);
  if (s && !s.closed && !s.destroyed) return s;
  s = http2.connect(`https://${u.host}`, { servername: u.hostname, ...(server.ca ? { ca: server.ca } : {}), ...(server.ip ? { lookup: (h, o, cb) => (o && o.all ? cb(null, [{ address: server.ip, family: net.isIP(server.ip) }]) : cb(null, server.ip, net.isIP(server.ip))) } : {}) });
  s.on('error', () => {}); s.on('close', () => { if (h2sessions.get(key) === s) h2sessions.delete(key); });
  s.setTimeout(60000, () => s.close()); // idle: closed after a minute
  s.unref();
  h2sessions.set(key, s);
  return s;
}
function viaHttps(server, query, timeout) {
  return new Promise((resolve, reject) => {
    const u = new URL(server.doh);
    let s;
    try { s = h2session(server); } catch (e) { return reject(e); }
    const req = s.request({ ':method': 'POST', ':path': u.pathname + u.search, 'content-type': 'application/dns-message', accept: 'application/dns-message', 'content-length': query.length });
    const t = setTimeout(() => { req.close(); reject(new Error('The DNS server did not answer')); }, timeout);
    let status = 0; const chunks = [];
    req.on('response', h => { status = h[':status']; });
    req.on('data', d => chunks.push(d));
    req.on('end', () => { clearTimeout(t); status === 200 ? resolve(Buffer.concat(chunks)) : reject(new Error('DNS-over-HTTPS server answered HTTP ' + status)); });
    req.on('error', e => { clearTimeout(t); reject(e); });
    req.end(query);
  });
}
function viaStream(connect, query, timeout) { // TCP / TLS: two-byte length, then the message
  return new Promise((resolve, reject) => {
    const s = connect();
    let buf = Buffer.alloc(0);
    const t = setTimeout(() => s.destroy(new Error('The DNS server did not answer')), timeout);
    s.on('data', d => { buf = Buffer.concat([buf, d]); if (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) { clearTimeout(t); s.end(); resolve(buf.subarray(2, 2 + buf.readUInt16BE(0))); } });
    s.on('error', e => { clearTimeout(t); reject(e); });
    const len = Buffer.alloc(2); len.writeUInt16BE(query.length);
    s.write(Buffer.concat([len, query]));
  });
}
function viaUdp(server, query, timeout) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket(net.isIPv6(server.host) ? 'udp6' : 'udp4');
    const t = setTimeout(() => { sock.close(); reject(new Error('The DNS server did not answer')); }, timeout);
    sock.on('message', m => { clearTimeout(t); sock.close(); resolve(m); });
    sock.on('error', e => { clearTimeout(t); try { sock.close(); } catch { /* closed */ } reject(e); });
    sock.send(query, server.port, server.host);
  });
}

/** settings.dns -> where and how to ask: { kind, doh | host, port, tlsName, ip } or null for the system's resolver. */
function serverOf(cfg) {
  const c = cfg || {};
  if (!c.provider || c.provider === 'system') return null;
  const transport = ['https', 'tls', 'plain'].includes(c.transport) ? c.transport : 'https';
  if (c.provider === 'custom') {
    const v = String(c.custom || '').trim();
    if (!v) return null;
    if (transport === 'https') { const u = new URL(/^https:\/\//i.test(v) ? v : 'https://' + v + '/dns-query'); return { transport, doh: u.href, ip: net.isIP(u.hostname) ? u.hostname : null }; }
    const m = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(v);
    const host = m ? m[1] : v;
    return { transport, host, port: +(m && m[2]) || (transport === 'tls' ? 853 : 53), tlsName: net.isIP(host) ? undefined : host };
  }
  const p = PROVIDERS[c.provider];
  if (!p) return null;
  const id = String(c.nextdnsId || '').trim().replace(/[^A-Za-z0-9]/g, '');
  if (c.provider === 'nextdns' && !id) throw new Error('NextDNS needs your configuration ID (Options > Connection > DNS)');
  const fill = s => s.replace('{id}', id);
  if (transport === 'https') return { transport, doh: fill(p.doh), ip: c.provider === 'nextdns' ? null : p.ip };
  return { transport, host: p.ip, port: transport === 'tls' ? 853 : 53, tlsName: fill(p.tlsName) };
}

async function ask(server, name, type, timeout) {
  const q = encodeQuery(name, type);
  let raw;
  if (server.transport === 'https') raw = await viaHttps(server, q, timeout);
  else if (server.transport === 'tls') raw = await viaStream(() => tls.connect({ host: server.host, port: server.port, servername: server.tlsName, minVersion: 'TLSv1.2', ...(server.ca ? { ca: server.ca } : {}) }), q, timeout);
  else { raw = await viaUdp(server, q, timeout); if (decodeAnswer(raw).tc) raw = await viaStream(() => net.connect({ host: server.host, port: server.port }), q, timeout); }
  return decodeAnswer(raw);
}

// ---------------------------------------------------------------- the hosts file stays with the system
let hostsNames = null;
function inHostsFile(host) {
  if (!hostsNames) {
    hostsNames = new Set();
    const file = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts') : '/etc/hosts';
    try { for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) { const parts = line.replace(/#.*/, '').trim().split(/\s+/); for (const n of parts.slice(1)) hostsNames.add(n.toLowerCase()); } } catch { /* none */ }
  }
  return hostsNames.has(String(host).toLowerCase());
}

/** A resolver for one configuration: resolve(host) -> [{ address, family }], and lookup() for net / http / https. */
class Resolver {
  constructor(cfg, { timeout = 5000, ca } = {}) { this.cfg = cfg || {}; this.timeout = timeout; this.cache = new Map(); this.server = serverOf(this.cfg); if (this.server && ca) this.server.ca = ca; } // ca: tests only (a local server's certificate)
  get active() { return !!this.server; }

  async resolve(host) {
    host = String(host).toLowerCase().replace(/\.$/, '');
    if (net.isIP(host)) return [{ address: host, family: net.isIP(host) }];
    if (!this.server || host === 'localhost' || host.endsWith('.localhost') || !host.includes('.') || inHostsFile(host)) return system(host);
    const hit = this.cache.get(host);
    if (hit && hit.until > Date.now()) return hit.list;
    try {
      const list = await this._resolve(host);
      if (!list.length) throw Object.assign(new Error(`The DNS server knows no address for ${host}`), { code: 'ENOTFOUND' });
      return list;
    } catch (e) {
      if (this.cfg.fallback !== false && e.code !== 'ENOTFOUND') return system(host); // the custom server is unreachable: the system's resolver instead
      throw e;
    }
  }

  async _resolve(host) {
    const out = [];
    let ttl = 3600;
    for (const type of [TYPE.A, TYPE.AAAA]) {
      let name = host;
      for (let hops = 0; hops < 8; hops++) { // follow CNAMEs (most servers put the whole chain in the answer)
        const a = await ask(this.server, name, type, this.timeout);
        if (a.rcode === 3) { if (type === TYPE.A) throw Object.assign(new Error(`${host} does not exist (DNS)`), { code: 'ENOTFOUND' }); break; }
        if (a.rcode !== 0) throw new Error('The DNS server answered with error ' + a.rcode);
        const direct = a.records.filter(r => r.type === type && r.data);
        if (direct.length) { for (const r of direct) { out.push({ address: r.data, family: type === TYPE.A ? 4 : 6 }); ttl = Math.min(ttl, r.ttl); } break; }
        const c = a.records.find(r => r.type === TYPE.CNAME && r.data);
        if (!c) break;
        name = c.data;
      }
    }
    if (out.length) this.cache.set(host, { list: out, until: Date.now() + Math.max(30, Math.min(ttl, 3600)) * 1000 });
    if (this.cache.size > 2000) this.cache.delete(this.cache.keys().next().value);
    return out;
  }

  /** A dns.lookup replacement for net.connect / http.request ({ lookup }). */
  lookup() {
    return (hostname, options, cb) => {
      if (typeof options === 'function') { cb = options; options = {}; }
      if (typeof options === 'number') options = { family: options };
      this.resolve(hostname).then(list => {
        const fam = options.family === 4 || options.family === 6 ? options.family : 0;
        const pick = fam ? list.filter(x => x.family === fam) : list.slice().sort((a, b) => a.family - b.family); // IPv4 first
        if (!pick.length) return cb(Object.assign(new Error('No address for ' + hostname), { code: 'ENOTFOUND' }));
        if (options.all) cb(null, pick); else cb(null, pick[0].address, pick[0].family);
      }, e => cb(Object.assign(e, { code: e.code || 'ENOTFOUND', hostname })));
    };
  }
}
const system = host => new Promise((resolve, reject) => sysDns.lookup(host, { all: true }, (e, list) => (e ? reject(e) : resolve(list))));

// one resolver for the current settings (rebuilt when they change)
let current = null, currentKey = '';
function forSettings(cfg) {
  const key = JSON.stringify(cfg || {});
  if (key !== currentKey) { currentKey = key; try { current = new Resolver(cfg); } catch { current = null; } }
  return current && current.active ? current : null;
}
/** The lookup function for these DNS settings, or undefined for the system's own. */
const lookupFor = cfg => { const r = forSettings(cfg); return r ? r.lookup() : undefined; };

/** Options > Connection > DNS > Test: which addresses, how long it took. */
async function test(cfg, host = 'example.com') {
  const t0 = Date.now();
  const r = new Resolver({ ...cfg, fallback: false });
  if (!r.active) { const list = await system(host); return { ok: true, ms: Date.now() - t0, addresses: list.map(x => x.address), via: 'the system' }; }
  try {
    const list = await r.resolve(host);
    return { ok: true, ms: Date.now() - t0, addresses: list.map(x => x.address), via: r.server.transport === 'https' ? 'HTTPS' : r.server.transport === 'tls' ? 'TLS' : 'plain DNS' };
  } catch (e) { return { ok: false, ms: Date.now() - t0, message: e.message }; }
}

module.exports = { PROVIDERS, Resolver, serverOf, encodeQuery, decodeAnswer, lookupFor, test, TYPE, inHostsFile };
