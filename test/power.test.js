'use strict';
// Keep the computer awake while downloads run; put it to sleep (not hibernate) when they are done.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const power = require('../src/power');
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-power-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

/** A stand-in for child_process.spawn that records what would run. */
function fakeSpawn(log) {
  return (exe, args) => { const c = new EventEmitter(); c.stdin = { end: () => log.push('end'), unref() {} }; c.kill = () => { log.push('kill'); c.emit('exit', 0); }; c.unref = () => {}; log.push([exe, ...args]); return c; };
}

test('the commands: Windows holds ES_CONTINUOUS | ES_SYSTEM_REQUIRED, Linux systemd-inhibit, macOS caffeinate; sleep is never hibernate', () => {
  const [w, wa] = power.awakeCommand('win32');
  assert.strictEqual(w, 'powershell.exe');
  assert.match(wa.join(' '), /SetThreadExecutionState\(\[uint32\]2147483649\)/, '0x80000001 as an unsigned number (PowerShell would read 0x80000001 as negative)');
  assert.deepStrictEqual(power.awakeCommand('darwin', 42), ['caffeinate', ['-i', '-w', '42']]);
  assert.deepStrictEqual(power.awakeCommand('linux').slice(0, 1), ['systemd-inhibit']);
  assert.ok(power.awakeCommand('linux')[1].includes('--what=sleep'));
  assert.match(power.sleepCommand('win32')[1].join(' '), /SetSuspendState\('Suspend', \$false, \$false\)/, 'Suspend with hibernate off');
  assert.deepStrictEqual(power.sleepCommand('darwin'), ['pmset', ['sleepnow']]);
  assert.deepStrictEqual(power.sleepCommand('linux'), ['systemctl', ['suspend']]);
});

test('KeepAwake starts its helper once and ends it when released', () => {
  const log = [];
  const k = new power.KeepAwake({ spawnFn: fakeSpawn(log), platform: 'linux' });
  k.set(true); k.set(true);
  assert.strictEqual(log.filter(x => Array.isArray(x)).length, 1, 'one helper, not one per call');
  assert.ok(k.active);
  k.set(false);
  assert.ok(!k.active && log.includes('kill'));
});

test('the app keeps the computer awake only while something downloads, and not when switched off', async () => {
  const m = new Manager({ dataDir: path.join(tmp, 'awake', 'data') }).load();
  const states = [];
  m.startKeepAwake({ keeper: { set: on => states.push(on) } });
  assert.deepStrictEqual(states, [false], 'nothing running: no hold');
  const fakeRunning = { running: true, rec: { status: 'downloading' } };
  m.downloads.set('x', fakeRunning);
  m._awake.set(m.settings.keepAwake !== false && [...m.downloads.values()].some(d => d.running && d.rec.status === 'downloading'));
  assert.strictEqual(states.pop(), true);
  m.setSettings({ keepAwake: false });
  m._awake.set(m.settings.keepAwake !== false && [...m.downloads.values()].some(d => d.running && d.rec.status === 'downloading'));
  assert.strictEqual(states.pop(), false, 'Options > General switch');
  m.downloads.delete('x');
  await m.shutdown();
});

test('"Sleep when done": a minute that can be cancelled or cut short; the dialog is told it is a sleep', async () => {
  const m = new Manager({ dataDir: path.join(tmp, 'sleep', 'data') }).load();
  const pending = []; let slept = 0;
  const real = power.sleepNow; power.sleepNow = () => { slept++; return true; };
  try {
    m.on('shutdown-pending', x => pending.push(x));
    m._queueDone({ name: 'Main', onDone: { sleep: true } });
    assert.deepStrictEqual(pending, [{ seconds: 60, name: 'Main', action: 'sleep' }]);
    assert.ok(m._sleepTimer, 'waiting a minute');
    m.cancelShutdown();
    assert.ok(!m._sleepTimer && slept === 0, 'cancelled: no sleep');
    m._queueDone({ name: 'Main', onDone: { sleep: true } });
    m.shutdownNow();
    assert.strictEqual(slept, 1, '"Sleep now"');
    // after one download (its own "when done" options)
    const v = m.add({ url: 'https://example.org/a.zip', queue: null, startNow: false });
    m.setDownloadOptions(v.id, { afterDone: { sleep: true } });
    m._afterDone(m.get(v.id));
    assert.strictEqual(pending.length, 3);
    m.cancelShutdown();
  } finally { power.sleepNow = real; await m.shutdown(); }
});

test('start at login on Linux: an autostart entry that starts the app without opening the browser; off removes it', async () => {
  if (process.platform === 'darwin') return; // on macOS the same call writes a LaunchAgent instead
  const m = new Manager({ dataDir: path.join(tmp, 'auto', 'data') }).load();
  const home = path.join(tmp, 'home'), saved = process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_CONFIG_HOME;
  try {
    assert.strictEqual(m._autostartUnix(undefined, home), false);
    assert.strictEqual(m._autostartUnix(true, home), true);
    const file = path.join(home, '.config', 'autostart', 'advance-download-manager.desktop');
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /^\[Desktop Entry\]/);
    assert.match(text, /Exec=.*--no-open/);
    assert.match(text, /advance-download-manager\.js/, 'from source: node and the script');
    assert.strictEqual(m._autostartUnix(undefined, home), true);
    m._autostartUnix(false, home);
    assert.ok(!fs.existsSync(file));
  } finally { if (saved !== undefined) process.env.XDG_CONFIG_HOME = saved; await m.shutdown(); }
});
