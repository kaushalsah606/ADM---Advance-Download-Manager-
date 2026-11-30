const $ = s => document.querySelector(s);
const D = { port: 6800, token: '', minSizeKB: 0, types: 'zip rar 7z exe msi iso pdf mp3 mp4 mkv avi mov apk dmg gz tar m4a flac wav webm'.split(' ') };
const TXT = {
  connected: ['Connected', 'ok', 'Connected to Advance Download Manager'],
  waiting: ['Press Allow in the app', 'warn', 'Waiting for you to press Allow in the app window...'],
  denied: ['Refused in the app', 'bad', 'Refused in the app - press Connect now to ask again later'],
  offline: ['App not running', 'bad', 'Advance Download Manager is not running'],
};
function show(st) { const [t, cls, title] = TXT[st] || TXT.offline; $('#state').textContent = t; $('#state').className = 'pill ' + cls; $('#state').title = title; }
const hostList = s => [...new Set(String(s).split(/[\s,;]+/).map(x => x.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '')).filter(Boolean))];
chrome.storage.local.get({ ...D, pairState: 'offline', videoButton: true, hiddenSites: [], fallback: true, passProxy: false, magnetLinks: true }).then(c => {
  $('#magnets').checked = c.magnetLinks !== false;
  $('#fallback').checked = c.fallback !== false; $('#passProxy').checked = !!c.passProxy;
  if (!chrome.downloads) { $('#fallback').disabled = true; $('#fallback').closest('.row').querySelector('span').textContent = 'This browser does not let extensions download files'; }
  if (!chrome.permissions || !(chrome.proxy || chrome.permissions.request)) $('#passProxy').disabled = true;
  $('#vbtn').checked = c.videoButton !== false; $('#hidden').value = c.hiddenSites.join('\n');
  $('#port').value = c.port; $('#token').value = c.token; $('#types').value = c.types.join(' '); $('#min').value = c.minSizeKB;
  show(c.token ? 'connected' : c.pairState);
});
$('#pair').onclick = () => { $('#state').textContent = '…'; chrome.runtime.sendMessage({ type: 'pair' }, st => show(st)); };
// the proxy permission is asked for when the switch is turned on (a click is needed for the prompt)
$('#passProxy').onchange = async e => {
  if (!e.target.checked) return;
  try { if (!(await chrome.permissions.request({ permissions: ['proxy'] }))) e.target.checked = false; } catch { e.target.checked = false; }
};
$('#test').onclick = () => {
  const box = $('#tests'); box.hidden = false; box.textContent = 'Testing… (a test download opens in a background tab for a few seconds)';
  $('#test').disabled = true;
  chrome.runtime.sendMessage({ type: 'selftest' }, r => {
    $('#test').disabled = false;
    box.textContent = '';
    if (!r) { box.textContent = 'The test could not run.'; return; }
    const head = document.createElement('p'); head.textContent = r.browser + ', extension ' + r.version + ':'; box.append(head);
    for (const c of r.checks) {
      const row = document.createElement('div'); row.className = c.ok === true ? 'ok' : c.ok === false ? 'bad' : 'na';
      const mark = document.createElement('i'); mark.textContent = c.ok === true ? '✓' : c.ok === false ? '✗' : '–';
      const t = document.createElement('div'); t.textContent = c.name; const d = document.createElement('span'); d.textContent = c.detail || ''; t.append(d);
      row.append(mark, t); box.append(row);
    }
    chrome.storage.local.get({ token: '', pairState: 'offline' }).then(c => show(c.token ? 'connected' : c.pairState));
  });
};
// the never-take-over list lives in the app
let sitesLoaded = false;
const loadSites = () => chrome.runtime.sendMessage({ type: 'sites' }, r => {
  void chrome.runtime.lastError;
  if (r && r.ok) { $('#nosites').value = r.sites.join('\n'); $('#nosites').disabled = false; sitesLoaded = true; }
  else { $('#nosites').disabled = true; $('#nosites').placeholder = 'Start Advance Download Manager to edit this list'; }
});
loadSites();
// keyboard shortcuts as the browser has them now
if (chrome.commands && chrome.commands.getAll) chrome.commands.getAll().then(list => {
  const names = { 'download-video': 'Download the video on this page', 'download-all-links': 'Download all links on this page', 'open-app': 'Open Advance Download Manager', _execute_action: 'Open this popup' };
  $('#keys').innerHTML = '';
  for (const c of list) { const d = document.createElement('div'); d.textContent = (names[c.name] || c.description || c.name) + ': ' + (c.shortcut || 'not set'); $('#keys').append(d); }
}).catch(() => { $('#keys').textContent = ''; });
$('#keysLink').onclick = e => {
  e.preventDefault();
  const ff = typeof browser !== 'undefined' && browser.runtime && browser.runtime.getBrowserInfo;
  chrome.tabs.create({ url: ff ? 'about:addons' : /Edg\//.test(navigator.userAgent) ? 'edge://extensions/shortcuts' : 'chrome://extensions/shortcuts' }).catch(() => {});
};
if (location.hash === '#test') setTimeout(() => $('#test').click(), 300);
$('#save').onclick = async () => {
  const port = +$('#port').value || 6800, token = $('#token').value.trim();
  if (sitesLoaded) await new Promise(r => chrome.runtime.sendMessage({ type: 'sites', set: $('#nosites').value.split(/[\s,;]+/).map(x => x.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '')).filter(Boolean) }, r));
  await chrome.storage.local.set({
    magnetLinks: $('#magnets').checked, fallback: $('#fallback').checked, passProxy: $('#passProxy').checked,
    videoButton: $('#vbtn').checked, hiddenSites: hostList($('#hidden').value), port, token, minSizeKB: +$('#min').value || 0,
    types: $('#types').value.split(/[\s,]+/).filter(Boolean).map(x => x.replace(/^\./, '').toLowerCase()),
  });
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'X-Token': token } });
    $('#msg').textContent = r.ok ? 'Saved - connected to Advance Download Manager.' : 'Saved, but the token was rejected.';
  } catch { $('#msg').textContent = 'Saved, but Advance Download Manager is not reachable.'; }
};
