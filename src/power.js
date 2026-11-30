'use strict';
// Keeping the computer awake while downloads run, and putting it to sleep when they are done.
//   keep awake  Windows: a small helper holds SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) until it ends
//               Linux:   systemd-inhibit --what=sleep ... sleep infinity          macOS: caffeinate -i -w <this pid>
//               The display may still turn off; only sleep is held off. Ending the helper gives the decision back to the system.
//   sleep       Windows: SetSuspendState(hibernate = false) through System.Windows.Forms (sleep, never hibernate)
//               Linux:   systemctl suspend                                       macOS: pmset sleepnow
const { spawn } = require('child_process');

const WIN_AWAKE = "$p = Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);' -Name Power -Namespace Adm -PassThru; " +
  "if ($p::SetThreadExecutionState([uint32]2147483649) -eq 0) { exit 3 }; [void][Console]::In.ReadLine()"; // held until stdin closes or the process ends
const WIN_SLEEP = "Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)";

/** The command that keeps this computer awake: [exe, args] (null where nothing is known). */
function awakeCommand(platform = process.platform, pid = process.pid) {
  if (platform === 'win32') return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', WIN_AWAKE]];
  if (platform === 'darwin') return ['caffeinate', ['-i', '-w', String(pid)]];
  if (platform === 'linux') return ['systemd-inhibit', ['--what=sleep', '--who=Advance Download Manager', '--why=Downloads are running', '--mode=block', 'sleep', 'infinity']];
  return null;
}
/** The command that puts this computer to sleep: [exe, args]. */
function sleepCommand(platform = process.platform) {
  if (platform === 'win32') return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', WIN_SLEEP]];
  if (platform === 'darwin') return ['pmset', ['sleepnow']];
  return ['systemctl', ['suspend']];
}

class KeepAwake {
  constructor({ spawnFn = spawn, platform = process.platform } = {}) { this.spawnFn = spawnFn; this.platform = platform; this.child = null; }
  get active() { return !!this.child; }
  /** on: hold off sleep (once); off: let the system decide again. */
  set(on) {
    if (on && !this.child) {
      const cmd = awakeCommand(this.platform);
      if (!cmd) return;
      try {
        const c = this.spawnFn(cmd[0], cmd[1], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
        c.on('error', () => { if (this.child === c) this.child = null; }); // the tool is missing: nothing to hold
        c.on('exit', () => { if (this.child === c) this.child = null; });
        if (c.unref) c.unref();
        if (c.stdin && c.stdin.unref) c.stdin.unref();
        this.child = c;
      } catch { this.child = null; }
    } else if (!on && this.child) {
      const c = this.child; this.child = null;
      try { if (c.stdin) c.stdin.end(); } catch { /* gone */ }
      try { c.kill(); } catch { /* gone */ }
    }
  }
}

/** Puts the computer to sleep now. */
function sleepNow({ spawnFn = spawn, platform = process.platform } = {}) {
  const [exe, args] = sleepCommand(platform);
  try { const c = spawnFn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true }); c.on('error', () => {}); if (c.unref) c.unref(); return true; } catch { return false; }
}

module.exports = { KeepAwake, sleepNow, awakeCommand, sleepCommand };
