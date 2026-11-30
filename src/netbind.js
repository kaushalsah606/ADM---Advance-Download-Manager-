'use strict';
// Network adapter binding with a kill switch.
// With an adapter chosen, every outgoing connection of the app (HTTP/HTTPS, FTP, SFTP, torrents over TCP and UDP,
// DNS over HTTPS / TLS / UDP, proxies) is bound to that adapter's address, so it can only leave through it (Windows
// sends from an address through its own adapter). With the kill switch on, when the adapter has no address (VPN
// dropped, cable out) nothing is sent at all: new connections fail at once and the manager pauses the downloads until
// the adapter is back. Connections to this computer (the app's own page, local tools) are never touched.
// It hooks net.Socket#connect and dgram.Socket#bind, which every TCP connection (http, https, tls, http2, net) and
// every UDP socket of Node go through. Name lookups (dns.lookup, which Node uses for every name) are bound too: they
// ask the system's DNS servers from the adapter's address, so no lookup leaves through another adapter either.
const net = require('net');
const dgram = require('dgram');
const os = require('os');
const dnsMod = require('dns');
const origLookup = dnsMod.lookup, origPromiseLookup = dnsMod.promises.lookup;

let cfg = { name: '', killSwitch: true, dnsServers: null };
let installed = false;

/** The adapters with their addresses (for the options). */
function adapters() {
  const all = os.networkInterfaces();
  return Object.keys(all).map(name => {
    const addrs = all[name].filter(a => !a.internal);
    return { name, ipv4: (addrs.find(a => a.family === 'IPv4' || a.family === 4) || {}).address || '', ipv6: (addrs.find(a => (a.family === 'IPv6' || a.family === 6) && !/^fe80:/i.test(a.address)) || {}).address || '', internal: all[name].every(a => a.internal) };
  }).filter(a => !a.internal);
}

/** The chosen adapter's addresses now: { ipv4, ipv6 } (empty when it is gone or has none). */
function current() {
  if (!cfg.name) return null;
  const list = (os.networkInterfaces()[cfg.name] || []).filter(a => !a.internal);
  return {
    ipv4: (list.find(a => a.family === 'IPv4' || a.family === 4) || {}).address || '',
    ipv6: (list.find(a => (a.family === 'IPv6' || a.family === 6) && !/^fe80:/i.test(a.address)) || {}).address || '',
  };
}

/** { on, name, up, ipv4, ipv6, killSwitch } */
function state() {
  if (!cfg.name) return { on: false, name: '', up: true, ipv4: '', ipv6: '', killSwitch: cfg.killSwitch };
  const c = current();
  return { on: true, name: cfg.name, up: !!(c.ipv4 || c.ipv6), ...c, killSwitch: cfg.killSwitch };
}

const isLoopback = h => !h || h === 'localhost' || /^127\./.test(h) || h === '::1' || /^::ffff:127\./i.test(h) || /\.localhost$/i.test(h);

function killError() {
  return Object.assign(new Error(`Kill switch: the network adapter "${cfg.name}" is not connected, nothing is sent`), { code: 'EADAPTERDOWN', adapterDown: true });
}

/**
 * The address a connection to `host` binds to: { localAddress, family } / null (not bound) / throws (kill switch).
 * family is given so a name is looked up for the adapter's address family.
 */
function bindFor(host) {
  if (!cfg.name || isLoopback(host)) return null;
  const c = current();
  const v = net.isIP(host);
  const addr = v === 6 ? c.ipv6 : v === 4 ? c.ipv4 : c.ipv4 || c.ipv6;
  if (!addr) { if (cfg.killSwitch) throw killError(); return null; }
  return { localAddress: addr, family: net.isIP(addr) };
}

function install() {
  if (installed) return;
  installed = true;
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    if (!cfg.name) return connect.apply(this, args);
    // forms: (options[, cb]), (port[, host][, cb]), (path[, cb]), or Node's own pre-normalized [options, cb] array
    let opts = null, rebuild = null;
    if (Array.isArray(args[0])) { opts = args[0][0]; rebuild = o => { const a = args[0]; a[0] = o; return args; }; }
    else if (args[0] && typeof args[0] === 'object') { opts = args[0]; rebuild = o => [o, ...args.slice(1)]; }
    else if (typeof args[0] === 'number' || (typeof args[0] === 'string' && /^\d+$/.test(args[0]))) {
      const cb = args.find(a => typeof a === 'function');
      opts = { port: +args[0], host: typeof args[1] === 'string' ? args[1] : 'localhost' };
      rebuild = o => (cb ? [o, cb] : [o]);
    }
    if (!opts || opts.path || opts.localAddress) return connect.apply(this, args); // pipes, and sockets bound on purpose
    let b;
    try { b = bindFor(opts.host || 'localhost'); } catch (e) {
      process.nextTick(() => this.destroy(e));
      return this;
    }
    if (!b) return connect.apply(this, args);
    return connect.apply(this, rebuild({ ...opts, localAddress: b.localAddress, family: net.isIP(opts.host) || b.family, autoSelectFamily: false }));
  };
  // UDP: sockets that take any port and address (DHT, uTP, UDP trackers, DNS, UPnP queries) are bound to the adapter.
  // Sockets on a fixed port (local peer discovery listening for multicast) are left as they are.
  const bind = dgram.Socket.prototype.bind;
  dgram.Socket.prototype.bind = function (...args) {
    if (!cfg.name) return bind.apply(this, args);
    const cb = args.find(a => typeof a === 'function');
    let port = 0, address;
    if (args[0] && typeof args[0] === 'object') { port = args[0].port || 0; address = args[0].address; } else { port = typeof args[0] === 'number' ? args[0] : 0; address = typeof args[1] === 'string' ? args[1] : undefined; }
    if (port || address) return bind.apply(this, args);
    const c = current();
    const six = this.type === 'udp6';
    const addr = six ? c.ipv6 : c.ipv4;
    if (!addr) {
      if (cfg.killSwitch) { process.nextTick(() => this.emit('error', killError())); return this; }
      return bind.apply(this, args);
    }
    const o = args[0] && typeof args[0] === 'object' ? { ...args[0], address: addr } : { port: 0, address: addr };
    return bind.apply(this, cb ? [o, cb] : [o]);
  };
}

