'use strict';
// HLS encryption: AES-128 is decrypted; SAMPLE-AES with a plain key is handed to FFmpeg; DRM key formats are refused with a message that says why.
const test = require('node:test');
const assert = require('node:assert');
const hls = require('../src/hls');

const pl = key => `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n${key}\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n`;
const base = 'http://h.example/v/index.m3u8';

test('AES-128 (identity key format) is accepted', () => {
  const p = hls.parse(pl('#EXT-X-KEY:METHOD=AES-128,URI="k.bin",IV=0x01'), base);
  assert.strictEqual(p.keys.length, 1);
  assert.strictEqual(p.keys[0].uri, 'http://h.example/v/k.bin');
  const p2 = hls.parse(pl('#EXT-X-KEY:METHOD=AES-128,URI="k.bin",KEYFORMAT="identity"'), base);
  assert.strictEqual(p2.keys.length, 1);
});

test('SAMPLE-AES with a plain key goes to FFmpeg (it decrypts it); the built-in reader does not try', () => {
  for (const m of ['SAMPLE-AES', 'SAMPLE-AES-CTR']) {
    assert.throws(() => hls.parse(pl(`#EXT-X-KEY:METHOD=${m},URI="k.bin"`), base), e => e.fatal && e.unsupportedEncryption && e.viaFfmpeg && !e.drm && /SAMPLE-AES/.test(e.message));
  }
});

test('DRM key formats (FairPlay, Widevine, PlayReady) are named as DRM', () => {
  for (const f of ['com.apple.streamingkeydelivery', 'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed']) {
    assert.throws(() => hls.parse(pl(`#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="${f}"`), base), e => e.fatal && e.drm && /DRM/.test(e.message));
    assert.throws(() => hls.parse(pl(`#EXT-X-KEY:METHOD=AES-128,URI="k",KEYFORMAT="${f}"`), base), e => e.drm);
  }
});

test('a clear stream after METHOD=NONE still parses', () => {
  const p = hls.parse(pl('#EXT-X-KEY:METHOD=NONE'), base);
  assert.strictEqual(p.segments[0].k, -1);
});
