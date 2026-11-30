'use strict';
// A stand-in for FFmpeg in tests: records its arguments, writes the output file and reports progress like
// "-progress pipe:1". An input with "live" in it runs until it reads "q" on stdin (or the input ends); "fail" fails.
const fs = require('fs');
const args = process.argv.slice(2);
if (process.env.ADM_FAKE_FF_LOG) fs.appendFileSync(process.env.ADM_FAKE_FF_LOG, JSON.stringify(args) + '\n');
const input = args[args.indexOf('-i') + 1] || '';
const out = args[args.length - 1];
// joining files (live DASH tracks): the output is the inputs one after the other, marked, so tests can check them
const inputs = args.map((a, i) => (a === '-i' ? args[i + 1] : null)).filter(Boolean);
if (inputs.length && inputs.every(f => fs.existsSync(f))) {
  fs.writeFileSync(out, inputs.map((f, i) => '#track' + i + ':' + fs.readFileSync(f, 'latin1')).join('\n'), 'latin1');
  process.exit(0);
}
if (/fail/.test(input)) { process.stderr.write('[http @ 0x1] HTTP error 404 Not Found\n' + input + ': Server returned 404 Not Found\n'); process.exit(1); }
let size = 0, us = 0;
const chunk = Buffer.alloc(4096, 0x47);
const progress = end => process.stdout.write(`total_size=${size}\nout_time_us=${us}\nprogress=${end ? 'end' : 'continue'}\n`);
fs.writeFileSync(out, '');
if (!/live/.test(input)) { // a stream with an end
  for (let i = 0; i < 5; i++) { fs.appendFileSync(out, chunk); size += chunk.length; us += 1e6; }
  progress(true);
  process.exit(0);
}
const t = setInterval(() => { fs.appendFileSync(out, chunk); size += chunk.length; us += 500000; progress(false); }, 100);
process.stdin.on('data', d => { if (String(d).includes('q')) { clearInterval(t); fs.appendFileSync(out, Buffer.from('END')); size += 3; progress(true); process.exit(0); } });
