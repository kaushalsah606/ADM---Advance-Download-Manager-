'use strict';
// A stand-in for gallery-dl used by the tests: "downloads" pictures into -D, prints each path ("# path" for one already in
// --download-archive), and knows the URL keywords unsupported | empty | login. ADM_FAKE_GDL_N = pictures in the gallery.
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
if (process.env.ADM_FAKE_LOG) fs.appendFileSync(process.env.ADM_FAKE_LOG, JSON.stringify(args) + '\n');
if (args.includes('--version')) { console.log('1.32.0-fake'); process.exit(0); }
const arg = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const url = args[args.length - 1], dir = arg('-D'), archive = arg('--download-archive');
if (/unsupported/.test(url)) { console.error('[gallery-dl][error] Unsupported URL ' + url); process.exit(64); }
if (/empty/.test(url)) { console.error('[fakesite][info] No results for ' + url); process.exit(0); }
if (/login/.test(url)) { console.error('[fakesite][error] AuthorizationError: login required'); process.exit(16); }
const have = new Set(archive && fs.existsSync(archive) ? fs.readFileSync(archive, 'utf8').split('\n').filter(Boolean) : []);
const n = +process.env.ADM_FAKE_GDL_N || 3;
fs.mkdirSync(dir, { recursive: true });
let i = 0;
const next = () => {
  if (i >= n) { process.exit(0); }
  const name = `picture ${++i}.jpg`, p = path.join(dir, name);
  if (have.has(name)) console.log('# ' + p);
  else { fs.writeFileSync(p, Buffer.alloc(1000 * i, i)); if (archive) fs.appendFileSync(archive, name + '\n'); console.log(p); }
  setTimeout(next, +process.env.ADM_FAKE_STEP_MS || 10);
};
next();
