'use strict';
// Builds the Linux or macOS program: build/unix/advance-download-manager (a Node single-executable application).
// Runs on the system it builds for (GitHub's Linux and Mac machines): it copies this Node and injects the app into it.
// On macOS the copy's signature is removed before the injection and replaced by an ad-hoc one after (Apple Silicon runs
// nothing unsigned). Never strip the result: the app lives in a section of the file that strip would remove.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { seaPrep } = require('./sea-prep');

if (process.platform !== 'linux' && process.platform !== 'darwin') { console.error('build-unix.js builds on Linux or macOS (use build-exe.js on Windows)'); process.exit(1); }
const root = path.join(__dirname, '..');
const out = path.join(root, 'build');
const blob = seaPrep({ out });
const dir = path.join(out, 'unix');
const exe = path.join(dir, 'advance-download-manager');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
fs.copyFileSync(process.execPath, exe);
fs.chmodSync(exe, 0o755);
const mac = process.platform === 'darwin';
if (mac) execFileSync('codesign', ['--remove-signature', exe], { stdio: 'inherit' });
execFileSync(process.execPath, [path.join(root, 'node_modules', 'postject', 'dist', 'cli.js'), exe, 'NODE_SEA_BLOB', blob,
  '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2', ...(mac ? ['--macho-segment-name', 'NODE_SEA'] : [])], { stdio: 'inherit' });
if (mac) execFileSync('codesign', ['--sign', '-', exe], { stdio: 'inherit' });
console.log('built', exe, (fs.statSync(exe).size / 1048576).toFixed(1) + ' MB');
