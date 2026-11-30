'use strict';
process.env.ADM_TEST_NO_LAN = '1';
// NAT-PMP (RFC 6886) against a fake router: the public address, TCP and UDP mappings, renewal, removal, refusals,
// no answer; and the app falling back to it when no UPnP router answers.
const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const np = require('../src/natpmp');
const T = require('../src/torrent');
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-natpmp-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** A router speaking NAT-PMP: records the mappings; refuse = a result code for every request. */
async function fakeRouter({ refuse = 0, externalPortOffset = 0 } = {}) {
  const sock = dgram.createSocket('udp4');
  const log = [];
  sock.on('message', (m, from) => {
    const op = m[1];
    if (m[0] !== 0) return;
    const head = Buffer.alloc(8); head[0] = 0; head[1] = 128 + op; head.writeUInt16BE(refuse, 2); head.writeUInt32BE(12345, 4);
    if (op === 0) { log.push({ op: 'address' }); return sock.send(Buffer.concat([head, Buffer.from([203, 0, 113, 7])]), from.port, from.address); }
    const internal = m.readUInt16BE(4), wanted = m.readUInt16BE(6), life = m.readUInt32BE(8);
    log.push({ op: op === 1 ? 'UDP' : 'TCP', internal, wanted, life });
    const body = Buffer.alloc(8); body.writeUInt16BE(internal, 0); body.writeUInt16BE(life ? wanted + externalPortOffset : 0, 2); body.writeUInt32BE(life ? Math.min(life, 3600) : 0, 4);
    sock.send(Buffer.concat([head, body]), from.port, from.address);
  });
  await new Promise(r => sock.bind(0, '127.0.0.1', r));
  return { gateway: { host: '127.0.0.1', port: sock.address().port }, log, close: () => sock.close() };
}

test('NAT-PMP: the public address, TCP and UDP forwarded, and removed again at the end', async () => {
  const r = await fakeRouter();
  const m = new np.NatPmpMapper({ gateway: r.gateway, tries: 2 });
  const st = await m.start(51413);
  assert.deepStrictEqual([st.state, st.via, st.external, st.port, st.externalPort], ['mapped', 'NAT-PMP', '203.0.113.7', 51413, 51413]);
  assert.deepStrictEqual(r.log.filter(x => x.op !== 'address').map(x => [x.op, x.internal, x.wanted, x.life]), [['TCP', 51413, 51413, 7200], ['UDP', 51413, 51413, 7200]]);
  r.log.length = 0;
  await m._renew();
  assert.deepStrictEqual(r.log.map(x => x.op), ['TCP', 'UDP'], 'renewed');
  r.log.length = 0;
  await m.stop();
  assert.deepStrictEqual(r.log.map(x => [x.op, x.wanted, x.life]), [['TCP', 0, 0], ['UDP', 0, 0]], 'lifetime 0 removes the mapping');
  assert.strictEqual(m.status.state, 'off');
  r.close();
});

test('NAT-PMP: a router that gives another public port says so; refusals and silence are clear errors', async () => {
  const other = await fakeRouter({ externalPortOffset: 7 });
  const st = await new np.NatPmpMapper({ gateway: other.gateway, tries: 2 }).start(6881);
  assert.strictEqual(st.externalPort, 6888);
  other.close();
  const off = await fakeRouter({ refuse: 2 });
  const st2 = await new np.NatPmpMapper({ gateway: off.gateway, tries: 2 }).start(6881);
  assert.strictEqual(st2.state, 'failed'); assert.match(st2.error, /switched off on the router/);
  off.close();
  const silent = dgram.createSocket('udp4'); await new Promise(res => silent.bind(0, '127.0.0.1', res));
  const st3 = await new np.NatPmpMapper({ gateway: { host: '127.0.0.1', port: silent.address().port }, tries: 2 }).start(6881);
  assert.strictEqual(st3.state, 'failed'); assert.match(st3.error, /did not answer NAT-PMP/);
  silent.close();
});

test('the default gateway is found on this computer (or null where there is none)', async () => {
  const g = await np.defaultGateway();
  assert.ok(g === null || /^\d+\.\d+\.\d+\.\d+$/.test(g), String(g));
});

test('the app falls back to NAT-PMP when no UPnP router answers, shows which one worked, and removes it when torrents stop', async () => {
  const r = await fakeRouter();
  const silent = dgram.createSocket('udp4'); await new Promise(res => silent.bind(0, '127.0.0.1', res)); // no UPnP router
  const m = new Manager({ dataDir: path.join(tmp, 'mgr') }).load();
  m.setSettings({ torrentLanTest: { upnpTarget: { host: '127.0.0.1', port: silent.address().port }, natpmpGateway: r.gateway, lpdListenPort: 0, lpdSendTo: { host: '127.0.0.1', port: 9 } } });
  try {
    const port = await T.listen(0);
    for (let i = 0; i < 80 && !(m.natPmp && m.natPmp.status.state === 'mapped'); i++) await sleep(50);
    const up = m.torrentNetworkStatus().upnp;
    assert.deepStrictEqual([up.state, up.via, up.port], ['mapped', 'NAT-PMP', port], JSON.stringify(up));
    T.stopListening();
    for (let i = 0; i < 50 && !r.log.some(x => x.life === 0); i++) await sleep(50);
    assert.ok(r.log.some(x => x.op === 'TCP' && x.life === 0), 'removed when torrents stop');
  } finally { await m.shutdown(); r.close(); silent.close(); }
});
