'use strict';
// "Open magnet links and .torrent files with Advance Download Manager" (Windows, this user only: HKCU, no admin rights).
//
// It writes the classes Windows follows while nobody has chosen another program (magnet:, .torrent), and lists the app
// in Settings > Apps > Default apps (RegisteredApplications + Capabilities), with app-specific ProgIDs as that page
// wants. A choice the user made there (UserChoice, protected by Windows) stays first: no program can change it, so
// status() says which program Windows really uses, and openDefaultApps() opens the page where the user can switch.
const { spawnSync } = require('child_process');

const APP = 'Advance Download Manager';
const TORRENT_PROGID = 'AdvanceDownloadManager.Torrent';
const MAGNET_PROGID = 'AdvanceDownloadManager.Magnet';
const CAPS = 'Software\\AdvanceDownloadManager\\Capabilities';

/** Registry roots; tests point them at a throw-away key so a real user's settings are never touched. */
let roots = { classes: 'HKCU\\Software\\Classes', software: 'HKCU\\Software', choices: 'HKCU\\Software\\Microsoft\\Windows' };
function setRoots(r) { roots = { ...roots, ...r }; }

const reg = args => spawnSync('reg', args, { windowsHide: true, encoding: 'utf8' });
function set(key, name, value) {
  const a = ['add', key, ...(name === null ? ['/ve'] : ['/v', name]), '/t', 'REG_SZ', '/d', value, '/f'];
  if (reg(a).status !== 0) throw new Error('Could not write ' + key);
}
function get(key, name) {
  const r = reg(['query', key, ...(name === null ? ['/ve'] : ['/v', name])]);
  if (r.status !== 0) return null;
  const m = /REG_\w+\s+(.*)$/m.exec(r.stdout);
  return m ? m[1].trim() : '';
}
const del = key => reg(['delete', key, '/f']).status === 0;

/** The command Windows runs, `command` being the app's own start command (it gets /d and the link or file). */
const openCommand = command => `${command} /d "%1"`;

/** Make the app what opens magnet links and .torrent files for this user (on), or stop that (off). */
function register(command, icon) {
  if (process.platform !== 'win32') throw Object.assign(new Error('Windows only'), { status: 400 });
  const C = roots.classes, open = openCommand(command);
  // the generic classes, followed while no program is chosen in Default apps
  set(`${C}\\magnet`, null, 'URL:Magnet link');
  set(`${C}\\magnet`, 'URL Protocol', '');
  set(`${C}\\magnet\\DefaultIcon`, null, icon);
  set(`${C}\\magnet\\shell\\open\\command`, null, open);
  for (const [id, label] of [[TORRENT_PROGID, 'Torrent file'], [MAGNET_PROGID, 'URL:Magnet link']]) {
    set(`${C}\\${id}`, null, label);
    if (id === MAGNET_PROGID) set(`${C}\\${id}`, 'URL Protocol', '');
    set(`${C}\\${id}\\DefaultIcon`, null, icon);
    set(`${C}\\${id}\\shell\\open\\command`, null, open);
  }
  set(`${C}\\.torrent`, null, TORRENT_PROGID);
  set(`${C}\\.torrent\\OpenWithProgids`, TORRENT_PROGID, '');
  // Settings > Apps > Default apps lists the app for MAGNET and .torrent
  const caps = `${roots.software}\\${CAPS.replace(/^Software\\/, '')}`;
  set(caps, 'ApplicationName', APP);
  set(caps, 'ApplicationDescription', 'Downloads files, videos and torrents');
  set(`${caps}\\FileAssociations`, '.torrent', TORRENT_PROGID);
  set(`${caps}\\URLAssociations`, 'magnet', MAGNET_PROGID);
  set(`${roots.software}\\RegisteredApplications`, APP, CAPS);
  return status(command);
}

/** Take the app off again: only what points at it is removed (another program's settings stay). */
function unregister() {
  if (process.platform !== 'win32') return { on: false };
  const C = roots.classes;
  if (/AdvanceDownloadManager|advance-download-manager/i.test(get(`${C}\\magnet\\shell\\open\\command`, null) || '')) del(`${C}\\magnet`);
  if (get(`${C}\\.torrent`, null) === TORRENT_PROGID) del(`${C}\\.torrent`);
  del(`${C}\\${TORRENT_PROGID}`); del(`${C}\\${MAGNET_PROGID}`);
  del(`${roots.software}\\AdvanceDownloadManager`);
  reg(['delete', `${roots.software}\\RegisteredApplications`, '/v', APP, '/f']);
  return { on: false };
}

/**
 * Is the app what Windows opens them with? -> { on, magnet: { ours, by }, torrent: { ours, by } }. `by` is the program
 * the user chose in Default apps (its ProgID) when that is another one: then only the user can switch it.
 */
function status(command) {
  if (process.platform !== 'win32') return { supported: false, on: false };
  const C = roots.classes, W = roots.choices;
  const registered = (get(`${C}\\magnet\\shell\\open\\command`, null) || '') === openCommand(command) || get(`${C}\\.torrent`, null) === TORRENT_PROGID;
  const choice = (...keys) => { for (const k of keys) { const v = get(k, 'ProgId'); if (v) return v; } return null; };
  const mChoice = choice(`${W}\\Shell\\Associations\\UrlAssociations\\magnet\\UserChoiceLatest\\ProgId`, `${W}\\Shell\\Associations\\UrlAssociations\\magnet\\UserChoice`);
  const tChoice = choice(`${W}\\CurrentVersion\\Explorer\\FileExts\\.torrent\\UserChoiceLatest\\ProgId`, `${W}\\CurrentVersion\\Explorer\\FileExts\\.torrent\\UserChoice`);
  const mine = p => !p || p === MAGNET_PROGID || p === TORRENT_PROGID || (p === 'magnet' && registered);
  return {
    supported: true, on: registered,
    magnet: { ours: registered && mine(mChoice), by: mine(mChoice) ? null : mChoice },
    torrent: { ours: registered && mine(tChoice), by: mine(tChoice) ? null : tChoice },
  };
}

/** Windows' Default apps page for this app, where the user can make it the choice for MAGNET and .torrent. */
function openDefaultApps() {
  if (process.platform !== 'win32') return false;
  spawnSync('cmd', ['/c', 'start', '', `ms-settings:defaultapps?registeredAppUser=${encodeURIComponent(APP)}`], { windowsHide: true });
  return true;
}

module.exports = { register, unregister, status, openDefaultApps, setRoots, openCommand, TORRENT_PROGID, MAGNET_PROGID };
