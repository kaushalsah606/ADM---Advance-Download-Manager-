'use strict';
// Mainline DHT client (BEP 5): finds peers for an info-hash without a tracker, and announces us as a peer.
// It only sends queries (get_peers, announce_peer) and reads the answers; it does not keep a routing table or answer other nodes' queries.
const dgram = require('dgram');
const crypto = require('crypto');
const fs = require('fs');
const { encode, decode, isLocalAddress, localAllowed } = require('./torrent');

const KEEP_NODES = 200; // nodes that answered, kept for the next start (so it does not depend on the bootstrap routers)

const BOOTSTRAP = [['router.bittorrent.com', 6881], ['dht.transmissionbt.com', 6881], ['router.utorrent.com', 6881], ['dht.libtorrent.org', 25401]];
const K = 8; // the lookup ends when the K closest nodes known have all been asked

const xor = (a, b) => { const out = Buffer.alloc(20); for (let i = 0; i < 20; i++) out[i] = a[i] ^ b[i]; return out; };
const farthest = Buffer.alloc(20, 0xff);

function compactPeers(buf) {
  const out = [];
  if (!Buffer.isBuffer(buf) || buf.length !== 6) return out;
  const port = buf.readUInt16BE(4);
  if (port) out.push({ host: `${buf[0]}.${buf[1]}.${buf[2]}.${buf[3]}`, port });
  return out;
}

function compactNodes(buf) {
  const out = [];
  if (!Buffer.isBuffer(buf)) return out;
  for (let i = 0; i + 26 <= buf.length; i += 26) {
    const port = buf.readUInt16BE(i + 24);
    if (port) out.push({ id: buf.subarray(i, i + 20), host: `${buf[i + 20]}.${buf[i + 21]}.${buf[i + 22]}.${buf[i + 23]}`, port });
  }
  return out;
}

class Dht {
  /** o: { bootstrap: [[host, port]], timeoutMs, nodesFile } */
  constructor(o = {}) {
    this.nodesFile = o.nodesFile || null;
    this.good = new Map(); // "host:port" -> { id, host, port } of nodes that answered
    if (this.nodesFile) { try { for (const n of JSON.parse(fs.readFileSync(this.nodesFile, 'utf8')).slice(0, KEEP_NODES)) if (n && n.host && n.port > 0 && /^[0-9a-f]{40}$/.test(n.id)) this.good.set(n.host + ':' + n.port, { id: Buffer.from(n.id, 'hex'), host: n.host, port: n.port }); } catch { /* none yet */ } }
    this.bootstrap = o.bootstrap || BOOTSTRAP;
    this.timeoutMs = o.timeoutMs || 4000;
    this.id = crypto.randomBytes(20);
    this.pending = new Map(); // transaction id -> { resolve, timer, host, port }
    this.tid = crypto.randomBytes(2).readUInt16BE(0);
    this.sock = null;
  }

  async start() {
    if (this.sock) return;
    const sock = dgram.createSocket('udp4');
    sock.on('error', () => {});
    sock.on('message', (msg, rinfo) => this._message(msg, rinfo));
    await new Promise((resolve, reject) => { sock.once('error', reject); sock.bind(0, () => { sock.removeListener('error', reject); resolve(); }); });
    sock.unref();
    this.sock = sock;
  }

  /** Keep the nodes that answered for the next start. */
  saveNodes() {
    if (!this.nodesFile || !this.good.size) return;
    try { fs.writeFileSync(this.nodesFile, JSON.stringify([...this.good.values()].slice(-KEEP_NODES).map(n => ({ id: n.id.toString('hex'), host: n.host, port: n.port })))); } catch { /* best effort */ }
  }

