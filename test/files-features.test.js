'use strict';
// Checksums, stop and keep, extraction, repair of damaged zip parts, site rules, whole folders (FTP and "Index of"),
// GitHub / Hugging Face packages and files out of a zip on a server.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { Manager } = require('../src/manager');
const checksum = require('../src/checksum');
const extract = require('../src/extract');
const siteRules = require('../src/siterules');
const ftp = require('../src/ftp');
const hub = require('../src/hub');
const { zipDirectory } = require('../scripts/zipwrite');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-files-test-'));
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- test content ----
const FILE = crypto.randomBytes(3 * 1024 * 1024);
const zipSrc = path.join(tmp, 'zipsrc');
fs.mkdirSync(path.join(zipSrc, 'docs'), { recursive: true });
fs.writeFileSync(path.join(zipSrc, 'readme.txt'), 'hello archive\n'.repeat(500));
fs.writeFileSync(path.join(zipSrc, 'docs', 'big.bin'), crypto.randomBytes(2 * 1024 * 1024));
fs.writeFileSync(path.join(zipSrc, 'docs', 'small.txt'), 'small file');
zipDirectory(zipSrc, path.join(tmp, 'pack.zip'));
const ZIP = fs.readFileSync(path.join(tmp, 'pack.zip'));

/** A tar archive of { name: Buffer } (ustar headers). */
function makeTar(files) {
  const blocks = [];
  for (const [name, data] of Object.entries(files)) {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, 'utf8');
    h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write('00000000000\0', 136); h.write('        ', 148); h.write('0', 156); h.write('ustar\0', 257); h.write('00', 263);
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const log = [];
let endless = null;
let hubBase = '';
const routes = {
  '/file.bin': () => ({ body: FILE }),
  '/digest-ok.bin': () => ({ body: FILE, headers: { 'Repr-Digest': `sha-256=:${crypto.createHash('sha256').update(FILE).digest('base64')}:` } }),
  '/digest-bad.bin': () => ({ body: FILE, headers: { 'Repr-Digest': `sha-256=:${Buffer.alloc(32).toString('base64')}:` } }),
  '/pack.zip': () => ({ body: ZIP }),
  '/rules.bin': () => ({ body: FILE }),
  // a folder listing, with a subfolder, sort links and a parent link
  '/pub/': () => ({ html: '<h1>Index of /pub</h1><a href="?C=N;O=D">Name</a><a href="../">Parent</a><a href="a.txt">a.txt</a><a href="sub/">sub/</a><a href="http://other.example/x.bin">x</a>' }),
  '/pub/a.txt': () => ({ body: Buffer.from('file a') }),
  '/pub/sub/': () => ({ html: '<a href="/pub/">up</a><a href="b%20c.txt">b c.txt</a><a href="../../etc/passwd">nope</a>' }),
  '/pub/sub/b%20c.txt': () => ({ body: Buffer.from('file b c') }),
  // GitHub and Hugging Face APIs
  '/gh-api/repos/acme/tool/releases/latest': () => ({ json: { tag_name: 'v1.2', assets: [
    { name: 'tool.bin', size: FILE.length, digest: 'sha256:' + sha256(FILE) },
    { name: '../evil.bin', size: 1 },
  ] } }),
  '/acme/tool/releases/download/v1.2/tool.bin': () => ({ body: FILE }),
  '/api/models/org/model/tree/main?recursive=true&expand=false': () => ({ json: [
    { type: 'file', path: 'config.json', size: 7 },
    { type: 'directory', path: 'weights' },
  ], link: `<${hubBase}/api/models/org/model/tree/main?recursive=true&expand=false&cursor=2>; rel="next"` }),
  '/api/models/org/model/tree/main?recursive=true&expand=false&cursor=2': () => ({ json: [
    { type: 'file', path: 'weights/w.bin', size: FILE.length, lfs: { oid: sha256(FILE), size: FILE.length } },
  ] }),
  '/org/model/resolve/main/config.json': () => ({ body: Buffer.from('{"a":1}') }),
  '/org/model/resolve/main/weights/w.bin': () => ({ body: FILE }),
};

const origin = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  log.push({ path: u.pathname, url: req.url, range: req.headers.range || '', ua: req.headers['user-agent'], x: req.headers['x-test'] });
  if (u.pathname === '/endless') { // no size, no ranges: sends until the client stops
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
    endless = setInterval(() => { if (!res.destroyed) res.write(Buffer.alloc(16 * 1024, 7)); }, 10);
    res.on('close', () => clearInterval(endless));
    return;
  }
  const r = routes[u.pathname + u.search] || routes[u.pathname];
  if (!r) { if (process.env.DBG) console.log("404", req.url); res.writeHead(404); return res.end(); }
  const v = r();
  if (v.html) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(v.html); }
  if (v.json) { res.writeHead(200, { 'Content-Type': 'application/json', ...(v.link ? { Link: v.link } : {}) }); return res.end(JSON.stringify(v.json)); }
  const data = v.body;
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const s = m ? +m[1] : 0, e = m && m[2] ? Math.min(+m[2], data.length - 1) : data.length - 1;
  let body = data.subarray(s, e + 1);
  if (v.corruptAt !== undefined && s !== v.unless && v.corruptAt >= s && v.corruptAt <= e) { body = Buffer.from(body); body[v.corruptAt - s] ^= 0xff; }
  res.writeHead(m ? 206 : 200, { 'Content-Length': body.length, 'Accept-Ranges': 'bytes', ETag: '"e1"', ...(m ? { 'Content-Range': `bytes ${s}-${e}/${data.length}` } : {}), ...(v.headers || {}) });
  res.end(body);
});

