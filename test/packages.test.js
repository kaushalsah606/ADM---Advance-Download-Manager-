'use strict';
// Link grabber packages: split-archive volumes together, the page's links, "Various files"; each link checked online;
// per package a folder, a password, "Extract when done" (after the last volume, from the first) and "Delete archives after extracting".
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const extractLib = require('../src/extract');
const pkg = require('../src/packages');
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-pkg-'));
const files = new Map(); // served name -> { body, delayMs }
const origin = http.createServer((req, res) => {
  const name = decodeURIComponent(req.url.split('?')[0].slice(1));
  const f = files.get(name);
  if (!f) { res.writeHead(404); return res.end(); }
  const send = () => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const h = { 'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream' };
    if (m) { const a = +m[1], b = m[2] ? Math.min(+m[2], f.body.length - 1) : f.body.length - 1; res.writeHead(206, { ...h, 'Content-Range': `bytes ${a}-${b}/${f.body.length}`, 'Content-Length': b - a + 1 }); return res.end(f.body.subarray(a, b + 1)); }
    res.writeHead(200, { ...h, 'Content-Length': f.body.length }); res.end(f.body);
  };
  f.delayMs && !/bytes=0-0$/.test(req.headers.range || '') ? setTimeout(send, f.delayMs) : send();
});
let base;
test.before(async () => { await new Promise(r => origin.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${origin.address().port}/`; });
test.after(() => { origin.closeAllConnections?.(); origin.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

const mk = name => { const m = new Manager({ dataDir: path.join(tmp, name, 'data') }).load(); m.setSettings({ minSplitBytes: 64 * 1024, retryIntervalMs: 200 }); m.setCategories(m.categories.map(c => ({ ...c, dir: path.join(tmp, name, 'dl', c.id) }))); return m; };
const wait = async (fn, ms = 20000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 30)); } };

test('volumes: .partN.rar, .rNN with .rar, .7z.001, .zip.001, .zNN with .zip; the first volume is the one to open', () => {
  assert.deepStrictEqual(pkg.volumeOf('Movie.part02.rar'), { set: 'Movie', kind: 'rar', index: 2, first: false });
  assert.strictEqual(pkg.volumeOf('Movie.part1.rar').first, true);
  assert.strictEqual(pkg.volumeOf('a.7z.001').first, true);
  assert.strictEqual(pkg.volumeOf('a.zip.003').index, 3);
  assert.strictEqual(pkg.volumeOf('plain.rar'), null);
  const sets = pkg.archiveSets(['old.rar', 'old.r00', 'old.r01', 'z.zip', 'z.z01', 'lone.zip', 'm.part1.rar', 'm.part2.rar']);
  assert.deepStrictEqual(sets.map(s => [s.name, s.first, s.members.length]).sort(), [['m', 'm.part1.rar', 2], ['old', 'old.rar', 3], ['z', 'z.zip', 2]]);
});

test('a page\'s links become packages; each link is checked online (404 = offline, unticked in the dialog)', async () => {
  files.set('show.part1.rar', { body: Buffer.alloc(1000, 1) }); files.set('show.part2.rar', { body: Buffer.alloc(500, 2) });
  files.set('notes.txt', { body: Buffer.from('hi') });
  const m = mk('group');
  const c = m.collect({ referer: base + 'post/1', title: 'My post - Blog', links: [
    { url: base + 'show.part1.rar' }, { url: base + 'show.part2.rar' }, { url: base + 'notes.txt' }, { url: base + 'gone.zip' }, { url: 'https://elsewhere.example/x.bin' }] });
  const col = m.collection(c.id);
  assert.deepStrictEqual(col.packages.map(p => p.name), ['show', 'My post', 'Various files']);
  assert.deepStrictEqual(col.items.map(i => i.pkg), ['a0', 'a0', 'p', 'p', 'v']);
  await wait(() => !col.checking);
  const st = Object.fromEntries(col.items.map(i => [i.name, i.state]));
  assert.strictEqual(st['show.part1.rar'], 'online');
  assert.strictEqual(col.items[0].size, 1000, 'the size is known before downloading');
  assert.strictEqual(st['gone.zip'], 'offline');
  assert.ok(['unknown', 'offline'].includes(st['x.bin']), 'an unreachable site is not called online');
  await m.shutdown();
});

test('"Extract when done": after the last volume, from the first, with the package\'s password; then the volumes are deleted', async () => {
  // 7-Zip is stood in for: the test records which file is opened, when, and with which password
  const calls = [];
  const real = extractLib.extract;
  extractLib.extract = async (file, o) => {
    const dir = path.dirname(file);
    calls.push({ file: path.basename(file), password: o.password, force7z: o.force7z, present: fs.readdirSync(dir).filter(f => /\.part\d\.rar$/.test(f)).length });
    const out = path.join(dir, 'show'); fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'episode.mkv'), 'video');
    return { dir: out, files: 1 };
  };
  try {
    files.set('show.part1.rar', { body: crypto.randomBytes(300000) });
    files.set('show.part2.rar', { body: crypto.randomBytes(200000), delayMs: 600 }); // arrives last
    files.set('notes.txt', { body: Buffer.from('hi') });
    const m = mk('extract');
    const c = m.collect({ referer: base + 'post/2', title: 'Post', links: [{ url: base + 'show.part1.rar' }, { url: base + 'show.part2.rar' }, { url: base + 'notes.txt' }] });
    const col = m.collection(c.id);
    await wait(() => !col.checking);
    const res = m.collectAdd(c.id, { items: col.items.map(i => ({ url: i.url })), startNow: true, queue: null, packages: [{ key: 'a0', folder: 'My Show', password: 's3cret', extract: true, deleteArchives: true }] });
    assert.strictEqual(res.added, 3);
    const recs = () => [...m.downloads.values()].map(d => d.rec);
    const vols = recs().filter(r => /\.rar$/.test(r.fileName));
    assert.ok(vols.every(r => path.basename(r.saveDir) === 'My Show' && r.pkg && r.pkg.password === 's3cret'), 'the volumes go to the package folder');
    assert.notStrictEqual(path.basename(recs().find(r => r.fileName === 'notes.txt').saveDir), 'My Show', 'other packages keep their own place');
    await wait(() => recs().every(r => r.status === 'complete'));
    const first = recs().find(r => r.fileName === 'show.part1.rar');
    await wait(() => first.extract && first.extract.state === 'done');
    assert.strictEqual(calls.length, 1, 'extracted once, not once per volume');
    assert.deepStrictEqual(calls[0], { file: 'show.part1.rar', password: 's3cret', force7z: true, present: 2 }, 'from the first volume, when both were there');
    await wait(() => !fs.existsSync(path.join(first.saveDir, 'show.part1.rar')) && !fs.existsSync(path.join(first.saveDir, 'show.part2.rar')));
    assert.ok(fs.existsSync(path.join(first.saveDir, 'show', 'episode.mkv')));
    await m.shutdown();
  } finally { extractLib.extract = real; }
});

test('without a package, auto-extract also waits for every volume of a split archive', async () => {
  const calls = [];
  const real = extractLib.extract;
  extractLib.extract = async (file, o) => { calls.push({ file: path.basename(file), force7z: o.force7z }); const d = path.join(path.dirname(file), 'x'); fs.mkdirSync(d, { recursive: true }); return { dir: d, files: 1 }; };
  try {
    files.set('pack.7z.001', { body: crypto.randomBytes(200000) });
    files.set('pack.7z.002', { body: crypto.randomBytes(100000), delayMs: 500 });
    const m = mk('auto');
    m.setSettings({ autoExtract: true });
    const dir = path.join(tmp, 'auto', 'same');
    for (const n of ['pack.7z.001', 'pack.7z.002']) m.add({ url: base + n, saveDir: dir, queue: null, startNow: true });
    await wait(() => [...m.downloads.values()].every(d => d.rec.status === 'complete'));
    await wait(() => calls.length >= 1);
    await new Promise(r => setTimeout(r, 300));
    assert.deepStrictEqual(calls, [{ file: 'pack.7z.001', force7z: true }]);
    await m.shutdown();
  } finally { extractLib.extract = real; }
});

const sevenZip = extractLib.sevenZip('');
test('with 7-Zip: a real password-protected split archive is extracted with the package password', { skip: !sevenZip || (process.platform !== 'win32' && !(() => { try { execFileSync('7z', ['i'], { stdio: 'ignore' }); return true; } catch { return false; } })()) ? '7-Zip is not installed here' : false }, async () => {
  const work = path.join(tmp, 'real-src'); fs.mkdirSync(work, { recursive: true });
  const secret = crypto.randomBytes(400000);
  fs.writeFileSync(path.join(work, 'secret.bin'), secret);
  execFileSync(sevenZip, ['a', '-t7z', '-v150k', '-pP4ss', '-mhe=on', path.join(work, 'vault.7z'), path.join(work, 'secret.bin')], { stdio: 'ignore' });
  const vols = fs.readdirSync(work).filter(f => /^vault\.7z\.\d{3}$/.test(f)).sort();
  assert.ok(vols.length >= 3);
  for (const v of vols) files.set(v, { body: fs.readFileSync(path.join(work, v)) });
  const m = mk('real');
  const c = m.collect({ referer: base + 'p', title: 'P', links: vols.map(v => ({ url: base + v })) });
  const col = m.collection(c.id);
  await wait(() => !col.checking);
  m.collectAdd(c.id, { items: col.items.map(i => ({ url: i.url })), startNow: true, queue: null, packages: [{ key: 'a0', folder: 'vault', password: 'P4ss', extract: true }] });
  const first = await wait(() => [...m.downloads.values()].map(d => d.rec).find(r => r.fileName === 'vault.7z.001' && r.extract && ['done', 'error'].includes(r.extract.state)), 60000);
  assert.strictEqual(first.extract.state, 'done', first.extract.error);
  assert.ok(fs.readFileSync(path.join(first.extract.dir, 'secret.bin')).equals(secret));
  await m.shutdown();
});
