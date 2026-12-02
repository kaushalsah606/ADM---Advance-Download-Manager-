'use strict';
process.env.ADM_SECRETS = process.env.ADM_SECRETS || 'file'; // tests never write to the real password store
process.env.ADM_TEST_NO_LAN = '1'; // no UPnP or local peer discovery on the real network during tests
// Drives the real web UI (public/index.html) in jsdom against a live Advance Download Manager server + local origin.
// Optional dev test:  npm i --no-save jsdom@24  &&  node test-ui/ui.test.js
const { JSDOM } = require('jsdom');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
const { Manager } = require(path.join(ROOT, 'src/manager'));
const { createServer } = require(path.join(ROOT, 'src/server'));

const DATA = crypto.randomBytes(800 * 1024);
// a small two-file torrent whose only tracker is on this computer (never contacted): nothing goes to the internet
const T = require(path.join(ROOT, 'src/torrent'));
const TPL = 16384, TA = crypto.randomBytes(TPL + 10), TB = crypto.randomBytes(TPL * 2 + 3), TALL = Buffer.concat([TA, TB]);
const TORRENT = T.encode({ announce: 'http://127.0.0.1:1/announce', info: { name: 'uipack', 'piece length': TPL,
  pieces: Buffer.concat([...Array(Math.ceil(TALL.length / TPL)).keys()].map(i => crypto.createHash('sha1').update(TALL.subarray(i * TPL, (i + 1) * TPL)).digest())),
  files: [{ length: TA.length, path: ['one.bin'] }, { length: TB.length, path: ['sub', 'two.bin'] }] } });
const origin = http.createServer((req, res) => {
  if (req.url === '/feed.xml') { res.writeHead(200, { 'Content-Type': 'application/rss+xml' }); return res.end('<rss version="2.0"><channel><title>UI feed</title><item><title>Distro 3.0</title><guid>d3</guid><enclosure url="http://example.org/d3.torrent" type="application/x-bittorrent" length="5"/></item></channel></rss>'); }
  if (req.url === '/t/uipack.torrent') { res.writeHead(200, { 'Content-Type': 'application/x-bittorrent' }); return res.end(TORRENT); }
  if (req.url === '/pub/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<h1>Index of /pub</h1><a href="../">up</a><a href="a.bin">a.bin</a><a href="b.bin">b.bin</a>'); }
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const s = m ? +m[1] : 0, e = m && m[2] ? +m[2] : DATA.length - 1;
  const h = { 'Content-Length': e - s + 1, 'Accept-Ranges': 'bytes' };
  if (m) h['Content-Range'] = `bytes ${s}-${e}/${DATA.length}`;
  res.writeHead(m ? 206 : 200, h); res.end(DATA.subarray(s, e + 1));
});

const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ' + extra}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const wait = (cond, ms = 8000) => new Promise((res, rej) => { const t0 = Date.now(); (function poll() { let v; try { v = cond(); } catch { /* retry */ } if (v) return res(v); if (Date.now() - t0 > ms) return rej(new Error('wait timeout: ' + cond)); setTimeout(poll, 50); })(); });

