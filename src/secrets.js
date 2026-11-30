'use strict';
// Passwords and keys from the settings, kept in the system's password store instead of the settings file:
//   Windows: Credential Manager (generic credentials "Advance Download Manager/<id>/<n>", read with CredRead)
//   macOS:   the login Keychain (security, generic password; written through `security -i` so it never shows in argv)
//   Linux:   the Secret Service (GNOME Keyring / KWallet) through secret-tool
// The settings file keeps only an id that points at them. Where no store works, they stay in the file as before.
const { execFileSync, execFile, spawn } = require('child_process');

const SERVICE = 'Advance Download Manager';

// ---------------------------------------------------------------- which fields are secrets
const FIELDS = ['proxy.http.pass', 'proxy.https.pass', 'proxy.ftp.pass', 'proxy.socks.pass', 'debrid.apiKey', 'debrid.password', 'dialup.pass', 'apiKey'];
const LISTS = [
  ['siteLogins', x => 'login\n' + (x.pattern || '') + '\n' + (x.user || ''), 'pass'],
  ['siteRules', x => 'rule\n' + (x.pattern || ''), 'proxyPass'],
];
const getPath = (o, p) => p.split('.').reduce((a, k) => (a && typeof a === 'object' ? a[k] : undefined), o);
function setPath(o, p, v) { const ks = p.split('.'); let a = o; for (const k of ks.slice(0, -1)) { if (!a[k] || typeof a[k] !== 'object') return; a = a[k]; } a[ks[ks.length - 1]] = v; }

/** settings -> { clean (a copy with the secrets blanked), secrets: { key: value } } */
function split(settings) {
  const clean = JSON.parse(JSON.stringify(settings)), secrets = {};
  for (const p of FIELDS) { const v = getPath(clean, p); if (typeof v === 'string' && v) { secrets[p] = v; setPath(clean, p, ''); } }
  for (const [list, keyOf, field] of LISTS) for (const x of Array.isArray(clean[list]) ? clean[list] : []) {
    if (x && typeof x[field] === 'string' && x[field]) { secrets[list + '\n' + keyOf(x)] = x[field]; x[field] = ''; }
  }
  return { clean, secrets };
}
/** Puts the stored secrets back into settings (only where the settings have none: a value in the file is newer). */
function join(settings, secrets) {
  if (!secrets) return settings;
  for (const p of FIELDS) if (secrets[p] && !getPath(settings, p)) setPath(settings, p, secrets[p]);
  for (const [list, keyOf, field] of LISTS) for (const x of Array.isArray(settings[list]) ? settings[list] : []) {
    const v = x && secrets[list + '\n' + keyOf(x)];
    if (v && !x[field]) x[field] = v;
  }
  return settings;
}
const hasSecrets = settings => Object.keys(split(settings).secrets).length > 0;

// ---------------------------------------------------------------- backends
// Windows: one credential holds up to 2560 bytes, so the JSON is split over several (…/0, …/1, …); a count is in …/0's comment.
const WIN_CHUNK = 1200; // characters of base64 per credential (UTF-16 in the blob: 2400 bytes)
const WIN_TYPE = `
using System; using System.Runtime.InteropServices; using System.Text;
public static class AdmCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment; public long LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredReadW(string t, int type, int f, out IntPtr c);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredWriteW(ref CREDENTIAL c, int f);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredDeleteW(string t, int type, int f);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);
  public static string Read(string t) {
    IntPtr p; if (!CredReadW(t, 1, 0, out p)) { int e = Marshal.GetLastWin32Error(); if (e == 1168) return null; throw new Exception("CredRead " + e); }
    try { var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL)); return c.CredentialBlobSize == 0 ? "" : Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2); } finally { CredFree(p); }
  }
  public static void Write(string t, string user, string v) {
    var b = Encoding.Unicode.GetBytes(v); var h = Marshal.AllocHGlobal(Math.Max(1, b.Length)); Marshal.Copy(b, 0, h, b.Length);
    try { var c = new CREDENTIAL { Type = 1, TargetName = t, UserName = user, CredentialBlobSize = b.Length, CredentialBlob = h, Persist = 2 };
      if (!CredWriteW(ref c, 0)) throw new Exception("CredWrite " + Marshal.GetLastWin32Error()); } finally { Marshal.FreeHGlobal(h); }
  }
  public static void Delete(string t) { if (!CredDeleteW(t, 1, 0)) { int e = Marshal.GetLastWin32Error(); if (e != 1168) throw new Exception("CredDelete " + e); } }
}`;
const psPrelude = `$ErrorActionPreference='Stop'; Add-Type -TypeDefinition @'\n${WIN_TYPE}\n'@; $t='${SERVICE.replace(/'/g, "''")}/' + $env:ADM_SECRET_ID;`;
const PS_READ = psPrelude + ` $n=0; $parts=@(); while ($true) { $v=[AdmCred]::Read($t + '/' + $n); if ($v -eq $null) { break }; $parts += $v; $n++ }; if ($n -eq 0) { 'NONE' } else { 'OK:' + ($parts -join '') }`;
const PS_WRITE = psPrelude + ` $d=[Console]::In.ReadToEnd().Trim(); $size=${WIN_CHUNK}; $n=0; for ($i=0; $i -lt $d.Length; $i+=$size) { [AdmCred]::Write($t + '/' + $n, 'secrets', $d.Substring($i, [Math]::Min($size, $d.Length-$i))); $n++ }; while ($true) { if ([AdmCred]::Read($t + '/' + $n) -eq $null) { break }; [AdmCred]::Delete($t + '/' + $n); $n++ }; 'OK'`;
const PS_DELETE = psPrelude + ` $n=0; while ([AdmCred]::Read($t + '/' + $n) -ne $null) { [AdmCred]::Delete($t + '/' + $n); $n++ }; 'OK'`;
const ps = () => (process.env.SystemRoot ? process.env.SystemRoot + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' : 'powershell.exe');
const psArgs = script => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script];

