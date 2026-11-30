'use strict';
// Registers the native-messaging host for Chrome, Edge, Brave, Vivaldi, Chromium and Firefox and the browsers built on it
// (LibreWolf, Waterfox, Floorp, Zen). Windows: under HKCU (no admin rights needed), pointing at
// <dataDir>/native-messaging/{host.cmd, chrome.json, firefox.json}. Linux and macOS: <name>.json in each installed
// browser's NativeMessagingHosts folder, starting <dataDir>/native-messaging/host.sh.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOST_NAME = 'com.advance_download_manager.host';
// the extension IDs the browsers may let talk to us: Chrome's ID comes from the "key" in extension/manifest.json (see scripts/), Firefox's from its gecko id
const CHROME_IDS = ['ojgigjdjpijiikdppkdbceejhddhkolp'];
const FIREFOX_IDS = ['advance-download-manager@localhost'];

const REG_KEYS = {
  chrome: 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + HOST_NAME,
  edge: 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\' + HOST_NAME,
  brave: 'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\' + HOST_NAME,
  firefox: 'HKCU\\Software\\Mozilla\\NativeMessagingHosts\\' + HOST_NAME, // also read by LibreWolf, Floorp, Zen and Waterfox
  vivaldi: 'HKCU\\Software\\Vivaldi\\NativeMessagingHosts\\' + HOST_NAME,
  // Firefox-based browsers that may read their own key (builds that changed the vendor name)
  librewolf: 'HKCU\\Software\\LibreWolf\\NativeMessagingHosts\\' + HOST_NAME,
  waterfox: 'HKCU\\Software\\Waterfox\\NativeMessagingHosts\\' + HOST_NAME,
  floorp: 'HKCU\\Software\\Floorp\\NativeMessagingHosts\\' + HOST_NAME,
  zen: 'HKCU\\Software\\Zen\\NativeMessagingHosts\\' + HOST_NAME,
};
const GECKO = new Set(['firefox', 'librewolf', 'waterfox', 'floorp', 'zen']);

/** Linux / macOS: [browser, folder that shows it is installed, its NativeMessagingHosts folder] */
function unixDirs(home = os.homedir(), platform = process.platform) {
  const L = (n, base, sub = 'NativeMessagingHosts') => [n, path.join(home, base), path.join(home, base, sub)];
  if (platform === 'darwin') {
    const as = p => path.join('Library', 'Application Support', p);
    return [L('chrome', as('Google/Chrome')), L('chromium', as('Chromium')), L('edge', as('Microsoft Edge')), L('brave', as('BraveSoftware/Brave-Browser')), L('vivaldi', as('Vivaldi')),
      L('firefox', as('Mozilla'), 'NativeMessagingHosts'), L('librewolf', as('LibreWolf')), L('waterfox', as('Waterfox')), L('floorp', as('Floorp')), L('zen', as('zen'))];
  }
  return [L('chrome', '.config/google-chrome'), L('chromium', '.config/chromium'), L('edge', '.config/microsoft-edge'), L('brave', '.config/BraveSoftware/Brave-Browser'), L('vivaldi', '.config/vivaldi'),
    L('firefox', '.mozilla', 'native-messaging-hosts'), L('librewolf', '.librewolf', 'native-messaging-hosts'), L('waterfox', '.waterfox', 'native-messaging-hosts'), L('floorp', '.floorp', 'native-messaging-hosts'), L('zen', '.zen', 'native-messaging-hosts')];
}

const originsFor = ids => ids.map(id => `chrome-extension://${id}/`);

/** The command the browser should run: the app itself with --native-host (packaged exe, or node + the launcher script). */
function hostCommand(dataDir) {
  const { isPackaged } = require('./paths');
  const script = path.join(__dirname, '..', 'bin', 'advance-download-manager.js');
  const exe = process.env.ADM_ENGINE_EXE || process.execPath;
  const base = isPackaged ? `"${exe}"` : `"${exe}" "${script}"`;
  return `${base} --native-host --data "${dataDir}"`;
}

function manifests({ hostPath, extraChromeIds = [] }) {
  const common = { name: HOST_NAME, description: 'Advance Download Manager browser integration', path: hostPath, type: 'stdio' };
  return {
    chrome: { ...common, allowed_origins: originsFor([...CHROME_IDS, ...extraChromeIds]) },
    firefox: { ...common, allowed_extensions: [...FIREFOX_IDS] },
  };
}