(async () => {
  await new Promise(r => origin.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${origin.address().port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-ui-'));
  const mgr = new Manager({ dataDir: path.join(tmp, 'data') }).load();
  mgr.categories.forEach(c => { c.dir = path.join(tmp, 'dl', c.id); });
  const srv = createServer(mgr, { port: 0 });
  const port = await srv.listen();
  const pageUrl = `http://127.0.0.1:${port}/`;

  const html = await (await fetch(pageUrl)).text();
  const errors = [];
  const setupWindow = w => {
      w.fetch = (u, o) => fetch(new URL(u, pageUrl), o);
      w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
      w.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new w.Event('close')); };
      w.HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {}, set fillStyle(v) {} });
      w.URL.createObjectURL = () => 'blob:x'; w.URL.revokeObjectURL = () => {};
      w.prompt = () => null; w.confirm = () => true;
      // tiny EventSource over fetch streaming
      w.EventSource = class {
        constructor(u) { this.l = {}; this.ac = new AbortController(); this.run(new URL(u, pageUrl)); }
        addEventListener(t, f) { (this.l[t] = this.l[t] || []).push(f); }
        async run(u) {
          const r = await fetch(u, { signal: this.ac.signal }); const rd = r.body.getReader(), dec = new TextDecoder(); let buf = '';
          for (;;) {
            const { value, done } = await rd.read().catch(() => ({ done: true })); if (done) return; buf += dec.decode(value);
            let i; while ((i = buf.indexOf('\n\n')) >= 0) { const ev = buf.slice(0, i); buf = buf.slice(i + 2); const t = /event: (.*)/.exec(ev), d = /data: (.*)/.exec(ev); if (t && d) (this.l[t[1]] || []).forEach(f => f({ data: d[1] })); }
          }
        }
        close() { this.ac.abort(); }
      };
      w.addEventListener('error', e => errors.push(String(e.error || e.message)));
  };
  const dom = new JSDOM(html, { url: pageUrl, runScripts: 'dangerously', pretendToBeVisual: true, beforeParse: setupWindow });
  const w = dom.window, d = w.document, $ = s => d.querySelector(s), $$ = s => [...d.querySelectorAll(s)];
  const click = el => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  const fire = (el, t = 'input') => el.dispatchEvent(new w.Event(t, { bubbles: true }));
  await wait(() => w.eval('S').categories.length);

  check('page loads, menu bar + columns render', $$('#menubar button').length > 10 && $$('#head th').length === 7);

  // ---- Add URL end to end ----
  click($('#bAdd')); await wait(() => $('#dAdd').hasAttribute('open'));
  $('#fAdd').elements.url.value = base + '/files/movie.bin';
  const sd = path.join(tmp, 'out1'); $('#fAdd').elements.saveDir.value = sd;
  click($('#aProbe')); await wait(() => $('#fAdd').elements.fileName.value === 'movie.bin');
  check('Check file fills in the file name (as text, not a placeholder) and size', $('#aSize').textContent !== 'Unknown', $('#aSize').textContent);
  check('an unchanged looked-up name is not sent as a fixed name', w.eval('addBody(false)').fileName === undefined);
  $('#fAdd').dispatchEvent(new w.Event('submit', { cancelable: true }));
  await wait(() => $$('#rows tr[data-id]').length === 1 && /complete/.test($('#rows').textContent));
  check('download runs to completion and row shows it', fs.existsSync(path.join(sd, 'movie.bin')) && fs.statSync(path.join(sd, 'movie.bin')).size === DATA.length);

  // ---- duplicate dialog ----
  $('#fAdd').elements.url.value = base + '/files/movie.bin'; click($('#bAdd')); await wait(() => $('#dAdd').hasAttribute('open'));
  $('#fAdd').elements.url.value = base + '/files/movie.bin';
  $('#fAdd').dispatchEvent(new w.Event('submit', { cancelable: true }));
  await wait(() => $$('#dyn dialog[open]').some(x => /Duplicate download link/.test(x.textContent)));
  check('duplicate link policy dialog is offered', true);
  click($$('#dyn dialog[open] button').find(b => b.textContent === 'Cancel'));

  // ---- detail panel: per-file speed limiter + options ----
  click($('#rows tr[data-id]')); await wait(() => $('#dLim'));
  $('#dLim').value = '300'; click($('#dApply'));
  await wait(() => w.eval('[...dl.values()]')[0].speedLimit === 300 * 1024).catch(() => {});
  check('per-file Speed Limiter value is stored', w.eval('[...dl.values()]')[0].speedLimit === 300 * 1024);

  // ---- sorting + column chooser + find ----
  click($('#head th[data-c="name"]')); check('header click sorts (arrow shown)', /[▲▼]/.test($('#head').textContent));
  w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true })); d.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
  check('Ctrl-F opens the find bar', $('#findbar').classList.contains('on'));
  $('#fText').value = 'zzz-nothing'; fire($('#fText')); check('find filters the list', $$('#rows tr[data-id]').length === 0);
  $('#fText').value = 'MOVIE'; fire($('#fText')); check('find is case-insensitive by default', $$('#rows tr[data-id]').length === 1);
  $('#fCase').checked = true; fire($('#fCase')); check('Match case option works', $$('#rows tr[data-id]').length === 0);
  click($('#fClose'));
  // top-bar "Search in the List"
  const all = $$('#rows tr[data-id]').length;
  $('#tSearch').value = 'zzz-nothing'; fire($('#tSearch')); check('top-bar search filters the list', $$('#rows tr[data-id]').length === 0);
  $('#tSearch').value = 'MOVIE'; fire($('#tSearch')); check('top-bar search matches the file name, any case', $$('#rows tr[data-id]').length === 1);
  $('#tSearch').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  check('Escape clears the top-bar search', $('#tSearch').value === '' && $$('#rows tr[data-id]').length === all);

  // ---- batch dialog ----
  w.eval('batchDialog("http://h/img*.jpg")'); await wait(() => $$('#dyn dialog[open]').length);
  let dlg = $$('#dyn dialog[open]').pop();
  dlg.querySelector('#bFrom').value = '8'; dlg.querySelector('#bTo').value = '11'; dlg.querySelector('#bWidth').value = '3';
  click([...dlg.querySelectorAll('button')].find(b => b.textContent === 'Preview'));
  await wait(() => /4 files/.test(dlg.querySelector('#bInfo').textContent));
  check('batch preview lists count/first/last', /img008\.jpg/.test(dlg.querySelector('#bInfo').textContent) && /img011\.jpg/.test(dlg.querySelector('#bInfo').textContent), dlg.querySelector('#bInfo').textContent);
  click([...dlg.querySelectorAll('button')].find(b => b.textContent === 'Cancel'));

  // ---- options: every tab renders and saves ----
  click($('#bOpts')); await wait(() => $('#dOpts').hasAttribute('open'));
  for (const t of ['Connection', 'Torrents', 'Save To', 'Proxy', 'File Types', 'Site Logins', 'Dial Up / VPN', 'Downloads', 'General', 'Video', 'Browser']) {
    click($(`#optTabs button[data-t="${t}"]`)); await wait(() => $(`#optTabs button.on`).dataset.t === t);
  }
  check('all 11 Options tabs render (incl. Torrents, Dial Up / VPN, Video and Browser)', $$('#optTabs button').length === 11);
  click($('#optTabs button[data-t="Connection"]'));
  check('Connection has the DNS box: the system\'s by default, nothing else shown', $('#o_dnsP').value === 'system' && $('#o_dnsTRow').hidden && $('#o_dnsIdRow').hidden && $('#o_dnsCRow').hidden);
  $('#o_dnsP').value = 'nextdns'; $('#o_dnsP').dispatchEvent(new w.Event('change'));
  check('NextDNS asks for its configuration ID and how to ask (HTTPS by default)', !$('#o_dnsIdRow').hidden && !$('#o_dnsTRow').hidden && $('#o_dnsT').value === 'https' && $('#o_dnsCRow').hidden);
  $('#o_dnsP').value = 'system'; $('#o_dnsP').dispatchEvent(new w.Event('change'));
  click($('#optTabs button[data-t="General"]'));
  check('General has "Keep the computer awake while downloading", on', !!$('#o_awake') && $('#o_awake').checked);
  click($('#optTabs button[data-t="Connection"]')); await wait(() => $('#o_adName'));
  check('Connection has the network adapter choice (any adapter by default) and the kill switch, on', $('#o_adName').value === '' && $('#o_adKill').checked);
  $('#o_adKill').checked = false;
  check('Connection has the timeout, browser headers and "web page instead of the file" switches', $('#o_timeout').value === '30' && $('#o_bhead').checked && $('#o_rejhtml').checked);
  $('#o_timeout').value = '45';
  click($('#optTabs button[data-t="Site Logins"]')); await wait(() => $('#o_secState') && $('#o_secState').textContent);
  check('Site Logins says where passwords are kept (the system store by default)', $('#o_secStore').value === 'system' && /settings file|Credential Manager|Keychain|keyring/.test($('#o_secState').textContent), $('#o_secState').textContent);
  click($('#optTabs button[data-t="Downloads"]')); await wait(() => $('#o_linkCheck'));
  check('Downloads has "check links online" and sparse files, both on', $('#o_linkCheck').checked && $('#o_sparse').checked);
  $('#o_linkCheck').checked = false;
  click($('#optTabs button[data-t="Browser"]')); await wait(() => $('#o_capOn'));
  check('Browser has the capture proxy for one program (off, port 6801)', !$('#o_capOn').checked && $('#o_capPort').value === '6801');
  click($('#optTabs button[data-t="Torrents"]'));
  check('Torrents has "Refresh now" for the blocklist (off without a list)', !!$('#o_torBlockNow') && $('#o_torBlockNow').disabled);
  check('Torrents has "Send torrents through the SOCKS5 proxy", off', !!$('#o_torSocks') && !$('#o_torSocks').checked);
  $('#o_torSocks').checked = true;
  click($('#optTabs button[data-t="Browser"]')); await wait(() => $('#o_itest'));
  check('Browser has "Test browser integration" and names the Firefox-based browsers and Safari', !!$('#o_itest') && /LibreWolf/.test($('#dOpts').textContent) && /Safari/.test($('#dOpts').textContent));
  click($('#optTabs button[data-t="Proxy"]'));
  $('[name=pm][value=manual]').checked = true; $('#x_socks_h').value = '127.0.0.1'; $('#x_socks_p').value = '1080'; $('#x_ver').value = '4';
  click($('#optTabs button[data-t="Connection"]')); $('#o_maxConnections').value = '6'; $('#o_speedKB').value = '500';
  click($('#optTabs button[data-t="File Types"]')); $('#o_ns').value = 'noisy.example';
  click($('#optTabs button[data-t="Downloads"]')); $('#o_dup').value = 'number'; $('#o_addonly').checked = true;
  click($('#oSave'));
  await wait(() => mgr.settings.maxConnections === 6);
  check('Options save persists to the server (connections, limiter, SOCKS4, sites, duplicate policy)',
    mgr.settings.speedLimit === 500 * 1024 && mgr.settings.proxy.mode === 'manual' && mgr.settings.proxy.socks.version === 4 && mgr.settings.proxy.socks.host === '127.0.0.1'
    && mgr.settings.noTakeoverSites[0] === 'noisy.example' && mgr.settings.duplicatePolicy === 'number' && mgr.settings.addOnly === true, JSON.stringify(mgr.settings.proxy));
  check('the timeout and "check links online" are saved from Options', mgr.settings.timeoutMs === 45000 && mgr.settings.linkCheck === false && mgr.settings.captureProxy.enabled === false);
  check('the kill switch and torrents through SOCKS5 are saved from Options', mgr.settings.adapter.killSwitch === false && mgr.settings.adapter.name === '' && mgr.settings.torrentSocks === true && mgr.settings.secretStore === 'system');
  mgr.setSettings({ proxy: { mode: 'none' }, addOnly: false, torrentSocks: false, adapter: { name: '', killSwitch: true }, timeoutMs: 30000, linkCheck: true });

  // ---- site rules and archive options ----
  await wait(() => w.eval('S').settings.proxy.mode === 'none'); // the page has the settings above (Options saves what the page has)
  click($('#bOpts')); await wait(() => $('#dOpts').hasAttribute('open'));
  click($('#o_ruleadd')); await wait(() => $('#o_rules [data-rule]'));
  const rule = $('#o_rules [data-rule]');
  rule.querySelector('[data-f="pattern"]').value = '*.example.org'; rule.querySelector('[data-f="userAgent"]').value = 'RuleUA'; rule.querySelector('[data-f="connections"]').value = '2';
  click($('#optTabs button[data-t="Save To"]')); await wait(() => $('#o_ax')); $('#o_ax').checked = true;
  click($('#oSave')); await wait(() => mgr.settings.siteRules.length === 1 && mgr.settings.autoExtract);
  check('a site rule and auto-extract are saved from Options', mgr.settings.siteRules[0].userAgent === 'RuleUA' && mgr.settings.siteRules[0].connections === 2, JSON.stringify(mgr.settings.siteRules));
  mgr.setSettings({ siteRules: [], autoExtract: false });

  // ---- List files: pick files of a folder ----
  click($('#bAdd')); await wait(() => $('#dAdd').hasAttribute('open'));
  $('#fAdd').elements.url.value = base + '/pub/';
  const sdl = path.join(tmp, 'outlist'); $('#fAdd').elements.saveDir.value = sdl;
  click($('#aPreview')); await wait(() => $$('#zipList .lrow').length === 2);
  check('List files shows the files of a folder with check boxes', /Folder: pub/.test($('#zipList').textContent) && $$('#zipList [data-li]:checked').length === 2, $('#zipList').textContent);
  $$('#zipList [data-li]')[1].checked = false;
  click($('#lAdd')); await wait(() => [...mgr.downloads.values()].some(x => x.rec.fileName === 'a.bin'));
  const picked = [...mgr.downloads.values()].filter(x => /^[ab]\.bin$/.test(x.rec.fileName));
  check('Download selected adds only the picked files, into the folder tree', picked.length === 1 && picked[0].rec.saveDir === path.join(sdl, 'pub'), picked.map(x => x.rec.saveDir).join());

  // ---- checksum typed in the add window ----
  click($('#bAdd')); await wait(() => $('#dAdd').hasAttribute('open'));
  $('#fAdd').elements.url.value = base + '/files/checked.bin'; $('#fAdd').elements.saveDir.value = path.join(tmp, 'outck');
  $('#fAdd').elements.checksum.value = 'SHA-256 ' + crypto.createHash('sha256').update(DATA).digest('hex');
  $('#fAdd').dispatchEvent(new w.Event('submit', { cancelable: true }));
  await wait(() => [...mgr.downloads.values()].some(x => x.rec.fileName === 'checked.bin' && x.rec.status === 'complete'));
  const ck = [...mgr.downloads.values()].find(x => x.rec.fileName === 'checked.bin');
  check('a checksum typed in the add window is checked', ck.rec.verified === 'sha256' && ck.rec.checksum.origin === 'user');
  w.eval(`sel.clear(); sel.add('${ck.rec.id}'); renderAll();`); await wait(() => /verified/.test($('#detail').textContent));
  check('the details panel says the checksum was verified', /Checksum SHA256 verified/.test($('#detail').textContent), $('#detail').textContent);
  w.eval('sel.clear(); renderAll();');

  // ---- scheduler ----
  click($('#bSched')); await wait(() => $('#dSched').hasAttribute('open'));
  $('#q_start').value = '03:30'; $('#q_hang').checked = true; $('#q_force').checked = true; click($('#qSave'));
  await wait(() => mgr.queues[0].startAt === '03:30');
  check('Scheduler saves start time, hang-up and force options', mgr.queues[0].onDone.hangup === true && mgr.queues[0].onDone.force === true);
  click($('#qClose'));

  // ---- export / import through the real endpoints ----
  const exp = await (await fetch(pageUrl + `api/export?scope=all&format=json`, { headers: { 'X-Token': srv.token } })).text();
  check('export endpoint returns an export file', JSON.parse(exp).items.length >= 1);
  $('#iText').value = exp.replace(/movie\.bin/g, 'imported.bin'); click($('#bAdd')); click($('#iOk'));
  await wait(() => [...mgr.downloads.values()].some(x => x.rec.url.endsWith('imported.bin')));
  check('import adds the links to the queue', true);

  // ---- Download All Links dialog ----
  const col = mgr.collect({ referer: 'http://page/', title: 'Demo page', links: [{ url: 'http://h/a.zip', text: 'Archive A' }, { url: 'http://h/page.html', text: 'a page' }, { url: 'http://h/pic.png', text: 'img' }, { url: 'http://h/b.mp3', text: 'Song' }] });
  await wait(() => $$('#dyn dialog[open]').some(x => /Download all links/.test(x.textContent)));
  dlg = $$('#dyn dialog[open]').find(x => /Download all links/.test(x.textContent));
  check('collection dialog opened via the SSE event; HTML files hidden by default', dlg.querySelectorAll('#cList tr[data-k]').length === 3, String(dlg.querySelectorAll('#cList tr[data-k]').length));
  dlg.querySelector('#cImg').checked = true; fire(dlg.querySelector('#cImg'), 'change');
  dlg.querySelector('#cPat').value = 'trip_*'; fire(dlg.querySelector('#cPat'));
  check('hide-images + rename pattern re-render the list', dlg.querySelectorAll('#cList tr[data-k]').length === 2 && /trip_a\.zip/.test(dlg.querySelector('#cList').textContent), dlg.querySelector('#cList').textContent);
  dlg.querySelector('#cDesc').checked = true; click(dlg.querySelector('#cOk'));
  await wait(() => [...mgr.downloads.values()].some(x => x.rec.fileName === 'trip_a.zip'));
  check('selected links added with new names and link-text descriptions', [...mgr.downloads.values()].find(x => x.rec.fileName === 'trip_a.zip').rec.description === 'Archive A');

  // ---- packages: a split archive gets its own bar with folder, password, "Extract when done" ----
  mgr.collect({ referer: 'http://page/', title: 'Show page', links: [{ url: 'http://h/show.part1.rar' }, { url: 'http://h/show.part2.rar' }, { url: 'http://h/readme.txt' }] });
  await wait(() => $$('#dyn dialog[open]').some(x => /show\.part1\.rar/.test(x.textContent)));
  dlg = $$('#dyn dialog[open]').find(x => /show\.part1\.rar/.test(x.textContent));
  check('a split archive is a package with folder, password, "Extract when done" (on) and "Delete archives"', !!dlg.querySelector('[data-pf="a0"]') && dlg.querySelector('[data-pf="a0"]').value === 'show' && !!dlg.querySelector('[data-pp="a0"]') && dlg.querySelector('[data-px="a0"]').checked && !dlg.querySelector('[data-pd="a0"]').checked);
  const pw = dlg.querySelector('[data-pp="a0"]'); pw.value = 'pw1'; fire(pw, 'input');
  const del = dlg.querySelector('[data-pd="a0"]'); del.checked = true; fire(del, 'change');
  click(dlg.querySelector('#cLater'));
  await wait(() => [...mgr.downloads.values()].some(x => x.rec.fileName === 'show.part2.rar'));
  const vol = [...mgr.downloads.values()].find(x => x.rec.fileName === 'show.part2.rar').rec;
  check('the volumes are added with the package\'s password and archive settings, in its folder', vol.pkg && vol.pkg.password === 'pw1' && vol.pkg.extract && vol.pkg.deleteArchives && path.basename(vol.saveDir) === 'show');

  // ---- Add URL remembers addresses; a debrid account is offered for its file hosts ----
  w.eval("rememberUrls(['https://files.example/one.zip', 'https://files.example/two.zip'])");
  click($('#bAdd')); await wait(() => $('#dAdd').hasAttribute('open'));
  click($('#aHist'));
  check('the address history lists the last addresses', $$('#aUrlMenu button[data-u]').map(b => b.dataset.u).join(' ').startsWith('https://files.example/one.zip https://files.example/two.zip'));
  click($('#aUrlMenu button[data-u="https://files.example/two.zip"]'));
  check('picking one fills the address box', $('#fAdd').elements.url.value === 'https://files.example/two.zip');
  mgr.setSettings({ debrid: { ...mgr.settings.debrid, service: 'realdebrid', apiKey: 'k' } });
  await wait(() => (w.eval('S').settings.debrid || {}).service === 'realdebrid');
  $('#fAdd').elements.url.value = 'https://rapidgator.net/file/abc/x.rar.html'; fire($('#fAdd').elements.url, 'input'); click($('#aOk'));
  check('a file-host link offers "Through the debrid account (Real-Debrid)", ticked', !$('#aDebridRow').hidden && $('#aDebrid').checked && $('#aDebridName').textContent === 'Real-Debrid');
  click($('#aCancel'));
  mgr.setSettings({ debrid: { ...mgr.settings.debrid, service: '' } });

  // ---- Tasks > Download a gallery ----
  click($$('#menubar [data-m^="Tasks:"]').find(b => /Download a gallery/.test(b.textContent)));
  await wait(() => $$('#dyn dialog[open]').some(x => /Download a gallery/.test(x.textContent)));
  dlg = $$('#dyn dialog[open]').find(x => /Download a gallery/.test(x.textContent));
  check('Tasks > Download a gallery opens its window (address, folder, range, gallery-dl status)', !!dlg.querySelector('#gaUrl') && !!dlg.querySelector('#gaDir') && !!dlg.querySelector('#gaRange') && /gallery-dl/.test(dlg.textContent));
  click([...dlg.querySelectorAll('button')].find(b => b.textContent === 'Cancel'));

  // ---- grabber dialog fills + template/filter helpers ----
  click($('#bGrab')); await wait(() => $('#dGrab').hasAttribute('open'));
  $('#gUrl').value = base + '/'; $('#gTpl').value = 'images'; fire($('#gTpl'), 'change');
  check('grabber template fills file types', /jpg/.test($('#gExt').value));
  $('#gFilter').value = '1'; fire($('#gFilter'), 'change'); check('grabber filter list appends its mask', /mp4/.test($('#gExt').value));
  const go = w.grabOpts();
  check('grabber options reflect the wizard (levels, whole-site, concurrency)', go.levelsThis === 2 && go.exploreConcurrent === 4 && go.startUrl === base + '/');
  click($('#gClose'));

  // ---- toolbar customization + skins ----
  w.eval('toolbarDialog()'); await wait(() => $$('#dyn dialog[open]').some(x => /Customize toolbar/.test(x.textContent)));
  dlg = $$('#dyn dialog[open]').find(x => /Customize toolbar/.test(x.textContent));
  dlg.querySelector('[data-id="bGrab"]').checked = false; dlg.querySelector('#tbMode').value = 'small'; dlg.querySelector('#tbSkin').value = 'neon';
  click([...dlg.querySelectorAll('button')].find(b => b.textContent === 'OK'));
  await wait(() => $('#bGrab').style.display === 'none');
  check('toolbar: button hidden, small buttons and Neon skin applied', d.body.classList.contains('tb-small') && d.body.classList.contains('neon') && $('#bAdd').style.display !== 'none');
  w.eval("setTb({ hidden: [], mode: 'large', skin: 'default' })");

  // ---- columns dialog: reorder ----
  w.eval('columnsDialog()'); await wait(() => $$('#dyn dialog[open]').some(x => /Columns/.test(x.textContent)));
  dlg = $$('#dyn dialog[open]').find(x => /Columns/.test(x.textContent));
  click(dlg.querySelector('[data-mv="0"][data-dir="1"]'));
  click(dlg.querySelector('#colOk'));
  check('columns can be reordered (File name moved down one place)', w.eval('cols')[0] === 'q' && w.eval('cols')[1] === 'name', JSON.stringify(w.eval('cols')));
  w.eval('cols = DEFAULT_COLS.slice(); renderAll()');

  // ---- PAC mode through Options ----
  click($('#bOpts')); await wait(() => $('#dOpts').hasAttribute('open'));
  click($('#optTabs button[data-t="Proxy"]'));
  $('[name=pm][value=pac]').checked = true; $('#x_pac').value = 'C:/does/not/exist.pac'; click($('#oSave'));
  await wait(() => mgr.settings.proxy.mode === 'pac');
  check('PAC mode + script address are saved', mgr.settings.proxy.pacUrl === 'C:/does/not/exist.pac');
  mgr.setSettings({ proxy: { mode: 'none' } });

  // ---- update-check switch (Options > General) ----
  click($('#bOpts')); await wait(() => $('#dOpts').hasAttribute('open'));
  click($('#optTabs button[data-t="General"]'));
  check('update check is on by default and keeps the repository setting', $('#o_upd').checked === true && !!mgr.settings.updates.repo);
  $('#o_upd').checked = false; click($('#oSave'));
  await wait(() => mgr.settings.updates.check === false);
  check('update check can be switched off without losing the repository', mgr.settings.updates.check === false && !!mgr.settings.updates.repo);
  mgr.setSettings({ updates: { check: true } });

  // ---- Turbo button and Turbo options ----
  check('Turbo button is on the toolbar and off by default', !!$('#bTurbo') && !$('#bTurbo').classList.contains('on') && mgr.settings.turbo === false);
  click($('#bTurbo'));
  await wait(() => mgr.settings.turbo === true && $('#bTurbo').classList.contains('on'));
  check('Turbo button turns Turbo mode on and lights up', /Turbo ON/.test($('#bTurbo').textContent));
  click($('#bTurbo'));
  await wait(() => mgr.settings.turbo === false && !$('#bTurbo').classList.contains('on'));
  check('Turbo button turns it off again', /^\s*\S*\s*Turbo\s*$/.test($('#bTurbo').textContent));
  click($('#bOpts')); await wait(() => $('#dOpts').hasAttribute('open'));
  click($('#optTabs button[data-t="Connection"]'));
  $('#o_turbo').checked = true; $('#o_turboConns').value = '48'; click($('#oSave'));
  await wait(() => mgr.settings.turbo === true);
  check('Options > Connection saves Turbo mode and its connection count', mgr.settings.turboConnections === 48);
  mgr.setSettings({ turbo: false, turboConnections: 32 });
  click($('#bOpts')); await wait(() => $('#dOpts').hasAttribute('open'));
  click($('#optTabs button[data-t="Connection"]'));
  check('Options > Connection has the Auto-tune switch (on by default) that is saved', $('#o_autotune').checked === true && mgr.settings.autoTune === true);
  $('#o_autotune').checked = false; click($('#oSave'));
  await wait(() => mgr.settings.autoTune === false);
  check('switching Auto-tune off is saved (fixed ramp-up)', mgr.settings.autoTune === false);
  mgr.setSettings({ autoTune: true });

  // ---- browser extension pairing prompt + Options > Browser ----
  const ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  mgr.pairRequest(ORIGIN, 'Advance Download Manager Integration', 'Edge');
  await wait(() => $$('#dyn dialog[open]').some(x => /Allow this browser extension to connect/.test(x.querySelector('h3').textContent)));
  const pairDlg = $$('#dyn dialog[open]').find(x => /Allow this browser extension to connect/.test(x.querySelector('h3').textContent));
  check('an extension asking to pair opens an Allow / Deny prompt naming the browser', /Edge/.test(pairDlg.textContent) && [...pairDlg.querySelectorAll('button')].map(b => b.textContent).join() === 'Deny,Allow');
  click([...pairDlg.querySelectorAll('button')].find(b => b.textContent === 'Allow'));
  await wait(() => mgr.settings.pairedExtensions.some(p => p.origin === ORIGIN));
  check('pressing Allow pairs the extension (no token was pasted)', mgr.pairRequest(ORIGIN, '', '').approved === true);
  click($('#bOpts')); await wait(() => $('#dOpts').hasAttribute('open'));
  click($('#optTabs button[data-t="Browser"]'));
  await wait(() => !!$('#pairList'));
  check('Options > Browser lists the connected browser and offers setup buttons', /Edge/.test($('#pairList').textContent) && !!$('[data-open="folder"]') && !!$('[data-open="chrome"]') && !!$('[data-open="edge"]') && !!$('[data-open="firefox"]') && !!$('#o_syscap') && !!$('#o_clipoffer'));
  click($('[data-revoke]'));
  await wait(() => mgr.settings.pairedExtensions.length === 0);
  await wait(() => /None yet/.test($('#pairList').textContent)).catch(() => {});
  check('Remove revokes the pairing', /None yet/.test($('#pairList').textContent));
  click($('#oCancel'));

  // ---- Download File Info dialog (confirmation for captured downloads) ----
  const realProbe = mgr.probe;
  mgr.probe = async o => ({ fileName: 'sample_al.zip', size: 38656, resumable: true, category: 'compressed', saveDir: path.join(tmp, 'dl', 'compressed'), finalUrl: o.url, contentType: 'application/zip' });
  const dlCount = () => mgr.downloads.size;
  const before = dlCount();
  mgr.propose({ url: base + '/languages/sample_al.zip', source: 'browser', startNow: true, queue: null });
  await wait(() => $('#dInfo').hasAttribute('open') && /KB/.test($('#iSize').textContent));
  check('a captured download opens "Download File Info" instead of starting silently', dlCount() === before && /Download File Info/.test($('#dInfo h3').textContent));
  check('the dialog shows URL, category, Save As path, remember-path box, size, file icon and type', $('#iUrl').value.endsWith('/languages/sample_al.zip') && $('#iCat').value === 'compressed' && /sample_al\.zip$/.test($('#iSave').value) && /compressed/.test($('#iSave').value) && $('#iRemCat').textContent === 'Compressed' && $('#iSize').textContent === '37.8 KB' && $('#iIcon').textContent.length > 0 && $('#iType').textContent === 'application/zip');
  check('it has Download Later, Start Download, Cancel, Preview (enabled for zip), browse and + buttons', [$('#iLater'), $('#iStart'), $('#fiCancel'), $('#iBrowse'), $('#iCatAdd')].every(Boolean) && $('#iPreview').disabled === false);
  $('#iCat').value = 'documents'; $('#iCat').dispatchEvent(new w.Event('change'));
  check('changing the category moves the Save As folder to that category', /documents/.test($('#iSave').value) && /sample_al\.zip$/.test($('#iSave').value) && $('#iRemCat').textContent === 'Documents');
  $('#iCat').value = 'compressed'; $('#iCat').dispatchEvent(new w.Event('change'));
  $('#iDesc').value = 'language pack'; $('#iRem').checked = true;
  click($('#iLater'));
  await wait(() => !$('#dInfo').hasAttribute('open') && dlCount() === before + 1);
  const later = [...mgr.downloads.values()].pop();
  check('Download Later adds it to the main queue without starting, with the description', later.rec.queue === 'main' && later.rec.status === 'queued' && later.rec.description === 'language pack' && mgr.snapshot().proposals.length === 0);

  mgr.propose({ url: base + '/cancel-me.zip', source: 'clipboard' });
  await wait(() => $('#dInfo').hasAttribute('open') && $('#iUrl').value.endsWith('cancel-me.zip'));
  click($('#fiCancel'));
  await wait(() => !$('#dInfo').hasAttribute('open') && mgr.snapshot().proposals.length === 0);
  check('Cancel discards the request: nothing is downloaded', dlCount() === before + 1);

  mgr.propose({ url: base + '/esc-me.zip' });
  await wait(() => $('#dInfo').hasAttribute('open') && $('#iUrl').value.endsWith('esc-me.zip'));
  $('#dInfo').close(); // Esc
  await wait(() => mgr.snapshot().proposals.length === 0);
  check('closing the dialog with Esc counts as Cancel', dlCount() === before + 1);

  mgr.propose({ url: base + '/first.zip' }); mgr.propose({ url: base + '/second.zip' });
  await wait(() => $('#dInfo').hasAttribute('open') && $('#iUrl').value.endsWith('first.zip'));
  click($('#iStart'));
  await wait(() => $('#dInfo').hasAttribute('open') && $('#iUrl').value.endsWith('second.zip'));
  check('Start Download starts it and the next waiting request is shown', [...mgr.downloads.values()].some(d => d.rec.url.endsWith('/first.zip') && d.rec.status !== 'queued'));
  click($('#fiCancel')); await wait(() => !$('#dInfo').hasAttribute('open'));

  // ---- "Duplicate download link" dialog ----
  mgr.setSettings({ duplicatePolicy: 'ask' });
  const dupUrl = base + '/files/movie.bin'; // downloaded completely earlier in this test
  const openDup = () => $$('#dyn dialog[open]').find(x => /Duplicate download link/.test(x.textContent));
  const dupBefore = dlCount();
  mgr.propose({ url: dupUrl });
  await wait(() => $('#dInfo').hasAttribute('open') && $('#iUrl').value === dupUrl && /already in your download list/.test($('#iWarn').textContent));
  check('the Download File Info window warns that the link is already in the list', true);
  click($('#iStart'));
  await wait(() => openDup());
  const dd = openDup();
  check('a duplicate link opens "Duplicate download link" describing the existing file (name, folder, status, size)', /movie\.bin/.test(dd.textContent) && /Complete/.test(dd.textContent) && /already in your download list/.test(dd.textContent) && /800\.0 KB/.test(dd.textContent));
  const radios = [...dd.querySelectorAll('[name=dupc]')].map(r => r.value);
  check('it offers: numbered file name, overwrite, keep existing, and "do not ask again"', radios.join() === 'number,overwrite,resume' && /numbered file name/.test(dd.textContent) && /movie_2\.bin/.test(dd.textContent) && /Keep the existing file/.test(dd.textContent) && !!dd.querySelector('#dupRem'));
  click([...dd.querySelectorAll('button')].find(b => b.textContent === 'Cancel'));
  await wait(() => !openDup());
  check('Cancel returns to the Download File Info window (nothing added)', $('#dInfo').hasAttribute('open') && dlCount() === dupBefore);
  click($('#iStart')); await wait(() => openDup());
  const dd2 = openDup(); dd2.querySelector('[value=resume]').checked = true;
  click([...dd2.querySelectorAll('button')].find(b => b.textContent === 'OK'));
  await wait(() => !$('#dInfo').hasAttribute('open') && !openDup());
  check('"Keep the existing file" closes the request without adding a second download', dlCount() === dupBefore && mgr.snapshot().proposals.length === 0);

  mgr.propose({ url: dupUrl });
  await wait(() => $('#dInfo').hasAttribute('open') && $('#iUrl').value === dupUrl);
  click($('#iStart')); await wait(() => openDup());
  const dd3 = openDup(); dd3.querySelector('#dupRem').checked = true; // numbered (default) + do not ask again
  click([...dd3.querySelectorAll('button')].find(b => b.textContent === 'OK'));
  await wait(() => !$('#dInfo').hasAttribute('open') && dlCount() === dupBefore + 1 && mgr.settings.duplicatePolicy === 'number');
  check('a numbered duplicate is added, and "do not ask again" stores the choice in Options', [...mgr.downloads.values()].some(d => d.rec.url === dupUrl && /movie.*\.bin$/.test(d.rec.fileName)) && mgr.settings.duplicatePolicy === 'number');
  mgr.setSettings({ duplicatePolicy: 'ask' });

  click($('#bOpts')); await wait(() => $('#dOpts').hasAttribute('open'));
  click($('#optTabs button[data-t="Downloads"]'));
  check('Options > Downloads has the switch for the Download File Info dialog (on by default)', $('#o_confirm') && $('#o_confirm').checked === true);
  $('#o_confirm').checked = false; click($('#oSave'));
  await wait(() => mgr.settings.confirmDownloads === false);
  const n = dlCount();
  const direct = mgr.propose({ url: base + '/silent.zip', startNow: true, queue: null });
  check('with the switch off, captured downloads start directly again', !direct.proposal && dlCount() === n + 1 && !$('#dInfo').hasAttribute('open'));
  mgr.setSettings({ confirmDownloads: true });
  mgr.probe = realProbe;

  // ---- "Download this video": quality dialog, tools, options ----
  const FAKE = [process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-ytdlp.js')];
  process.env.ADM_TOOLS_DIR = path.join(tmp, 'tools'); process.env.ADM_FAKE_LOG = path.join(tmp, 'fake.log');
  mgr.setSettings({ video: { ytdlpPath: FAKE, ffmpegPath: FAKE } });
  const openV = () => $('#dVideo').hasAttribute('open');
  const vText = () => $('#vBody').textContent.replace(/\s+/g, ' ');
  const vidsBefore = [...mgr.downloads.values()].filter(d => d.rec.kind === 'video').length;
  const { id: vid1 } = mgr.videoOpen({ url: 'https://site.example/watch?v=ui1', title: 'tab', cookies: [{ name: 'a', value: 'b', domain: 'site.example' }] });
  await wait(() => openV() && $('#vBody [name=vq]'));
  check('a video request opens the video dialog with title, thumbnail, source and the quality list (best first, with sizes)', $('#vName').value === 'My Test Video 1' &&!!$('#vBody img') && /FakeSite/.test(vText()) && /Some Channel/.test(vText()) && /0:20/.test(vText())
    && $$('#vBody [name=vq]').length >= 5 && $('#vBody [name=vq]:checked').value === 'best-video' && /≈/.test($('#vChoices').textContent) && /Best quality \(1080p\)/.test($('#vChoices').textContent));
  check('the video dialog has Download Later / Download / Cancel and a folder box (video folder by default)', !$('#vStart').hidden && !$('#vLater').hidden && !!$('#vCancel') && $('#vDir').value === path.join(tmp, 'dl', 'video') && !!$('#vBrowse'));
  const audioRadio = $('#vBody [name=vq][value=audio-mp3]'); audioRadio.checked = true; audioRadio.dispatchEvent(new w.Event('change'));
  check('choosing audio only moves the folder to the music folder', $('#vDir').value === path.join(tmp, 'dl', 'music'));
  check('MP3 shows its quality picker (best VBR, 320 to 128 kbit/s) and hides the subtitles; Opus and FLAC are offered',
    !$('#vBitrateRow').hidden && $$('#vBitrate option').length === 5 && $('#vSubsRow').hidden && !!$('#vBody [name=vq][value=audio-opus]') && !!$('#vBody [name=vq][value=audio-flac]'));
  $('#vBody [name=vq][value=h720]').checked = true; $('#vBody [name=vq][value=h720]').dispatchEvent(new w.Event('change'));
  check('a video quality offers subtitles (from the uploader first, then automatic captions) and hides the MP3 quality',
    $('#vBitrateRow').hidden && !$('#vSubsRow').hidden && $$('#vSubs optgroup').map(g => g.label).join('|') === 'From the uploader|Automatic captions' && $('#vSubs').value === '');
  $('#vSubs').value = 'u:en'; $('#vEmbed').checked = true;
  click($('#vLater'));
  await wait(() => !openV() && [...mgr.downloads.values()].filter(d => d.rec.kind === 'video').length === vidsBefore + 1);
  const vLater = [...mgr.downloads.values()].filter(d => d.rec.kind === 'video').pop();
  check('Download Later queues the chosen quality without starting, with the chosen subtitles embedded', vLater.rec.queue === 'main' && vLater.rec.status === 'queued' && vLater.rec.video.selector === 'bv*[height<=720]+ba/b[height<=720]/wv*+ba/w'
    && vLater.rec.video.subs && vLater.rec.video.subs.lang === 'en' && vLater.rec.video.subs.embed === true && mgr.snapshot().videoRequests.length === 0);

  // a playlist: its videos are listed with checkboxes; picked ones go to the main queue in a folder named after the list
  const vidsBeforeList = [...mgr.downloads.values()].filter(d => d.rec.kind === 'video').length;
  mgr.videoOpen({ url: 'https://site.example/playlist?list=PLui' });
  await wait(() => openV() && $('#vList'));
  check('a playlist opens with its videos ticked (a private one unticked and disabled), a count, and the list folder',
    $$('#vList [data-ve]').length === 3 && $$('#vList [data-ve]:checked').length === 2 && $$('#vList [data-ve]:disabled').length === 1 && /2 of 3 selected/.test($('#vCount').textContent) && /My List Best Of$/.test($('#vDir').value) && !$('#vName'));
  click($('#vNone'));
  check('Select none unticks every video', $$('#vList [data-ve]:checked').length === 0 && /0 of 3/.test($('#vCount').textContent));
  const first = $('#vList [data-ve]'); first.checked = true; first.dispatchEvent(new w.Event('change'));
  $('#vBody [name=vq][value=audio-mp3]').checked = true; $('#vBody [name=vq][value=audio-mp3]').dispatchEvent(new w.Event('change'));
  $('#vBitrate').value = '256';
  click($('#vLater'));
  await wait(() => !openV() && [...mgr.downloads.values()].filter(d => d.rec.kind === 'video').length === vidsBeforeList + 1);
  const fromList = [...mgr.downloads.values()].filter(d => d.rec.kind === 'video').pop().rec;
  check('the picked video is queued as "01 - …mp3" at 256 kbit/s in the list folder', fromList.fileName === '01 - Clip 1 part 1.mp3' && fromList.video.audioQuality === '256' && fromList.queue === 'main' && path.basename(fromList.saveDir) === 'My List Best Of');

  mgr.videoOpen({ url: 'https://site.example/watch?v=ui2' });
  await wait(() => openV() && $('#vBody [name=vq]'));
  click($('#vCancel'));
  await wait(() => !openV() && mgr.snapshot().videoRequests.length === 0);
  check('Cancel discards the video request', [...mgr.downloads.values()].filter(d => d.rec.kind === 'video').length === vidsBeforeList + 1);

  mgr.videoOpen({ url: 'https://site.example/watch?v=ui3' });
  await wait(() => openV() && $('#vBody [name=vq]'));
  $('#vName').value = 'My clip'; click($('#vStart'));
  await wait(() => !openV());
  const vStart = await wait(() => { const d = [...mgr.downloads.values()].find(x => x.rec.kind === 'video' && x.rec.fileName === 'My clip.mp4'); return d && (d.rec.status === 'complete' || d.rec.status === 'error') && d; });
  check('Download starts the video download with the typed name, and it completes in the list', vStart.rec.status === 'complete' && fs.existsSync(path.join(vStart.rec.saveDir, 'My clip.mp4')), vStart.rec.error);

  mgr.videoOpen({ url: 'https://site.example/unsupported/page', media: [{ url: base + '/files/clip-found.mp4', type: 'video/mp4', size: 5000 }] });
  await wait(() => openV() && /could not be read/.test(vText()));
  check('an unsupported page explains why, offers Try again / Update, and lists media files found on the page', /No downloadable video/.test(vText()) && !!$('#vRetry') && !!$('#vUpdate') && /clip-found\.mp4/.test(vText()) && $('#vStart').hidden);
  click($('[data-vmedia]'));
  await wait(() => !openV() && mgr.snapshot().proposals.some(p => /clip-found\.mp4/.test(p.url)));
  check('a found media file goes to the Download File Info window instead', true);
  for (const p of mgr.snapshot().proposals) mgr.proposalReject(p.id);
  await wait(() => !$('#dInfo').hasAttribute('open'));

  // no tools installed: the one-time setup text
  const savedPath = process.env.PATH; process.env.PATH = '';
  mgr.setSettings({ video: { ytdlpPath: '', ffmpegPath: '' } });
  mgr.videoOpen({ url: 'https://site.example/watch?v=ui4' });
  await wait(() => openV() && /One-time setup/.test(vText()));
  check('without the video engine the dialog offers a one-time install (sizes, official sources, checksums)', !!$('#vInstallAll') && !!$('#vInstallYt') && /yt-dlp/.test(vText()) && /FFmpeg/.test(vText()) && /checksums/.test(vText()) && /right to download/.test(vText()));
  process.env.PATH = savedPath;
  mgr.setSettings({ video: { ytdlpPath: FAKE, ffmpegPath: FAKE } });
  mgr._reprobeVideoRequests();
  await wait(() => $('#vBody [name=vq]'));
  check('once the engine is available the waiting request continues by itself', true);
  click($('#vCancel')); await wait(() => !openV() && mgr.snapshot().videoRequests.length === 0);

  // Options > Video
  click($('#bOpts')); await wait(() => $('#dOpts').hasAttribute('open'));
  click($('#optTabs button[data-t="Video"]'));
  await wait(() => $('#vToolsInfo') && /yt-dlp/.test($('#vToolsInfo').textContent) && !/Checking/.test($('#vToolsInfo').textContent));
  check('Options > Video shows the tools, install / update buttons and quality, parts, auto-update settings', !!$('#vtInstall') && !!$('#vtUpdate') && !!$('#vtAdd') && !!$('#o_vq') && !!$('#o_vfrag') && !!$('#o_vupd'));
  $('#o_vq').value = '720'; $('#o_vfrag').value = '12'; click($('#oSave'));
  await wait(() => mgr.settings.video.maxHeight === 720);
  check('the video settings are saved (and the tool paths kept)', mgr.settings.video.concurrentFragments === 12 && Array.isArray(mgr.settings.video.ytdlpPath));
  mgr.setSettings({ video: { ...mgr.settings.video, maxHeight: 0 } });

  // Tasks menu: a page address typed by hand
  click($$('#menubar [data-m^="Tasks:"]').find(b => /Download video from a page address/.test(b.textContent)));
  await wait(() => $$('#dyn dialog[open]').some(x => /Download video from a page address/.test(x.textContent)));
  $('#vpUrl').value = 'https://site.example/watch?v=typed';
  click($$('#dyn dialog[open] button').find(b => b.textContent === 'Continue'));
  await wait(() => openV() && $('#vBody [name=vq]'));
  check('Tasks > Download video from a page address opens the same quality dialog', $('#vName').value === 'My Test Video 1');
  click($('#vCancel')); await wait(() => !openV());

  // ---- Dial Up / VPN options save ----
  click($('#bOpts')); await wait(() => $('#dOpts').hasAttribute('open'));
  click($('#optTabs button[data-t="Dial Up / VPN"]'));
  $('#d_on').checked = true; $('#d_att').value = '5'; $('#d_sec').value = '2'; click($('#oSave'));
  await wait(() => mgr.settings.dialup.enabled === true);
  check('Dial Up / VPN settings are saved', mgr.settings.dialup.redialAttempts === 5 && mgr.settings.dialup.redialSeconds === 2);
  mgr.setSettings({ dialup: { enabled: false, entry: '', user: '', pass: '', redialAttempts: 3, redialSeconds: 10 } });

  // ---- 401 login prompt ----
  w.eval('maybeAskAuth({ id: "zz", url: "http://files.example/f.zip", status: "error", error: "Authorization required (401)", authRealm: "Members" })');
  await wait(() => $$('#dyn dialog[open]').some(x => /Connecting to the site/.test(x.textContent)));
  check('401 error opens the login prompt with the realm', $$('#dyn dialog[open]').some(x => /Members/.test(x.textContent)));
  click($$('#dyn dialog[open]').find(x => /Connecting to the site/.test(x.textContent)).querySelector('button'));

  // ---- Help menu ----
  click($$('#menubar [data-m^="Help:"]')[0]);
  await wait(() => $$('#dyn dialog[open]').some(x => /Check for updates/.test(x.querySelector('h3').textContent)), 20000);
  check('Help > Check for updates reports a result', /latest version|Could not check|Version/.test($$('#dyn dialog[open]').find(x => /Check for updates|Update available/.test(x.querySelector('h3').textContent)).textContent));
  click($$('#dyn dialog[open]').find(x => /Check for updates/.test(x.querySelector('h3').textContent)).querySelector('button'));
  const helpItem = re => $$('#menubar [data-m^="Help:"]').find(b => re.test(b.textContent));
  const opened = []; w.open = url => { opened.push(url); return null; }; // links go to the system browser; record them instead
  click(helpItem(/^Community/)); click(helpItem(/^GitHub/));
  check('Help > Community and GitHub (open source) open the project page', opened.length === 2 && opened.every(u => /^https:\/\/github\.com\/.+/.test(u)), opened.join(' '));
  click(helpItem(/^Donate/));
  await wait(() => $$('#dyn dialog[open]').some(x => /Support Advance Download Manager/.test(x.querySelector('h3').textContent)));
  const sup = $$('#dyn dialog[open]').find(x => /Support Advance Download Manager/.test(x.querySelector('h3').textContent));
  check('Help > Donate opens the support window (free and open source, star on GitHub)', /free and open source/.test(sup.textContent) && [...sup.querySelectorAll('button')].some(b => b.textContent === 'Star on GitHub'));
  click([...sup.querySelectorAll('button')].find(b => b.textContent === 'Close'));
  click(helpItem(/^About/));
  await wait(() => $$('#dyn dialog[open]').some(x => /About Advance Download Manager/.test(x.querySelector('h3').textContent)));
  check('Help > About opens and shows the version', /\d+\.\d+\.\d+/.test($$('#dyn dialog[open]').find(x => /About Advance Download Manager/.test(x.querySelector('h3').textContent)).textContent));
  click($$('#dyn dialog[open]').find(x => /About Advance Download Manager/.test(x.querySelector('h3').textContent)).querySelector('button'));

  // ---- "Download complete" window ----
  const doneRec = mgr.snapshot().downloads.find(x => x.status === 'complete');
  w.eval(`showDone(${JSON.stringify(doneRec)})`);
  const dn = $('#dDone');
  check('"Download complete" window shows the name, size, address and buttons', dn && !dn.hidden && dn.textContent.includes(doneRec.fileName) && /Download completed/.test(dn.textContent)
    && dn.querySelector('.dnrows input').value === doneRec.url && ['file', 'with', 'folder', 'close'].every(a => dn.querySelector(`[data-a="${a}"]`)));
  check('it does not take the keyboard focus from what the user is doing', !dn.contains(d.activeElement));
  dn.querySelector('#dnRem').checked = true; click(dn.querySelector('.dnfoot [data-a="close"]'));
  await wait(() => dn.hidden && mgr.settings.completeDialog === false);
  check('"Don\'t show this window again" turns it off in the settings', true);
  mgr.setSettings({ completeDialog: true });

  // ---- torrents: settings, List files with the torrent's options, the Files tab ----
  await wait(() => w.eval('S').settings.autoExtract === mgr.settings.autoExtract);
  click($('#bOpts')); await wait(() => $('#dOpts').hasAttribute('open'));
  click($('#optTabs button[data-t="Torrents"]')); await wait(() => $('#o_tnet'));
  await wait(() => /Router:/.test($('#o_tnet').textContent));
  check('Options shows the router (UPnP) state with the new torrent network switches', !!$('#o_torUpnp') && !!$('#o_torLpd') && !!$('#o_torBlock') && !!$('#o_torLinks'));
  $('#o_torRatio').value = '1.5'; $('#o_torOwn').value = 'udp://own.example.org:1337/announce'; $('#o_torUpDl').checked = false;
  click($('#oSave')); await wait(() => mgr.settings.torrentSeedRatio === 1.5);
  check('torrent settings are saved from Options (ratio, own trackers, upload while downloading)', mgr.settings.torrentOwnTrackers.includes('own.example.org') && mgr.settings.torrentUploadWhileDownloading === false);
  mgr.setSettings({ torrentSeedRatio: 0, torrentOwnTrackers: '', torrentUploadWhileDownloading: true, torrentDht: false });
  await wait(() => w.eval('S').settings.torrentSeedRatio === 0);
  click($('#bAdd')); await wait(() => $('#dAdd').hasAttribute('open'));
  $('#fAdd').elements.url.value = base + '/t/uipack.torrent'; $('#fAdd').elements.saveDir.value = path.join(tmp, 'outtor');
  click($('#aPreview')); await wait(() => $$('#zipList .lrow').length === 2);
  check('List files shows a torrent\'s files, with Download in order and Create a folder', /Torrent: uipack/.test($('#zipList').textContent) && !!$('#lSeq') && !!$('#lFolder') && $('#lFolder').checked);
  $$('#zipList [data-li]')[0].checked = false; $('#lSeq').checked = true;
  click($('#lAdd')); await wait(() => [...mgr.downloads.values()].some(x => x.rec.kind === 'torrent'));
  const tor = [...mgr.downloads.values()].find(x => x.rec.kind === 'torrent');
  check('the torrent is added with the ticked file and in order', JSON.stringify(tor.rec.torrent.wanted) === '[false,true]' && tor.rec.torrent.sequential === true && tor.rec.fileName === 'uipack', JSON.stringify(tor.rec.torrent));
  await mgr.stop(tor.rec.id);
  w.eval(`sel.clear(); sel.add('${tor.rec.id}'); renderAll();`); await wait(() => $$('#tInfo [data-tf]').length === 2);
  check('the details panel shows the torrent\'s files, the unticked one skipped', $$('#tInfo [data-tf]')[0].checked === false && /Skipped/.test($('#tInfo').textContent), $('#tInfo').textContent);
  click($('#tInfo [data-tt="Trackers"]')); await wait(() => /127\.0\.0\.1:1/.test($('#tInfo').textContent));
  check('its Trackers tab lists the torrent\'s tracker', true);
  w.eval('sel.clear(); renderAll();');
  await mgr.remove(tor.rec.id, true);

  // ---- RSS feeds: add a feed, see its articles, Download… opens the add window ----
  click($('#menubar [data-m="Downloads:3"]')); await wait(() => $('#dRss').hasAttribute('open'));
  $('#rssUrl').value = base + '/feed.xml'; click($('#rssAdd'));
  await wait(() => /Distro 3\.0/.test($('#rssItems').textContent));
  check('RSS feeds: a feed is added and its articles are listed', /UI feed/.test($('#rssFeedList').textContent));
  click($('#dRss [data-rt="rules"]')); click($('#rssRuleNew')); await wait(() => $('#rssRuleEdit [data-rk="mustContain"]'));
  $('#rssRuleEdit [data-rk="mustContain"]').value = 'distro'; click($('#rssTest'));
  await wait(() => /Matches 1 article/.test($('#rssTestOut').textContent));
  click($('#rssSave')); await wait(() => mgr.rss.rules.length === 1 && mgr.rss.rules[0].mustContain === 'distro');
  check('RSS rules: Matches now shows what a rule takes, and the rule is saved', true);
  click($('#dRss [data-rt="feeds"]')); click($('#rssItems [data-ri="0"]'));
  await wait(() => $('#dAdd').hasAttribute('open'));
  check('Download… opens the add window with the article\'s torrent', $('#fAdd').elements.url.value === 'http://example.org/d3.torrent');
  click($('#aCancel'));
  mgr.rss.setRules([]); for (const x of [...mgr.rss.feeds]) mgr.rss.removeFeed(x.id);

  // ---- Add Torrent: a button beside Add URL; a chosen .torrent file opens with its files listed ----
  check('an Add Torrent button sits beside Add URL, with its icon and menu arrow', !!$('#bTorrent') && !!$('#bTorrent svg') && /Add Torrent/.test($('#bTorrent').textContent) && !!$('#bTorrentQ')
    && $('#bAdd').parentElement.nextElementSibling === $('#bTorrent').parentElement);
  const chosenTorrent = new w.File([TORRENT], 'uipack.torrent', { type: 'application/x-bittorrent' });
  Object.defineProperty($('#torrentFile'), 'files', { value: [chosenTorrent], configurable: true });
  $('#torrentFile').dispatchEvent(new w.Event('change'));
  await wait(() => $('#dAdd').hasAttribute('open') && $$('#zipList .lrow').length === 2);
  check('choosing a .torrent file opens the add window with its files ready to tick', /^file:/.test($('#fAdd').elements.url.value) && /Torrent: uipack/.test($('#zipList').textContent));
  click($('#aCancel2'));
  click($('#bTorrentQ')); await wait(() => $$('#tMenu button').length === 4);
  check('its arrow offers Open torrent file, Add magnet link, RSS feeds and Torrent settings', /Open torrent file/.test($('#tMenu').textContent) && /magnet link/.test($('#tMenu').textContent) && /RSS/.test($('#tMenu').textContent) && /Torrent settings/.test($('#tMenu').textContent));
  click($('#tMenu [data-t="settings"]')); await wait(() => $('#dOpts').hasAttribute('open') && $('#o_torPeers'));
  check('Torrent settings opens Options on the Torrents tab', $('#optTabs button.on').dataset.t === 'Torrents');
  click($('#oCancel'));
  click($('#bTorrentQ')); await wait(() => $$('#tMenu button').length === 4);
  click($('#tMenu [data-t="magnet"]')); await wait(() => $('#uiPromptV'));
  $('#uiPromptV').value = 'not a magnet';
  click([...$$('#dyn dialog button')].find(b => b.textContent === 'OK'));
  await wait(() => /not a magnet link/.test($('#toast').textContent));
  check('a text that is not a magnet link is refused', true);
  // the same two actions from the Tasks menu
  const tasksItem = re => $$('#menubar [data-m^="Tasks:"]').find(b => re.test(b.textContent));
  check('Tasks offers Add torrent file and Add magnet link', !!tasksItem(/Add torrent file/) && !!tasksItem(/Add magnet link/));
  let pickerOpened = false; $('#torrentFile').click = () => { pickerOpened = true; };
  click(tasksItem(/Add torrent file/)); delete $('#torrentFile').click;
  check('Tasks > Add torrent file opens the .torrent file picker', pickerOpened);
  click(tasksItem(/Add magnet link/)); await wait(() => $('#uiPromptV'));
  check('Tasks > Add magnet link asks for the magnet link', /magnet link/i.test($('#dyn dialog[open]').textContent));
  click([...$$('#dyn dialog[open] button')].find(b => b.textContent === 'Cancel')); await wait(() => !$('#uiPromptV'));

  // ---- Options > General: the Add URL and Add Torrent buttons with or without text ----
  click($('#bOpts')); await wait(() => $('#dOpts').hasAttribute('open'));
  click($('#optTabs button[data-t="General"]')); await wait(() => $('#o_addtxt'));
  check('the text of Add URL and Add Torrent is shown by default', $('#o_addtxt').checked && !d.body.classList.contains('add-icons'));
  $('#o_addtxt').checked = false; click($('#oSave'));
  await wait(() => mgr.settings.addButtonsText === false && d.body.classList.contains('add-icons'));
  check('turned off, both buttons show only their icons (the name stays in the tooltip)', $('#bAdd').title === 'Add URL' && $('#bTorrent').title === 'Add Torrent');
  mgr.setSettings({ addButtonsText: true }); await wait(() => !d.body.classList.contains('add-icons'));

  // ---- Downloads > Auto-extract archives (on / off) ----
  const axWas = !!mgr.settings.autoExtract;
  click($('#menubar [data-m="Downloads:2"]')); await wait(() => mgr.settings.autoExtract === !axWas);
  await wait(() => w.eval('S').settings.autoExtract === !axWas);
  click($('#menubar [data-m="Downloads:2"]')); await wait(() => mgr.settings.autoExtract === axWas);
  check('Downloads > Auto-extract archives switches auto-extract on and off', /Auto-extract/.test($('#menubar [data-m="Downloads:2"]').textContent));

  // ---- menu bar action ----
  click($$('#menubar [data-m="Downloads:0"]')[0]); // Pause / stop all
  check('menu items trigger actions without script errors', true);

  // ---- the Windows app's small windows: a captured download asks in a window of its own, not in the whole app ----
  const openPage = async q => {
    const h = await (await fetch(pageUrl + q)).text();
    const pd = new JSDOM(h, { url: pageUrl + q, runScripts: 'dangerously', pretendToBeVisual: true, beforeParse: popW => {
      setupWindow(popW);
      popW.__msgs = []; popW.chrome = { webview: { postMessage: m => popW.__msgs.push(m), addEventListener() {}, removeEventListener() {} } }; // the app window's message channel
      popW.close = () => { popW.__closed = true; };
    } });
    return pd;
  };
  mgr.setSettings({ confirmDownloads: true });
  const pr = mgr.propose({ url: base + '/files/popup-test.bin', source: 'browser' });
  await wait(() => mgr.proposals.get(pr.id) && mgr.proposals.get(pr.id).status === 'ready');
  const pop = await openPage('?popup=info&id=' + pr.id), popW = pop.window, popQ = s => popW.document.querySelector(s);
  await wait(() => popQ('#dInfo').open);
  const shown = el => { for (let n = el; n && n !== popW.document.body; n = n.parentNode) if (popW.getComputedStyle(n).display === 'none') return false; return true; };
  check('the small window shows only "Download File Info" for that download (no menus, no list)', popW.document.documentElement.classList.contains('popup') && /popup-test.bin/.test(popQ('#iUrl').value) && !shown(popQ('#menubar')) && !shown(popQ('#rows')) && shown(popQ('#dInfo')));
  const mainApp = await openPage('?popups=1');
  await wait(() => mainApp.window.eval('S').proposals);
  await sleep(1200);
  check('the main window of the app leaves the question to the small window', !mainApp.window.document.querySelector('#dInfo').open);
  popQ('#iLater').dispatchEvent(new popW.MouseEvent('click', { bubbles: true }));
  await wait(() => popW.__closed);
  check('answering it (Download Later) adds the download and closes the small window', !mgr.proposals.has(pr.id) && [...mgr.downloads.values()].some(x => /popup-test\.bin/.test(x.rec.url)) && popW.__msgs.some(m => /popup-done/.test(m)));
  const gonePop = await openPage('?popup=video&id=no-such-request');
  await wait(() => gonePop.window.__closed);
  check('a small window for a question already answered closes by itself', gonePop.window.__msgs.some(m => /popup-done/.test(m)));
  // "Download complete" in a window of its own
  const finished = [...mgr.downloads.values()].find(x => x.rec.status === 'complete');
  let donePop = null;
  if (finished) {
    donePop = await openPage('?popup=done&id=' + finished.rec.id);
    const dq = s => donePop.window.document.querySelector(s);
    await wait(() => dq('#dDone') && !dq('#dDone').hidden);
    check('the "Download complete" window shows only that download', /Download completed/.test(dq('#dDone').textContent) && dq('#dDone').textContent.includes(finished.rec.fileName) && (() => { for (let n = dq('#rows'); n && n !== donePop.window.document.body; n = n.parentNode) if (donePop.window.getComputedStyle(n).display === 'none') return true; return false; })()); // (jsdom has no layout: the window size it reports is checked in the real app)
    dq('#dDone .dnfoot button.primary').dispatchEvent(new donePop.window.MouseEvent('click', { bubbles: true }));
    await wait(() => donePop.window.__closed);
    check('its Close button closes the window', donePop.window.__msgs.some(m => /popup-done/.test(m)));
  } else check('a finished download exists for the "Download complete" window check', false);
  for (const x of [pop, mainApp, gonePop, donePop].filter(Boolean)) { try { x.window.eval('es').close(); } catch { /* closed */ } }
  mgr.setSettings({ confirmDownloads: false });

  check('no uncaught script errors during the session', errors.length === 0, errors.join(' | '));
  const failed = results.filter(x => !x).length;
  console.log(`\n${results.length - failed}/${results.length} UI checks passed`);
  await new Promise(r => setTimeout(r, 500)); // let the last click's request finish before the server goes away
  process.on('unhandledRejection', () => {}); // anything the page still had in flight during teardown is not a test failure
  dom.window.close(); srv.server.close(); origin.close(); await mgr.shutdown(); fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('UI TEST CRASH', e); process.exit(2); });
