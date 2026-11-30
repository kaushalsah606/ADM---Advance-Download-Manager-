'use strict';
// Archives read by the app itself (no 7-Zip): .xz / .tar.xz (LZMA2) and encrypted zips (WinZip AES, ZipCrypto).
// The fixtures in test/fixtures/archives were made by independent tools: XZ Utils 5.6 (xz, tar -J) and libarchive
// (Windows' tar.exe, zip:encryption=aes256 / aes128 / traditional, password "P@ss w0rd").
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const xz = require('../src/xz');
const extractLib = require('../src/extract');
const zc = require('../src/zipcrypt');

const F = path.join(__dirname, 'fixtures', 'archives');
const words = fs.readFileSync(path.join(F, 'src', 'words.txt')), noise = fs.readFileSync(path.join(F, 'src', 'noise.txt'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adm-arch-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const unxz = async file => { const parts = []; await xz.decompress(file, b => parts.push(Buffer.from(b))); return Buffer.concat(parts); };
const copy = name => { const to = path.join(tmp, Math.random().toString(36).slice(2), name); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(F, name), to); return to; };

test('.xz made by XZ Utils: CRC32, CRC64, SHA-256 and no check; unusual lc/lp/pb; many blocks; two streams in one file', async () => {
  for (const f of ['words-crc64.txt.xz', 'words-sha256.txt.xz', 'words-lc0lp2pb2.txt.xz', 'words-blocks.txt.xz']) assert.ok((await unxz(path.join(F, f))).equals(words), f);
  assert.ok((await unxz(path.join(F, 'noise-none.txt.xz'))).equals(noise));
  assert.ok((await unxz(path.join(F, 'two-streams.txt.xz'))).equals(Buffer.concat([words, noise])));
});

test('a damaged .xz is refused (the check or the structure), never half-trusted', async () => {
  const good = fs.readFileSync(path.join(F, 'words-sha256.txt.xz'));
  for (const at of [40, Math.floor(good.length / 2), good.length - 20]) {
    const bad = Buffer.from(good); bad[at] ^= 0x55;
    const f = path.join(tmp, 'bad-' + at + '.xz'); fs.writeFileSync(f, bad);
    await assert.rejects(unxz(f), e => e.damaged === true || /damaged|Not an \.xz/.test(e.message), 'byte ' + at);
  }
  const cut = path.join(tmp, 'cut.xz'); fs.writeFileSync(cut, good.subarray(0, good.length - 30));
  await assert.rejects(unxz(cut), /damaged/);
});

test('extracting .tar.xz and .xz needs no 7-Zip; an .xz with a BCJ filter says 7-Zip is needed', async () => {
  const t = await extractLib.extract(copy('both.tar.xz'), { sevenZipPath: path.join(tmp, 'no-7z.exe') });
  assert.strictEqual(t.files, 2);
  assert.ok(fs.readFileSync(path.join(t.dir, 'words.txt')).equals(words) && fs.readFileSync(path.join(t.dir, 'noise.txt')).equals(noise));
  assert.strictEqual(path.basename(t.dir), 'both', 'the folder is named after the archive');
  const x = await extractLib.extract(copy('words-crc64.txt.xz'), { sevenZipPath: path.join(tmp, 'no-7z.exe') });
  assert.ok(fs.readFileSync(path.join(x.dir, 'words-crc64.txt')).equals(words));
  // a BCJ-filtered .xz: handed to 7-Zip where it is installed, otherwise refused with that reason
  try {
    const b = await extractLib.extract(copy('words-bcj.txt.xz'), { sevenZipPath: path.join(tmp, 'no-7z.exe') });
    assert.ok(fs.readFileSync(path.join(b.dir, 'words-bcj.txt')).equals(words), '7-Zip extracted it');
  } catch (e) { assert.ok(e.no7z === true && /7-Zip is needed|7-Zip/.test(e.message), e.message); }
});

for (const [file, kind] of [['aes256.zip', 'WinZip AES-256'], ['aes128.zip', 'WinZip AES-128'], ['traditional.zip', 'ZipCrypto']]) {
  test(`${kind} zip (made by libarchive): extracted with the password, without 7-Zip; a wrong password is said plainly`, async () => {
    const { entries } = await extractLib.zipEntries(path.join(F, file));
    assert.ok(entries.every(e => e.flags & 1), 'every entry is encrypted');
    if (file !== 'traditional.zip') assert.ok(entries.every(e => e.method === 99 && e.aes && e.aes.strength === (file === 'aes256.zip' ? 3 : 1)));
    const r = await extractLib.extract(copy(file), { password: 'P@ss w0rd', sevenZipPath: path.join(tmp, 'no-7z.exe') });
    assert.strictEqual(r.files, 2);
    assert.ok(fs.readFileSync(path.join(r.dir, 'words.txt')).equals(words) && fs.readFileSync(path.join(r.dir, 'noise.txt')).equals(noise));
    await assert.rejects(extractLib.extract(copy(file), { password: 'wrong', sevenZipPath: path.join(tmp, 'no-7z.exe') }), e => e.password === true && /password is wrong/.test(e.message));
    await assert.rejects(extractLib.extract(copy(file), { sevenZipPath: path.join(tmp, 'no-7z.exe') }), e => e.password === true && /protected by a password/.test(e.message));
  });
}

test('an AES entry whose data was changed fails its tag: reported as damaged, not written', async () => {
  const buf = fs.readFileSync(path.join(F, 'aes256.zip'));
  const { entries } = await extractLib.zipEntries(path.join(F, 'aes256.zip'));
  const e = entries.find(x => x.name === 'noise.txt');
  const hdr = buf.subarray(e.offset, e.offset + 30), start = e.offset + 30 + hdr.readUInt16LE(26) + hdr.readUInt16LE(28);
  const bad = Buffer.from(buf); bad[start + 16 + 2 + 100] ^= 1; // inside the encrypted data (after the 16-byte salt and the check)
  const f = path.join(tmp, 'tampered.zip'); fs.writeFileSync(f, bad);
  const out = path.join(tmp, 'tampered-out');
  const r = await extractLib.zipRun(f, out, null, 'P@ss w0rd');
  assert.deepStrictEqual(r.damaged.map(d => d.name), ['noise.txt']);
  assert.ok(!fs.existsSync(path.join(out, 'noise.txt')), 'nothing from it is kept');
});

test('the key derivation and key stream follow the WinZip AES rules (PBKDF2-HMAC-SHA1, little-endian counter from 1)', () => {
  const salt = Buffer.alloc(16, 7), d = require('crypto').pbkdf2Sync('pw', salt, 1000, 66, 'sha1');
  const keys = zc.aesKeys(3, salt, d.subarray(64), 'pw');
  assert.ok(keys.enc.equals(d.subarray(0, 32)) && keys.mac.equals(d.subarray(32, 64)));
  assert.throws(() => zc.aesKeys(3, salt, Buffer.from([0, 0]), 'pw'), /password is wrong/);
  // the first key-stream block is AES(key, 01 00 00 ... 00)
  const ecb = require('crypto').createCipheriv('aes-256-ecb', keys.enc, null); ecb.setAutoPadding(false);
  const first = ecb.update(Buffer.concat([Buffer.from([1]), Buffer.alloc(15)]));
  const t = zc.aesDecrypt(keys); const out = []; t.on('data', b => out.push(b)); t.end(Buffer.alloc(16));
  assert.ok(Buffer.concat(out).equals(first));
});
