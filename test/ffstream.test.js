'use strict';
// Streams the built-in readers can't take are recorded by FFmpeg: live HLS (until Stop, which keeps the recording),
// SAMPLE-AES HLS with a plain key, and RTMP over HTTP (rtmpt). Live DASH is recorded by the app's own live reader
// (segment by segment from the manifest's clock or timeline). DRM (FairPlay) and rtmpe stay refused.
// FFmpeg is a stand-in (test/fixtures/fake-ffmpeg.js) that records its arguments.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-ffstream-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
process.env.ADM_FAKE_FF_LOG = path.join(tmp, 'ff.log');
const FAKE = [process.execPath, path.join(__dirname, 'fixtures', 'fake-ffmpeg.js')];
const calls = () => (fs.existsSync(process.env.ADM_FAKE_FF_LOG) ? fs.readFileSync(process.env.ADM_FAKE_FF_LOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
const arg = (a, k) => a[a.indexOf(k) + 1];

const seg = '#EXTINF:4.0,\nseg{n}.ts\n';
const pages = {
  '/live/master.m3u8': '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nlo.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\nhi.m3u8\n',
  '/live/hi.m3u8': '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:100\n' + [1, 2, 3].map(n => seg.replace('{n}', n)).join(''), // no ENDLIST: live
  '/live/lo.m3u8': '#EXTM3U\n#EXT-X-TARGETDURATION:4\n' + seg.replace('{n}', 1),
  '/sa/index.m3u8': '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key.bin",IV=0x00000000000000000000000000000001\n' + [1, 2].map(n => seg.replace('{n}', n)).join('') + '#EXT-X-ENDLIST\n',
  '/fp/index.m3u8': '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"\n' + seg.replace('{n}', 1) + '#EXT-X-ENDLIST\n',
  '/dlive/live.mpd': '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" minimumUpdatePeriod="PT2S" availabilityStartTime="2026-01-01T00:00:00Z"><Period id="1"><AdaptationSet mimeType="video/mp4"><Representation id="v" bandwidth="1000000"><SegmentTemplate media="v$Number$.m4s" initialization="v-init.mp4" duration="4" timescale="1"/></Representation></AdaptationSet></Period></MPD>',
};
const AST = Date.now() - 10000; // the live stream "began" 10 s ago
const edge = () => Math.floor((Date.now() - AST) / 1000); // segments 1..edge exist
const liveMpd = timeline => {
  const e = edge(), first = Math.max(1, e - 4);
  const tpl = id => timeline
    ? `<SegmentTemplate timescale="1" startNumber="${first}" media="${id}-$Number$.m4s" initialization="${id}-init.mp4"><SegmentTimeline><S t="${first - 1}" d="1" r="${e - first}"/></SegmentTimeline></SegmentTemplate>`
    : `<SegmentTemplate timescale="1" duration="1" startNumber="1" media="${id}-$Number$.m4s" initialization="${id}-init.mp4"/>`;
  return `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" minimumUpdatePeriod="PT1S" availabilityStartTime="${new Date(AST).toISOString()}" timeShiftBufferDepth="PT5S"><Period id="p0" start="PT0S"><AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="v" bandwidth="900000">${tpl('v')}</Representation></AdaptationSet><AdaptationSet contentType="audio" mimeType="audio/mp4"><Representation id="a" bandwidth="96000">${tpl('a')}</Representation></AdaptationSet></Period></MPD>`;
};
const srv = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/dlive/n.mpd' || u === '/dlive/tl.mpd') { res.writeHead(200, { 'Content-Type': 'application/dash+xml' }); return res.end(liveMpd(u === '/dlive/tl.mpd')); }
  const m = /^\/dlive\/([va])-(init|\d+)\.(mp4|m4s)$/.exec(u);
  if (m) {
    if (m[2] !== 'init' && (+m[2] < 1 || +m[2] > edge())) { res.writeHead(404); return res.end(); } // not published yet
    res.writeHead(200); return res.end(m[1].toUpperCase() + m[2] + ';');
  }
  const p = pages[u];
  if (!p) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': req.url.endsWith('.mpd') ? 'application/dash+xml' : 'application/vnd.apple.mpegurl' }); res.end(p);
});
let base;
test.before(() => new Promise(r => srv.listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + srv.address().port; r(); })));
test.after(() => srv.close());

