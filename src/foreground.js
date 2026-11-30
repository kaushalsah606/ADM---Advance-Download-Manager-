'use strict';
// Tells which program the user is working in (the process that owns the foreground window), Windows only.
// "Limit the download speed while I use other apps" needs this. One small PowerShell process answers every 1.5 s.
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const SCRIPT = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class AdmFg { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid); }'
while ($true) {
  $p = 0; $n = ''
  $null = [AdmFg]::GetWindowThreadProcessId([AdmFg]::GetForegroundWindow(), [ref]$p)
  if ($p -ne 0) { try { $n = (Get-Process -Id $p -ErrorAction Stop).ProcessName } catch { $n = '' } }
  try { [Console]::Out.WriteLine($n); [Console]::Out.Flush() } catch { break }
  Start-Sleep -Milliseconds 1500
}`;

/** Process names that belong to this program (using them is not "using other apps"). */
const OWN = ['advancedownloadmanager', 'adm-engine', 'msedgewebview2'];

class ForegroundWatcher extends EventEmitter {
  constructor() { super(); this.app = ''; this.child = null; }

  start() {
    if (this.child || process.platform !== 'win32') return;
    const child = this.child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => {
      buf += d;
      const lines = buf.split(/\r?\n/); buf = lines.pop();
      for (const l of lines) this.set(l.trim());
    });
    child.on('error', () => { this.child = null; });
    child.on('exit', () => { if (this.child === child) this.child = null; });
  }

  stop() {
    const c = this.child; this.child = null;
    if (c) { try { c.kill(); } catch { /* gone */ } }
    this.set('');
  }

  set(app) {
    if (app === this.app) return;
    this.app = app;
    this.emit('change', app);
  }
}

/** true when `app` is a program other than this one (an unknown / empty answer counts as "not using other apps"). */
const isOtherApp = app => !!app && !OWN.includes(app.toLowerCase());

module.exports = { ForegroundWatcher, isOtherApp, OWN };
