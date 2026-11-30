'use strict';
// NAT-PMP (RFC 6886): asks the router (the default gateway, UDP port 5351) to forward a port. Used for routers without
// UPnP (Apple AirPort / Time Capsule, many others). Mappings have a lifetime and are renewed at half of it.
const dgram = require('dgram');
const fs = require('fs');
const { execFile } = require('child_process');

const PORT = 5351;
const LIFETIME = 7200; // seconds asked for; the router may give less
const RESULTS = { 1: 'unsupported version', 2: 'not authorized (NAT-PMP is switched off on the router)', 3: 'the router has no network connection', 4: 'out of resources', 5: 'unsupported request' };

/** The default gateway's IPv4 address (Windows: route print; Linux: /proc/net/route; macOS: route get default), or null. */
function defaultGateway() {
  return new Promise(resolve => {
    if (process.platform === 'linux') {
      try {
        for (const line of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
          const f = line.trim().split(/\s+/);
          if (f[1] === '00000000' && f[2] && f[2] !== '00000000') { const h = f[2]; return resolve([6, 4, 2, 0].map(i => parseInt(h.slice(i, i + 2), 16)).join('.')); }
        }
      } catch { /* not there */ }
      return resolve(null);
    }
    const [cmd, args] = process.platform === 'win32' ? ['route', ['print', '-4', '0.0.0.0']] : ['route', ['-n', 'get', 'default']];
    execFile(cmd, args, { windowsHide: true, timeout: 5000 }, (err, out) => {
      if (err) return resolve(null);
      if (process.platform === 'win32') {
        // "0.0.0.0  0.0.0.0  <gateway>  <interface>  <metric>": the lowest metric wins
        const rows = [...String(out).matchAll(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+\S+\s+(\d+)/gm)].map(m => ({ gw: m[1], metric: +m[2] }));
        rows.sort((a, b) => a.metric - b.metric);
        return resolve(rows.length ? rows[0].gw : null);
      }
      const m = /gateway:\s*(\d+\.\d+\.\d+\.\d+)/.exec(String(out));
      resolve(m ? m[1] : null);
    });
  });
}

/** One request with the RFC's retransmission (250 ms, doubling; `tries` times). Resolves with the answer. */
function request(gw, packet, op, { tries = 4 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    let n = 0, timer = null, done = false;
    const finish = (err, v) => { if (done) return; done = true; clearTimeout(timer); try { sock.close(); } catch { /* closed */ } err ? reject(err) : resolve(v); };
    sock.on('error', e => finish(e));
    sock.on('message', (msg, from) => {
      if (from.address !== gw.host || msg.length < 8 || msg[0] !== 0 || msg[1] !== 128 + op) return; // only the gateway's answer to this request
      const code = msg.readUInt16BE(2);
      if (code) return finish(Object.assign(new Error('the router refused: ' + (RESULTS[code] || 'error ' + code)), { code }));
      finish(null, msg);
    });
    const send = () => {
      if (done) return;
      if (n++ >= tries) return finish(new Error('the router did not answer NAT-PMP'));
      sock.send(packet, gw.port, gw.host, e => { if (e) finish(e); });
      timer = setTimeout(send, 250 * 2 ** (n - 1));
    };
    sock.bind(0, send);
  });
}

async function externalAddress(gw, o) {
  const r = await request(gw, Buffer.from([0, 0]), 0, o);
  return r.length >= 12 ? [...r.subarray(8, 12)].join('.') : '';
}
/** proto: 'UDP' (op 1) or 'TCP' (op 2). lifetime 0 removes the mapping. Resolves { external, lifetime }. */
async function map(gw, proto, internal, external, lifetime, o) {
  const op = proto === 'UDP' ? 1 : 2;
  const p = Buffer.alloc(12);
  p[0] = 0; p[1] = op; p.writeUInt16BE(internal, 4); p.writeUInt16BE(external, 6); p.writeUInt32BE(lifetime, 8);
  const r = await request(gw, p, op, o);
  return { external: r.readUInt16BE(10), lifetime: r.readUInt32BE(12) };
}

/** Keeps one port forwarded (TCP and UDP) through NAT-PMP while it runs. status like upnp.PortMapper's. */
class NatPmpMapper {
  constructor({ gateway = null, tries = 4 } = {}) { this.gwFixed = gateway; this.tries = tries; this.status = { state: 'off' }; this.gw = null; this.port = 0; this.timer = null; }
  async start(port) {
    await this.stop();
    this.port = port;
    this.status = { state: 'looking', port, via: 'NAT-PMP' };
    try {
      const host = this.gwFixed ? this.gwFixed.host : await defaultGateway();
      if (!host) throw new Error('no default gateway found');
      this.gw = { host, port: this.gwFixed ? this.gwFixed.port : PORT };
      const o = { tries: this.tries };
      let external = '';
      try { external = await externalAddress(this.gw, o); } catch (e) { if (e.code) throw e; throw new Error('the router did not answer NAT-PMP'); }
      let life = LIFETIME, ext = port;
      for (const proto of ['TCP', 'UDP']) { const r = await map(this.gw, proto, port, port, LIFETIME, o); life = Math.min(life, r.lifetime || LIFETIME); if (proto === 'TCP') ext = r.external; }
      this.status = { state: 'mapped', port, externalPort: ext, external, router: this.gw.host, via: 'NAT-PMP' };
      this.timer = setInterval(() => this._renew().catch(e => { this.status = { ...this.status, state: 'failed', error: e.message }; }), Math.max(60, life / 2) * 1000);
      this.timer.unref();
    } catch (e) {
      this.status = { state: 'failed', port, error: e.message, via: 'NAT-PMP' };
    }
    return this.status;
  }
  async _renew() { for (const proto of ['TCP', 'UDP']) await map(this.gw, proto, this.port, this.port, LIFETIME, { tries: this.tries }); }
  async stop() {
    clearInterval(this.timer); this.timer = null;
    const gw = this.gw, port = this.port;
    this.gw = null; this.port = 0; this.status = { state: 'off' };
    if (gw && port) for (const proto of ['TCP', 'UDP']) await map(gw, proto, port, 0, 0, { tries: 2 }).catch(() => {});
  }
}

module.exports = { NatPmpMapper, defaultGateway, externalAddress, map, PORT };
