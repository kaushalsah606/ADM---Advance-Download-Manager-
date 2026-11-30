'use strict';
// UPnP port mapping: ask the home router to forward the torrent port, so peers on the internet can connect to us.
//  1. find the router: an SSDP M-SEARCH (UDP multicast 239.255.255.250:1900) for an Internet Gateway Device;
//  2. read its description (the LOCATION it answered with) for the WANIPConnection / WANPPPConnection control URL;
//  3. AddPortMapping (SOAP) for TCP (and UDP), renewed before its lease ends; DeletePortMapping when torrents stop.
// Only the router that answered is contacted, and only on the local network: UPnP speaks to nothing else.
const dgram = require('dgram');
const http = require('http');
const net = require('net');

const SSDP = { host: '239.255.255.250', port: 1900 };
const SERVICES = ['urn:schemas-upnp-org:service:WANIPConnection:2', 'urn:schemas-upnp-org:service:WANIPConnection:1', 'urn:schemas-upnp-org:service:WANPPPConnection:1'];
const LEASE = 3600; // seconds; renewed every 20 minutes
const DESC_MAX = 512 * 1024;

/** Find a router: -> [LOCATION urls]. `target` (tests) sends the search to one address instead of the multicast group. */
function discover({ timeoutMs = 3000, target = SSDP } = {}) {
  return new Promise(resolve => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const found = new Set();
    const done = () => { try { sock.close(); } catch { /* closed */ } resolve([...found]); };
    sock.on('error', done);
    sock.on('message', msg => {
      const loc = /^location:\s*(\S+)/im.exec(msg.toString('latin1'));
      if (loc && /^http:\/\//i.test(loc[1])) found.add(loc[1]);
    });
    sock.bind(0, () => {
      for (const st of ['urn:schemas-upnp-org:device:InternetGatewayDevice:1', ...SERVICES]) {
        const q = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP.host}:${SSDP.port}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`);
        sock.send(q, target.port, target.host, () => {});
      }
      setTimeout(done, timeoutMs).unref();
    });
    sock.unref();
  });
}

function request(url, { method = 'GET', headers = {}, body = null, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port || 80, path: u.pathname + u.search, method, headers: { ...headers, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) }, timeout: timeoutMs }, res => {
      const parts = []; let n = 0;
      res.on('data', c => { n += c.length; if (n > DESC_MAX) req.destroy(new Error('answer too large')); else parts.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(parts).toString('utf8'), local: res.socket && res.socket.localAddress }));
    });
    req.on('timeout', () => req.destroy(new Error('the router did not answer')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const tag = (xml, name) => { const m = new RegExp(`<(?:\\w+:)?${name}>([^<]*)</(?:\\w+:)?${name}>`, 'i').exec(xml); return m ? m[1].trim() : ''; };

/** The router's control URL for port mappings, and our own address as the router sees it. */
async function gateway(location) {
  const r = await request(location);
  if (r.status !== 200) throw new Error('the router description could not be read (HTTP ' + r.status + ')');
  const base = tag(r.body, 'URLBase') || location;
  for (const svc of SERVICES) {
    const i = r.body.indexOf(svc);
    if (i < 0) continue;
    const ctl = tag(r.body.slice(i, i + 2000), 'controlURL');
    if (!ctl) continue;
    const control = new URL(ctl, base).href;
    if (new URL(control).hostname !== new URL(location).hostname) continue; // the control URL must be the router's own
    return { control, service: svc, local: r.local || await localAddressTo(location) };
  }
  throw new Error('the router does not offer port mapping');
}

function localAddressTo(url) {
  return new Promise(resolve => {
    const u = new URL(url);
    const s = net.connect({ host: u.hostname, port: +u.port || 80 }, () => { const a = s.localAddress; s.destroy(); resolve(a); });
    s.on('error', () => resolve(null));
    s.setTimeout(3000, () => { s.destroy(); resolve(null); });
  });
}

async function soap(gw, action, args) {
  const body = `<?xml version="1.0"?>\r\n<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${gw.service}">` +
    Object.entries(args).map(([k, v]) => `<${k}>${String(v).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</${k}>`).join('') + `</u:${action}></s:Body></s:Envelope>`;
  const r = await request(gw.control, { method: 'POST', body, headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${gw.service}#${action}"` } });
  if (r.status !== 200) { const code = tag(r.body, 'errorCode'); throw Object.assign(new Error(`${action} refused (${code || 'HTTP ' + r.status}${tag(r.body, 'errorDescription') ? ': ' + tag(r.body, 'errorDescription') : ''})`), { code: +code || 0 }); }
  return r.body;
}

/**
 * Keeps one port forwarded while it runs. start(port) maps it (TCP and UDP) and renews it; stop() takes it away.
 * status: { state: 'off'|'looking'|'mapped'|'failed', port, external, router, error }
 */
class PortMapper {
  constructor({ target, timeoutMs } = {}) { this.target = target; this.timeoutMs = timeoutMs; this.status = { state: 'off' }; this.gw = null; this.port = 0; this.timer = null; }

  async start(port) {
    if (this.port === port && this.status.state === 'mapped') return this.status;
    await this.stop();
    this.port = port;
    this.status = { state: 'looking', port };
    try {
      const locations = await discover({ target: this.target, timeoutMs: this.timeoutMs });
      if (!locations.length) throw new Error('no router answered (UPnP may be off on the router)');
      let last;
      for (const loc of locations) { try { this.gw = await gateway(loc); break; } catch (e) { last = e; } }
      if (!this.gw) throw last;
      await this._map();
      let external = '';
      try { external = tag(await soap(this.gw, 'GetExternalIPAddress', {}), 'NewExternalIPAddress'); } catch { /* optional */ }
      this.status = { state: 'mapped', port, external, router: new URL(this.gw.control).host };
      this.timer = setInterval(() => this._map().catch(e => { this.status = { ...this.status, state: 'failed', error: e.message }; }), 20 * 60 * 1000);
      this.timer.unref();
    } catch (e) {
      this.status = { state: 'failed', port, error: e.message };
    }
    return this.status;
  }

  async _map() {
    for (const proto of ['TCP', 'UDP']) {
      const args = { NewRemoteHost: '', NewExternalPort: this.port, NewProtocol: proto, NewInternalPort: this.port, NewInternalClient: this.gw.local, NewEnabled: 1, NewPortMappingDescription: 'Advance Download Manager', NewLeaseDuration: LEASE };
      try { await soap(this.gw, 'AddPortMapping', args); } catch (e) {
        if (e.code !== 725) throw e; // OnlyPermanentLeasesSupported: map it without a lease (removed again at stop)
        await soap(this.gw, 'AddPortMapping', { ...args, NewLeaseDuration: 0 });
      }
    }
  }

  async stop() {
    clearInterval(this.timer); this.timer = null;
    const gw = this.gw, port = this.port;
    this.gw = null; this.port = 0; this.status = { state: 'off' };
    if (gw && port) for (const proto of ['TCP', 'UDP']) await soap(gw, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: port, NewProtocol: proto }).catch(() => {});
  }
}

module.exports = { PortMapper, discover, gateway };
