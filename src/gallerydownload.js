'use strict';
// A picture gallery (Flickr, Imgur, DeviantArt, Wikimedia Commons and many more) downloaded by gallery-dl into one folder.
// It behaves like every other entry in the list: progress (pictures and bytes), pause / resume, queue, completion.
// gallery-dl prints each picture it saved ("# path" for one it already had); its download archive (one per gallery, in the
// app's data folder) makes a second run fetch only the pictures that are new since.
const fs = require('fs');
const fsp = fs.promises;
const { spawn } = require('child_process');
const { Download } = require('./download');
const video = require('./video');

/** Why gallery-dl stopped, in words. */
function explain(stderr) {
  const t = String(stderr || '');
  if (/Unsupported URL/i.test(t)) return { message: 'gallery-dl does not know this site or address (it is not a gallery it can read).', fatal: true };
  if (/No results for/i.test(t)) return { message: 'No pictures were found at this address.', fatal: true };
  if (/AuthenticationError|AuthorizationError|login required|requires? (a )?login|401|403 Forbidden/i.test(t)) return { message: 'The site wants you to be signed in to show these pictures.', fatal: true };
  if (/429|Too Many Requests/i.test(t)) return { message: 'The site is limiting requests right now (HTTP 429). Try again in a few minutes.', fatal: false };
  const last = (t.split(/\r?\n/).reverse().find(l => /\[error\]/i.test(l)) || t.trim().split(/\r?\n/).pop() || 'gallery-dl failed').replace(/^\[[^\]]+\]\[error\]\s*/i, '').slice(0, 300);
  return { message: 'gallery-dl: ' + last, fatal: false };
}

class GalleryDownload extends Download {
  get partPath() { return this.destPath + '.adm-gallery'; } // nothing is written there: gallery-dl writes the pictures itself
  async cleanup() { /* the pictures are the result; nothing temporary to remove */ }

  async _runOnce() {
    const rec = this.rec, g = rec.gallery, s = this.ctx.settings(), signal = this.abort.signal;
    const fail = (message, fatal) => { rec.status = 'error'; rec.error = message; rec.fatal = !!fatal; };
    const tool = video.resolveTool('gallery-dl', s.video && s.video.gallerydlPath);
    if (!tool) return fail('gallery-dl is not installed. Install it from Tasks → Download a gallery, or in Options → Video.', true);
    await fsp.mkdir(rec.saveDir, { recursive: true });
    if (g.archive) await fsp.mkdir(require('path').dirname(g.archive), { recursive: true });
    const limit = !s.turbo && s.limiterOn && s.speedLimit > 0 ? s.speedLimit : 0;
    const rate = Math.max(limit, rec.speedLimit || 0);
    const args = ['-D', rec.saveDir, '--retries', '5', '--http-timeout', '30', ...require('./netbind').toolArgs()];
    if (g.archive) args.push('--download-archive', g.archive);
    if (rate > 0) args.push('--limit-rate', String(Math.floor(rate)));
    if (/^\d+(-\d*)?$/.test(g.range || '')) args.push('--range', g.range);
    args.push('--', g.url);
    const child = spawn(tool[0], [...tool.slice(1), ...args], { windowsHide: true, env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' } });
    this._child = child;
    this.conns = 1;
    const onAbort = () => video.killTree(child);
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    let buf = '', errText = '';
    g.files = g.files || 0; g.skipped = 0;
    let bytes = rec.bytesDone || 0;
    const handle = async line => {
      const l = line.trim();
      if (!l) return;
      if (l.startsWith('# ')) { g.skipped++; return; } // already downloaded earlier
      g.files++;
      try { bytes += (await fsp.stat(l)).size; } catch { /* a name the console could not show: counted, size unknown */ }
      rec.bytesDone = bytes; this._bytes = bytes;
    };
    const pending = [];
    child.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { pending.push(handle(buf.slice(0, i).replace(/\r$/, ''))); buf = buf.slice(i + 1); } });
    child.stderr.on('data', d => { errText += d; if (errText.length > 20000) errText = errText.slice(-10000); });
    const code = await new Promise(resolve => { child.on('error', e => { errText += String(e.message); resolve(-1); }); child.on('close', resolve); });
    if (buf.trim()) pending.push(handle(buf));
    await Promise.all(pending);
    if (signal.aborted && !this._fatal) { rec.resumable = true; this._markPaused(); return; }
    const got = g.files + g.skipped;
    if (code !== 0 && !got) { const e = explain(errText); return fail(e.message, e.fatal); }
    if (code === 0 && !got) { const e = explain(errText || 'No results for'); return fail(e.message, true); }
    rec.size = bytes; rec.bytesDone = bytes;
    rec.status = 'complete'; rec.completed = Date.now(); rec.error = null;
    rec.warning = code !== 0 ? 'Some pictures could not be downloaded: ' + explain(errText).message : g.skipped && !g.files ? 'No new pictures since the last time' : '';
  }
}

module.exports = { GalleryDownload, explain };
