'use strict';
process.env.ADM_TEST_NO_LAN = '1';
// RSS feeds and download rules: reading RSS 2.0 and Atom, the rule language (words, alternatives, wildcards, regular
// expressions, episodes), no backlog on the first fetch, each episode once, and the app adding what a rule takes.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Rss, parseFeed, ruleMatches, episodeOf, episodeFilter } = require('../src/rss');
const { Manager } = require('../src/manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-rss-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const H = c => c.repeat(40);
const rss = items => `<?xml version="1.0"?><rss version="2.0" xmlns:torrent="http://xmlns.ezrss.it/0.1/"><channel><title>Shows &amp; more</title>${items.map(i => `<item><title><![CDATA[${i.title}]]></title><guid>${i.guid || i.title}</guid>${i.enclosure ? `<enclosure url="${i.enclosure}" type="application/x-bittorrent" length="${i.size || 0}"/>` : ''}${i.magnet ? `<torrent:magnetURI><![CDATA[${i.magnet}]]></torrent:magnetURI>` : ''}<link>${i.link || 'https://example.org/page'}</link><pubDate>Mon, 01 Jan 2024 10:00:00 GMT</pubDate></item>`).join('')}</channel></rss>`;

test('feeds: RSS 2.0 (enclosure, magnetURI) and Atom (enclosure link) are read', () => {
  const r = parseFeed(rss([
    { title: 'Show S01E01 1080p', enclosure: 'https://example.org/a.torrent', size: 1234 },
    { title: 'Show S01E02 &lt;720p&gt;', magnet: 'magnet:?xt=urn:btih:' + H('a') },
    { title: 'Just a page' },
  ]));
  assert.strictEqual(r.title, 'Shows & more');
  assert.deepStrictEqual(r.items.map(i => [i.title, i.torrent, i.size]), [['Show S01E01 1080p', 'https://example.org/a.torrent', 1234], ['Show S01E02 <720p>', 'magnet:?xt=urn:btih:' + H('a'), 0], ['Just a page', '', 0]]);
  assert.ok(r.items[0].date > 0);
  const atom = parseFeed('<feed xmlns="http://www.w3.org/2005/Atom"><title>A</title><entry><title>Linux 6.1 ISO</title><id>urn:x:1</id><updated>2024-02-01T00:00:00Z</updated><link href="https://example.org/post"/><link rel="enclosure" type="application/x-bittorrent" href="https://example.org/linux.torrent" length="99"/></entry></feed>');
  assert.deepStrictEqual(atom.items.map(i => [i.title, i.link, i.torrent, i.size]), [['Linux 6.1 ISO', 'https://example.org/post', 'https://example.org/linux.torrent', 99]]);
});

test('rules: all words, | alternatives, * ? wildcards, must not contain, regular expressions, episodes', () => {
  const it = title => ({ title, torrent: 'magnet:?xt=urn:btih:' + H('b') });
  assert.ok(ruleMatches({ mustContain: 'show 1080p|2160p' }, it('The Show S02E03 2160p WEB')));
  assert.ok(!ruleMatches({ mustContain: 'show 1080p|2160p' }, it('The Show S02E03 720p')));
  assert.ok(ruleMatches({ mustContain: 'sh?w S02*' }, it('The Show S02E03')));
  assert.ok(!ruleMatches({ mustContain: 'show', mustNot: 'cam|hdts' }, it('The Show CAM')));
  assert.ok(ruleMatches({ mustContain: '^The Show S\\d+E\\d+', regex: true }, it('The Show S02E03 x')));
  assert.ok(!ruleMatches({ mustContain: '(', regex: true }, it('anything')), 'a broken expression matches nothing');
  assert.ok(!ruleMatches({ mustContain: 'show', enabled: false }, it('The Show')));
  assert.deepStrictEqual([episodeOf('Show.S01E05.1080p'), episodeOf('Show 2x10'), episodeOf('No episode')], [{ s: 1, e: 5 }, { s: 2, e: 10 }, null]);
  const f = episodeFilter('1x2;1x5-8;2x1-;4');
  assert.deepStrictEqual([[1, 2], [1, 3], [1, 6], [1, 9], [2, 1], [3, 7], [4, 99], [5, 1]].map(([s, e]) => f({ s, e })), [true, false, true, false, true, true, true, true]);
  assert.strictEqual(episodeFilter('1x'), null, 'a filter it cannot read');
  assert.ok(!ruleMatches({ mustContain: 'show', episodes: '1x5' }, it('Show S01E05'), new Set(['1:5'])), 'an episode already taken');
});

test('feeds and rules: the first fetch adds nothing; new articles that match are added, each episode once; all is kept', async () => {
  let items = [{ title: 'Show S01E01 1080p', magnet: 'magnet:?xt=urn:btih:' + H('1') }];
  const added = [];
  const file = path.join(tmp, 'unit-rss.json');
  const mk = () => new Rss({ file, fetch: async () => Buffer.from(rss(items)), add: async (it, r) => { if (it.title.includes('dup')) return 'exists'; added.push([it.title, r.name]); return 'added'; } });
  const r = mk();
  await r.addFeed('https://example.org/feed');
  r.setRules([{ name: 'show', mustContain: 'show 1080p', episodes: '1x1-' }, { name: 'other feeds only', mustContain: 'show', feeds: ['nope'] }]);
  assert.strictEqual(added.length, 0, 'no backlog');
  assert.strictEqual(r.matches(r.rules[0]).length, 1, 'but Matches now shows it');
  items = [...items, { title: 'Show S01E02 1080p', magnet: 'magnet:?xt=urn:btih:' + H('2') }, { title: 'Show S01E02 1080p PROPER', magnet: 'magnet:?xt=urn:btih:' + H('3') },
    { title: 'Show S01E03 720p', magnet: 'magnet:?xt=urn:btih:' + H('4') }, { title: 'Show S01E04 1080p dup', magnet: 'magnet:?xt=urn:btih:' + H('5') }];
  await r.refresh(r.feeds[0].id);
  assert.deepStrictEqual(added, [['Show S01E02 1080p', 'show']], 'E02 once, E03 is 720p, E04 already in the list');
  assert.match(r.lastAction, /skipped "Show S01E04 1080p dup" \(already in the list\)/);
  await r.refresh(r.feeds[0].id);
  assert.strictEqual(added.length, 1, 'nothing new: nothing added');
  r.stop();
  const again = mk();
  assert.deepStrictEqual([again.feeds.length, again.rules.length, again.rules[0].taken], [1, 2, ['1:2']], 'feeds, rules and taken episodes are kept');
  assert.ok(again.feeds[0].seen.size >= 5);
  again.stop();
  await assert.rejects(mk().addFeed('ftp://x'), /starts with http/);
});

test('the app: a feed is added, a rule adds a new torrent (without starting it); a torrent already in the list is not added twice', async () => {
  let feed = rss([{ title: 'Distro 1.0', magnet: 'magnet:?xt=urn:btih:' + H('c') }]);
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/rss+xml' }); res.end(feed); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const m = new Manager({ dataDir: path.join(tmp, 'app', 'data') }).load();
  const v = await m.rss.addFeed(`http://127.0.0.1:${srv.address().port}/feed.xml`);
  assert.deepStrictEqual(v.feeds[0].items.map(i => i.title), ['Distro 1.0']);
  m.rss.setRules([{ name: 'distro', mustContain: 'distro', addPaused: true }]);
  feed = rss([{ title: 'Distro 1.0', magnet: 'magnet:?xt=urn:btih:' + H('c') }, { title: 'Distro 2.0', magnet: 'magnet:?xt=urn:btih:' + H('d') + '&dn=distro2' }]);
  await m.rss.refresh(v.feeds[0].id);
  const got = [...m.downloads.values()].filter(d => d.rec.kind === 'torrent');
  assert.strictEqual(got.length, 1);
  assert.strictEqual(got[0].rec.description, 'Distro 2.0');
  assert.strictEqual(got[0].rec.queue, 'main', 'added without starting: waits in the queue');
  assert.ok(!got[0].running);
  m.rss.setRules([{ name: 'again', mustContain: 'distro' }]);
  feed = rss([{ title: 'Distro 2.0 again', guid: 'other', magnet: 'magnet:?xt=urn:btih:' + H('d') }]);
  await m.rss.refresh(v.feeds[0].id);
  assert.strictEqual([...m.downloads.values()].filter(d => d.rec.kind === 'torrent').length, 1, 'the same torrent (same hash) is not added again');
  assert.match(m.rss.lastAction, /already in the list/);
  await m.shutdown();
  srv.close();
});
