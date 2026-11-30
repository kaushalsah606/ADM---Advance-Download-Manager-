const $ = s => document.querySelector(s);
const send = msg => new Promise(r => chrome.runtime.sendMessage(msg, x => { void chrome.runtime.lastError; r(x); }));
const fmt = n => !n ? '' : n > 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB';
const time = s => s == null ? '' : s >= 3600 ? Math.floor(s / 3600) + ' h ' + Math.floor(s % 3600 / 60) + ' min' : s >= 60 ? Math.floor(s / 60) + ' min ' + (s % 60) + ' s' : s + ' s';
const HAS_DOWNLOADS = !!chrome.downloads;
try { $('#ver').textContent = 'Version ' + chrome.runtime.getManifest().version; } catch { /* no manifest */ }

const STATUS = {
  connected: ['Connected', 'ok'],
  waiting: ['Press Allow in the app', 'warn'],
  denied: ['Refused in the app', 'bad'],
  offline: ['App not running', 'bad'],
};
function showStatus(state) {
  const [t, cls] = STATUS[state] || STATUS.offline;
  $('#st').textContent = t; $('#st').className = 'pill ' + cls;
  $('#st').title = { connected: 'Connected to Advance Download Manager', waiting: 'Waiting for you to press Allow in the Advance Download Manager window', denied: 'The connection was refused in the app (open Options to try again)', offline: 'Start Advance Download Manager, then reopen this popup' }[state] || '';
}
chrome.storage.local.get({ pairState: 'offline', token: '' }).then(c => showStatus(c.token ? 'connected' : c.pairState));
send({ type: 'pair' }).then(st => { if (st) showStatus(st); });

chrome.storage.local.get({ enabled: true, videoButton: true, hiddenSites: [] }).then(c => { $('#on').checked = c.enabled; $('#vb').checked = c.videoButton !== false; });
$('#on').onchange = e => chrome.storage.local.set({ enabled: e.target.checked });
$('#vb').onchange = e => { chrome.storage.local.set({ videoButton: e.target.checked }); $('#site').disabled = !e.target.checked; };
$('#opts').onclick = e => { e.preventDefault(); chrome.runtime.openOptionsPage(); };
$('#test').onclick = e => { e.preventDefault(); chrome.tabs.create({ url: chrome.runtime.getURL('options.html#test') }); window.close(); };
$('#openApp').onclick = async e => { e.preventDefault(); const r = await send({ type: 'openApp' }); if (r && r.ok) window.close(); else showStatus('offline'); };
if (!HAS_DOWNLOADS) { $('#onRow').hidden = true; } // Safari: no downloads API

// ---- a link typed or pasted ----
const addMsg = (t, cls = '') => { $('#addMsg').textContent = t; $('#addMsg').className = cls; };
async function addLink() {
  const url = $('#url').value.trim();
  if (!url) return $('#url').focus();
  $('#addBtn').disabled = true; addMsg('Sending…');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const r = await send({ type: 'add', url, referrer: tab && /^https?:/.test(tab.url || '') ? tab.url : '' });
  $('#addBtn').disabled = false;
  if (r && r.ok) { addMsg('Sent to Advance Download Manager', 'ok'); $('#url').value = ''; refresh(); } else addMsg((r && r.message) || 'Could not send it', 'bad');
}
$('#addBtn').onclick = addLink;
$('#url').onkeydown = e => { if (e.key === 'Enter') addLink(); };

