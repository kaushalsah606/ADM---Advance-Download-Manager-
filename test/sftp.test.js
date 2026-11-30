'use strict';
// SFTP client against a real SSH server implementation (ssh2, dev dependency only): password and public-key login,
// ed25519 / RSA / ECDSA host keys, segmented download, host key pinning, errors.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Server, utils } = require('ssh2');
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'advance-download-manager-sftp-'));
const DATA = crypto.randomBytes(900 * 1024 + 77);
const SHA = crypto.createHash('sha256').update(DATA).digest('hex');
const { STATUS_CODE } = utils.sftp;

// a fresh ed25519 key in the format ssh-keygen writes ("OpenSSH private key")
function opensshEd25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url');
  const s = b => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
  const check = crypto.randomBytes(4);
  let priv = Buffer.concat([check, check, s(Buffer.from('ssh-ed25519')), s(pub), s(Buffer.concat([seed, pub])), s(Buffer.from('adm-test'))]);
  for (let i = 1; priv.length % 8; i++) priv = Buffer.concat([priv, Buffer.from([i])]);
  const one = Buffer.alloc(4); one.writeUInt32BE(1);
  const body = Buffer.concat([Buffer.from('openssh-key-v1\0'), s(Buffer.from('none')), s(Buffer.from('none')), s(Buffer.alloc(0)), one, s(Buffer.concat([s(Buffer.from('ssh-ed25519')), s(pub)])), s(priv)]);
  return '-----BEGIN OPENSSH PRIVATE KEY-----\n' + body.toString('base64').match(/.{1,70}/g).join('\n') + '\n-----END OPENSSH PRIVATE KEY-----\n';
}
const clientPem = opensshEd25519();
const allowed = utils.parseKey(clientPem);

function hostKey(kind) {
  if (kind === 'rsa') return crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
  if (kind === 'ecdsa') return crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'sec1', format: 'pem' });
  return opensshEd25519();
}

function sshd(kind, port = 0) {
  const stats = { logins: 0, reads: 0 };
  const server = new Server({ hostKeys: [hostKey(kind)] }, client => {
    client.on('authentication', ctx => {
      if (ctx.method === 'password' && ctx.username === 'bob' && ctx.password === 'pw') { stats.logins++; return ctx.accept(); }
      if (ctx.method === 'publickey' && ctx.username === 'keyuser' && ctx.key.algo === allowed.type &&
          crypto.timingSafeEqual(ctx.key.data, allowed.getPublicSSH()) && (!ctx.signature || allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)) {
        if (ctx.signature) stats.logins++;
        return ctx.accept();
      }
      ctx.reject(['password', 'publickey']);
    });
    client.on('error', () => {});
    client.on('ready', () => client.on('session', accept => {
      const session = accept();
      session.on('sftp', accept => {
        const sftp = accept();
        const handles = new Map();
        sftp.on('OPEN', (id, filename) => {
          if (filename !== '/pub/data.bin') return sftp.status(id, STATUS_CODE.NO_SUCH_FILE);
          const h = Buffer.from([handles.size + 1]); handles.set(h[0], filename);
          sftp.handle(id, h);
        });
        sftp.on('FSTAT', id => sftp.attrs(id, { mode: 0o100644, uid: 0, gid: 0, size: DATA.length, atime: 1700000000, mtime: 1700000000 }));
        sftp.on('READ', (id, handle, offset, length) => {
          stats.reads++;
          if (offset >= DATA.length) return sftp.status(id, STATUS_CODE.EOF);
          sftp.data(id, DATA.subarray(offset, Math.min(offset + length, DATA.length)));
        });
        sftp.on('CLOSE', id => sftp.status(id, STATUS_CODE.OK));
      });
    }));
  });
  return new Promise(r => server.listen(port, '127.0.0.1', () => r({ server, port: server.address().port, stats })));
}

