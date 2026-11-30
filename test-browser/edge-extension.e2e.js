'use strict';
process.env.ADM_SECRETS = process.env.ADM_SECRETS || 'file'; // tests never write to the real password store
// Real-browser test of the Chrome/Edge extension: loads dist/chrome in a fresh profile, points it at a live
// Advance Download Manager server and checks (1) download takeover, (2) media sniffing, (3) "download all links".
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BROWSER = process.argv[2] || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-bt-'));
process.env.ADM_DOWNLOAD_ROOT = path.join(tmp, 'downloads'); // tests must never write into the user's real Downloads folder
process.env.ADM_FAKE_LOG = path.join(tmp, 'fake.log'); // the fake yt-dlp writes the command lines it receives here
const FAKE = [process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-ytdlp.js')];
// private copy of the extension that only talks to the test port: a real running copy of the app (port 6800) must never see a test pairing request
function prepareExtension(src, dst, port) {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(src, dst, { recursive: true });
  const f = path.join(dst, 'background.js');
  let s = fs.readFileSync(f, 'utf8');
  s = s.replace(/ port: 6800,/, ' port: ' + port + ',').replace(/const PORTS = \[[^\]]*\];/, 'const PORTS = [' + port + '];');
  if (!s.includes('const PORTS = [' + port + ']')) throw new Error('could not patch the extension ports');
  fs.writeFileSync(f, s);
  return dst;
}
const EXT = prepareExtension(path.resolve(ROOT, 'dist/chrome'), path.join(tmp, 'ext'), 6810);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  ' + extra : '')); };

const ZIP = Buffer.alloc(2 * 1024 * 1024, 7), MP4 = Buffer.alloc(1024 * 1024, 3), FORMZIP = Buffer.alloc(300 * 1024, 9);
const formPosts = [];
const origin = http.createServer((req, res) => {
  if (req.url === '/file.zip') { res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="browser-test.zip"', 'Content-Length': ZIP.length, 'Accept-Ranges': 'bytes' }); return res.end(ZIP); }
  if (req.url === '/video.mp4') { console.log('  [origin] video request, range=' + req.headers.range + ' sec-fetch-dest=' + req.headers['sec-fetch-dest']); res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': MP4.length }); return res.end(MP4); }
  if (req.url === '/links') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html><body><p id="sel">Pick <a href="/doc1.pdf">one</a> and <a href="/doc2.pdf">two</a> or http://127.0.0.1:6821/file.zip here.</p><p>Not this: <a href="/video.mp4">video</a></p><a id="mg" href="magnet:?xt=urn:btih:c9e15763f722f23e98a29decdfae341b98d53056&dn=Test+Torrent">magnet</a> <a id="alt" href="/file.zip?alt=1">alt</a></body></html>'); }
  if (req.url === '/form') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html><body><form method="post" action="/getfile"><input name="ticket" value="T-42 &amp; more"><input name="agree" value="yes"><button id="go">Get the file</button></form></body></html>'); }
  if (req.url === '/getfile') { // only a POST with the form's fields gets the file (like a download behind a form)
    const parts = []; req.on('data', d => parts.push(d)); req.on('end', () => {
      const b = Buffer.concat(parts).toString(); formPosts.push({ method: req.method, body: b, type: req.headers['content-type'] || '' });
      if (req.method === 'POST' && new URLSearchParams(b).get('ticket') !== 'T-42 & more') { res.writeHead(403); return res.end('wrong form'); }
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="form-file.zip"', 'Content-Length': FORMZIP.length }); res.end(FORMZIP);
    }); return;
  }
  if (req.url === '/doc1.pdf' || req.url === '/doc2.pdf') { res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline' }); return res.end('%PDF-1.4'); }
  if (req.url === '/video') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end("<html><body style=\"margin:0\"><article style=\"padding:20px\"><a href=\"https://www.instagram.com/reel/ABC123/\">post</a><br><video id=\"v\" width=\"640\" height=\"360\" src=\"/video.mp4\" muted></video></article></body></html>"); }
  if (req.url === '/page') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('<html><body><a href="/doc1.pdf">one</a> <a href="/doc2.pdf">two</a> <a href="/file.zip" id="z">zip</a><video src="/video.mp4" autoplay muted></video></body></html>');
  }
  res.statusCode = 404; res.end();
});

async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl); let id = 0; const pend = new Map();
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.method === 'Runtime.exceptionThrown') console.log('  [sw exception]', JSON.stringify(m.params.exceptionDetails).slice(0, 400)); if (m.method === 'Runtime.consoleAPICalled') console.log('  [sw console]', JSON.stringify(m.params.args.map(a => a.value || a.description)).slice(0, 300)); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  return { send: (method, params = {}, sessionId) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId })); }), close: () => ws.close() };
}
const j = async url => (await fetch(url)).json();