  stop() {
    this.saveNodes();
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.resolve(null); }
    this.pending.clear();
    if (this.sock) { try { this.sock.close(); } catch { /* closed */ } this.sock = null; }
  }

  _message(msg, rinfo) {
    let d;
    try { d = decode(msg); } catch { return; }
    if (!d || !Buffer.isBuffer(d.t) || (d.y && d.y.toString() !== 'r')) return;
    const key = d.t.toString('latin1');
    const p = this.pending.get(key);
    if (!p || p.host !== rinfo.address || p.port !== rinfo.port) return; // only answers from the node we asked
    clearTimeout(p.timer);
    this.pending.delete(key);
    p.resolve(d.r || null);
  }

  /** Send one query; resolves with the response dictionary, or null on timeout / error. */
  query(host, port, q, args) {
    return new Promise(resolve => {
      if (!this.sock) return resolve(null);
      const t = Buffer.alloc(2); t.writeUInt16BE(this.tid = (this.tid + 1) & 0xffff);
      const key = t.toString('latin1');
      const timer = setTimeout(() => { this.pending.delete(key); resolve(null); }, this.timeoutMs);
      // `host` may be a name (bootstrap): remember the address the answer will come from
      const send = address => {
        const entry = { resolve, timer, host: address, port };
        this.pending.set(key, entry);
        try {
          this.sock.send(encode({ t, y: 'q', q, a: { id: this.id, ...args } }), port, address, err => { if (err) { clearTimeout(timer); this.pending.delete(key); resolve(null); } });
        } catch { clearTimeout(timer); this.pending.delete(key); resolve(null); } // socket closed meanwhile
      };
      if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) send(host);
      else require('dns').lookup(host, { family: 4 }, (err, address) => (err ? (clearTimeout(timer), resolve(null)) : send(address)));
    });
  }

  /**
   * Iterative get_peers lookup. Calls onPeers([{host, port}]) as peers arrive and resolves with the nodes that gave us a
   * token (needed for announce()). Ends when the closest nodes were all asked, after maxQueries, after maxMs, or on abort.
   */
  async getPeers(infoHash, { signal, onPeers, maxQueries = 100, maxMs = 25000, concurrency = 8 } = {}) {
    await this.start();
    const nodes = new Map(); // "host:port" -> { id, host, port, asked }
    const add = n => { const k = n.host + ':' + n.port; if (!nodes.has(k) && (localAllowed() || !isLocalAddress(n.host) || /[a-z]/i.test(n.host))) nodes.set(k, { ...n, asked: false }); }; // a node list cannot point us at the local network
    for (const [host, port] of this.bootstrap) add({ id: farthest, host, port });
    for (const n of this.good.values()) add(n); // nodes from earlier lookups
    const tokens = [];
    const seenPeers = new Set();
    const deadline = Date.now() + maxMs;
    let queries = 0;
    const closest = () => [...nodes.values()].sort((a, b) => Buffer.compare(xor(a.id, infoHash), xor(b.id, infoHash)));
    const worker = async () => {
      while (!(signal && signal.aborted) && Date.now() < deadline && queries < maxQueries) {
        const next = closest().slice(0, K * 2).find(n => !n.asked); // keep going while an unasked node is among the nearest
        if (!next) return;
        next.asked = true; queries++;
        const r = await this.query(next.host, next.port, 'get_peers', { info_hash: infoHash });
        if (!r) continue;
        if (Buffer.isBuffer(r.id) && r.id.length === 20) {
          next.id = r.id;
          const k = next.host + ':' + next.port;
          if (/^d+.d+.d+.d+$/.test(next.host)) { this.good.delete(k); this.good.set(k, { id: r.id, host: next.host, port: next.port }); if (this.good.size > KEEP_NODES * 2) this.good.delete(this.good.keys().next().value); }
        }
        if (Buffer.isBuffer(r.token)) tokens.push({ host: next.host, port: next.port, token: r.token, id: next.id });
        if (Array.isArray(r.values)) {
          const fresh = [];
          for (const v of r.values) for (const p of compactPeers(v)) { const k = p.host + ':' + p.port; if (!seenPeers.has(k)) { seenPeers.add(k); fresh.push(p); } }
          if (fresh.length && onPeers) onPeers(fresh);
        }
        for (const n of compactNodes(r.nodes)) add(n);
      }
    };
    // workers that find the queue empty return at once, so run rounds until the lookup is really over
    while (!(signal && signal.aborted) && Date.now() < deadline && queries < maxQueries && closest().slice(0, K * 2).some(n => !n.asked)) {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    }
    this.saveNodes();
    return tokens.sort((a, b) => Buffer.compare(xor(a.id, infoHash), xor(b.id, infoHash))).slice(0, K);
  }

  /** Tell the nodes that gave us a token that we have this torrent (port = our listening TCP port). */
  async announce(infoHash, port, targets) {
    let ok = 0;
    await Promise.all(targets.map(async t => {
      const r = await this.query(t.host, t.port, 'announce_peer', { info_hash: infoHash, port, token: t.token, implied_port: 0 });
      if (r) ok++;
    }));
    return ok;
  }
}

module.exports = { Dht, BOOTSTRAP, compactNodes, compactPeers };
