'use strict';
// The speed work on the engine: the probe's answer is the first connection, background writes (positions never claim
// unwritten bytes), slow connections are dropped, servers' connection limits are learned, big part files are sparse.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { Manager } = require('../src/manager');
const hostLimits = require('../src/hostlimits');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-speed-test-'));
const DATA = crypto.randomBytes(12 * 1024 * 1024);
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// per path: what each request asked for, when, and how it ended
const log = [];
const state = { active: 0, maxActive: 0, crawlIndex: -1, n: 0, bigGate: null, bigSize: 72 * 1024 * 1024 };
let BIG = null;

const origin = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x').pathname;
  const data = u === '/big' ? BIG : DATA;
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const start = range ? +range[1] : 0;
  const end = range && range[2] ? Math.min(+range[2], data.length - 1) : data.length - 1;
  const entry = { path: u, range: req.headers.range || '', start, end, t: Date.now(), closedAt: 0, sent: 0, index: state.n++ };
  log.push(entry);
  if (u === '/limited') { // allows two connections at once; more get 503 right away
    if (state.active >= 2) { entry.refused = true; res.writeHead(503); return res.end(); }
  }
  state.active++; state.maxActive = Math.max(state.maxActive, state.active);
  res.on('close', () => { state.active--; entry.closedAt = Date.now(); });
  const body = data.subarray(start, end + 1);
  const headers = { 'Content-Length': body.length, 'Accept-Ranges': 'bytes', ETag: '"v1"' };
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${data.length}`;
  // /stuck: the request with index stuckIndex sends nothing for 20 s (a connection stuck before its first byte)
  const stuck = u === '/stuck' && entry.index === state.stuckIndex;
  // /slowone: the request with index crawlIndex crawls (16 KB/s); every other one sends 1 MB/s
  // /limited: 2 MB/s per connection
  // /big: the first 256 KB of every answer, then it waits for the test to let it go on
  const crawl = u === '/slowone' && entry.index === state.crawlIndex;
  const step = crawl ? 1024 : 64 * 1024;
  const pause = u === '/big' ? 0 : crawl ? 62 : u === '/slowone' || u === '/stuck' ? 62 : u === '/limited' ? 31 : 0;
  let off = 0;
  const pump = async () => {
    if (stuck) await sleep(20000);
    if (res.destroyed) return;
    res.writeHead(range ? 206 : 200, headers);
    while (off < body.length && !res.destroyed) {
      if (u === '/big' && off >= 256 * 1024 && state.bigGate) await state.bigGate;
      const chunk = body.subarray(off, off + step); off += chunk.length; entry.sent += chunk.length;
      if (!res.write(chunk)) await new Promise(r => res.once('drain', r));
      if (pause) await sleep(pause);
    }
    res.end();
  };
  pump().catch(() => {});
});

let base;
test.before(async () => { await new Promise(r => origin.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${origin.address().port}`; });
test.after(() => { origin.closeAllConnections?.(); origin.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

const mk = (name, s = {}) => {
  const m = new Manager({ dataDir: path.join(tmp, name, 'data') }).load();
  m.setSettings({ minSplitBytes: 64 * 1024, rampMs: 30, retryIntervalMs: 1000, ...s });
  return m;
};
const waitFor = (m, id, pred, ms = 30000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => { m.off('update', check); reject(new Error('timeout; ' + JSON.stringify(m.view(m.get(id))))); }, ms);
  const check = () => { const v = m.view(m.get(id)); if (pred(v)) { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});
const finished = (m, id, ms) => waitFor(m, id, v => v.status === 'complete' || v.status === 'error', ms);

test('a new download asks for the whole file once: the probe answer is the first connection (no bytes=0-0 round trip)', async () => {
  log.length = 0;
  const m = mk('first', { maxConnections: 4, smartSplit: false }); // counts connections: a fast local file would otherwise come over one
  const v = m.add({ url: base + '/plain', saveDir: path.join(tmp, 'first', 'o'), queue: null, startNow: true });
  const d = await finished(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.strictEqual(sha(fs.readFileSync(path.join(d.saveDir, d.fileName))), sha(DATA));
  const mine = log.filter(r => r.path === '/plain');
  assert.strictEqual(mine[0].range, 'bytes=0-', 'first request: the whole file from byte 0');
  assert.ok(!mine.some(r => r.range === 'bytes=0-0'), 'no separate one-byte probe');
  assert.strictEqual(mine.filter(r => r.start === 0).length, 1, 'byte 0 is asked for once');
  assert.ok(mine.length >= 2, 'more connections split the file');
  await m.shutdown();
});

test('paused mid-way: every saved position covers bytes that are really on disk (background writes)', async () => {
  const m = mk('pause', { maxConnections: 6, speedLimit: 3 * 1024 * 1024, limiterOn: true });
  const v = m.add({ url: base + '/plain', saveDir: path.join(tmp, 'pause', 'o'), queue: null, startNow: true });
  await waitFor(m, v.id, x => x.done > 2 * 1024 * 1024);
  const dl = m.get(v.id);
  await dl.stop();
  const segs = dl.rec.segments.map(g => ({ ...g }));
  const disk = fs.readFileSync(dl.partPath);
  let claimed = 0;
  for (const g of segs) {
    claimed += g.p - g.s;
    assert.ok(disk.subarray(g.s, g.p).equals(DATA.subarray(g.s, g.p)), `segment ${g.s}-${g.p} is on disk`);
  }
  assert.ok(claimed > 0, 'something was saved');
  m.setSettings({ speedLimit: 0 });
  m.start(v.id);
  const d = await finished(m, v.id);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.strictEqual(sha(fs.readFileSync(path.join(d.saveDir, d.fileName))), sha(DATA));
  await m.shutdown();
});

async function crawlRun(name, shedSlow) {
  log.length = 0; state.n = 0; state.crawlIndex = 2; // the third request crawls
  const m = mk(name, { maxConnections: 4, autoTune: false, rampMs: 30, shedSlow });
  const t0 = Date.now();
  const v = m.add({ url: base + '/slowone', saveDir: path.join(tmp, name, 'o'), queue: null, startNow: true });
  const d = await finished(m, v.id, 60000);
  assert.strictEqual(d.status, 'complete', d.error);
  assert.strictEqual(sha(fs.readFileSync(path.join(d.saveDir, d.fileName))), sha(DATA));
  const crawler = log.find(r => r.path === '/slowone' && r.index === 2);
  await m.shutdown();
  return { ms: Date.now() - t0, crawlerMs: crawler.closedAt - crawler.t };
}

test('a connection far slower than the others is dropped and its part fetched again', async () => {
  const on = await crawlRun('shed-on', true);
  assert.ok(on.crawlerMs < 3500, `the crawling connection is dropped soon after the 2 s grace (${on.crawlerMs} ms)`);
  const off = await crawlRun('shed-off', false);
  assert.ok(off.crawlerMs > on.crawlerMs + 1000, `without it the crawler holds on (${off.crawlerMs} vs ${on.crawlerMs} ms)`);
  assert.ok(on.ms < off.ms, `and the download ends sooner (${on.ms} vs ${off.ms} ms)`);
});

test('a connection stuck before its first byte: a free connection takes its part over', async () => {
  log.length = 0; state.n = 0; state.stuckIndex = 2; // the third request gets stuck
  const m = mk('stuck', { maxConnections: 4 });
  const t0 = Date.now();
  const v = m.add({ url: base + '/stuck', saveDir: path.join(tmp, 'stuck', 'o'), queue: null, startNow: true });
  const d = await finished(m, v.id, 60000);
  const ms = Date.now() - t0;
  assert.strictEqual(d.status, 'complete', d.error);
  assert.strictEqual(sha(fs.readFileSync(path.join(d.saveDir, d.fileName))), sha(DATA));
  const st = log.find(r => r.path === '/stuck' && r.index === 2);
  assert.ok(st.closedAt && st.closedAt - st.t < 5000, 'the stuck request was cancelled early: ' + (st.closedAt - st.t) + ' ms');
  assert.ok(ms < 10000, 'the download did not wait for the stuck connection (20 s): ' + ms + ' ms');
  await m.shutdown();
});

test('a server that refuses extra connections: its limit is learned and later downloads stay under it', async () => {
  const host = new URL(base).host;
  hostLimits.forget(host);
  state.maxActive = 0; log.length = 0;
  const m = mk('limited', { maxConnections: 8 });
  const v1 = m.add({ url: base + '/limited', saveDir: path.join(tmp, 'limited', 'o'), queue: null, startNow: true });
  const d1 = await finished(m, v1.id, 60000);
  assert.strictEqual(d1.status, 'complete', d1.error);
  assert.strictEqual(hostLimits.capFor(host), 2, 'learned: two connections at once');
  const refusedFirst = log.filter(r => r.path === '/limited' && r.refused).length;
  assert.ok(refusedFirst >= 2, 'the first download was turned away: ' + refusedFirst);
  for (let i = 0; i < 100 && state.active > 0; i++) await sleep(20); // the first download's connections have closed on the server
  log.length = 0;
  const v2 = m.add({ url: base + '/limited?again', saveDir: path.join(tmp, 'limited', 'o2'), queue: null, startNow: true });
  const d2 = await finished(m, v2.id, 60000);
  assert.strictEqual(d2.status, 'complete', d2.error);
  assert.strictEqual(sha(fs.readFileSync(path.join(d2.saveDir, d2.fileName))), sha(DATA));
  const refusedLater = log.filter(r => r.path === '/limited' && r.refused).length;
  assert.ok(refusedLater <= 1, 'the second download opens no connections only to be refused: ' + refusedLater);
  await m.shutdown();
  // kept in the data folder for the next start
  await sleep(1200);
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'limited', 'data', 'host_limits.json'), 'utf8'));
  assert.strictEqual(saved[host].cap, 2);
});