(async () => {
  await new Promise(r => origin.listen(6821, '127.0.0.1', r));
  const adm = spawn(process.execPath, [path.join(ROOT, 'bin/advance-download-manager.js'), '--no-open', '--no-tray', '--port', '6810', '--data', path.join(tmp, 'adm')], { stdio: 'ignore' });
  await sleep(1500);
  const session = JSON.parse(fs.readFileSync(path.join(tmp, 'adm', 'session.json'), 'utf8'));
  const api = (m, p, b) => fetch('http://127.0.0.1:6810' + p, { method: m, headers: { 'X-Token': session.token, 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(r => r.json());
  const state = () => api('GET', '/api/state');

  const br = spawn(BROWSER, ['--headless=new', '--remote-debugging-port=9333', '--user-data-dir=' + path.join(tmp, 'profile'), '--load-extension=' + EXT,
    '--disable-features=DisableLoadExtensionCommandLineSwitch', '--no-first-run', '--no-default-browser-check', '--enable-unsafe-extension-debugging', 'about:blank'], { stdio: 'ignore' });
  let sw;
  try {
    for (let i = 0; i < 40 && !sw; i++) { await sleep(500); try { sw = (await j('http://127.0.0.1:9333/json/list')).find(t => t.type === 'service_worker' && t.url === 'chrome-extension://' + require('../src/nativemessaging').CHROME_IDS[0] + '/background.js'); } catch { /* starting */ } }
    check('extension service worker is running in the browser', !!sw, sw && sw.url);
    if (!sw) throw new Error('extension did not load');

    const ext = await cdpConnect(sw.webSocketDebuggerUrl);
    await ext.send('Runtime.enable');
    const ev = async expr => (await ext.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.result.value;
    // NO token is pasted: the extension must find the app and ask to pair by itself (it does so when it is installed)
    // two ways: native messaging (the app's helper is registered for this browser: connected at once, no prompt) or a
    // pairing request the user allows in the app
    let pending = [], native = '';
    for (let i = 0; i < 20 && !pending.length && !native; i++) { await sleep(500); pending = (await api('GET', '/api/pair')).pending; native = await ev(`chrome.storage.local.get('token').then(x => x.token)`); }
    check('the extension connected on its own (native messaging) or asked to pair (a request in the app)', native === session.token || (pending.length === 1 && /^chrome-extension:\/\//.test(pending[0].origin)), JSON.stringify([!!native, pending.map(p => p.browser)]));
    if (!native) check('while waiting, the extension has no token yet', !(await ev(`chrome.storage.local.get('token').then(x => x.token)`)));

    const ver = await j('http://127.0.0.1:9333/json/version');
    const browser = await cdpConnect(ver.webSocketDebuggerUrl);
    const { result: { targetId } } = await browser.send('Target.createTarget', { url: 'about:blank' });
    const { result: { sessionId } } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
    const page = (m, p) => browser.send(m, p, sessionId);
    await browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path.join(tmp, 'browser-dl'), eventsEnabled: true }); // headless: let pages start downloads (the extension sees them)

    const extId = new URL(sw.url).host;
    const { result: { targetId: popupId } } = await browser.send('Target.createTarget', { url: `chrome-extension://${extId}/popup.html` });
    const { result: { sessionId: popupSess } } = await browser.send('Target.attachToTarget', { targetId: popupId, flatten: true });
    // the user presses Allow in the app
    if (!native) await api('POST', '/api/pair/decision', { origin: pending[0].origin, allow: true });
    const pev = async expr => (await browser.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, popupSess)).result.result.value;
    if (native) await sleep(1500); // the popup page loads
    const st = await pev(`new Promise(r => chrome.runtime.sendMessage({ type: 'pair' }, r))`);
    const stored = await ev(`chrome.storage.local.get(['token','port']).then(x => x.token + '|' + x.port)`);
    check('after Allow (or native messaging) the extension is connected and has the token (nothing pasted)', st === 'connected' && stored === session.token + '|' + session.port, JSON.stringify([st, stored === session.token + '|' + session.port]));
    // (2) media sniffing: open the page that plays a video
    await page('Page.enable'); await page('Page.navigate', { url: 'http://127.0.0.1:6821/page' }); await sleep(2500);
    await page('Runtime.evaluate', { expression: "fetch('/video.mp4').then(r => r.arrayBuffer()).then(b => b.byteLength)", awaitPromise: true }); // headless tabs may not autoplay: request the media explicitly

    const tabs = await ev(`chrome.tabs.query({}).then(t => t.map(x => ({ id: x.id, url: x.url })))`);
    const pageTabs = tabs.filter(t => t.url.endsWith('/page'));
    console.log('  page tabs:', pageTabs.length);
    let media = [];
    for (let i = 0; i < 12; i++) { for (const tb of pageTabs) { const m = await pev(`new Promise(r => chrome.runtime.sendMessage({ type: 'media', tabId: ${tb.id} }, r))`); if (m && m.length) media = m; } if (media && media.length) break; await sleep(500); }
    check('media sniffer detected the video', Array.isArray(media) && media.some(m => m.url.endsWith('/video.mp4')), String(JSON.stringify(media)).slice(0, 120));

    // (3) download all links
    await pev(`chrome.tabs.query({}).then(ts => { const t = ts.find(x => x.url.endsWith('/page')); return new Promise(r => chrome.runtime.sendMessage({ type: 'collect', tab: { id: t.id, url: t.url, title: t.title } }, r)); })`);
    await sleep(1500);
    console.log('  tabs:', JSON.stringify(await ev(`chrome.tabs.query({}).then(t => t.map(x => x.url))`)));
    console.log('  manual collect call:', JSON.stringify(await ev(`(async()=>{ const c = await chrome.storage.local.get(null); try { const r = await fetch('http://127.0.0.1:6810/api/collect', {method:'POST', headers:{'Content-Type':'application/json','X-Token':c.token}, body: JSON.stringify({links:[{url:'http://a/b.zip',text:'x'}], referer:'http://a', title:'t'})}); return r.status + ' ' + await r.text(); } catch(e) { return 'ERR ' + e.message; } })()`)));
    const tabsAfter = await j('http://127.0.0.1:9333/json/list');
    const collectTab = tabsAfter.find(t => t.url === 'http://127.0.0.1:6810/' && t.type === 'page');
    check('"download all links" opened the collection dialog page', !!collectTab, collectTab && collectTab.url);
    if (collectTab) {
      const t = await cdpConnect(collectTab.webSocketDebuggerUrl);
      let open = false;
      for (let i = 0; i < 10 && !open; i++) { await sleep(500); open = (await t.send('Runtime.evaluate', { expression: "!!document.querySelector('dialog[open]') && document.querySelector('dialog[open]').innerText.includes('doc1.pdf')", returnByValue: true })).result.result.value; }
      check('selection dialog lists the page links (doc1.pdf ...)', open); t.close();
    }

    // (1) download takeover: click a link that triggers a browser download
    const before = (await state()).downloads.length;
    console.log('  click:', JSON.stringify((await page('Runtime.evaluate', { expression: "location.href + ' | ' + !!document.getElementById('z') + ' | ' + (document.getElementById('z').click(), 'clicked')", returnByValue: true, userGesture: true })).result));
    let got;
    await sleep(2500);
    if (!(await state()).downloads.length && !(await state()).proposals.length) { console.log('  (page click produced no browser download in headless mode; using chrome.downloads.download)'); await ev(`chrome.downloads.download({ url: 'http://127.0.0.1:6821/file.zip' }).then(id => id)`); }
    await ev(`chrome.downloads.onCreated.addListener(i => console.log('onCreated', i.url, i.state)); chrome.downloads.onErased.addListener(i => console.log('erased', i))`);
    console.log('  capture-check:', JSON.stringify(await ev(`(async()=>{ const c = await chrome.storage.local.get(null); const r = await fetch('http://127.0.0.1:6810/api/capture-check', {method:'POST', headers:{'Content-Type':'application/json','X-Token':c.token}, body: JSON.stringify({url:'http://127.0.0.1:6821/file.zip', mime:'application/zip', size:0, extraTypes:[]})}); return r.status + ' ' + await r.text(); })()`)));
    let prop;
    for (let i = 0; i < 24 && !(prop && prop.status === 'ready'); i++) { await sleep(500); prop = (await state()).proposals.find(p => /file\.zip/.test(p.url)); }
    check('the app holds the browser download and asks first ("Download File Info": name, size, type, nothing started)', !!prop && prop.fileName === 'browser-test.zip' && prop.size === ZIP.length && prop.contentType === 'application/zip' && (await state()).downloads.length === before, prop && JSON.stringify([prop.fileName, prop.size, prop.contentType]));
    if (prop) await api('POST', '/api/proposals/' + prop.id + '/accept', { action: 'start' });
    for (let i = 0; i < 24 && !got; i++) { await sleep(500); got = (await state()).downloads.find(d => /file\.zip/.test(d.url)); }
    console.log('  browser downloads:', JSON.stringify(await ev(`chrome.downloads.search({}).then(l => l.map(d => [d.url, d.state, d.error]))`)));
    console.log('  adm state:', JSON.stringify((await state()).downloads.map(d => [d.url, d.status, d.error])));
    check('browser download was taken over by Advance Download Manager', !!got && (await state()).downloads.length > before, got && got.status);
    if (got) {
      for (let i = 0; i < 20 && got.status !== 'complete'; i++) { await sleep(500); got = (await state()).downloads.find(d => d.id === got.id); }
      check('taken-over download completed with the right size', got.status === 'complete' && got.size === ZIP.length, `${got.status} ${got.size}`);
    }
    // browser must not have kept its own copy
    const bd = await ev(`chrome.downloads.search({}).then(l => l.length)`);
    check('browser removed its own copy of the download', bd === 0, 'browser downloads: ' + bd);


    // ---- "Download this video": the button over a video (content script), permalink, cookies, popup button, on/off switch ----
    await api('PUT', '/api/settings', { video: { ytdlpPath: FAKE, ffmpegPath: FAKE } });
    await page('Page.navigate', { url: "http://127.0.0.1:6821/video" });
    await sleep(2500);
    await page('Runtime.evaluate', { expression: "document.cookie = 'sid=abc123; path=/'" });
    await page('Runtime.evaluate', { expression: "fetch('/video.mp4').then(r => r.arrayBuffer()).then(b => b.byteLength)", awaitPromise: true }); // headless Edge does not load the <video> by itself: request the file so the media sniffer sees it
    await page('Runtime.evaluate', { expression: "document.dispatchEvent(new MouseEvent('mousemove', { clientX: 200, clientY: 150, bubbles: true }))" });
    await sleep(900);
    const btnState = (await page('Runtime.evaluate', { expression: "(() => { const h = document.querySelector('adm-video-button'); if (!h) return 'no-host'; const b = h.shadowRoot.querySelector('.b'); return h.style.display + '|' + b.textContent.trim().slice(0, 30); })()", returnByValue: true })).result.result.value;
    check('the "Download this video" button appears over the video', /^block\|.*Download this video/.test(btnState), String(btnState));
    await page('Runtime.evaluate', { expression: "document.querySelector('adm-video-button').shadowRoot.querySelector('.b').click()" });
    let vr;
    for (let i = 0; i < 30 && !(vr && vr.status === 'ready'); i++) { await sleep(500); vr = (await state()).videoRequests[0]; }
    check('clicking it sends the page to the app, which reads the video and lists the qualities', !!vr && vr.status === 'ready' && vr.info.choices.length >= 4 && vr.info.title === 'My: Test/Video *1*', vr && vr.status);
    check('the video\'s own post link is used, not the feed page (permalink detection)', !!vr && vr.urls[0] === 'https://www.instagram.com/reel/ABC123/', vr && JSON.stringify(vr.urls));
    check('the media file seen on the page is offered as a fallback', !!vr && vr.media.some(m => /video\.mp4/.test(m.url)), vr && JSON.stringify(vr.media.map(m => m.url)));
    const callLog = fs.readFileSync(process.env.ADM_FAKE_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l)).reverse().find(a => a.includes('-J') && a.some(x => /instagram\.com\/reel\/ABC123/.test(x)));
    const cfile = callLog && callLog[callLog.indexOf('--cookies') + 1];
    check('the browser\'s cookies were passed to yt-dlp as a cookie file, and are not shown in the state', !!cfile && /sid\tabc123/.test(fs.readFileSync(cfile, 'utf8')) && !JSON.stringify(vr).includes('abc123'));
    if (vr) await api('POST', '/api/video/' + vr.id + '/reject', {});
    // the extension popup's "Download video from this page"
    await pev(`chrome.tabs.query({}).then(ts => { const t = ts.find(x => x.url.endsWith('/video')); return new Promise(r => chrome.runtime.sendMessage({ type: 'videoPage', tab: { id: t.id, url: t.url, title: t.title } }, r)); })`);
    let vr2;
    for (let i = 0; i < 20 && !(vr2 && vr2.status === 'ready'); i++) { await sleep(500); vr2 = (await state()).videoRequests[0]; }
    check('the popup button "Download video from this page" sends the current page too', !!vr2 && vr2.urls[0].endsWith('/video'), vr2 && JSON.stringify(vr2.urls));
    if (vr2) await api('POST', '/api/video/' + vr2.id + '/reject', {});
    // switch the button off in the extension settings
    await ev(`chrome.storage.local.set({ videoButton: false })`);
    await sleep(400);
    await page('Runtime.evaluate', { expression: "document.dispatchEvent(new MouseEvent('mousemove', { clientX: 200, clientY: 150, bubbles: true }))" });
    await sleep(900);
    const off = (await page('Runtime.evaluate', { expression: "document.querySelector('adm-video-button') ? document.querySelector('adm-video-button').style.display : 'none'", returnByValue: true })).result.result.value;
    check('with the "Show the Download this video button" option off, no button is shown', off === 'none', String(off));
    await ev(`chrome.storage.local.set({ videoButton: true })`);
    // disabled switch
    await ev(`chrome.storage.local.set({ enabled: false })`);
    const n2 = (await state()).downloads.length;
    await page('Runtime.evaluate', { expression: "document.getElementById('z').click()", userGesture: true }); await sleep(2500);
    check('with "Take over downloads" off, nothing is sent', (await state()).downloads.length === n2 && (await state()).proposals.length === 0);
    await ev(`chrome.storage.local.set({ enabled: true })`);

    // (51) a download that starts from a submitted form: the form is submitted in the page for real (the extension keeps
    // its fields); headless Edge doesn't start downloads from pages, so the download itself is started the way the browser
    // would (same address); the app must send the same form again (POST, same fields) instead of a GET
    await page('Page.navigate', { url: 'http://127.0.0.1:6821/form' }); await sleep(1500);
    await page('Runtime.evaluate', { expression: "document.getElementById('go').click()", userGesture: true });
    // the browser starts the download from the form's answer (it does with downloads allowed); the extension takes it
    // over with the form it kept. Where this browser doesn't, the download is started at the same address instead.
    let fprop, formKept = false, real = false;
    for (let i = 0; i < 12 && !fprop && !formKept; i++) {
      await sleep(300);
      fprop = (await state()).proposals.find(p => /getfile/.test(p.url));
      if (!fprop) formKept = await ev("forms.has('http://127.0.0.1:6821/getfile')");
    }
    real = !!fprop;
    check('the extension saw the form being submitted and kept its fields (used by the download the browser started)', real || formKept === true, JSON.stringify({ real, formKept }));
    if (!real) await ev("chrome.downloads.download({ url: 'http://127.0.0.1:6821/getfile' })");
    for (let i = 0; i < 24 && !(fprop && fprop.status === 'ready'); i++) { await sleep(500); fprop = (await state()).proposals.find(p => /getfile/.test(p.url)); }
    check('a form download reaches the app (asked first; the form is not sent again just to read the file information)', !!fprop && fprop.status === 'ready' && !fprop.error, fprop && JSON.stringify([fprop.status, fprop.error]));
    if (fprop) {
      const postsBefore = formPosts.length;
      await api('POST', '/api/proposals/' + fprop.id + '/accept', { action: 'start' });
      let fd;
      for (let i = 0; i < 30 && !(fd && fd.status === 'complete'); i++) { await sleep(500); fd = (await state()).downloads.find(d => /getfile/.test(d.url)); }
      const mine = formPosts.slice(postsBefore);
      check('the app sent the form again (POST, the same fields, form encoding) and got the file', !!fd && fd.status === 'complete' && fd.size === FORMZIP.length && fd.fileName === 'form-file.zip' && mine.length === 1 && mine[0].method === 'POST' && new URLSearchParams(mine[0].body).get('ticket') === 'T-42 & more' && new URLSearchParams(mine[0].body).get('agree') === 'yes' && /x-www-form-urlencoded/.test(mine[0].type), JSON.stringify([fd && fd.fileName, fd && fd.status, fd && fd.error, mine]));
    }

    // (52) the extension's own test (its parts; the real test download is checked below)
    const selfTest = await ev('selfTest({ download: false })');
    const byName = n => (selfTest.checks.find(c => c.name === n) || {}).ok;
    check('"Test browser integration" in the extension: connected, takes over downloads, forms, cookies, hands back', ['Advance Download Manager is running and connected', 'Takes over downloads', 'Gives downloads back to the browser when the app is closed', 'Downloads from submitted forms', "Sends the site's cookies with downloads"].every(n => byName(n) === true), JSON.stringify(selfTest.checks.map(c => [c.name, c.ok, c.detail])));
    const reports = await api('GET', '/api/extension/reports');
    check('the extension\'s test result is shown in the app (Options → Browser)', reports.length === 1 && reports[0].browser === 'Edge' && reports[0].checks.length >= 6, JSON.stringify(reports).slice(0, 200));
    // the app's "Test browser integration": its test page opens, and its test download reaches the app through the extension
    const it = await api('POST', '/api/integration-test', { open: false });
    await page('Page.navigate', { url: it.page }); await sleep(800);
    const pageOk = (await page('Runtime.evaluate', { expression: "document.title + '|' + document.getElementById('f').getAttribute('href')", returnByValue: true })).result.result.value;
    await ev("chrome.downloads.download({ url: " + JSON.stringify(it.page + '/adm-integration-test.zip') + " })");
    let itr;
    for (let i = 0; i < 20 && !(itr && itr.taken); i++) { await sleep(500); itr = await api('GET', '/api/integration-test/' + it.id); }
    check('the app\'s test page: its download is handed to the app by the extension, which names the browser', /integration test/.test(pageOk) && !!itr && !!itr.taken && itr.taken.browser === 'Edge', JSON.stringify([pageOk, itr]));
    check('the test download is not added to the list', !(await state()).downloads.some(d => /integration-test/.test(d.url)));


    // ---- the popup: the app's downloads, the link box, the per-site switch, opening the app ----
    const sum = await pev(`new Promise(r => chrome.runtime.sendMessage({ type: 'summary', host: '127.0.0.1' }, r))`);
    check('the popup gets the app\'s downloads (running first), the counts and this site\'s state', sum && sum.ok && sum.downloads.length >= 2 && sum.downloads.every(d => d.id && 'done' in d) && typeof sum.active === 'number' && sum.siteExcluded === false, JSON.stringify(sum).slice(0, 200));
    await browser.send('Page.reload', {}, popupSess); await sleep(1800);
    const rows = await pev("document.querySelectorAll('#dls .it').length + '|' + document.querySelector('#dls .it b').textContent + '|' + document.querySelector('#siteTakeRow').hidden");
    check('the popup lists them with progress and a pause / resume / open button', /^[1-5]\|.+\|/.test(String(rows)), String(rows));
    const done = sum.downloads.find(d => d.status === 'complete');
    // pause and resume one from the popup: a new download from the slow-ish origin
    const addR = await pev(`new Promise(r => chrome.runtime.sendMessage({ type: 'add', url: 'http://127.0.0.1:6821/doc2.pdf', referrer: 'http://127.0.0.1:6821/page' }, r))`);
    let pp; for (let i = 0; i < 10 && !pp; i++) { await sleep(300); pp = (await state()).proposals.find(p => /doc2\.pdf/.test(p.url)); }
    check('a link pasted in the popup is sent to the app', addR && addR.ok === true && !!pp, JSON.stringify(addR));
    if (pp) await api('POST', '/api/proposals/' + pp.id + '/reject', {});
    const badAdd = await pev(`new Promise(r => chrome.runtime.sendMessage({ type: 'add', url: 'not a link' }, r))`);
    check('something that is not a link is refused with a message', badAdd && badAdd.ok === false && /Not a link/.test(badAdd.message));
    if (done) check('"open" on a finished download asks the app to open the file', (await pev(`new Promise(r => chrome.runtime.sendMessage({ type: 'control', id: '${done.id}', action: 'start' }, r))`)) === true);
    // the site switch: this site is not taken over any more, then again
    await pev(`new Promise(r => chrome.runtime.sendMessage({ type: 'site', host: '127.0.0.1', takeover: false }, r))`);
    const excluded = (await api('GET', '/api/state')).settings.noTakeoverSites;
    const cc = await api('POST', '/api/capture-check', { url: 'http://127.0.0.1:6821/file.zip', browserDownload: true });
    check('"Take over on this site" off: the site joins the app\'s never-take-over list and its downloads stay in the browser', excluded.includes('127.0.0.1') && cc.capture === false, JSON.stringify([excluded, cc]));
    await pev(`new Promise(r => chrome.runtime.sendMessage({ type: 'site', host: '127.0.0.1', takeover: true }, r))`);
    check('switched on again, the site leaves the list', !(await api('GET', '/api/state')).settings.noTakeoverSites.includes('127.0.0.1'));
    // the options page edits the same list
    const setR = await pev(`new Promise(r => chrome.runtime.sendMessage({ type: 'sites', set: ['ads.example', '*.cdn.example'] }, r))`);
    check('the options page edits the app\'s never-take-over list', setR && setR.ok && JSON.stringify((await api('GET', '/api/state')).settings.noTakeoverSites) === JSON.stringify(['ads.example', '*.cdn.example']), JSON.stringify(setR));
    await pev(`new Promise(r => chrome.runtime.sendMessage({ type: 'sites', set: [] }, r))`);
    // open the app
    await pev(`new Promise(r => chrome.runtime.sendMessage({ type: 'openApp' }, r))`); await sleep(800);
    check('"Open the app" opens (or shows) the app\'s page', (await j('http://127.0.0.1:9333/json/list')).some(t => t.type === 'page' && t.url.startsWith('http://127.0.0.1:6810/')));
    check('the keyboard shortcuts are registered (video, all links, open the app)', JSON.stringify((await ev('chrome.commands.getAll().then(l => l.map(c => c.name).filter(n => n[0] !== "_").sort())'))) === JSON.stringify(['download-all-links', 'download-video', 'open-app']));

    // ---- links in a page: the selection, magnet links, Alt+click ----
    await page('Page.navigate', { url: 'http://127.0.0.1:6821/links' }); await sleep(1500);
    await page('Runtime.evaluate', { expression: "getSelection().selectAllChildren(document.getElementById('sel'))" });
    const collId = await ev("chrome.tabs.query({}).then(ts => collectLinks(ts.find(t => t.url.endsWith('/links')), { selection: true }))");
    const coll = collId ? await api('GET', '/api/collect/' + collId) : null;
    const curls = coll ? JSON.stringify(coll) : '';
    check('"Download all links in the selection": the two links and the written address, not the rest of the page', !!coll && /doc1\.pdf/.test(curls) && /doc2\.pdf/.test(curls) && /file\.zip/.test(curls) && !/video\.mp4/.test(curls), curls.slice(0, 300));
    // a magnet link clicked in the page goes to the app
    const nBefore = (await state()).proposals.length + (await state()).downloads.length;
    await page('Runtime.evaluate', { expression: "document.getElementById('mg').click()", userGesture: true });
    let mg; for (let i = 0; i < 12 && !mg; i++) { await sleep(400); const st2 = await state(); mg = [...st2.proposals, ...st2.downloads].find(x => /^magnet:/.test(x.url)); }
    check('a magnet link clicked on a page is added in the app', !!mg && (await state()).proposals.length + (await state()).downloads.length > nBefore, mg && mg.url.slice(0, 60));
    if (mg && mg.status !== undefined && (await state()).proposals.some(p => p.id === mg.id)) await api('POST', '/api/proposals/' + mg.id + '/reject', {});
    else if (mg) await api('DELETE', '/api/downloads/' + mg.id);
    // Alt held on a link: the browser downloads it itself (the content script tells the extension first)
    await ev('chrome.downloads.erase({})');
    await page('Runtime.evaluate', { expression: "document.getElementById('alt').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, altKey: true }))" });
    await sleep(300);
    await ev("chrome.downloads.download({ url: 'http://127.0.0.1:6821/file.zip?alt=1' })");
    await sleep(2500);
    const altKept = await ev("chrome.downloads.search({}).then(l => l.filter(d => /alt=1/.test(d.url)).length)");
    check('Alt+click: the browser keeps that download (not sent to the app)', altKept === 1 && !(await state()).proposals.some(p => /alt=1/.test(p.url)) && !(await state()).downloads.some(d => /alt=1/.test(d.url)), String(altKept));

    // (50) the app is closed: "Download with…" downloads in the browser instead
    adm.kill(); await sleep(1500);
    await ev(`chrome.downloads.erase({})`);
    const handed = await ev(`sendOrHandBack('http://127.0.0.1:6821/file.zip', 'http://127.0.0.1:6821/page')`);
    let kept = [];
    for (let i = 0; i < 10 && !kept.length; i++) { await sleep(500); kept = await ev(`chrome.downloads.search({}).then(l => l.filter(d => /file\\.zip/.test(d.url)).map(d => d.state))`); }
    check('with the app closed, the download is handed back to the browser (and not taken over again)', handed === true && kept.length === 1, JSON.stringify([handed, kept]));
    await ev(`chrome.storage.local.set({ fallback: false })`);
    const notHanded = await ev(`sendOrHandBack('http://127.0.0.1:6821/doc1.pdf', '')`);
    check('with "Download in the browser when the app isn\'t running" off, nothing happens', notHanded === false);
  } catch (e) {
    check('test run', false, e.message);
  } finally {
    br.kill(); adm.kill(); origin.close();
    require('child_process').spawnSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*' + [IO.Path]::GetFileName('" + tmp.replace(/\\/g, '/') + "') + '*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"], { stdio: 'ignore' });
    await sleep(500);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
    process.exit(results.every(Boolean) ? 0 : 1);
  }
})();
