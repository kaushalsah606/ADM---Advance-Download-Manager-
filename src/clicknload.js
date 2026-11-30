'use strict';
// Click'n'Load: link sites hand their links to a download manager on http://127.0.0.1:9666 (the address JDownloader uses).
//   GET  /jdcheck.js            "is a download manager there?"
//   POST /flash/add             urls=<links, one a line>
//   POST /flash/addcrypted2     crypted=<base64>, jk=<a script that returns the key in hex>, passwords=..., source=...
//                               (AES-128-CBC, the key is also the IV). The key is read out of the script, which is never run.
// Any web page can send to this address, so nothing is downloaded from it directly: the links open in the link grabber
// dialog, and a site is asked about the first time (Always allow / Block, remembered).
const http = require('http');
const crypto = require('crypto');
const querystring = require('querystring');

const PORT = 9666;
const MAX_BODY = 2 * 1024 * 1024;

/** The key of an addcrypted2 request, from its jk script ("function f(){ return '31323334...'; }") -> Buffer(16) or null. */
function keyOf(jk) {
  const m = /['"]([0-9a-fA-F]{32})['"]/.exec(String(jk || ''));
  return m ? Buffer.from(m[1], 'hex') : null;
}

/** Decrypt the links of an addcrypted2 request -> [urls]. */
function decrypt(crypted, jk) {
  const key = keyOf(jk);
  if (!key) throw new Error('No key in the request');
  const data = Buffer.from(String(crypted || '').replace(/\s/g, ''), 'base64');
  if (!data.length || data.length % 16) throw new Error('Bad encrypted data');
  const d = crypto.createDecipheriv('aes-128-cbc', key, key);
  d.setAutoPadding(false);
  const text = Buffer.concat([d.update(data), d.final()]).toString('utf8').replace(/\u0000+$/, '');
  return linksOf(text);
}

const linksOf = text => [...new Set(String(text || '').split(/[\r\n]+/).map(s => s.trim()).filter(s => /^(https?|ftps?|ftpes|sftp):\/\//i.test(s) && s.length < 4096))].slice(0, 5000);
const siteOf = req => { for (const h of [req.headers.origin, req.headers.referer]) { try { if (h) return new URL(h).hostname.toLowerCase(); } catch { /* next */ } } return ''; };

/** Starts the listener. onLinks({ site, links, passwords, source }) is called for every request that carries links. -> { close, port } */
function start(onLinks, { port = PORT, host = '127.0.0.1' } = {}) {
  const server = http.createServer((req, res) => {
    const send = (code, body, type = 'text/plain') => { res.writeHead(code, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' }); res.end(body); };
    const url = (req.url || '').split('?')[0];
    if (req.method === 'GET' && url === '/jdcheck.js') return send(200, 'jdownloader=true;\nvar version=\'17461\';\n', 'text/javascript');
    if (req.method === 'GET' && url === '/crossdomain.xml') return send(200, '<?xml version="1.0"?><cross-domain-policy><allow-access-from domain="*" /></cross-domain-policy>', 'text/xml');
    if (req.method === 'GET' && (url === '/' || url === '/flash' || url === '/flash/')) return send(200, 'JDownloader');
    if (req.method !== 'POST' || !/^\/flash\/(add|addcrypted2)$/.test(url)) return send(404, 'not found');
    let body = '', size = 0;
    req.setEncoding('utf8');
    req.on('data', d => { size += d.length; if (size > MAX_BODY) { req.destroy(); return; } body += d; });
    req.on('end', () => {
      let links = [];
      const f = querystring.parse(body);
      try { links = url === '/flash/add' ? linksOf(f.urls) : decrypt(f.crypted, f.jk); } catch { return send(400, 'failed'); }
      if (!links.length) return send(400, 'failed');
      try { onLinks({ site: siteOf(req), links, passwords: String(f.passwords || '').slice(0, 500), source: String(f.source || '').slice(0, 2000), package: String(f.package || '').slice(0, 200) }); } catch { /* the app decides later */ }
      send(200, 'success\r\n');
    });
  });
  return new Promise(resolve => {
    server.once('error', e => resolve({ close: () => {}, port: 0, error: e.code === 'EADDRINUSE' ? 'Another program (JDownloader?) already uses port ' + port : e.message }));
    server.listen(port, host, () => resolve({ close: () => server.close(), port: server.address().port }));
  });
}

module.exports = { start, decrypt, keyOf, linksOf, PORT };