const mk = (name, ffmpegPath = FAKE) => { const m = new Manager({ dataDir: path.join(tmp, name, 'd') }).load(); m.setSettings({ video: { ...m.settings.video, ffmpegPath } }); return m; };
const waitFor = (m, id, pred, ms = 15000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout: ' + JSON.stringify(m.view(m.get(id))))), ms);
  const check = () => { const v = m.view(m.get(id)); if (pred(v)) { clearTimeout(t); m.off('update', check); resolve(v); } };
  m.on('update', check); check();
});

test('live HLS: recorded by FFmpeg (the best quality, copied, as MPEG-TS) until Stop, which keeps the recording', async () => {
  const m = mk('hlslive');
  try {
    const v = m.add({ url: base + '/live/master.m3u8', saveDir: path.join(tmp, 'hlslive', 'o'), queue: null, startNow: true, referer: 'https://example.com/watch', cookie: 'sid=1' });
    const r = await waitFor(m, v.id, x => x.status === 'downloading' && x.done > 8000);
    assert.match(r.warning, /live stream: it is recorded until you press Stop/);
    const a = calls().pop();
    assert.strictEqual(arg(a, '-i'), base + '/live/hi.m3u8', 'the best quality\'s playlist');
    assert.deepStrictEqual([arg(a, '-c'), arg(a, '-f')], ['copy', 'mpegts']);
    assert.match(arg(a, '-headers'), /Referer: https:\/\/example\.com\/watch\r\n/);
    assert.match(arg(a, '-headers'), /Cookie: sid=1\r\n/);
    assert.ok(a.includes('-reconnect'), 'a live stream reconnects after a dropped connection');
    await m.stop(v.id);
    const d = m.view(m.get(v.id));
    assert.strictEqual(d.status, 'complete', d.error);
    assert.strictEqual(d.fileName, 'master.ts');
    assert.match(d.warning, /stopped by you and kept/);
    const file = fs.readFileSync(path.join(d.saveDir, d.fileName));
    assert.ok(file.length > 8000 && file.subarray(-3).toString() === 'END', 'FFmpeg finished the file cleanly (q), not killed');
  } finally { await m.shutdown(); }
});

test('SAMPLE-AES with a plain key: FFmpeg decrypts it into an MP4; FairPlay (DRM) stays refused', async () => {
  const m = mk('sa');
  try {
    const v = m.add({ url: base + '/sa/index.m3u8', saveDir: path.join(tmp, 'sa', 'o'), queue: null, startNow: true });
    const d = await waitFor(m, v.id, x => x.status === 'complete' || x.status === 'error');
    assert.strictEqual(d.status, 'complete', d.error);
    assert.strictEqual(d.fileName, 'index.mp4');
    assert.match(d.warning, /SAMPLE-AES encryption: downloaded with FFmpeg/);
    const a = calls().pop();
    assert.deepStrictEqual([arg(a, '-i'), arg(a, '-f'), arg(a, '-movflags')], [base + '/sa/index.m3u8', 'mp4', '+faststart']);
    const fp = m.add({ url: base + '/fp/index.m3u8', saveDir: path.join(tmp, 'sa', 'o2'), queue: null, startNow: true });
    const e = await waitFor(m, fp.id, x => x.status === 'error' || x.status === 'complete');
    assert.strictEqual(e.status, 'error'); assert.match(e.error, /DRM-protected/);
  } finally { await m.shutdown(); }
});