// ---- the app's downloads, live while the popup is open ----
const ICON = {
  pause: '<svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M7 4l12 8-12 8z"/></svg>',
  open: '<svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
};
let host = '';
function row(d) {
  const el = document.createElement('div'); el.className = 'it ' + d.status;
  const f = document.createElement('div'); f.className = 'f';
  const name = document.createElement('b'); name.textContent = d.fileName || '(unnamed)'; name.title = d.fileName || '';
  const bar = document.createElement('div'); bar.className = 'bar'; const fill = document.createElement('i');
  fill.style.width = (d.status === 'complete' ? 100 : d.size ? Math.min(100, Math.floor(d.done / d.size * 100)) : 0) + '%'; bar.append(fill);
  const meta = document.createElement('span');
  meta.textContent = d.status === 'downloading' ? [d.size ? Math.floor(d.done / d.size * 100) + ' %' : fmt(d.done), d.speed ? fmt(d.speed) + '/s' : '', d.eta != null ? time(d.eta) + ' left' : ''].filter(Boolean).join(' · ')
    : d.status === 'complete' ? 'Complete' + (d.size ? ' · ' + fmt(d.size) : '') : d.status === 'error' ? 'Failed: ' + (d.error || 'error') : (d.status === 'paused' ? 'Paused' : d.status === 'queued' ? 'Queued' : d.status) + (d.size ? ' · ' + fmt(d.done) + ' of ' + fmt(d.size) : '');
  f.append(name, bar, meta);
  const b = document.createElement('button'); b.className = 'ib';
  if (d.status === 'downloading') { b.innerHTML = ICON.pause; b.title = 'Pause'; b.dataset.action = 'stop'; }
  else if (d.status === 'complete') { b.innerHTML = ICON.open; b.title = 'Open the file'; b.dataset.action = 'open'; }
  else { b.innerHTML = ICON.play; b.title = 'Resume'; b.dataset.action = 'start'; }
  b.onclick = async () => { b.disabled = true; await send({ type: 'control', id: d.id, action: b.dataset.action }); refresh(); };
  el.append(f, b);
  return el;
}
async function refresh() {
  const r = await send({ type: 'summary', host });
  const box = $('#dls');
  if (!r || !r.ok) { box.innerHTML = '<div class="empty">Start Advance Download Manager to see its downloads here.</div>'; $('#dlN').textContent = ''; $('#siteTakeRow').hidden = true; return; }
  showStatus('connected');
  $('#dlN').textContent = r.active ? r.active + ' running' + (r.speed ? ' · ' + fmt(r.speed) + '/s' : '') : r.total ? r.total + ' in the list' : '';
  box.textContent = '';
  if (!r.downloads.length) box.innerHTML = '<div class="empty">No downloads yet.</div>';
  for (const d of r.downloads.slice(0, 5)) box.append(row(d));
  if (host && HAS_DOWNLOADS) { $('#siteTakeRow').hidden = false; $('#siteTakeT').textContent = 'Take over on ' + host; $('#siteTake').checked = !r.siteExcluded; }
}
$('#siteTake').onchange = async e => { await send({ type: 'site', host, takeover: e.target.checked }); refresh(); };

chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
  try { const u = new URL(tab.url); if (/^https?:$/.test(u.protocol)) host = u.hostname.replace(/^www\./, ''); } catch { /* not a web page */ }
  refresh(); setInterval(refresh, 1000);
  // per-site switch: the button can be hidden on one website only
  if (host) {
    $('#siteT').textContent = 'Show on ' + host;
    chrome.storage.local.get({ hiddenSites: [], videoButton: true }).then(c => { $('#site').checked = !c.hiddenSites.includes(host); $('#site').disabled = c.videoButton === false; });
    $('#site').onchange = async e => {
      const { hiddenSites } = await chrome.storage.local.get({ hiddenSites: [] });
      const set = new Set(hiddenSites);
      if (e.target.checked) set.delete(host); else set.add(host);
      chrome.storage.local.set({ hiddenSites: [...set].sort() });
    };
  } else $('#siteRow').style.display = 'none';

  $('#vid').onclick = () => chrome.runtime.sendMessage({ type: 'videoPage', tab: { id: tab.id, url: tab.url, title: tab.title } }, () => window.close());
  $('#all').onclick = () => chrome.runtime.sendMessage({ type: 'collect', tab: { id: tab.id, url: tab.url, title: tab.title } }, () => window.close());
  $('#allImg').onclick = () => chrome.runtime.sendMessage({ type: 'collect-images', tab: { id: tab.id, url: tab.url, title: tab.title } }, () => window.close());
  chrome.runtime.sendMessage({ type: 'media', tabId: tab.id }, items => {
    if (!items || !items.length) return;
    const list = $('#list'); list.textContent = '';
    $('#count').textContent = items.length + (items.length === 1 ? ' file' : ' files');
    for (const it of items) {
      const el = document.createElement('div'); el.className = 'it';
      const f = document.createElement('div'); f.className = 'f'; f.title = it.url;
      const name = document.createElement('b'); name.textContent = decodeURIComponent((it.url.split('/').pop() || '').split('?')[0] || it.url).slice(0, 120) || it.url;
      const meta = document.createElement('span'); meta.textContent = [it.type, fmt(it.size)].filter(Boolean).join(' · ');
      f.append(name, meta);
      const b = document.createElement('button'); b.className = 'btn small'; b.textContent = 'Download';
      b.onclick = () => chrome.runtime.sendMessage({ type: 'send', url: it.url, referrer: tab.url }, ok => { b.textContent = ok ? 'Sent' : 'Failed'; b.disabled = !!ok; });
      el.append(f, b); list.append(el);
    }
  });
});
