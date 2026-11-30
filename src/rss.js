'use strict';
// RSS feeds with download rules. A feed (RSS 2.0 or Atom) is fetched every so often; its articles are listed, and any
// of them can be downloaded by hand. Each article that is new since the last fetch goes through the download rules:
// one a rule takes is added as a download, to the rule's folder, at once.
//
// A rule: words the title must contain (all of them, any order; `|` between alternatives; `*` and `?` wildcards) and
// must not contain, or regular expressions instead; an episode filter (`1x2;1x5-8;2x1-;3`) read from `S01E02` or `1x02`
// in the title, each episode taken once; a folder; add without starting; the feeds it watches (none: all).
// A feed's first fetch only lists what is there, so adding a feed or a rule never downloads a backlog.
const fs = require('fs');
const crypto = require('crypto');
const U = require('./util');

const MAX_FEED = 5 * 1024 * 1024;
const KEEP_ITEMS = 300;
const KEEP_SEEN = 3000;

// ---------------------------------------------------------------- reading feeds
const unxml = s => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '').replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e) => {
  if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; }
  return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[e.toLowerCase()];
}).trim();
const attr = (tag, name) => { const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag); return m ? unxml(m[1] ?? m[2]) : ''; };
const inner = (xml, name) => { const m = new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${name}\\s*>`, 'i').exec(xml); return m ? m[1] : ''; };
const isTorrentLink = u => /^magnet:\?/i.test(u) || /\.torrent(\?|#|$)/i.test(u);

/** A feed's text -> { title, items: [{ id, title, link, torrent, size, date }] } (torrent: the .torrent / magnet link, if any). */
function parseFeed(text) {
  const xml = String(text).replace(/<!--[\s\S]*?-->/g, '');
  const atom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml);
  const blocks = [...xml.matchAll(atom ? /<entry[\s>][\s\S]*?<\/entry\s*>/gi : /<item[\s>][\s\S]*?<\/item\s*>/gi)].map(m => m[0]);
  const items = [];
  for (const b of blocks.slice(0, 1000)) {
    const title = unxml(inner(b, 'title')) || '(untitled)';
    let link = '', torrent = '', size = 0;
    if (atom) {
      for (const l of b.match(/<link\s[^>]*>/gi) || []) {
        const href = attr(l, 'href'), rel = attr(l, 'rel'), type = attr(l, 'type');
        if (!href) continue;
        if (rel === 'enclosure' || type === 'application/x-bittorrent' || isTorrentLink(href)) { torrent = torrent || href; size = size || +attr(l, 'length') || 0; } else if (!link) link = href;
      }
    } else {
      link = unxml(inner(b, 'link'));
      for (const e of b.match(/<enclosure\s[^>]*>/gi) || []) {
        const url = attr(e, 'url'), type = attr(e, 'type');
        if (url && (type === 'application/x-bittorrent' || isTorrentLink(url))) { torrent = url; size = +attr(e, 'length') || 0; break; }
      }
      const magnet = unxml(inner(b, 'magnetURI'));
      if (!torrent && magnet) torrent = magnet;
      size = size || +unxml(inner(b, 'contentLength')) || +unxml(inner(b, 'size')) || 0;
    }
    if (!torrent && isTorrentLink(link)) torrent = link;
    const guid = unxml(inner(b, atom ? 'id' : 'guid'));
    const date = Date.parse(unxml(inner(b, atom ? 'updated' : 'pubDate')) || unxml(inner(b, 'published'))) || 0;
    const id = crypto.createHash('sha1').update(guid || torrent || link || title).digest('hex').slice(0, 20);
    items.push({ id, title, link, torrent, size, date });
  }
  const head = atom ? xml : inner(xml, 'channel');
  return { title: unxml(inner(head.replace(/<(item|entry)[\s>][\s\S]*$/i, ''), 'title')), items };
}

// ---------------------------------------------------------------- rules
const globRe = w => new RegExp(String(w).replace(/[.+^${}()[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.'), 'i');

/** Words, all of which must match (each may be `a|b` alternatives, with * and ? wildcards). Empty: always. */
function allWords(text, title) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  return words.every(w => w.split('|').filter(Boolean).some(alt => globRe(alt).test(title)));
}
function anyWord(text, title) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  return words.some(w => w.split('|').filter(Boolean).some(alt => globRe(alt).test(title)));
}

/** S01E05 / 1x05 in a title -> { s, e } or null. */
function episodeOf(title) {
  const m = /\bS(\d{1,3})[ ._-]?E(\d{1,4})\b/i.exec(title) || /\b(\d{1,3})x(\d{1,4})\b/i.exec(title);
  return m ? { s: +m[1], e: +m[2] } : null;
}

/** An episode filter (`1x2;1x5-8;2x1-;3`) -> a test, or null when it cannot be read. Empty: any. */
function episodeFilter(text) {
  const parts = String(text || '').split(';').map(x => x.trim()).filter(Boolean);
  if (!parts.length) return () => true;
  const tests = [];
  for (const p of parts) {
    let m;
    if ((m = /^(\d+)$/.exec(p))) { const s = +m[1]; tests.push(ep => ep && ep.s === s); }
    else if ((m = /^(\d+)x(\d+)$/i.exec(p))) { const s = +m[1], e = +m[2]; tests.push(ep => ep && ep.s === s && ep.e === e); }
    else if ((m = /^(\d+)x(\d+)-(\d+)$/i.exec(p))) { const s = +m[1], a = +m[2], b = +m[3]; tests.push(ep => ep && ep.s === s && ep.e >= a && ep.e <= b); }
    else if ((m = /^(\d+)x(\d+)-$/i.exec(p))) { const s = +m[1], a = +m[2]; tests.push(ep => ep && (ep.s > s || (ep.s === s && ep.e >= a))); }
    else return null;
  }
  return ep => tests.some(t => t(ep));
}

/** Does a rule take this article? `taken` (Set of "s:e") holds the episodes the rule already added. */
function ruleMatches(rule, item, taken = new Set()) {
  if (!rule || rule.enabled === false || !item.torrent && !item.link) return false;
  const t = item.title;
  if (rule.regex) {
    try {
      if (rule.mustContain && !new RegExp(rule.mustContain, 'i').test(t)) return false;
      if (rule.mustNot && new RegExp(rule.mustNot, 'i').test(t)) return false;
    } catch { return false; }
  } else {
    if (!allWords(rule.mustContain, t)) return false;
    if (rule.mustNot && anyWord(rule.mustNot, t)) return false;
  }
  if (String(rule.episodes || '').trim()) {
    const f = episodeFilter(rule.episodes), ep = episodeOf(t);
    if (!f || !ep || !f(ep)) return false;
    if (taken.has(ep.s + ':' + ep.e)) return false; // each episode once: a second release of it is skipped
  }
  return true;
}

// ---------------------------------------------------------------- feeds, rules, the timer
class Rss {
  /**
   * o: { file (rss.json), fetch(url) -> Promise<Buffer>, add(item, rule) -> 'added' | 'exists', now }
   */
  constructor(o) {
    this.file = o.file; this.fetchFn = o.fetch; this.addFn = o.add;
    this.feeds = []; this.rules = []; this.intervalMin = 30; this.lastAction = '';
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.feeds = (j.feeds || []).map(f => ({ ...f, seen: new Set(f.seen || []), items: f.items || [] }));
      this.rules = (j.rules || []).map(cleanRule);
      this.intervalMin = Math.max(5, +j.intervalMin || 30);
      this.lastAction = j.lastAction || '';
    } catch { /* none yet */ }
    this.busy = new Map();
    this.timer = setInterval(() => this.tick(), 60 * 1000);
    this.timer.unref();
  }

  stop() { clearInterval(this.timer); }

  save() {
    const j = { intervalMin: this.intervalMin, lastAction: this.lastAction, rules: this.rules, feeds: this.feeds.map(f => ({ ...f, seen: [...f.seen].slice(-KEEP_SEEN) })) };
    try { fs.writeFileSync(this.file, JSON.stringify(j)); } catch { /* best effort */ }
  }

  view() {
    return { intervalMin: this.intervalMin, lastAction: this.lastAction, rules: this.rules, feeds: this.feeds.map(f => ({ id: f.id, url: f.url, title: f.title, at: f.at || 0, error: f.error || '', items: f.items })) };
  }

  async addFeed(url) {
    url = String(url || '').trim();
    if (!/^https?:\/\//i.test(url)) throw Object.assign(new Error('A feed address starts with http:// or https://'), { status: 400 });
    if (this.feeds.some(f => f.url === url)) throw Object.assign(new Error('That feed is already in the list'), { status: 409 });
    const f = { id: crypto.randomUUID(), url, title: '', at: 0, error: '', seen: new Set(), items: [], first: true };
    this.feeds.push(f);
    this.save();
    await this.refresh(f.id).catch(() => {});
    return this.view();
  }

  removeFeed(id) { this.feeds = this.feeds.filter(f => f.id !== id); for (const r of this.rules) r.feeds = (r.feeds || []).filter(x => x !== id); this.save(); return this.view(); }

  setRules(rules) { this.rules = (Array.isArray(rules) ? rules : []).slice(0, 200).map(cleanRule); this.save(); return this.view(); }

  setInterval(min) { this.intervalMin = Math.max(5, Math.min(24 * 60, Math.round(+min) || 30)); this.save(); return this.view(); }

  /** The articles of the feeds now that a rule takes (to check it before it acts). */
  matches(rule) {
    const r = cleanRule(rule), out = [];
    for (const f of this.feeds) if (!r.feeds.length || r.feeds.includes(f.id)) for (const it of f.items) if (ruleMatches(r, it)) out.push({ feed: f.title || f.url, ...it });
    return out;
  }

  /** Fetch a feed now: its articles are listed, and the new ones go through the rules (not on its first fetch). */
  async refresh(id) {
    const f = this.feeds.find(x => x.id === id);
    if (!f) throw Object.assign(new Error('Unknown feed'), { status: 404 });
    if (this.busy.has(id)) return this.busy.get(id);
    const p = (async () => {
      try {
        const buf = await this.fetchFn(f.url);
        const parsed = parseFeed(buf.toString('utf8'));
        f.title = parsed.title || f.title || f.url;
        f.items = parsed.items.slice(0, KEEP_ITEMS);
        f.at = Date.now(); f.error = '';
        const fresh = parsed.items.filter(it => !f.seen.has(it.id));
        for (const it of parsed.items) f.seen.add(it.id);
        if (f.seen.size > KEEP_SEEN * 1.5) f.seen = new Set([...f.seen].slice(-KEEP_SEEN));
        if (f.first) { f.first = false; this.save(); return { added: 0 }; } // the first fetch only lists what is there
        let added = 0;
        // oldest first: by date when the feed gives dates, otherwise in the feed's own order
        const ordered = fresh.map((it, i) => ({ it, i })).sort((a, b) => (a.it.date && b.it.date && a.it.date !== b.it.date ? a.it.date - b.it.date : a.i - b.i)).map(x => x.it);
        for (const it of ordered) {
          for (const r of this.rules) {
            if (r.feeds.length && !r.feeds.includes(f.id)) continue;
            const taken = new Set(r.taken);
            if (!ruleMatches(r, it, taken)) continue;
            const res = await Promise.resolve().then(() => this.addFn(it, r)).catch(e => 'error: ' + e.message);
            const ep = episodeOf(it.title);
            if (res === 'added') {
              added++;
              if (ep && String(r.episodes || '').trim()) r.taken = [...r.taken, ep.s + ':' + ep.e].slice(-2000);
              this.lastAction = `Rule "${r.name || r.mustContain}" added "${it.title}"`;
            } else this.lastAction = `Rule "${r.name || r.mustContain}" skipped "${it.title}" (${res === 'exists' ? 'already in the list' : res})`;
            break; // one rule per article
          }
        }
        this.save();
        return { added };
      } catch (e) {
        f.error = e.message; f.at = Date.now(); this.save();
        throw e;
      } finally { this.busy.delete(id); }
    })();
    this.busy.set(id, p);
    return p;
  }

  /** Every minute: fetch the feeds that are due. */
  tick() {
    const due = Date.now() - this.intervalMin * 60 * 1000;
    for (const f of this.feeds) if ((f.at || 0) < due) this.refresh(f.id).catch(() => {});
  }
}

function cleanRule(r) {
  r = r || {};
  return {
    id: String(r.id || crypto.randomUUID()), name: String(r.name || '').slice(0, 200), enabled: r.enabled !== false,
    mustContain: String(r.mustContain || '').slice(0, 2000), mustNot: String(r.mustNot || '').slice(0, 2000), regex: !!r.regex,
    episodes: String(r.episodes || '').slice(0, 500), saveDir: String(r.saveDir || '').slice(0, 1000), addPaused: !!r.addPaused,
    feeds: Array.isArray(r.feeds) ? r.feeds.map(String).slice(0, 200) : [], taken: Array.isArray(r.taken) ? r.taken.map(String).slice(-2000) : [],
  };
}

/** Fetch a feed (at most MAX_FEED bytes). */
async function fetchFeed(url, net = {}) {
  const { res } = await U.open(url, { ...net, timeout: 30000, headers: { 'User-Agent': 'Advance-Download-Manager', Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*', ...(net.headers || {}) } });
  if (res.statusCode >= 400) { res.resume(); throw new Error('The feed answered HTTP ' + res.statusCode); }
  const parts = []; let n = 0;
  for await (const c of res) { parts.push(c); n += c.length; if (n > MAX_FEED) { res.destroy(); throw new Error('The feed is larger than 5 MB'); } }
  return Buffer.concat(parts);
}

module.exports = { Rss, parseFeed, ruleMatches, episodeOf, episodeFilter, fetchFeed, cleanRule };
