'use strict';
// Third-party / extension friendly API (modelled on AB Download Manager's local API; see API.yml):
//   POST /api/add                      items from a browser or another tool, with silentAdd / silentStart
//   POST /api/start-headless-download  one download straight into a folder / queue / category, no dialog
//   GET  /api/queues, POST /api/ping
const path = require('path');
const crypto = require('crypto');

const bad = msg => Object.assign(new Error(msg), { status: 400 });
const MAX_ITEMS = 500;

/** Constant-time string comparison (tokens / API keys). */
function sameKey(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = crypto.createHash('sha256').update(a).digest(), y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

/** The key a request carries: X-Token, X-API-Key, "Authorization: Bearer ..." or ?t=. */
function requestKey(req, url) {
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  return req.headers['x-token'] || req.headers['x-api-key'] || (bearer && bearer[1]) || url.searchParams.get('t') || '';
}

/** One API item -> the options manager.add() understands. Only referer, cookie and user-agent headers are used. */
function itemOptions(it) {
  if (!it || typeof it !== 'object' || typeof (it.link || it.url) !== 'string') throw bad('Each item needs a "link"');
  const o = { url: String(it.link || it.url).trim() };
  const type = String(it.type || 'http').toLowerCase();
  if (type !== 'http' && type !== 'hls') throw bad('Unknown item type: ' + type);
  if (type === 'hls') o.kind = 'hls';
  const h = {};
  if (it.headers && typeof it.headers === 'object') for (const [k, v] of Object.entries(it.headers)) h[k.toLowerCase()] = String(v);
  const page = typeof it.downloadPage === 'string' ? it.downloadPage : '';
  if (h.referer || page) o.referer = h.referer || page;
  if (h.cookie) o.cookie = h.cookie;
  if (h['user-agent']) o.userAgent = h['user-agent'];
  if (typeof it.suggestedName === 'string' && it.suggestedName.trim()) o.fileName = it.suggestedName.trim();
  return o;
}

/**
 * body: { items: [...], options: { silentAdd, silentStart } } or just the array of items.
 * silentAdd: no "Download File Info" dialog; silentStart: start at once (otherwise a silently added item waits in the main queue).
 */
function add(manager, body) {
  const items = Array.isArray(body) ? body : body && body.items;
  const options = (!Array.isArray(body) && body && body.options) || {};
  if (!Array.isArray(items) || !items.length) throw bad('"items" must be a non-empty list');
  if (items.length > MAX_ITEMS) throw bad('Too many items (' + MAX_ITEMS + ' at most)');
  const silent = options.silentAdd === true, start = options.silentStart === true;
  const opts = items.map(itemOptions); // validate everything before adding anything
  const results = opts.map(o => {
    try {
      const r = manager.propose({ ...o, source: 'api', confirm: !silent, startNow: silent ? start : true, queue: silent && !start ? 'main' : null });
      return r.proposal ? { link: o.url, ok: true, proposal: r.id } : { link: o.url, ok: true, id: r.id, duplicate: !!r.duplicate };
    } catch (e) { return { link: o.url, ok: false, error: e.message }; }
  });
  return { ok: results.every(r => r.ok), results };
}

/**
 * body: { downloadSource: {type, link, headers, downloadPage, suggestedName}, folder, name, queueId, categoryId, startDownload, startQueue }
 */
function headless(manager, b) {
  if (!b || typeof b !== 'object' || !b.downloadSource) throw bad('"downloadSource" is required');
  const o = itemOptions(b.downloadSource);
  if (b.folder != null) {
    if (typeof b.folder !== 'string' || !path.isAbsolute(b.folder)) throw bad('"folder" must be an absolute path');
    o.saveDir = b.folder;
  }
  if (b.name != null) { if (typeof b.name !== 'string' || !b.name.trim()) throw bad('"name" must be text'); o.fileName = b.name.trim(); }
  let queue = null;
  if (b.queueId != null) {
    queue = String(b.queueId);
    if (!manager.queues.some(q => q.id === queue && q.type === 'download')) throw bad('Unknown queue: ' + queue);
  }
  if (b.categoryId != null) {
    o.category = String(b.categoryId);
    if (!manager.categories.some(c => String(c.id) === o.category)) throw bad('Unknown category: ' + o.category);
  }
  const r = manager.add({ ...o, queue, startNow: b.startDownload === true });
  if (r.duplicate && !r.existing) return { ok: false, duplicate: true, id: r.id };
  if (b.startQueue === true && queue) manager.startQueue(queue);
  return { ok: true, id: r.id };
}

const queues = manager => manager.queues.filter(q => q.type === 'download').map(q => ({ id: q.id, name: q.name }));

module.exports = { add, headless, queues, itemOptions, sameKey, requestKey };