function runAsync(cmd, args, { env, input, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { env: { ...process.env, ...env }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t = setTimeout(() => c.kill(), timeout);
    c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { err += d; });
    c.on('error', e => { clearTimeout(t); reject(e); });
    c.on('close', code => { clearTimeout(t); code === 0 ? resolve(out) : reject(new Error((err || out).trim().split(/\r?\n/).slice(-1)[0] || 'exit ' + code)); });
    c.stdin.on('error', () => {});
    c.stdin.end(input || '');
  });
}
const b64 = s => Buffer.from(s, 'utf8').toString('base64'), unb64 = s => Buffer.from(s, 'base64').toString('utf8');

const backends = {
  wincred: {
    label: 'Windows Credential Manager',
    readSync(id) {
      const out = execFileSync(ps(), psArgs(PS_READ), { env: { ...process.env, ADM_SECRET_ID: id }, windowsHide: true, timeout: 30000, encoding: 'utf8' }).trim();
      return out === 'NONE' ? null : out.startsWith('OK:') ? unb64(out.slice(3)) : (() => { throw new Error('Unexpected answer from the password store'); })();
    },
    write: (id, data) => runAsync(ps(), psArgs(PS_WRITE), { env: { ADM_SECRET_ID: id }, input: b64(data) }),
    remove: id => runAsync(ps(), psArgs(PS_DELETE), { env: { ADM_SECRET_ID: id } }),
  },
  keychain: {
    label: 'macOS Keychain',
    readSync(id) {
      try { return unb64(execFileSync('security', ['find-generic-password', '-s', SERVICE, '-a', id, '-w'], { timeout: 30000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()); } catch (e) { if (e.status === 44) return null; throw e; }
    },
    // `security -i` reads its commands from stdin: the secret never appears in the process list
    write: (id, data) => runAsync('security', ['-i'], { input: `add-generic-password -U -s "${SERVICE}" -a "${id}" -l "${SERVICE}" -w "${b64(data)}"\n` }),
    remove: id => runAsync('security', ['delete-generic-password', '-s', SERVICE, '-a', id]).catch(() => {}),
  },
  secretservice: {
    label: 'the system keyring (Secret Service)',
    readSync(id) {
      try { const out = execFileSync('secret-tool', ['lookup', 'service', SERVICE, 'account', id], { timeout: 30000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); return out ? unb64(out) : null; } catch (e) { if (e.status === 1 && !String(e.stderr || '').trim()) return null; throw e; }
    },
    write: (id, data) => runAsync('secret-tool', ['store', '--label=' + SERVICE, 'service', SERVICE, 'account', id], { input: b64(data) }),
    remove: id => runAsync('secret-tool', ['clear', 'service', SERVICE, 'account', id]).catch(() => {}),
  },
};
/** A store kept in memory (tests): behaves like a system store. */
function memoryBackend() {
  const m = new Map();
  return { label: 'memory', readSync: id => (m.has(id) ? m.get(id) : null), write: async (id, d) => { m.set(id, d); }, remove: async id => { m.delete(id); }, map: m };
}
function systemBackend() {
  if (process.platform === 'win32') return backends.wincred;
  if (process.platform === 'darwin') return backends.keychain;
  return backends.secretservice;
}

/**
 * The secrets of one settings file. mode: 'system' | 'file'. backend: for tests.
 * load(id) -> secrets object or null (throws when the store can't be read); save(id, secrets) queues a write.
 */
class SecretStore {
  constructor({ backend = null } = {}) {
    this.backend = backend || systemBackend();
    this.last = null; // what the store holds (JSON), to write only on a change
    this.chain = Promise.resolve();
    this.status = { store: this.backend.label, ok: null, error: '' };
  }
  load(id) {
    try {
      const raw = this.backend.readSync(id);
      this.last = raw;
      this.status = { ...this.status, ok: true, error: '' };
      return raw ? JSON.parse(raw) : null;
    } catch (e) { this.status = { ...this.status, ok: false, error: e.message }; throw e; }
  }
  save(id, secrets) {
    const raw = JSON.stringify(secrets);
    if (raw === this.last) return this.chain;
    this.last = raw;
    this.chain = this.chain.then(() => this.backend.write(id, raw)).then(
      () => { this.status = { ...this.status, ok: true, error: '' }; },
      e => { this.last = null; this.status = { ...this.status, ok: false, error: e.message }; });
    return this.chain;
  }
  remove(id) { this.last = null; this.chain = this.chain.then(() => this.backend.remove(id)).catch(() => {}); return this.chain; }
  flush() { return this.chain; }
}

module.exports = { SecretStore, split, join, hasSecrets, memoryBackend, systemBackend, backends, FIELDS, SERVICE };
