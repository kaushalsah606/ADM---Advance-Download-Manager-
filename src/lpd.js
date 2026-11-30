'use strict';
// Local peer discovery (BEP 14): computers on the same local network that have the same torrent find each other and
// share at local-network speed. Every few minutes each running torrent is announced to the multicast group
// 239.192.152.143:6771 ("BT-SEARCH", with its info hash and our port); an announcement from another computer for a
// torrent we have adds it as a peer. Our own announcements are known by their cookie and ignored. Never for private
// torrents (BEP 27). This is the one way a peer on the local network is taken: trackers and peer lists never give them.
const dgram = require('dgram');
const crypto = require('crypto');

const GROUP = { host: '239.192.152.143', port: 6771 };
const EVERY_MS = 5 * 60 * 1000;

class Lpd {
  /** o: { onPeer(infoHashHex, host, port), listenPort, sendTo: { host, port } } (tests use unicast addresses). */
  constructor(o = {}) {
    this.onPeer = o.onPeer || (() => {});
    this.listenPort = o.listenPort ?? GROUP.port;
    this.sendTo = o.sendTo || GROUP;
    this.multicast = !o.sendTo;
    this.cookie = crypto.randomBytes(6).toString('hex');
    this.torrents = new Map(); // hex -> port
    this.sock = null; this.timer = null;
  }

  async start() {
    if (this.sock) return;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', () => {});
    sock.on('message', (m, r) => this._message(m, r));
    await new Promise((resolve, reject) => { sock.once('error', reject); sock.bind(this.listenPort, () => { sock.removeListener('error', reject); resolve(); }); });
    if (this.multicast) { try { sock.addMembership(GROUP.host); sock.setMulticastTTL(1); sock.setMulticastLoopback(true); } catch { /* no multicast here: announcements still go out */ } }
    sock.unref();
    this.sock = sock;
    this.timer = setInterval(() => this._announceAll(), EVERY_MS);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer); this.timer = null;
    if (this.sock) { try { this.sock.close(); } catch { /* closed */ } this.sock = null; }
    this.torrents.clear();
  }

  /** A running (public) torrent: announce it now and every few minutes. */
  add(infoHashHex, port) { this.torrents.set(infoHashHex.toLowerCase(), port); this._announce([infoHashHex.toLowerCase()], port); }
  remove(infoHashHex) { this.torrents.delete(infoHashHex.toLowerCase()); }

  _announceAll() {
    const byPort = new Map();
    for (const [h, p] of this.torrents) byPort.set(p, [...(byPort.get(p) || []), h]);
    for (const [p, hashes] of byPort) this._announce(hashes, p);
  }

  _announce(hashes, port) {
    if (!this.sock || !port) return;
    const msg = `BT-SEARCH * HTTP/1.1\r\nHost: ${GROUP.host}:${GROUP.port}\r\nPort: ${port}\r\n` + hashes.map(h => `Infohash: ${h}\r\n`).join('') + `cookie: ${this.cookie}\r\n\r\n\r\n`;
    try { this.sock.send(Buffer.from(msg), this.sendTo.port, this.sendTo.host, () => {}); } catch { /* closed */ }
  }

  _message(msg, rinfo) {
    const text = msg.toString('latin1', 0, Math.min(msg.length, 4096));
    if (!/^BT-SEARCH \* HTTP\/1\.1\r?\n/.test(text)) return;
    const head = {}, hashes = [];
    for (const line of text.split(/\r?\n/).slice(1)) {
      const m = /^([\w-]+):\s*(.*)$/.exec(line);
      if (!m) continue;
      const k = m[1].toLowerCase();
      if (k === 'infohash') { if (/^[0-9a-f]{40}$/i.test(m[2].trim())) hashes.push(m[2].trim().toLowerCase()); } else head[k] = m[2].trim();
    }
    if (head.cookie === this.cookie) return; // our own announcement, back from the group
    const port = +head.port;
    if (!(port > 0 && port < 65536)) return;
    for (const h of hashes.slice(0, 50)) if (this.torrents.has(h)) this.onPeer(h, rinfo.address, port);
  }
}

module.exports = { Lpd, GROUP };
