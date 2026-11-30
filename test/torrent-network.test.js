'use strict';
process.env.ADM_TEST_NO_LAN = '1'; // no UPnP or local peer discovery on the real network during tests
// Torrents and the network: the router forwards the port (UPnP, against a fake router), local peer discovery (between
// two discovery sockets on this computer), IP blocklists, and opening magnet / .torrent links from Windows (on a
// throw-away registry key: the user's own settings are never touched).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const dgram = require('dgram');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const T = require('../src/torrent');
const blocklist = require('../src/blocklist');
const { PortMapper } = require('../src/upnp');
const { Lpd } = require('../src/lpd');
const fileassoc = require('../src/fileassoc');
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-tnet-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
test.after(() => { T.setBlocklist(null); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

// ---------------- IP blocklist ----------------

test('blocklist: P2P, eMule .dat, ranges, CIDR and single addresses, plain or gzipped; ranges merged', () => {
  const text = [
    '# a comment', 'Bad corp:1.2.3.0-1.2.3.255', '005.006.007.000 - 005.006.007.255 , 000 , eMule bad', '009.009.009.000 - 009.009.009.255 , 200 , allowed (level 200)',
    '10.0.0.0/8', '100.1.1.1', '1.2.4.0-1.2.4.10', 'not a line', '300.1.1.1-300.1.1.2',
  ].join('\n');
  for (const input of [text, zlib.gzipSync(Buffer.from(text))]) {
    const l = blocklist.parse(input);
    for (const ip of ['1.2.3.0', '1.2.3.200', '1.2.4.5', '5.6.7.8', '10.200.3.4', '100.1.1.1', '::ffff:1.2.3.9']) assert.strictEqual(blocklist.blocked(l, ip), true, ip);
    for (const ip of ['1.2.2.255', '1.2.4.11', '9.9.9.9', '100.1.1.2', '8.8.8.8', 'fe80::1']) assert.strictEqual(blocklist.blocked(l, ip), false, ip);
    assert.strictEqual(l.starts.length, 4, 'adjacent ranges merged: 1.2.3.0-1.2.4.10, 5.6.7.x, 10/8, 100.1.1.1');
    const back = blocklist.fromBuffer(blocklist.toBuffer(l));
    assert.deepStrictEqual([...back.starts], [...l.starts]);
  }
});

test('blocklist: the app fetches it, keeps it, and peers in it are refused (outgoing and incoming)', async () => {
  const list = zlib.gzipSync(Buffer.from('evil:8.8.8.0-8.8.8.255\n'));
  const srv = http.createServer((req, res) => { res.writeHead(200); res.end(list); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/level1.gz`;
  const m = new Manager({ dataDir: path.join(tmp, 'bl', 'data') }).load();
  m.setSettings({ torrentBlocklist: url });
  await m._blockFetch;
  assert.deepStrictEqual([m.torrentNetworkStatus().blocklist.state, m.torrentNetworkStatus().blocklist.ranges], ['ready', 1]);
  const sw = new T.Swarm({ infoHash: Buffer.alloc(20, 1), signal: new AbortController().signal });
  sw.addPeer('8.8.8.8', 6881); sw.addPeer('8.8.4.4', 6881);
  assert.deepStrictEqual([...sw.known.keys()], ['8.8.4.4:6881'], 'the blocked peer is refused');
  await m.shutdown();
  // a new start reads the kept copy without fetching it again
  srv.close();
  T.setBlocklist(null);
  const m2 = new Manager({ dataDir: path.join(tmp, 'bl', 'data') }).load();
  assert.strictEqual(m2.torrentNetworkStatus().blocklist.state, 'ready');
  const sw2 = new T.Swarm({ infoHash: Buffer.alloc(20, 1), signal: new AbortController().signal });
  sw2.addPeer('8.8.8.9', 1); assert.strictEqual(sw2.known.size, 0);
  m2.setSettings({ torrentBlocklist: '' });
  sw2.addPeer('8.8.8.9', 1); assert.strictEqual(sw2.known.size, 1, 'no list: nobody refused');
  await m2.shutdown();
});

// ---------------- UPnP ----------------

async function fakeRouter({ permanentOnly = false } = {}) {
  const soap = [];
  const web = http.createServer((req, res) => {
    let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
      if (req.url === '/desc.xml') {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        return res.end(`<?xml version="1.0"?><root><device><deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType><deviceList><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/ctl/IPConn</controlURL></service></serviceList></device></deviceList></device></root>`);
      }
      if (req.url === '/ctl/IPConn') {
        const action = /#(\w+)"/.exec(req.headers.soapaction || '')[1];
        soap.push({ action, body });
        if (action === 'AddPortMapping' && permanentOnly && !/<NewLeaseDuration>0</.test(body)) { res.writeHead(500); return res.end('<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>725</errorCode><errorDescription>OnlyPermanentLeasesSupported</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>'); }
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        return res.end(action === 'GetExternalIPAddress' ? '<s:Envelope><s:Body><u:GetExternalIPAddressResponse><NewExternalIPAddress>203.0.113.7</NewExternalIPAddress></u:GetExternalIPAddressResponse></s:Body></s:Envelope>' : '<s:Envelope><s:Body/></s:Envelope>');
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise(r => web.listen(0, '127.0.0.1', r));
  const ssdp = dgram.createSocket('udp4');
  ssdp.on('message', (msg, rinfo) => {
    if (!/^M-SEARCH/.test(msg.toString())) return;
    ssdp.send(Buffer.from(`HTTP/1.1 200 OK\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\nLOCATION: http://127.0.0.1:${web.address().port}/desc.xml\r\n\r\n`), rinfo.port, rinfo.address);
  });
  await new Promise(r => ssdp.bind(0, '127.0.0.1', r));
  return { soap, target: { host: '127.0.0.1', port: ssdp.address().port }, close: () => { web.close(); ssdp.close(); } };
}

test('UPnP: the router is found, the port forwarded (TCP and UDP) with our address, and removed again', async () => {
  const r = await fakeRouter();
  const pm = new PortMapper({ target: r.target, timeoutMs: 400 });
  const st = await pm.start(51413);
  assert.deepStrictEqual([st.state, st.port, st.external], ['mapped', 51413, '203.0.113.7']);
  const adds = r.soap.filter(x => x.action === 'AddPortMapping');
  assert.deepStrictEqual(adds.map(x => /<NewProtocol>(\w+)</.exec(x.body)[1]), ['TCP', 'UDP']);
  assert.ok(adds.every(x => /<NewInternalPort>51413</.test(x.body) && /<NewInternalClient>127\.0\.0\.1</.test(x.body)));
  await pm.stop();
  assert.deepStrictEqual(r.soap.filter(x => x.action === 'DeletePortMapping').map(x => /<NewProtocol>(\w+)</.exec(x.body)[1]), ['TCP', 'UDP']);
  r.close();
});

test('UPnP: a router that takes only permanent mappings gets one; no router is a clear failure', async () => {
  const r = await fakeRouter({ permanentOnly: true });
  const st = await new PortMapper({ target: r.target, timeoutMs: 400 }).start(6881);
  assert.strictEqual(st.state, 'mapped');
  assert.ok(r.soap.some(x => x.action === 'AddPortMapping' && /<NewLeaseDuration>0</.test(x.body)));
  r.close();
  const silent = dgram.createSocket('udp4'); await new Promise(res => silent.bind(0, '127.0.0.1', res));
  const st2 = await new PortMapper({ target: { host: '127.0.0.1', port: silent.address().port }, timeoutMs: 300 }).start(6881);
  assert.strictEqual(st2.state, 'failed');
  assert.match(st2.error, /no router answered/);
  silent.close();
});

test('UPnP: the app forwards the torrent port when torrents start listening, and stops when they stop', async () => {
  const r = await fakeRouter();
  const m = new Manager({ dataDir: path.join(tmp, 'up', 'data') }).load();
  m.setSettings({ torrentLanTest: { upnpTarget: r.target, lpdListenPort: 0, lpdSendTo: { host: '127.0.0.1', port: 9 } } });
  const port = await T.listen(0);
  for (let i = 0; i < 50 && !(m.portMapper && m.portMapper.status.state === 'mapped'); i++) await sleep(50);
  assert.strictEqual(m.torrentNetworkStatus().upnp.state, 'mapped');
  assert.strictEqual(m.torrentNetworkStatus().upnp.port, port);
  T.stopListening();
  for (let i = 0; i < 50 && !r.soap.some(x => x.action === 'DeletePortMapping'); i++) await sleep(50);
  assert.ok(r.soap.some(x => x.action === 'DeletePortMapping'), 'the mapping is removed');
  await m.shutdown();
  r.close();
});

// ---------------- local peer discovery ----------------

test('local peer discovery: another computer announcing the same torrent becomes a peer; our own announcements are ignored', async () => {
  const hash = crypto.randomBytes(20).toString('hex');
  const portOf = s => s.sock.address().port;
  const got = [];
  const a = new Lpd({ listenPort: 0, sendTo: { host: '127.0.0.1', port: 1 }, onPeer: (h, host, p) => got.push([h, host, p]) });
  await a.start();
  const b = new Lpd({ listenPort: 0, sendTo: { host: '127.0.0.1', port: portOf(a) } });
  await b.start();
  a.add(hash, 6000);
  b.add(hash, 7000); // b announces to a
  b.add('ab'.repeat(20), 7001); // a torrent a does not have: ignored
  for (let i = 0; i < 40 && !got.length; i++) await sleep(25);
  assert.deepStrictEqual(got, [[hash, '127.0.0.1', 7000]]);
  // a's own announcement back from the group is not a peer
  a.sendTo = { host: '127.0.0.1', port: portOf(a) };
  a.add(hash, 6000);
  await sleep(150);
  assert.strictEqual(got.length, 1, 'our own cookie: ignored');
  a.stop(); b.stop();
});

test('a peer found on the local network is taken although peer lists never give local addresses', () => {
  T.allowLocalNetwork(false);
  try {
    const sw = new T.Swarm({ infoHash: Buffer.alloc(20, 3), signal: new AbortController().signal });
    sw.addPeer('192.168.1.20', 6881, 'tracker');
    assert.strictEqual(sw.known.size, 0, 'from a tracker: refused');
    sw.addPeer('192.168.1.20', 6881, 'lpd', { local: true });
    assert.deepStrictEqual([...sw.known.values()].map(p => p.source), ['lpd']);
  } finally { T.allowLocalNetwork(false); }
});

// ---------------- magnet / .torrent links from Windows ----------------

test('Windows: magnet links and .torrent files open with the app; a program the user chose is reported; off removes it', { skip: process.platform !== 'win32' }, () => {
  const base = 'HKCU\\Software\\ADM-Test-' + crypto.randomBytes(4).toString('hex');
  fileassoc.setRoots({ classes: base + '\\Classes', software: base + '\\Soft', choices: base + '\\Win' });
  const q = (key, name) => { const r = spawnSync('reg', ['query', key, ...(name ? ['/v', name] : ['/ve'])], { encoding: 'utf8', windowsHide: true }); return r.status === 0 ? r.stdout : null; };
  try {
    const cmd = '"C:\\Program Files\\Advance Download Manager\\AdvanceDownloadManager.exe"';
    const st = fileassoc.register(cmd, cmd + ',0');
    assert.deepStrictEqual([st.on, st.magnet.ours, st.torrent.ours], [true, true, true]);
    assert.ok(q(base + '\\Classes\\magnet', 'URL Protocol') !== null, 'magnet is a URL protocol');
    assert.ok(q(base + '\\Classes\\magnet\\shell\\open\\command').includes('AdvanceDownloadManager.exe" /d "%1"'));
    assert.ok(q(base + '\\Classes\\.torrent').includes(fileassoc.TORRENT_PROGID));
    assert.ok(q(base + '\\Soft\\RegisteredApplications', 'Advance Download Manager') !== null, 'listed in Default apps');
    // the user chose another program in Default apps: only they can change that, so it is reported
    spawnSync('reg', ['add', base + '\\Win\\Shell\\Associations\\UrlAssociations\\magnet\\UserChoice', '/v', 'ProgId', '/t', 'REG_SZ', '/d', 'qBittorrent.magnet', '/f'], { windowsHide: true });
    const st2 = fileassoc.status(cmd);
    assert.deepStrictEqual([st2.magnet.ours, st2.magnet.by, st2.torrent.ours], [false, 'qBittorrent.magnet', true]);
    fileassoc.unregister();
    assert.strictEqual(fileassoc.status(cmd).on, false);
    assert.strictEqual(q(base + '\\Classes\\magnet'), null, 'our magnet class is gone');
  } finally {
    spawnSync('reg', ['delete', base, '/f'], { windowsHide: true });
    fileassoc.setRoots({ classes: 'HKCU\\Software\\Classes', software: 'HKCU\\Software', choices: 'HKCU\\Software\\Microsoft\\Windows' });
  }
});