// ---- a small FTP server with MLSD and folders ----
const FTP_TREE = { 'files/one.bin': Buffer.from('one'), 'files/deep/two.bin': Buffer.from('two two'), 'files/deep/more/three.bin': Buffer.from('three') };
const ftpServer = net.createServer(sock => {
  sock.write('220 test ftp\r\n');
  let pasv = null, data = null;
  const openPasv = () => new Promise(r => { pasv = net.createServer(s => { data = s; }); pasv.listen(0, '127.0.0.1', () => r(pasv.address().port)); });
  const withData = async fn => { for (let i = 0; i < 100 && !data; i++) await sleep(10); const d = data; data = null; await fn(d); d.end(); pasv.close(); };
  let buf = '';
  sock.on('data', async chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      const [cmd, ...rest] = line.split(' '); const arg = rest.join(' ');
      switch (cmd.toUpperCase()) {
        case 'USER': sock.write('331 pass\r\n'); break;
        case 'PASS': sock.write('230 ok\r\n'); break;
        case 'TYPE': sock.write('200 ok\r\n'); break;
        case 'EPSV': { const p = await openPasv(); sock.write(`229 Entering (|||${p}|)\r\n`); break; }
        case 'MLSD': {
          const dir = arg.replace(/\/+$/, '');
          const names = new Map();
          for (const [k, v] of Object.entries(FTP_TREE)) {
            if (!k.startsWith(dir + '/')) continue;
            const restPath = k.slice(dir.length + 1), first = restPath.split('/')[0];
            names.set(first, restPath.includes('/') ? null : v.length);
          }
          sock.write('150 listing\r\n');
          await withData(async d => { d.write('type=cdir; .\r\n'); for (const [n, size] of names) d.write(size === null ? `type=dir; ${n}\r\n` : `type=file;size=${size}; ${n}\r\n`); });
          sock.write('226 done\r\n'); break;
        }
        case 'SIZE': { const f = FTP_TREE[arg]; sock.write(f ? `213 ${f.length}\r\n` : '550 no\r\n'); break; }
        case 'MDTM': sock.write('550 no\r\n'); break;
        case 'REST': sock.write('350 ok\r\n'); break;
        case 'RETR': { const f = FTP_TREE[arg]; if (!f) { sock.write('550 no\r\n'); break; } sock.write('150 sending\r\n'); await withData(async d => { d.write(f); }); sock.write('226 done\r\n'); break; }
        case 'QUIT': sock.end('221 bye\r\n'); break;
        default: sock.write('502 no\r\n');
      }
    }
  });
  sock.on('error', () => {});
});