test('learned limits: the highest count wins, they are forgotten after a day, and are read back from the file', () => {
  const f = path.join(tmp, 'hl.json');
  hostLimits.setFile(f);
  hostLimits.learn('a.example', 3);
  hostLimits.learn('a.example', 2);
  assert.strictEqual(hostLimits.capFor('a.example'), 3);
  assert.strictEqual(hostLimits.capFor('b.example'), 0);
  hostLimits.learn('b.example', 0); // nothing was received: nothing learned
  assert.strictEqual(hostLimits.capFor('b.example'), 0);
  fs.writeFileSync(f, JSON.stringify({ 'old.example': { cap: 2, at: Date.now() - hostLimits.DECAY_MS - 1 }, 'new.example': { cap: 5, at: Date.now() } }));
  hostLimits.setFile(f);
  assert.strictEqual(hostLimits.capFor('old.example'), 0, 'too old');
  assert.strictEqual(hostLimits.capFor('new.example'), 5);
});

test('Windows: a big part file is sparse while downloading and a normal file when complete', { skip: process.platform !== 'win32' }, async () => {
  BIG = Buffer.alloc(state.bigSize);
  for (let i = 0; i < BIG.length; i += 4096) BIG.writeUInt32LE(i, i); // distinct content at every page
  let release; state.bigGate = new Promise(r => { release = r; });
  const m = mk('sparse', { maxConnections: 4 });
  const v = m.add({ url: base + '/big', saveDir: path.join(tmp, 'sparse', 'o'), queue: null, startNow: true });
  const dl = m.get(v.id);
  for (let i = 0; i < 200 && !dl.rec.sparse; i++) await sleep(50);
  assert.strictEqual(dl.rec.sparse, true, 'marked sparse');
  assert.match(execFileSync('fsutil', ['sparse', 'queryflag', dl.partPath], { encoding: 'utf8' }), /is set as sparse/i);
  release(); state.bigGate = null;
  const d = await finished(m, v.id, 60000);
  assert.strictEqual(d.status, 'complete', d.error);
  const final = path.join(d.saveDir, d.fileName);
  assert.match(execFileSync('fsutil', ['sparse', 'queryflag', final], { encoding: 'utf8' }), /not set as sparse/i);
  assert.strictEqual(sha(fs.readFileSync(final)), sha(BIG));
  await m.shutdown();
  BIG = null;
});
