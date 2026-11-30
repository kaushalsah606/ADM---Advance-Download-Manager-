'use strict';
// Shared by the Windows build (build-exe.js) and the Linux / macOS build (build-unix.js):
//   1. bundle bin/ + src/ into one CommonJS file (no dependencies to bundle)
//   2. pack public/, extension/ and the given extra files as SEA assets, and write the SEA blob (build/sea-prep.blob)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');
const rel = p => p.split(path.sep).join('/');

/** -> the path of the SEA blob. extra: files (relative to the repository) packed as assets too. */
function seaPrep({ out = path.join(root, 'build'), extra = [] } = {}) {
  for (const f of ['bundle.js', 'manifest.json', 'sea-config.json', 'sea-prep.blob']) fs.rmSync(path.join(out, f), { force: true });
  fs.mkdirSync(out, { recursive: true });
  // ---- 1. bundle ----
  const mods = new Map();
  function add(file) {
    file = path.resolve(file);
    if (mods.has(file)) return file;
    mods.set(file, null);
    let src = fs.readFileSync(file, 'utf8').replace(/^#!.*\n/, '');
    const deps = {};
    for (const m of src.matchAll(/require\(\s*'(\.{1,2}\/[^']+)'\s*\)/g)) {
      let t = path.resolve(path.dirname(file), m[1]);
      if (!fs.existsSync(t)) t += '.js';
      deps[m[1]] = rel(path.relative(root, add(t)));
    }
    mods.set(file, { id: rel(path.relative(root, file)), src, deps });
    return file;
  }
  add(path.join(root, 'bin', 'advance-download-manager.js'));
  let bundle = "'use strict';\nconst __defs = {};\nconst __cache = {};\nfunction __req(id) {\n  if (__cache[id]) return __cache[id].exports;\n  const d = __defs[id], m = (__cache[id] = { exports: {} });\n  d.fn(m, m.exports, spec => (d.deps[spec] ? __req(d.deps[spec]) : require(spec)));\n  return m.exports;\n}\n";
  for (const m of mods.values()) {
    bundle += `__defs[${JSON.stringify(m.id)}] = { deps: ${JSON.stringify(m.deps)}, fn: function (module, exports, require) {\n${m.src}\n} };\n`;
  }
  bundle += "__req('bin/advance-download-manager.js');\n";
  fs.writeFileSync(path.join(out, 'bundle.js'), bundle);
  console.log(`bundled ${mods.size} modules`);

  // ---- 2. assets ----
  const files = [];
  const assets = {};
  function pack(dir, only) {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const r = rel(path.join(dir, e.name));
      if (e.isDirectory()) pack(r, only);
      else if (!only || only(r)) { assets[r] = path.join(root, r); files.push(r); }
    }
  }
  pack('public');
  pack('extension');
  for (const r of extra) { assets[r] = path.join(root, ...r.split('/')); files.push(r); }
  // the unpack folder is named after a hash of everything inside, so a rebuild can never reuse stale files
  const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(out, 'bundle.js')));
  for (const f of files) hash.update(f).update(fs.readFileSync(assets[f]));
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ version: pkg.version, build: hash.digest('hex').slice(0, 12), files }));
  assets['manifest.json'] = path.join(out, 'manifest.json');
  fs.writeFileSync(path.join(out, 'sea-config.json'), JSON.stringify({
    main: path.join(out, 'bundle.js'), output: path.join(out, 'sea-prep.blob'), disableExperimentalSEAWarning: true, assets,
  }));
  execFileSync(process.execPath, ['--experimental-sea-config', path.join(out, 'sea-config.json')], { stdio: 'inherit' });
  return path.join(out, 'sea-prep.blob');
}

module.exports = { seaPrep };
