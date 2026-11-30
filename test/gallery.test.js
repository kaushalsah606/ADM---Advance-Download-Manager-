'use strict';
// Picture galleries through gallery-dl (a stand-in is used here), "Download all images" collections, and downloads from
// private browser windows that are kept out of the saved list.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Manager } = require('../src/manager');
const { explain } = require('../src/gallerydownload');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-gallery-'));
process.env.ADM_TOOLS_DIR = path.join(tmp, 'tools');
process.env.ADM_FAKE_LOG = path.join(tmp, 'fake.log');
const FAKE = [process.execPath, path.join(__dirname, 'fixtures', 'fake-gallery-dl.js')];
const mk = name => {
  const m = new Manager({ dataDir: path.join(tmp, name, 'data') }).load();
  m.setSettings({ video: { ...m.settings.video, gallerydlPath: FAKE } });
  m.setCategories(m.categories.map(c => ({ ...c, dir: path.join(tmp, name, 'dl', c.id) })));
  return m;
};
const done = (m, id, ms = 20000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout ' + JSON.stringify(m.view(m.get(id))))), ms);
  const check = () => { const v = m.view(m.get(id)); if (v.status === 'complete' || v.status === 'error') { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

test('a gallery is one entry: its pictures go into a folder named after it, counted, with their size', async () => {
  const m = mk('g1');
  const v = m.addGallery({ url: 'https://commons.example.org/wiki/Category:Red_cats' });
  assert.strictEqual(v.kind, 'gallery');
  assert.strictEqual(path.basename(v.saveDir), 'commons.example.org Category Red cats');
  assert.ok(v.saveDir.startsWith(path.join(tmp, 'g1', 'dl', 'images')), 'under the Images folder');
  const d = await done(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.deepStrictEqual(d.gallery, { files: 3, skipped: 0 });
  assert.strictEqual(d.size, 1000 + 2000 + 3000);
  assert.deepStrictEqual(fs.readdirSync(d.saveDir).sort(), ['picture 1.jpg', 'picture 2.jpg', 'picture 3.jpg']);
  const args = fs.readFileSync(process.env.ADM_FAKE_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l)).pop();
  assert.strictEqual(args[args.indexOf('-D') + 1], d.saveDir);
  assert.ok(args[args.indexOf('--download-archive') + 1].startsWith(path.join(tmp, 'g1', 'data', 'galleries')), 'what was fetched is remembered in the data folder');
  assert.deepStrictEqual(args.slice(-2), ['--', 'https://commons.example.org/wiki/Category:Red_cats'], 'the address comes last, after --');
  await m.shutdown();
});

test('the same gallery again fetches only the new pictures', async () => {
  const m = mk('g2');
  const url = 'https://www.flickr.example/photos/someone/albums/123';
  process.env.ADM_FAKE_GDL_N = '2';
  const a = await done(m, m.addGallery({ url, saveDir: path.join(tmp, 'g2', 'pics') }).id);
  assert.deepStrictEqual(a.gallery, { files: 2, skipped: 0 });
  process.env.ADM_FAKE_GDL_N = '4'; // two new pictures since
  const b = await done(m, m.addGallery({ url, saveDir: path.join(tmp, 'g2', 'pics') }).id);
  delete process.env.ADM_FAKE_GDL_N;
  assert.deepStrictEqual(b.gallery, { files: 2, skipped: 2 });
  assert.strictEqual(fs.readdirSync(path.join(tmp, 'g2', 'pics')).length, 4);
  const c = await done(m, m.addGallery({ url, saveDir: path.join(tmp, 'g2', 'pics') }).id);
  assert.match(c.warning, /No new pictures/);
  await m.shutdown();
});

test('pause and resume continue the gallery; an unknown site, no pictures and a sign-in wall are explained', async () => {
  const m = mk('g3');
  process.env.ADM_FAKE_GDL_N = '8'; process.env.ADM_FAKE_STEP_MS = '120';
  const v = m.addGallery({ url: 'https://imgur.example/a/xyz' });
  await new Promise(r => { const t = setInterval(() => { if ((m.view(m.get(v.id)).gallery || {}).files >= 2) { clearInterval(t); r(); } }, 20); });
  m.stop(v.id);
  for (let t0 = Date.now(); m.view(m.get(v.id)).status !== 'paused' && Date.now() - t0 < 10000;) await new Promise(r => setTimeout(r, 30)); // gallery-dl may take a moment to end on a busy machine
  assert.strictEqual(m.view(m.get(v.id)).status, 'paused');
  delete process.env.ADM_FAKE_STEP_MS;
  m.start(v.id);
  const d = await done(m, v.id);
  delete process.env.ADM_FAKE_GDL_N;
  assert.strictEqual(d.status, 'complete');
  assert.strictEqual(fs.readdirSync(d.saveDir).length, 8, 'every picture once');
  for (const [u, re] of [['https://x.example/unsupported', /does not know this site/], ['https://x.example/empty', /No pictures were found/], ['https://x.example/login', /signed in/]]) {
    const e = await done(m, m.addGallery({ url: u }).id);
    assert.strictEqual(e.status, 'error');
    assert.match(e.error, re);
  }
  assert.throws(() => m.addGallery({ url: 'javascript:alert(1)' }), /address of a gallery/);
  assert.match(explain('[downloader.http][warning] 429 Too Many Requests').message, /limiting requests/);
  await m.shutdown();
});

test('"Download all images": the collection is in images mode and its pictures are grouped like other links', () => {
  const m = mk('img');
  const r = m.collect({ referer: 'https://blog.example/post', title: 'Holiday', kind: 'images', links: [{ url: 'https://blog.example/img/a.jpg' }, { url: 'https://cdn.example/b.webp' }] });
  const c = m.collection(r.id);
  assert.strictEqual(c.kind, 'images');
  assert.deepStrictEqual(c.packages.map(p => p.name), ['Holiday', 'Various files']);
  assert.strictEqual(m.collection(m.collect({ links: [] }).id).kind, 'links');
});

test('downloads from a private window are not written to the saved list (and are gone after a restart)', async () => {
  const dataDir = path.join(tmp, 'priv', 'data');
  let m = new Manager({ dataDir }).load();
  const a = m.add({ url: 'https://example.org/visible.zip', queue: 'main', startNow: false });
  const b = m.add({ url: 'https://example.org/secret.zip', queue: 'main', startNow: false, private: true });
  assert.ok(m.get(b.id).rec.private && !m.get(a.id).rec.private);
  m.saveNow();
  const saved = fs.readFileSync(path.join(dataDir, fs.readdirSync(dataDir).find(f => f.endsWith('.json') && !f.includes('host'))), 'utf8');
  assert.ok(saved.includes('visible.zip') && !saved.includes('secret.zip'), 'the private one is not on disk');
  await m.shutdown();
  m = new Manager({ dataDir }).load();
  assert.deepStrictEqual([...m.downloads.values()].map(d => d.rec.fileName), ['visible.zip']);
  await m.shutdown();
});
