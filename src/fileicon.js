'use strict';
// Windows file-type icons (the ones Explorer shows: PDF, ZIP, Word, music ...), looked up by extension with SHGetFileInfo.
// Requests that arrive close together are answered by one PowerShell run; results (and misses) are kept for the session.
// Other systems: always null (the page then draws its own icon).
const { execFile } = require('child_process');

const cache = new Map();   // ext -> Promise<Buffer|null>
let pending = null;        // { exts: Map<ext, resolve>, timer }
const valid = ext => /^[a-z0-9]{1,10}$/.test(ext);

const SCRIPT = exts => `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class AdmFileIcon {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct SHFILEINFO { public IntPtr hIcon; public int iIcon; public uint dwAttributes;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szDisplayName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 80)] public string szTypeName; }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SHGetFileInfo(string p, uint a, ref SHFILEINFO i, uint s, uint f);
  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr h);
}
"@
foreach ($e in @(${exts.map(e => `'${e}'`).join(',')})) {
  $i = New-Object AdmFileIcon+SHFILEINFO
  # SHGFI_ICON | SHGFI_USEFILEATTRIBUTES (large icon); the file does not have to exist
  [void][AdmFileIcon]::SHGetFileInfo("file.$($e)", 0x80, [ref]$i, [Runtime.InteropServices.Marshal]::SizeOf($i), 0x110)
  if ($i.hIcon -ne [IntPtr]::Zero) {
    $bmp = [Drawing.Icon]::FromHandle($i.hIcon).ToBitmap(); $ms = New-Object IO.MemoryStream
    $bmp.Save($ms, [Drawing.Imaging.ImageFormat]::Png)
    "$($e)|" + [Convert]::ToBase64String($ms.ToArray())
    [void][AdmFileIcon]::DestroyIcon($i.hIcon)
  }
}`;

function flush() {
  const batch = pending; pending = null;
  const exts = [...batch.exts.keys()];
  const done = out => {
    const got = new Map();
    for (const line of String(out || '').split(/\r?\n/)) { const m = /^([a-z0-9]{1,10})\|([A-Za-z0-9+/=]+)$/.exec(line.trim()); if (m) got.set(m[1], Buffer.from(m[2], 'base64')); }
    for (const [e, resolve] of batch.exts) resolve(got.get(e) || null);
  };
  const enc = Buffer.from(SCRIPT(exts), 'utf16le').toString('base64');
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
    { windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => done(err ? '' : out));
}

/** PNG bytes of the icon Windows shows for files with this extension, or null. */
function iconFor(ext) {
  ext = String(ext || '').toLowerCase();
  if (process.platform !== 'win32' || !valid(ext)) return Promise.resolve(null);
  if (cache.has(ext)) return cache.get(ext);
  const p = new Promise(resolve => {
    if (!pending) pending = { exts: new Map(), timer: setTimeout(flush, 60) };
    pending.exts.set(ext, resolve);
  });
  cache.set(ext, p);
  return p;
}

module.exports = { iconFor };
