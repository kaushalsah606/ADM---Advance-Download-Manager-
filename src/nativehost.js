'use strict';
// Native-messaging host: the browser starts the app with --native-host and talks to it over stdin/stdout
// (each message is a 4-byte little-endian length followed by UTF-8 JSON). The browser itself checks the caller against the
// manifest's allowed extension list, so an extension that gets here needs no "Allow" prompt: it receives the running app's port and token.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const MAX_IN = 1024 * 1024; // sanity limit for what the browser sends us

function encode(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  return Buffer.concat([head, body]);
}

/** Incremental decoder: push() chunks of stdin, get the complete messages back. */
class Decoder {
  constructor() { this.buf = Buffer.alloc(0); }
  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out = [];
    while (this.buf.length >= 4) {
      const n = this.buf.readUInt32LE(0);
      if (n > MAX_IN) throw new Error('Message too large');
      if (this.buf.length < 4 + n) break;
      const raw = this.buf.subarray(4, 4 + n).toString('utf8');
      this.buf = this.buf.subarray(4 + n);
      try { out.push(JSON.parse(raw)); } catch { out.push({ type: '?bad-json' }); }
    }
    return out;
  }
}

function probe(info, timeoutMs = 1500) {
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port: info.port, path: '/api/state', method: 'GET', headers: { 'X-Token': info.token }, timeout: timeoutMs }, res => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}

function readSession(dataDir) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dataDir, 'session.json'), 'utf8'));
    return s && s.port && s.token ? s : null;
  } catch { return null; }
}

/**
 * Starts the app in the background (no main window): the Windows app (AdvanceDownloadManager.exe next to the engine), or the engine
 * itself from source / on Linux and macOS. Detached, with no handles of ours: stdout carries only protocol data.
 */
function startApp(dataDir, { execPath = process.execPath, packaged = require('./paths').isPackaged, platform = process.platform, run = spawn } = {}) {
  const env = { ...process.env };
  const defaultData = path.join(require('os').homedir(), '.advance-download-manager');
  if (path.resolve(dataDir) !== path.resolve(defaultData)) env.ADM_DATA_DIR = dataDir;
  let cmd, args;
  const hostExe = path.join(path.dirname(execPath), 'AdvanceDownloadManager.exe');
  if (platform === 'win32' && packaged && fs.existsSync(hostExe)) { cmd = hostExe; args = ['--minimized', '--from-browser']; }
  else { cmd = execPath; args = [...(packaged ? [] : [path.join(__dirname, '..', 'bin', 'advance-download-manager.js')]), '--no-open', '--data', dataDir]; }
  try {
    const child = run(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, env, cwd: path.dirname(cmd) });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
}

/** The app is running (or was started) and answers: { port, token }, else null. */
async function waitForApp(dataDir, timeoutMs, stepMs = 400) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const s = readSession(dataDir);
    if (s && await probe(s)) return s;
    await new Promise(r => setTimeout(r, stepMs));
  }
  return null;
}

/** Answers one message. Never throws. */
async function handle(msg, { dataDir, version = '', launch = startApp, launchWaitMs = 30000 }) {
  const type = msg && msg.type;
  if (type === 'ping') return { ok: true, host: 'advance-download-manager', version };
  if (type === 'connect') {
    const s = readSession(dataDir);
    if (!s || !(await probe(s))) return { ok: false, error: 'offline' };
    return { ok: true, port: s.port, token: s.token };
  }
  if (type === 'launch') { // the user asked for a download while the app was closed: start it, then hand over port + token
    let s = readSession(dataDir);
    if (s && await probe(s)) return { ok: true, port: s.port, token: s.token, started: false };
    if (!launch(dataDir)) return { ok: false, error: 'cannot-start' };
    s = await waitForApp(dataDir, launchWaitMs);
    return s ? { ok: true, port: s.port, token: s.token, started: true } : { ok: false, error: 'timeout' };
  }
  return { ok: false, error: 'unknown-type' };
}

/**
 * Chrome passes the caller as argv[1] ("chrome-extension://<id>/"). Refuse a caller that is not in the allowed list
 * (the manifest already restricts this; checking again costs nothing). Firefox passes other arguments: those are accepted.
 */
function callerAllowed(argv, allowedOrigins) {
  const origin = argv.find(a => /^chrome-extension:\/\//.test(a));
  if (!origin) return true;
  return allowedOrigins.includes(origin);
}

/** Runs until the browser closes stdin. */
function main({ dataDir, argv = process.argv, stdin = process.stdin, stdout = process.stdout, allowedOrigins = null, version = '', launch } = {}) {
  if (allowedOrigins && !callerAllowed(argv, allowedOrigins)) return Promise.resolve(1);
  return new Promise(resolve => {
    const dec = new Decoder();
    let chain = Promise.resolve();
    stdin.on('data', chunk => {
      let msgs;
      try { msgs = dec.push(chunk); } catch { return resolve(1); }
      for (const m of msgs) chain = chain.then(() => handle(m, { dataDir, version, ...(launch ? { launch } : {}) })).then(r => { stdout.write(encode(r)); });
    });
    stdin.on('end', () => { chain.then(() => resolve(0)); });
    stdin.on('error', () => resolve(1));
  });
}

module.exports = { encode, Decoder, handle, probe, readSession, callerAllowed, startApp, waitForApp, main };