function writeIfChanged(file, text) {
  try { if (fs.readFileSync(file, 'utf8') === text) return false; } catch { /* new */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return true;
}

function regGet(key) {
  const r = spawnSync('reg', ['query', key, '/ve'], { windowsHide: true, encoding: 'utf8' });
  if (r.status !== 0) return null;
  const m = /REG_SZ\s+(.+)\s*$/m.exec(r.stdout || '');
  return m ? m[1].trim() : null;
}
const regSet = (key, value) => spawnSync('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', value, '/f'], { windowsHide: true }).status === 0;
const regDel = key => spawnSync('reg', ['delete', key, '/f'], { windowsHide: true }).status === 0;

/** Idempotent: safe to call at every start. Returns { ok, changed, files }. */
function install(dataDir, { extraChromeIds = [], registry = process.platform === 'win32', home = os.homedir(), platform = process.platform } = {}) {
  const dir = path.join(dataDir, 'native-messaging');
  if (platform !== 'win32') return installUnix(dataDir, dir, { extraChromeIds, home, platform });
  const cmdFile = path.join(dir, 'host.cmd');
  const chromeFile = path.join(dir, 'chrome.json');
  const firefoxFile = path.join(dir, 'firefox.json');
  const m = manifests({ hostPath: cmdFile, extraChromeIds });
  let changed = false;
  changed = writeIfChanged(cmdFile, `@echo off\r\n${hostCommand(dataDir)} %*\r\n`) || changed;
  changed = writeIfChanged(chromeFile, JSON.stringify(m.chrome, null, 2) + '\n') || changed;
  changed = writeIfChanged(firefoxFile, JSON.stringify(m.firefox, null, 2) + '\n') || changed;
  if (registry) {
    for (const [name, key] of Object.entries(REG_KEYS)) {
      const file = GECKO.has(name) ? firefoxFile : chromeFile;
      if (regGet(key) !== file) { regSet(key, file); changed = true; }
    }
  }
  return { ok: true, changed, files: { cmdFile, chromeFile, firefoxFile } };
}

/** Linux / macOS: a launcher script and one manifest in each installed browser's folder (none is created for a browser that isn't there). */
function installUnix(dataDir, dir, { extraChromeIds, home, platform }) {
  const shFile = path.join(dir, 'host.sh');
  const m = manifests({ hostPath: shFile, extraChromeIds });
  let changed = writeIfChanged(shFile, '#!/bin/sh\nexec ' + hostCommand(dataDir) + ' "$@"\n');
  try { fs.chmodSync(shFile, 0o755); } catch { /* best effort */ }
  const written = [];
  for (const [name, installed, hosts] of unixDirs(home, platform)) {
    if (!fs.existsSync(installed)) continue;
    const file = path.join(hosts, HOST_NAME + '.json');
    changed = writeIfChanged(file, JSON.stringify(GECKO.has(name) ? m.firefox : m.chrome, null, 2) + '\n') || changed;
    written.push({ browser: name, file });
  }
  return { ok: true, changed, files: { shFile }, browsers: written };
}

function uninstall(dataDir, { registry = process.platform === 'win32', home = os.homedir(), platform = process.platform } = {}) {
  if (platform !== 'win32') for (const [, , hosts] of unixDirs(home, platform)) { try { fs.rmSync(path.join(hosts, HOST_NAME + '.json'), { force: true }); } catch { /* ignore */ } }
  if (registry) for (const key of Object.values(REG_KEYS)) if (regGet(key) !== null) regDel(key);
  try { fs.rmSync(path.join(dataDir, 'native-messaging'), { recursive: true, force: true }); } catch { /* ignore */ }
  return { ok: true };
}

function status(dataDir) {
  const file = name => (GECKO.has(name) ? 'firefox.json' : 'chrome.json');
  const out = {};
  if (process.platform !== 'win32') {
    for (const [name, installed, hosts] of unixDirs()) if (fs.existsSync(installed)) out[name] = fs.existsSync(path.join(hosts, HOST_NAME + '.json'));
    return { supported: true, registered: out };
  }
  for (const [name, key] of Object.entries(REG_KEYS)) {
    const v = regGet(key);
    out[name] = !!v && v === path.join(dataDir, 'native-messaging', file(name)) && fs.existsSync(v);
  }
  return { supported: true, registered: out };
}

module.exports = { HOST_NAME, CHROME_IDS, FIREFOX_IDS, REG_KEYS, GECKO, unixDirs, manifests, hostCommand, install, uninstall, status };
