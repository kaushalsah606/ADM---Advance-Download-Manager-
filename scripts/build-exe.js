'use strict';
// Builds build/AdvanceDownloadManager.exe  (Windows, Node >= 20 single-executable application).
//   1. bundle bin/ + src/ into one CommonJS file (no dependencies to bundle)
//   2. pack public/, tray.ps1 and extension/ as SEA assets
//   3. inject into a copy of node.exe (postject), set icon + version info (rcedit), switch to the GUI subsystem
//   4. Authenticode-sign (scripts/sign.ps1)
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const out = path.join(root, 'build');
const pkg = require('../package.json');
const exe = path.join(out, 'adm-engine.exe');

fs.rmSync(exe, { force: true });
fs.mkdirSync(out, { recursive: true });

// ---- 1. + 2. bundle and assets (shared with the Linux / macOS build) ----
require('./sea-prep').seaPrep({ out, extra: ['assets/icon.ico', 'src/tray.ps1'] });

// ---- 3. inject ----
fs.copyFileSync(process.execPath, exe);
// drop node.exe's own Authenticode signature (injection invalidates it): clear the certificate-table directory entry and truncate
{
  const b = fs.readFileSync(exe), pe = b.readUInt32LE(0x3c), dir = pe + 24 + 112 + 4 * 8; // optional header (PE32+), data dir #4
  const off = b.readUInt32LE(dir), size = b.readUInt32LE(dir + 4);
  if (off && size && off + size === b.length) { b.writeUInt32LE(0, dir); b.writeUInt32LE(0, dir + 4); fs.writeFileSync(exe, b.subarray(0, off)); }
}
(async () => {
  const rcedit = require('rcedit');
  const v = pkg.version;
  await (rcedit.rcedit || rcedit)(exe, {
    icon: path.join(root, 'assets', 'icon.ico'),
    'version-string': {
      ProductName: 'Advance Download Manager', FileDescription: 'Advance Download Manager engine', CompanyName: '@kaushalsah606',
      LegalCopyright: 'MIT License - Copyright (c) 2026 @kaushalsah606', OriginalFilename: 'adm-engine.exe', InternalName: 'adm-engine',
    },
    'file-version': v, 'product-version': v,
  });
  execFileSync(process.execPath, [path.join(root, 'node_modules', 'postject', 'dist', 'cli.js'), exe, 'NODE_SEA_BLOB', path.join(out, 'sea-prep.blob'),
    '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'], { stdio: 'inherit' });
  // GUI subsystem (2): no console window flashes up when the tray app starts.
  const buf = fs.readFileSync(exe);
  const pe = buf.readUInt32LE(0x3c);
  buf.writeUInt16LE(2, pe + 24 + 68);
  fs.writeFileSync(exe, buf);
  console.log('built', exe, (buf.length / 1048576).toFixed(1) + ' MB');

  // ---- 4. sign ----
  if (!process.argv.includes('--no-sign')) {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'sign.ps1'), '-File', exe], { stdio: 'inherit' });
  }
})().catch(e => { console.error(e); process.exit(1); });