// ---------------------------------------------------------------- name lookups through the adapter
const FALLBACK_DNS = ['1.1.1.1', '8.8.8.8']; // asked (through the adapter) when the system's DNS servers can't be reached from it
const resolvers = new Map(); // "v4|v6|servers" -> dns.promises.Resolver bound to the adapter's address
function resolverFor(c, servers) {
  const key = c.ipv4 + '|' + c.ipv6 + '|' + servers.join(',');
  if (!resolvers.has(key)) {
    if (resolvers.size > 8) resolvers.clear();
    const r = new dnsMod.promises.Resolver({ timeout: 2500, tries: 2 });
    r.setLocalAddress(c.ipv4 || '0.0.0.0', c.ipv6 || '::0');
    r.setServers(servers);
    resolvers.set(key, r);
  }
  return resolvers.get(key);
}
const hostsName = h => { try { return require('./dns').inHostsFile(h); } catch { return false; } };
/** Is this lookup bound? (not for this computer, addresses, single-label or hosts-file names) */
const bindsLookup = h => !!cfg.name && typeof h === 'string' && !isLoopback(h) && !net.isIP(h) && h.includes('.') && !hostsName(h);
/** The addresses of a name, asked through the adapter: [{ address, family }] */
async function boundResolve(host) {
  const c = current();
  if (!c.ipv4 && !c.ipv6) { if (cfg.killSwitch) throw killError(); return null; } // no kill switch: the system's own lookup
  const ask = async servers => {
    const r = resolverFor(c, servers), out = [];
    let err = null;
    if (c.ipv4) try { for (const a of await r.resolve4(host)) out.push({ address: a, family: 4 }); } catch (e) { err = e; }
    if (c.ipv6) try { for (const a of await r.resolve6(host)) out.push({ address: a, family: 6 }); } catch (e) { err = err || e; }
    return { out, err };
  };
  const system = (cfg.dnsServers || dnsMod.getServers()).filter(s => !isLoopback(s.replace(/^[|](:d+)?$/g, '')) || cfg.dnsServers);
  let { out, err } = system.length ? await ask(system) : { out: [], err: null };
  if (!out.length && !cfg.dnsServers && (!err || err.code !== 'ENOTFOUND')) ({ out, err } = await ask(FALLBACK_DNS));
  if (!out.length) throw Object.assign(new Error('No address for ' + host + (err ? ' (' + (err.code || err.message) + ')' : '')), { code: (err && err.code) || 'ENOTFOUND', hostname: host });
  return out;
}
function boundLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  if (typeof options === 'number') options = { family: options };
  options = options || {};
  if (!bindsLookup(hostname)) return origLookup.call(dnsMod, hostname, options, callback);
  const fam = options.family === 4 || options.family === 'IPv4' ? 4 : options.family === 6 || options.family === 'IPv6' ? 6 : 0;
  boundResolve(hostname).then(list => {
    if (list === null) return origLookup.call(dnsMod, hostname, options, callback);
    const pick = fam ? list.filter(x => x.family === fam) : list;
    if (!pick.length) return callback(Object.assign(new Error('No address for ' + hostname), { code: 'ENOTFOUND', hostname }));
    if (options.all) callback(null, pick); else callback(null, pick[0].address, pick[0].family);
  }, e => callback(e));
}
async function boundPromiseLookup(hostname, options = {}) {
  if (typeof options === 'number') options = { family: options };
  if (!bindsLookup(hostname)) return origPromiseLookup.call(dnsMod.promises, hostname, options);
  return new Promise((resolve, reject) => boundLookup(hostname, options, (e, a, f) => (e ? reject(e) : resolve(options.all ? a : { address: a, family: f }))));
}

/** { name, killSwitch }: '' = any adapter (the system decides). dnsServers: tests only. */
function configure(c = {}) {
  cfg = { name: String(c.name || ''), killSwitch: c.killSwitch !== false, dnsServers: Array.isArray(c.dnsServers) ? c.dnsServers : null };
  if (cfg.name) install();
  // every name lookup of the app goes through the adapter while one is chosen
  dnsMod.lookup = cfg.name ? boundLookup : origLookup;
  dnsMod.promises.lookup = cfg.name ? boundPromiseLookup : origPromiseLookup;
  resolvers.clear();
  return state();
}

/** Arguments for the video tools (yt-dlp, gallery-dl): their own connections leave from the adapter too. */
function toolArgs() {
  if (!cfg.name) return [];
  const c = current();
  const addr = c.ipv4 || c.ipv6;
  if (!addr) { if (cfg.killSwitch) throw killError(); return []; }
  return ['--source-address', addr];
}

module.exports = { configure, state, adapters, bindFor, toolArgs, killError, isLoopback, boundResolve };