const mk = name => { const m = new Manager({ dataDir: path.join(tmp, name, 'data') }).load(); m.setSettings({ minSplitBytes: 64 * 1024, rampMs: 30 }); return m; };
const waitDone = (m, id, ms = 40000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout; ' + JSON.stringify(m.view(m.get(id))))), ms);
  const check = () => { const v = m.view(m.get(id)); if (v.status === 'complete' || v.status === 'error') { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});
const run = async (m, url, dir, extra = {}) => {
  const v = m.add({ url, saveDir: path.join(tmp, dir), category: 'general', startNow: false, ...extra });
  m.start(v.id);
  return waitDone(m, v.id);
};

test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

for (const kind of ['ed25519', 'rsa', 'ecdsa']) {
  test(`sftp:// with password, ${kind} host key: segmented download is byte-exact`, async () => {
    const s = await sshd(kind);
    const m = mk('pw-' + kind);
    const r = await run(m, `sftp://bob:pw@127.0.0.1:${s.port}/pub/data.bin`, 'out-' + kind);
    assert.strictEqual(r.status, 'complete', r.error);
    assert.strictEqual(crypto.createHash('sha256').update(fs.readFileSync(path.join(tmp, 'out-' + kind, 'data.bin'))).digest('hex'), SHA);
    assert.strictEqual(r.size, DATA.length);
    assert.ok(s.stats.logins >= 2, 'several connections were used: ' + s.stats.logins);
    s.server.close();
  });
}

test('credentials from the fields instead of the address', async () => {
  const s = await sshd('ed25519');
  const m = mk('fields');
  const r = await run(m, `sftp://127.0.0.1:${s.port}/pub/data.bin`, 'out-fields', { username: 'bob', password: 'pw' });
  assert.strictEqual(r.status, 'complete', r.error);
  s.server.close();
});

test('public key login with an OpenSSH-format ed25519 key file', async () => {
  const s = await sshd('ed25519');
  const keyFile = path.join(tmp, 'id_ed25519.pem');
  fs.writeFileSync(keyFile, clientPem);
  const m = mk('key');
  m.setSettings({ sftpKeyFile: keyFile, minSplitBytes: 64 * 1024 });
  const r = await run(m, `sftp://keyuser@127.0.0.1:${s.port}/pub/data.bin`, 'out-key');
  assert.strictEqual(r.status, 'complete', r.error);
  assert.ok(fs.readFileSync(path.join(tmp, 'out-key', 'data.bin')).equals(DATA));
  s.server.close();
});

test('wrong password is a clear, final error', async () => {
  const s = await sshd('ed25519');
  const m = mk('badpw');
  const r = await run(m, `sftp://bob:nope@127.0.0.1:${s.port}/pub/data.bin`, 'out-badpw');
  assert.strictEqual(r.status, 'error');
  assert.match(r.error, /login failed/i);
  s.server.close();
});

test('missing file is reported', async () => {
  const s = await sshd('ed25519');
  const m = mk('missing');
  const r = await run(m, `sftp://bob:pw@127.0.0.1:${s.port}/pub/none.bin`, 'out-missing');
  assert.strictEqual(r.status, 'error');
  assert.match(r.error, /no such file|cannot open/i);
  s.server.close();
});

test('a changed host key is refused', async () => {
  const a = await sshd('ed25519');
  const port = a.port;
  const m = mk('pin');
  assert.strictEqual((await run(m, `sftp://bob:pw@127.0.0.1:${port}/pub/data.bin`, 'out-pin1')).status, 'complete');
  await new Promise(r => a.server.close(r));
  const b = await sshd('ed25519', port); // other server, same address, other key
  const r = await run(m, `sftp://bob:pw@127.0.0.1:${port}/pub/data.bin`, 'out-pin2', { allowDuplicate: true });
  assert.strictEqual(r.status, 'error');
  assert.match(r.error, /host key.*CHANGED/i);
  b.server.close();
});

test('captureCheck and validation accept sftp:// and magnet: addresses', () => {
  const m = mk('cap');
  assert.strictEqual(m.captureCheck({ url: 'sftp://h/x.zip' }).capture, true);
  assert.strictEqual(m.captureCheck({ url: 'magnet:?xt=urn:btih:' + 'ab'.repeat(20) }).capture, true);
  assert.throws(() => m.add({ url: 'gopher://h/x' }), /valid/);
});