let base, ftpBase;
test.before(async () => {
  await new Promise(r => origin.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${origin.address().port}`; hubBase = `http://localhost:${origin.address().port}`; // Hugging Face on its own address, as on the real sites
  await new Promise(r => ftpServer.listen(0, '127.0.0.1', r)); ftpBase = `ftp://127.0.0.1:${ftpServer.address().port}`;
});
test.after(() => { clearInterval(endless); origin.closeAllConnections?.(); origin.close(); ftpServer.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

const mk = (name, s = {}) => { const m = new Manager({ dataDir: path.join(tmp, name, 'data') }).load(); m.setSettings({ minSplitBytes: 64 * 1024, rampMs: 30, retryIntervalMs: 1000, ...s }); return m; };
const waitFor = (m, id, pred, ms = 30000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => { m.off('update', check); reject(new Error('timeout; ' + JSON.stringify(m.view(m.get(id))))); }, ms);
  const check = () => { const v = m.view(m.get(id)); if (pred(v)) { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});
const finished = (m, id, ms) => waitFor(m, id, v => v.status === 'complete' || v.status === 'error', ms);

// ---------------- checksums ----------------

test('checksum: typed values are recognised; a server announcement is read from its headers', () => {
  const h = sha256(Buffer.from(''));
  assert.deepStrictEqual(checksum.parseUser('SHA-256: ' + h), { type: 'sha256', value: h });
  assert.deepStrictEqual(checksum.parseUser('d41d8cd98f00b204e9800998ecf8427e  file.bin'), { type: 'md5', value: 'd41d8cd98f00b204e9800998ecf8427e' });
  assert.strictEqual(checksum.parseUser('sha1 ' + h), null, 'the length must fit the algorithm');
  assert.strictEqual(checksum.parseUser('hello'), null);
  const md5 = Buffer.from('d41d8cd98f00b204e9800998ecf8427e', 'hex').toString('base64');
  assert.strictEqual(checksum.fromHeaders({ 'content-md5': md5 }, false), null, 'Content-MD5 of a partial answer is not the file\'s');
  assert.strictEqual(checksum.fromHeaders({ 'content-md5': md5 }, true).type, 'md5');
  assert.strictEqual(checksum.fromHeaders({ digest: `SHA-256=${Buffer.from(h, 'hex').toString('base64')}, MD5=${md5}` }, false).type, 'sha256', 'the strongest wins');
});

test('checksum: a right one marks the file verified, a wrong one fails it; a server\'s wrong one only warns', async () => {
  const m = mk('ck');
  const good = m.add({ url: base + '/file.bin', checksum: 'sha256 ' + sha256(FILE), saveDir: path.join(tmp, 'ck', 'a'), queue: null, startNow: true });
  const g = await finished(m, good.id);
  assert.strictEqual(g.status, 'complete', g.error);
  assert.strictEqual(g.verified, 'sha256');
  const bad = m.add({ url: base + '/file.bin?2', checksum: 'f'.repeat(64), saveDir: path.join(tmp, 'ck', 'b'), queue: null, startNow: true });
  const b = await finished(m, bad.id);
  assert.strictEqual(b.status, 'error');
  assert.match(b.error, /Checksum mismatch \(SHA256\)/);
  assert.throws(() => m.add({ url: base + '/file.bin?3', checksum: 'not a hash', queue: null }), /not an MD5/);
  const so = m.add({ url: base + '/digest-ok.bin', saveDir: path.join(tmp, 'ck', 'c'), queue: null, startNow: true });
  const s1 = await finished(m, so.id);
  assert.strictEqual(s1.status, 'complete', s1.error);
  assert.deepStrictEqual([s1.verified, s1.checksum.origin], ['sha256', 'server']);
  const sb = m.add({ url: base + '/digest-bad.bin', saveDir: path.join(tmp, 'ck', 'd'), queue: null, startNow: true });
  const s2 = await finished(m, sb.id);
  assert.strictEqual(s2.status, 'complete', 'the file is kept');
  assert.match(s2.warning, /announced a SHA256 checksum/);
  await m.shutdown();
});

// ---------------- stop and keep ----------------

test('stop and keep: a download that never ends keeps what arrived as a finished file', async () => {
  const m = mk('keep');
  const v = m.add({ url: base + '/endless', fileName: 'radio.mp3', saveDir: path.join(tmp, 'keep', 'o'), queue: null, startNow: true });
  await waitFor(m, v.id, x => x.done > 200 * 1024 && x.canKeep);
  const r = await m.stopKeep(v.id);
  assert.strictEqual(r.ok, true);
  const d = m.view(m.get(v.id));
  assert.strictEqual(d.status, 'complete');
  assert.strictEqual(d.keptPartial, true);
  const st = fs.statSync(path.join(d.saveDir, d.fileName));
  assert.ok(st.size > 200 * 1024 && st.size === d.size, 'the file holds what arrived');
  const res = m.add({ url: base + '/file.bin?keep', saveDir: path.join(tmp, 'keep', 'o2'), queue: null, startNow: true });
  await waitFor(m, res.id, x => x.status === 'downloading' || x.status === 'complete');
  await assert.rejects(m.stopKeep(res.id), /cannot resume|Only a download/i, 'a resumable download is paused, not kept');
  await finished(m, res.id);
  await m.shutdown();
});

// ---------------- extraction ----------------

test('extract: zip, tar, tar.gz and gz; unsafe names are never written', async () => {
  const dir = path.join(tmp, 'x');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(tmp, 'pack.zip'), path.join(dir, 'pack.zip'));
  const z = await extract.extract(path.join(dir, 'pack.zip'));
  assert.strictEqual(z.files, 3);
  assert.ok(fs.readFileSync(path.join(z.dir, 'docs', 'big.bin')).equals(fs.readFileSync(path.join(zipSrc, 'docs', 'big.bin'))));
  const tar = makeTar({ 'top/a.txt': Buffer.from('A'), '../evil.txt': Buffer.from('E'), 'top/sub/b.txt': Buffer.from('BB') });
  fs.writeFileSync(path.join(dir, 't.tar'), tar);
  fs.writeFileSync(path.join(dir, 't.tgz'), zlib.gzipSync(tar));
  fs.writeFileSync(path.join(dir, 'note.txt.gz'), zlib.gzipSync(Buffer.from('gz content')));
  for (const f of ['t.tar', 't.tgz']) {
    const r = await extract.extract(path.join(dir, f));
    assert.strictEqual(r.files, 2, f);
    assert.strictEqual(fs.readFileSync(path.join(r.dir, 'top', 'sub', 'b.txt'), 'utf8'), 'BB');
    assert.ok(!fs.existsSync(path.join(dir, 'evil.txt')) && !fs.existsSync(path.join(path.dirname(r.dir), 'evil.txt')), 'no file outside the folder');
  }
  const g = await extract.extract(path.join(dir, 'note.txt.gz'));
  assert.strictEqual(fs.readFileSync(path.join(g.dir, 'note.txt'), 'utf8'), 'gz content');
  for (const bad of ['../x', '/abs', 'C:/win', 'a/../../b', 'con.txt', 'a:stream', 'ok/name.']) assert.strictEqual(extract.safeRel(bad), null, bad);
  assert.strictEqual(extract.safeRel('a/b/c.txt'), 'a/b/c.txt');
});

test('auto-extract after the download; a damaged zip gets only its broken parts again, then is extracted', async () => {
  const m = mk('autox', { autoExtract: true });
  const v = m.add({ url: base + '/pack.zip', saveDir: path.join(tmp, 'autox', 'o'), queue: null, startNow: true });
  await finished(m, v.id);
  const x = await waitFor(m, v.id, d => d.extract && d.extract.state === 'done');
  assert.strictEqual(x.extract.files, 3);
  assert.ok(fs.existsSync(path.join(x.extract.dir, 'docs', 'small.txt')));
  // damage the finished file in the middle of docs/big.bin, then repair it
  m.setSettings({ autoExtract: false });
  const file = path.join(x.saveDir, x.fileName);
  const readme = (await extract.zipEntries(file)).entries.find(e => e.name === 'readme.txt');
  const fd = fs.openSync(file, 'r+'); fs.writeSync(fd, Buffer.alloc(4, 0xee), 0, 4, readme.offset + 30 + 'readme.txt'.length + Math.floor(readme.csize / 2)); fs.closeSync(fd); // inside its compressed data
  assert.ok(!fs.readFileSync(file).equals(ZIP));
  log.length = 0;
  const r = await m.repair(v.id);
  assert.strictEqual(r.damaged, 1, 'one entry is broken');
  assert.ok(r.bytes < 10 * 1024, 'only the broken entry is fetched: ' + r.bytes);
  const d = await finished(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.ok(fs.readFileSync(file).equals(ZIP), 'the file is whole again');
  const fetched = log.filter(l => l.path === '/pack.zip' && l.range && l.range !== 'bytes=0-0');
  assert.ok(fetched.every(l => +/bytes=(\d+)/.exec(l.range)[1] > 0), 'no request from the start of the file: ' + fetched.map(l => l.range));
  assert.strictEqual((await extract.zipRun(file)).damaged.length, 0);
  await m.shutdown();
});

test('auto-extract finds a damaged file in the zip: only that part is fetched again, then it is extracted', async () => {
  const readme = (await extract.zipEntries(path.join(tmp, 'pack.zip'))).entries.find(e => e.name === 'readme.txt');
  const bad = readme.offset + 30 + 'readme.txt'.length + Math.floor(readme.csize / 2); // a byte inside its compressed data
  // the first time, the server sends that byte wrong; the repair asks for the entry again (from 64 bytes before it)
  routes['/flaky.zip'] = () => ({ body: ZIP, corruptAt: bad, unless: readme.offset - 64 });
  const m = mk('autorepair', { autoExtract: true });
  log.length = 0;
  const v = m.add({ url: base + '/flaky.zip', saveDir: path.join(tmp, 'autorepair', 'o'), queue: null, startNow: true });
  const x = await waitFor(m, v.id, d => d.extract && (d.extract.state === 'done' || d.extract.state === 'error'), 30000);
  assert.strictEqual(x.extract.state, 'done', JSON.stringify(x.extract));
  assert.strictEqual(fs.readFileSync(path.join(x.extract.dir, 'readme.txt'), 'utf8'), 'hello archive\n'.repeat(500));
  assert.ok(fs.readFileSync(path.join(x.saveDir, x.fileName)).equals(ZIP), 'the archive is whole');
  assert.ok(log.some(l => l.path === '/flaky.zip' && l.range.startsWith(`bytes=${readme.offset - 64}-`)), 'the broken entry was asked for again');
  await m.shutdown();
});

// ---------------- site rules ----------------

test('site rules: User-Agent, headers, connections and proxy for one site only', async () => {
  const rules = [{ pattern: '127.0.0.1', userAgent: 'RuleAgent/1', headers: 'X-Test: yes\nUser-Agent: ignored-here', connections: 1, proxy: 'none' }];
  const r = siteRules.forUrl(rules, base + '/a');
  assert.deepStrictEqual([r.userAgent, r.headers['X-Test'], r.connections, r.proxy.mode], ['RuleAgent/1', 'yes', 1, 'none']);
  assert.deepStrictEqual(siteRules.forUrl(rules, 'http://other.example/a'), {});
  assert.deepStrictEqual(siteRules.forUrl([{ pattern: 'https://127.0.0.1', userAgent: 'x' }], base + '/a'), {}, 'a scheme in the pattern limits the rule');
  assert.strictEqual(siteRules.proxyConfig('socks5://10.0.0.1:1080').socks.host, '10.0.0.1');
  assert.strictEqual(siteRules.proxyConfig('proxy.lan:3128').http.port, 3128);
  assert.strictEqual(siteRules.forUrl([{ pattern: '*.example.com', connections: 2 }], 'http://a.example.com/x').connections, 2);
  // the rule's own User-Agent header line loses to its User-Agent field? no: headers replace what the download has
  const m = mk('rules', { siteRules: [{ pattern: '127.0.0.1', userAgent: 'RuleAgent/1', headers: 'X-Test: yes', connections: 1, proxy: 'none' }], maxConnections: 8 });
  log.length = 0;
  const v = m.add({ url: base + '/rules.bin', saveDir: path.join(tmp, 'rules', 'o'), queue: null, startNow: true });
  const d = await finished(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  const mine = log.filter(l => l.path === '/rules.bin');
  assert.ok(mine.length >= 1 && mine.every(l => l.ua === 'RuleAgent/1' && l.x === 'yes'), JSON.stringify(mine));
  assert.ok(mine.filter(l => /bytes=\d+-/.test(l.range) && !/bytes=0-$/.test(l.range)).length === 0, 'one connection: the file is not split');
  assert.strictEqual(m.settings.siteRules.length, 1);
  await m.shutdown();
});

// ---------------- folders, GitHub, Hugging Face, zip parts ----------------

test('FTP listing lines: MLSD, Unix and DOS layouts', () => {
  assert.deepStrictEqual(ftp.parseListLine('type=file;size=12;modify=20240101; a b.txt', true), { name: 'a b.txt', dir: false, size: 12 });
  assert.deepStrictEqual(ftp.parseListLine('type=dir; sub', true), { name: 'sub', dir: true, size: null });
  assert.strictEqual(ftp.parseListLine('type=cdir; .', true), null);
  assert.deepStrictEqual(ftp.parseListLine('-rw-r--r--   1 owner group   1234 Jan 01 12:00 file name.zip', false), { name: 'file name.zip', dir: false, size: 1234 });
  assert.deepStrictEqual(ftp.parseListLine('drwxr-xr-x   2 owner group   4096 Mar 3  2023 folder', false), { name: 'folder', dir: true, size: null });
  assert.strictEqual(ftp.parseListLine('lrwxrwxrwx   1 o g 4 Jan 01 12:00 link -> x', false), null, 'links are not followed');
  assert.deepStrictEqual(ftp.parseListLine('01-02-24  10:00AM       <DIR>          Docs', false), { name: 'Docs', dir: true, size: null });
});

test('an FTP folder: every file in it and its subfolders downloads into the same tree', async () => {
  const m = mk('ftpdir');
  const l = await m.listFiles({ url: ftpBase + '/files/' });
  assert.strictEqual(l.kind, 'folder');
  assert.deepStrictEqual(l.files.map(f => f.name).sort(), ['deep/more/three.bin', 'deep/two.bin', 'one.bin']);
  const out = path.join(tmp, 'ftpdir', 'o');
  const r = m.addListed({ id: l.id, saveDir: out, queue: null, startNow: true });
  assert.strictEqual(r.added, 3);
  for (const v of r.downloads) { const d = await finished(m, v.id); assert.strictEqual(d.status, 'complete', d.error); }
  assert.strictEqual(fs.readFileSync(path.join(out, 'files', 'deep', 'more', 'three.bin'), 'utf8'), 'three');
  await m.shutdown();
});

test('an "Index of" page: files and subfolders below it, never above it or on another site', async () => {
  const m = mk('index');
  const l = await m.listFiles({ url: base + '/pub/' });
  assert.deepStrictEqual(l.files.map(f => f.name).sort(), ['a.txt', 'sub/b c.txt']);
  const out = path.join(tmp, 'index', 'o');
  const r = m.addListed({ id: l.id, indexes: [0, 1], saveDir: out, queue: null, startNow: true });
  for (const v of r.downloads) { const d = await finished(m, v.id); assert.strictEqual(d.status, 'complete', d.error); }
  assert.strictEqual(fs.readFileSync(path.join(out, 'pub', 'sub', 'b c.txt'), 'utf8'), 'file b c');
  await m.shutdown();
});

test('GitHub release and Hugging Face repository: their files, each checked against the published SHA-256', async () => {
  assert.deepStrictEqual(hub.parseGithub('https://github.com/a/b/releases/tag/v2'), { owner: 'a', repo: 'b', tag: 'v2' });
  assert.deepStrictEqual(hub.parseGithub('https://github.com/a/b'), { owner: 'a', repo: 'b', tag: null });
  assert.strictEqual(hub.parseGithub('https://github.com/a/b/issues'), null);
  assert.deepStrictEqual(hub.parseHf('https://huggingface.co/datasets/o/d/tree/dev/data'), { type: 'dataset', id: 'o/d', rev: 'dev', path: 'data' });
  assert.deepStrictEqual(hub.parseHf('https://huggingface.co/gpt2'), { type: 'model', id: 'gpt2', rev: 'main', path: '' });
  const m = mk('hub', { hubApi: { githubApi: base + '/gh-api', githubWeb: base, hfWeb: hubBase } });
  const g = await m.listFiles({ url: base + '/acme/tool/releases/latest' });
  assert.strictEqual(g.kind, 'github');
  assert.deepStrictEqual(g.files.map(f => f.name), ['tool.bin', 'tool-v1.2-source.zip'], 'the unsafe name is left out; the source code is offered');
  assert.strictEqual(g.files[0].hash, true);
  const out = path.join(tmp, 'hub', 'o');
  const gd = m.addListed({ id: g.id, indexes: [0], saveDir: out, queue: null, startNow: true }).downloads[0];
  const d1 = await finished(m, gd.id);
  assert.strictEqual(d1.status, 'complete', d1.error);
  assert.deepStrictEqual([d1.verified, d1.checksum.origin], ['sha256', 'published']);
  const h = await m.listFiles({ url: hubBase + '/org/model' });
  assert.strictEqual(h.kind, 'huggingface');
  assert.deepStrictEqual(h.files.map(f => f.name), ['config.json', 'weights/w.bin'], 'both pages are read');
  const hs = m.addListed({ id: h.id, saveDir: out, queue: null, startNow: true }).downloads;
  for (const v of hs) { const d = await finished(m, v.id); assert.strictEqual(d.status, 'complete', d.error); }
  assert.strictEqual(m.view(m.get(hs[1].id)).verified, 'sha256');
  assert.ok(fs.readFileSync(path.join(out, 'model', 'weights', 'w.bin')).equals(FILE));
  await m.shutdown();
});

test('files out of a zip on a server: only the picked ones are fetched, unpacked and checked', async () => {
  const m = mk('rzip');
  const l = await m.listFiles({ url: base + '/pack.zip' });
  assert.strictEqual(l.kind, 'zip');
  const names = l.files.map(f => f.name);
  const pick = [names.indexOf('readme.txt'), names.indexOf('docs/small.txt')];
  log.length = 0;
  const r = m.addListed({ id: l.id, indexes: pick, saveDir: path.join(tmp, 'rzip', 'o'), queue: null, startNow: true });
  assert.strictEqual(r.added, 1, 'one download for the picked files');
  const d = await finished(m, r.downloads[0].id);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.strictEqual(d.kind, 'zipfiles');
  const dir = path.join(d.saveDir, d.fileName);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'readme.txt'), 'utf8'), 'hello archive\n'.repeat(500));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'docs', 'small.txt'), 'utf8'), 'small file');
  assert.ok(!fs.existsSync(path.join(dir, 'docs', 'big.bin')), 'the big file was not picked');
  const sent = log.filter(l2 => l2.path === '/pack.zip').reduce((a, l2) => { const mm = /bytes=(\d+)-(\d+)/.exec(l2.range); return a + (mm ? +mm[2] - +mm[1] + 1 : ZIP.length); }, 0);
  assert.ok(sent < 100 * 1024, `far less than the 2 MB archive was fetched (${sent} bytes)`);
  await m.shutdown();
});
