'use strict';
// Connection limits learned per server.
//
// When a server turns extra connections away while others are receiving, the most connections that received data at the
// same time in that download is what the server allows. The number is kept for the server and used as the ceiling for
// its later downloads, so they do not open connections that only get refused (wasted retries, and a risk of being
// banned). A server's number is forgotten after DECAY_MS: limits change, and a wrong guess must not stay forever.
// The user's own exceptions (Options > Connection) still apply on top of this.
const fs = require('fs');

const DECAY_MS = 24 * 3600 * 1000;
const MAX_HOSTS = 500;

const hosts = new Map(); // host -> { cap, at }
let file = null;
let timer = null;

function fresh(v, now = Date.now()) { return v && v.cap >= 1 && now - v.at < DECAY_MS; }

/** Load and keep the learned limits in this file (the app's data folder). */
function setFile(f) {
  file = f;
  hosts.clear();
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const [h, v] of Object.entries(j)) if (fresh(v)) hosts.set(h, { cap: v.cap | 0, at: +v.at });
  } catch { /* none yet */ }
}

function save() {
  if (!file || timer) return;
  timer = setTimeout(() => {
    timer = null;
    try { fs.writeFileSync(file, JSON.stringify(Object.fromEntries(hosts))); } catch { /* best effort */ }
  }, 1000);
  if (timer.unref) timer.unref();
}

/** The learned limit for a server, 0 when none is known. */
function capFor(host) {
  const v = hosts.get(host);
  if (!v) return 0;
  if (!fresh(v)) { hosts.delete(host); save(); return 0; }
  return v.cap;
}

/** A download from `host` saw it refuse connections while at most `peak` connections received data at once. */
function learn(host, peak) {
  if (!host || !(peak >= 1)) return;
  const old = hosts.get(host);
  // a later download that got more connections through raises the number; an old one is replaced
  const cap = fresh(old) ? Math.max(old.cap, peak) : peak;
  hosts.delete(host);
  hosts.set(host, { cap, at: Date.now() });
  while (hosts.size > MAX_HOSTS) hosts.delete(hosts.keys().next().value); // oldest first
  save();
}

function forget(host) { if (hosts.delete(host)) save(); }
function clear() { hosts.clear(); save(); }
function list() { return Object.fromEntries([...hosts].filter(([, v]) => fresh(v))); }

module.exports = { setFile, capFor, learn, forget, clear, list, DECAY_MS };