for (const kind of ['n', 'tl']) {
  test(`live DASH (${kind === 'n' ? 'numbered segments from the clock' : 'a moving timeline window'}): from the live edge, every new segment once, in order; Stop joins video and audio`, async () => {
    const m = mk('dl' + kind);
    try {
      const v = m.add({ url: base + '/dlive/' + kind + '.mpd', saveDir: path.join(tmp, 'dl' + kind, 'o'), queue: null, startNow: true });
      const during = await waitFor(m, v.id, x => x.status === 'downloading' && x.done > 0);
      assert.match(during.warning, /live stream: it is recorded until you press Stop/);
      await new Promise(r => setTimeout(r, 3500));
      await m.stop(v.id);
      const d = m.view(m.get(v.id));
      assert.strictEqual(d.status, 'complete', d.error);
      assert.strictEqual(d.fileName, kind + '.mkv');
      assert.match(d.warning, /stopped by you and kept/);
      const join = calls().pop();
      assert.deepStrictEqual([arg(join, '-f'), arg(join, '-c')], ['matroska', 'copy']);
      const [video, audio] = fs.readFileSync(path.join(d.saveDir, d.fileName), 'latin1').split('\n').map(t => t.replace(/^#track\d+:/, '').split(';').filter(Boolean));
      for (const [name, track, init] of [['video', video, 'Vinit'], ['audio', audio, 'Ainit']]) {
        assert.strictEqual(track[0], init, name + ': the init segment first');
        const nums = track.slice(1).map(x => +x.slice(1));
        assert.ok(nums.length >= 3, name + ': several segments: ' + nums);
        nums.forEach((n, i) => { if (i) assert.strictEqual(n, nums[i - 1] + 1, name + ': each segment once, in order: ' + nums); });
        assert.ok(nums[0] >= 8, name + ': started at the live edge, not at the beginning: ' + nums[0]);
      }
    } finally { await m.shutdown(); }
  });
}

test('RTMP over HTTP (rtmpt) through FFmpeg as FLV; rtmpe stays refused', async () => {
  const m = mk('more');
  try {
    const t = m.add({ url: 'rtmpt://127.0.0.1:1/vod/clip', saveDir: path.join(tmp, 'more', 'o2'), queue: null, startNow: true });
    const td = await waitFor(m, t.id, x => x.status === 'complete' || x.status === 'error');
    assert.strictEqual(td.status, 'complete', td.error);
    assert.strictEqual(td.fileName, 'clip.flv');
    assert.deepStrictEqual([arg(calls().pop(), '-i'), arg(calls().pop(), '-f')], ['rtmpt://127.0.0.1:1/vod/clip', 'flv']);
    const e = m.add({ url: 'rtmpe://127.0.0.1:1/vod/x', saveDir: path.join(tmp, 'more', 'o3'), queue: null, startNow: true });
    const ed = await waitFor(m, e.id, x => x.status === 'error');
    assert.match(ed.error, /Encrypted RTMP \(rtmpe\) is a protection scheme/);
  } finally { await m.shutdown(); }
});

test('without FFmpeg such a stream says what is needed; an FFmpeg error is passed on plainly', async () => {
  const m = mk('noff', path.join(tmp, 'no-ffmpeg.exe'));
  try {
    const v = m.add({ url: base + '/live/master.m3u8', saveDir: path.join(tmp, 'noff', 'o'), queue: null, startNow: true });
    const d = await waitFor(m, v.id, x => x.status === 'error');
    assert.match(d.error, /needs FFmpeg: install it in Options → Video/);
  } finally { await m.shutdown(); }
  pages['/live/fail.m3u8'] = '#EXTM3U\n' + seg.replace('{n}', 1); // live, and FFmpeg fails on it
  const m2 = mk('fffail');
  try {
    const v = m2.add({ url: base + '/live/fail.m3u8', saveDir: path.join(tmp, 'fffail', 'o'), queue: null, startNow: true });
    const d = await waitFor(m2, v.id, x => x.status === 'error');
    assert.match(d.error, /FFmpeg could not record the stream: .*404 Not Found/);
  } finally { await m2.shutdown(); }
});
